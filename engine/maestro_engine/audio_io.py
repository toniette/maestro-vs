from __future__ import annotations

import subprocess
import tempfile
from pathlib import Path
from typing import Dict, List, Optional, Tuple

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
            return np.ascontiguousarray(data.T, dtype=np.float32), actual_sr
    except Exception:
        pass

    # Universal high-quality decode & resample via ffmpeg
    tmp_path: Optional[Path] = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
            tmp_path = Path(tmp.name)
        cmd = [
            "ffmpeg", "-y", "-v", "error",
            "-i", str(path),
            "-ac", "2",
            "-ar", str(sr),
            "-c:a", "pcm_f32le",
            str(tmp_path),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
        if proc.returncode != 0:
            raise RuntimeError(f"Erro ao decodificar áudio via ffmpeg: {proc.stderr.strip()}")
        data, actual_sr = sf.read(str(tmp_path), dtype="float32", always_2d=True)
        return np.ascontiguousarray(data.T, dtype=np.float32), actual_sr
    finally:
        if tmp_path is not None and tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def save_audio_wav(
    path: str | Path,
    audio: np.ndarray,
    sr: int = 44100,
    bit_depth: int = 24,
    peak_limit: bool = True,
    gain_scale: float = 1.0,
    mono: bool = False,
) -> Path:
    """
    Save float audio of shape (2, N) or (N,) to stereo (or 1-ch mono when mono=True) WAV.
    - bit_depth=32 writes lossless IEEE FLOAT with zero peak limiting.
    - bit_depth=16 or 24 applies gain_scale first, and only peak-limits independently
      when peak_limit=True. Use peak_limit=False with compute_linked_gain() for stems.
    """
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

    stereo = np.asarray(stereo, dtype=np.float32)
    if gain_scale != 1.0:
        stereo = stereo * float(gain_scale)

    if bit_depth == 32:
        out_arr = np.mean(stereo, axis=0) if mono else stereo.T
        sf.write(str(path), out_arr, sr, subtype="FLOAT")
        return path

    # Soft peak safety limit at -0.3 dBFS to avoid digital clipping when requested
    if peak_limit:
        peak = float(np.max(np.abs(stereo))) if stereo.size else 0.0
        if peak > 0.966:
            stereo = stereo * (0.966 / peak)

    subtype = "PCM_24" if bit_depth == 24 else "PCM_16"
    clipped = np.clip(stereo, -1.0, 1.0).astype(np.float32)
    out_arr = np.mean(clipped, axis=0) if mono else clipped.T
    sf.write(str(path), out_arr, sr, subtype=subtype)
    return path


def compute_linked_gain(
    stems: Dict[str, np.ndarray],
    ceiling: float = 0.966,
    stem_keys: Optional[List[str] | Tuple[str, ...]] = None,
) -> Tuple[float, float]:
    """
    Compute a single shared gain scalar across the musical stems so relative balance
    and phase-coherent sum reconstruction remain intact without per-stem clipping.
    Returns (gain_scale, gain_db).
    """
    keys = list(stem_keys) if stem_keys is not None else list(stems.keys())
    max_peak = 0.0
    for k in keys:
        arr = stems.get(k)
        if arr is None or arr.size == 0:
            continue
        p = float(np.max(np.abs(arr)))
        if p > max_peak:
            max_peak = p
    if max_peak <= ceiling or max_peak < 1e-9:
        return 1.0, 0.0
    gain = float(ceiling / max_peak)
    gain_db = float(20.0 * np.log10(gain))
    return gain, round(gain_db, 4)


def measure_alignment_lag_with_confidence(
    ref_stereo: np.ndarray,
    test_stereo: np.ndarray,
    max_lag_samples: int = 2048,
    sr: int = 44100,
) -> Tuple[int, float]:
    """
    Estimate integer sample lag and normalized cross-correlation confidence between
    test_stereo and ref_stereo using FFT cross-correlation over the highest-RMS active window.
    Positive lag means test_stereo is delayed relative to ref_stereo (shift left by lag to align).
    Returns (lag_samples, norm_corr_peak in [0, 1]).
    """
    ref_m = to_mono(ref_stereo)
    test_m = to_mono(test_stereo)
    n = min(len(ref_m), len(test_m))
    if n < 1024:
        return 0, 0.0

    # Scan overlapping windows (up to 25 s) and select the highest-RMS active segment in ref_m
    seg_len = min(n, max(1024, int(sr) * 25))
    if seg_len >= n:
        s0 = 0
    else:
        hop = max(1, seg_len // 2)
        starts = list(range(0, n - seg_len + 1, hop))
        last_start = n - seg_len
        if starts[-1] != last_start:
            starts.append(last_start)
        best_s0 = starts[0]
        best_energy = -1.0
        for st in starts:
            seg = ref_m[st : st + seg_len].astype(np.float64)
            energy = float(np.mean(seg * seg))
            if energy > best_energy:
                best_energy = energy
                best_s0 = st
        s0 = best_s0

    r = ref_m[s0 : s0 + seg_len].astype(np.float64)
    t = test_m[s0 : s0 + seg_len].astype(np.float64)
    r -= np.mean(r)
    t -= np.mean(t)
    nr = float(np.linalg.norm(r))
    nt = float(np.linalg.norm(t))
    if nr < 1e-6 or nt < 1e-6:
        return 0, 0.0

    n_fft = 1 << int(np.ceil(np.log2(2 * seg_len)))
    corr = np.fft.irfft(np.fft.rfft(t, n=n_fft) * np.conj(np.fft.rfft(r, n=n_fft)), n=n_fft)
    max_lag = min(max_lag_samples, seg_len // 4)
    pos = corr[: max_lag + 1]
    neg = corr[n_fft - max_lag :]
    window = np.concatenate([neg, pos])
    peak_idx = int(np.argmax(window))
    lag = peak_idx - max_lag
    conf = float(np.clip(window[peak_idx] / (nr * nt), 0.0, 1.0))
    return int(lag), round(conf, 4)


def measure_alignment_lag(
    ref_stereo: np.ndarray,
    test_stereo: np.ndarray,
    max_lag_samples: int = 2048,
) -> int:
    """
    Estimate integer sample lag between test_stereo and ref_stereo using FFT cross-correlation.
    Positive lag means test_stereo is delayed relative to ref_stereo (shift left by lag to align).
    """
    lag, _ = measure_alignment_lag_with_confidence(
        ref_stereo,
        test_stereo,
        max_lag_samples=max_lag_samples,
    )
    return lag


def shift_audio_samples(audio: np.ndarray, lag_samples: int) -> np.ndarray:
    """Shift stereo audio (2, N) by -lag_samples, preserving exact length N."""
    if lag_samples == 0:
        return audio
    n = audio.shape[1]
    out = np.zeros_like(audio, dtype=np.float32)
    if lag_samples > 0:
        if lag_samples < n:
            out[:, : n - lag_samples] = audio[:, lag_samples:]
    else:
        shift = -lag_samples
        if shift < n:
            out[:, shift:] = audio[:, : n - shift]
    return out


def compute_reconstruction_snr_db(reference: np.ndarray, reconstructed: np.ndarray) -> float:
    """Compute SNR in dB comparing reconstructed sum against reference signal."""
    n = min(reference.shape[-1], reconstructed.shape[-1])
    if n == 0:
        return 0.0
    ref = reference[..., :n].astype(np.float64)
    rec = reconstructed[..., :n].astype(np.float64)
    err = ref - rec
    ref_norm = float(np.linalg.norm(ref))
    err_norm = float(np.linalg.norm(err))
    if ref_norm < 1e-9:
        return 0.0
    if err_norm < 1e-12:
        return 120.0
    return round(float(20.0 * np.log10(ref_norm / err_norm)), 2)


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


def apply_fade_in(audio: np.ndarray, fade_samples: int) -> np.ndarray:
    """Apply a smooth raised-cosine fade-in in-place copy across (2, N) or (N,) audio."""
    n = audio.shape[-1]
    f = min(max(0, int(fade_samples)), n)
    if f < 2:
        return audio
    out = audio.copy().astype(np.float32, copy=False)
    t = np.linspace(0.0, np.pi, f, dtype=np.float32)
    ramp = 0.5 * (1.0 - np.cos(t))
    if out.ndim == 1:
        out[:f] *= ramp
    else:
        out[:, :f] *= ramp[None, :]
    return out


def apply_fade_out(audio: np.ndarray, fade_samples: int) -> np.ndarray:
    """Apply a smooth raised-cosine fade-out in-place copy across (2, N) or (N,) audio."""
    n = audio.shape[-1]
    f = min(max(0, int(fade_samples)), n)
    if f < 2:
        return audio
    out = audio.copy().astype(np.float32, copy=False)
    t = np.linspace(0.0, np.pi, f, dtype=np.float32)
    ramp = 0.5 * (1.0 + np.cos(t))
    if out.ndim == 1:
        out[-f:] *= ramp
    else:
        out[:, -f:] *= ramp[None, :]
    return out
