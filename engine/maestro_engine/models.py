from __future__ import annotations

from enum import Enum
from typing import Dict, List, Optional
from pydantic import BaseModel, Field


class SeparationEngine(str, Enum):
    HTDEMUCS_6S = "htdemucs_6s"
    HTDEMUCS = "htdemucs"
    FAST_DSP = "fast_dsp"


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
    TEMPO = "andamento"           # Sobe andamento, Segura andamento, Contagem
    CUSTOM = "personalizado"


class TempoRegion(BaseModel):
    id: str
    name: str
    start_bar: int = Field(ge=1)
    end_bar: int = Field(ge=1)  # inclusive end bar (or exclusive? We use start_bar inclusive, end_bar exclusive for exact math!)
    # Convention: region covers bars [start_bar, end_bar) (1-indexed), so a 4-bar intro is start_bar=1, end_bar=5.
    original_bpm: float
    target_bpm: float
    time_signature_num: int = 4
    time_signature_den: int = 4
    start_time_orig: float = 0.0
    end_time_orig: float = 0.0
    start_time_quant: float = 0.0
    end_time_quant: float = 0.0
    color: str = "#d97706"
    section_type: str = "parte"


class CueEvent(BaseModel):
    id: str
    text: str                           # Spoken Portuguese text, e.g. "Refrão", "Entra guitarra"
    display_label: str                  # Short label for timeline flag
    category: CueCategory = CueCategory.STRUCTURE
    event_bar: int = Field(ge=1)        # Bar where the musical event happens (1-indexed)
    event_beat: float = Field(ge=1.0, default=1.0)  # Beat within bar (1.0 .. time_sig_num)
    lead_beats: float = 2.0             # How many beats BEFORE event_bar/beat the cue starts speaking
    time_quant: float = 0.0             # Computed timestamp of the musical event on quantized timeline (incl. count-in)
    speak_time_quant: float = 0.0       # Computed timestamp when spoken voice starts (incl. count-in)
    enabled: bool = True
    auto_detected: bool = True
    confidence: float = 0.85
    instrument: Optional[str] = None


class StemTrackInfo(BaseModel):
    id: str                             # click, regencia, drums, bass, guitar, piano, vocals, other
    name: str                           # Display name in PT-BR
    filename: str
    category: str                       # "guide" | "stem"
    color: str
    default_volume: float = 0.85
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


class RegenciaSettings(BaseModel):
    voice: str = "pt-BR-AntonioNeural"
    speech_rate: str = "+12%"           # Slightly crisp/snappy MD delivery
    include_count_in: bool = True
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
    sample_rate: int = 44100
    tempo_change_sensitivity: float = Field(default=0.5, ge=0.0, le=1.0)
    force_single_bpm: Optional[float] = None
    click: ClickSettings = Field(default_factory=ClickSettings)
    regencia: RegenciaSettings = Field(default_factory=RegenciaSettings)


class BpmCurvePoint(BaseModel):
    bar: int
    time_quant: float
    raw_bpm: float
    quantized_bpm: float


class ProjectMap(BaseModel):
    project_id: str
    title: str
    source_filename: str
    created_at: str
    sample_rate: int = 44100
    count_in_bars: int = 1
    count_in_duration_sec: float = 0.0
    total_bars: int = 0
    total_duration_sec: float = 0.0
    average_bpm: float = 120.0
    separation_engine_used: str = "fast_dsp"
    config: ProcessingConfig = Field(default_factory=ProcessingConfig)
    regions: List[TempoRegion] = Field(default_factory=list)
    cues: List[CueEvent] = Field(default_factory=list)
    tracks: List[StemTrackInfo] = Field(default_factory=list)
    bpm_curve: List[BpmCurvePoint] = Field(default_factory=list)
    beat_times_orig: List[float] = Field(default_factory=list)
    beat_times_quant: List[float] = Field(default_factory=list)
    bar_start_times_quant: List[float] = Field(default_factory=list)


class JobProgress(BaseModel):
    job_id: str
    project_id: str
    status: str = "queued"              # queued | running | completed | failed
    stage: str = "Inicializando..."
    progress: float = 0.0               # 0.0 to 100.0
    detail: str = ""
    error: Optional[str] = None


class ExportRequest(BaseModel):
    output_dir: Optional[str] = None    # If None, exports to project exports folder and returns ZIP path
    sample_rate: int = 44100
    bit_depth: int = 24                 # 16 or 24
    include_tracks: List[str] = Field(
        default_factory=lambda: [
            "click", "regencia", "drums", "bass", "guitar", "piano", "vocals", "other"
        ]
    )
    include_combined_guide: bool = True # 03_Click_e_Regencia.wav
    include_vs_mix: bool = True         # 10_VS_Mix_Sem_Click.wav
    exclude_vocals_from_vs_mix: bool = False
    track_gains: Dict[str, float] = Field(default_factory=dict)
    as_zip: bool = True
