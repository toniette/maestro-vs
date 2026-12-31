from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

import numpy as np

from .audio_io import compute_linked_gain, load_audio_stereo, pad_or_trim, save_audio_wav
from .loudness import measure_loudness_ebur128_files
from .models import ProjectMap, TranspositionCacheEntry
from .separation_backends import SeparationCancelledError
from .stems_catalog import MUSICAL_TRACK_IDS
from .tempo_quantizer import run_rubberband_cli

logger = logging.getLogger(__name__)

SUPPORTED_SEMITONES = range(-6, 7)

_SHARP_PC = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
_FLAT_PC = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"]
_PC_MAP = {
    "C": 0, "B#": 0,
    "C#": 1, "DB": 1,
    "D": 2,
    "D#": 3, "EB": 3,
    "E": 4, "FB": 4,
    "F": 5, "E#": 5,
    "F#": 6, "GB": 6,
    "G": 7,
    "G#": 8, "AB": 8,
    "A": 9,
    "A#": 10, "BB": 10,
    "B": 11, "CB": 11,
}


def transpose_dir_key(semitones: int, transpose_drums: bool = False) -> str:
    s = int(semitones)
    if s not in SUPPORTED_SEMITONES:
        raise ValueError(f"Transposição inválida: {s}. Use entre -6 e +6 semitons.")
    prefix = "m" if s < 0 else "p"
    suffix = "_d" if transpose_drums else ""
    return f"{prefix}{abs(s)}{suffix}"


def get_transposition_dir(pdir: Path, semitones: int, transpose_drums: bool = False) -> Path:
    return pdir / "transpositions" / transpose_dir_key(semitones, transpose_drums=transpose_drums)


def transpose_key_label(musical_key: Optional[str], semitones: int) -> Optional[str]:
    """Transpose a musical key string (e.g. 'G', 'F#m', 'Bb', 'Ebm') by semitones."""
    if not musical_key:
        return None
    cleaned = musical_key.strip()
    if not cleaned:
        return None
    is_minor = False
    root = cleaned
    if len(cleaned) >= 2 and cleaned[-1] == "m" and not cleaned.lower().endswith("maj"):
        is_minor = True
        root = cleaned[:-1].strip()
    elif cleaned.lower().endswith("min"):
        is_minor = True
        root = cleaned[:-3].strip()
    elif cleaned.lower().endswith("maj"):
        root = cleaned[:-3].strip()

    pc = _PC_MAP.get(root.upper())
    if pc is None:
        return cleaned
    prefer_flat = "b" in root and "#" not in root
    target_pc = (pc + int(semitones)) % 12
    name = _FLAT_PC[target_pc] if prefer_flat else _SHARP_PC[target_pc]
    return f"{name}m" if is_minor else name


def _rubberband_args_for_track(track_id: str, semitones: int) -> List[str]:
    args = ["-p", str(int(semitones))]
    # Formant preservation strictly on vocals; music (Simple VS) omits -F to avoid artifacts on drums+harmony
    if track_id == "vocals":
        args.append("-F")
    return args


def _swap_dir_atomic(src_dir: Path, dst_dir: Path) -> None:
    dst_dir.parent.mkdir(parents=True, exist_ok=True)
    backup = dst_dir.parent / f".old_{dst_dir.name}_{uuid.uuid4().hex[:8]}"
    if dst_dir.exists():
        os.replace(dst_dir, backup)
    try:
        os.replace(src_dir, dst_dir)
    except Exception:
        if backup.exists() and not dst_dir.exists():
            os.replace(backup, dst_dir)
        raise
    if backup.exists():
        shutil.rmtree(backup, ignore_errors=True)


def clear_project_transpositions(pdir: Path, project: ProjectMap) -> None:
    """Delete cached transposed stems when base stems change."""
    tdir = pdir / "transpositions"
    if tdir.exists():
        shutil.rmtree(tdir, ignore_errors=True)
    project.cached_transpositions = []
    project.transpose_semitones = 0


def _compute_base_stems_fingerprint(pdir: Path, project: ProjectMap, transpose_drums: bool) -> str:
    import hashlib
    h = hashlib.sha256()
    tracks_dir = pdir / "tracks"
    h.update(f"sr={int(project.sample_rate or 44100)}|n={int(project.total_num_samples or 0)}".encode("utf-8"))
    for tr in sorted(project.tracks, key=lambda t: t.id):
        if tr.id not in MUSICAL_TRACK_IDS:
            continue
        if tr.id == "drums" and not transpose_drums:
            continue
        wp = tracks_dir / tr.filename
        if wp.exists():
            st = wp.stat()
            h.update(f"|{tr.id}:{st.st_size}:{st.st_mtime_ns}".encode("utf-8"))
    return h.hexdigest()[:24]


def _verify_transposition_dir(
    pdir: Path,
    project: ProjectMap,
    semitones: int,
    transpose_drums: bool,
) -> bool:
    tdir = get_transposition_dir(pdir, semitones, transpose_drums=transpose_drums)
    if not tdir.exists():
        return False
    tracks_dir = pdir / "tracks"
    for tr in project.tracks:
        if tr.id not in MUSICAL_TRACK_IDS:
            continue
        if tr.id == "drums" and not transpose_drums:
            continue
        if (tracks_dir / tr.filename).exists():
            if not (tdir / f"{tr.id}.wav").exists():
                return False
    meta_path = tdir / "meta.json"
    if meta_path.exists():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            if not isinstance(meta, dict):
                return False
            exp_samples = meta.get("total_num_samples")
            if exp_samples is not None and int(project.total_num_samples or 0) > 0:
                if int(exp_samples) != int(project.total_num_samples):
                    return False
            exp_fp = meta.get("base_fingerprint")
            if exp_fp:
                if exp_fp != _compute_base_stems_fingerprint(pdir, project, transpose_drums):
                    return False
        except Exception:
            return False
    return True


def find_cached_transposition(
    project: ProjectMap,
    semitones: int,
    transpose_drums: bool,
    pdir: Optional[Path] = None,
) -> Optional[TranspositionCacheEntry]:
    for entry in project.cached_transpositions:
        if entry.semitones == semitones and bool(entry.transpose_drums) == bool(transpose_drums):
            if pdir is not None and not _verify_transposition_dir(pdir, project, semitones, transpose_drums):
                return None
            return entry
    return None


def resolve_track_wav_for_transpose(
    pdir: Path,
    project: ProjectMap,
    track_id: str,
    semitones: int,
    transpose_drums: bool = False,
) -> Path:
    """Resolve the WAV path for a track considering cached transposition and exempt tracks."""
    base_wav = pdir / "tracks" / f"{track_id}.wav"
    if semitones == 0 or track_id not in MUSICAL_TRACK_IDS:
        return base_wav
    if track_id == "drums" and not transpose_drums:
        return base_wav
    if find_cached_transposition(project, semitones, transpose_drums, pdir=pdir) is None:
        return base_wav
    t_wav = get_transposition_dir(pdir, semitones, transpose_drums=transpose_drums) / f"{track_id}.wav"
    if t_wav.exists():
        return t_wav
    return base_wav


def transpose_project_stems(
    pdir: Path,
    project: ProjectMap,
    semitones: int,
    transpose_drums: bool = False,
    cancel_event: Optional[threading.Event] = None,
    progress_cb: Optional[Callable[[float, str, str], None]] = None,
    process_cb: Optional[Callable[[Optional[subprocess.Popen[str]]], None]] = None,
) -> TranspositionCacheEntry:
    """
    Generate pitch-shifted musical stems into pdir/transpositions/<m|p><abs>[_d]/ via parallel
    rubberband -3 -p subprocesses. Preserves click/regencia/regencia_original and exempt drums.
    """
    s = int(semitones)
    if s not in SUPPORTED_SEMITONES:
        raise ValueError(f"Transposição inválida: {s}. Use entre -6 e +6 semitons.")
    if s == 0:
        raise ValueError("Transposição 0 semitons usa as faixas originais.")
    if not shutil.which("rubberband"):
        raise FileNotFoundError("Ferramenta de ajuste de tom indisponível neste computador.")

    sr = int(project.sample_rate or 44100)
    target_samples = int(project.total_num_samples or 0)
    tracks_dir = pdir / "tracks"

    eligible: List[Tuple[str, Path]] = []
    for tr in project.tracks:
        if tr.id not in MUSICAL_TRACK_IDS:
            continue
        if tr.id == "drums" and not transpose_drums:
            continue
        wp = tracks_dir / tr.filename
        if wp.exists():
            eligible.append((tr.id, wp))

    if not eligible:
        raise FileNotFoundError("Nenhuma faixa musical encontrada para ajustar o tom.")

    if progress_cb:
        label = f"+{s}" if s > 0 else str(s)
        progress_cb(8.0, f"Ajustando tom ({label} st)...", "Preparando faixas musicais...")

    active_procs_lock = threading.Lock()
    active_procs: Dict[int, subprocess.Popen[str]] = {}

    def _kill_all_active() -> None:
        with active_procs_lock:
            procs = list(active_procs.values())
        for p in procs:
            if p.poll() is None:
                try:
                    p.terminate()
                except Exception:
                    pass
        for p in procs:
            if p.poll() is None:
                try:
                    p.wait(timeout=1.5)
                except Exception:
                    try:
                        p.kill()
                    except Exception:
                        pass

    def _make_worker_proc_cb():
        def _cb(proc: Optional[subprocess.Popen[str]]) -> None:
            if proc is None:
                with active_procs_lock:
                    active_procs.pop(threading.get_ident(), None)
            else:
                with active_procs_lock:
                    active_procs[threading.get_ident()] = proc
            if process_cb is not None:
                process_cb(proc)
        return _cb

    def _process_one(tid: str, wav_path: Path) -> Tuple[str, np.ndarray]:
        if cancel_event is not None and cancel_event.is_set():
            raise SeparationCancelledError("Cancelado pelo usuário.")
        audio, _ = load_audio_stereo(wav_path, sr=sr)
        expected_len = target_samples if target_samples > 0 else audio.shape[1]
        args = _rubberband_args_for_track(tid, s)
        try:
            shifted = run_rubberband_cli(
                audio=audio,
                sr=sr,
                extra_args=args,
                target_samples=expected_len,
                cancel_event=cancel_event,
                process_cb=_make_worker_proc_cb(),
            )
        except RuntimeError as exc:
            if cancel_event is not None and cancel_event.is_set():
                raise SeparationCancelledError("Cancelado pelo usuário.") from exc
            raise
        return tid, shifted

    max_workers = max(1, min(4, os.cpu_count() or 2, len(eligible)))
    shifted_map: Dict[str, np.ndarray] = {}
    done_count = 0

    try:
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            futures = {pool.submit(_process_one, tid, wp): tid for tid, wp in eligible}
            for fut in as_completed(futures):
                if cancel_event is not None and cancel_event.is_set():
                    _kill_all_active()
                    raise SeparationCancelledError("Cancelado pelo usuário.")
                tid, buf = fut.result()
                shifted_map[tid] = buf
                done_count += 1
                if progress_cb:
                    pct = 10.0 + (72.0 * done_count / len(eligible))
                    progress_cb(pct, "Ajustando tom...", f"Faixa {done_count} de {len(eligible)} concluída.")
    except BaseException:
        _kill_all_active()
        raise

    if cancel_event is not None and cancel_event.is_set():
        raise SeparationCancelledError("Cancelado pelo usuário.")

    # Post-R3 linked peak limiting across the transposed musical stem set (ceiling=0.966)
    all_set_for_gain: Dict[str, np.ndarray] = dict(shifted_map)
    if not transpose_drums and (tracks_dir / "drums.wav").exists():
        drums_base, _ = load_audio_stereo(tracks_dir / "drums.wav", sr=sr)
        if target_samples > 0:
            drums_base = pad_or_trim(drums_base, target_samples)
        all_set_for_gain["drums"] = drums_base

    linked_gain, _ = compute_linked_gain(all_set_for_gain, ceiling=0.966, stem_keys=list(shifted_map.keys()))

    dkey = transpose_dir_key(s, transpose_drums=transpose_drums)
    target_dir = get_transposition_dir(pdir, s, transpose_drums=transpose_drums)
    staging_dir = pdir / "transpositions" / f".stage_{dkey}_{uuid.uuid4().hex[:8]}"
    staging_dir.mkdir(parents=True, exist_ok=True)

    try:
        saved_wavs: List[Path] = []
        for tid, buf in shifted_map.items():
            out_wav = staging_dir / f"{tid}.wav"
            final_len = target_samples if target_samples > 0 else buf.shape[1]
            aligned = pad_or_trim(buf, final_len)
            save_audio_wav(out_wav, aligned, sr=sr, bit_depth=24, peak_limit=False, gain_scale=linked_gain)
            saved_wavs.append(out_wav)

        # Include base drums.wav in loudness measurement when drums are exempt
        if not transpose_drums and (tracks_dir / "drums.wav").exists():
            saved_wavs.append(tracks_dir / "drums.wav")

        if progress_cb:
            progress_cb(88.0, "Ajustando tom...", "Medindo volume final do novo tom...")
        lufs, peak_db = measure_loudness_ebur128_files(saved_wavs)

        meta = {
            "semitones": s,
            "transpose_drums": bool(transpose_drums),
            "dir_key": dkey,
            "linked_gain": round(float(linked_gain), 6),
            "loudness_lufs": lufs,
            "true_peak_db": peak_db,
            "total_num_samples": int(project.total_num_samples or 0),
            "base_fingerprint": _compute_base_stems_fingerprint(pdir, project, transpose_drums),
        }
        meta_tmp = staging_dir / ".meta.json.tmp"
        with open(meta_tmp, "w", encoding="utf-8") as f:
            f.write(json.dumps(meta, indent=2))
            f.flush()
            os.fsync(f.fileno())
        os.replace(meta_tmp, staging_dir / "meta.json")

        _swap_dir_atomic(staging_dir, target_dir)
    except BaseException:
        if staging_dir.exists():
            shutil.rmtree(staging_dir, ignore_errors=True)
        raise

    entry = TranspositionCacheEntry(
        semitones=s,
        transpose_drums=bool(transpose_drums),
        dir_key=dkey,
        loudness_lufs=lufs,
        true_peak_db=peak_db,
    )
    if progress_cb:
        progress_cb(100.0, "Concluído", "Novo tom pronto para uso.")
    return entry
