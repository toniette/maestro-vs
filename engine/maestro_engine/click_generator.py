from __future__ import annotations

from typing import List, Tuple

import numpy as np

from .models import ClickPreset, ClickSettings, ClickSubdivision, TempoRegion


def _synth_click_sample(sr: int, preset: ClickPreset, accent: bool, sub: bool = False) -> np.ndarray:
    """Synthesize crisp studio metronome samples (downbeat accent, main beat, or subdivision)."""
    if preset == ClickPreset.ABLETON_WOOD:
        freq = 1760.0 if accent else (1175.0 if not sub else 880.0)
        dur = 0.042 if not sub else 0.025
        t = np.linspace(0.0, dur, int(sr * dur), endpoint=False)
        # Warm pitched woodblock / Ableton classic sine + 2nd harmonic + snappy click transient
        env = np.exp(-t * (95.0 if not sub else 140.0))
        attack = np.minimum(1.0, t / 0.0012)
        wave = (
            0.78 * np.sin(2 * np.pi * freq * t)
            + 0.18 * np.sin(2 * np.pi * (freq * 2.42) * t) * np.exp(-t * 190.0)
            + 0.12 * np.sin(2 * np.pi * (freq * 0.5) * t)
        ) * env * attack
        gain = 0.95 if accent else (0.68 if not sub else 0.34)
        return (wave * gain).astype(np.float32)

    if preset == ClickPreset.DIGITAL_BEEP:
        freq = 2000.0 if accent else (1000.0 if not sub else 750.0)
        dur = 0.032 if not sub else 0.018
        t = np.linspace(0.0, dur, int(sr * dur), endpoint=False)
        env = np.minimum(1.0, t / 0.001) * np.minimum(1.0, (dur - t) / 0.004)
        wave = np.sin(2 * np.pi * freq * t) * env
        gain = 0.85 if accent else (0.60 if not sub else 0.30)
        return (wave * gain).astype(np.float32)

    if preset == ClickPreset.COWBELL:
        f1 = 800.0 if accent else 560.0
        f2 = 1200.0 if accent else 845.0
        dur = 0.065 if not sub else 0.030
        t = np.linspace(0.0, dur, int(sr * dur), endpoint=False)
        env = np.exp(-t * (55.0 if not sub else 120.0)) * np.minimum(1.0, t / 0.0008)
        sq = 0.5 * np.sign(np.sin(2 * np.pi * f1 * t)) + 0.5 * np.sign(np.sin(2 * np.pi * f2 * t))
        wave = np.tanh(sq * 0.8) * env
        gain = 0.72 if accent else (0.50 if not sub else 0.25)
        return (wave * gain).astype(np.float32)

    # RIMSHOT
    dur = 0.038 if not sub else 0.022
    t = np.linspace(0.0, dur, int(sr * dur), endpoint=False)
    rng = np.random.default_rng(42 if accent else 7)
    noise = rng.standard_normal(len(t))
    freq = 1650.0 if accent else 1120.0
    env = np.exp(-t * 110.0) * np.minimum(1.0, t / 0.0006)
    wave = (0.55 * np.sin(2 * np.pi * freq * t) + 0.45 * noise * np.exp(-t * 210.0)) * env
    gain = 0.90 if accent else (0.62 if not sub else 0.30)
    return (wave * gain).astype(np.float32)


def _active_main_beats(num: int, den: int, mult: float) -> set[int]:
    """Return 0-indexed beat positions inside a bar that emit main click pulses."""
    n = max(1, int(num))
    if mult != 0.5:
        return set(range(n))
    # Meter-aware musical pulse for half-time (÷2)
    if n == 4 and den == 4:
        return {0, 2}
    if n == 6 and den == 8:
        return {0, 3}
    if n in (2, 3, 5):
        return {0}
    if n % 2 == 0:
        return {b for b in range(n) if b % 2 == 0}
    return {0}


def generate_click_track(
    regions: List[TempoRegion],
    total_duration_sec: float,
    count_in_bars: int,
    sr: int,
    settings: ClickSettings,
    total_target_samples: Optional[int] = None,
    click_stop_sample: Optional[int] = None,
    lead_in_beats: Optional[int] = None,
) -> np.ndarray:
    """
    Generate a zero-drift stereo click track following every tempo region & time signature,
    running continuously from t=0 across the full beat-accurate lead-in (always 1x, downbeat
    accents anchored backwards from Bar 1 Beat 1 so partial leading bars stay strictly
    phase-locked), applying per-region click_multiplier (0.5 / 1.0 / 2.0) strictly to main
    pulses while keeping subdivisions (1/8, 1/16) anchored to the base 1x beat, and optionally
    stopping cleanly at click_stop_sample before a reverb decay tail while padding digital
    silence to exact total_target_samples.
    """
    total_samples = (
        max(1, int(total_target_samples))
        if total_target_samples is not None
        else max(1, int(round(total_duration_sec * sr)))
    )
    stop_limit = (
        max(0, min(total_samples, int(click_stop_sample)))
        if click_stop_sample is not None
        else total_samples
    )
    mono = np.zeros(total_samples, dtype=np.float32)

    hi_hit = _synth_click_sample(sr, settings.preset, accent=settings.accent_downbeat, sub=False)
    lo_hit = _synth_click_sample(sr, settings.preset, accent=False, sub=False)
    sub_hit = _synth_click_sample(sr, settings.preset, accent=False, sub=True)

    sub_div = 1
    if settings.subdivision == ClickSubdivision.EIGHTH:
        sub_div = 2
    elif settings.subdivision == ClickSubdivision.SIXTEENTH:
        sub_div = 4

    def place_hit(sample_idx: int, hit: np.ndarray) -> None:
        if sample_idx < 0 or sample_idx >= stop_limit:
            return
        end = min(total_samples, sample_idx + len(hit))
        mono[sample_idx:end] += hit[: end - sample_idx]

    if not regions:
        return np.stack([mono, mono], axis=0)

    # 1) Full beat-accurate lead-in at first region's BPM & meter (continuous from t=0, always 1x),
    # downbeat accents anchored backwards from Bar 1 Beat 1 so partial leading bars stay phase-locked.
    first_reg = regions[0]
    first_beat_dur = 60.0 / max(30.0, first_reg.target_bpm)
    n_beats = max(1, int(first_reg.time_signature_num))
    total_pre_beats = (
        max(0, int(lead_in_beats))
        if lead_in_beats is not None
        else max(0, int(count_in_bars)) * n_beats
    )
    t = 0.0
    for k in range(total_pre_beats):
        beats_before_bar1 = total_pre_beats - k
        is_downbeat = (beats_before_bar1 % n_beats) == 0
        place_hit(int(round(t * sr)), hi_hit if is_downbeat else lo_hit)
        for s in range(1, sub_div):
            st = t + (s / sub_div) * first_beat_dur
            place_hit(int(round(st * sr)), sub_hit)
        t += first_beat_dur

    # 2) All Tempo Regions sequentially (exact quantized beat grid), stopped at click_stop_sample
    for reg in regions:
        beat_dur = 60.0 / max(30.0, reg.target_bpm)
        n_bars = max(1, reg.end_bar - reg.start_bar)
        t_reg = reg.start_time_quant
        raw_mult = float(getattr(reg, "click_multiplier", 1.0) or 1.0)
        mult = raw_mult if raw_mult in (0.5, 1.0, 2.0) else 1.0
        main_beats = _active_main_beats(reg.time_signature_num, reg.time_signature_den, mult)
        for bar_idx in range(n_bars):
            for b in range(reg.time_signature_num):
                t_beat = t_reg + (bar_idx * reg.time_signature_num + b) * beat_dur
                emitted_offsets = set()
                if b in main_beats:
                    place_hit(int(round(t_beat * sr)), hi_hit if b == 0 else lo_hit)
                    emitted_offsets.add(0.0)
                if mult == 2.0:
                    place_hit(int(round((t_beat + 0.5 * beat_dur) * sr)), lo_hit)
                    emitted_offsets.add(0.5)
                for s in range(1, sub_div):
                    frac = s / float(sub_div)
                    if any(abs(frac - eo) < 1e-6 for eo in emitted_offsets):
                        continue
                    st = t_beat + frac * beat_dur
                    place_hit(int(round(st * sr)), sub_hit)

    mono = np.clip(mono * settings.volume, -0.96, 0.96).astype(np.float32)
    return np.stack([mono, mono], axis=0)
