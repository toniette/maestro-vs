from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, Tuple

MultitrackRole = Literal[
    "drums",
    "bass",
    "guitar",
    "piano",
    "vocals",
    "other",
    "regencia_original",
    "discard_click",
]

VALID_MULTITRACK_ROLES = {
    "drums",
    "bass",
    "guitar",
    "piano",
    "vocals",
    "other",
    "regencia_original",
    "discard_click",
}


@dataclass(frozen=True)
class ClassificationResult:
    role: MultitrackRole
    confidence: float
    needs_review: bool


def _normalize_stem(filename: str) -> Tuple[str, set[str]]:
    stem = Path(filename).stem
    nfkd = unicodedata.normalize("NFKD", stem)
    ascii_str = "".join(ch for ch in nfkd if not unicodedata.combining(ch))
    # Split camelCase before lowercasing (e.g. "ClickTrack" -> "Click Track")
    spaced = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", ascii_str).lower()
    cleaned = re.sub(r"[^a-z0-9]+", " ", spaced).strip()
    tokens = {t for t in cleaned.split(" ") if t}
    return cleaned, tokens


_CLICK_TOKENS = {"click", "klik", "clik", "metronome", "metronomo", "tick", "metron"}
_CLICK_PHRASES = ("click track", "clicktrack", "bpm click", "temp click", "tick tack")

_REGENCIA_PHRASES = (
    "voz guia",
    "voice guide",
    "guide track",
    "guia voz",
    "guia falada",
    "regencia original",
    "direcao musical",
    "cues track",
    "cue track",
)
_REGENCIA_TOKENS = {
    "regencia",
    "guia",
    "guide",
    "md",
    "cue",
    "cues",
    "locucao",
    "direcao",
    "talkback",
    "countin",
    "contagem",
}

_DRUMS_TOKENS = {
    "drum",
    "drums",
    "bateria",
    "batera",
    "kick",
    "bumbo",
    "snare",
    "caixa",
    "hat",
    "hats",
    "hihat",
    "chimbal",
    "tom",
    "toms",
    "surdo",
    "overhead",
    "overheads",
    "oh",
    "cymbal",
    "cymbals",
    "prato",
    "pratos",
    "ride",
    "crash",
    "room",
    "perc",
    "percussion",
    "percussao",
    "conga",
    "bongo",
    "shaker",
    "pandeiro",
    "zabumba",
    "triangulo",
    "loop",
    "loops",
    "clap",
    "claps",
    "808",
    "kit",
}

_BASS_TOKENS = {
    "bass",
    "baixo",
    "sub",
    "subbass",
    "contrabaixo",
    "synthbass",
    "baixon",
    "bx",
}

_GUITAR_TOKENS = {
    "guitar",
    "guitars",
    "guitarra",
    "guitarras",
    "guita",
    "gtr",
    "gtrs",
    "violao",
    "violoes",
    "acoustic",
    "acustico",
    "acustica",
    "egtr",
    "agtr",
    "eletrica",
    "rhythm",
    "base",
    "leadgtr",
    "cavaquinho",
    "cavaco",
    "viola",
    "ukulele",
    "banjo",
    "bandolim",
    "dobro",
}

_PIANO_TOKENS = {
    "piano",
    "keys",
    "key",
    "keyboard",
    "keyboards",
    "teclado",
    "teclados",
    "tec",
    "kbd",
    "rhodes",
    "wurli",
    "wurlitzer",
    "organ",
    "orgao",
    "hammond",
    "clav",
    "clavinet",
    "nord",
    "sanfona",
    "acordeon",
    "acordeao",
    "accordion",
    "epiano",
    "ep",
}

_VOCAL_TOKENS = {
    "vocal",
    "vocals",
    "voz",
    "vozes",
    "vox",
    "lead",
    "cantor",
    "cantora",
    "coro",
    "backing",
    "backings",
    "bv",
    "bvs",
    "choir",
    "harmony",
    "harmonia",
    "segunda",
    "dupla",
    "vocalista",
    "acapella",
}

_OTHER_EXPLICIT_TOKENS = {
    "synth",
    "synths",
    "sintetizador",
    "pad",
    "pads",
    "string",
    "strings",
    "cordas",
    "violino",
    "violin",
    "cello",
    "brass",
    "metais",
    "horn",
    "horns",
    "sax",
    "saxofone",
    "trumpet",
    "trompete",
    "trombone",
    "flute",
    "flauta",
    "fx",
    "sfx",
    "effect",
    "effects",
    "efeito",
    "efeitos",
    "riser",
    "sweep",
    "ambient",
    "ambience",
    "atmosfera",
    "texture",
    "arp",
    "arpeggio",
    "arppeggio",
    "orchestra",
    "orquestra",
    "harp",
    "harpa",
    "bell",
    "bells",
    "chime",
    "pluck",
    "drone",
    "other",
    "outros",
    "outro",
    "extras",
    "extra",
    "misc",
}


def classify_multitrack_filename(filename: str) -> ClassificationResult:
    """
    Deterministically classify a multitrack audio filename into one of 8 roles:
    drums | bass | guitar | piano | vocals | other | regencia_original | discard_click.

    Precedence ensures Click is discarded before percussion/other, and Regência/Guia
    is routed to regencia_original before 'voz'/'lead'.
    """
    cleaned, tokens = _normalize_stem(filename)
    if not tokens:
        return ClassificationResult(role="other", confidence=0.2, needs_review=True)

    # 1) Click / Metronome (highest priority so Click_Perc isn't mixed into drums)
    if tokens & _CLICK_TOKENS or any(p in cleaned for p in _CLICK_PHRASES):
        return ClassificationResult(role="discard_click", confidence=0.98, needs_review=False)

    # 2) Original Regência / Spoken Guide (before vocals so "Voz Guia" doesn't go to vocals)
    if any(p in cleaned for p in _REGENCIA_PHRASES) or (tokens & _REGENCIA_TOKENS):
        return ClassificationResult(role="regencia_original", confidence=0.95, needs_review=False)

    # 3) Explicit musical stems
    # Check "lead guitar" / "guitar lead" before vocal "lead"
    if ("guitar" in tokens or "guitarra" in tokens or "gtr" in tokens or "violao" in tokens):
        return ClassificationResult(role="guitar", confidence=0.93, needs_review=False)

    if tokens & _DRUMS_TOKENS:
        # Handle "synth kick/808" vs "synth bass"
        if "bass" in tokens or "baixo" in tokens:
            return ClassificationResult(role="bass", confidence=0.90, needs_review=False)
        return ClassificationResult(role="drums", confidence=0.93, needs_review=False)

    if tokens & _BASS_TOKENS:
        return ClassificationResult(role="bass", confidence=0.93, needs_review=False)

    if tokens & _GUITAR_TOKENS:
        return ClassificationResult(role="guitar", confidence=0.90, needs_review=False)

    if tokens & _PIANO_TOKENS:
        return ClassificationResult(role="piano", confidence=0.91, needs_review=False)

    if tokens & _VOCAL_TOKENS:
        # Ambiguous standalone "lead" without vocal qualifier should ask for review
        if tokens - _VOCAL_TOKENS == set() and tokens == {"lead"}:
            return ClassificationResult(role="other", confidence=0.35, needs_review=True)
        return ClassificationResult(role="vocals", confidence=0.90, needs_review=False)

    if tokens & _OTHER_EXPLICIT_TOKENS:
        return ClassificationResult(role="other", confidence=0.86, needs_review=False)

    # Fallback: unrecognized generic name (e.g. "Track 04.wav")
    return ClassificationResult(role="other", confidence=0.25, needs_review=True)
