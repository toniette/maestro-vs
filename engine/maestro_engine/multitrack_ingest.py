from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import tempfile
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Dict, List, Literal, Optional, Sequence, Tuple

import librosa
import numpy as np
import soundfile as sf

from .archive_utils import (
    AUDIO_EXTENSIONS,
    MAX_ARCHIVE_AUDIO_FILES,
    MAX_ARCHIVE_UNCOMPRESSED_BYTES,
    extract_zip_member_streaming,
    inspect_zip_archive,
    is_ignored_archive_member,
)
from .audio_io import load_audio_stereo, pad_or_trim, to_mono
from .multitrack_classifier import (
    VALID_MULTITRACK_ROLES,
    MultitrackRole,
    classify_multitrack_filename,
)
from .stems_catalog import MUSICAL_STEM_IDS

logger = logging.getLogger(__name__)

_LOSSY_EXTS = {".mp3", ".m4a", ".ogg"}
_LOSSLESS_EXTS = {".wav", ".flac", ".aiff", ".aif"}
MIN_INGEST_FREE_DISK_BYTES = int(1.5 * 1024 * 1024 * 1024)


@dataclass
class AudioProbeInfo:
    samplerate: int
    channels: int
    frames: int
    duration_sec: float
    is_lossy: bool


@dataclass
class MultitrackSourceItem:
    key: str                       # Display / override lookup key (relative name or basename)
    display_name: str
    role: MultitrackRole
    local_path: Optional[Path] = None
    zip_path: Optional[Path] = None
    zip_info: Optional[zipfile.ZipInfo] = None


@dataclass
class MultitrackIngestResult:
    raw_stems: Dict[str, np.ndarray]                # Only assigned musical stems + optional "regencia_original"
    source_mix: np.ndarray                          # Canonical (2, max_samples) mix of musical stems ONLY
    source_num_samples: int
    has_original_regencia: bool
    click_oracle_beats: Optional[List[float]] = None
    discarded_files: List[str] = field(default_factory=list)
    imported_file_map: Dict[str, str] = field(default_factory=dict)
    warnings: List[str] = field(default_factory=list)


def probe_audio_info(path: Path) -> AudioProbeInfo:
    """Fast header probe via soundfile with ffprobe fallback for MP3/M4A/etc."""
    ext = path.suffix.lower()
    is_lossy = ext in _LOSSY_EXTS

    if ext in _LOSSLESS_EXTS or ext == ".ogg":
        try:
            info = sf.info(str(path))
            return AudioProbeInfo(
                samplerate=int(info.samplerate),
                channels=int(info.channels),
                frames=int(info.frames),
                duration_sec=float(info.duration),
                is_lossy=is_lossy,
            )
        except Exception:
            pass

    cmd = [
        "ffprobe",
        "-v", "error",
        "-select_streams", "a:0",
        "-show_entries", "stream=sample_rate,channels,duration,nb_frames",
        "-show_entries", "format=duration",
        "-of", "json",
        str(path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise ValueError(f"Não foi possível ler o arquivo de áudio '{path.name}': {proc.stderr.strip()}")
    data = json.loads(proc.stdout or "{}")
    streams = data.get("streams") or []
    st = streams[0] if streams else {}
    fmt = data.get("format") or {}

    sr = int(st.get("sample_rate") or 44100)
    channels = int(st.get("channels") or 2)
    dur_raw = st.get("duration") or fmt.get("duration") or 0.0
    dur = float(dur_raw) if dur_raw else 0.0
    frames_raw = st.get("nb_frames")
    frames = int(frames_raw) if (frames_raw and str(frames_raw).isdigit()) else int(round(dur * sr))
    return AudioProbeInfo(
        samplerate=sr,
        channels=max(1, channels),
        frames=max(0, frames),
        duration_sec=max(0.0, dur),
        is_lossy=is_lossy,
    )


def detect_source_channel_mode(path: Path) -> Literal["stereo", "mono"]:
    """Return 'mono' if source file has exactly 1 channel, else 'stereo'."""
    try:
        info = probe_audio_info(path)
        return "mono" if info.channels == 1 else "stereo"
    except Exception:
        return "stereo"


def extract_split_channel_audio(
    src_path: Path,
    music_side: Literal["left", "right"],
    sr: int = 44100,
) -> Tuple[np.ndarray, np.ndarray]:
    """
    Load a split-channel VS file (Guia/Click on one side, Mono Music on the other).
    Returns (dual_mono_music_2xN, guide_mono_N).
    """
    stereo, _ = load_audio_stereo(src_path, sr=sr)
    if stereo.shape[0] < 2:
        raise ValueError("O arquivo não possui dois canais (Esquerda/Direita) para separar.")
    if music_side == "left":
        music_ch = stereo[0]
        guide_ch = stereo[1]
    else:
        music_ch = stereo[1]
        guide_ch = stereo[0]

    dual_mono_music = np.stack([music_ch, music_ch], axis=0).astype(np.float32)
    return dual_mono_music, guide_ch.astype(np.float32)


def extract_click_oracle_beats(
    click_mono: np.ndarray,
    music_audio: np.ndarray,
    sr: int = 44100,
) -> Optional[List[float]]:
    """
    Attempt to extract a reliable periodic beat-grid oracle from a discarded Click track,
    cross-checked against musical energy bounds. Returns None if irregular or noisy.
    """
    sig = np.asarray(click_mono, dtype=np.float32)
    if sig.size < sr * 4:
        return None
    peak = float(np.max(np.abs(sig)))
    if peak < 1e-3:
        return None

    # Use high-pass envelope via simple difference to sharpen transient woodblock/beep attacks
    env = np.abs(np.diff(sig, prepend=sig[0]))
    hop = max(64, int(round(0.010 * sr)))  # 10 ms frame
    n_frames = len(env) // hop
    if n_frames < 400:
        return None
    frame_env = env[: n_frames * hop].reshape(n_frames, hop).max(axis=1)
    max_env = float(np.max(frame_env))
    if max_env < 1e-4:
        return None
    frame_norm = frame_env / max_env

    # Minimum spacing for 220 BPM => 0.272 s (~27 frames)
    min_dist_frames = max(12, int(round(0.27 * sr / hop)))
    thresh = max(0.28, float(np.percentile(frame_norm, 95)) * 0.45)

    peaks: List[int] = []
    i = 0
    while i < len(frame_norm):
        if frame_norm[i] >= thresh:
            # Find local max inside a small 60 ms window
            win_end = min(len(frame_norm), i + max(3, int(round(0.06 * sr / hop))))
            local_idx = i + int(np.argmax(frame_norm[i:win_end]))
            peaks.append(local_idx)
            i = local_idx + min_dist_frames
        else:
            i += 1

    if len(peaks) < 8:
        return None

    beat_times = [(p * hop) / float(sr) for p in peaks]
    intervals = np.diff(beat_times)
    # Keep plausible beats (45–220 BPM => 0.27–1.33s)
    valid = intervals[(intervals >= 0.27) & (intervals <= 1.35)]
    if len(valid) < max(6, int(0.8 * len(intervals))):
        return None
    med = float(np.median(valid))
    if med <= 0:
        return None
    cv = float(np.std(valid) / med)
    # Must be genuinely metronomic (< 8% variance)
    if cv > 0.08:
        return None

    # Sanity-check against music duration: beats must overlap active musical region
    music_dur = music_audio.shape[-1] / float(sr)
    if beat_times[0] >= music_dur * 0.8 or beat_times[-1] <= music_dur * 0.15:
        return None

    # Check onset energy isn't completely absent in music
    music_rms = float(np.sqrt(np.mean(to_mono(music_audio) ** 2)))
    if music_rms < 1e-4:
        return None

    # Filter any duplicate outlier beat > 1.7x median only at trailing silence
    return [round(float(t), 4) for t in beat_times if t <= music_dur + 0.5]


def _resolve_role_override(
    key: str,
    display_name: str,
    overrides: Optional[Dict[str, str]],
) -> MultitrackRole:
    if overrides:
        for lookup in (key, display_name, Path(display_name).name):
            if lookup in overrides:
                val = str(overrides[lookup]).strip()
                if val in VALID_MULTITRACK_ROLES:
                    return val  # type: ignore[return-value]
    return classify_multitrack_filename(display_name).role


def collect_multitrack_sources(
    paths: Sequence[Path],
    role_overrides: Optional[Dict[str, str]] = None,
) -> Tuple[List[MultitrackSourceItem], int, List[str]]:
    """
    Collect audio sources from a mix of local audio files, directories, and ZIP archives.
    Returns (items, ignored_count, warnings).
    """
    items: List[MultitrackSourceItem] = []
    ignored_count = 0
    warnings: List[str] = []

    for raw_p in paths:
        p = Path(raw_p)
        if not p.exists():
            raise ValueError(f"Arquivo ou pasta não encontrado: {p.name}")

        if p.is_symlink():
            raise ValueError(f"Links simbólicos não são permitidos: {p.name}")

        if p.is_dir():
            for root, dirs, files in os.walk(p):
                # Skip hidden / macOS junk dirs
                dirs[:] = sorted(d for d in dirs if d != "__MACOSX" and not d.startswith("."))
                for fname in sorted(files):
                    fpath = Path(root) / fname
                    if fpath.is_symlink():
                        ignored_count += 1
                        continue
                    rel = fpath.relative_to(p).as_posix()
                    if is_ignored_archive_member(rel):
                        ignored_count += 1
                        continue
                    role = _resolve_role_override(rel, fname, role_overrides)
                    items.append(
                        MultitrackSourceItem(
                            key=rel,
                            display_name=rel,
                            role=role,
                            local_path=fpath,
                        )
                    )
        elif p.suffix.lower() == ".zip":
            insp = inspect_zip_archive(p)
            ignored_count += insp.ignored_count
            for info in insp.audio_members:
                rel = info.filename.replace("\\", "/")
                role = _resolve_role_override(rel, Path(rel).name, role_overrides)
                items.append(
                    MultitrackSourceItem(
                        key=rel,
                        display_name=rel,
                        role=role,
                        zip_path=p,
                        zip_info=info,
                    )
                )
        else:
            if p.suffix.lower() not in AUDIO_EXTENSIONS:
                ignored_count += 1
                continue
            role = _resolve_role_override(p.name, p.name, role_overrides)
            items.append(
                MultitrackSourceItem(
                    key=p.name,
                    display_name=p.name,
                    role=role,
                    local_path=p,
                )
            )

        if len(items) > MAX_ARCHIVE_AUDIO_FILES:
            raise ValueError(
                f"Foram encontrados mais de {MAX_ARCHIVE_AUDIO_FILES} arquivos de áudio. Reduza a seleção e tente novamente."
            )

    if ignored_count > 0:
        warnings.append(f"{ignored_count} arquivo(s) ignorado(s) (não são áudio suportado).")

    return items, ignored_count, warnings


def ingest_multitrack_pack(
    paths: Sequence[Path],
    target_sr: int = 44100,
    role_overrides: Optional[Dict[str, str]] = None,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    min_free_disk_bytes: int = MIN_INGEST_FREE_DISK_BYTES,
) -> MultitrackIngestResult:
    """
    2-pass streaming multitrack VS ingestion:
      Pass 1: Probe durations, sample rates, and lossy/lossless mix without decoding audio into RAM.
      Pass 2: Allocate ONLY assigned target float32 (2, max_samples) buses (omitting empty stems),
              decode/resample/right-pad one file at a time, sum linearly at unity gain,
              and delete any temporary extracted ZIP member immediately.
    """
    items, _ignored, warnings = collect_multitrack_sources(paths, role_overrides=role_overrides)
    if not items:
        raise ValueError("Nenhum arquivo de áudio suportado foi encontrado para importação.")

    musical_items = [it for it in items if it.role in MUSICAL_STEM_IDS]
    if not musical_items:
        raise ValueError(
            "Pelo menos um arquivo deve ser atribuído a um instrumento musical (não apenas Click ou Regência)."
        )

    discarded_files = [it.display_name for it in items if it.role == "discard_click"]
    imported_file_map = {it.display_name: it.role for it in items}

    # Open any referenced ZIP archives once during pass 1 & pass 2
    open_zips: Dict[Path, zipfile.ZipFile] = {}
    bytes_remaining = MAX_ARCHIVE_UNCOMPRESSED_BYTES
    max_samples = 0
    seen_lossy = False
    seen_lossless = False

    def _get_zf(zp: Path) -> zipfile.ZipFile:
        if zp not in open_zips:
            open_zips[zp] = zipfile.ZipFile(str(zp), "r")
        return open_zips[zp]

    try:
        # ---------- PASS 1: Header probing ----------
        if progress_cb:
            progress_cb(0.05, "Analisando duração e formato das faixas...")
        with tempfile.TemporaryDirectory(prefix="maestro_mt_probe_") as td:
            td_path = Path(td)
            for idx, it in enumerate(items):
                if it.local_path is not None:
                    info = probe_audio_info(it.local_path)
                else:
                    assert it.zip_path is not None and it.zip_info is not None
                    zf = _get_zf(it.zip_path)
                    # Extract single member temporarily only to probe, or reuse in Pass 2?
                    # For memory/disk safety on large packs, extract one at a time and remove right after probe.
                    ext = Path(it.zip_info.filename).suffix.lower() or ".wav"
                    tmp_f = td_path / f"probe_{idx}{ext}"
                    written = extract_zip_member_streaming(
                        zf, it.zip_info, tmp_f, bytes_remaining, min_free_disk_bytes
                    )
                    bytes_remaining -= written
                    try:
                        info = probe_audio_info(tmp_f)
                    finally:
                        tmp_f.unlink(missing_ok=True)

                est_samples = int(round(info.duration_sec * target_sr))
                if est_samples <= 0 and info.frames > 0 and info.samplerate > 0:
                    est_samples = int(round(info.frames * (target_sr / float(info.samplerate))))
                max_samples = max(max_samples, est_samples)

                if it.role != "discard_click":
                    if info.is_lossy:
                        seen_lossy = True
                    else:
                        seen_lossless = True

        if max_samples <= int(0.5 * target_sr):
            raise ValueError("As faixas selecionadas parecem vazias ou curtas demais.")

        if seen_lossy and seen_lossless:
            warnings.append(
                "O pacote mistura formatos compactados (MP3/M4A/OGG) e sem perda (WAV/FLAC). O alinhamento foi mantido automaticamente."
            )

        # ---------- PASS 2: Streaming decode & accumulation ----------
        assigned_buses = sorted({it.role for it in items if it.role in MUSICAL_STEM_IDS or it.role == "regencia_original"})
        buses: Dict[str, np.ndarray] = {
            role: np.zeros((2, max_samples), dtype=np.float32) for role in assigned_buses
        }
        click_bus: Optional[np.ndarray] = None
        if any(it.role == "discard_click" for it in items):
            click_bus = np.zeros(max_samples, dtype=np.float32)

        bytes_remaining = MAX_ARCHIVE_UNCOMPRESSED_BYTES
        with tempfile.TemporaryDirectory(prefix="maestro_mt_dec_") as td:
            td_path = Path(td)
            for idx, it in enumerate(items):
                if progress_cb:
                    frac = 0.15 + 0.70 * (idx / max(1, len(items)))
                    progress_cb(frac, f"Agrupando {Path(it.display_name).name}...")

                tmp_f: Optional[Path] = None
                try:
                    if it.local_path is not None:
                        src_file = it.local_path
                    else:
                        assert it.zip_path is not None and it.zip_info is not None
                        zf = _get_zf(it.zip_path)
                        ext = Path(it.zip_info.filename).suffix.lower() or ".wav"
                        tmp_f = td_path / f"item_{idx}{ext}"
                        written = extract_zip_member_streaming(
                            zf, it.zip_info, tmp_f, bytes_remaining, min_free_disk_bytes
                        )
                        bytes_remaining -= written
                        src_file = tmp_f

                    audio, _ = load_audio_stereo(src_file, sr=target_sr)
                finally:
                    if tmp_f is not None:
                        tmp_f.unlink(missing_ok=True)

                if audio.shape[1] > max_samples:
                    # Slight rounding overflow from ffprobe duration estimate
                    grow = audio.shape[1] - max_samples
                    for k in list(buses.keys()):
                        buses[k] = np.concatenate([buses[k], np.zeros((2, grow), dtype=np.float32)], axis=1)
                    if click_bus is not None:
                        click_bus = np.concatenate([click_bus, np.zeros(grow, dtype=np.float32)])
                    max_samples = audio.shape[1]

                padded = pad_or_trim(audio, max_samples)
                if it.role == "discard_click":
                    if click_bus is not None:
                        click_bus += to_mono(padded)
                else:
                    buses[it.role] += padded
                del audio, padded

        # Build canonical source mix strictly from musical stems (exclude regencia_original & click)
        musical_keys_present = [k for k in MUSICAL_STEM_IDS if k in buses]
        source_mix = np.zeros((2, max_samples), dtype=np.float32)
        for k in musical_keys_present:
            peak = float(np.max(np.abs(buses[k])))
            if peak > 2.0:  # > +6 dBFS before linked gain
                warnings.append(
                    f"O grupo '{k}' atingiu volume muito alto ao somar múltiplas faixas; o nível será compensado automaticamente."
                )
            source_mix += buses[k]

        # Optional beat-grid oracle from discarded Click track
        click_oracle_beats: Optional[List[float]] = None
        if click_bus is not None:
            if progress_cb:
                progress_cb(0.90, "Analisando referência de andamento do Click descartado...")
            click_oracle_beats = extract_click_oracle_beats(click_bus, source_mix, sr=target_sr)
            del click_bus

        has_original_regencia = "regencia_original" in buses and float(np.max(np.abs(buses["regencia_original"]))) > 1e-5
        if "regencia_original" in buses and not has_original_regencia:
            buses.pop("regencia_original", None)

        return MultitrackIngestResult(
            raw_stems=buses,
            source_mix=source_mix,
            source_num_samples=max_samples,
            has_original_regencia=has_original_regencia,
            click_oracle_beats=click_oracle_beats,
            discarded_files=discarded_files,
            imported_file_map=imported_file_map,
            warnings=warnings,
        )
    finally:
        for zf in open_zips.values():
            try:
                zf.close()
            except Exception:
                pass
