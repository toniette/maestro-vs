from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

from .count_in_patterns import (
    COUNT_WORDS_PT,
    DEFAULT_COUNT_IN_PATTERN,
    advance_click_beats,
    bpm_to_count_in_rate,
    expand_count_in_steps,
    get_count_in_span_beats,
)
from .models import CueEvent, RegenciaSettings, TempoRegion
from .tempo_quantizer import bar_beat_to_quant_time

OUT_OF_WINDOW_EPS_SEC = -0.005
RESERVATION_PAD_SEC = 0.06
PASS2_MIN_FIT_SEC = 0.25
ANNOUNCEMENT_START_SEC = 0.05
ANNOUNCEMENT_GUARD_SEC = 0.08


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
    cue_id: Optional[str] = None
    cue_kind: str = "spoken"


@dataclass(frozen=True)
class BlockSpan:
    start_sec: float
    end_sec: float


@dataclass(frozen=True)
class SkippedOverlapSlot:
    cue_id: str
    bar: int
    beat: float
    text: str


@dataclass(frozen=True)
class RegenciaScheduleResult:
    clips: List[ScheduledRegenciaClip] = field(default_factory=list)
    out_of_window_ids: List[str] = field(default_factory=list)
    suppressed_cue_ids: List[str] = field(default_factory=list)
    skipped_overlap_slots: List[SkippedOverlapSlot] = field(default_factory=list)
    block_spans_by_cue_id: Dict[str, BlockSpan] = field(default_factory=dict)
    announcement_suppressed: bool = False


def _region_for_bar(bar: int, regions: Sequence[TempoRegion]) -> TempoRegion:
    for reg in regions:
        if reg.start_bar <= bar < reg.end_bar:
            return reg
    return regions[0] if bar < regions[0].start_bar else regions[-1]


def _overlaps(a0: float, a1: float, b0: float, b1: float) -> bool:
    return a0 < b1 and b0 < a1


def _find_free_slot_before_deadline(
    preferred_start: float,
    desired_dur: float,
    deadline: float,
    occupied_intervals: Sequence[Tuple[float, float]],
    min_fit_sec: float = PASS2_MIN_FIT_SEC,
) -> Optional[Tuple[float, float]]:
    """
    Find a non-overlapping placement inside [0, deadline] relative to Pass-1 reservations
    and already-scheduled Pass-2 intervals.
    Returns (start_sec, max_duration_sec) or None if no >= min_fit_sec slot exists.
    """
    if deadline <= 0.0:
        return None

    sorted_occ = sorted(occupied_intervals, key=lambda iv: (iv[0], iv[1]))
    # Merge overlapping occupied intervals
    merged: List[Tuple[float, float]] = []
    for s0, s1 in sorted_occ:
        if s1 <= 0.0:
            continue
        cs0 = max(0.0, s0)
        if merged and cs0 <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], s1))
        else:
            merged.append((cs0, s1))

    # Build free intervals inside [0.0, deadline]
    free_gaps: List[Tuple[float, float]] = []
    cur = 0.0
    for s0, s1 in merged:
        if s0 >= deadline:
            break
        if s0 > cur:
            free_gaps.append((cur, min(deadline, s0)))
        cur = max(cur, s1)
    if cur < deadline:
        free_gaps.append((cur, deadline))

    if not free_gaps:
        return None

    # 1) Try preferred_start inside any free gap (or pushing slightly right inside same/later gap)
    best_right: Optional[Tuple[float, float]] = None
    for g0, g1 in free_gaps:
        if g1 <= preferred_start and g1 - g0 < min_fit_sec:
            continue
        if g0 <= preferred_start < g1:
            avail = g1 - preferred_start
            if avail >= min_fit_sec:
                return preferred_start, avail
        elif g0 > preferred_start:
            avail = g1 - g0
            if avail >= min_fit_sec and best_right is None:
                best_right = (g0, avail)

    if best_right is not None:
        return best_right

    # 2) Pull earlier into the latest free gap ending at or before preferred_start
    for g0, g1 in reversed(free_gaps):
        if g1 <= preferred_start + 1e-6:
            avail = g1 - g0
            if avail >= min_fit_sec:
                start = max(g0, g1 - desired_dur)
                return start, g1 - start

    # 3) If preferred_start sat inside an occupied block but an earlier gap fits
    for g0, g1 in reversed(free_gaps):
        if g0 < preferred_start:
            avail = g1 - g0
            if avail >= min_fit_sec:
                start = max(g0, g1 - desired_dur)
                return start, g1 - start

    return None


def build_regencia_schedule_with_result(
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
) -> RegenciaScheduleResult:
    """
    Two-pass deterministic cue placement scheduler mirrored 1:1 in frontend regenciaScheduler.ts.

    Pass 1 (Hard-Locked Count-Ins & Bounded Announcement):
      - Schedules enabled in-window count_in blocks strictly on Click beats across region boundaries.
      - Out-of-window blocks (block_start_sec < -0.005) are muted whole and recorded in out_of_window_ids.
      - Overlapping later count-in slots are skipped and recorded in skipped_overlap_slots.
      - Registers one contiguous reservation [block_start - 0.06, block_end + 0.06] per active block.
      - Places Track Name announcement at t=0.05s bounded by min(earliest_count_in, first_reg_start) - 0.08.

    Pass 2 (Elastic Regular Spoken Cues):
      - Schedules enabled spoken cues outside Pass-1 reservations and prior Pass-2 cues (+0.06s pad).
      - Pulls earlier / trims only if >= 0.25s fits before the reservation; never pushes past own time_quant.
    """
    del lead_in_bars, count_in_bars_config, total_lead_in_beats  # Retired legacy implicit params

    total_limit = max(0.0, float(total_duration_sec))
    if total_limit <= 0.0:
        return RegenciaScheduleResult()

    clips: List[ScheduledRegenciaClip] = []
    out_of_window_ids: List[str] = []
    suppressed_cue_ids: List[str] = []
    skipped_overlap_slots: List[SkippedOverlapSlot] = []
    block_spans_by_cue_id: Dict[str, BlockSpan] = {}
    announcement_suppressed = False

    lead_in_sec = float(regions[0].start_time_quant) if regions else 0.0

    # --- PASS 1: Hard-Locked Count-In Blocks ---
    count_in_cues = [
        c for c in cues if c.enabled and getattr(c, "cue_kind", "spoken") == "count_in"
    ]
    count_in_entries: List[Tuple[float, CueEvent]] = []
    for c in count_in_cues:
        if regions:
            b_start = bar_beat_to_quant_time(
                c.event_bar, c.event_beat, list(regions), lead_in_sec, clamp_zero=False
            )
        else:
            b_start = float(c.time_quant)
        if b_start < OUT_OF_WINDOW_EPS_SEC:
            out_of_window_ids.append(c.id)
            continue
        if b_start >= total_limit:
            continue
        count_in_entries.append((b_start, c))

    count_in_entries.sort(key=lambda pair: (pair[0], pair[1].id))

    occupied_beat_keys: set[Tuple[int, int]] = set()
    pass1_reservations: List[Tuple[float, float]] = []
    earliest_count_in_start: Optional[float] = None

    for raw_block_start, cue in count_in_entries:
        block_start = max(0.0, raw_block_start)
        if not regions:
            continue
        start_reg = _region_for_bar(cue.event_bar, regions)
        pattern_id = cue.count_in_pattern or DEFAULT_COUNT_IN_PATTERN
        steps = expand_count_in_steps(pattern_id, start_reg.time_signature_num)
        span_beats = get_count_in_span_beats(pattern_id, start_reg.time_signature_num)
        end_bar, end_beat = advance_click_beats(
            cue.event_bar, cue.event_beat, span_beats, regions
        )
        block_end = min(
            total_limit,
            max(
                block_start,
                bar_beat_to_quant_time(end_bar, end_beat, list(regions), lead_in_sec, clamp_zero=False),
            ),
        )
        block_spans_by_cue_id[cue.id] = BlockSpan(
            start_sec=round(block_start, 6),
            end_sec=round(block_end, 6),
        )
        if earliest_count_in_start is None or block_start < earliest_count_in_start:
            earliest_count_in_start = block_start

        for idx, step in enumerate(steps):
            s_bar, s_beat = advance_click_beats(
                cue.event_bar, cue.event_beat, step.beat_offset, regions
            )
            step_start = max(
                0.0,
                bar_beat_to_quant_time(s_bar, s_beat, list(regions), lead_in_sec, clamp_zero=False),
            )
            if step_start >= total_limit:
                continue
            slot_key = (s_bar, int(round(s_beat * 1000.0)))
            if slot_key in occupied_beat_keys:
                skipped_overlap_slots.append(
                    SkippedOverlapSlot(
                        cue_id=cue.id,
                        bar=s_bar,
                        beat=s_beat,
                        text=step.word,
                    )
                )
                continue
            occupied_beat_keys.add(slot_key)

            local_reg = _region_for_bar(s_bar, regions)
            local_beat_dur = 60.0 / max(30.0, float(local_reg.target_bpm))
            if idx + 1 < len(steps):
                n_bar, n_beat = advance_click_beats(
                    cue.event_bar, cue.event_beat, steps[idx + 1].beat_offset, regions
                )
                next_start = max(
                    step_start,
                    bar_beat_to_quant_time(n_bar, n_beat, list(regions), lead_in_sec, clamp_zero=False),
                )
                slot_gap = max(0.0, next_start - step_start)
            else:
                slot_gap = local_beat_dur

            rate = bpm_to_count_in_rate(local_reg.target_bpm)
            p_key = normalize_phrase_key(rate, step.word)
            max_dur = min(max(0.0, slot_gap - 0.02), local_beat_dur * 0.85, total_limit - step_start)
            if max_dur <= 0.0:
                continue

            clips.append(
                ScheduledRegenciaClip(
                    phrase_key=p_key,
                    text=step.word,
                    rate=rate,
                    start_sec=round(step_start, 6),
                    max_duration_sec=round(max_dur, 6),
                    gain=0.95,
                    cue_id=cue.id,
                    cue_kind="count_in",
                )
            )

        # Contiguous reservation window blocks regular cues from slipping inside spaced gaps
        pass1_reservations.append(
            (max(0.0, block_start - RESERVATION_PAD_SEC), min(total_limit, block_end + RESERVATION_PAD_SEC))
        )

    # --- PASS 1b: Bounded Track Name Announcement ---
    ann_clean = (announcement_text or "").strip()
    if announcement_active and not announcement_is_beep and ann_clean:
        p_key = normalize_phrase_key(settings.speech_rate, ann_clean)
        dur = float(clip_durations.get(p_key, 0.0))
        bound_candidates: List[float] = [total_limit]
        if earliest_count_in_start is not None:
            bound_candidates.append(earliest_count_in_start - ANNOUNCEMENT_GUARD_SEC)
        if regions:
            bound_candidates.append(float(regions[0].start_time_quant) - ANNOUNCEMENT_GUARD_SEC)
        safe_max_end = min(bound_candidates)
        max_dur = safe_max_end - ANNOUNCEMENT_START_SEC
        if dur <= 0.0 or max_dur <= 0.0:
            announcement_suppressed = True
        else:
            clips.append(
                ScheduledRegenciaClip(
                    phrase_key=p_key,
                    text=ann_clean,
                    rate=settings.speech_rate,
                    start_sec=ANNOUNCEMENT_START_SEC,
                    max_duration_sec=round(max_dur, 6),
                    gain=1.0,
                    cue_id=None,
                    cue_kind="announcement",
                )
            )
            ann_end = ANNOUNCEMENT_START_SEC + min(dur, max_dur)
            pass1_reservations.append(
                (0.0, min(total_limit, ann_end + RESERVATION_PAD_SEC))
            )

    # --- PASS 2: Elastic Regular Spoken Cues ---
    occupied_intervals: List[Tuple[float, float]] = list(pass1_reservations)
    regular_cues = [
        c
        for c in cues
        if c.enabled
        and getattr(c, "cue_kind", "spoken") != "count_in"
        and (c.text or "").strip()
    ]
    regular_cues.sort(
        key=lambda c: (float(c.speak_time_quant), int(c.event_bar), float(c.event_beat), c.id)
    )

    for cue in regular_cues:
        if regions:
            t_event = bar_beat_to_quant_time(
                cue.event_bar, cue.event_beat, list(regions), lead_in_sec, clamp_zero=False
            )
            ev_reg = _region_for_bar(cue.event_bar, regions)
            lead_sec = float(cue.lead_beats) * (60.0 / max(30.0, float(ev_reg.target_bpm)))
            t_speak_raw = t_event - lead_sec
        else:
            t_event = float(cue.time_quant)
            t_speak_raw = float(cue.speak_time_quant)

        if t_event >= total_limit:
            continue

        # Check out-of-window negative cue
        if t_speak_raw < OUT_OF_WINDOW_EPS_SEC and t_event < PASS2_MIN_FIT_SEC:
            out_of_window_ids.append(cue.id)
            continue

        cue_text = cue.text.strip()
        p_key = normalize_phrase_key(settings.speech_rate, cue_text)
        dur = float(clip_durations.get(p_key, 0.5))

        preferred_start = max(0.0, t_speak_raw)
        # Never push a pre-event cue past its own musical event timestamp
        deadline = min(total_limit, max(0.0, t_event)) if float(cue.lead_beats) > 0.0 and t_event > 0.0 else total_limit
        if float(cue.lead_beats) > 0.0 and t_event <= PASS2_MIN_FIT_SEC:
            # Negative cue with no room before event timestamp
            out_of_window_ids.append(cue.id)
            continue

        placement = _find_free_slot_before_deadline(
            preferred_start=preferred_start,
            desired_dur=dur,
            deadline=deadline,
            occupied_intervals=occupied_intervals,
            min_fit_sec=PASS2_MIN_FIT_SEC,
        )
        if placement is None:
            # If the raw speak time itself was before 0.0 and there's no room at all, mark out_of_window; otherwise suppressed
            if t_speak_raw < OUT_OF_WINDOW_EPS_SEC:
                out_of_window_ids.append(cue.id)
            else:
                suppressed_cue_ids.append(cue.id)
            continue

        start_sec, avail_dur = placement
        if start_sec >= total_limit:
            continue
        actual_dur = min(dur, avail_dur)
        clips.append(
            ScheduledRegenciaClip(
                phrase_key=p_key,
                text=cue_text,
                rate=settings.speech_rate,
                start_sec=round(start_sec, 6),
                max_duration_sec=round(avail_dur, 6),
                gain=1.0,
                cue_id=cue.id,
                cue_kind="spoken",
            )
        )
        occupied_intervals.append(
            (max(0.0, start_sec - RESERVATION_PAD_SEC), min(total_limit, start_sec + actual_dur + RESERVATION_PAD_SEC))
        )

    clips.sort(key=lambda cl: (cl.start_sec, 0 if cl.cue_kind == "count_in" else 1, cl.cue_id or ""))

    return RegenciaScheduleResult(
        clips=clips,
        out_of_window_ids=out_of_window_ids,
        suppressed_cue_ids=suppressed_cue_ids,
        skipped_overlap_slots=skipped_overlap_slots,
        block_spans_by_cue_id=block_spans_by_cue_id,
        announcement_suppressed=announcement_suppressed,
    )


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
    """Compatibility wrapper returning scheduled clip list."""
    return build_regencia_schedule_with_result(
        cues=cues,
        regions=regions,
        settings=settings,
        lead_in_bars=lead_in_bars,
        count_in_bars_config=count_in_bars_config,
        announcement_active=announcement_active,
        announcement_text=announcement_text,
        count_in_start_sec=count_in_start_sec,
        total_duration_sec=total_duration_sec,
        clip_durations=clip_durations,
        announcement_is_beep=announcement_is_beep,
        total_lead_in_beats=total_lead_in_beats,
    ).clips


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
