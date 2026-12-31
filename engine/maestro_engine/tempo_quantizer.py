from __future__ import annotations

import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

import librosa
import numpy as np
from scipy.ndimage import median_filter

from .audio_io import (
    apply_fade_in,
    apply_fade_out,
    load_audio_stereo,
    pad_or_trim,
    prepend_silence,
    save_audio_wav,
    to_mono,
)
from .models import BpmCurvePoint, TempoRegion

REGION_PALETTE = [
    "#d97706",  # Amber (Intro)
    "#0284c7",  # Sky (Parte A)
    "#059669",  # Emerald (Refrão)
    "#dc2626",  # Coral/Red (Ponte / Clímax)
    "#0d9488",  # Teal (Parte B)
    "#ca8a04",  # Gold (Solo)
    "#ea580c",  # Burnt Orange (Parte C / Final)
]


@dataclass
class TempoAnalysisResult:
    regions: List[TempoRegion]
    beat_times_orig: List[float]
    beat_times_quant: List[float]
    bar_start_times_quant: List[float]
    bpm_curve: List[BpmCurvePoint]
    count_in_duration_sec: float
    total_bars: int
    total_duration_quant: float
    average_bpm: float
    timemap_pairs: List[Tuple[int, int]]  # (post-first-beat orig_sample, quant_sample) without count-in offset
    first_beat_orig_sec: float = 0.0
    steady_linear_bpm: Optional[float] = None


@dataclass
class QuantizationReport:
    mode: str  # bypass_identity | rubberband_r3 | librosa_fallback
    max_drift_ms: float


def snap_target_bpm(
    raw_bpm: float,
    *,
    step: int = 5,
    tolerance: float = 1.5,
    min_bpm: int = 40,
    max_bpm: int = 240,
) -> float:
    """
    Return an exact integer target BPM (no decimals).
    Snaps to the nearest multiple of `step` (5 BPM) when within `tolerance` (+/-1.5 BPM),
    otherwise rounds to the nearest exact integer BPM.
    """
    clamped = max(float(min_bpm), min(float(max_bpm), float(raw_bpm)))
    nearest_step = round(clamped / float(step)) * step
    if abs(clamped - float(nearest_step)) <= float(tolerance):
        snapped = int(nearest_step)
    else:
        snapped = int(round(clamped))
    return float(max(min_bpm, min(max_bpm, snapped)))


def _build_rhythm_signal(stems: Dict[str, np.ndarray], full_audio: np.ndarray) -> np.ndarray:
    """Create a drum-and-bass focused mono track for rock-solid beat & tempo tracking."""
    parts = []
    if "drums" in stems:
        parts.append(0.65 * to_mono(stems["drums"]))
    if "bass" in stems:
        parts.append(0.20 * to_mono(stems["bass"]))
    parts.append(0.15 * to_mono(full_audio))
    min_len = min(len(p) for p in parts)
    sig = sum(p[:min_len] for p in parts).astype(np.float32)
    peak = float(np.max(np.abs(sig))) if len(sig) else 0.0
    if peak > 1e-6:
        sig = sig / peak
    return sig


def _build_kick_envelope(
    stems: Dict[str, np.ndarray],
    full_audio: np.ndarray,
    sr: int,
    hop_length: int,
) -> np.ndarray:
    """Compute low-band (35-130 Hz) positive spectral flux envelope emphasizing kick drum hits."""
    src = to_mono(stems["drums"]) if "drums" in stems else to_mono(full_audio)
    if len(src) < 2048:
        return np.zeros(1, dtype=np.float32)
    S = np.abs(librosa.stft(src, n_fft=2048, hop_length=hop_length))
    freqs = librosa.fft_frequencies(sr=sr, n_fft=2048)
    low_band = np.mean(S[(freqs >= 35.0) & (freqs <= 130.0), :], axis=0)
    kick_env = np.maximum(0.0, np.diff(low_band, prepend=low_band[0])).astype(np.float32)
    return kick_env


def _is_harmonic_ratio(bpm_a: float, bpm_b: float) -> bool:
    """Detect common metric/harmonic BPM confusions: 2:1 (octave), 3:2, and 4:3 (dotted-8th)."""
    lo = min(bpm_a, bpm_b)
    hi = max(bpm_a, bpm_b)
    if lo < 1e-6:
        return False
    ratio = hi / lo
    return (1.90 <= ratio <= 2.10) or (1.44 <= ratio <= 1.56) or (1.28 <= ratio <= 1.38)


def _window_autocorr_curve(env: np.ndarray) -> np.ndarray:
    """Exact overlap-normalized autocorrelation via FFT for fast multi-lag BPM scoring."""
    x = np.asarray(env, dtype=np.float64)
    n = len(x)
    if n < 16:
        return np.zeros(1, dtype=np.float64)
    n_fft = 1 << int(np.ceil(np.log2(2 * n)))
    fx = np.fft.rfft(x, n=n_fft)
    ac = np.fft.irfft(fx * np.conj(fx), n=n_fft)[:n]
    x2 = x * x
    cs = np.concatenate([[0.0], np.cumsum(x2)])
    lags = np.arange(n)
    e_prefix = cs[n - lags]
    e_suffix = cs[n] - cs[lags]
    prod = e_prefix * e_suffix
    out = np.zeros(n, dtype=np.float64)
    valid = prod > 1e-12
    out[valid] = ac[valid] / np.sqrt(prod[valid])
    return out


def _interp_ac_lags(ac: np.ndarray, lags: np.ndarray) -> np.ndarray:
    n = len(ac)
    if n < 8:
        return np.zeros_like(lags, dtype=np.float64)
    valid = (lags >= 1.0) & (lags <= float(n - 2))
    vals = np.zeros_like(lags, dtype=np.float64)
    if np.any(valid):
        vals[valid] = np.interp(lags[valid], np.arange(n, dtype=np.float64), ac)
    return vals


def _score_bpm_grid(
    oenv_win: np.ndarray,
    kick_win: np.ndarray,
    fps: float,
    bpm_grid: np.ndarray,
) -> np.ndarray:
    """
    Score candidate BPMs combining duple (1, 2, 4-beat) and triple/compound (1, 3, 6-beat)
    autocorrelation on onset strength plus kick-drum periodicity so 6/8 and 3/4 grooves
    aren't hijacked by 2:3 hemiola cross-rhythms.
    """
    ac_o = _window_autocorr_curve(oenv_win)
    ac_k = _window_autocorr_curve(kick_win)

    l1 = fps * 60.0 / bpm_grid
    c1 = _interp_ac_lags(ac_o, l1)
    c2 = _interp_ac_lags(ac_o, l1 * 2.0)
    c3 = _interp_ac_lags(ac_o, l1 * 3.0)
    c4 = _interp_ac_lags(ac_o, l1 * 4.0)
    c6 = _interp_ac_lags(ac_o, l1 * 6.0)
    k1 = _interp_ac_lags(ac_k, l1)
    k2 = _interp_ac_lags(ac_k, l1 * 2.0)
    k3 = _interp_ac_lags(ac_k, l1 * 3.0)
    k6 = _interp_ac_lags(ac_k, l1 * 6.0)

    s_duple = 0.25 * c1 + 0.30 * c2 + 0.20 * c4 + 0.15 * k1 + 0.10 * k2
    s_triple = 0.25 * c1 + 0.28 * c3 + 0.18 * c6 + 0.17 * k1 + 0.07 * k3 + 0.05 * k6
    prior = np.exp(-0.5 * ((np.log2(bpm_grid / 100.0)) / 0.72) ** 2)
    raw = np.maximum(s_duple, 0.96 * s_triple)
    return raw * (0.82 + 0.18 * prior)


def _estimate_local_tempo_curve(
    oenv: np.ndarray,
    sr: int,
    hop_length: int,
    kick_env: Optional[np.ndarray] = None,
    min_bpm: float = 60.0,
    max_bpm: float = 195.0,
) -> Tuple[np.ndarray, np.ndarray, float, np.ndarray]:
    """
    Estimate local BPM across time using multi-lag harmonic & kick-aware autocorrelation.
    Returns (window_center_times, local_bpm_per_window, global_bpm, active_mask).
    """
    fps = sr / float(hop_length)
    bpm_grid = np.arange(min_bpm, max_bpm + 0.01, 0.5, dtype=np.float64)
    if kick_env is None or len(kick_env) < len(oenv):
        k_pad = np.zeros_like(oenv, dtype=np.float32)
        if kick_env is not None and len(kick_env) > 0:
            k_pad[: min(len(k_pad), len(kick_env))] = kick_env[: len(k_pad)]
        kick_env = k_pad
    else:
        kick_env = kick_env[: len(oenv)]

    global_scores = _score_bpm_grid(oenv, kick_env, fps, bpm_grid)
    global_idx = int(np.argmax(global_scores))
    global_bpm = float(bpm_grid[global_idx])

    # Guard against half-time octave locks (e.g. 60 instead of 120 BPM, 75 instead of 150 BPM)
    # when the double-time candidate is strongly supported across the onset/kick envelope.
    if global_bpm < 78.0 and (global_bpm * 2.0) <= max_bpm:
        dbl_mask = (bpm_grid >= global_bpm * 1.94) & (bpm_grid <= global_bpm * 2.06)
        if np.any(dbl_mask):
            dbl_indices = np.where(dbl_mask)[0]
            best_dbl_idx = int(dbl_indices[np.argmax(global_scores[dbl_indices])])
            if float(global_scores[best_dbl_idx]) >= 0.85 * float(global_scores[global_idx]):
                global_idx = best_dbl_idx
                global_bpm = float(bpm_grid[global_idx])

    # 3:2 compound-triple guard (e.g. 115 BPM 2:3 cross-rhythm -> 173 BPM 6/8 eighth-notes)
    if 80.0 <= global_bpm <= 130.0 and (global_bpm * 1.5) <= max_bpm:
        t32_mask = (bpm_grid >= global_bpm * 1.46) & (bpm_grid <= global_bpm * 1.54)
        if np.any(t32_mask):
            t32_indices = np.where(t32_mask)[0]
            best_32_idx = int(t32_indices[np.argmax(global_scores[t32_indices])])
            ac_o_glob = _window_autocorr_curve(oenv)
            ac_k_glob = _window_autocorr_curve(kick_env)
            l1_g = np.array([fps * 60.0 / global_bpm], dtype=np.float64)
            l1_t = np.array([fps * 60.0 / float(bpm_grid[best_32_idx])], dtype=np.float64)
            c1_g = float(_interp_ac_lags(ac_o_glob, l1_g)[0])
            c2_g = float(_interp_ac_lags(ac_o_glob, l1_g * 2.0)[0])
            k1_g = float(_interp_ac_lags(ac_k_glob, l1_g)[0])
            c1_t = float(_interp_ac_lags(ac_o_glob, l1_t)[0])
            c3_t = float(_interp_ac_lags(ac_o_glob, l1_t * 3.0)[0])
            k1_t = float(_interp_ac_lags(ac_k_glob, l1_t)[0])
            pulse_g = c1_g + k1_g
            pulse_t = c1_t + k1_t
            if (
                pulse_t >= 1.35 * max(1e-6, pulse_g)
                and c3_t >= 0.85 * c2_g
                and float(global_scores[best_32_idx]) >= 0.80 * float(global_scores[global_idx])
            ):
                global_idx = best_32_idx
                global_bpm = float(bpm_grid[global_idx])

    duration_sec = len(oenv) / fps
    win_sec = 10.0
    step_sec = 2.0
    win_frames = max(64, int(round(win_sec * fps)))
    step_frames = max(16, int(round(step_sec * fps)))

    if len(oenv) <= win_frames:
        return np.array([duration_sec * 0.5]), np.array([global_bpm]), global_bpm, np.array([True])

    oenv_p90 = float(np.percentile(oenv, 90)) if len(oenv) else 0.0
    silent_thresh = max(1e-5, oenv_p90 * 0.12)

    centers: List[float] = []
    local_bpms: List[float] = []
    active_flags: List[bool] = []

    starts = list(range(0, max(1, len(oenv) - win_frames + 1), step_frames))
    if starts[-1] + win_frames < len(oenv):
        starts.append(len(oenv) - win_frames)

    for s0 in starts:
        s1 = min(len(oenv), s0 + win_frames)
        w_o = oenv[s0:s1]
        w_k = kick_env[s0:s1]
        center_t = 0.5 * (s0 + s1) / fps
        centers.append(center_t)

        if float(np.max(w_o)) < silent_thresh:
            local_bpms.append(global_bpm)
            active_flags.append(False)
            continue

        scores = _score_bpm_grid(w_o, w_k, fps, bpm_grid)
        best_i = int(np.argmax(scores))
        cand_bpm = float(bpm_grid[best_i])
        cand_score = float(scores[best_i])
        g_score = float(scores[global_idx])

        # Fold 2:1, 3:2, and 4:3 harmonic aliases back to global_bpm when global_bpm is strongly supported
        if abs(cand_bpm - global_bpm) >= 3.0 and _is_harmonic_ratio(cand_bpm, global_bpm):
            if g_score >= 0.78 * cand_score:
                cand_bpm = global_bpm

        local_bpms.append(cand_bpm)
        active_flags.append(True)

    bpm_arr = np.array(local_bpms, dtype=np.float64)
    if len(bpm_arr) >= 3:
        bpm_arr = median_filter(bpm_arr, size=3, mode="nearest")

    return np.array(centers, dtype=np.float64), bpm_arr, global_bpm, np.array(active_flags, dtype=bool)


def _detect_coarse_tempo_segments(
    frame_times: np.ndarray,
    local_bpm: np.ndarray,
    duration_sec: float,
    sensitivity: float = 0.5,
    global_bpm: Optional[float] = None,
    active_mask: Optional[np.ndarray] = None,
) -> List[Tuple[float, float, float]]:
    """
    Segment the local BPM curve into coarse constant-tempo intervals (start_s, end_s, bpm).
    Protects constant-tempo studio tracks from splitting on harmonic aliases (2:1, 3:2, 4:3)
    while preserving genuine sustained tempo shifts (>= 6-8s).
    """
    if len(frame_times) == 0 or duration_sec < 8.0:
        med = float(global_bpm if global_bpm is not None else (np.median(local_bpm) if len(local_bpm) else 120.0))
        return [(0.0, duration_sec, round(med, 1))]

    ref_bpm = float(global_bpm if global_bpm is not None else np.median(local_bpm))
    # Threshold in BPM for a true region tempo change
    bpm_thresh = 8.0 - 4.5 * float(np.clip(sensitivity, 0.0, 1.0))  # 8.0 (low) -> 5.75 (mid) -> 3.5 (high)
    min_seg_sec = max(6.0, 8.0 - 2.0 * float(np.clip(sensitivity, 0.0, 1.0)))

    # Step 1: Constant-tempo stability guard
    mask = active_mask if (active_mask is not None and len(active_mask) == len(local_bpm) and np.any(active_mask)) else np.ones(len(local_bpm), dtype=bool)
    active_vals = local_bpm[mask]
    tol = max(3.5, bpm_thresh * 0.6)
    matches_ref = np.array([
        (abs(v - ref_bpm) <= tol) or _is_harmonic_ratio(float(v), ref_bpm)
        for v in active_vals
    ], dtype=bool)
    frac_stable = float(np.mean(matches_ref)) if len(matches_ref) else 1.0

    # Check if there is any contiguous run >= 4 active windows (~8s) deviating by a non-harmonic shift >= bpm_thresh
    max_dev_run = 0
    cur_run = 0
    for v, act in zip(local_bpm, mask):
        if not act:
            cur_run = 0
            continue
        is_dev = (abs(float(v) - ref_bpm) >= bpm_thresh) and (not _is_harmonic_ratio(float(v), ref_bpm))
        if is_dev:
            cur_run += 1
            max_dev_run = max(max_dev_run, cur_run)
        else:
            cur_run = 0

    if frac_stable >= 0.80 and max_dev_run < 4:
        return [(0.0, duration_sec, round(ref_bpm, 1))]

    # Sample curve at 1.0s steps for DP change-point detection
    step_sec = 1.0
    grid_t = np.arange(0.0, duration_sec, step_sec)
    if len(grid_t) < 6:
        return [(0.0, duration_sec, round(ref_bpm, 1))]
    vals = np.interp(grid_t, frame_times, local_bpm)

    min_steps = max(4, int(round(min_seg_sec / step_sec)))
    n = len(vals)
    if n < 2 * min_steps:
        return [(0.0, duration_sec, round(ref_bpm, 1))]

    # Prefix sums for O(1) segment SSE cost
    csum = np.concatenate([[0.0], np.cumsum(vals)])
    csum2 = np.concatenate([[0.0], np.cumsum(vals * vals)])

    def seg_sse(a: int, b: int) -> float:
        length = b - a
        s = csum[b] - csum[a]
        s2 = csum2[b] - csum2[a]
        return max(0.0, float(s2 - (s * s) / length))

    penalty = (bpm_thresh ** 2) * (min_steps * 0.42)

    dp = np.full(n + 1, np.inf, dtype=np.float64)
    prev_idx = np.full(n + 1, -1, dtype=np.int32)
    dp[0] = -penalty

    for b in range(min_steps, n + 1):
        best_cost = seg_sse(0, b)
        best_a = 0
        for a in range(min_steps, b - min_steps + 1):
            c = dp[a] + seg_sse(a, b) + penalty
            if c < best_cost:
                best_cost = c
                best_a = a
        dp[b] = best_cost
        prev_idx[b] = best_a

    boundaries = [n]
    cur = n
    while cur > 0:
        a = int(prev_idx[cur])
        if a <= 0:
            boundaries.append(0)
            break
        boundaries.append(a)
        cur = a
    boundaries = sorted(set(boundaries))

    raw_segments: List[Tuple[float, float, float]] = []
    for a, b in zip(boundaries[:-1], boundaries[1:]):
        t0 = float(grid_t[a]) if a > 0 else 0.0
        t1 = float(grid_t[b]) if b < len(grid_t) else duration_sec
        med = float(np.median(vals[a:b]))
        raw_segments.append((t0, t1, med))

    # Merge adjacent segments within threshold or harmonic aliases (folding to the longer segment's BPM)
    merged: List[Tuple[float, float, float]] = []
    for seg in raw_segments:
        if merged:
            prev = merged[-1]
            diff = abs(prev[2] - seg[2])
            d1 = prev[1] - prev[0]
            d2 = seg[1] - seg[0]
            if _is_harmonic_ratio(prev[2], seg[2]):
                keep_bpm = prev[2] if d1 >= d2 else seg[2]
                merged[-1] = (prev[0], seg[1], keep_bpm)
                continue
            if diff < bpm_thresh * 0.85:
                new_bpm = (prev[2] * d1 + seg[2] * d2) / max(1e-6, d1 + d2)
                merged[-1] = (prev[0], seg[1], new_bpm)
                continue
        merged.append(seg)

    return [(s, e, round(b, 1)) for s, e, b in merged]


def _fit_linear_beat_grid(
    beat_times: List[float],
    target_bpm: float,
    t_start: float,
    t_end: float,
) -> Optional[Tuple[List[float], float]]:
    """
    If detected beats match a steady studio grid (high circular coherence & low residual),
    return (linear_beat_grid, best_bpm) covering [t_start, t_end]; otherwise return None.
    """
    if len(beat_times) < 8:
        return None
    bt = np.asarray(beat_times, dtype=np.float64)
    best_coh = -1.0
    best_bpm = target_bpm
    best_phase = 0.0

    for bpm in np.arange(max(40.0, target_bpm - 0.6), target_bpm + 0.61, 0.02):
        bd = 60.0 / bpm
        ang = 2.0 * np.pi * (bt / bd)
        mc = float(np.mean(np.cos(ang)))
        ms = float(np.mean(np.sin(ang)))
        coh = float(np.hypot(mc, ms))
        if coh > best_coh:
            best_coh = coh
            best_bpm = float(bpm)
            ph = (np.arctan2(ms, mc) / (2.0 * np.pi)) * bd
            if ph < 0.0:
                ph += bd
            best_phase = float(ph)

    bd = 60.0 / best_bpm
    residuals = ((bt - best_phase + 0.5 * bd) % bd) - 0.5 * bd
    med_abs = float(np.median(np.abs(residuals)))

    if (best_coh >= 0.68 and med_abs < 0.028) or (best_coh >= 0.72 and med_abs < 0.042):
        k0 = int(np.ceil((t_start - 0.001 - best_phase) / bd))
        first_t = best_phase + k0 * bd
        if first_t < 0.0:
            first_t += bd
        n_beats = max(1, int(np.floor((t_end - first_t) / bd)) + 1)
        return [float(first_t + i * bd) for i in range(n_beats)], round(best_bpm, 2)
    return None


def _smooth_beat_outliers(beats: List[float]) -> List[float]:
    """Replace isolated beat outliers whose IBI deviates >22% from the local median IBI."""
    if len(beats) < 6:
        return beats
    arr = np.asarray(beats, dtype=np.float64)
    ibis = np.diff(arr)
    med_ibi = float(np.median(ibis))
    if med_ibi <= 1e-4:
        return beats
    cleaned = [float(arr[0])]
    for i in range(1, len(arr)):
        dt = float(arr[i] - cleaned[-1])
        if dt < 0.78 * med_ibi:
            continue
        if dt > 1.22 * med_ibi:
            n_fill = max(1, int(round(dt / med_ibi)))
            step = dt / n_fill
            for j in range(1, n_fill + 1):
                cleaned.append(cleaned[-1] + step)
        else:
            cleaned.append(float(arr[i]))
    return cleaned


def _track_beats_per_segment(
    rhythm_sig: np.ndarray,
    sr: int,
    hop_length: int,
    coarse_segments: List[Tuple[float, float, float]],
) -> Tuple[List[float], List[Optional[float]]]:
    """
    Track beats accurately inside each coarse tempo segment using hard-locked bpm=seg_bpm.
    On steady studio segments, snaps to the best-fit linear beat grid to eliminate syncopation jitter.
    Returns (all_beats, fitted_bpms_per_segment).
    """
    duration = len(rhythm_sig) / float(sr)
    all_beats: List[float] = []
    fitted_bpms: List[Optional[float]] = []

    for t_start, t_end, seg_bpm in coarse_segments:
        s0 = max(0, int(round(t_start * sr)))
        s1 = min(len(rhythm_sig), int(round(t_end * sr)))
        chunk = rhythm_sig[s0:s1]
        if len(chunk) < sr * 1.0:
            fitted_bpms.append(None)
            continue

        oenv = librosa.onset.onset_strength(y=chunk, sr=sr, hop_length=hop_length)
        if float(np.max(oenv)) < 1e-6:
            beat_dur = 60.0 / max(40.0, seg_bpm)
            n_b = max(1, int(round((t_end - t_start) / beat_dur)))
            seg_beats = [t_start + i * beat_dur for i in range(n_b)]
            fitted_bpms.append(round(float(seg_bpm), 2))
        else:
            _, beat_frames = librosa.beat.beat_track(
                onset_envelope=oenv,
                sr=sr,
                hop_length=hop_length,
                bpm=float(seg_bpm),
                tightness=400,
                trim=False,
            )
            seg_beats = (librosa.frames_to_time(beat_frames, sr=sr, hop_length=hop_length) + t_start).tolist()

            linear_fit = _fit_linear_beat_grid(seg_beats, float(seg_bpm), t_start, t_end)
            if linear_fit is not None:
                seg_beats, best_bpm = linear_fit
                fitted_bpms.append(best_bpm)
            else:
                fitted_bpms.append(None)
                seg_beats = _smooth_beat_outliers(seg_beats)
                beat_dur = 60.0 / max(40.0, seg_bpm)
                if seg_beats:
                    while seg_beats[0] - beat_dur >= t_start - 0.12 * beat_dur:
                        seg_beats.insert(0, seg_beats[0] - beat_dur)
                    while seg_beats[-1] + beat_dur <= t_end - 0.25 * beat_dur:
                        seg_beats.append(seg_beats[-1] + beat_dur)
                else:
                    n_b = max(1, int(round((t_end - t_start) / beat_dur)))
                    seg_beats = [t_start + i * beat_dur for i in range(n_b)]

        for bt in seg_beats:
            if bt < 0.0 or bt > duration:
                continue
            if all_beats:
                min_gap = 0.55 * (60.0 / max(50.0, seg_bpm))
                if bt - all_beats[-1] < min_gap:
                    continue
            all_beats.append(float(bt))

    all_beats = sorted(set(all_beats))
    if len(all_beats) < 4:
        bpm = coarse_segments[0][2] if coarse_segments else 120.0
        beat_dur = 60.0 / max(40.0, bpm)
        all_beats = [i * beat_dur for i in range(max(4, int(duration / beat_dur)))]

    return all_beats, fitted_bpms


def _detect_downbeat_offset(
    rhythm_sig: np.ndarray,
    sr: int,
    beat_times: List[float],
    beats_per_bar: int = 4,
    full_audio: Optional[np.ndarray] = None,
) -> int:
    """
    Determine which beat phase (0..beats_per_bar-1) aligns best with musical downbeats
    using clipped onset attack, attack-gated low-band kick energy (25-160 Hz), and harmonic
    novelty across up to 240 beats so noisy live intros/applause cannot skew Bar 1.
    """
    if len(beat_times) < beats_per_bar * 2:
        return 0
    hop = 512
    oenv = librosa.onset.onset_strength(y=rhythm_sig, sr=sr, hop_length=hop)
    S = np.abs(librosa.stft(rhythm_sig, n_fft=2048, hop_length=hop))
    freqs = librosa.fft_frequencies(sr=sr, n_fft=2048)
    low_energy = np.mean(S[(freqs >= 25) & (freqs <= 160), :], axis=0)

    harm_mono = to_mono(full_audio) if full_audio is not None else rhythm_sig
    H_mag = np.abs(librosa.stft(harm_mono, n_fft=2048, hop_length=hop))
    edges = np.geomspace(60.0, min(4000.0, sr * 0.45), 13)
    spec_vec = np.zeros((12, H_mag.shape[1]), dtype=np.float32)
    for b_i in range(12):
        mask = (freqs >= edges[b_i]) & (freqs < edges[b_i + 1])
        if np.any(mask):
            spec_vec[b_i] = np.log1p(np.mean(H_mag[mask, :], axis=0) * 10.0)

    n = min(len(beat_times), 240)
    o_vals = np.zeros(n, dtype=np.float64)
    k_vals = np.zeros(n, dtype=np.float64)
    nov_vals = np.zeros(n, dtype=np.float64)
    beat_spec = np.zeros((n, 12), dtype=np.float64)
    win_spec = max(2, int(round(0.18 * sr / hop)))

    for idx, bt in enumerate(beat_times[:n]):
        fr = int(round(bt * sr / hop))
        lo = max(0, fr - 2)
        hi = min(len(oenv), fr + 3)
        if lo < hi:
            o_vals[idx] = float(np.max(oenv[lo:hi]))
            k_vals[idx] = float(np.max(low_energy[lo:hi]))
        sh_lo = max(0, fr)
        sh_hi = min(spec_vec.shape[1], fr + win_spec)
        if sh_lo < sh_hi:
            beat_spec[idx] = np.mean(spec_vec[:, sh_lo:sh_hi], axis=1)

    for idx in range(1, n):
        v0 = beat_spec[idx - 1]
        v1 = beat_spec[idx]
        n0 = float(np.linalg.norm(v0))
        n1 = float(np.linalg.norm(v1))
        if n0 > 1e-6 and n1 > 1e-6:
            nov_vals[idx] = max(0.0, 1.0 - float(np.dot(v0, v1) / (n0 * n1)))

    o_p90 = float(np.percentile(o_vals, 90)) if n else 0.0
    k_p90 = float(np.percentile(k_vals, 90)) if n else 0.0
    nov_p90 = float(np.percentile(nov_vals, 90)) if n else 0.0
    o_n = np.clip(o_vals / max(1e-6, o_p90), 0.0, 1.8)
    k_n = np.clip(k_vals / max(1e-6, k_p90), 0.0, 1.8)
    nov_n = np.clip(nov_vals / max(1e-6, nov_p90), 0.0, 1.8) if nov_p90 > 1e-6 else np.zeros(n, dtype=np.float64)

    kick_attack = np.sqrt(np.maximum(0.0, o_n * k_n))
    if beats_per_bar == 6:
        beat_score = 0.25 * o_n + 0.45 * kick_attack + 0.30 * nov_n
    else:
        beat_score = 0.40 * o_n + 0.40 * kick_attack + 0.20 * nov_n

    act = o_vals > (o_p90 * 0.10)
    scores = np.zeros(beats_per_bar, dtype=np.float64)
    for p in range(beats_per_bar):
        p_vals = beat_score[p::beats_per_bar]
        p_act = act[p::beats_per_bar]
        sel = p_vals[p_act] if np.any(p_act) else p_vals
        if len(sel) > 0:
            scores[p] = 0.55 * float(np.median(sel)) + 0.45 * float(np.mean(sel))
    return int(np.argmax(scores))


def detect_time_signature(
    rhythm_sig: np.ndarray,
    full_audio: np.ndarray,
    sr: int,
    beat_times: List[float],
    global_bpm: float = 120.0,
) -> Tuple[int, int]:
    """
    Detect dominant time signature (num, den) across active beats using beat-synchronous
    onset strength, low-band kick energy (25-150 Hz), and harmonic/spectral novelty.
    Supports 2/4, 3/4, 4/4, 5/4, and 6/8. Defaults conservatively to (4, 4).
    """
    if len(beat_times) < 12 or len(rhythm_sig) < sr * 2:
        return 4, 4

    hop = 512
    oenv = librosa.onset.onset_strength(y=rhythm_sig, sr=sr, hop_length=hop)
    S_mag = np.abs(librosa.stft(rhythm_sig, n_fft=2048, hop_length=hop))
    freqs = librosa.fft_frequencies(sr=sr, n_fft=2048)
    low_band = np.mean(S_mag[(freqs >= 25.0) & (freqs <= 150.0), :], axis=0)

    # Full-mix spectral band energy (log-compressed) captures Bar-1 chord changes even when kick repeats evenly
    harm_mono = to_mono(full_audio)
    H_mag = np.abs(librosa.stft(harm_mono, n_fft=2048, hop_length=hop))
    # 12 coarse log-spaced spectral bins from 60 Hz to 4 kHz for fast harmonic novelty
    edges = np.geomspace(60.0, min(4000.0, sr * 0.45), 13)
    spec_vec = np.zeros((12, H_mag.shape[1]), dtype=np.float32)
    for b_i in range(12):
        mask = (freqs >= edges[b_i]) & (freqs < edges[b_i + 1])
        if np.any(mask):
            spec_vec[b_i] = np.log1p(np.mean(H_mag[mask, :], axis=0) * 10.0)

    n_beats = min(len(beat_times), 180)
    beat_o = np.zeros(n_beats, dtype=np.float64)
    beat_k = np.zeros(n_beats, dtype=np.float64)
    beat_nov = np.zeros(n_beats, dtype=np.float64)
    beat_spec = np.zeros((n_beats, 12), dtype=np.float64)

    for i, bt in enumerate(beat_times[:n_beats]):
        fr = int(round(bt * sr / hop))
        lo = max(0, fr - 2)
        hi = min(len(oenv), fr + 3)
        if lo < hi:
            beat_o[i] = float(np.max(oenv[lo:hi]))
            beat_k[i] = float(np.max(low_band[lo:hi]))
        # Average spectrum across the first ~180 ms of the beat for chord-change novelty
        sh_lo = max(0, fr)
        sh_hi = min(spec_vec.shape[1], fr + max(2, int(round(0.18 * sr / hop))))
        if sh_lo < sh_hi:
            beat_spec[i] = np.mean(spec_vec[:, sh_lo:sh_hi], axis=1)

    for i in range(1, n_beats):
        v0 = beat_spec[i - 1]
        v1 = beat_spec[i]
        n0 = float(np.linalg.norm(v0))
        n1 = float(np.linalg.norm(v1))
        if n0 > 1e-6 and n1 > 1e-6:
            cos_sim = float(np.dot(v0, v1) / (n0 * n1))
            beat_nov[i] = max(0.0, 1.0 - cos_sim)

    def _norm01(arr: np.ndarray) -> np.ndarray:
        p95 = float(np.percentile(arr, 95)) if len(arr) else 0.0
        if p95 <= 1e-6:
            return np.zeros_like(arr)
        return np.clip(arr / p95, 0.0, 2.0)

    # Focus on active beats above 10% energy floor
    act_mask = beat_o > (float(np.percentile(beat_o, 90)) * 0.10)
    if int(np.sum(act_mask)) < 12:
        return 4, 4

    accent = 0.38 * _norm01(beat_o) + 0.42 * _norm01(beat_k) + 0.20 * _norm01(beat_nov)
    kick_n = _norm01(beat_k)

    # Zero-mean normalized autocorrelation in the beat domain
    acc_zm = accent - float(np.mean(accent[act_mask]))
    acc_zm[~act_mask] = 0.0
    acc_std = float(np.std(accent[act_mask])) + 1e-6
    denom = float(np.sum(acc_zm * acc_zm)) + 1e-9

    kick_zm = kick_n - float(np.mean(kick_n[act_mask]))
    kick_zm[~act_mask] = 0.0
    kick_denom = float(np.sum(kick_zm * kick_zm)) + 1e-9

    ac: Dict[int, float] = {}
    k_ac: Dict[int, float] = {}
    contrast: Dict[int, float] = {}
    score: Dict[int, float] = {}

    for m in (2, 3, 4, 5, 6, 7):
        if n_beats <= m + 4:
            ac[m] = 0.0
            k_ac[m] = 0.0
            contrast[m] = 0.0
            score[m] = 0.0
            continue
        ac_raw = float(np.sum(acc_zm[:-m] * acc_zm[m:])) / max(1e-9, denom * ((n_beats - m) / float(n_beats)))
        k_raw = float(np.sum(kick_zm[:-m] * kick_zm[m:])) / max(1e-9, kick_denom * ((n_beats - m) / float(n_beats)))
        ac[m] = max(0.0, ac_raw)
        k_ac[m] = max(0.0, k_raw)

        # Best-phase downbeat contrast over active beats
        best_c = 0.0
        for phase in range(m):
            p_mask = np.zeros(n_beats, dtype=bool)
            p_mask[phase::m] = True
            on_p = accent[p_mask & act_mask]
            off_p = accent[(~p_mask) & act_mask]
            if len(on_p) >= 2 and len(off_p) >= 2:
                c_val = (float(np.mean(on_p)) - float(np.mean(off_p))) / acc_std
                if c_val > best_c:
                    best_c = c_val
        contrast[m] = max(0.0, best_c)
        score[m] = 0.50 * ac[m] + 0.15 * k_ac[m] + 0.35 * contrast[m]

    # 3/4 vs 6/8 discrimination
    if score[3] > score[4] * 1.06 and score[3] > score[2] * 1.05:
        if ac[6] > ac[3] * 1.05 or (global_bpm >= 145.0 and ac[6] >= ac[3] * 0.96):
            return 6, 8
        return 3, 4

    # Direct 6/8 compound meter (when 6-beat cycle clearly dominates 4/4, 3/4, and 2/4)
    if (
        ac[6] > max(ac[4], ac[2]) * 1.10
        and score[6] > score[4] * 1.08
        and ac[6] >= ac[3] * 1.03
    ):
        return 6, 8

    # 7/8 asymmetric meter
    if score[7] > max(score[4], score[3], score[2], score[5], score[6]) * 1.14 and ac[7] > 0.22:
        return 7, 8

    # 5/4 asymmetric meter
    if score[5] > max(score[4], score[3], score[2]) * 1.14 and ac[5] > 0.20:
        return 5, 4

    # 2/4 duple meter: kick repeats symmetrically every 2 beats AND harmonic/spectral novelty repeats every 2 beats
    # (in 4/4, beat 3 is weaker/different from beat 1, so kick/novelty lag 4 strongly dominates lag 2)
    if (
        k_ac[2] > 0.65
        and k_ac[2] >= k_ac[4] * 0.95
        and score[2] >= score[4] * 0.97
        and score[2] > score[3] * 1.15
    ):
        return 2, 4

    return 4, 4


def analyze_tempo_regions(
    stems: Dict[str, np.ndarray],
    full_audio: np.ndarray,
    sr: int,
    count_in_bars: int = 1,
    tempo_change_sensitivity: float = 0.5,
    force_single_bpm: Optional[float] = None,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    analysis_window_samples: Optional[Tuple[int, int]] = None,
    oracle_beats_orig: Optional[List[float]] = None,
) -> TempoAnalysisResult:
    """
    Detect beats, bar grid, and tempo regions across the active audio window, then map all
    *_orig timestamps back into immutable full source sample coordinates before building the
    quantized tempo map.
    """
    hop_length = 256
    full_num_samples = int(full_audio.shape[1]) if full_audio.ndim == 2 else int(len(full_audio))
    if full_num_samples <= 0:
        raise ValueError("Áudio vazio recebido para análise de andamento.")
    full_duration_orig = full_num_samples / float(sr)

    if analysis_window_samples is not None:
        win_start = max(0, min(full_num_samples - 1, int(analysis_window_samples[0])))
        win_end = max(win_start + 1, min(full_num_samples, int(analysis_window_samples[1])))
    else:
        win_start, win_end = 0, full_num_samples

    offset_sec = win_start / float(sr)
    if win_start > 0 or win_end < full_num_samples:
        work_audio = full_audio[:, win_start:win_end]
        work_stems = {k: v[:, win_start:win_end] for k, v in stems.items()}
    else:
        work_audio = full_audio
        work_stems = stems

    duration_orig = work_audio.shape[1] / float(sr)

    if progress_cb:
        progress_cb(0.15, "Analisando batidas e curva de andamento local...")

    rhythm_sig = _build_rhythm_signal(work_stems, work_audio)
    oenv = librosa.onset.onset_strength(y=rhythm_sig, sr=sr, hop_length=hop_length)
    kick_env = _build_kick_envelope(work_stems, work_audio, sr, hop_length)
    frame_times, local_bpm, global_bpm, active_mask = _estimate_local_tempo_curve(
        oenv, sr, hop_length, kick_env=kick_env
    )

    if force_single_bpm and force_single_bpm > 30:
        coarse_segments = [(0.0, duration_orig, float(force_single_bpm))]
    else:
        coarse_segments = _detect_coarse_tempo_segments(
            frame_times,
            local_bpm,
            duration_orig,
            sensitivity=tempo_change_sensitivity,
            global_bpm=global_bpm,
            active_mask=active_mask,
        )

    if progress_cb:
        progress_cb(0.45, f"Mapeando batidas em {len(coarse_segments)} região(ões) de andamento...")

    if oracle_beats_orig and not (force_single_bpm and force_single_bpm > 30):
        shifted_oracle = [
            float(t) - offset_sec
            for t in oracle_beats_orig
            if (offset_sec - 0.05) <= float(t) <= (offset_sec + duration_orig + 0.5)
        ]
        shifted_oracle = [max(0.0, t) for t in shifted_oracle]
        if len(shifted_oracle) >= 8:
            beats_orig = shifted_oracle
            ivs = np.diff(beats_orig)
            med_iv = float(np.median(ivs[ivs > 0.1])) if np.any(ivs > 0.1) else 0.5
            oracle_bpm = round(60.0 / max(0.25, med_iv), 2)
            coarse_segments = [(0.0, duration_orig, oracle_bpm)]
            steady_single_bpm = oracle_bpm
        else:
            beats_orig, fitted_bpms = _track_beats_per_segment(rhythm_sig, sr, hop_length, coarse_segments)
            steady_single_bpm = fitted_bpms[0] if (len(coarse_segments) == 1 and len(fitted_bpms) == 1 and fitted_bpms[0] is not None) else None
    else:
        beats_orig, fitted_bpms = _track_beats_per_segment(rhythm_sig, sr, hop_length, coarse_segments)
        steady_single_bpm = fitted_bpms[0] if (len(coarse_segments) == 1 and len(fitted_bpms) == 1 and fitted_bpms[0] is not None) else None

    # Detect time signature (2/4, 3/4, 4/4, 5/4, 6/8) before downbeat alignment and bar packing
    ref_bpm_for_meter = float(coarse_segments[0][2]) if coarse_segments else float(global_bpm)
    beats_per_bar, time_sig_den = detect_time_signature(
        rhythm_sig=rhythm_sig,
        full_audio=work_audio,
        sr=sr,
        beat_times=beats_orig,
        global_bpm=ref_bpm_for_meter,
    )
    offset = _detect_downbeat_offset(
        rhythm_sig,
        sr,
        beats_orig,
        beats_per_bar=beats_per_bar,
        full_audio=work_audio,
    )
    if offset > 0 and len(beats_orig) > offset + beats_per_bar:
        # Only drop leading pickup beats if they occur very early (< 2.5s)
        if beats_orig[offset] < 2.5:
            beats_orig = beats_orig[offset:]

    # Ensure we cover the full audio tail with beats
    last_bpm = coarse_segments[-1][2] if coarse_segments else 120.0
    last_beat_dur = 60.0 / max(40.0, last_bpm)
    while beats_orig[-1] + last_beat_dur < duration_orig - 0.15 * last_beat_dur:
        beats_orig.append(beats_orig[-1] + last_beat_dur)

    # Pad to complete final bar (never clamp backwards below the previous beat)
    rem = len(beats_orig) % beats_per_bar
    if rem != 0:
        needed = beats_per_bar - rem
        for _ in range(needed):
            beats_orig.append(beats_orig[-1] + last_beat_dur)

    total_bars = max(1, len(beats_orig) // beats_per_bar)

    # Compute per-bar raw BPM from detected beat intervals
    bar_raw_bpms: List[float] = []
    bar_start_orig: List[float] = []
    bar_end_orig: List[float] = []
    for b in range(total_bars):
        i0 = b * beats_per_bar
        i1 = min(len(beats_orig) - 1, (b + 1) * beats_per_bar)
        t0 = beats_orig[i0]
        if (b + 1) * beats_per_bar < len(beats_orig):
            t1 = beats_orig[(b + 1) * beats_per_bar]
            n_intervals = beats_per_bar
        else:
            t1 = max(duration_orig, beats_orig[-1] + last_beat_dur)
            n_intervals = beats_per_bar
        bar_start_orig.append(t0)
        bar_end_orig.append(t1)
        avg_beat = max(0.25, (t1 - t0) / n_intervals)
        bar_raw_bpms.append(round(60.0 / avg_beat, 2))

    # Snap coarse tempo regions strictly to bar boundaries!
    regions: List[TempoRegion] = []
    if force_single_bpm and force_single_bpm > 30:
        regions.append(
            TempoRegion(
                id="reg_1",
                name="-",
                start_bar=1,
                end_bar=total_bars + 1,
                original_bpm=round(float(np.median(bar_raw_bpms)), 1),
                target_bpm=float(int(round(max(40.0, min(240.0, float(force_single_bpm)))))),
                time_signature_num=beats_per_bar,
                time_signature_den=time_sig_den,
                start_time_orig=0.0,
                end_time_orig=duration_orig,
                color=REGION_PALETTE[0],
                section_type="parte",
            )
        )
    else:
        # Map each coarse segment boundary to the nearest bar start
        bar_boundaries = [0]
        for seg_idx in range(1, len(coarse_segments)):
            t_change = coarse_segments[seg_idx][0]
            nearest_bar = int(np.argmin([abs(t - t_change) for t in bar_start_orig]))
            # Keep at least 2 bars per region
            if nearest_bar >= bar_boundaries[-1] + 2 and nearest_bar <= total_bars - 2:
                bar_boundaries.append(nearest_bar)
        bar_boundaries.append(total_bars)

        for idx, (b0, b1) in enumerate(zip(bar_boundaries[:-1], bar_boundaries[1:])):
            med_bpm = float(np.median(bar_raw_bpms[b0:b1]))
            # Opção C: snap target BPM to exact integer (multiple of 5 when within +/-1.5 BPM), preserving measured original_bpm
            if len(bar_boundaries) == 2 and steady_single_bpm is not None:
                quant_bpm = snap_target_bpm(float(steady_single_bpm))
                orig_bpm_val = round(float(steady_single_bpm), 2)
            else:
                quant_bpm = snap_target_bpm(med_bpm)
                orig_bpm_val = round(med_bpm, 1)
            t0_orig = 0.0 if idx == 0 else bar_start_orig[b0]
            t1_orig = duration_orig if idx == len(bar_boundaries) - 2 else bar_start_orig[b1]
            regions.append(
                TempoRegion(
                    id=f"reg_{idx + 1}",
                    name="-" if len(bar_boundaries) == 2 else f"Região {idx + 1}",
                    start_bar=b0 + 1,
                    end_bar=b1 + 1,
                    original_bpm=orig_bpm_val,
                    target_bpm=quant_bpm,
                    time_signature_num=beats_per_bar,
                    time_signature_den=time_sig_den,
                    start_time_orig=round(t0_orig, 4),
                    end_time_orig=round(t1_orig, 4),
                    color=REGION_PALETTE[idx % len(REGION_PALETTE)],
                    section_type="parte",
                )
            )

    # Map all *_orig timestamps back into immutable source/raw_stems coordinates
    if offset_sec > 0.0:
        beats_orig = [t + offset_sec for t in beats_orig]
        for reg in regions:
            reg.start_time_orig = round(reg.start_time_orig + offset_sec, 4)
            reg.end_time_orig = round(reg.end_time_orig + offset_sec, 4)
    if regions:
        regions[-1].end_time_orig = round(full_duration_orig, 4)

    if progress_cb:
        progress_cb(0.85, "Construindo mapa de quantização por região...")

    return build_quantized_grid_from_regions(
        regions=regions,
        beats_orig=beats_orig,
        bar_raw_bpms=bar_raw_bpms,
        duration_orig=full_duration_orig,
        sr=sr,
        count_in_bars=count_in_bars,
    )


def build_quantized_grid_from_regions(
    regions: List[TempoRegion],
    beats_orig: List[float],
    bar_raw_bpms: Optional[List[float]],
    duration_orig: float,
    sr: int,
    count_in_bars: int = 1,
    lead_in_beats: Optional[int] = None,
) -> TempoAnalysisResult:
    """
    Given a list of TempoRegions (either auto-detected or user-edited with custom BPM/meter/splits),
    compute the exact quantized beat grid, bar start times, count-in duration, and sample-accurate
    RubberBand timemap pairs!
    """
    regions = sorted(regions, key=lambda r: r.start_bar)
    total_bars = max(r.end_bar - 1 for r in regions)

    first_reg = regions[0]
    count_in_beats = (
        max(0, int(lead_in_beats))
        if lead_in_beats is not None
        else max(0, int(count_in_bars)) * first_reg.time_signature_num
    )
    count_in_dur = count_in_beats * (60.0 / first_reg.target_bpm)

    # Walk bar-by-bar, assigning exact quantized times starting at t=0 (music space) and t=count_in_dur (export space)
    beat_times_quant_music: List[float] = []
    beat_times_orig_aligned: List[float] = []
    bar_start_times_quant: List[float] = []
    bpm_curve: List[BpmCurvePoint] = []

    # Helper to estimate original time for any bar boundary cleanly
    orig_beats_total = max(1, len(beats_orig))

    cur_quant_music = 0.0
    orig_beat_cursor = 0

    for reg_idx, reg in enumerate(regions):
        reg_start_music = cur_quant_music
        reg.start_time_quant = round(count_in_dur + reg_start_music, 4)
        n_bars = max(1, reg.end_bar - reg.start_bar)
        beat_dur_q = 60.0 / max(30.0, reg.target_bpm)

        # Determine original time span for this region
        reg_orig_start = reg.start_time_orig
        reg_orig_end = reg.end_time_orig
        if reg_orig_end <= reg_orig_start:
            # Fallback proportionally if user created a brand-new split without explicit orig times
            reg_orig_start = duration_orig * ((reg.start_bar - 1) / max(1, total_bars))
            reg_orig_end = duration_orig * ((reg.end_bar - 1) / max(1, total_bars))
            reg.start_time_orig = round(reg_orig_start, 4)
            reg.end_time_orig = round(reg_orig_end, 4)

        reg_total_beats = n_bars * reg.time_signature_num

        # Pick original beat timestamps inside this region if count matches; otherwise interpolate smoothly
        candidate_orig_beats = [
            bt for bt in beats_orig
            if (bt >= reg_orig_start - 0.08) and (bt < reg_orig_end - 0.04)
        ]
        use_detected_beats = (
            len(candidate_orig_beats) >= max(4, int(reg_total_beats * 0.85))
            and len(candidate_orig_beats) <= int(reg_total_beats * 1.15)
        )

        for local_bar in range(n_bars):
            global_bar = reg.start_bar + local_bar
            bar_start_times_quant.append(round(count_in_dur + cur_quant_music, 4))
            raw_bpm_val = (
                bar_raw_bpms[global_bar - 1]
                if bar_raw_bpms and (global_bar - 1) < len(bar_raw_bpms)
                else reg.original_bpm
            )
            bpm_curve.append(
                BpmCurvePoint(
                    bar=global_bar,
                    time_quant=round(count_in_dur + cur_quant_music, 4),
                    raw_bpm=round(float(raw_bpm_val), 1),
                    quantized_bpm=round(float(reg.target_bpm), 1),
                )
            )
            for b_in_bar in range(reg.time_signature_num):
                local_beat_idx = local_bar * reg.time_signature_num + b_in_bar
                beat_times_quant_music.append(cur_quant_music)

                if use_detected_beats and local_beat_idx < len(candidate_orig_beats):
                    t_o = candidate_orig_beats[local_beat_idx]
                else:
                    frac = local_beat_idx / max(1, reg_total_beats)
                    t_o = reg_orig_start + frac * (reg_orig_end - reg_orig_start)
                beat_times_orig_aligned.append(t_o)
                cur_quant_music += beat_dur_q
                orig_beat_cursor += 1

        reg.end_time_quant = round(count_in_dur + cur_quant_music, 4)

    total_music_quant = cur_quant_music
    total_duration_quant = count_in_dur + total_music_quant

    # Build strictly monotonic sample-accurate RubberBand timemap pairs in post-first-beat space
    # so Bar 1 Beat 1 maps to (0, 0) without squashing the leading pickup/intro!
    first_beat_orig_sec = float(beat_times_orig_aligned[0]) if beat_times_orig_aligned else 0.0
    orig_total_samples = int(round(duration_orig * sr))
    origin_sample = max(0, min(max(0, orig_total_samples - 1024), int(round(first_beat_orig_sec * sr))))
    orig_body_samples = max(1, orig_total_samples - origin_sample)
    quant_total_samples = int(round(total_music_quant * sr))

    # Build bar-level anchors (prevents beat-to-beat micro-jitter warps while locking every bar)
    bar_anchor_beats = set()
    cursor_b = 0
    for reg in regions:
        n_bars = max(1, reg.end_bar - reg.start_bar)
        for local_bar in range(n_bars):
            bar_anchor_beats.add(cursor_b + local_bar * reg.time_signature_num)
        cursor_b += n_bars * reg.time_signature_num

    timemap_pairs: List[Tuple[int, int]] = [(0, 0)]
    prev_o, prev_q = 0, 0
    min_step = int(0.05 * sr)
    for b_idx, (t_o, t_q) in enumerate(zip(beat_times_orig_aligned, beat_times_quant_music)):
        if b_idx == 0 or (b_idx not in bar_anchor_beats):
            continue
        s_o = int(round(t_o * sr)) - origin_sample
        s_q = int(round(t_q * sr))
        if s_o > prev_o + min_step and s_q > prev_q + min_step:
            if s_o < orig_body_samples - min_step and s_q < quant_total_samples - min_step:
                ratio = (s_q - prev_q) / max(1, (s_o - prev_o))
                if 0.55 <= ratio <= 1.85:
                    timemap_pairs.append((s_o, s_q))
                    prev_o, prev_q = s_o, s_q

    if orig_body_samples > prev_o and quant_total_samples > prev_q:
        timemap_pairs.append((orig_body_samples, quant_total_samples))

    # Weighted average BPM across all regions
    total_beats_all = sum((r.end_bar - r.start_bar) * r.time_signature_num for r in regions)
    avg_bpm = (total_beats_all / max(1e-6, total_music_quant)) * 60.0
    unique_bpms = {r.target_bpm for r in regions}
    if len(unique_bpms) == 1:
        only_bpm = next(iter(unique_bpms))
        avg_bpm_out = float(int(round(only_bpm))) if float(only_bpm).is_integer() else round(float(only_bpm), 1)
    else:
        avg_bpm_out = round(avg_bpm, 1)

    # Quantized beat times in full export timeline (including count-in offset)
    beat_times_quant_full = [round(count_in_dur + t, 4) for t in beat_times_quant_music]

    return TempoAnalysisResult(
        regions=regions,
        beat_times_orig=[round(t, 4) for t in beat_times_orig_aligned],
        beat_times_quant=beat_times_quant_full,
        bar_start_times_quant=bar_start_times_quant,
        bpm_curve=bpm_curve,
        count_in_duration_sec=round(count_in_dur, 4),
        total_bars=total_bars,
        total_duration_quant=round(total_duration_quant, 4),
        average_bpm=avg_bpm_out,
        timemap_pairs=timemap_pairs,
        first_beat_orig_sec=round(first_beat_orig_sec, 4),
    )


def run_rubberband_cli(
    audio: np.ndarray,
    sr: int,
    extra_args: List[str],
    target_samples: Optional[int] = None,
    cancel_event: Optional[object] = None,
    process_cb: Optional[object] = None,
) -> np.ndarray:
    """
    Shared RubberBand R3 subprocess wrapper reused by tempo warping and pitch transposition.
    Supports optional cancel_event (threading.Event-like with .is_set()) and process_cb(popen|None).
    """
    rb_bin = shutil.which("rubberband")
    if not rb_bin:
        raise FileNotFoundError("Ferramenta rubberband não encontrada neste computador.")

    with tempfile.TemporaryDirectory(prefix="maestro_rb_") as tmpdir:
        tmp = Path(tmpdir)
        in_wav = tmp / "in.wav"
        out_wav = tmp / "out.wav"

        peak = float(np.max(np.abs(audio))) if audio.size else 0.0
        pre_scale = (0.90 / peak) if peak > 0.90 else 1.0
        scaled_in = (audio * pre_scale).astype(np.float32) if pre_scale < 1.0 else audio

        save_audio_wav(in_wav, scaled_in, sr=sr, bit_depth=32, peak_limit=False)
        cmd = [rb_bin, "-3", *extra_args, "--quiet", str(in_wav), str(out_wav)]

        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        if callable(process_cb):
            process_cb(proc)
        try:
            while proc.poll() is None:
                if cancel_event is not None and callable(getattr(cancel_event, "is_set", None)) and cancel_event.is_set():
                    try:
                        proc.terminate()
                        proc.wait(timeout=2.0)
                    except Exception:
                        try:
                            proc.kill()
                        except Exception:
                            pass
                    raise RuntimeError("Operação cancelada pelo usuário.")
                try:
                    proc.wait(timeout=0.05)
                except subprocess.TimeoutExpired:
                    continue
            _stdout, stderr = proc.communicate()
        finally:
            if callable(process_cb):
                process_cb(None)

        if proc.returncode != 0 or not out_wav.exists():
            raise RuntimeError(f"rubberband falhou (code={proc.returncode}): {(stderr or '').strip()[:300]}")

        warped, _ = load_audio_stereo(out_wav, sr=sr)
        if pre_scale < 1.0:
            warped = (warped * (1.0 / pre_scale)).astype(np.float32)
        if target_samples is not None:
            return pad_or_trim(warped, target_samples)
        return warped


def _warp_audio_rubberband(
    audio: np.ndarray,
    sr: int,
    timemap_pairs: List[Tuple[int, int]],
    is_percussive: bool = False,
) -> np.ndarray:
    """
    Time-warp stereo audio using RubberBand R3 engine with an exact sample-level timemap.
    Guarantees phase-locked, artifact-free per-region beat quantization!
    """
    target_samples = timemap_pairs[-1][1]
    rb_bin = shutil.which("rubberband")
    if not rb_bin or len(timemap_pairs) < 2:
        return _warp_audio_librosa_fallback(audio, sr, timemap_pairs)

    with tempfile.TemporaryDirectory(prefix="maestro_rb_map_") as tmpdir:
        map_file = Path(tmpdir) / "timemap.txt"
        with open(map_file, "w", encoding="utf-8") as f:
            for s_in, s_out in timemap_pairs:
                f.write(f"{s_in} {s_out}\n")
        target_duration_sec = target_samples / float(sr)
        try:
            return run_rubberband_cli(
                audio=audio,
                sr=sr,
                extra_args=["-D", f"{target_duration_sec:.6f}", "--timemap", str(map_file)],
                target_samples=target_samples,
            )
        except Exception:
            return _warp_audio_librosa_fallback(audio, sr, timemap_pairs)


def _warp_audio_librosa_fallback(
    audio: np.ndarray,
    sr: int,
    timemap_pairs: List[Tuple[int, int]],
) -> np.ndarray:
    """Fallback piecewise phase-vocoder warping if rubberband binary is unavailable."""
    target_samples = timemap_pairs[-1][1]
    out = np.zeros((2, target_samples), dtype=np.float32)
    for (o0, q0), (o1, q1) in zip(timemap_pairs[:-1], timemap_pairs[1:]):
        seg = audio[:, o0:o1]
        if seg.shape[1] < 64 or (q1 - q0) < 64:
            continue
        rate = seg.shape[1] / float(q1 - q0)
        rate = float(np.clip(rate, 0.5, 2.0))
        wl = librosa.effects.time_stretch(seg[0], rate=rate)
        wr = librosa.effects.time_stretch(seg[1], rate=rate)
        seg_len = min(q1 - q0, len(wl), len(wr))
        out[0, q0 : q0 + seg_len] = wl[:seg_len]
        out[1, q0 : q0 + seg_len] = wr[:seg_len]
    return out


def should_bypass_quantization(
    analysis: TempoAnalysisResult,
    sr: int,
    max_drift_ms: float = 4.0,
) -> Tuple[bool, float]:
    """
    Determine whether RubberBand R3 can be safely bypassed with zero audible click drift.
    Checks single-region steady tempo AND maximum cumulative error across interior bar anchors
    (excluding the final bar-completion padding pair).
    """
    pairs = analysis.timemap_pairs
    interior = pairs[:-1] if len(pairs) >= 2 else pairs
    if not interior:
        return len(analysis.regions) == 1, 0.0
    max_err_samples = max(abs(int(s_q) - int(s_o)) for s_o, s_q in interior)
    max_err_ms = round((max_err_samples / float(max(1, sr))) * 1000.0, 3)
    can_bypass = (len(analysis.regions) == 1) and (max_err_ms <= max_drift_ms)
    return can_bypass, max_err_ms


def project_orig_to_quant_samples(
    orig_sample: int,
    origin_sample: int,
    timemap_pairs: List[Tuple[int, int]],
    bypass: bool,
    final_ratio: float = 1.0,
) -> int:
    """
    Map a source-domain sample index to post-origin quantized sample offset without distorting
    the RubberBand final stretch ratio.
    """
    body_offset = max(0, int(orig_sample) - int(origin_sample))
    if bypass or len(timemap_pairs) < 2:
        return body_offset
    for (o0, q0), (o1, q1) in zip(timemap_pairs[:-1], timemap_pairs[1:]):
        if body_offset <= o1:
            span_o = max(1, o1 - o0)
            frac = max(0.0, min(1.0, (body_offset - o0) / float(span_o)))
            return max(0, int(round(q0 + frac * (q1 - q0))))
    last_o, last_q = timemap_pairs[-1]
    extra_o = body_offset - last_o
    return max(0, int(round(last_q + extra_o * final_ratio)))


def resolve_head_trim_bar_anchor(
    eff_trim_start: int,
    origin_sample: int,
    analysis: TempoAnalysisResult,
    sr: int,
    bypass: bool,
    final_ratio: float = 1.0,
) -> Tuple[int, int, int]:
    """
    Resolve (trimmed_leading_bars, active_bar_quant_start_samples, cut_quant_rel_samples).
    When eff_trim_start <= origin_sample, returns (0, 0, 0).
    When eff_trim_start > origin_sample, anchors active playback on the first surviving
    bar boundary >= cut point so Click stays 100% phase-locked to the band.
    """
    if int(eff_trim_start) <= int(origin_sample) or not analysis.bar_start_times_quant:
        return 0, 0, 0
    cut_q = project_orig_to_quant_samples(
        orig_sample=int(eff_trim_start),
        origin_sample=int(origin_sample),
        timemap_pairs=analysis.timemap_pairs,
        bypass=bypass,
        final_ratio=final_ratio,
    )
    bar_rel_samples = [
        max(0, int(round((float(t) - float(analysis.count_in_duration_sec)) * sr)))
        for t in analysis.bar_start_times_quant
    ]
    tol = int(0.002 * sr)
    for b_idx, bar_s in enumerate(bar_rel_samples):
        if bar_s >= cut_q - tol:
            return b_idx, int(bar_s), int(cut_q)
    last_idx = max(0, len(bar_rel_samples) - 1)
    return last_idx, int(bar_rel_samples[last_idx]), int(cut_q)


def build_shifted_regions_for_trim(
    regions: List[TempoRegion],
    trimmed_leading_bars: int,
    active_bar_quant_start_sec: float,
    lead_in_sec: float,
) -> List[TempoRegion]:
    """Build shifted active TempoRegions view for Click/Regência synthesis without mutating originals."""
    if trimmed_leading_bars <= 0:
        return regions
    first_active_bar = 1 + int(trimmed_leading_bars)
    out: List[TempoRegion] = []
    for r in regions:
        if r.end_bar <= first_active_bar:
            continue
        new_start_bar = max(1, r.start_bar - trimmed_leading_bars)
        new_end_bar = max(new_start_bar + 1, r.end_bar - trimmed_leading_bars)
        new_start_t = round(max(lead_in_sec, r.start_time_quant - active_bar_quant_start_sec), 4)
        new_end_t = round(max(new_start_t + 0.01, r.end_time_quant - active_bar_quant_start_sec), 4)
        out.append(
            r.model_copy(
                update={
                    "start_bar": new_start_bar,
                    "end_bar": new_end_bar,
                    "start_time_quant": new_start_t,
                    "end_time_quant": new_end_t,
                }
            )
        )
    return out


def build_orig_to_quant_anchors(
    origin_sample: int,
    source_num_samples: int,
    timemap_pairs: List[Tuple[int, int]],
    bypass: bool,
    final_ratio: float,
    lead_in_sec: float,
    active_bar_quant_start_sec: float,
    sr: int,
) -> List[Tuple[int, float]]:
    """
    Build monotonic (orig_sample, active_timeline_sec) anchors for exact bidirectional
    trim coordinate projection between TrimPanel (source samples) and TimelineWorkspace (quant sec).
    """
    sr_f = float(max(1, sr))
    total_src = max(1, int(source_num_samples))
    orig_s = max(0, min(total_src, int(origin_sample)))

    def _body_to_sec(body_q_samples: float) -> float:
        return round(lead_in_sec + (body_q_samples / sr_f) - active_bar_quant_start_sec, 5)

    anchors: List[Tuple[int, float]] = []
    if orig_s > 0:
        anchors.append((0, _body_to_sec(-orig_s)))
    anchors.append((orig_s, _body_to_sec(0.0)))

    if not bypass and len(timemap_pairs) >= 2:
        for o_off, q_off in timemap_pairs[1:]:
            s = min(total_src, orig_s + int(o_off))
            if s <= anchors[-1][0]:
                continue
            anchors.append((s, _body_to_sec(float(q_off))))

    if anchors[-1][0] < total_src:
        tail_q = project_orig_to_quant_samples(
            orig_sample=total_src,
            origin_sample=orig_s,
            timemap_pairs=timemap_pairs,
            bypass=bypass,
            final_ratio=final_ratio,
        )
        anchors.append((total_src, _body_to_sec(float(tail_q))))
    return anchors


def project_orig_to_quant_sec(orig_sample: int, anchors: List[Tuple[int, float]]) -> float:
    if not anchors:
        return 0.0
    s = float(orig_sample)
    if s <= anchors[0][0]:
        if len(anchors) >= 2 and anchors[1][0] > anchors[0][0]:
            slope = (anchors[1][1] - anchors[0][1]) / float(anchors[1][0] - anchors[0][0])
            return anchors[0][1] + (s - anchors[0][0]) * slope
        return anchors[0][1]
    for (s0, t0), (s1, t1) in zip(anchors[:-1], anchors[1:]):
        if s <= s1:
            span = max(1.0, float(s1 - s0))
            return t0 + ((s - s0) / span) * (t1 - t0)
    (s0, t0), (s1, t1) = anchors[-2], anchors[-1] if len(anchors) >= 2 else (anchors[0], anchors[0])
    span = max(1.0, float(s1 - s0))
    return t1 + ((s - s1) / span) * (t1 - t0)


def project_quant_to_orig_sample(quant_sec: float, anchors: List[Tuple[int, float]]) -> int:
    if not anchors:
        return 0
    t = float(quant_sec)
    if t <= anchors[0][1]:
        return int(anchors[0][0])
    for (s0, t0), (s1, t1) in zip(anchors[:-1], anchors[1:]):
        if t <= t1:
            span = max(1e-6, t1 - t0)
            return int(round(s0 + ((t - t0) / span) * (s1 - s0)))
    return int(anchors[-1][0])


def quantize_stems(
    stems: Dict[str, np.ndarray],
    analysis: TempoAnalysisResult,
    sr: int,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    return_report: bool = False,
    lead_in_samples: Optional[int] = None,
    trim_start_sample: int = 0,
    trim_end_sample: Optional[int] = None,
    total_target_samples: Optional[int] = None,
    tail_fade_out_ms: int = 0,
    source_num_samples: Optional[int] = None,
    warped_cache: Optional[Dict[str, np.ndarray]] = None,
):
    """
    Quantize every stem identically using the exact same sample-level timemap (or skip RubberBand
    entirely via zero-warp identity bypass when steady drift <= 4 ms), then prepend exact lead-in
    silence, support phase-locked free head trim past Bar 1 (splicing any sub-bar pickup with a
    15ms fade-in inside the lead-in), slice/pad to total_target_samples, and apply raised-cosine
    tail fades identically across all musical stems.
    """
    eff_lead_in_samples = (
        int(lead_in_samples)
        if lead_in_samples is not None
        else int(round(analysis.count_in_duration_sec * sr))
    )
    origin_sample = max(0, int(round(analysis.first_beat_orig_sec * sr)))
    eff_trim_start = max(0, int(trim_start_sample))

    bypass, max_drift_ms = should_bypass_quantization(analysis, sr=sr, max_drift_ms=4.0)
    if bypass:
        mode = "bypass_identity"
    elif shutil.which("rubberband") is not None and len(analysis.timemap_pairs) >= 2:
        mode = "rubberband_r3"
    else:
        mode = "librosa_fallback"

    final_ratio = 1.0
    if analysis.regions:
        last_reg = analysis.regions[-1]
        if last_reg.target_bpm > 0 and last_reg.original_bpm > 0:
            final_ratio = float(last_reg.original_bpm) / float(last_reg.target_bpm)

    trimmed_leading_bars, active_bar_q_start_samples, cut_q_rel_samples = resolve_head_trim_bar_anchor(
        eff_trim_start=eff_trim_start,
        origin_sample=origin_sample,
        analysis=analysis,
        sr=sr,
        bypass=bypass,
        final_ratio=final_ratio,
    )

    if total_target_samples is not None:
        eff_total_samples = max(1, int(total_target_samples))
    elif trim_end_sample is not None:
        tail_quant = project_orig_to_quant_samples(
            orig_sample=trim_end_sample,
            origin_sample=origin_sample,
            timemap_pairs=analysis.timemap_pairs,
            bypass=bypass,
            final_ratio=final_ratio,
        )
        eff_total_samples = max(1, eff_lead_in_samples + max(0, tail_quant - active_bar_q_start_samples))
    else:
        eff_total_samples = max(1, int(round(analysis.total_duration_quant * sr)) - active_bar_q_start_samples)

    is_head_trimmed = eff_trim_start > 0
    is_tail_trimmed = (
        trim_end_sample is not None
        and source_num_samples is not None
        and int(trim_end_sample) < int(source_num_samples)
    )
    head_fade_samples = int(round(0.015 * sr))
    tail_fade_samples = int(round((max(0, int(tail_fade_out_ms)) / 1000.0) * sr)) if is_tail_trimmed else 0

    quantized: Dict[str, np.ndarray] = {}
    keys = list(stems.keys())
    for idx, key in enumerate(keys):
        if progress_cb:
            msg = (
                f"Alinhando stem '{key}' sem time-stretch (bypass zero-warp, drift máx. {max_drift_ms:.2f} ms)..."
                if bypass
                else f"Quantizando stem '{key}' para o mapa de andamento por região..."
            )
            progress_cb(idx / max(1, len(keys)), msg)
        stem = stems[key]
        use_origin = 0 < origin_sample < stem.shape[1] - 1024
        body = stem[:, origin_sample:] if use_origin else stem
        if warped_cache is not None and key in warped_cache:
            warped = warped_cache[key]
        elif bypass:
            warped = body
        else:
            warped = _warp_audio_rubberband(
                body,
                sr=sr,
                timemap_pairs=analysis.timemap_pairs,
                is_percussive=(key == "drums"),
            )
            if warped_cache is not None:
                warped_cache[key] = warped

        if trimmed_leading_bars > 0:
            if active_bar_q_start_samples >= warped.shape[1]:
                aligned = np.zeros((2, eff_total_samples), dtype=np.float32)
            else:
                active_body = warped[:, active_bar_q_start_samples:]
                aligned = prepend_silence(active_body, eff_lead_in_samples)
                sub_bar_len = max(0, active_bar_q_start_samples - cut_q_rel_samples)
                max_pickup = max(0, eff_lead_in_samples - int(0.15 * sr))
                pickup_len = min(sub_bar_len, max_pickup, active_bar_q_start_samples)
                if pickup_len > 0:
                    pickup = warped[:, active_bar_q_start_samples - pickup_len : active_bar_q_start_samples].copy()
                    fade = min(head_fade_samples, pickup.shape[1] // 2)
                    if fade > 2:
                        pickup = apply_fade_in(pickup, fade)
                    aligned[:, eff_lead_in_samples - pickup_len : eff_lead_in_samples] = pickup
                elif head_fade_samples > 2 and aligned.shape[1] > eff_lead_in_samples + head_fade_samples:
                    aligned[:, eff_lead_in_samples:] = apply_fade_in(aligned[:, eff_lead_in_samples:], head_fade_samples)
        else:
            aligned = prepend_silence(warped, eff_lead_in_samples)
            pickup_len = 0
            if use_origin and eff_lead_in_samples > 0:
                available_pickup = max(0, origin_sample - min(origin_sample, eff_trim_start))
                pickup_len = min(available_pickup, eff_lead_in_samples)
                if pickup_len > 0:
                    pickup = stem[:, origin_sample - pickup_len : origin_sample].copy()
                    fade = min(head_fade_samples, pickup.shape[1] // 2)
                    if fade > 2:
                        pickup = apply_fade_in(pickup, fade)
                    aligned[:, eff_lead_in_samples - pickup_len : eff_lead_in_samples] = pickup
            if is_head_trimmed and pickup_len == 0 and head_fade_samples > 2:
                body_part = aligned[:, eff_lead_in_samples:]
                if body_part.shape[1] > head_fade_samples:
                    aligned[:, eff_lead_in_samples:] = apply_fade_in(body_part, head_fade_samples)

        out = pad_or_trim(aligned, eff_total_samples)
        if tail_fade_samples > 2:
            out = apply_fade_out(out, tail_fade_samples)
        quantized[key] = out

    if progress_cb:
        progress_cb(
            1.0,
            "Bypass zero-warp concluído (áudio original preservado)."
            if bypass
            else "Todos os stems quantizados e alinhados com precisão de sample.",
        )

    report = QuantizationReport(mode=mode, max_drift_ms=max_drift_ms)
    if return_report:
        return quantized, report
    return quantized


def beats_before_bar1_to_bar_beat(beats_before: int, time_signature_num: int) -> Tuple[int, int]:
    """
    Zero-less negative bar/beat conversion (..., -3, -2, -1, 1, 2, ... — no Bar 0).
    Example (4/4): beats_before=1 -> (-1, 4), beats_before=4 -> (-1, 1), beats_before=6 -> (-2, 3).
    """
    import math

    n = max(1, int(time_signature_num))
    b = max(1, int(beats_before))
    bar = -int(math.ceil(b / float(n)))
    beat = ((n - (b % n)) % n) + 1
    return bar, beat


def bar_beat_to_quant_time(
    bar: int,
    beat: float,
    regions: List[TempoRegion],
    count_in_duration_sec: float,
    clamp_zero: bool = True,
) -> float:
    """Convert a musical position (zero-less 1-indexed bar, 1-indexed float beat) to quantized seconds."""
    if not regions:
        return 0.0 if clamp_zero else float(count_in_duration_sec)
    for reg in regions:
        if reg.start_bar <= bar < reg.end_bar:
            bar_offset = bar - reg.start_bar
            beat_dur = 60.0 / max(30.0, reg.target_bpm)
            beats_into_reg = bar_offset * reg.time_signature_num + (beat - 1.0)
            return reg.start_time_quant + beats_into_reg * beat_dur

    # Handle positions before bar 1 (count-in / negative bars, zero-less) or after last bar
    first = regions[0]
    if bar < first.start_bar:
        beat_dur = 60.0 / max(30.0, first.target_bpm)
        if bar < 0:
            beats_before = (-bar) * first.time_signature_num - (beat - 1.0)
        else:
            beats_before = (first.start_bar - bar) * first.time_signature_num - (beat - 1.0)
        t_val = first.start_time_quant - beats_before * beat_dur
        return max(0.0, t_val) if clamp_zero else t_val

    last = regions[-1]
    beat_dur = 60.0 / max(30.0, last.target_bpm)
    beats_after = (bar - last.end_bar) * last.time_signature_num + (beat - 1.0)
    return last.end_time_quant + beats_after * beat_dur
