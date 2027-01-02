from __future__ import annotations

from enum import Enum
import logging
import uuid
from typing import Any, Dict, List, Literal, Optional, Tuple
from pydantic import BaseModel, Field, field_validator, model_validator

from .count_in_patterns import (
    DEFAULT_COUNT_IN_PATTERN,
    format_count_in_canonical_text,
    format_count_in_display_label,
    is_valid_count_in_pattern,
)
from .dsp_models import MasterChainSettings, TrackDspSettings
from .stems_catalog import ALL_TRACK_IDS, MUSICAL_TRACK_IDS

logger = logging.getLogger(__name__)


class SeparationEngine(str, Enum):
    BS_ROFORMER_CASCADE = "bs_roformer_cascade"
    BS_ROFORMER_SW = "bs_roformer_sw"
    HTDEMUCS_6S = "htdemucs_6s"
    HTDEMUCS = "htdemucs"
    FAST_DSP = "fast_dsp"
    NONE = "none"


class ProcessingTelemetry(BaseModel):
    backend_id: str = "local"
    models_used: List[str] = Field(default_factory=list)
    device: str = "cpu"
    residual_policy: str = "direct"
    harmonic_bed_snr_db: Optional[float] = None
    alignment_lag_samples: int = 0
    stage_alignment_lags_samples: Dict[str, int] = Field(default_factory=dict)
    stage_lag_confidences: Dict[str, float] = Field(default_factory=dict)
    stage_pre_residual_snr_db: Dict[str, float] = Field(default_factory=dict)
    linked_gain_scale: float = 1.0
    linked_gain_db: float = 0.0
    quantization_mode: str = "rubberband_r3"  # bypass_identity | rubberband_r3 | librosa_fallback
    max_timemap_drift_ms: float = 0.0
    trim_mode: str = "disabled"               # auto | manual | disabled
    head_trim_sec: float = 0.0
    tail_trim_sec: Optional[float] = None
    auto_head_trim_sec: float = 0.0
    auto_tail_trim_sec: Optional[float] = None
    head_floor_db: Optional[float] = None
    tail_floor_db: Optional[float] = None
    tail_fade_out_ms: int = 0
    click_stop_sec: Optional[float] = None
    announcement_engine: Optional[str] = None
    announcement_duration_sec: float = 0.0
    announcement_bars: int = 0
    lead_in_bars: int = 1
    total_num_samples: int = 0
    stage_timings_sec: Dict[str, float] = Field(default_factory=dict)
    warnings: List[str] = Field(default_factory=list)
    trimmed_head_past_bar1: bool = False
    shifted_bars: int = 0
    extra_head_beats: int = 0
    total_lead_in_beats: int = 0
    count_in_start_sec: float = 0.0
    import_mode: str = "single_separated"
    channel_mode: str = "stereo"
    has_original_regencia: bool = False
    discarded_files: List[str] = Field(default_factory=list)
    imported_file_map: Dict[str, str] = Field(default_factory=dict)
    detected_key: Optional[str] = None
    key_confidence: Optional[float] = None
    key_low_confidence: bool = False
    key_modulation_detected: bool = False
    key_second_candidate: Optional[str] = None
    key_tuning_cents: Optional[float] = None
    key_stems_used: List[str] = Field(default_factory=list)


class TrimSettings(BaseModel):
    enabled: bool = True
    mode: Literal["auto", "manual"] = "auto"
    start_sample: int = Field(default=0, ge=0)
    end_sample: Optional[int] = Field(default=None, ge=1)
    tail_fade_out_ms: int = Field(default=120, ge=0, le=1000)
    extra_head_beats: int = Field(default=0, ge=0, le=14)


class TrimAnalysis(BaseModel):
    auto_start_sample: int = 0
    auto_end_sample: Optional[int] = None
    head_floor_db: Optional[float] = None
    tail_floor_db: Optional[float] = None
    confidence: float = 0.0
    bailout_reason: Optional[str] = None


class ClickPreset(str, Enum):
    ABLETON_WOOD = "ableton_wood"
    DIGITAL_BEEP = "digital_beep"
    RIMSHOT = "rimshot"
    COWBELL = "cowbell"


class ClickSubdivision(str, Enum):
    QUARTER = "1/4"
    EIGHTH = "1/8"
    SIXTEENTH = "1/16"


class CueCategory(str, Enum):
    STRUCTURE = "estrutura"       # Intro, Parte A, Parte B, Parte C, Refrão, Final
    ENTRANCE = "entrada"          # Entra bateria, Entra baixo, Entra banda, Entra voz
    SOLO = "solo"                 # Solo de guitarra, Solo de teclado, Solo de baixo
    FILL = "virada"               # Virada, Virada de bateria
    PHRASE = "frase"              # Frase de guitarra, Frase de teclado, Convenção
    BREAK = "pausa"               # Pausa, Break, Volta banda
    TEMPO = "andamento"           # Sobe andamento, Segura andamento
    COUNT_IN = "contagem"         # Bloco de contagem arrastável (ex.: Um, Dois, Três, Quatro)
    CUSTOM = "personalizado"


class TempoRegion(BaseModel):
    id: str
    name: str
    start_bar: int = Field(ge=1)
    end_bar: int = Field(ge=1)  # inclusive end bar (or exclusive? We use start_bar inclusive, end_bar exclusive for exact math!)
    # Convention: region covers bars [start_bar, end_bar) (1-indexed), so a 4-bar intro is start_bar=1, end_bar=5.
    original_bpm: float = Field(gt=0.0, le=400.0, allow_inf_nan=False)
    target_bpm: float = Field(gt=0.0, le=400.0, allow_inf_nan=False)
    time_signature_num: int = Field(default=4, ge=1, le=16)
    time_signature_den: int = Field(default=4, ge=1, le=32)
    start_time_orig: float = 0.0
    end_time_orig: float = 0.0
    start_time_quant: float = 0.0
    end_time_quant: float = 0.0
    color: str = "#d97706"
    section_type: str = "parte"
    click_multiplier: float = 1.0

    @field_validator("click_multiplier")
    @classmethod
    def _validate_click_multiplier(cls, v: float) -> float:
        fv = float(v)
        if fv not in (0.5, 1.0, 2.0):
            raise ValueError(f"Multiplicador de click inválido ({v}). Use 0.5, 1.0 ou 2.0.")
        return fv


class CueEvent(BaseModel):
    id: str
    text: str                           # Spoken Portuguese text, e.g. "Refrão", "Entra guitarra"
    display_label: str                  # Short label for timeline flag
    category: CueCategory = CueCategory.STRUCTURE
    cue_kind: Literal["spoken", "count_in"] = "spoken"
    count_in_pattern: Optional[str] = None
    event_bar: int                      # Zero-less bar (..., -2, -1, 1, 2, ... — never 0)
    event_beat: float = Field(ge=1.0, default=1.0)  # Beat within bar (1.0 .. time_sig_num)
    lead_beats: float = 2.0             # How many beats BEFORE event_bar/beat the cue starts speaking
    time_quant: float = 0.0             # Computed timestamp of the musical event on quantized timeline (incl. count-in)
    speak_time_quant: float = 0.0       # Computed timestamp when spoken voice starts (incl. count-in)
    enabled: bool = True
    auto_detected: bool = True
    confidence: float = 0.85
    instrument: Optional[str] = None

    @field_validator("event_bar")
    @classmethod
    def _validate_zero_less_bar(cls, value: int) -> int:
        if int(value) == 0:
            raise ValueError("event_bar cannot be 0 (bars use zero-less numbering: ..., -2, -1, 1, 2, ...).")
        return int(value)

    @model_validator(mode="after")
    def _validate_cue_kind_fields(self) -> "CueEvent":
        if self.cue_kind == "count_in":
            pat = self.count_in_pattern or DEFAULT_COUNT_IN_PATTERN
            if not is_valid_count_in_pattern(pat):
                raise ValueError(f"Unknown count_in_pattern: '{pat}'.")
            self.count_in_pattern = pat
            self.category = CueCategory.COUNT_IN
            self.lead_beats = 0.0
            if not (self.text or "").strip():
                self.text = format_count_in_canonical_text(pat)
            if not (self.display_label or "").strip():
                self.display_label = format_count_in_display_label(pat, 4, 4)
        else:
            if self.count_in_pattern is not None:
                raise ValueError("count_in_pattern must be null when cue_kind == 'spoken'.")
        return self


class StemTrackInfo(BaseModel):
    id: str                             # click, regencia, drums, bass, guitar, piano, vocals, other
    name: str                           # Display name in PT-BR
    filename: str
    category: str                       # "guide" | "stem"
    color: str
    default_volume: float = 1.0
    default_pan: float = 0.0            # -1.0 (L) to +1.0 (R)
    muted: bool = False
    solo: bool = False
    duration_sec: float = 0.0
    peaks: List[float] = Field(default_factory=list)  # Downsampled amplitude peaks [0..1] for waveform rendering


class ClickSettings(BaseModel):
    preset: ClickPreset = ClickPreset.ABLETON_WOOD
    subdivision: ClickSubdivision = ClickSubdivision.QUARTER
    count_in_bars: int = Field(default=1, ge=0, le=4)
    accent_downbeat: bool = True
    volume: float = Field(default=0.85, ge=0.0, le=1.5)
    stop_before_tail: bool = True
    manual_stop_bar: Optional[int] = Field(default=None, ge=1)
    manual_stop_beat: Optional[float] = Field(default=None, ge=1.0)


class RegenciaSettings(BaseModel):
    voice: str = "pt-BR-AntonioNeural"
    speech_rate: str = "+12%"           # Slightly crisp/snappy MD delivery
    include_count_in: bool = True       # Deprecated: retained solely for v4 -> v5 migration input
    announce_track_name: bool = False
    track_name_text: str = Field(default="", max_length=80)
    include_structure: bool = True
    include_entrances: bool = True
    include_solos: bool = True
    include_fills: bool = True
    include_phrases: bool = True
    include_breaks: bool = True
    include_tempo_changes: bool = True
    volume: float = Field(default=0.95, ge=0.0, le=1.5)


class ProcessingConfig(BaseModel):
    separation_engine: SeparationEngine = SeparationEngine.HTDEMUCS_6S
    sample_rate: int = Field(default=44100, ge=8000, le=192000)
    tempo_change_sensitivity: float = Field(default=0.5, ge=0.0, le=1.0)
    force_single_bpm: Optional[float] = Field(default=None, gt=0.0, le=400.0, allow_inf_nan=False)
    click: ClickSettings = Field(default_factory=ClickSettings)
    regencia: RegenciaSettings = Field(default_factory=RegenciaSettings)
    trim: TrimSettings = Field(default_factory=TrimSettings)


class BpmCurvePoint(BaseModel):
    bar: int
    time_quant: float
    raw_bpm: float
    quantized_bpm: float


class ProjectMap(BaseModel):
    schema_version: int = 5
    project_id: str
    title: str
    source_filename: str
    source_relpath: Optional[str] = None
    source_num_samples: Optional[int] = None
    created_at: str
    sample_rate: int = 44100
    count_in_bars: int = 1
    count_in_duration_sec: float = 0.0
    announcement_bars: int = 0
    reused_announcement_bars: int = 0
    extra_announcement_bars: int = 0
    lead_in_bars: int = 1
    announcement_duration_sec: float = 0.0
    total_bars: int = 0
    total_duration_sec: float = 0.0
    total_num_samples: int = 0
    click_stop_sample: Optional[int] = None
    average_bpm: float = 120.0
    separation_engine_used: str = "fast_dsp"
    processing_telemetry: Optional[ProcessingTelemetry] = None
    trim_analysis: Optional[TrimAnalysis] = None
    source_peaks_db: List[float] = Field(default_factory=list)
    config: ProcessingConfig = Field(default_factory=ProcessingConfig)
    regions: List[TempoRegion] = Field(default_factory=list)
    cues: List[CueEvent] = Field(default_factory=list)
    tracks: List[StemTrackInfo] = Field(default_factory=list)
    bpm_curve: List[BpmCurvePoint] = Field(default_factory=list)
    beat_times_orig: List[float] = Field(default_factory=list)
    beat_times_quant: List[float] = Field(default_factory=list)
    bar_start_times_quant: List[float] = Field(default_factory=list)
    regencia_wav_dirty: bool = False
    trimmed_leading_bars: int = 0
    head_overhang_sec: float = 0.0
    tail_overhang_sec: float = 0.0
    orig_to_quant_anchors: List[Tuple[int, float]] = Field(default_factory=list)
    lead_in_beats: int = 0
    extra_head_beats: int = 0
    count_in_start_sec: float = 0.0
    import_mode: Literal["single_separated", "single_unseparated", "multitrack"] = "single_separated"
    source_channel_mode: Literal["stereo", "mono"] = "stereo"
    split_channel_music_side: Optional[Literal["left", "right"]] = None
    has_original_regencia: bool = False
    active_regencia_source: Literal["generated", "original"] = "generated"
    original_regencia_peaks: List[float] = Field(default_factory=list)
    # Wave 2 additive optional fields (schema_version=5)
    loudness_lufs: Optional[float] = None
    true_peak_db: Optional[float] = None
    musical_key: Optional[str] = Field(default=None, max_length=16)
    musical_key_source: Optional[Literal["auto", "manual"]] = None
    # Wave 3 additive optional fields (schema_version=5)
    transpose_semitones: int = Field(default=0, ge=-6, le=6)
    transpose_drums: bool = False
    cached_transpositions: List["TranspositionCacheEntry"] = Field(default_factory=list)
    # Phase 2 additive optional fields (schema_version=5)
    track_dsp: Dict[str, TrackDspSettings] = Field(default_factory=dict)
    processed_loudness_lufs: Optional[float] = None
    processed_true_peak_db: Optional[float] = None
    processed_loudness_dirty: bool = False
    processed_loudness_hash: Optional[str] = None

    @field_validator("track_dsp")
    @classmethod
    def _validate_track_dsp_keys(cls, v: Dict[str, TrackDspSettings]) -> Dict[str, TrackDspSettings]:
        bad = [k for k in v.keys() if k not in MUSICAL_TRACK_IDS]
        if bad:
            raise ValueError(
                f"Chaves de tratamento inválidas: {bad}. Permitido apenas em {list(MUSICAL_TRACK_IDS)}."
            )
        return v


class TranspositionCacheEntry(BaseModel):
    semitones: int = Field(ge=-6, le=6)
    transpose_drums: bool = False
    dir_key: str
    loudness_lufs: Optional[float] = None
    true_peak_db: Optional[float] = None


ProjectMap.model_rebuild()


def migrate_project_map(raw: Dict[str, Any]) -> Dict[str, Any]:
    """Idempotently migrate legacy schema_version 1/2/3/4 project JSON dicts to schema_version=5."""
    data = dict(raw)
    version = int(data.get("schema_version") or 1)
    if version < 2:
        data["schema_version"] = 2
        data.setdefault("source_relpath", None)
        data.setdefault("source_num_samples", None)
        data.setdefault("processing_telemetry", None)
        version = 2
    if version < 3:
        data["schema_version"] = 3
        cfg = dict(data.get("config") or {})
        cfg.setdefault(
            "trim",
            {
                "enabled": False,
                "mode": "auto",
                "start_sample": 0,
                "end_sample": None,
                "tail_fade_out_ms": 0,
            },
        )
        click_cfg = dict(cfg.get("click") or {})
        click_cfg.setdefault("stop_before_tail", False)
        click_cfg.setdefault("manual_stop_bar", None)
        click_cfg.setdefault("manual_stop_beat", None)
        cfg["click"] = click_cfg

        reg_cfg = dict(cfg.get("regencia") or {})
        reg_cfg.setdefault("announce_track_name", False)
        reg_cfg.setdefault("track_name_text", "")
        cfg["regencia"] = reg_cfg
        data["config"] = cfg

        data.setdefault("trim_analysis", None)
        data.setdefault("source_peaks_db", [])
        data.setdefault("announcement_bars", 0)
        data.setdefault("reused_announcement_bars", 0)
        data.setdefault("extra_announcement_bars", 0)
        data.setdefault("lead_in_bars", int(data.get("count_in_bars", 1)))
        data.setdefault("announcement_duration_sec", 0.0)
        data.setdefault("total_num_samples", 0)
        data.setdefault("click_stop_sample", None)

    if version < 4:
        data["schema_version"] = 4
        data.setdefault("import_mode", "single_separated")
        data.setdefault("source_channel_mode", "stereo")
        data.setdefault("split_channel_music_side", None)
        data.setdefault("has_original_regencia", False)
        data.setdefault("active_regencia_source", "generated")
        data.setdefault("original_regencia_peaks", [])
        version = 4
    raw_key_mig = data.get("musical_key")
    if isinstance(raw_key_mig, str) and raw_key_mig.strip():
        data.setdefault("musical_key_source", "manual")
    else:
        data.setdefault("musical_key_source", None)
    raw_regions_mig = data.get("regions")
    if isinstance(raw_regions_mig, list):
        for r_mig in raw_regions_mig:
            if isinstance(r_mig, dict):
                r_mig.setdefault("click_multiplier", 1.0)

    if version < 5:
        data["schema_version"] = 5
        cfg_v5 = dict(data.get("config") or {})
        reg_v5 = dict(cfg_v5.get("regencia") or {})
        include_ci = bool(reg_v5.get("include_count_in", True))
        regions_v5 = data.get("regions") or []
        cues_v5 = list(data.get("cues") or [])
        has_existing_ci = any(
            isinstance(c, dict) and c.get("cue_kind") == "count_in" for c in cues_v5
        )
        migrated_ci = False
        eff_lead_in_beats = 0
        if regions_v5 and isinstance(regions_v5[0], dict):
            n_beats_first = max(1, int(regions_v5[0].get("time_signature_num") or 4))
            den_first = max(1, int(regions_v5[0].get("time_signature_den") or 4))
            raw_lib = int(data.get("lead_in_beats") or 0)
            fallback_bars = max(
                int(data.get("lead_in_bars") or 0),
                int(data.get("count_in_bars") or 0),
            )
            eff_lead_in_beats = raw_lib if raw_lib > 0 else fallback_bars * n_beats_first
            if include_ci and eff_lead_in_beats >= n_beats_first and not has_existing_ci:
                cues_v5.insert(
                    0,
                    {
                        "id": f"cue_ci_{uuid.uuid4().hex[:8]}",
                        "text": format_count_in_canonical_text(DEFAULT_COUNT_IN_PATTERN),
                        "display_label": format_count_in_display_label(
                            DEFAULT_COUNT_IN_PATTERN, n_beats_first, den_first
                        ),
                        "category": CueCategory.COUNT_IN.value,
                        "cue_kind": "count_in",
                        "count_in_pattern": DEFAULT_COUNT_IN_PATTERN,
                        "event_bar": -1,
                        "event_beat": 1.0,
                        "lead_beats": 0.0,
                        "time_quant": float(data.get("count_in_start_sec") or 0.0),
                        "speak_time_quant": float(data.get("count_in_start_sec") or 0.0),
                        "enabled": True,
                        "auto_detected": True,
                        "confidence": 1.0,
                        "instrument": None,
                    },
                )
                data["cues"] = cues_v5
                migrated_ci = True
        logger.info(
            "Migrated project to schema_version=5: project_id=%s migrated_count_in=%s eff_lead_in_beats=%d",
            data.get("project_id", ""),
            migrated_ci,
            eff_lead_in_beats,
        )

    data.setdefault("regencia_wav_dirty", False)
    data.setdefault("trimmed_leading_bars", 0)
    data.setdefault("head_overhang_sec", 0.0)
    data.setdefault("tail_overhang_sec", 0.0)
    data.setdefault("orig_to_quant_anchors", [])
    data.setdefault("extra_head_beats", 0)
    data.setdefault("lead_in_beats", 0)
    data.setdefault("count_in_start_sec", 0.0)
    cfg_norm = dict(data.get("config") or {})
    trim_norm = dict(cfg_norm.get("trim") or {})
    if trim_norm:
        trim_norm.setdefault("extra_head_beats", 0)
        cfg_norm["trim"] = trim_norm
        data["config"] = cfg_norm
    data.setdefault("import_mode", "single_separated")
    data.setdefault("source_channel_mode", "stereo")
    data.setdefault("split_channel_music_side", None)
    data.setdefault("has_original_regencia", False)
    data.setdefault("active_regencia_source", "generated")
    data.setdefault("original_regencia_peaks", [])
    raw_tdsp = data.get("track_dsp")
    if isinstance(raw_tdsp, dict):
        data["track_dsp"] = {k: v for k, v in raw_tdsp.items() if k in MUSICAL_TRACK_IDS}
    else:
        data["track_dsp"] = {}
    data.setdefault("processed_loudness_lufs", None)
    data.setdefault("processed_true_peak_db", None)
    data.setdefault("processed_loudness_dirty", False)
    data.setdefault("processed_loudness_hash", None)
    raw_key_mig = data.get("musical_key")
    if isinstance(raw_key_mig, str) and raw_key_mig.strip():
        data.setdefault("musical_key_source", "manual")
    else:
        data.setdefault("musical_key_source", None)
    raw_regions_mig = data.get("regions")
    if isinstance(raw_regions_mig, list):
        for r_mig in raw_regions_mig:
            if isinstance(r_mig, dict):
                r_mig.setdefault("click_multiplier", 1.0)

    raw_tracks = data.get("tracks")
    if isinstance(raw_tracks, list):
        legacy_track_names = {
            ("click", "Click / Metrônomo"): "Click",
            ("regencia", "Regência (Voz Guia)"): "Regência",
            ("guitar", "Guitarra / Violão"): "Guitarra",
            ("piano", "Teclado / Piano"): "Teclado",
            ("other", "Synths / Metais / Outros"): "Outros",
        }
        updated_tracks = []
        changed = False
        for tr in raw_tracks:
            if isinstance(tr, dict):
                tid = tr.get("id")
                tname = tr.get("name")
                short_name = legacy_track_names.get((tid, tname))
                tpan = tr.get("default_pan")
                fix_pan = tid in ("click", "regencia") and tpan == -1.0
                if short_name is not None or fix_pan:
                    tr_copy = dict(tr)
                    if short_name is not None:
                        tr_copy["name"] = short_name
                    if fix_pan:
                        tr_copy["default_pan"] = 0.0
                    updated_tracks.append(tr_copy)
                    changed = True
                    continue
            updated_tracks.append(tr)
        if changed:
            data["tracks"] = updated_tracks
    return data


class JobProgress(BaseModel):
    job_id: str
    project_id: str
    title: str = ""
    kind: Literal["import", "demo", "reseparate", "transpose"] = "import"
    lane: Literal["heavy", "fast"] = "heavy"
    separation_engine: Optional[str] = None
    queue_position: Optional[int] = None
    status: str = "queued"              # queued | running | completed | failed | cancelled
    stage: str = "Inicializando..."
    sub_stage: str = ""
    progress: float = 0.0               # 0.0 to 100.0
    detail: str = ""
    device: Optional[str] = None
    cancellable: bool = False
    paused_for_audio: bool = False
    queued_at: Optional[str] = None
    started_at: Optional[str] = None
    finished_at: Optional[str] = None
    error: Optional[str] = None
    batch_id: Optional[str] = None
    attempt: int = 1
    max_attempts: int = 1
    last_error: Optional[str] = None
    execution_mode: Optional[Literal["local", "cloud", "racing"]] = None
    cloud_notice: Optional[str] = None
    can_retry: bool = False


class PlaybackGuardPayload(BaseModel):
    client_id: str
    active: bool
    reason: Literal["playing", "show_mode", "idle"] = "idle"


class ExportRequest(BaseModel):
    output_dir: Optional[str] = None    # If None, exports to project exports folder and returns ZIP path
    sample_rate: int = Field(default=44100, ge=8000, le=192000)
    bit_depth: Literal[16, 24] = 24     # 16 or 24
    include_tracks: List[str] = Field(default_factory=lambda: list(ALL_TRACK_IDS))
    include_combined_guide: bool = True # 03_Click_e_Regencia.wav
    include_vs_mix: bool = True         # 10_VS_Mix_Sem_Click.wav
    exclude_vocals_from_vs_mix: bool = False
    track_gains: Dict[str, float] = Field(default_factory=dict)
    track_mono: Dict[str, bool] = Field(default_factory=dict)
    track_pans: Dict[str, float] = Field(default_factory=dict)
    vs_trim_db: float = Field(default=0.0, ge=-60.0, le=24.0, allow_inf_nan=False)
    global_trim_db: float = Field(default=0.0, ge=-60.0, le=24.0, allow_inf_nan=False)
    apply_track_dsp: bool = True
    show_master_chain: Optional[MasterChainSettings] = None
    transpose_semitones: int = Field(default=0, ge=-6, le=6)
    transpose_drums: bool = False
    as_zip: bool = True

    @field_validator("track_gains")
    @classmethod
    def _validate_track_gains(cls, v: Dict[str, float]) -> Dict[str, float]:
        import math
        out: Dict[str, float] = {}
        for k, val in v.items():
            fv = float(val)
            if not math.isfinite(fv) or fv < 0.0 or fv > 4.0:
                raise ValueError(f"Ganho inválido para '{k}': {val} (esperado 0.0..4.0).")
            out[k] = fv
        return out

    @field_validator("track_pans")
    @classmethod
    def _validate_track_pans(cls, v: Dict[str, float]) -> Dict[str, float]:
        import math
        out: Dict[str, float] = {}
        for k, val in v.items():
            fv = float(val)
            if not math.isfinite(fv) or fv < -1.0 or fv > 1.0:
                raise ValueError(f"Pan inválido para '{k}': {val} (esperado -1.0..1.0).")
            out[k] = fv
        return out


class BatchPreflightRequest(BaseModel):
    file_count: int = Field(ge=1, le=500)
    total_bytes: int = Field(ge=0)
    separation_engine: SeparationEngine = SeparationEngine.BS_ROFORMER_CASCADE


class BatchPreflightResponse(BaseModel):
    ok: bool
    available_slots: int
    required_disk_bytes: int
    free_disk_bytes: int
    reason: Optional[str] = None


class CloudHealthInfo(BaseModel):
    configured: bool = False
    connected: bool = False
    email: Optional[str] = None
    worker_status: str = "disconnected"
    colab_gpu_name: Optional[str] = None
    cache_size_bytes: int = 0
    circuit_open_reason: Optional[str] = None
    headless_token_warning: bool = False
