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

from .audio_io import load_audio_stereo, pad_or_trim, prepend_silence, save_audio_wav, to_mono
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
    timemap_pairs: List[Tuple[int, int]]  # (orig_sample, quant_sample) without count-in offset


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


def _estimate_local_tempo_curve(
    oenv: np.ndarray,
    sr: int,
    hop_length: int,
    min_bpm: float = 55.0,
    max_bpm: float = 195.0,
) -> Tuple[np.ndarray, np.ndarray]:
    """
    Estimate local BPM across time using sliding-window tempogram autocorrelation.
    Returns (frame_times, local_bpm_per_frame).
    """
    fps = sr / hop_length
    win_frames = max(int(round(6.0 * fps)), 64)
    tempogram = librosa.feature.tempogram(
        onset_envelope=oenv,
        sr=sr,
        hop_length=hop_length,
        win_length=win_frames,
    )
    freqs = librosa.tempo_frequencies(tempogram.shape[0], sr=sr, hop_length=hop_length)

    valid_mask = (freqs >= min_bpm) & (freqs <= max_bpm)
    valid_freqs = freqs[valid_mask]
    valid_tg = tempogram[valid_mask, :]

    # Mild perceptual prior favoring musically natural 70-165 BPM over extreme harmonics
    prior = np.exp(-0.5 * ((np.log2(valid_freqs / 115.0)) / 0.65) ** 2)[:, None]
    weighted_tg = valid_tg * prior

    best_idx = np.argmax(weighted_tg, axis=0)
    raw_bpm = valid_freqs[best_idx].astype(np.float64)

    # Smooth with a ~3.5s median filter to eliminate single-bar jitter while keeping sharp step changes
    med_size = max(5, int(round(3.5 * fps)) | 1)
    smooth_bpm = median_filter(raw_bpm, size=med_size, mode="nearest")
    frame_times = librosa.frames_to_time(np.arange(len(smooth_bpm)), sr=sr, hop_length=hop_length)
    return frame_times, smooth_bpm


def _detect_coarse_tempo_segments(
    frame_times: np.ndarray,
    local_bpm: np.ndarray,
    duration_sec: float,
    sensitivity: float = 0.5,
) -> List[Tuple[float, float, float]]:
    """
    Segment the smoothed local BPM curve into coarse constant-tempo intervals (start_s, end_s, median_bpm).
    Higher sensitivity detects smaller tempo shifts (down to ~3.5 BPM); lower requires larger shifts (~8 BPM).
    """
    if len(frame_times) == 0 or duration_sec < 8.0:
        med = float(np.median(local_bpm)) if len(local_bpm) else 120.0
        return [(0.0, duration_sec, round(med, 1))]

    # Threshold in BPM for a true region tempo change
    bpm_thresh = 8.0 - 4.5 * np.clip(sensitivity, 0.0, 1.0)  # 8.0 (low) -> 5.75 (mid) -> 3.5 (high)
    min_seg_sec = 7.0 - 2.0 * np.clip(sensitivity, 0.0, 1.0)  # at least ~5-7 seconds per tempo region

    # Sample curve at 0.5s steps for fast DP change-point detection
    step_sec = 0.5
    grid_t = np.arange(0.0, duration_sec, step_sec)
    if len(grid_t) < 6:
        return [(0.0, duration_sec, round(float(np.median(local_bpm)), 1))]
    vals = np.interp(grid_t, frame_times, local_bpm)

    # Exact Dynamic Programming optimal piecewise-constant segmentation (handles A->B->A islands!)
    min_steps = max(4, int(round(min_seg_sec / step_sec)))
    n = len(vals)
    if n < 2 * min_steps:
        return [(0.0, duration_sec, round(float(np.median(vals)), 1))]

    # Prefix sums for O(1) segment SSE cost
    csum = np.concatenate([[0.0], np.cumsum(vals)])
    csum2 = np.concatenate([[0.0], np.cumsum(vals * vals)])

    def seg_sse(a: int, b: int) -> float:
        length = b - a
        s = csum[b] - csum[a]
        s2 = csum2[b] - csum2[a]
        return max(0.0, float(s2 - (s * s) / length))

    # Penalty tuned so a genuine shift of >= bpm_thresh over >= min_steps clearly pays off
    penalty = (bpm_thresh ** 2) * (min_steps * 0.42)

    dp = np.full(n + 1, np.inf, dtype=np.float64)
    prev_idx = np.full(n + 1, -1, dtype=np.int32)
    dp[0] = -penalty

    for b in range(min_steps, n + 1):
        # Single segment [0, b)
        best_cost = seg_sse(0, b)
        best_a = 0
        # Split at a >= min_steps
        for a in range(min_steps, b - min_steps + 1):
            c = dp[a] + seg_sse(a, b) + penalty
            if c < best_cost:
                best_cost = c
                best_a = a
        dp[b] = best_cost
        prev_idx[b] = best_a

    # Backtrack optimal segment boundaries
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

    # Merge adjacent segments whose medians ended up within threshold or are 2x octave glitches
    merged: List[Tuple[float, float, float]] = []
    for seg in raw_segments:
        if merged:
            prev = merged[-1]
            diff = abs(prev[2] - seg[2])
            ratio = max(prev[2], seg[2]) / max(1e-6, min(prev[2], seg[2]))
            is_octave = 1.92 <= ratio <= 2.08
            if diff < bpm_thresh * 0.85 or is_octave:
                d1 = prev[1] - prev[0]
                d2 = seg[1] - seg[0]
                new_bpm = (prev[2] * d1 + seg[2] * d2) / max(1e-6, d1 + d2)
                merged[-1] = (prev[0], seg[1], new_bpm)
                continue
        merged.append(seg)

    return [(s, e, round(b, 1)) for s, e, b in merged]


def _track_beats_per_segment(
    rhythm_sig: np.ndarray,
    sr: int,
    hop_length: int,
    coarse_segments: List[Tuple[float, float, float]],
) -> List[float]:
    """
    Track beats accurately inside each coarse tempo segment so tempo shifts
    are tracked tightly without librosa collapsing to a single global BPM.
    """
    duration = len(rhythm_sig) / sr
    all_beats: List[float] = []

    for seg_idx, (t_start, t_end, seg_bpm) in enumerate(coarse_segments):
        s0 = max(0, int(round(t_start * sr)))
        s1 = min(len(rhythm_sig), int(round(t_end * sr)))
        chunk = rhythm_sig[s0:s1]
        if len(chunk) < sr * 1.0:
            continue

        oenv = librosa.onset.onset_strength(y=chunk, sr=sr, hop_length=hop_length)
        if float(np.max(oenv)) < 1e-6:
            # Silent / ambient section: generate synthetic evenly spaced beats at seg_bpm
            beat_dur = 60.0 / max(40.0, seg_bpm)
            n_b = max(1, int(round((t_end - t_start) / beat_dur)))
            seg_beats = [t_start + i * beat_dur for i in range(n_b)]
        else:
            _, beat_frames = librosa.beat.beat_track(
                onset_envelope=oenv,
                sr=sr,
                hop_length=hop_length,
                start_bpm=seg_bpm,
                tightness=140,
                trim=False,
            )
            seg_beats = (librosa.frames_to_time(beat_frames, sr=sr, hop_length=hop_length) + t_start).tolist()

            # Fill leading gap at segment start if librosa started late
            beat_dur = 60.0 / max(40.0, seg_bpm)
            if seg_beats:
                while seg_beats[0] - beat_dur >= t_start - 0.12 * beat_dur:
                    seg_beats.insert(0, seg_beats[0] - beat_dur)
                while seg_beats[-1] + beat_dur <= t_end - 0.25 * beat_dur:
                    seg_beats.append(seg_beats[-1] + beat_dur)
            else:
                n_b = max(1, int(round((t_end - t_start) / beat_dur)))
                seg_beats = [t_start + i * beat_dur for i in range(n_b)]

        # Stitch smoothly to previous segment avoiding duplicate/too-close beats at boundary
        for bt in seg_beats:
            if bt < 0.0 or bt > duration:
                continue
            if all_beats:
                min_gap = 0.55 * (60.0 / max(50.0, seg_bpm))
                if bt - all_beats[-1] < min_gap:
                    continue
            all_beats.append(float(bt))

    # Ensure monotonic sorted list and extrapolate to start/end if needed
    all_beats = sorted(set(all_beats))
    if len(all_beats) < 4:
        bpm = coarse_segments[0][2] if coarse_segments else 120.0
        beat_dur = 60.0 / max(40.0, bpm)
        all_beats = [i * beat_dur for i in range(max(4, int(duration / beat_dur)))]

    return all_beats


def _detect_downbeat_offset(
    rhythm_sig: np.ndarray,
    sr: int,
    beat_times: List[float],
    beats_per_bar: int = 4,
) -> int:
    """
    Determine which beat phase (0..beats_per_bar-1) aligns best with musical downbeats
    using low-frequency kick/bass accent energy & onset strength.
    """
    if len(beat_times) < beats_per_bar * 2:
        return 0
    hop = 512
    oenv = librosa.onset.onset_strength(y=rhythm_sig, sr=sr, hop_length=hop)
    # Also compute low-band energy (20-160Hz) around each beat
    S = np.abs(librosa.stft(rhythm_sig, n_fft=2048, hop_length=hop))
    freqs = librosa.fft_frequencies(sr=sr, n_fft=2048)
    low_energy = np.mean(S[(freqs >= 25) & (freqs <= 160), :], axis=0)

    scores = np.zeros(beats_per_bar, dtype=np.float64)
    for idx, bt in enumerate(beat_times[: min(len(beat_times), 64)]):
        fr = int(round(bt * sr / hop))
        lo = max(0, fr - 2)
        hi = min(len(oenv), fr + 3)
        if lo < hi:
            score = float(np.max(oenv[lo:hi])) * 0.65 + float(np.max(low_energy[lo:hi])) * 0.35
            scores[idx % beats_per_bar] += score
    return int(np.argmax(scores))


def analyze_tempo_regions(
    stems: Dict[str, np.ndarray],
    full_audio: np.ndarray,
    sr: int,
    count_in_bars: int = 1,
    tempo_change_sensitivity: float = 0.5,
    force_single_bpm: Optional[float] = None,
    progress_cb: Optional[Callable[[float, str], None]] = None,
) -> TempoAnalysisResult:
    """
    Detect beats, bar grid, and tempo regions across the song, then build the
    quantized tempo map where each region is locked to a steady integer/half-integer BPM.
    """
    hop_length = 512
    duration_orig = full_audio.shape[1] / sr

    if progress_cb:
        progress_cb(0.15, "Analisando batidas e curva de andamento local...")

    rhythm_sig = _build_rhythm_signal(stems, full_audio)
    oenv = librosa.onset.onset_strength(y=rhythm_sig, sr=sr, hop_length=hop_length)
    frame_times, local_bpm = _estimate_local_tempo_curve(oenv, sr, hop_length)

    if force_single_bpm and force_single_bpm > 30:
        coarse_segments = [(0.0, duration_orig, float(force_single_bpm))]
    else:
        coarse_segments = _detect_coarse_tempo_segments(
            frame_times, local_bpm, duration_orig, sensitivity=tempo_change_sensitivity
        )

    if progress_cb:
        progress_cb(0.45, f"Mapeando batidas em {len(coarse_segments)} região(ões) de andamento...")

    beats_orig = _track_beats_per_segment(rhythm_sig, sr, hop_length, coarse_segments)

    # Align bar 1 downbeat near beginning of song
    beats_per_bar = 4
    offset = _detect_downbeat_offset(rhythm_sig, sr, beats_orig, beats_per_bar=beats_per_bar)
    if offset > 0 and len(beats_orig) > offset + beats_per_bar:
        # Only drop leading pickup beats if they occur very early (< 2.5s)
        if beats_orig[offset] < 2.5:
            beats_orig = beats_orig[offset:]

    # Ensure we cover the full audio tail with beats
    last_bpm = coarse_segments[-1][2] if coarse_segments else 120.0
    last_beat_dur = 60.0 / max(40.0, last_bpm)
    while beats_orig[-1] + last_beat_dur < duration_orig - 0.15 * last_beat_dur:
        beats_orig.append(beats_orig[-1] + last_beat_dur)

    # Pad to complete final bar
    rem = len(beats_orig) % beats_per_bar
    if rem != 0:
        needed = beats_per_bar - rem
        for _ in range(needed):
            beats_orig.append(min(duration_orig, beats_orig[-1] + last_beat_dur))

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
                name="Música Completa",
                start_bar=1,
                end_bar=total_bars + 1,
                original_bpm=round(float(np.median(bar_raw_bpms)), 1),
                target_bpm=round(float(force_single_bpm), 1),
                time_signature_num=beats_per_bar,
                time_signature_den=4,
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
            # Quantize region target BPM cleanly to nearest integer (standard for live VS!)
            quant_bpm = float(round(med_bpm))
            t0_orig = 0.0 if idx == 0 else bar_start_orig[b0]
            t1_orig = duration_orig if idx == len(bar_boundaries) - 2 else bar_start_orig[b1]
            regions.append(
                TempoRegion(
                    id=f"reg_{idx + 1}",
                    name=f"Região {idx + 1}",
                    start_bar=b0 + 1,
                    end_bar=b1 + 1,
                    original_bpm=round(med_bpm, 1),
                    target_bpm=quant_bpm,
                    time_signature_num=beats_per_bar,
                    time_signature_den=4,
                    start_time_orig=round(t0_orig, 4),
                    end_time_orig=round(t1_orig, 4),
                    color=REGION_PALETTE[idx % len(REGION_PALETTE)],
                    section_type="parte",
                )
            )

    if progress_cb:
        progress_cb(0.85, "Construindo mapa de quantização por região...")

    return build_quantized_grid_from_regions(
        regions=regions,
        beats_orig=beats_orig,
        bar_raw_bpms=bar_raw_bpms,
        duration_orig=duration_orig,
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
) -> TempoAnalysisResult:
    """
    Given a list of TempoRegions (either auto-detected or user-edited with custom BPM/meter/splits),
    compute the exact quantized beat grid, bar start times, count-in duration, and sample-accurate
    RubberBand timemap pairs!
    """
    regions = sorted(regions, key=lambda r: r.start_bar)
    total_bars = max(r.end_bar - 1 for r in regions)

    first_reg = regions[0]
    count_in_beats = count_in_bars * first_reg.time_signature_num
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

    # Build strictly monotonic sample-accurate RubberBand timemap pairs (music space, before count-in)
    orig_total_samples = int(round(duration_orig * sr))
    quant_total_samples = int(round(total_music_quant * sr))

    timemap_pairs: List[Tuple[int, int]] = [(0, 0)]
    prev_o, prev_q = 0, 0
    # Use every beat as a quantization anchor so even intra-region drift is locked to the grid!
    for t_o, t_q in zip(beat_times_orig_aligned, beat_times_quant_music):
        s_o = int(round(t_o * sr))
        s_q = int(round(t_q * sr))
        # Enforce strict monotonicity & sane stretch bounds (0.5x to 2.0x per beat)
        min_step = int(0.05 * sr)
        if s_o > prev_o + min_step and s_q > prev_q + min_step:
            if s_o < orig_total_samples - min_step and s_q < quant_total_samples - min_step:
                ratio = (s_q - prev_q) / max(1, (s_o - prev_o))
                if 0.55 <= ratio <= 1.85:
                    timemap_pairs.append((s_o, s_q))
                    prev_o, prev_q = s_o, s_q

    if orig_total_samples > prev_o and quant_total_samples > prev_q:
        timemap_pairs.append((orig_total_samples, quant_total_samples))

    # Weighted average BPM across all regions
    total_beats_all = sum((r.end_bar - r.start_bar) * r.time_signature_num for r in regions)
    avg_bpm = (total_beats_all / max(1e-6, total_music_quant)) * 60.0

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
        average_bpm=round(avg_bpm, 1),
        timemap_pairs=timemap_pairs,
    )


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

    with tempfile.TemporaryDirectory(prefix="maestro_rb_") as tmpdir:
        tmp = Path(tmpdir)
        in_wav = tmp / "in.wav"
        out_wav = tmp / "out.wav"
        map_file = tmp / "timemap.txt"

        save_audio_wav(in_wav, audio, sr=sr, bit_depth=24)
        with open(map_file, "w", encoding="utf-8") as f:
            for s_in, s_out in timemap_pairs:
                f.write(f"{s_in} {s_out}\n")

        # RubberBand R3 fine engine (-3) with transient crispness tuned for drums vs harmonic stems
        crisp = "6" if is_percussive else "5"
        cmd = [
            rb_bin,
            "-3",
            "--timemap", str(map_file),
            "--crisp", crisp,
            "--quiet",
            str(in_wav),
            str(out_wav),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode != 0 or not out_wav.exists():
            return _warp_audio_librosa_fallback(audio, sr, timemap_pairs)

        warped, _ = load_audio_stereo(out_wav, sr=sr)
        return pad_or_trim(warped, target_samples)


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


def quantize_stems(
    stems: Dict[str, np.ndarray],
    analysis: TempoAnalysisResult,
    sr: int,
    progress_cb: Optional[Callable[[float, str], None]] = None,
) -> Dict[str, np.ndarray]:
    """
    Quantize every stem identically using the exact same sample-level timemap,
    then prepend exact count-in silence so every stem aligns with Click and Regência!
    """
    count_in_samples = int(round(analysis.count_in_duration_sec * sr))
    total_target_samples = int(round(analysis.total_duration_quant * sr))

    quantized: Dict[str, np.ndarray] = {}
    keys = list(stems.keys())
    for idx, key in enumerate(keys):
        if progress_cb:
            progress_cb(
                idx / max(1, len(keys)),
                f"Quantizando stem '{key}' para o mapa de andamento por região...",
            )
        warped = _warp_audio_rubberband(
            stems[key],
            sr=sr,
            timemap_pairs=analysis.timemap_pairs,
            is_percussive=(key == "drums"),
        )
        aligned = prepend_silence(warped, count_in_samples)
        quantized[key] = pad_or_trim(aligned, total_target_samples)

    if progress_cb:
        progress_cb(1.0, "Todos os stems quantizados e alinhados com precisão de sample.")
    return quantized


def bar_beat_to_quant_time(
    bar: int,
    beat: float,
    regions: List[TempoRegion],
    count_in_duration_sec: float,
) -> float:
    """Convert a musical position (1-indexed bar, 1-indexed float beat) to quantized seconds (incl. count-in)."""
    for reg in regions:
        if reg.start_bar <= bar < reg.end_bar:
            bar_offset = bar - reg.start_bar
            beat_dur = 60.0 / max(30.0, reg.target_bpm)
            beats_into_reg = bar_offset * reg.time_signature_num + (beat - 1.0)
            return reg.start_time_quant + beats_into_reg * beat_dur

    # Handle positions before bar 1 (count-in) or after last bar
    first = regions[0]
    if bar < first.start_bar:
        beat_dur = 60.0 / max(30.0, first.target_bpm)
        beats_before = (first.start_bar - bar) * first.time_signature_num - (beat - 1.0)
        return max(0.0, first.start_time_quant - beats_before * beat_dur)

    last = regions[-1]
    beat_dur = 60.0 / max(30.0, last.target_bpm)
    beats_after = (bar - last.end_bar) * last.time_signature_num + (beat - 1.0)
    return last.end_time_quant + beats_after * beat_dur
