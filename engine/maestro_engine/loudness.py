from __future__ import annotations

import logging
import re
import shutil
import subprocess
from pathlib import Path
from typing import Optional, Sequence, Tuple

from .models import ProjectMap
from .stems_catalog import MUSICAL_TRACK_IDS

logger = logging.getLogger(__name__)

_SUMMARY_I_RE = re.compile(r"\bI:\s*(-?\d+(?:\.\d+)?|-inf)\s*LUFS", re.IGNORECASE)
_SUMMARY_PEAK_RE = re.compile(r"\bPeak:\s*(-?\d+(?:\.\d+)?|-inf)\s*dBFS", re.IGNORECASE)


def parse_ebur128_summary(stderr_text: str) -> Tuple[Optional[float], Optional[float]]:
    """Parse integrated LUFS (I:) and True Peak (Peak:) strictly after the 'Summary:' header."""
    if not stderr_text:
        return None, None
    idx = stderr_text.rfind("Summary:")
    if idx < 0:
        return None, None
    tail = stderr_text[idx:]
    m_i = _SUMMARY_I_RE.search(tail)
    m_p = _SUMMARY_PEAK_RE.search(tail)

    lufs: Optional[float] = None
    peak: Optional[float] = None
    if m_i:
        raw_i = m_i.group(1).lower()
        if raw_i != "-inf":
            val = float(raw_i)
            if -70.0 <= val <= 12.0:
                lufs = round(val, 2)
    if m_p:
        raw_p = m_p.group(1).lower()
        if raw_p != "-inf":
            val = float(raw_p)
            if -90.0 <= val <= 24.0:
                peak = round(val, 2)
    return lufs, peak


def measure_loudness_ebur128_files(
    wav_paths: Sequence[Path],
    timeout_sec: float = 60.0,
) -> Tuple[Optional[float], Optional[float]]:
    """
    Measure integrated LUFS and true peak (dBTP) directly from disk WAV files via ffmpeg ebur128
    without duplicating raw PCM buffers in Python RAM.
    Returns (None, None) when ffmpeg is unavailable, inputs are empty, or audio is silent (-inf).
    """
    existing = [Path(p) for p in wav_paths if Path(p).exists()]
    if not existing:
        return None, None
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        logger.warning("ffmpeg not found on PATH; skipping LUFS analysis")
        return None, None

    cmd = [ffmpeg, "-nostats", "-hide_banner"]
    for wp in existing:
        cmd.extend(["-i", str(wp)])
    n = len(existing)
    if n == 1:
        flt = "ebur128=peak=true:framelog=quiet"
    else:
        flt = f"amix=inputs={n}:normalize=0,ebur128=peak=true:framelog=quiet"
    cmd.extend(["-filter_complex", flt, "-f", "null", "-"])

    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            check=False,
        )
    except (subprocess.TimeoutExpired, OSError) as exc:
        logger.warning("ffmpeg ebur128 failed: %s", exc)
        return None, None

    return parse_ebur128_summary(proc.stderr or "")


def measure_project_vs_loudness(
    pdir: Path,
    project: ProjectMap,
    timeout_sec: float = 60.0,
) -> Tuple[Optional[float], Optional[float]]:
    """Measure VS loudness across present MUSICAL_TRACK_IDS WAVs (excludes click/regencia/regencia_original)."""
    tracks_dir = pdir / "tracks"
    wav_paths: list[Path] = []
    for tr in project.tracks:
        if tr.id in MUSICAL_TRACK_IDS:
            wp = tracks_dir / tr.filename
            if wp.exists():
                wav_paths.append(wp)
    return measure_loudness_ebur128_files(wav_paths, timeout_sec=timeout_sec)


def measure_project_processed_loudness(
    pdir: Path,
    project: ProjectMap,
    timeout_sec: float = 60.0,
) -> Tuple[Optional[float], Optional[float]]:
    """
    Measure integrated LUFS and true peak (dBTP) across MUSICAL_TRACK_IDS after applying
    saved ProjectMap.track_dsp through NativeChannelStrip + deterministic shared room IR bus.
    Strictly excludes click/regencia/regencia_original.
    """
    has_active_dsp = any(
        tid in MUSICAL_TRACK_IDS and cfg.is_active()
        for tid, cfg in (project.track_dsp or {}).items()
    )
    if not has_active_dsp:
        return measure_project_vs_loudness(pdir, project, timeout_sec=timeout_sec)

    import tempfile
    import numpy as np
    from .audio_io import load_audio_stereo, pad_or_trim, save_audio_wav
    from .dsp_native import NativeChannelStrip, convolve_stereo_room_ir, generate_room_ir

    tracks_dir = pdir / "tracks"
    sr = int(project.sample_rate or 44100)
    processed: dict[str, np.ndarray] = {}
    room_send_sum: Optional[np.ndarray] = None
    max_len = 0

    for tr in project.tracks:
        if tr.id not in MUSICAL_TRACK_IDS:
            continue
        wp = tracks_dir / tr.filename
        if not wp.exists():
            continue
        audio, _ = load_audio_stereo(wp, sr=sr)
        max_len = max(max_len, audio.shape[1])
        cfg = project.track_dsp.get(tr.id)
        if cfg is not None and cfg.is_active():
            with NativeChannelStrip(sr) as strip:
                strip.set_settings(cfg, tr.id)
                out, rev_send = strip.process_stereo(audio)
            processed[tr.id] = out
            if rev_send > 1e-6:
                if room_send_sum is None:
                    room_send_sum = np.zeros((2, out.shape[1]), dtype=np.float32)
                if room_send_sum.shape[1] < out.shape[1]:
                    room_send_sum = pad_or_trim(room_send_sum, out.shape[1])
                room_send_sum[:, : out.shape[1]] += out * float(rev_send)
        else:
            processed[tr.id] = audio

    if not processed or max_len == 0:
        return None, None

    mix = np.zeros((2, max_len), dtype=np.float32)
    for arr in processed.values():
        mix += pad_or_trim(arr, max_len)
    if room_send_sum is not None:
        ir = generate_room_ir(sr)
        mix += convolve_stereo_room_ir(pad_or_trim(room_send_sum, max_len), ir, target_len=max_len)

    tmp_path: Optional[Path] = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
            tmp_path = Path(tmp.name)
        save_audio_wav(tmp_path, mix, sr=sr, bit_depth=32, peak_limit=False)
        return measure_loudness_ebur128_files([tmp_path], timeout_sec=timeout_sec)
    finally:
        if tmp_path is not None and tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def compute_show_trim_db(
    loudness_lufs: Optional[float],
    true_peak_db: Optional[float],
    target_lufs: Optional[float],
    manual_trim_db: float = 0.0,
    ceiling_dbtp: float = -1.0,
    limiter_active: bool = False,
    max_boost_db: float = 6.0,
) -> float:
    """
    Unified loudness trim calculation mirrored 1:1 in frontend/src/utils/loudness.ts.
    - When target_lufs is None: returns manual_trim_db clamped to [-18, +12] and safety clamp.
    - When limiter_active is False: bounds trim by (ceiling_dbtp - true_peak_db).
    - When limiter_active is True: relaxes raw true-peak clamp to bounded boost guardrail max_boost_db.
    """
    manual = float(manual_trim_db or 0.0)
    if target_lufs is None or loudness_lufs is None:
        raw_db = manual
    else:
        raw_db = (float(target_lufs) - float(loudness_lufs)) + manual

    clamped = max(-18.0, min(12.0, raw_db))
    if limiter_active:
        clamped = min(clamped, max(0.0, float(max_boost_db)))
    elif true_peak_db is not None:
        max_safe = float(ceiling_dbtp) - float(true_peak_db)
        clamped = min(clamped, max_safe)
    return round(clamped, 2)
