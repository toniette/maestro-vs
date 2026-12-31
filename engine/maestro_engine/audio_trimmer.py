from __future__ import annotations

from typing import Dict, List, Optional, Tuple

import numpy as np
from scipy.signal import butter, sosfiltfilt

from .models import TempoRegion, TrimAnalysis, TrimSettings
from .stems_catalog import MUSICAL_TRACK_IDS

DIGITAL_SILENCE_DB = -70.0
NOISE_FLOOR_CEILING_DB = -45.0
ACTIVE_MIN_DB = -62.0
FLOOR_MARGIN_DB = 10.0
BACKTRACK_MARGIN_DB = 3.0
HEAD_SUSTAIN_MS = 50.0
TAIL_HOLD_MS = 400.0
HEAD_PRE_PAD_MS = 150.0
TAIL_POST_PAD_MS = 350.0
MIN_SURVIVING_SEC = 2.0
MIN_MANUAL_SURVIVING_SEC = 1.0
MAX_REMOVED_RATIO = 0.90
MIN_SNR_CONTRAST_DB = 10.0
ANALYSIS_HPF_HZ = 45.0


def _to_db(rms: np.ndarray) -> np.ndarray:
    return 20.0 * np.log10(np.maximum(rms, 1e-10))


def _frame_max_lr_rms(audio: np.ndarray, frame_len: int, hop_len: int) -> np.ndarray:
    """Compute per-frame max(rms_L, rms_R) so hard-panned intros/reverbs are never missed."""
    if audio.ndim == 1:
        stereo = np.stack([audio, audio], axis=0)
    else:
        stereo = audio
    n = stereo.shape[1]
    if n < frame_len:
        rms = np.sqrt(np.mean(stereo.astype(np.float64) ** 2, axis=1))
        return np.array([float(np.max(rms))], dtype=np.float64)

    n_frames = 1 + (n - frame_len) // hop_len
    trimmed_len = (n_frames - 1) * hop_len + frame_len
    out = np.zeros(n_frames, dtype=np.float64)
    for ch in range(min(2, stereo.shape[0])):
        sq = stereo[ch, :trimmed_len].astype(np.float64) ** 2
        csum = np.concatenate([[0.0], np.cumsum(sq)])
        starts = np.arange(n_frames) * hop_len
        rms_ch = np.sqrt(np.maximum(0.0, (csum[starts + frame_len] - csum[starts]) / float(frame_len)))
        out = np.maximum(out, rms_ch)
    return out


def _estimate_edge_floor_db(rms_db: np.ndarray, edge_frames: int, is_head: bool) -> float:
    """
    Estimate background noise floor from the outer edge window using the 15th percentile,
    capped strictly by NOISE_FLOOR_CEILING_DB so cold-start intros are never treated as noise.
    """
    if len(rms_db) == 0:
        return DIGITAL_SILENCE_DB
    win = max(1, min(edge_frames, len(rms_db)))
    seg = rms_db[:win] if is_head else rms_db[-win:]
    est = float(np.percentile(seg, 15))
    # Reject edge window if it looks loudly active / non-stationary musical start
    if est > NOISE_FLOOR_CEILING_DB:
        return NOISE_FLOOR_CEILING_DB
    return max(DIGITAL_SILENCE_DB, est)


def detect_conservative_trim_bounds(full_audio: np.ndarray, sr: int) -> TrimAnalysis:
    """
    Conservatively detect leading and trailing digital silence / low-level background noise floor
    on canonical decoded source audio (never on separated stems).
    Always errs on the side of preserving soft fade-ins, breath pickups, and natural reverb tails.
    """
    n_samples = int(full_audio.shape[1] if full_audio.ndim == 2 else len(full_audio))
    if n_samples <= 0 or sr <= 0:
        return TrimAnalysis(auto_start_sample=0, auto_end_sample=max(0, n_samples), bailout_reason="empty_audio")

    duration_sec = n_samples / float(sr)
    if duration_sec < MIN_SURVIVING_SEC:
        return TrimAnalysis(
            auto_start_sample=0,
            auto_end_sample=n_samples,
            confidence=0.0,
            bailout_reason="too_short",
        )

    # Analysis-only 45 Hz HPF to ignore DC offset / rumble / mains hum without altering saved audio
    try:
        nyq = 0.5 * sr
        if ANALYSIS_HPF_HZ < nyq * 0.5 and n_samples > 64:
            sos = butter(4, ANALYSIS_HPF_HZ / nyq, btype="highpass", output="sos")
            filtered = sosfiltfilt(sos, full_audio.astype(np.float32), axis=-1)
        else:
            filtered = full_audio
    except Exception:
        filtered = full_audio

    frame_len = max(64, int(round(0.020 * sr)))
    hop_len = max(32, int(round(0.010 * sr)))
    rms = _frame_max_lr_rms(filtered, frame_len=frame_len, hop_len=hop_len)
    rms_db = _to_db(rms)
    n_frames = len(rms_db)

    p90_db = float(np.percentile(rms_db, 90))
    if not np.isfinite(p90_db) or p90_db <= DIGITAL_SILENCE_DB + 3.0:
        min_db = float(np.min(rms_db)) if rms_db.size and np.all(np.isfinite(rms_db)) else DIGITAL_SILENCE_DB
        return TrimAnalysis(
            auto_start_sample=0,
            auto_end_sample=n_samples,
            head_floor_db=round(min_db, 2),
            tail_floor_db=round(min_db, 2),
            confidence=0.0,
            bailout_reason="all_silent",
        )

    edge_frames = max(5, min(int(round(5.0 / 0.010)), max(5, int(n_frames * 0.10))))
    head_floor_db = _estimate_edge_floor_db(rms_db, edge_frames, is_head=True)
    tail_floor_db = _estimate_edge_floor_db(rms_db, edge_frames, is_head=False)

    head_active_db = max(ACTIVE_MIN_DB, min(NOISE_FLOOR_CEILING_DB, head_floor_db + FLOOR_MARGIN_DB))
    tail_active_db = max(ACTIVE_MIN_DB, min(NOISE_FLOOR_CEILING_DB, tail_floor_db + FLOOR_MARGIN_DB))
    head_back_db = max(DIGITAL_SILENCE_DB, min(head_active_db - 2.0, head_floor_db + BACKTRACK_MARGIN_DB))
    tail_back_db = max(DIGITAL_SILENCE_DB, min(tail_active_db - 2.0, tail_floor_db + BACKTRACK_MARGIN_DB))

    # Bail out safely when overall contrast against estimated floor is insufficient (e.g. constant loud hiss)
    if (p90_db - max(head_floor_db, tail_floor_db)) < MIN_SNR_CONTRAST_DB:
        return TrimAnalysis(
            auto_start_sample=0,
            auto_end_sample=n_samples,
            head_floor_db=round(head_floor_db, 2),
            tail_floor_db=round(tail_floor_db, 2),
            confidence=0.0,
            bailout_reason="low_snr_contrast",
        )

    # Head: require sustained energy >= HEAD_SUSTAIN_MS, then backtrack to floor + BACKTRACK_MARGIN_DB
    head_sustain_frames = max(1, int(round(HEAD_SUSTAIN_MS / 10.0)))
    active_head = rms_db >= head_active_db
    head_idx: Optional[int] = None
    run = 0
    for i, flag in enumerate(active_head):
        if flag:
            run += 1
            if run >= head_sustain_frames:
                head_idx = i - run + 1
                break
        else:
            run = 0

    if head_idx is None:
        return TrimAnalysis(
            auto_start_sample=0,
            auto_end_sample=n_samples,
            head_floor_db=round(head_floor_db, 2),
            tail_floor_db=round(tail_floor_db, 2),
            confidence=0.0,
            bailout_reason="no_sustained_onset",
        )

    while head_idx > 0 and rms_db[head_idx - 1] > head_back_db:
        head_idx -= 1

    # Tail: scan backwards for sustained activity (ignore isolated crackles), then walk forward through decay
    tail_hold_frames = max(1, int(round(TAIL_HOLD_MS / 10.0)))
    active_tail = rms_db >= tail_active_db
    tail_idx: Optional[int] = None
    last_active_indices = np.where(active_tail)[0]
    if len(last_active_indices) > 0:
        # Walk backwards requiring at least 3 frames above threshold within a short window to avoid single pops
        for candidate in last_active_indices[::-1]:
            w0 = max(0, int(candidate) - 4)
            if int(np.sum(active_tail[w0 : int(candidate) + 1])) >= min(3, int(candidate) - w0 + 1):
                tail_idx = int(candidate)
                break
        if tail_idx is None:
            tail_idx = int(last_active_indices[-1])

    if tail_idx is None:
        tail_idx = n_frames - 1

    quiet_run = 0
    while tail_idx < n_frames - 1:
        tail_idx += 1
        if rms_db[tail_idx] > tail_back_db:
            quiet_run = 0
        else:
            quiet_run += 1
            if quiet_run >= tail_hold_frames:
                tail_idx = max(0, tail_idx - tail_hold_frames + 1)
                break

    pre_pad_samples = int(round((HEAD_PRE_PAD_MS / 1000.0) * sr))
    post_pad_samples = int(round((TAIL_POST_PAD_MS / 1000.0) * sr))

    auto_start = max(0, head_idx * hop_len - pre_pad_samples)
    auto_end = min(n_samples, tail_idx * hop_len + frame_len + post_pad_samples)

    # Preserve exact boundaries when detected edge silence is negligible (< 80 ms)
    min_edge_samples = int(round(0.08 * sr))
    if auto_start < min_edge_samples:
        auto_start = 0
    if n_samples - auto_end < min_edge_samples:
        auto_end = n_samples

    surviving = auto_end - auto_start
    if surviving < int(round(MIN_SURVIVING_SEC * sr)) or (n_samples - surviving) > int(MAX_REMOVED_RATIO * n_samples):
        return TrimAnalysis(
            auto_start_sample=0,
            auto_end_sample=n_samples,
            head_floor_db=round(head_floor_db, 2),
            tail_floor_db=round(tail_floor_db, 2),
            confidence=0.0,
            bailout_reason="excessive_trim_guard",
        )

    snr = max(0.0, p90_db - max(head_floor_db, tail_floor_db))
    confidence = round(float(np.clip((snr - MIN_SNR_CONTRAST_DB) / 25.0, 0.2, 1.0)), 2)
    return TrimAnalysis(
        auto_start_sample=int(auto_start),
        auto_end_sample=int(auto_end),
        head_floor_db=round(head_floor_db, 2),
        tail_floor_db=round(tail_floor_db, 2),
        confidence=confidence,
        bailout_reason=None,
    )


def resolve_extra_head_beats(
    settings: Optional[TrimSettings],
    time_signature_num: int = 4,
) -> int:
    """
    Resolve beat-snapped negative head margin in [0 .. 2 * time_signature_num].
    Only active in manual enabled mode; clamped cleanly when meter shrinks.
    """
    if settings is None or not settings.enabled or settings.mode != "manual":
        return 0
    n_beats = max(1, int(time_signature_num))
    raw = int(getattr(settings, "extra_head_beats", 0) or 0)
    return max(0, min(2 * n_beats, raw))


def resolve_effective_trim(
    analysis: Optional[TrimAnalysis],
    settings: TrimSettings,
    source_num_samples: int,
    first_beat_orig_sample: Optional[int] = None,
    sr: int = 44100,
) -> Tuple[int, int]:
    """
    Resolve active (trim_start_sample, trim_end_sample) in immutable source sample coordinates.
    - mode == "auto": start_sample stays clamped <= first_beat_orig_sample to protect Bar 1.
    - mode == "manual": start_sample may move freely past Bar 1 (enforcing >= 1.0s surviving span).
      When extra_head_beats > 0, start_sample is forced to 0 (mutual exclusion).
    """
    total = max(1, int(source_num_samples))
    if not settings.enabled:
        return 0, total

    if settings.mode == "manual":
        if int(getattr(settings, "extra_head_beats", 0) or 0) > 0:
            start = 0
        else:
            start = max(0, int(settings.start_sample))
        end = total if settings.end_sample is None else min(total, max(1, int(settings.end_sample)))
        min_span = min(max(1, total - 1), max(1, int(round(MIN_MANUAL_SURVIVING_SEC * max(1, int(sr))))))
        start = max(0, min(total - min_span, start))
        end = max(start + min_span, min(total, end))
        return int(start), int(end)

    start = int(analysis.auto_start_sample) if analysis else 0
    end = (
        int(analysis.auto_end_sample)
        if (analysis and analysis.auto_end_sample is not None and int(analysis.auto_end_sample) > 0)
        else total
    )
    start = max(0, min(total - 1, start))
    if first_beat_orig_sample is not None:
        max_start = max(0, min(total - 1, int(first_beat_orig_sample)))
        start = min(start, max_start)

    end = max(start + 1, min(total, end))
    return int(start), int(end)


def compute_source_peaks_db(
    full_audio: np.ndarray,
    num_bins: int = 800,
    floor_db: float = -72.0,
) -> List[float]:
    """
    Compute compact dB-compressed stereo peak envelope [0..1] over the full untrimmed source
    so quiet intros/pads (-45 dBFS) stay clearly visible inside the Studio TrimPanel.
    """
    if full_audio.ndim == 1:
        abs_sig = np.abs(full_audio.astype(np.float32))
    else:
        abs_sig = np.max(np.abs(full_audio[:2].astype(np.float32)), axis=0)
    n = len(abs_sig)
    if n == 0:
        return [0.0] * num_bins

    if n < num_bins:
        peaks = np.pad(abs_sig, (0, num_bins - n))
    else:
        trimmed = n - (n % num_bins)
        peaks = abs_sig[:trimmed].reshape(num_bins, trimmed // num_bins).max(axis=1)

    db = 20.0 * np.log10(np.maximum(peaks.astype(np.float64), 1e-10))
    norm = np.clip((db - floor_db) / max(1e-6, -floor_db), 0.0, 1.0)
    return [round(float(x), 3) for x in norm.tolist()]


def detect_tail_click_stop_sample(
    quantized_stems: Dict[str, np.ndarray],
    regions: List[TempoRegion],
    lead_in_samples: int,
    total_target_samples: int,
    sr: int,
) -> int:
    """
    Scan strictly backwards from the end of the rendered musical mix (all 6 stems combined,
    never drums-only so quiet acoustic/piano outros keep Click) to stop Click cleanly before
    a monotonically decaying reverb/cymbal tail. Returns a sample index snapped to a beat boundary.
    """
    if not regions or total_target_samples <= lead_in_samples:
        return total_target_samples

    mix: Optional[np.ndarray] = None
    for key in MUSICAL_TRACK_IDS:
        arr = quantized_stems.get(key)
        if arr is None or arr.size == 0:
            continue
        seg = arr[:, :total_target_samples]
        if seg.shape[1] < total_target_samples:
            pad = np.zeros((seg.shape[0], total_target_samples - seg.shape[1]), dtype=np.float32)
            seg = np.concatenate([seg, pad], axis=1)
        mix = seg.astype(np.float32).copy() if mix is None else (mix + seg.astype(np.float32))

    if mix is None:
        return total_target_samples

    music = mix[:, lead_in_samples:total_target_samples]
    n_music = music.shape[1]
    if n_music < int(0.5 * sr):
        return total_target_samples

    # Collect quantized beat positions across all regions inside [lead_in, total_target_samples]
    beat_samples: List[int] = []
    for reg in regions:
        beat_dur = 60.0 / max(30.0, reg.target_bpm)
        n_bars = max(1, reg.end_bar - reg.start_bar)
        for b_idx in range(n_bars * reg.time_signature_num):
            s = int(round((reg.start_time_quant + b_idx * beat_dur) * sr))
            if lead_in_samples <= s < total_target_samples:
                beat_samples.append(s)

    if len(beat_samples) < 2:
        return total_target_samples

    # Compute overall P85 RMS on 50 ms frames to establish a song-relative activity reference
    frame_len = max(64, int(round(0.050 * sr)))
    hop_len = max(32, int(round(0.025 * sr)))
    rms_all = _frame_max_lr_rms(music, frame_len=frame_len, hop_len=hop_len)
    song_p85_db = float(np.percentile(_to_db(rms_all), 85)) if len(rms_all) else -20.0
    activity_thresh_db = max(-42.0, song_p85_db - 22.0)

    # Evaluate each beat strictly backwards from the end: look for the last beat whose window
    # carries meaningful musical energy or a fresh attack (rise >= 3 dB vs prior beat tail).
    beat_db: List[float] = []
    for idx, s in enumerate(beat_samples):
        s_end = beat_samples[idx + 1] if idx + 1 < len(beat_samples) else total_target_samples
        s0 = max(lead_in_samples, min(total_target_samples - 1, s))
        s1 = max(s0 + 1, min(total_target_samples, s_end))
        win = mix[:, s0:s1]
        rms_val = float(np.max(np.sqrt(np.mean(win.astype(np.float64) ** 2, axis=1))))
        beat_db.append(float(20.0 * np.log10(max(rms_val, 1e-10))))

    # Find the last beat above activity_thresh_db; if the tail decays smoothly across consecutive
    # lower beats without a fresh attack jump, stop Click right after the last active/attack beat.
    last_active_idx = len(beat_samples) - 1
    for i in range(len(beat_samples) - 1, -1, -1):
        if beat_db[i] >= activity_thresh_db:
            last_active_idx = i
            break

    # Trim trailing decaying beats only when they are monotonically dropping without a new onset
    while last_active_idx > 0:
        cur_db = beat_db[last_active_idx]
        prev_db = beat_db[last_active_idx - 1]
        is_decay_drop = (cur_db < song_p85_db - 10.0) and (cur_db <= prev_db - 2.5)
        if is_decay_drop:
            last_active_idx -= 1
        else:
            break

    # Include the final hit beat itself (+ safety margin so downbeat & 2x off-beat clicks fire)
    # and stop before the following decaying beat.
    stop_beat_idx = min(len(beat_samples) - 1, last_active_idx)
    last_reg = regions[-1]
    last_mult = float(getattr(last_reg, "click_multiplier", 1.0) or 1.0)
    base_margin = int(0.06 * sr)
    if last_mult >= 2.0:
        last_beat_dur = 60.0 / max(30.0, float(last_reg.target_bpm))
        base_margin = max(base_margin, int(round(0.5 * last_beat_dur * sr)) + int(0.06 * sr))
    stop_sample = beat_samples[stop_beat_idx] + min(base_margin, max(1, (total_target_samples - beat_samples[stop_beat_idx]) // 2))
    return int(max(lead_in_samples, min(total_target_samples, stop_sample)))
