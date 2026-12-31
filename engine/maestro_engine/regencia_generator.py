from __future__ import annotations

import asyncio
import hashlib
import importlib.util
import os
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import uuid
from collections import OrderedDict
from pathlib import Path
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
from scipy.signal import butter, sosfiltfilt

from .audio_io import load_audio_stereo, save_audio_wav, to_mono
from .count_in_patterns import (
    extract_required_count_in_tokens,
    rate_to_espeak_wpm,
)
from .models import CueEvent, RegenciaSettings, TempoRegion
from .regencia_scheduler import (
    RegenciaScheduleResult,
    build_regencia_schedule_with_result,
    normalize_phrase_key,
)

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
_ESPEAK_CACHE_VOICE_ID = "offline-espeak-pt-br-v2"
_EDGE_TTS_ATTEMPT_TIMEOUT_SEC = 5.0
_EDGE_TTS_COOLDOWN_SEC = 60.0
_EDGE_TTS_BREAKER_LOCK = threading.Lock()
_edge_tts_unavailable_until: float = 0.0
_THREAD_LOCAL = threading.local()

_POLISHED_CLIP_CACHE_MAX = 256
_CLIP_CACHE_LOCK = threading.Lock()
_POLISHED_CLIP_CACHE: "OrderedDict[Tuple[str, str, int, str], Tuple[np.ndarray, str, float]]" = OrderedDict()
_CLIP_KEY_TO_AUDIO: "OrderedDict[str, Tuple[np.ndarray, int]]" = OrderedDict()


def is_edge_tts_circuit_open() -> bool:
    with _EDGE_TTS_BREAKER_LOCK:
        return time.monotonic() < _edge_tts_unavailable_until


def trip_edge_tts_circuit(cooldown_sec: float = _EDGE_TTS_COOLDOWN_SEC) -> None:
    global _edge_tts_unavailable_until
    with _EDGE_TTS_BREAKER_LOCK:
        _edge_tts_unavailable_until = max(_edge_tts_unavailable_until, time.monotonic() + float(cooldown_sec))


def reset_edge_tts_circuit() -> None:
    global _edge_tts_unavailable_until
    with _EDGE_TTS_BREAKER_LOCK:
        _edge_tts_unavailable_until = 0.0


def _is_network_error(exc: BaseException) -> bool:
    if isinstance(exc, (socket.gaierror, ConnectionError, TimeoutError, OSError)):
        return True
    msg = str(exc).lower()
    return any(
        token in msg
        for token in (
            "getaddrinfo",
            "name resolution",
            "cannot connect",
            "network is unreachable",
            "nodename nor servname",
            "clientconnectorerror",
            "timeout",
            "timed out",
            "dns",
        )
    )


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


def _synth_edge_tts_to_wav(text: str, voice: str, rate: str, out_wav: Path, sr: int) -> Tuple[bool, bool]:
    """
    Synthesize Portuguese neural voice via edge-tts, converting MP3 to WAV via ffmpeg.
    Returns (ok, is_network_failure).
    """
    try:
        import edge_tts
    except Exception:
        return False, True

    async def _run(mp3_path: Path) -> None:
        comm = edge_tts.Communicate(text=text, voice=voice, rate=rate)
        await asyncio.wait_for(comm.save(str(mp3_path)), timeout=_EDGE_TTS_ATTEMPT_TIMEOUT_SEC)

    mp3_path: Optional[Path] = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as tmp_mp3:
            mp3_path = Path(tmp_mp3.name)
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None

        if loop and loop.is_running():
            import concurrent.futures
            with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                pool.submit(lambda: asyncio.run(_run(mp3_path))).result(
                    timeout=_EDGE_TTS_ATTEMPT_TIMEOUT_SEC + 1.0
                )
        else:
            asyncio.run(_run(mp3_path))

        if not mp3_path.exists() or mp3_path.stat().st_size < 100:
            return False, False

        tmp_wav = out_wav.parent / f".{out_wav.name}.{uuid.uuid4().hex[:8]}.tmp"
        try:
            cmd = [
                "ffmpeg", "-y", "-v", "error",
                "-i", str(mp3_path),
                "-ac", "1", "-ar", str(sr),
                "-c:a", "pcm_f32le",
                "-f", "wav",
                str(tmp_wav),
            ]
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
            if proc.returncode == 0 and tmp_wav.exists() and tmp_wav.stat().st_size > 200:
                with open(tmp_wav, "rb") as f:
                    os.fsync(f.fileno())
                os.replace(tmp_wav, out_wav)
                return True, False
            return False, False
        finally:
            if tmp_wav.exists():
                try:
                    tmp_wav.unlink()
                except OSError:
                    pass
    except Exception as exc:
        return False, _is_network_error(exc)
    finally:
        if mp3_path is not None and mp3_path.exists():
            try:
                mp3_path.unlink()
            except Exception:
                pass


def _synth_espeak_to_wav(text: str, out_wav: Path, sr: int, rate: str = "+0%") -> bool:
    """Offline fallback synthesizer using espeak-ng PT-BR with proportional WPM scaling."""
    espeak = shutil.which("espeak-ng") or shutil.which("espeak")
    if not espeak:
        return False
    wpm = rate_to_espeak_wpm(rate)
    raw_wav_path: Optional[Path] = None
    tmp_out = out_wav.parent / f".{out_wav.name}.{uuid.uuid4().hex[:8]}.tmp"
    try:
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as raw_wav:
            raw_wav_path = Path(raw_wav.name)
        cmd = [espeak, "-v", "pt-br", "-s", str(wpm), "-p", "46", "-w", str(raw_wav_path), text]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        if proc.returncode != 0:
            return False
        conv = [
            "ffmpeg", "-y", "-v", "error",
            "-i", str(raw_wav_path),
            "-ac", "1", "-ar", str(sr),
            "-c:a", "pcm_f32le",
            "-f", "wav",
            str(tmp_out),
        ]
        proc2 = subprocess.run(conv, capture_output=True, text=True, timeout=60)
        if proc2.returncode == 0 and tmp_out.exists() and tmp_out.stat().st_size > 200:
            with open(tmp_out, "rb") as f:
                os.fsync(f.fileno())
            os.replace(tmp_out, out_wav)
            return True
        return False
    except Exception:
        return False
    finally:
        for p in (raw_wav_path, tmp_out):
            if p is not None and p.exists():
                try:
                    p.unlink()
                except OSError:
                    pass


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


def _synthesize_cue_phrase_internal(
    text: str,
    voice: str,
    rate: str,
    sr: int,
    cache_dir: Path = DEFAULT_CACHE_DIR,
    skip_edge_tts: bool = False,
) -> Tuple[np.ndarray, str, float, str]:
    """
    Synthesize (or load from disk cache) a Portuguese regência cue clip and return
    (mono_float32_audio, engine_used, duration_sec, eff_voice).
    """
    cache_dir.mkdir(parents=True, exist_ok=True)
    normalized_text = text.strip().lower()

    def _cache_path(eff_voice: str) -> Path:
        key_str = f"{eff_voice}|{rate}|{sr}|{normalized_text}"
        cache_hash = hashlib.sha1(key_str.encode("utf-8")).hexdigest()[:16]
        return cache_dir / f"cue_{cache_hash}.wav"

    neural_candidates = _resolve_neural_candidates(voice)
    if neural_candidates:
        consecutive_errors = 0
        for cand in neural_candidates:
            mem_key = (cand, rate, sr, normalized_text)
            mem_hit = _clip_cache_get(mem_key)
            if mem_hit is not None:
                arr, eng, dur = mem_hit
                _THREAD_LOCAL.last_eff_voice = cand
                return arr, eng, dur, cand
            cached_wav = _cache_path(cand)
            if cached_wav.exists() and cached_wav.stat().st_size > 200:
                audio, _ = load_audio_stereo(cached_wav, sr=sr)
                polished = _polish_cue_voice(to_mono(audio), sr)
                dur = len(polished) / float(max(1, sr))
                _clip_cache_put(mem_key, polished, "edge-tts", dur)
                _THREAD_LOCAL.last_eff_voice = cand
                return polished, "edge-tts", dur, cand
            if not skip_edge_tts and not is_edge_tts_circuit_open():
                res = _synth_edge_tts_to_wav(text, cand, rate, cached_wav, sr)
                ok, is_net_err = res if isinstance(res, tuple) else (bool(res), False)
                if ok and cached_wav.exists() and cached_wav.stat().st_size > 200:
                    audio, _ = load_audio_stereo(cached_wav, sr=sr)
                    polished = _polish_cue_voice(to_mono(audio), sr)
                    dur = len(polished) / float(max(1, sr))
                    _clip_cache_put(mem_key, polished, "edge-tts", dur)
                    _THREAD_LOCAL.last_eff_voice = cand
                    return polished, "edge-tts", dur, cand
                consecutive_errors += 1
                if is_net_err or consecutive_errors >= 2:
                    trip_edge_tts_circuit()
                    # Continue checking disk/memory cache for remaining fallback candidates
                    skip_edge_tts = True

    espeak_key = (_ESPEAK_CACHE_VOICE_ID, rate, sr, normalized_text)
    espeak_hit = _clip_cache_get(espeak_key)
    if espeak_hit is not None:
        arr, eng, dur = espeak_hit
        _THREAD_LOCAL.last_eff_voice = _ESPEAK_CACHE_VOICE_ID
        return arr, eng, dur, _ESPEAK_CACHE_VOICE_ID
    espeak_wav = _cache_path(_ESPEAK_CACHE_VOICE_ID)
    if espeak_wav.exists() and espeak_wav.stat().st_size > 200:
        audio, _ = load_audio_stereo(espeak_wav, sr=sr)
        polished = _polish_cue_voice(to_mono(audio), sr)
        dur = len(polished) / float(max(1, sr))
        _clip_cache_put(espeak_key, polished, "espeak-ng", dur)
        _THREAD_LOCAL.last_eff_voice = _ESPEAK_CACHE_VOICE_ID
        return polished, "espeak-ng", dur, _ESPEAK_CACHE_VOICE_ID
    if _synth_espeak_to_wav(text, espeak_wav, sr, rate=rate) and espeak_wav.exists() and espeak_wav.stat().st_size > 200:
        audio, _ = load_audio_stereo(espeak_wav, sr=sr)
        polished = _polish_cue_voice(to_mono(audio), sr)
        dur = len(polished) / float(max(1, sr))
        _clip_cache_put(espeak_key, polished, "espeak-ng", dur)
        _THREAD_LOCAL.last_eff_voice = _ESPEAK_CACHE_VOICE_ID
        return polished, "espeak-ng", dur, _ESPEAK_CACHE_VOICE_ID

    beep = _synth_beep_fallback(sr)
    _THREAD_LOCAL.last_eff_voice = voice
    return beep, "beep_fallback", len(beep) / float(max(1, sr)), voice


def synthesize_cue_phrase_with_meta(
    text: str,
    voice: str,
    rate: str,
    sr: int,
    cache_dir: Path = DEFAULT_CACHE_DIR,
    skip_edge_tts: bool = False,
) -> Tuple[np.ndarray, str, float]:
    """
    Synthesize (or load from disk cache) a Portuguese regência cue clip and return
    (mono_float32_audio, engine_used, duration_sec) where engine_used is one of
    'edge-tts', 'espeak-ng', or 'beep_fallback'.
    """
    audio, eng, dur, _ = _synthesize_cue_phrase_internal(
        text,
        voice,
        rate,
        sr,
        cache_dir=cache_dir,
        skip_edge_tts=bool(skip_edge_tts or getattr(_THREAD_LOCAL, "skip_edge_tts", False)),
    )
    return audio, eng, dur


def prewarm_regencia_phrases(
    cues: List[CueEvent],
    regencia_settings: RegenciaSettings,
    sr: int,
    cache_dir: Path = DEFAULT_CACHE_DIR,
    regions: Optional[Sequence[TempoRegion]] = None,
) -> None:
    """
    Pre-synthesize and cache all unique spoken phrases needed for a regência render
    so callers can perform network TTS I/O outside per-project filesystem locks.
    """
    seen: set[Tuple[str, str]] = set()
    skip_edge = is_edge_tts_circuit_open()
    consecutive_non_neural = 0

    def _warm(phrase: str, rate: str) -> None:
        nonlocal skip_edge, consecutive_non_neural
        cleaned = (phrase or "").strip()
        if not cleaned:
            return
        k = (rate, cleaned.lower())
        if k in seen:
            return
        seen.add(k)
        try:
            _THREAD_LOCAL.skip_edge_tts = skip_edge
            _, eng, _ = synthesize_cue_phrase_with_meta(
                cleaned,
                regencia_settings.voice,
                rate,
                sr,
                cache_dir=cache_dir,
            )
            if eng != "edge-tts" and regencia_settings.voice != "offline-espeak-pt-br":
                consecutive_non_neural += 1
                if is_edge_tts_circuit_open() or consecutive_non_neural >= 2:
                    skip_edge = True
            else:
                consecutive_non_neural = 0
        except Exception:
            consecutive_non_neural += 1
            if consecutive_non_neural >= 2:
                skip_edge = True
        finally:
            _THREAD_LOCAL.skip_edge_tts = False

    if regencia_settings.announce_track_name and (regencia_settings.track_name_text or "").strip():
        _warm(regencia_settings.track_name_text or "", regencia_settings.speech_rate)
    if regions:
        for rate, word in extract_required_count_in_tokens(cues, regions):
            _warm(word, rate)
    for cue in cues:
        if cue.enabled and getattr(cue, "cue_kind", "spoken") != "count_in" and cue.text.strip():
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
    skip_edge_tts: bool = False,
) -> Dict[str, Any]:
    """Synthesize or retrieve cached clip and return lightweight manifest metadata + 30Hz mini_peaks."""
    cleaned = (text or "").strip()
    _THREAD_LOCAL.last_eff_voice = None
    _THREAD_LOCAL.skip_edge_tts = bool(skip_edge_tts)
    try:
        audio, eng, dur = synthesize_cue_phrase_with_meta(
            cleaned, voice, rate, sr, cache_dir=cache_dir
        )
    finally:
        _THREAD_LOCAL.skip_edge_tts = False
    eff_voice = getattr(_THREAD_LOCAL, "last_eff_voice", None) or (
        _ESPEAK_CACHE_VOICE_ID
        if eng == "espeak-ng"
        else (_resolve_neural_candidates(voice)[0] if (eng == "edge-tts" and _resolve_neural_candidates(voice)) else voice)
    )
    clip_key = compute_clip_key(eff_voice, rate, sr, cleaned)
    with _CLIP_CACHE_LOCK:
        if clip_key not in _CLIP_KEY_TO_AUDIO:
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
            target_sr = int(fallback_sr or 44100)
            try:
                import soundfile as sf
                info_sr = int(sf.info(str(disk_path)).samplerate)
                if info_sr > 0:
                    target_sr = info_sr
            except Exception:
                pass
            audio, sr = load_audio_stereo(disk_path, sr=target_sr)
            mono = _polish_cue_voice(to_mono(audio), sr)
            with _CLIP_CACHE_LOCK:
                _CLIP_KEY_TO_AUDIO[safe_key] = (mono.copy(), int(sr))
                _CLIP_KEY_TO_AUDIO.move_to_end(safe_key)
        else:
            return None

    stereo_or_mono = mono.reshape(1, -1).astype(np.float32)
    tmp_path: Optional[Path] = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
            tmp_path = Path(tmp.name)
        save_audio_wav(tmp_path, stereo_or_mono, sr=sr, bit_depth=16, peak_limit=True)
        return tmp_path.read_bytes()
    finally:
        if tmp_path is not None and tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def _apply_truncation_fade_copy(seg: np.ndarray, sr: int) -> np.ndarray:
    """Apply clamped linear fade-out min(0.010, clip_dur * 0.4) to a copied segment."""
    if len(seg) <= 2:
        return seg
    clip_dur = len(seg) / float(max(1, sr))
    fade_sec = min(0.010, clip_dur * 0.4)
    fade_n = min(len(seg), max(2, int(round(fade_sec * sr))))
    if fade_n >= 2:
        seg[-fade_n:] *= np.linspace(1.0, 0.0, fade_n, dtype=np.float32)
    return seg


def generate_regencia_track_with_result(
    cues: List[CueEvent],
    regions: List[TempoRegion],
    total_duration_sec: float,
    count_in_bars: int,
    sr: int,
    settings: RegenciaSettings,
    cache_dir: Path = DEFAULT_CACHE_DIR,
    total_target_samples: Optional[int] = None,
    lead_in_plan: Optional["LeadInPlan"] = None,
) -> Tuple[np.ndarray, RegenciaScheduleResult]:
    """
    Render the complete synchronized Portuguese Regência track using the shared deterministic
    two-pass build_regencia_schedule_with_result() spec (1:1 parity with frontend sparse playback).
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
    skip_edge = is_edge_tts_circuit_open()
    consecutive_non_neural = 0

    def _load(phrase: str, rate: str) -> Tuple[str, str]:
        nonlocal skip_edge, consecutive_non_neural
        cleaned = (phrase or "").strip()
        p_key = normalize_phrase_key(rate, cleaned)
        if p_key in clip_audio_map:
            return p_key, "cached"
        _THREAD_LOCAL.skip_edge_tts = skip_edge
        try:
            audio, eng, dur = synthesize_cue_phrase_with_meta(
                cleaned, settings.voice, rate, sr, cache_dir=cache_dir
            )
        finally:
            _THREAD_LOCAL.skip_edge_tts = False
        if eng != "edge-tts" and settings.voice != "offline-espeak-pt-br":
            consecutive_non_neural += 1
            if is_edge_tts_circuit_open() or consecutive_non_neural >= 2:
                skip_edge = True
        else:
            consecutive_non_neural = 0
        clip_audio_map[p_key] = audio
        clip_durations[p_key] = dur
        return p_key, eng

    if announcement_active and announcement_text.strip():
        _, ann_eng = _load(announcement_text, settings.speech_rate)
        announcement_is_beep = ann_eng == "beep_fallback"

    if regions:
        for rate, word in extract_required_count_in_tokens(cues, regions):
            _load(word, rate)

    for cue in cues:
        if cue.enabled and getattr(cue, "cue_kind", "spoken") != "count_in" and (cue.text or "").strip():
            _load(cue.text, settings.speech_rate)

    result = build_regencia_schedule_with_result(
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

    for item in result.clips:
        clip = clip_audio_map.get(item.phrase_key)
        if clip is None:
            continue
        s0 = max(0, int(round(item.start_sec * sr)))
        if s0 >= total_samples:
            continue
        max_end_sample = min(total_samples, s0 + max(0, int(round(item.max_duration_sec * sr))))
        end = min(max_end_sample, s0 + len(clip))
        if end > s0:
            truncated = (end - s0) < len(clip)
            seg = clip[: end - s0].copy()
            if truncated:
                seg = _apply_truncation_fade_copy(seg, sr)
            mono[s0:end] += seg * item.gain

    mono = np.clip(mono * settings.volume, -0.96, 0.96).astype(np.float32)
    return np.stack([mono, mono], axis=0), result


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
    """Compatibility wrapper returning rendered stereo float32 regência track."""
    audio, _ = generate_regencia_track_with_result(
        cues=cues,
        regions=regions,
        total_duration_sec=total_duration_sec,
        count_in_bars=count_in_bars,
        sr=sr,
        settings=settings,
        cache_dir=cache_dir,
        total_target_samples=total_target_samples,
        lead_in_plan=lead_in_plan,
    )
    return audio
