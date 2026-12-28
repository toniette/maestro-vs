from __future__ import annotations

from typing import Dict, Tuple

CANONICAL_STEMS: Tuple[str, ...] = ("drums", "bass", "guitar", "piano", "vocals", "other")
MUSICAL_STEM_IDS: Tuple[str, ...] = CANONICAL_STEMS
SIMPLE_MUSIC_ID: str = "music"
MUSICAL_TRACK_IDS: Tuple[str, ...] = (SIMPLE_MUSIC_ID,) + MUSICAL_STEM_IDS
STEM_ORDER = list(CANONICAL_STEMS)
GUIDE_IDS: Tuple[str, ...] = ("click", "regencia")
ALL_TRACK_IDS: Tuple[str, ...] = GUIDE_IDS + CANONICAL_STEMS
ALL_KNOWN_TRACK_IDS: Tuple[str, ...] = GUIDE_IDS + MUSICAL_TRACK_IDS

SIMPLE_MUSIC_METADATA: Dict[str, object] = {
    "name": "Música",
    "color": "#38bdf8",
    "default_volume": 1.0,
}

STEM_METADATA: Dict[str, Dict[str, object]] = {
    "drums": {"name": "Bateria", "color": "#f97316", "default_volume": 1.0},
    "bass": {"name": "Baixo", "color": "#0ea5e9", "default_volume": 1.0},
    "guitar": {"name": "Guitarra", "color": "#10b981", "default_volume": 1.0},
    "piano": {"name": "Teclado", "color": "#eab308", "default_volume": 1.0},
    "vocals": {"name": "Voz", "color": "#f43f5e", "default_volume": 1.0},
    "other": {"name": "Outros", "color": "#14b8a6", "default_volume": 1.0},
}

GUIDE_METADATA: Dict[str, Dict[str, object]] = {
    "click": {"name": "Click", "color": "#f59e0b", "default_volume": 1.0, "default_pan": -1.0},
    "regencia": {"name": "Regência", "color": "#38bdf8", "default_volume": 1.0, "default_pan": -1.0},
}

EXPORT_FILE_NAMING: Dict[str, str] = {
    "click": "01_Click.wav",
    "regencia": "02_Regencia.wav",
    "music": "04_Musica.wav",
    "drums": "04_Bateria.wav",
    "bass": "05_Baixo.wav",
    "guitar": "06_Guitarra.wav",
    "piano": "07_Teclado.wav",
    "vocals": "08_Voz.wav",
    "other": "09_Outros.wav",
}


def get_musical_track_metadata(key: str) -> Dict[str, object]:
    """Return display/mix metadata for either SIMPLE_MUSIC_ID or any canonical stem."""
    if key == SIMPLE_MUSIC_ID:
        return SIMPLE_MUSIC_METADATA
    return STEM_METADATA[key]
