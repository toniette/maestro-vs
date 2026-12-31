from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Dict, List, Optional, Sequence, Tuple

COUNT_WORDS_PT: Tuple[str, ...] = ("Um", "Dois", "Três", "Quatro", "Cinco", "Seis", "Sete")

COUNT_IN_PATTERN_IDS: Tuple[str, ...] = (
    "bar_1",
    "bars_2_half",
    "half_bar_last",
    "spaced_2",
)

DEFAULT_COUNT_IN_PATTERN = "bar_1"

PATTERN_LABELS_PT: Dict[str, str] = {
    "bar_1": "1 compasso",
    "bars_2_half": "2 compassos",
    "half_bar_last": "Meio compasso (final)",
    "spaced_2": "Espaçado (2 pulsos)",
}


@dataclass(frozen=True)
class CountInStep:
    beat_offset: float
    word: str


def _bar_1_steps(n_beats: int) -> Tuple[CountInStep, ...]:
    n = max(1, min(7, int(n_beats)))
    return tuple(CountInStep(float(i), COUNT_WORDS_PT[i]) for i in range(n))


_PATTERN_MATRIX: Dict[str, Dict[int, Tuple[CountInStep, ...]]] = {
    "bar_1": {
        2: (CountInStep(0.0, "Um"), CountInStep(1.0, "Dois")),
        3: (CountInStep(0.0, "Um"), CountInStep(1.0, "Dois"), CountInStep(2.0, "Três")),
        4: (
            CountInStep(0.0, "Um"),
            CountInStep(1.0, "Dois"),
            CountInStep(2.0, "Três"),
            CountInStep(3.0, "Quatro"),
        ),
        5: (
            CountInStep(0.0, "Um"),
            CountInStep(1.0, "Dois"),
            CountInStep(2.0, "Três"),
            CountInStep(3.0, "Quatro"),
            CountInStep(4.0, "Cinco"),
        ),
        6: (
            CountInStep(0.0, "Um"),
            CountInStep(1.0, "Dois"),
            CountInStep(2.0, "Três"),
            CountInStep(3.0, "Quatro"),
            CountInStep(4.0, "Cinco"),
            CountInStep(5.0, "Seis"),
        ),
        7: (
            CountInStep(0.0, "Um"),
            CountInStep(1.0, "Dois"),
            CountInStep(2.0, "Três"),
            CountInStep(3.0, "Quatro"),
            CountInStep(4.0, "Cinco"),
            CountInStep(5.0, "Seis"),
            CountInStep(6.0, "Sete"),
        ),
    },
    "bars_2_half": {
        2: (CountInStep(0.0, "Um"), CountInStep(2.0, "Um"), CountInStep(3.0, "Dois")),
        3: (
            CountInStep(0.0, "Um"),
            CountInStep(3.0, "Um"),
            CountInStep(4.0, "Dois"),
            CountInStep(5.0, "Três"),
        ),
        4: (
            CountInStep(0.0, "Um"),
            CountInStep(2.0, "Dois"),
            CountInStep(4.0, "Um"),
            CountInStep(5.0, "Dois"),
            CountInStep(6.0, "Três"),
            CountInStep(7.0, "Quatro"),
        ),
        5: (
            CountInStep(0.0, "Um"),
            CountInStep(3.0, "Dois"),
            CountInStep(5.0, "Um"),
            CountInStep(6.0, "Dois"),
            CountInStep(7.0, "Três"),
            CountInStep(8.0, "Quatro"),
            CountInStep(9.0, "Cinco"),
        ),
        6: (
            CountInStep(0.0, "Um"),
            CountInStep(3.0, "Quatro"),
            CountInStep(6.0, "Um"),
            CountInStep(7.0, "Dois"),
            CountInStep(8.0, "Três"),
            CountInStep(9.0, "Quatro"),
            CountInStep(10.0, "Cinco"),
            CountInStep(11.0, "Seis"),
        ),
        7: (
            CountInStep(0.0, "Um"),
            CountInStep(4.0, "Cinco"),
            CountInStep(7.0, "Um"),
            CountInStep(8.0, "Dois"),
            CountInStep(9.0, "Três"),
            CountInStep(10.0, "Quatro"),
            CountInStep(11.0, "Cinco"),
            CountInStep(12.0, "Seis"),
            CountInStep(13.0, "Sete"),
        ),
    },
    "half_bar_last": {
        2: (CountInStep(0.0, "Um"), CountInStep(1.0, "Dois")),
        3: (CountInStep(0.0, "Dois"), CountInStep(1.0, "Três")),
        4: (CountInStep(0.0, "Três"), CountInStep(1.0, "Quatro")),
        5: (CountInStep(0.0, "Três"), CountInStep(1.0, "Quatro"), CountInStep(2.0, "Cinco")),
        6: (CountInStep(0.0, "Quatro"), CountInStep(1.0, "Cinco"), CountInStep(2.0, "Seis")),
        7: (CountInStep(0.0, "Cinco"), CountInStep(1.0, "Seis"), CountInStep(2.0, "Sete")),
    },
    "spaced_2": {
        2: (CountInStep(0.0, "Um"), CountInStep(1.0, "Dois")),
        3: (CountInStep(0.0, "Um"), CountInStep(1.5, "Dois")),
        4: (CountInStep(0.0, "Um"), CountInStep(2.0, "Dois")),
        5: (CountInStep(0.0, "Um"), CountInStep(3.0, "Dois")),
        6: (CountInStep(0.0, "Um"), CountInStep(3.0, "Dois")),
        7: (CountInStep(0.0, "Um"), CountInStep(4.0, "Dois")),
    },
}


def is_valid_count_in_pattern(pattern_id: Optional[str]) -> bool:
    return bool(pattern_id) and pattern_id in _PATTERN_MATRIX


def normalize_count_in_pattern(pattern_id: Optional[str]) -> str:
    if not pattern_id:
        return DEFAULT_COUNT_IN_PATTERN
    if pattern_id not in _PATTERN_MATRIX:
        return DEFAULT_COUNT_IN_PATTERN
    return pattern_id


def bpm_to_count_in_rate(bpm: float) -> str:
    """2-tier discrete BPM-to-rate bucketing (half-open at 115.0 BPM)."""
    return "+0%" if float(bpm) < 115.0 else "+22%"


def parse_rate_percent(rate: str) -> float:
    cleaned = (rate or "+0%").strip().replace("%", "")
    try:
        return float(cleaned)
    except ValueError:
        return 0.0


def rate_to_espeak_wpm(rate: str) -> int:
    pct = parse_rate_percent(rate)
    return max(100, min(320, int(round(172.0 * (1.0 + pct / 100.0)))))


def expand_count_in_steps(
    pattern_id: Optional[str],
    time_signature_num: int,
) -> List[CountInStep]:
    pid = normalize_count_in_pattern(pattern_id)
    n = int(time_signature_num)
    row = _PATTERN_MATRIX[pid]
    if n in row:
        return list(row[n])
    if pid == "bar_1":
        return list(_bar_1_steps(n))
    return list(_bar_1_steps(n))


def get_count_in_span_beats(
    pattern_id: Optional[str],
    time_signature_num: int,
) -> float:
    pid = normalize_count_in_pattern(pattern_id)
    n = max(1, int(time_signature_num))
    if pid == "bars_2_half":
        return float(2 * n)
    if pid == "half_bar_last":
        if n == 2:
            return 2.0
        if n in (3, 4):
            return 2.0
        if n in (5, 6, 7):
            return 3.0
        return float(max(1, n // 2))
    if pid == "spaced_2":
        return float(n)
    return float(n)


def format_count_in_canonical_text(pattern_id: Optional[str]) -> str:
    pid = normalize_count_in_pattern(pattern_id)
    return f"Contagem {PATTERN_LABELS_PT[pid]}"


def format_count_in_display_label(
    pattern_id: Optional[str],
    time_signature_num: int,
    time_signature_den: int = 4,
) -> str:
    pid = normalize_count_in_pattern(pattern_id)
    n = max(1, int(time_signature_num))
    d = max(1, int(time_signature_den))
    if pid == "bar_1":
        return f"Contagem {n}/{d}"
    if pid == "bars_2_half":
        return f"Contagem 2c ({n}/{d})"
    if pid == "half_bar_last":
        return f"Contagem curta ({n}/{d})"
    if pid == "spaced_2":
        return f"Contagem espaçada ({n}/{d})"
    return f"Contagem {n}/{d}"


def _region_for_bar(bar: int, regions: Sequence[object]) -> object:
    if not regions:
        raise ValueError("regions must not be empty")
    for reg in regions:
        s_bar = int(getattr(reg, "start_bar"))
        e_bar = int(getattr(reg, "end_bar"))
        if s_bar <= bar < e_bar:
            return reg
    first = regions[0]
    if bar < int(getattr(first, "start_bar")):
        return first
    return regions[-1]


def advance_click_beats(
    start_bar: int,
    start_beat: float,
    beat_offset: float,
    regions: Sequence[object],
) -> Tuple[int, float]:
    """
    Walk forward along the zero-less Click grid (..., -2, -1, 1, 2, ... — never Bar 0)
    from (start_bar, start_beat) by beat_offset beats (supports fractional offsets such
    as 1.5 in 3/4 spaced_2). Extrapolates using regions[0] before Bar 1 and regions[-1]
    after the last region.
    """
    if not regions:
        return int(start_bar), float(start_beat) + float(beat_offset)

    bar = int(start_bar)
    if bar == 0:
        bar = 1
    beat = float(start_beat)
    remaining = float(beat_offset)

    eps = 1e-9
    if remaining < -eps:
        # Backward walk if ever needed
        rem_back = -remaining
        while rem_back > eps:
            reg = _region_for_bar(bar, regions)
            n_beats = max(1, int(getattr(reg, "time_signature_num")))
            to_bar_start = beat - 1.0
            if rem_back <= to_bar_start + eps:
                beat = max(1.0, beat - rem_back)
                rem_back = 0.0
            else:
                rem_back -= to_bar_start
                # Step into previous bar's end
                prev_bar = -1 if bar == 1 else bar - 1
                prev_reg = _region_for_bar(prev_bar, regions)
                prev_n = max(1, int(getattr(prev_reg, "time_signature_num")))
                rem_back -= 1.0
                bar = prev_bar
                beat = float(prev_n)
                if rem_back < 0.0:
                    beat = float(prev_n) + rem_back
                    rem_back = 0.0
        return bar, round(beat, 6)

    while remaining > eps:
        reg = _region_for_bar(bar, regions)
        n_beats = max(1, int(getattr(reg, "time_signature_num")))
        # Available room inside current bar before next bar's beat 1.0
        room_to_next_bar = (n_beats + 1.0) - beat
        if room_to_next_bar <= eps:
            bar = 1 if bar == -1 else bar + 1
            beat = 1.0
            continue
        if remaining < room_to_next_bar - eps:
            beat += remaining
            remaining = 0.0
        else:
            remaining -= room_to_next_bar
            bar = 1 if bar == -1 else bar + 1
            beat = 1.0

    # Clean float rounding artifacts near integers
    if abs(beat - round(beat)) < 1e-6:
        beat = float(round(beat))
    else:
        beat = round(beat, 6)
    return bar, beat


def extract_required_count_in_tokens(
    cues: Sequence[object],
    regions: Sequence[object],
) -> List[Tuple[str, str]]:
    """
    Single-source extractor returning deduplicated (rate, word) tuples required
    to synthesize/preload every enabled count_in cue across its local region BPM tiers.
    """
    if not regions:
        return []
    seen = set()
    out: List[Tuple[str, str]] = []
    for cue in cues:
        if not getattr(cue, "enabled", True):
            continue
        if getattr(cue, "cue_kind", "spoken") != "count_in":
            continue
        start_bar = int(getattr(cue, "event_bar", -1))
        if start_bar == 0:
            continue
        start_beat = float(getattr(cue, "event_beat", 1.0))
        pattern_id = getattr(cue, "count_in_pattern", None) or DEFAULT_COUNT_IN_PATTERN
        start_reg = _region_for_bar(start_bar, regions)
        n_beats = int(getattr(start_reg, "time_signature_num", 4))
        steps = expand_count_in_steps(pattern_id, n_beats)
        for step in steps:
            s_bar, s_beat = advance_click_beats(start_bar, start_beat, step.beat_offset, regions)
            local_reg = _region_for_bar(s_bar, regions)
            rate = bpm_to_count_in_rate(float(getattr(local_reg, "target_bpm", 120.0)))
            key = (rate, step.word.lower())
            if key not in seen:
                seen.add(key)
                out.append((rate, step.word))
    return out
