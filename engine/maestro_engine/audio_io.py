from __future__ import annotations

import subprocess
import tempfile
from pathlib import Path
from typing import List, Tuple

import numpy as np
import soundfile as sf


def load_audio_stereo(path: str | Path, sr: int = 44100) -> Tuple[np.ndarray, int]:
    """Load any audio format (MP3, WAV, FLAC, M4A, OGG, AIFF) as float32 stereo (2, N) at target sr."""
    path = Path(path)
    if not path.exists():
        raise FileNotFoundError(f"Arquivo de áudio não encontrado: {path}")

    # Direct fast path for WAV/FLAC/OGG via soundfile when sample rate matches
    try:
        info = sf.info(str(path))
        if info.samplerate == sr and path.suffix.lower() in {".wav", ".flac", ".ogg", ".aiff", ".aif"}:
            data, actual_sr = sf.read(str(path), dtype="float32", always_2d=True)
            if data.shape[1] == 1:
                data = np.repeat(data, 2, axis=1)
            elif data.shape[1] > 2:
                data = data[:, :2]
            return data.T.astype(np.float32), actual_sr
    except Exception:
        pass

    # Universal high-quality decode & resample via ffmpeg
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=True) as tmp:
        cmd = [
            "ffmpeg", "-y", "-v", "error",
            "-i", str(path),
            "-ac", "2",
            "-ar", str(sr),
            "-c:a", "pcm_f32le",
            tmp.name,
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode != 0:
            raise RuntimeError(f"Erro ao decodificar áudio via ffmpeg: {proc.stderr.strip()}")
        data, actual_sr = sf.read(tmp.name, dtype="float32", always_2d=True)
        return data.T.astype(np.float32), actual_sr


def save_audio_wav(
    path: str | Path,
    audio: np.ndarray,
    sr: int = 44100,
    bit_depth: int = 24,
) -> Path:
    """Save float audio of shape (2, N) or (N,) to stereo WAV (16-bit or 24-bit PCM)."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    if audio.ndim == 1:
        stereo = np.stack([audio, audio], axis=0)
    elif audio.shape[0] == 2:
        stereo = audio
    elif audio.shape[1] == 2:
        stereo = audio.T
    else:
        stereo = np.stack([audio[0], audio[0]], axis=0)

    # Soft peak safety limit at -0.3 dBFS to avoid digital clipping
    peak = float(np.max(np.abs(stereo))) if stereo.size else 0.0
    if peak > 0.966:
        stereo = stereo * (0.966 / peak)

    subtype = "PCM_24" if bit_depth == 24 else "PCM_16"
    sf.write(str(path), stereo.T.astype(np.float32), sr, subtype=subtype)
    return path


def to_mono(audio: np.ndarray) -> np.ndarray:
    """Convert (2, N) or (N,) audio to mono float32 (N,)."""
    if audio.ndim == 1:
        return audio.astype(np.float32)
    return np.mean(audio, axis=0).astype(np.float32)


def compute_waveform_peaks(audio: np.ndarray, num_points: int = 900) -> List[float]:
    """Compute normalized peak envelope in [0, 1] for fast DAW canvas waveform rendering."""
    mono = np.abs(to_mono(audio))
    n = len(mono)
    if n == 0:
        return [0.0] * num_points
    if n < num_points:
        peaks = mono.tolist()
        peaks.extend([0.0] * (num_points - n))
        return [round(float(x), 4) for x in peaks]

    # Split into exact bins and take max abs per bin
    trimmed = n - (n % num_points)
    reshaped = mono[:trimmed].reshape(num_points, trimmed // num_points)
    peaks = reshaped.max(axis=1)
    max_val = float(peaks.max())
    if max_val > 1e-6:
        # Preserve relative loudness gently while keeping quiet tracks visible
        norm = max(max_val, 0.25)
        peaks = np.clip(peaks / norm, 0.0, 1.0)
    return [round(float(x), 4) for x in peaks.tolist()]


def prepend_silence(audio: np.ndarray, silence_samples: int) -> np.ndarray:
    """Prepend exact stereo silence for count-in alignment."""
    if silence_samples <= 0:
        return audio
    if audio.ndim == 1:
        return np.concatenate([np.zeros(silence_samples, dtype=np.float32), audio])
    pad = np.zeros((audio.shape[0], silence_samples), dtype=np.float32)
    return np.concatenate([pad, audio], axis=1)


def pad_or_trim(audio: np.ndarray, target_samples: int) -> np.ndarray:
    """Ensure all exported stems have the exact same sample length."""
    if audio.ndim == 1:
        audio = np.stack([audio, audio], axis=0)
    cur = audio.shape[1]
    if cur == target_samples:
        return audio
    if cur > target_samples:
        return audio[:, :target_samples]
    pad = np.zeros((audio.shape[0], target_samples - cur), dtype=np.float32)
    return np.concatenate([audio, pad], axis=1)
