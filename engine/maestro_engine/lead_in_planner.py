from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Callable, List, Optional, Tuple

from .models import ClickSettings, RegenciaSettings, TempoRegion

ANNOUNCEMENT_START_OFFSET_SEC = 0.05
ANNOUNCEMENT_MIN_GAP_SEC = 0.25
MAX_EXTRA_ANNOUNCEMENT_BARS = 4

MeasureTtsFn = Callable[[str, str, str, int], Tuple[float, str]]


@dataclass
class LeadInPlan:
    count_in_bars_config: int
    announcement_active: bool
    announcement_text: str
    announcement_sec: float
    announcement_engine: Optional[str]
    reused_bars: int
    extra_announcement_bars: int
    total_lead_in_bars: int
    lead_in_samples: int
    announcement_bars: int
    announcement_window_end_sec: float
    count_in_start_sec: float
    count_in_start_sample: int
    extra_head_beats: int = 0
    total_lead_in_beats: int = 0
    spoken_count_in_active: bool = False
    warnings: List[str] = field(default_factory=list)


def plan_lead_in(
    click_settings: ClickSettings,
    regencia_settings: RegenciaSettings,
    first_reg: Optional[TempoRegion],
    sr: int,
    measure_tts_fn: Optional[MeasureTtsFn] = None,
    extra_head_beats: int = 0,
) -> LeadInPlan:
    """
    Pure lead-in planner implementing OQ2 = C:
    - Preserves user's click_settings.count_in_bars (0..4) untouched.
    - When Track Name announcement is active, measures its real clip duration first.
    - Reuses any empty existing count-in bars (bars before the final spoken count-in bar when
      include_count_in=True, or all count_in_bars when include_count_in=False), expanding
      only by the extra whole bars strictly required (capped at MAX_EXTRA_ANNOUNCEMENT_BARS).
    - Never uses a 660 Hz beep fallback as a track announcement.
    """
    base_count_in = int(click_settings.count_in_bars)
    if first_reg is None:
        return LeadInPlan(
            count_in_bars_config=base_count_in,
            announcement_active=False,
            announcement_text="",
            announcement_sec=0.0,
            announcement_engine=None,
            reused_bars=0,
            extra_announcement_bars=0,
            total_lead_in_bars=base_count_in,
            lead_in_samples=0,
            announcement_bars=0,
            announcement_window_end_sec=0.0,
            count_in_start_sec=0.0,
            count_in_start_sample=0,
            extra_head_beats=0,
            total_lead_in_beats=0,
            spoken_count_in_active=False,
            warnings=[],
        )

    n_beats = max(1, int(first_reg.time_signature_num))
    extra_beats = max(0, min(2 * n_beats, int(extra_head_beats or 0)))
    beat_dur = 60.0 / max(30.0, float(first_reg.target_bpm))
    bar_dur = n_beats * beat_dur
    warnings: List[str] = []

    raw_text = (regencia_settings.track_name_text or "").strip()
    wants_announce = bool(regencia_settings.announce_track_name) and bool(raw_text)

    announcement_active = False
    announcement_sec = 0.0
    announcement_engine: Optional[str] = None
    needed_bars = 0

    if wants_announce:
        if measure_tts_fn is not None:
            announcement_sec, announcement_engine = measure_tts_fn(
                raw_text,
                regencia_settings.voice,
                regencia_settings.speech_rate,
                sr,
            )
        else:
            # Conservative fallback estimate if no TTS measurer provided
            announcement_sec = min(4.0, max(0.8, len(raw_text) * 0.075))
            announcement_engine = "estimated"

        if announcement_engine == "beep_fallback":
            warnings.append(
                "Anúncio do nome da faixa desativado nesta renderização: falha no TTS (bip de 660 Hz suprimido)."
            )
            announcement_active = False
            announcement_sec = 0.0
        elif announcement_sec <= 0.05:
            warnings.append("Anúncio do nome da faixa vazio após síntese TTS; nenhuma margem extra adicionada.")
            announcement_active = False
            announcement_sec = 0.0
        else:
            announcement_active = True
            if announcement_engine == "espeak-ng":
                warnings.append(
                    "Anúncio sintetizado via espeak-ng (offline); duração pode variar em relação à voz neural."
                )
            needed_sec = ANNOUNCEMENT_START_OFFSET_SEC + announcement_sec + ANNOUNCEMENT_MIN_GAP_SEC
            raw_needed = max(1, int(math.ceil(needed_sec / max(1e-6, bar_dur))))
            if raw_needed > MAX_EXTRA_ANNOUNCEMENT_BARS + max(0, base_count_in):
                needed_bars = MAX_EXTRA_ANNOUNCEMENT_BARS + max(0, base_count_in)
                warnings.append(
                    f"Anúncio excede o limite de expansão de entrada; limitado a {needed_bars} compasso(s)."
                )
            else:
                needed_bars = raw_needed

    # Decoupled from live project.cues[] so dragging/adding/removing count-in blocks never shifts lead_in_bars.
    spoken_count_in_reserved = 1 if base_count_in >= 1 else 0
    free_existing_bars = max(0, base_count_in - spoken_count_in_reserved)

    if announcement_active:
        reused_bars = min(free_existing_bars, needed_bars)
        extra_bars = min(MAX_EXTRA_ANNOUNCEMENT_BARS, max(0, needed_bars - reused_bars))
        announcement_bars = reused_bars + extra_bars
    else:
        reused_bars = 0
        extra_bars = 0
        announcement_bars = 0

    base_bars = base_count_in + extra_bars
    total_lead_in_beats = base_bars * n_beats + extra_beats
    lead_in_sec = total_lead_in_beats * beat_dur
    lead_in_samples = int(round(lead_in_sec * sr))
    total_lead_in_bars = int(math.ceil(total_lead_in_beats / float(n_beats))) if total_lead_in_beats > 0 else 0

    spoken_count_in_active = (
        total_lead_in_beats >= n_beats
        and (
            base_count_in >= 1
            or not announcement_active
            or total_lead_in_beats >= (announcement_bars + 1) * n_beats
        )
    )
    if spoken_count_in_active:
        count_in_start_sec = max(0.0, lead_in_sec - bar_dur)
    else:
        count_in_start_sec = lead_in_sec
    count_in_start_sample = int(round(count_in_start_sec * sr))

    announcement_window_end_sec = (
        min(count_in_start_sec, ANNOUNCEMENT_START_OFFSET_SEC + announcement_sec)
        if announcement_active
        else 0.0
    )

    return LeadInPlan(
        count_in_bars_config=base_count_in,
        announcement_active=announcement_active,
        announcement_text=raw_text if announcement_active else "",
        announcement_sec=round(float(announcement_sec), 4),
        announcement_engine=announcement_engine,
        reused_bars=reused_bars,
        extra_announcement_bars=extra_bars,
        total_lead_in_bars=total_lead_in_bars,
        lead_in_samples=lead_in_samples,
        announcement_bars=announcement_bars,
        announcement_window_end_sec=round(float(announcement_window_end_sec), 4),
        count_in_start_sec=round(float(count_in_start_sec), 4),
        count_in_start_sample=count_in_start_sample,
        extra_head_beats=extra_beats,
        total_lead_in_beats=total_lead_in_beats,
        spoken_count_in_active=spoken_count_in_active,
        warnings=warnings,
    )
