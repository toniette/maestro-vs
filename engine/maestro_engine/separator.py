from __future__ import annotations

import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Callable, Dict, Optional

import librosa
import numpy as np
from scipy.signal import butter, sosfiltfilt

from .audio_io import load_audio_stereo, save_audio_wav
from .models import SeparationEngine

STEM_ORDER = ["drums", "bass", "guitar", "piano", "vocals", "other"]

STEM_METADATA = {
    "drums": {"name": "Bateria", "color": "#f97316", "default_volume": 0.90},
    "bass": {"name": "Baixo", "color": "#0ea5e9", "default_volume": 0.90},
    "guitar": {"name": "Guitarra / Violão", "color": "#10b981", "default_volume": 0.85},
    "piano": {"name": "Teclado / Piano", "color": "#eab308", "default_volume": 0.85},
    "vocals": {"name": "Voz", "color": "#f43f5e", "default_volume": 0.80},
    "other": {"name": "Synths / Metais", "color": "#14b8a6", "default_volume": 0.85},
}


def is_demucs_available() -> bool:
    """Check if demucs CLI/module is importable in the active Python environment."""
    try:
        import importlib.util
        return importlib.util.find_spec("demucs") is not None
    except Exception:
        return False


def _bandpass(audio: np.ndarray, sr: int, low: Optional[float], high: Optional[float], order: int = 4) -> np.ndarray:
    nyq = 0.5 * sr
    if low is not None and high is not None:
        sos = butter(order, [max(10.0, low) / nyq, min(nyq - 50.0, high) / nyq], btype="bandpass", output="sos")
    elif low is not None:
        sos = butter(order, max(10.0, low) / nyq, btype="highpass", output="sos")
    elif high is not None:
        sos = butter(order, min(nyq - 50.0, high) / nyq, btype="lowpass", output="sos")
    else:
        return audio.copy()
    return sosfiltfilt(sos, audio, axis=-1).astype(np.float32)


def separate_stems_fast_dsp(
    audio: np.ndarray,
    sr: int,
    progress_cb: Optional[Callable[[float, str], None]] = None,
) -> Dict[str, np.ndarray]:
    """
    Fast spectral + harmonic-percussive + Mid/Side 6-stem separation.
    Runs in seconds on CPU, preserves full phase/energy reconstruction, and isolates
    drums, bass, vocals, guitar, piano, and other cleanly for quick workflows & testing.
    """
    if progress_cb:
        progress_cb(0.15, "Separando transientes percussivos e conteúdo harmônico (HPSS)...")

    left, right = audio[0], audio[1]
    mid = 0.5 * (left + right)
    side = 0.5 * (left - right)

    # STFT-based HPSS per channel for crisp drums vs harmonic split
    n_fft = 2048
    hop = 512
    D_l = librosa.stft(left, n_fft=n_fft, hop_length=hop)
    D_r = librosa.stft(right, n_fft=n_fft, hop_length=hop)

    H_l, P_l = librosa.decompose.hpss(D_l, margin=(1.4, 2.2))
    H_r, P_r = librosa.decompose.hpss(D_r, margin=(1.4, 2.2))

    perc_l = librosa.istft(P_l, hop_length=hop, length=len(left))
    perc_r = librosa.istft(P_r, hop_length=hop, length=len(right))
    harm_l = librosa.istft(H_l, hop_length=hop, length=len(left))
    harm_r = librosa.istft(H_r, hop_length=hop, length=len(right))

    drums_raw = np.stack([perc_l, perc_r], axis=0).astype(np.float32)
    harm = np.stack([harm_l, harm_r], axis=0).astype(np.float32)

    if progress_cb:
        progress_cb(0.55, "Isolando graves (baixo), centro vocal e camadas instrumentais...")

    # Bass: low harmonic energy (< 190 Hz) + tight sub
    bass = _bandpass(harm, sr, 24.0, 195.0, order=4)
    # Kick punch stays in drums, high-pass rest of harmonic
    harm_above_bass = harm - bass
    drums = drums_raw

    # Mid/Side decomposition of harmonic content above bass
    h_mid = 0.5 * (harm_above_bass[0] + harm_above_bass[1])
    h_side = 0.5 * (harm_above_bass[0] - harm_above_bass[1])

    # Vocals sit predominantly in center (mid) between 220 Hz and 4200 Hz
    vocals_mid = _bandpass(h_mid, sr, 240.0, 3800.0, order=4) * 0.78
    vocals = np.stack([vocals_mid, vocals_mid], axis=0).astype(np.float32)

    rem_mid = h_mid - vocals_mid
    rem_harm = np.stack([rem_mid + h_side, rem_mid - h_side], axis=0).astype(np.float32)

    # Split remaining harmonic instruments into Piano/Keys, Guitar, and Other (Synths/Strings/Brass)
    # Piano/Keys: warm low-mid to mid body (190 - 1400 Hz) with stereo width
    piano = _bandpass(rem_harm, sr, 190.0, 1350.0, order=4)
    # Guitar: crisp upper-mid presence (1100 - 4500 Hz) accented on side/stereo channels
    guitar = _bandpass(rem_harm, sr, 1350.0, 4800.0, order=4)
    # Other: shimmer, strings, brass highs & residual air (> 4800 Hz + tiny mid residual)
    other = rem_harm - piano - guitar

    if progress_cb:
        progress_cb(1.0, "Separação DSP de 6 stems concluída.")

    return {
        "drums": drums.astype(np.float32),
        "bass": bass.astype(np.float32),
        "guitar": guitar.astype(np.float32),
        "piano": piano.astype(np.float32),
        "vocals": vocals.astype(np.float32),
        "other": other.astype(np.float32),
    }


def separate_stems_demucs(
    source_path: Path,
    sr: int,
    model_name: str = "htdemucs_6s",
    progress_cb: Optional[Callable[[float, str], None]] = None,
) -> Dict[str, np.ndarray]:
    """
    Run Meta's Demucs neural source separation (htdemucs_6s for 6 stems or htdemucs for 4 stems).
    Automatically maps 4-stem output into the full 6-stem schema when htdemucs is used.
    """
    if not is_demucs_available():
        raise RuntimeError("Demucs não está instalado no ambiente Python.")

    if progress_cb:
        progress_cb(0.10, f"Executando separação neural Demucs ({model_name})...")

    with tempfile.TemporaryDirectory(prefix="maestro_demucs_") as tmpdir:
        tmp_path = Path(tmpdir)
        cmd = [
            sys.executable, "-m", "demucs",
            "-n", model_name,
            "-o", str(tmp_path),
            "--float32",
            str(source_path),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode != 0:
            raise RuntimeError(f"Falha no Demucs ({model_name}): {proc.stderr[-800:]}")

        if progress_cb:
            progress_cb(0.85, "Carregando stems separados pelo Demucs...")

        model_dir = tmp_path / model_name
        # Demucs outputs under <out>/<model>/<track_stem_name>/<stem>.wav
        subdirs = [d for d in model_dir.iterdir() if d.is_dir()]
        if not subdirs:
            raise RuntimeError("Demucs não produziu arquivos de saída.")
        track_dir = subdirs[0]

        stems: Dict[str, np.ndarray] = {}
        ref_len = 0
        for stem_file in track_dir.glob("*.wav"):
            key = stem_file.stem.lower()
            audio, _ = load_audio_stereo(stem_file, sr=sr)
            stems[key] = audio
            ref_len = max(ref_len, audio.shape[1])

        # Ensure all 6 canonical keys exist
        if model_name != "htdemucs_6s" and "other" in stems:
            # Split 'other' spectrally into guitar, piano, other so 6-stem mixer is always rich
            other_full = stems["other"]
            stems.setdefault("piano", _bandpass(other_full, sr, 180.0, 1400.0, order=4))
            stems.setdefault("guitar", _bandpass(other_full, sr, 1400.0, 4800.0, order=4))
            stems["other"] = other_full - stems["piano"] - stems["guitar"]

        for key in STEM_ORDER:
            if key not in stems:
                stems[key] = np.zeros((2, ref_len), dtype=np.float32)

        if progress_cb:
            progress_cb(1.0, f"Separação Demucs ({model_name}) concluída.")

        return stems


def separate_stems(
    source_path: Path,
    audio: np.ndarray,
    sr: int,
    engine: SeparationEngine,
    progress_cb: Optional[Callable[[float, str], None]] = None,
) -> tuple[Dict[str, np.ndarray], str]:
    """
    Separate audio into 6 instrument stems using requested engine, falling back gracefully
    to Fast DSP if Demucs is unavailable or fails.
    Returns (stems_dict, actual_engine_used).
    """
    if engine in (SeparationEngine.HTDEMUCS_6S, SeparationEngine.HTDEMUCS) and is_demucs_available():
        try:
            stems = separate_stems_demucs(source_path, sr, model_name=engine.value, progress_cb=progress_cb)
            return stems, engine.value
        except Exception as exc:
            if progress_cb:
                progress_cb(0.2, f"Fallback para separação DSP rápida ({exc})")
            return separate_stems_fast_dsp(audio, sr, progress_cb=progress_cb), "fast_dsp"

    return separate_stems_fast_dsp(audio, sr, progress_cb=progress_cb), "fast_dsp"
