from __future__ import annotations

import asyncio
import hashlib
import importlib.util
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
from scipy.signal import butter, sosfiltfilt

from .audio_io import load_audio_stereo, to_mono
from .models import CueEvent, RegenciaSettings, TempoRegion

AVAILABLE_VOICES = [
    {"id": "pt-BR-AntonioNeural", "name": "Antônio (PT-BR Masculino · MD Clássico)", "engine": "edge-tts"},
    {"id": "pt-BR-FranciscaNeural", "name": "Francisca (PT-BR Feminino · Claro)", "engine": "edge-tts"},
    {"id": "pt-BR-FabioNeural", "name": "Fábio (PT-BR Masculino · Enérgico)", "engine": "edge-tts"},
    {"id": "pt-BR-GiovannaNeural", "name": "Giovanna (PT-BR Feminino · Suave)", "engine": "edge-tts"},
    {"id": "offline-espeak-pt-br", "name": "Voz Local Offline (espeak-ng PT-BR)", "engine": "espeak-ng"},
]


def is_edge_tts_available() -> bool:
    return importlib.util.find_spec("edge_tts") is not None


def is_espeak_available() -> bool:
    return bool(shutil.which("espeak-ng") or shutil.which("espeak"))


def get_available_voices() -> List[Dict[str, object]]:
    edge_ok = is_edge_tts_available()
    espeak_ok = is_espeak_available()
    voices: List[Dict[str, object]] = []
    for voice in AVAILABLE_VOICES:
        engine = voice["engine"]
        available = edge_ok if engine == "edge-tts" else espeak_ok
        voices.append({**voice, "available": available})
    return voices

DEFAULT_CACHE_DIR = Path(__file__).resolve().parent.parent / ".tts_cache"


def _polish_cue_voice(mono: np.ndarray, sr: int) -> np.ndarray:
    """Apply live-monitor vocal EQ (high-pass 140Hz) + peak trim & gentle compression so cues cut through in-ears."""
    if len(mono) < 64:
        return mono
    # Trim leading/trailing silence tightly so spoken cue starts right on cue timestamp
    abs_m = np.abs(mono)
    peak = float(np.max(abs_m))
    if peak < 1e-5:
        return mono
    thresh = peak * 0.035
    nz = np.where(abs_m >= thresh)[0]
    if len(nz) > 0:
        pad = int(0.015 * sr)
        i0 = max(0, int(nz[0]) - pad)
        i1 = min(len(mono), int(nz[-1]) + pad)
        mono = mono[i0:i1]

    # High-pass filter at 140 Hz (keeps low end clean in IEM mix)
    nyq = 0.5 * sr
    sos = butter(2, 140.0 / nyq, btype="highpass", output="sos")
    mono = sosfiltfilt(sos, mono).astype(np.float32)

    # Gentle soft-knee broadcast compression + normalize to -2.5 dBFS
    mono = mono / (float(np.max(np.abs(mono))) + 1e-6)
    mono = np.tanh(mono * 1.45) / np.tanh(1.45)
    mono = mono * 0.78

    # Tiny 5ms fade in/out to guarantee zero clicks
    fade = min(int(0.005 * sr), len(mono) // 4)
    if fade > 2:
        mono[:fade] *= np.linspace(0.0, 1.0, fade, dtype=np.float32)
        mono[-fade:] *= np.linspace(1.0, 0.0, fade, dtype=np.float32)
    return mono.astype(np.float32)


def _synth_edge_tts_to_wav(text: str, voice: str, rate: str, out_wav: Path, sr: int) -> bool:
    """Synthesize Portuguese neural voice via edge-tts, converting MP3 to WAV via ffmpeg."""
    try:
        import edge_tts
    except Exception:
        return False

    async def _run(mp3_path: Path) -> None:
        comm = edge_tts.Communicate(text=text, voice=voice, rate=rate)
        await comm.save(str(mp3_path))

    try:
        with tempfile.NamedTemporaryFile(suffix=".mp3", delete=True) as tmp_mp3:
            mp3_path = Path(tmp_mp3.name)
            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                loop = None

            if loop and loop.is_running():
                # Run in a fresh event loop inside a helper thread when invoked from FastAPI worker
                import concurrent.futures
                with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                    pool.submit(lambda: asyncio.run(_run(mp3_path))).result(timeout=12)
            else:
                asyncio.run(_run(mp3_path))

            if not mp3_path.exists() or mp3_path.stat().st_size < 100:
                return False

            cmd = [
                "ffmpeg", "-y", "-v", "error",
                "-i", str(mp3_path),
                "-ac", "1", "-ar", str(sr),
                "-c:a", "pcm_f32le",
                str(out_wav),
            ]
            proc = subprocess.run(cmd, capture_output=True, text=True)
            return proc.returncode == 0 and out_wav.exists()
    except Exception:
        return False


def _synth_espeak_to_wav(text: str, out_wav: Path, sr: int) -> bool:
    """Offline fallback synthesizer using espeak-ng PT-BR."""
    espeak = shutil.which("espeak-ng") or shutil.which("espeak")
    if not espeak:
        return False
    try:
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=True) as raw_wav:
            cmd = [espeak, "-v", "pt-br", "-s", "172", "-p", "46", "-w", raw_wav.name, text]
            proc = subprocess.run(cmd, capture_output=True, text=True)
            if proc.returncode != 0:
                return False
            conv = [
                "ffmpeg", "-y", "-v", "error",
                "-i", raw_wav.name,
                "-ac", "1", "-ar", str(sr),
                "-c:a", "pcm_f32le",
                str(out_wav),
            ]
            proc2 = subprocess.run(conv, capture_output=True, text=True)
            return proc2.returncode == 0 and out_wav.exists()
    except Exception:
        return False


def _synth_beep_fallback(sr: int) -> np.ndarray:
    t = np.linspace(0.0, 0.16, int(sr * 0.16), endpoint=False)
    return (0.45 * np.sin(2 * np.pi * 660 * t) * np.exp(-t * 18.0)).astype(np.float32)


def synthesize_cue_phrase(
    text: str,
    voice: str,
    rate: str,
    sr: int,
    cache_dir: Path = DEFAULT_CACHE_DIR,
) -> np.ndarray:
    """
    Synthesize (or load from disk cache) a single Portuguese regência cue clip as polished mono float32.
    Automatically tries edge-tts neural voice first (unless offline voice requested) and falls back to espeak-ng.
    """
    cache_dir.mkdir(parents=True, exist_ok=True)
    key_str = f"{voice}|{rate}|{sr}|{text.strip().lower()}"
    cache_hash = hashlib.sha1(key_str.encode("utf-8")).hexdigest()[:16]
    cached_wav = cache_dir / f"cue_{cache_hash}.wav"

    if cached_wav.exists() and cached_wav.stat().st_size > 200:
        audio, _ = load_audio_stereo(cached_wav, sr=sr)
        return _polish_cue_voice(to_mono(audio), sr)

    ok = False
    if voice != "offline-espeak-pt-br":
        ok = _synth_edge_tts_to_wav(text, voice, rate, cached_wav, sr)
    if not ok:
        ok = _synth_espeak_to_wav(text, cached_wav, sr)

    if ok and cached_wav.exists():
        audio, _ = load_audio_stereo(cached_wav, sr=sr)
        return _polish_cue_voice(to_mono(audio), sr)

    return _synth_beep_fallback(sr)


def generate_regencia_track(
    cues: List[CueEvent],
    regions: List[TempoRegion],
    total_duration_sec: float,
    count_in_bars: int,
    sr: int,
    settings: RegenciaSettings,
    cache_dir: Path = DEFAULT_CACHE_DIR,
) -> np.ndarray:
    """
    Render the complete synchronized Portuguese Regência (MD Voice Guide) track.
    - Places beat-synced count-in ("Um, dois, três, quatro") during the count-in bar if enabled.
    - Combines/spaces colliding cues cleanly so phrases never talk over each other.
    """
    total_samples = max(1, int(round(total_duration_sec * sr)))
    mono = np.zeros(total_samples, dtype=np.float32)

    def mix_clip(start_sec: float, clip: np.ndarray, gain: float = 1.0) -> int:
        s0 = max(0, int(round(start_sec * sr)))
        if s0 >= total_samples:
            return total_samples
        end = min(total_samples, s0 + len(clip))
        mono[s0:end] += clip[: end - s0] * gain
        return end

    # 1) Beat-synced spoken Count-in during the final count-in bar
    occupied_until_sample = 0
    if settings.include_count_in and count_in_bars >= 1 and regions:
        first_reg = regions[0]
        beat_dur = 60.0 / max(30.0, first_reg.target_bpm)
        n_beats = first_reg.time_signature_num
        count_words = ["Um", "Dois", "Três", "Quatro", "Cinco", "Seis"][:n_beats]
        # Place on the final count-in bar right before Bar 1
        bar_start_sec = (count_in_bars - 1) * n_beats * beat_dur
        for b_idx, word in enumerate(count_words):
            clip = synthesize_cue_phrase(word, settings.voice, "+18%", sr, cache_dir=cache_dir)
            # Shorten if beat is super fast
            max_len = int(beat_dur * 0.85 * sr)
            if len(clip) > max_len and max_len > 64:
                clip = clip[:max_len]
            occupied_until_sample = max(
                occupied_until_sample,
                mix_clip(bar_start_sec + b_idx * beat_dur, clip, gain=0.95),
            )

    # 2) Group enabled cues that trigger within 0.45s of each other into one clean spoken phrase
    active_cues = [c for c in cues if c.enabled]
    active_cues.sort(key=lambda c: (c.speak_time_quant, c.event_bar, c.event_beat))

    merged_events: List[Tuple[float, str]] = []
    for cue in active_cues:
        t_speak = cue.speak_time_quant
        # Skip bar-1 cue if it collides directly with count-in unless shifted slightly before/after
        if settings.include_count_in and count_in_bars >= 1 and cue.event_bar == 1 and t_speak < occupied_until_sample / sr:
            # Announce Intro on beat 1 of count-in if count_in_bars >= 2, else right at 0.05s before count
            if count_in_bars >= 2:
                t_speak = 0.05
            else:
                # Say e.g. "Intro" slightly before beat 1 or skip duplicate overlap
                t_speak = max(0.0, (regions[0].start_time_quant if regions else 0.0) - 0.15)
        if merged_events and abs(t_speak - merged_events[-1][0]) < 0.55:
            prev_t, prev_txt = merged_events[-1]
            if cue.text.lower() not in prev_txt.lower():
                merged_events[-1] = (prev_t, f"{prev_txt}. {cue.text}")
        else:
            merged_events.append((t_speak, cue.text))

    # 3) Render each cue phrase with anti-overlap spacing
    last_end_sec = 0.0
    for t_speak, phrase in merged_events:
        clip = synthesize_cue_phrase(phrase, settings.voice, settings.speech_rate, sr, cache_dir=cache_dir)
        # Prevent overlap with previous cue (except count-in bar 1 special case)
        start_sec = max(t_speak, last_end_sec + 0.06) if t_speak >= last_end_sec - 0.8 else t_speak
        end_sample = mix_clip(start_sec, clip, gain=1.0)
        last_end_sec = max(last_end_sec, end_sample / sr)

    mono = np.clip(mono * settings.volume, -0.96, 0.96).astype(np.float32)
    return np.stack([mono, mono], axis=0)
