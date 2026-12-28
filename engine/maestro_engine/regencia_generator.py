from __future__ import annotations

import asyncio
import hashlib
import importlib.util
import shutil
import subprocess
import tempfile
import threading
from collections import OrderedDict
from pathlib import Path
from typing import TYPE_CHECKING, Dict, List, Optional, Tuple

import numpy as np
from scipy.signal import butter, sosfiltfilt

from .audio_io import load_audio_stereo, to_mono
from .models import CueEvent, RegenciaSettings, TempoRegion

if TYPE_CHECKING:
    from .lead_in_planner import LeadInPlan

FALLBACK_NEURAL_VOICES = ("pt-BR-AntonioNeural", "pt-BR-FranciscaNeural")
UNSUPPORTED_EDGE_VOICES = {"pt-BR-FabioNeural", "pt-BR-GiovannaNeural"}

AVAILABLE_VOICES = [
    {"id": "pt-BR-AntonioNeural", "name": "Antônio (Masculino · Claro)", "engine": "edge-tts"},
    {"id": "pt-BR-FranciscaNeural", "name": "Francisca (Feminino · Suave)", "engine": "edge-tts"},
    {"id": "offline-espeak-pt-br", "name": "Voz Local (Sem Internet)", "engine": "espeak-ng"},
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
_POLISHED_CLIP_CACHE_MAX = 256
_CLIP_CACHE_LOCK = threading.Lock()
_POLISHED_CLIP_CACHE: "OrderedDict[Tuple[str, str, int, str], Tuple[np.ndarray, str, float]]" = OrderedDict()


def _clip_cache_get(key: Tuple[str, str, int, str]) -> Optional[Tuple[np.ndarray, str, float]]:
    with _CLIP_CACHE_LOCK:
        hit = _POLISHED_CLIP_CACHE.get(key)
        if hit is None:
            return None
        _POLISHED_CLIP_CACHE.move_to_end(key)
        arr, eng, dur = hit
        return arr.copy(), eng, dur


def _clip_cache_put(key: Tuple[str, str, int, str], arr: np.ndarray, eng: str, dur: float) -> None:
    with _CLIP_CACHE_LOCK:
        _POLISHED_CLIP_CACHE[key] = (arr.copy(), eng, dur)
        _POLISHED_CLIP_CACHE.move_to_end(key)
        while len(_POLISHED_CLIP_CACHE) > _POLISHED_CLIP_CACHE_MAX:
            _POLISHED_CLIP_CACHE.popitem(last=False)


def clear_polished_clip_cache() -> None:
    with _CLIP_CACHE_LOCK:
        _POLISHED_CLIP_CACHE.clear()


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
    import time

    try:
        import edge_tts
    except Exception:
        return False

    async def _run(mp3_path: Path) -> None:
        comm = edge_tts.Communicate(text=text, voice=voice, rate=rate)
        await comm.save(str(mp3_path))

    for attempt in range(2):
        mp3_path: Optional[Path] = None
        try:
            with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as tmp_mp3:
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
                if attempt == 0:
                    time.sleep(0.4)
                    continue
                return False

            cmd = [
                "ffmpeg", "-y", "-v", "error",
                "-i", str(mp3_path),
                "-ac", "1", "-ar", str(sr),
                "-c:a", "pcm_f32le",
                str(out_wav),
            ]
            proc = subprocess.run(cmd, capture_output=True, text=True)
            if proc.returncode == 0 and out_wav.exists() and out_wav.stat().st_size > 200:
                return True
            if attempt == 0:
                time.sleep(0.4)
        except Exception:
            if attempt == 0:
                time.sleep(0.4)
        finally:
            if mp3_path is not None and mp3_path.exists():
                try:
                    mp3_path.unlink()
                except Exception:
                    pass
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


def _resolve_neural_candidates(voice: str) -> List[str]:
    if voice == "offline-espeak-pt-br":
        return []
    candidates: List[str] = []
    if voice and voice not in UNSUPPORTED_EDGE_VOICES:
        candidates.append(voice)
    for fb in FALLBACK_NEURAL_VOICES:
        if fb not in candidates:
            candidates.append(fb)
    return candidates


def synthesize_cue_phrase_with_meta(
    text: str,
    voice: str,
    rate: str,
    sr: int,
    cache_dir: Path = DEFAULT_CACHE_DIR,
) -> Tuple[np.ndarray, str, float]:
    """
    Synthesize (or load from disk cache) a Portuguese regência cue clip and return
    (mono_float32_audio, engine_used, duration_sec) where engine_used is one of
    'edge-tts', 'espeak-ng', or 'beep_fallback'.
    """
    cache_dir.mkdir(parents=True, exist_ok=True)
    normalized_text = text.strip().lower()

    def _cache_path(eff_voice: str) -> Path:
        key_str = f"{eff_voice}|{rate}|{sr}|{normalized_text}"
        cache_hash = hashlib.sha1(key_str.encode("utf-8")).hexdigest()[:16]
        return cache_dir / f"cue_{cache_hash}.wav"

    neural_candidates = _resolve_neural_candidates(voice)
    if neural_candidates:
        for cand in neural_candidates:
            mem_key = (cand, rate, sr, normalized_text)
            mem_hit = _clip_cache_get(mem_key)
            if mem_hit is not None:
                return mem_hit
            cached_wav = _cache_path(cand)
            if cached_wav.exists() and cached_wav.stat().st_size > 200:
                audio, _ = load_audio_stereo(cached_wav, sr=sr)
                polished = _polish_cue_voice(to_mono(audio), sr)
                dur = len(polished) / float(max(1, sr))
                _clip_cache_put(mem_key, polished, "edge-tts", dur)
                return polished, "edge-tts", dur
            if _synth_edge_tts_to_wav(text, cand, rate, cached_wav, sr) and cached_wav.exists() and cached_wav.stat().st_size > 200:
                audio, _ = load_audio_stereo(cached_wav, sr=sr)
                polished = _polish_cue_voice(to_mono(audio), sr)
                dur = len(polished) / float(max(1, sr))
                _clip_cache_put(mem_key, polished, "edge-tts", dur)
                return polished, "edge-tts", dur

    espeak_key = ("offline-espeak-pt-br", rate, sr, normalized_text)
    espeak_hit = _clip_cache_get(espeak_key)
    if espeak_hit is not None:
        return espeak_hit
    espeak_wav = _cache_path("offline-espeak-pt-br")
    if espeak_wav.exists() and espeak_wav.stat().st_size > 200:
        audio, _ = load_audio_stereo(espeak_wav, sr=sr)
        polished = _polish_cue_voice(to_mono(audio), sr)
        dur = len(polished) / float(max(1, sr))
        _clip_cache_put(espeak_key, polished, "espeak-ng", dur)
        return polished, "espeak-ng", dur
    if _synth_espeak_to_wav(text, espeak_wav, sr) and espeak_wav.exists() and espeak_wav.stat().st_size > 200:
        audio, _ = load_audio_stereo(espeak_wav, sr=sr)
        polished = _polish_cue_voice(to_mono(audio), sr)
        dur = len(polished) / float(max(1, sr))
        _clip_cache_put(espeak_key, polished, "espeak-ng", dur)
        return polished, "espeak-ng", dur

    beep = _synth_beep_fallback(sr)
    return beep, "beep_fallback", len(beep) / float(max(1, sr))


def prewarm_regencia_phrases(
    cues: List[CueEvent],
    regencia_settings: RegenciaSettings,
    sr: int,
    cache_dir: Path = DEFAULT_CACHE_DIR,
) -> None:
    """
    Pre-synthesize and cache all unique spoken phrases needed for a regência render
    so callers can perform network TTS I/O outside per-project filesystem locks.
    """
    seen: set[Tuple[str, str]] = set()

    def _warm(phrase: str, rate: str) -> None:
        cleaned = (phrase or "").strip()
        if not cleaned:
            return
        k = (rate, cleaned.lower())
        if k in seen:
            return
        seen.add(k)
        try:
            synthesize_cue_phrase_with_meta(
                cleaned,
                regencia_settings.voice,
                rate,
                sr,
                cache_dir=cache_dir,
            )
        except Exception:
            pass

    if regencia_settings.announce_track_name and (regencia_settings.track_name_text or "").strip():
        _warm(regencia_settings.track_name_text or "", regencia_settings.speech_rate)
    if regencia_settings.include_count_in:
        for w in ("Um", "Dois", "Três", "Quatro"):
            _warm(w, "+18%")
    for cue in cues:
        if cue.enabled and cue.text.strip():
            _warm(cue.text, regencia_settings.speech_rate)


def measure_cue_phrase_duration(
    text: str,
    voice: str,
    rate: str,
    sr: int,
    cache_dir: Path = DEFAULT_CACHE_DIR,
) -> Tuple[float, str]:
    """Synthesize (or reuse cached) phrase and return (duration_sec, engine_used)."""
    _, engine_used, dur_sec = synthesize_cue_phrase_with_meta(text, voice, rate, sr, cache_dir=cache_dir)
    return dur_sec, engine_used


def synthesize_cue_phrase(
    text: str,
    voice: str,
    rate: str,
    sr: int,
    cache_dir: Path = DEFAULT_CACHE_DIR,
) -> np.ndarray:
    """
    Synthesize (or load from disk cache) a single Portuguese regência cue clip as polished mono float32.
    Automatically tries edge-tts neural voices first (falling back from unsupported/failing voices)
    and then falls back to espeak-ng.
    """
    audio, _, _ = synthesize_cue_phrase_with_meta(text, voice, rate, sr, cache_dir=cache_dir)
    return audio


def generate_regencia_track(
    cues: List[CueEvent],
    regions: List[TempoRegion],
    total_duration_sec: float,
    count_in_bars: int,
    sr: int,
    settings: RegenciaSettings,
    cache_dir: Path = DEFAULT_CACHE_DIR,
    total_target_samples: Optional[int] = None,
    lead_in_plan: Optional["LeadInPlan"] = None,
) -> np.ndarray:
    """
    Render the complete synchronized Portuguese Regência (MD Voice Guide) track.
    - Places optional Track Name announcement at t=0.05s inside lead_in_plan window (never beep).
    - Places beat-synced count-in ("Um, dois, três, quatro") during the final pre-Bar-1 bar if enabled.
    - Prevents Bar-1 cues from colliding with either Track Name announcement or spoken count-in.
    - Skips cues whose musical time_quant falls beyond total_target_samples without deleting them.
    """
    total_samples = (
        max(1, int(total_target_samples))
        if total_target_samples is not None
        else max(1, int(round(total_duration_sec * sr)))
    )
    total_sec_limit = total_samples / float(max(1, sr))
    mono = np.zeros(total_samples, dtype=np.float32)

    def mix_clip(start_sec: float, clip: np.ndarray, gain: float = 1.0, max_end_sec: Optional[float] = None) -> int:
        s0 = max(0, int(round(start_sec * sr)))
        if s0 >= total_samples:
            return total_samples
        limit_sample = total_samples
        if max_end_sec is not None:
            limit_sample = min(limit_sample, max(s0, int(round(max_end_sec * sr))))
        end = min(limit_sample, s0 + len(clip))
        if end <= s0:
            return s0
        mono[s0:end] += clip[: end - s0] * gain
        return end

    effective_lead_in_bars = lead_in_plan.total_lead_in_bars if lead_in_plan is not None else count_in_bars
    announcement_active = bool(lead_in_plan and lead_in_plan.announcement_active)
    announcement_end_sample = 0
    count_in_start_sec = (
        lead_in_plan.count_in_start_sec
        if lead_in_plan is not None
        else (
            max(0, effective_lead_in_bars - 1) * regions[0].time_signature_num * (60.0 / max(30.0, regions[0].target_bpm))
            if regions
            else 0.0
        )
    )

    # 0) Optional Track Name Announcement (strictly non-beep, inside [0.05s, count_in_start_sec])
    if announcement_active and lead_in_plan is not None:
        clip, engine_used, _ = synthesize_cue_phrase_with_meta(
            lead_in_plan.announcement_text,
            settings.voice,
            settings.speech_rate,
            sr,
            cache_dir=cache_dir,
        )
        if engine_used != "beep_fallback":
            safe_max_end = max(0.05, count_in_start_sec - 0.08) if regions else total_sec_limit
            announcement_end_sample = mix_clip(0.05, clip, gain=1.0, max_end_sec=safe_max_end)

    # 1) Beat-synced spoken Count-in during the final pre-Bar-1 bar
    occupied_until_sample = announcement_end_sample
    has_spoken_count_in = (
        settings.include_count_in
        and (lead_in_plan.count_in_bars_config if lead_in_plan is not None else count_in_bars) >= 1
        and effective_lead_in_bars >= 1
        and bool(regions)
    )
    if has_spoken_count_in:
        first_reg = regions[0]
        beat_dur = 60.0 / max(30.0, first_reg.target_bpm)
        n_beats = first_reg.time_signature_num
        count_words = ["Um", "Dois", "Três", "Quatro", "Cinco", "Seis"][:n_beats]
        bar_start_sec = (effective_lead_in_bars - 1) * n_beats * beat_dur
        for b_idx, word in enumerate(count_words):
            clip = synthesize_cue_phrase(word, settings.voice, "+18%", sr, cache_dir=cache_dir)
            max_len = int(beat_dur * 0.85 * sr)
            if len(clip) > max_len and max_len > 64:
                clip = clip[:max_len]
            occupied_until_sample = max(
                occupied_until_sample,
                mix_clip(bar_start_sec + b_idx * beat_dur, clip, gain=0.95),
            )

    # 2) Group enabled cues that trigger within 0.55s of each other into one clean spoken phrase
    active_cues = [c for c in cues if c.enabled and c.time_quant < total_sec_limit]
    active_cues.sort(key=lambda c: (c.speak_time_quant, c.event_bar, c.event_beat))

    merged_events: List[Tuple[float, str]] = []
    announce_guard_sec = (announcement_end_sample / float(sr)) + 0.15 if announcement_end_sample > 0 else 0.0
    for cue in active_cues:
        t_speak = cue.speak_time_quant
        if cue.event_bar == 1:
            # Never overwrite Track Name announcement (replaces old t_speak=0.05 shortcut)
            if announcement_active and t_speak < announce_guard_sec:
                free_slot_end = (count_in_start_sec - 0.15) if has_spoken_count_in else (regions[0].start_time_quant - 0.15 if regions else 0.0)
                if announce_guard_sec + 0.35 <= free_slot_end:
                    t_speak = announce_guard_sec
                else:
                    continue
            elif has_spoken_count_in:
                if effective_lead_in_bars == 1 and cue.category.value == "estrutura":
                    continue
                if t_speak < occupied_until_sample / float(sr):
                    if effective_lead_in_bars >= 2 and not announcement_active:
                        t_speak = 0.05
                    else:
                        continue
        if t_speak >= total_sec_limit:
            continue
        if merged_events and abs(t_speak - merged_events[-1][0]) < 0.55:
            prev_t, prev_txt = merged_events[-1]
            if cue.text.lower() not in prev_txt.lower():
                merged_events[-1] = (prev_t, f"{prev_txt}. {cue.text}")
        else:
            merged_events.append((t_speak, cue.text))

    # 3) Render each cue phrase with anti-overlap spacing (starting after announcement/count-in!)
    last_end_sec = occupied_until_sample / float(sr)
    for t_speak, phrase in merged_events:
        clip = synthesize_cue_phrase(phrase, settings.voice, settings.speech_rate, sr, cache_dir=cache_dir)
        start_sec = max(t_speak, last_end_sec + 0.06) if t_speak >= last_end_sec - 0.8 else t_speak
        if announcement_active and start_sec < announce_guard_sec:
            start_sec = announce_guard_sec
        if start_sec >= total_sec_limit:
            continue
        end_sample = mix_clip(start_sec, clip, gain=1.0)
        last_end_sec = max(last_end_sec, end_sample / float(sr))

    mono = np.clip(mono * settings.volume, -0.96, 0.96).astype(np.float32)
    return np.stack([mono, mono], axis=0)
