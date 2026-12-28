from __future__ import annotations

from dataclasses import dataclass
from typing import Dict, List, Optional, Sequence

from .models import CueEvent, RegenciaSettings, TempoRegion

COUNT_WORDS_PT = ("Um", "Dois", "Três", "Quatro", "Cinco", "Seis")


def normalize_phrase_key(rate: str, text: str) -> str:
    return f"{(rate or '+0%').strip()}|{(text or '').strip().lower()}"


@dataclass(frozen=True)
class ScheduledRegenciaClip:
    phrase_key: str
    text: str
    rate: str
    start_sec: float
    max_duration_sec: float
    gain: float


def build_regencia_schedule(
    cues: Sequence[CueEvent],
    regions: Sequence[TempoRegion],
    settings: RegenciaSettings,
    lead_in_bars: int,
    count_in_bars_config: int,
    announcement_active: bool,
    announcement_text: str,
    count_in_start_sec: float,
    total_duration_sec: float,
    clip_durations: Dict[str, float],
    announcement_is_beep: bool = False,
    total_lead_in_beats: Optional[int] = None,
) -> List[ScheduledRegenciaClip]:
    """
    Pure deterministic cue placement schedule mirrored 1:1 in frontend regenciaScheduler.ts.
    - Places optional Track Name announcement at t=0.05s inside lead-in window.
    - Places beat-synced count-in during the final pre-Bar-1 bar when enabled.
    - Schedules adjacent cues sequentially (+0.06s anti-overlap gap) as individual cached
      clips — NO 0.55s composite string merging — so moving cues stays 100% cache-hit.
    """
    total_limit = max(0.0, float(total_duration_sec))
    if total_limit <= 0.0:
        return []

    schedule: List[ScheduledRegenciaClip] = []
    announcement_end_sec = 0.0

    # 0) Optional Track Name Announcement
    ann_clean = (announcement_text or "").strip()
    if announcement_active and not announcement_is_beep and ann_clean:
        p_key = normalize_phrase_key(settings.speech_rate, ann_clean)
        dur = float(clip_durations.get(p_key, 0.0))
        safe_max_end = max(0.05, count_in_start_sec - 0.08) if regions else total_limit
        max_dur = max(0.0, min(total_limit, safe_max_end) - 0.05)
        if dur > 0.0 and max_dur > 0.0:
            schedule.append(
                ScheduledRegenciaClip(
                    phrase_key=p_key,
                    text=ann_clean,
                    rate=settings.speech_rate,
                    start_sec=0.05,
                    max_duration_sec=round(max_dur, 6),
                    gain=1.0,
                )
            )
            announcement_end_sec = 0.05 + min(dur, max_dur)

    # 1) Beat-synced spoken Count-In during the final pre-Bar-1 bar (auto-activates when total >= 1 bar)
    occupied_until_sec = announcement_end_sec
    n_beats_first = int(regions[0].time_signature_num) if regions else 4
    eff_lead_in_beats = (
        int(total_lead_in_beats)
        if total_lead_in_beats is not None
        else int(lead_in_bars) * n_beats_first
    )
    has_spoken_count_in = (
        bool(settings.include_count_in)
        and eff_lead_in_beats >= n_beats_first
        and len(regions) > 0
    )
    if has_spoken_count_in:
        first_reg = regions[0]
        beat_dur = 60.0 / max(30.0, float(first_reg.target_bpm))
        n_beats = int(first_reg.time_signature_num)
        count_words = COUNT_WORDS_PT[:n_beats]
        bar_start_sec = max(0.0, float(count_in_start_sec))
        for b_idx, word in enumerate(count_words):
            start_sec = bar_start_sec + b_idx * beat_dur
            if start_sec >= total_limit:
                continue
            p_key = normalize_phrase_key("+18%", word)
            dur = float(clip_durations.get(p_key, 0.25))
            max_dur = min(beat_dur * 0.85, total_limit - start_sec)
            if max_dur <= 0.0:
                continue
            schedule.append(
                ScheduledRegenciaClip(
                    phrase_key=p_key,
                    text=word,
                    rate="+18%",
                    start_sec=round(start_sec, 6),
                    max_duration_sec=round(max_dur, 6),
                    gain=0.95,
                )
            )
            occupied_until_sec = max(
                occupied_until_sec,
                min(total_limit, start_sec + min(dur, max_dur)),
            )

    # 2) Active Cues (sequential, individual clips, deterministic anti-overlap)
    active_cues = [
        c
        for c in cues
        if c.enabled and (c.text or "").strip() and float(c.time_quant) < total_limit
    ]
    active_cues.sort(key=lambda c: (float(c.speak_time_quant), int(c.event_bar), float(c.event_beat)))

    announce_guard_sec = (announcement_end_sec + 0.15) if announcement_end_sec > 0.0 else 0.0
    last_end_sec = occupied_until_sec

    for cue in active_cues:
        t_speak = float(cue.speak_time_quant)
        if int(cue.event_bar) == 1:
            if announcement_active and t_speak < announce_guard_sec:
                free_slot_end = (
                    (count_in_start_sec - 0.15)
                    if has_spoken_count_in
                    else ((float(regions[0].start_time_quant) - 0.15) if regions else 0.0)
                )
                if announce_guard_sec + 0.35 <= free_slot_end:
                    t_speak = announce_guard_sec
                else:
                    continue
            elif has_spoken_count_in:
                cat_val = cue.category.value if hasattr(cue.category, "value") else str(cue.category)
                free_before_count_in = float(count_in_start_sec)
                if free_before_count_in < 0.45 and cat_val == "estrutura":
                    continue
                if t_speak < occupied_until_sec:
                    if free_before_count_in >= 0.45 and not announcement_active:
                        t_speak = 0.05
                    else:
                        continue
        if t_speak >= total_limit:
            continue

        start_sec = max(t_speak, last_end_sec + 0.06) if t_speak >= last_end_sec - 0.8 else t_speak
        if announcement_active and start_sec < announce_guard_sec:
            start_sec = announce_guard_sec
        if start_sec >= total_limit:
            continue

        cue_text = cue.text.strip()
        p_key = normalize_phrase_key(settings.speech_rate, cue_text)
        dur = float(clip_durations.get(p_key, 0.5))
        max_dur = max(0.0, total_limit - start_sec)
        if max_dur <= 0.0:
            continue

        schedule.append(
            ScheduledRegenciaClip(
                phrase_key=p_key,
                text=cue_text,
                rate=settings.speech_rate,
                start_sec=round(start_sec, 6),
                max_duration_sec=round(max_dur, 6),
                gain=1.0,
            )
        )
        last_end_sec = max(last_end_sec, min(total_limit, start_sec + min(dur, max_dur)))

    return schedule


def compose_regencia_peaks_from_schedule(
    schedule: Sequence[ScheduledRegenciaClip],
    mini_peaks_by_key: Dict[str, Sequence[float]],
    total_duration_sec: float,
    volume: float = 1.0,
    num_points: int = 900,
    bins_per_sec: int = 30,
) -> List[float]:
    """Composite a 900-bin timeline waveform purely from cached per-clip mini_peaks."""
    n_pts = max(1, int(num_points))
    peaks = [0.0] * n_pts
    total_dur = max(1e-6, float(total_duration_sec))
    vol = max(0.0, float(volume))

    for clip in schedule:
        mp = mini_peaks_by_key.get(clip.phrase_key)
        if not mp:
            continue
        clip_dur = min(len(mp) / float(max(1, bins_per_sec)), clip.max_duration_sec)
        if clip_dur <= 0.0:
            continue
        n_mp = min(len(mp), max(1, int(round(clip_dur * bins_per_sec))))
        scale = min(1.0, clip.gain * vol)
        for i in range(n_mp):
            val = float(mp[i]) * scale
            if val <= 0.0:
                continue
            t0 = clip.start_sec + i / float(bins_per_sec)
            t1 = min(clip.start_sec + clip_dur, clip.start_sec + (i + 1) / float(bins_per_sec))
            idx0 = max(0, min(n_pts - 1, int((t0 / total_dur) * n_pts)))
            idx1 = max(idx0, min(n_pts - 1, int((t1 / total_dur) * n_pts)))
            for j in range(idx0, idx1 + 1):
                if val > peaks[j]:
                    peaks[j] = val

    return [round(min(1.0, p), 4) for p in peaks]
