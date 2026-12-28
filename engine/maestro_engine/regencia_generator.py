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
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Tuple

import numpy as np
from scipy.signal import butter, sosfiltfilt

from .audio_io import load_audio_stereo, save_audio_wav, to_mono
from .models import CueEvent, RegenciaSettings, TempoRegion
from .regencia_scheduler import build_regencia_schedule, normalize_phrase_key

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
_CLIP_KEY_TO_AUDIO: "OrderedDict[str, Tuple[np.ndarray, int]]" = OrderedDict()


def compute_clip_key(voice: str, rate: str, sr: int, text: str) -> str:
    key_str = f"{voice}|{rate}|{sr}|{(text or '').strip().lower()}"
    return hashlib.sha1(key_str.encode("utf-8")).hexdigest()[:16]


def compute_clip_mini_peaks(mono: np.ndarray, sr: int, bins_per_sec: int = 30) -> List[float]:
    if len(mono) == 0:
        return [0.0]
    dur = len(mono) / float(max(1, sr))
    n_bins = max(1, int(round(dur * bins_per_sec)))
    win = max(1, len(mono) // n_bins)
    out: List[float] = []
    for i in range(n_bins):
        s0 = i * win
        s1 = len(mono) if i == n_bins - 1 else min(len(mono), s0 + win)
        if s1 <= s0:
            out.append(0.0)
        else:
            out.append(round(float(np.max(np.abs(mono[s0:s1]))), 4))
    return out


def _clip_cache_get(key: Tuple[str, str, int, str]) -> Optional[Tuple[np.ndarray, str, float]]:
    with _CLIP_CACHE_LOCK:
        hit = _POLISHED_CLIP_CACHE.get(key)
        if hit is None:
            return None
        _POLISHED_CLIP_CACHE.move_to_end(key)
        arr, eng, dur = hit
        return arr.copy(), eng, dur


def _clip_cache_put(key: Tuple[str, str, int, str], arr: np.ndarray, eng: str, dur: float) -> None:
    voice, rate, sr, norm_text = key
    clip_key = compute_clip_key(voice, rate, sr, norm_text)
    with _CLIP_CACHE_LOCK:
        _POLISHED_CLIP_CACHE[key] = (arr.copy(), eng, dur)
        _POLISHED_CLIP_CACHE.move_to_end(key)
        while len(_POLISHED_CLIP_CACHE) > _POLISHED_CLIP_CACHE_MAX:
            _POLISHED_CLIP_CACHE.popitem(last=False)
        _CLIP_KEY_TO_AUDIO[clip_key] = (arr.copy(), int(sr))
        _CLIP_KEY_TO_AUDIO.move_to_end(clip_key)
        while len(_CLIP_KEY_TO_AUDIO) > _POLISHED_CLIP_CACHE_MAX:
            _CLIP_KEY_TO_AUDIO.popitem(last=False)


def clear_polished_clip_cache() -> None:
    with _CLIP_CACHE_LOCK:
        _POLISHED_CLIP_CACHE.clear()
        _CLIP_KEY_TO_AUDIO.clear()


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


def get_phrase_clip_meta(
    text: str,
    voice: str,
    rate: str,
    sr: int,
    cache_dir: Path = DEFAULT_CACHE_DIR,
) -> Dict[str, Any]:
    """Synthesize or retrieve cached clip and return lightweight manifest metadata + 30Hz mini_peaks."""
    cleaned = (text or "").strip()
    audio, eng, dur = synthesize_cue_phrase_with_meta(cleaned, voice, rate, sr, cache_dir=cache_dir)
    # Match the exact effective voice key stored in _CLIP_KEY_TO_AUDIO
    eff_voice = "offline-espeak-pt-br" if eng == "espeak-ng" else (
        _resolve_neural_candidates(voice)[0] if (eng == "edge-tts" and _resolve_neural_candidates(voice)) else voice
    )
    clip_key = compute_clip_key(eff_voice, rate, sr, cleaned)
    with _CLIP_CACHE_LOCK:
        if clip_key not in _CLIP_KEY_TO_AUDIO:
            # Find matching key if neural fallback voice was selected
            for k in reversed(_CLIP_KEY_TO_AUDIO.keys()):
                if k == clip_key:
                    break
            else:
                _CLIP_KEY_TO_AUDIO[clip_key] = (audio.copy(), int(sr))
                _CLIP_KEY_TO_AUDIO.move_to_end(clip_key)
                while len(_CLIP_KEY_TO_AUDIO) > _POLISHED_CLIP_CACHE_MAX:
                    _CLIP_KEY_TO_AUDIO.popitem(last=False)
    return {
        "key": clip_key,
        "phrase_key": normalize_phrase_key(rate, cleaned),
        "text": cleaned,
        "rate": rate,
        "duration_sec": round(float(dur), 5),
        "engine_used": eng,
        "mini_peaks": compute_clip_mini_peaks(audio, sr, bins_per_sec=30),
    }


def get_clip_wav_bytes_by_key(
    clip_key: str,
    cache_dir: Path = DEFAULT_CACHE_DIR,
    fallback_sr: int = 44100,
) -> Optional[bytes]:
    """Return 16-bit mono WAV bytes for a cached clip key (memory LRU first, disk fallback)."""
    safe_key = "".join(ch for ch in (clip_key or "") if ch in "0123456789abcdef")
    if len(safe_key) != 16:
        return None
    mono: Optional[np.ndarray] = None
    sr = fallback_sr
    with _CLIP_CACHE_LOCK:
        hit = _CLIP_KEY_TO_AUDIO.get(safe_key)
        if hit is not None:
            _CLIP_KEY_TO_AUDIO.move_to_end(safe_key)
            mono = hit[0].copy()
            sr = hit[1]
    if mono is None:
        disk_path = cache_dir / f"cue_{safe_key}.wav"
        if disk_path.exists() and disk_path.stat().st_size > 200:
            audio, sr = load_audio_stereo(disk_path, sr=None)
            mono = _polish_cue_voice(to_mono(audio), sr)
            with _CLIP_CACHE_LOCK:
                _CLIP_KEY_TO_AUDIO[safe_key] = (mono.copy(), int(sr))
                _CLIP_KEY_TO_AUDIO.move_to_end(safe_key)
        else:
            return None

    stereo_or_mono = mono.reshape(1, -1).astype(np.float32)
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=True) as tmp:
        save_audio_wav(tmp.name, stereo_or_mono, sr=sr, bit_depth=16, peak_limit=True)
        return Path(tmp.name).read_bytes()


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
    Render the complete synchronized Portuguese Regência track using the shared deterministic
    build_regencia_schedule() spec (1:1 parity with frontend sparse clip playback).
    """
    total_samples = (
        max(1, int(total_target_samples))
        if total_target_samples is not None
        else max(1, int(round(total_duration_sec * sr)))
    )
    total_sec_limit = total_samples / float(max(1, sr))
    mono = np.zeros(total_samples, dtype=np.float32)

    effective_lead_in_bars = lead_in_plan.total_lead_in_bars if lead_in_plan is not None else count_in_bars
    n_beats_first = int(regions[0].time_signature_num) if regions else 4
    effective_lead_in_beats = (
        lead_in_plan.total_lead_in_beats
        if (lead_in_plan is not None and lead_in_plan.total_lead_in_beats > 0)
        else int(effective_lead_in_bars) * n_beats_first
    )
    count_in_bars_cfg = lead_in_plan.count_in_bars_config if lead_in_plan is not None else count_in_bars
    announcement_active = bool(lead_in_plan and lead_in_plan.announcement_active)
    announcement_text = lead_in_plan.announcement_text if (announcement_active and lead_in_plan is not None) else ""
    count_in_start_sec = (
        lead_in_plan.count_in_start_sec
        if lead_in_plan is not None
        else (
            max(0, effective_lead_in_bars - 1) * regions[0].time_signature_num * (60.0 / max(30.0, regions[0].target_bpm))
            if regions
            else 0.0
        )
    )

    clip_audio_map: Dict[str, np.ndarray] = {}
    clip_durations: Dict[str, float] = {}
    announcement_is_beep = False

    def _load(phrase: str, rate: str) -> Tuple[str, str]:
        cleaned = (phrase or "").strip()
        p_key = normalize_phrase_key(rate, cleaned)
        if p_key in clip_audio_map:
            return p_key, "cached"
        audio, eng, dur = synthesize_cue_phrase_with_meta(
            cleaned, settings.voice, rate, sr, cache_dir=cache_dir
        )
        clip_audio_map[p_key] = audio
        clip_durations[p_key] = dur
        return p_key, eng

    if announcement_active and announcement_text.strip():
        _, ann_eng = _load(announcement_text, settings.speech_rate)
        announcement_is_beep = ann_eng == "beep_fallback"

    if settings.include_count_in and effective_lead_in_beats >= n_beats_first and regions:
        n_beats = regions[0].time_signature_num
        for word in ["Um", "Dois", "Três", "Quatro", "Cinco", "Seis"][:n_beats]:
            _load(word, "+18%")

    for cue in cues:
        if cue.enabled and (cue.text or "").strip() and cue.time_quant < total_sec_limit:
            _load(cue.text, settings.speech_rate)

    schedule = build_regencia_schedule(
        cues=cues,
        regions=regions,
        settings=settings,
        lead_in_bars=effective_lead_in_bars,
        count_in_bars_config=count_in_bars_cfg,
        announcement_active=announcement_active,
        announcement_text=announcement_text,
        count_in_start_sec=count_in_start_sec,
        total_duration_sec=total_sec_limit,
        clip_durations=clip_durations,
        announcement_is_beep=announcement_is_beep,
        total_lead_in_beats=effective_lead_in_beats,
    )

    for item in schedule:
        clip = clip_audio_map.get(item.phrase_key)
        if clip is None:
            continue
        s0 = max(0, int(round(item.start_sec * sr)))
        if s0 >= total_samples:
            continue
        max_end_sample = min(total_samples, s0 + max(0, int(round(item.max_duration_sec * sr))))
        end = min(max_end_sample, s0 + len(clip))
        if end > s0:
            mono[s0:end] += clip[: end - s0] * item.gain

    mono = np.clip(mono * settings.volume, -0.96, 0.96).astype(np.float32)
    return np.stack([mono, mono], axis=0)
