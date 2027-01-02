from __future__ import annotations

import importlib.util
import json
import logging
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from collections import deque
from pathlib import Path
from typing import Dict, List, Optional

import librosa
import numpy as np
from scipy.signal import butter, sosfiltfilt

from ..audio_io import (
    compute_reconstruction_snr_db,
    load_audio_stereo,
    measure_alignment_lag,
    measure_alignment_lag_with_confidence,
    pad_or_trim,
    save_audio_wav,
    shift_audio_samples,
)
from ..models import SeparationEngine
from ..stems_catalog import CANONICAL_STEMS
from . import spec
from .spec import (
    BS_ROFORMER_6S_CONFIG,
    BS_ROFORMER_6S_MODEL,
    BS_ROFORMER_RESURRECTION_CONFIG,
    BS_ROFORMER_RESURRECTION_MODEL,
    FOUR_STEM_GUITAR_BAND_HZ,
    FOUR_STEM_PIANO_BAND_HZ,
    HTDEMUCS_FT_MODEL,
    HTDEMUCS_FT_SHARDS,
    LAG_CONFIDENCE_THRESHOLD,
    MAX_LAG_SAMPLES,
    PIPELINE_FINGERPRINT,
    BackendUnavailableError,
    JobMetaCb,
    LocalSubStageCb,
    ModelDownloadError,
    ProcessCb,
    ProgressCb,
    SeparationCancelledError,
    SeparationError,
    SeparationOOMError,
    SeparationRequest,
    SeparationResult,
    verify_model_sha256,
)

logger = logging.getLogger(__name__)

# Re-bind module reference so unit tests can monkeypatch local_backend.MODEL_SHA256 directly.
MODEL_SHA256: Dict[str, str] = spec.MODEL_SHA256

# Serialize local neural inference so a racing fallback never double-subscribes CPU/RAM.
local_neural_semaphore = threading.Semaphore(1)


def _acquire_local_neural_slot(cancel_event: Optional[threading.Event]) -> None:
    while True:
        _check_cancelled(cancel_event)
        if local_neural_semaphore.acquire(timeout=0.1):
            return


def _wrap_local_progress_cb(
    progress_cb: Optional[ProgressCb],
    local_sub_stage_cb: Optional[LocalSubStageCb],
) -> Optional[ProgressCb]:
    if progress_cb is None and local_sub_stage_cb is None:
        return None

    def _wrapped(pct: float, sub_stage: str, detail: str) -> None:
        if local_sub_stage_cb is not None:
            local_sub_stage_cb(sub_stage)
        if progress_cb is not None:
            progress_cb(pct, sub_stage, detail)

    return _wrapped


def _build_worker_pythonpath() -> str:
    engine_dir = str(Path(__file__).resolve().parent.parent.parent)
    existing_pp = os.environ.get("PYTHONPATH", "")
    if existing_pp:
        return f"{engine_dir}{os.pathsep}{existing_pp}"
    return engine_dir


def compute_bg_thread_cap() -> int:
    """Leave >=2 logical cores free for Web Audio, UI compositor, and FastAPI I/O on multi-core hosts."""
    env_override = os.environ.get("MAESTRO_BG_THREADS")
    if env_override:
        try:
            return max(1, int(env_override))
        except ValueError:
            pass
    cores = os.cpu_count() or 4
    return max(1, min(6, cores - 2)) if cores >= 4 else max(1, cores - 1)


def build_low_priority_env(threads: Optional[int] = None, extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    cap = threads if threads is not None else compute_bg_thread_cap()
    env = {
        **os.environ,
        "OMP_NUM_THREADS": str(cap),
        "MKL_NUM_THREADS": str(cap),
        "OPENBLAS_NUM_THREADS": str(cap),
        "NUMEXPR_NUM_THREADS": str(cap),
        "OMP_WAIT_POLICY": "PASSIVE",
        "KMP_BLOCKTIME": "0",
    }
    if extra:
        env.update(extra)
    return env


def apply_subprocess_low_priority(proc: subprocess.Popen[str]) -> None:
    """Best-effort OS priority lowering on a spawned worker subprocess (never on the main API server)."""
    if os.name == "posix":
        try:
            os.setpriority(os.PRIO_PROCESS, proc.pid, 15)
        except Exception:
            pass
        try:
            if sys.platform.startswith("linux"):
                subprocess.Popen(
                    ["ionice", "-c", "3", "-p", str(proc.pid)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
        except Exception:
            pass


def _popen_platform_kwargs() -> Dict[str, object]:
    if os.name == "nt":
        flags = getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0x00004000) | getattr(
            subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200
        )
        return {"creationflags": flags}
    return {"start_new_session": True}


def suspend_process_group(proc: subprocess.Popen[str]) -> bool:
    if proc.poll() is not None:
        return False
    if os.name == "posix":
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGSTOP)
            return True
        except Exception:
            return False
    try:
        import psutil  # type: ignore

        p = psutil.Process(proc.pid)
        for child in p.children(recursive=True):
            try:
                child.suspend()
            except Exception:
                pass
        p.suspend()
        return True
    except ImportError:
        logger.warning("psutil indisponível no ambiente não-POSIX; pausa automática de worker ignorada.")
        return False
    except Exception as exc:
        logger.warning("Falha ao suspender worker pid=%d: %s", proc.pid, exc)
        return False


def resume_process_group(proc: subprocess.Popen[str]) -> bool:
    if proc.poll() is not None:
        return False
    if os.name == "posix":
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGCONT)
            return True
        except Exception:
            return False
    try:
        import psutil  # type: ignore

        p = psutil.Process(proc.pid)
        p.resume()
        for child in p.children(recursive=True):
            try:
                child.resume()
            except Exception:
                pass
        return True
    except ImportError:
        logger.warning("psutil indisponível no ambiente não-POSIX; retomada automática de worker ignorada.")
        return False
    except Exception as exc:
        logger.warning("Falha ao retomar worker pid=%d: %s", proc.pid, exc)
        return False


def is_demucs_available() -> bool:
    return importlib.util.find_spec("demucs") is not None


def is_audio_separator_available() -> bool:
    return importlib.util.find_spec("audio_separator") is not None


def detect_compute_device() -> str:
    try:
        import torch

        if torch.cuda.is_available():
            return "cuda"
    except Exception:
        pass
    return "cpu"


def resolve_models_dir() -> Path:
    env = os.environ.get("MAESTRO_MODELS_DIR")
    if env:
        p = Path(env).expanduser()
    else:
        p = Path.home() / ".maestro_vs" / "models"
    p.mkdir(parents=True, exist_ok=True)
    return p


def resolve_required_model_files(model_filename: str) -> List[str]:
    """Return every required checkpoint, config YAML, and weight shard for a given model filename."""
    if model_filename == BS_ROFORMER_RESURRECTION_MODEL:
        return [BS_ROFORMER_RESURRECTION_MODEL, BS_ROFORMER_RESURRECTION_CONFIG]
    if model_filename == HTDEMUCS_FT_MODEL:
        return [HTDEMUCS_FT_MODEL, *HTDEMUCS_FT_SHARDS]
    if model_filename == BS_ROFORMER_6S_MODEL:
        return [BS_ROFORMER_6S_MODEL, BS_ROFORMER_6S_CONFIG]
    return [model_filename]


def resolve_required_model_files_for_engine(engine: SeparationEngine) -> List[str]:
    """Return the deduplicated list of required model artifacts for a SeparationEngine."""
    models: List[str]
    if engine == SeparationEngine.BS_ROFORMER_CASCADE:
        models = [BS_ROFORMER_RESURRECTION_MODEL, HTDEMUCS_FT_MODEL, BS_ROFORMER_6S_MODEL]
    elif engine == SeparationEngine.BS_ROFORMER_SW:
        models = [BS_ROFORMER_6S_MODEL]
    else:
        return []
    seen: set[str] = set()
    files: List[str] = []
    for m in models:
        for f in resolve_required_model_files(m):
            if f not in seen:
                seen.add(f)
                files.append(f)
    return files


def _min_valid_model_file_bytes(path: Path) -> int:
    suf = path.suffix.lower()
    if suf == ".ckpt":
        return 50_000_000
    if suf == ".th":
        return 20_000_000
    if suf in (".yaml", ".yml"):
        return 16
    return 1_000_000


def is_model_file_valid(path: Path, expected_sha256: Optional[str] = None) -> bool:
    """Validate artifact existence, minimum byte size, and pinned SHA-256 digest.

    Corrupt files that fail SHA-256 verification are logged and evicted from disk.
    """
    if not path.is_file():
        return False
    try:
        size = path.stat().st_size
    except OSError:
        return False
    if size < _min_valid_model_file_bytes(path):
        return False
    ok, actual, expected = verify_model_sha256(
        path,
        expected_sha256=expected_sha256,
        sha256_map=MODEL_SHA256,
    )
    if not ok:
        logger.warning(
            "model_cache_corrupt path=%s expected=%s actual=%s — evicting",
            path,
            expected,
            actual,
        )
        try:
            path.unlink(missing_ok=True)
        except OSError as exc:
            logger.warning("Failed to evict corrupt model file %s: %s", path, exc)
        return False
    return True


def is_model_cached(model_filename: str, models_dir: Optional[Path] = None) -> bool:
    mdir = models_dir or resolve_models_dir()
    return all(is_model_file_valid(mdir / fname) for fname in resolve_required_model_files(model_filename))


def is_engine_cached(engine: SeparationEngine, models_dir: Optional[Path] = None) -> bool:
    req = resolve_required_model_files_for_engine(engine)
    if not req:
        return True
    mdir = models_dir or resolve_models_dir()
    return all(is_model_file_valid(mdir / fname) for fname in req)


def get_cached_roformer_models(models_dir: Optional[Path] = None) -> List[str]:
    mdir = models_dir or resolve_models_dir()
    cached: List[str] = []
    for fname in (BS_ROFORMER_RESURRECTION_MODEL, HTDEMUCS_FT_MODEL, BS_ROFORMER_6S_MODEL):
        if is_model_cached(fname, mdir):
            cached.append(fname)
    return cached


def get_backend_capabilities() -> dict:
    mdir = resolve_models_dir()
    return {
        "audio_separator_available": is_audio_separator_available(),
        "demucs_available": is_demucs_available(),
        "device": detect_compute_device(),
        "models_dir": str(mdir),
        "cached_models": get_cached_roformer_models(mdir),
        "cached_ready_engines": {
            SeparationEngine.BS_ROFORMER_CASCADE.value: is_engine_cached(SeparationEngine.BS_ROFORMER_CASCADE, mdir),
            SeparationEngine.BS_ROFORMER_SW.value: is_engine_cached(SeparationEngine.BS_ROFORMER_SW, mdir),
        },
        "active_backend": "local",
    }


def _match_stem_key(filepath: Path) -> Optional[str]:
    """Extract canonical stem label from audio-separator output filenames like 'song_(Vocals)_model.wav'."""
    name = filepath.stem.lower()
    m = re.findall(r"\(([^)]+)\)", name)
    for token in reversed(m):
        t = token.strip().lower()
        if t in ("vocals", "vocal"):
            return "vocals"
        if t in ("instrumental", "no_vocals", "accompaniment"):
            return "instrumental"
        if t in ("drums", "drum"):
            return "drums"
        if t == "bass":
            return "bass"
        if t in ("guitar", "guitars"):
            return "guitar"
        if t in ("piano", "keys"):
            return "piano"
        if t in ("other", "others"):
            return "other"
    for k in ("vocals", "instrumental", "drums", "bass", "guitar", "piano", "other"):
        if re.search(rf"(^|[_\-\s]){k}($|[_\-\s])", name):
            return k
    return None


def _bandpass(audio: np.ndarray, sr: int, low: Optional[float], high: Optional[float], order: int = 4) -> np.ndarray:
    nyq = 0.5 * sr
    if low is not None and high is not None:
        sos = butter(order, [max(10.0, low) / nyq, min(nyq - 50.0, high) / nyq], btype="bandpass", output="sos")
    elif low is not None:
        sos = butter(order, max(10.0, low) / nyq, btype="highpass", output="sos")
    elif high is not None:
        sos = butter(order, min(nyq - 50.0, high) / nyq, btype="lowpass", output="sos")
    else:
        return audio.copy()
    return sosfiltfilt(sos, audio, axis=-1).astype(np.float32)


def _check_cancelled(cancel_event: Optional[threading.Event]) -> None:
    if cancel_event is not None and cancel_event.is_set():
        raise SeparationCancelledError("Separação cancelada pelo usuário.")


def _terminate_process_group(proc: subprocess.Popen[str]) -> None:
    if proc.poll() is not None:
        return
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=4.0,
            )
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        return
    try:
        pgid = os.getpgid(proc.pid)
        os.killpg(pgid, signal.SIGTERM)
        # Always send SIGCONT immediately after SIGTERM so Linux delivers it to SIGSTOP-ed workers
        os.killpg(pgid, signal.SIGCONT)
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass
    try:
        proc.wait(timeout=4.0)
    except subprocess.TimeoutExpired:
        try:
            pgid = os.getpgid(proc.pid)
            os.killpg(pgid, signal.SIGKILL)
            os.killpg(pgid, signal.SIGCONT)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        proc.wait(timeout=2.0)


def prefetch_model_if_needed(
    model_name: str,
    models_dir: Path,
    stage_pct: float,
    stage_label: str,
    progress_cb: Optional[ProgressCb] = None,
    cancel_event: Optional[threading.Event] = None,
) -> None:
    """Download and verify required model artifacts without registering the worker as 'separating'."""
    _check_cancelled(cancel_event)
    if is_model_cached(model_name, models_dir):
        return

    if progress_cb:
        progress_cb(stage_pct, "downloading_model", f"{stage_label}: preparando recursos...")

    threads = compute_bg_thread_cap()
    cmd = [
        sys.executable, "-m", "maestro_engine.separation_worker",
        "--model", model_name,
        "--models-dir", str(models_dir),
        "--threads", str(threads),
        "--prefetch-only",
    ]
    env = build_low_priority_env(threads=threads, extra={"PYTHONPATH": _build_worker_pythonpath()})
    logger.info("Prefetching model artifacts: model=%s models_dir=%s", model_name, models_dir)
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
        env=env,
        **_popen_platform_kwargs(),
    )
    apply_subprocess_low_priority(proc)

    worker_error: Optional[tuple[str, str]] = None
    stderr_lines: deque[str] = deque(maxlen=40)

    def _drain_stderr() -> None:
        if proc.stderr is None:
            return
        try:
            for raw_err in proc.stderr:
                clean = raw_err.strip()
                if clean:
                    stderr_lines.append(clean)
        except Exception:
            pass

    def _cancel_watcher() -> None:
        if cancel_event is None:
            return
        while proc.poll() is None:
            if cancel_event.is_set():
                _terminate_process_group(proc)
                return
            time.sleep(0.25)

    t_err = threading.Thread(target=_drain_stderr, daemon=True)
    t_err.start()
    t_watch = threading.Thread(target=_cancel_watcher, daemon=True)
    t_watch.start()

    try:
        assert proc.stdout is not None
        for line in proc.stdout:
            _check_cancelled(cancel_event)
            raw = line.strip()
            if not raw:
                continue
            try:
                evt = json.loads(raw)
            except json.JSONDecodeError:
                continue
            etype = evt.get("event")
            if etype == "stage" and progress_cb:
                progress_cb(stage_pct, "downloading_model", f"{stage_label}: {evt.get('detail', 'preparando recursos...')}")
            elif etype == "error":
                worker_error = (str(evt.get("code", "download_error")), str(evt.get("message", "Erro no download")))
        rc = proc.wait()
        t_err.join(timeout=3.0)
        stderr_tail = "\n".join(stderr_lines)[-1200:]
    finally:
        _terminate_process_group(proc)

    _check_cancelled(cancel_event)
    if rc != 0 or worker_error is not None:
        code, msg = worker_error or ("download_error", stderr_tail.strip() or f"Prefetch retornou código {rc}")
        if code == "backend_unavailable":
            raise BackendUnavailableError(msg)
        raise ModelDownloadError(
            f"Falha ao baixar o modelo {model_name}. Verifique sua conexão com a internet para o cache inicial em {models_dir}. Detalhe: {msg}"
        )


def _run_audio_separator_stage(
    input_wav: Path,
    output_dir: Path,
    model_name: str,
    models_dir: Path,
    sr: int,
    stage_pct_start: float,
    stage_pct_end: float,
    stage_label: str,
    progress_cb: Optional[ProgressCb] = None,
    cancel_event: Optional[threading.Event] = None,
    process_cb: Optional[ProcessCb] = None,
    total_bars: int = 1,
) -> Dict[str, Path]:
    threads = compute_bg_thread_cap()
    total_bars = max(1, int(total_bars))
    cmd = [
        sys.executable, "-m", "maestro_engine.separation_worker",
        "--input", str(input_wav),
        "--output-dir", str(output_dir),
        "--model", model_name,
        "--models-dir", str(models_dir),
        "--threads", str(threads),
        "--sample-rate", str(sr),
    ]
    env = build_low_priority_env(threads=threads, extra={"PYTHONPATH": _build_worker_pythonpath()})

    logger.info("Starting audio-separator worker: model=%s threads=%d input=%s", model_name, threads, input_wav)
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
        env=env,
        **_popen_platform_kwargs(),
    )
    apply_subprocess_low_priority(proc)
    if process_cb is not None:
        process_cb(proc)

    output_files: List[str] = []
    worker_error: Optional[tuple[str, str]] = None
    stderr_lines: deque[str] = deque(maxlen=40)
    ansi_re = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
    tqdm_pct_re = re.compile(r"(\d{1,3})%\|")
    span = max(0.01, stage_pct_end - stage_pct_start)
    last_emit_pct = -1
    last_emit_ts = 0.0
    bar_idx = 0
    prev_raw_pct = -1
    max_mapped = stage_pct_start

    def _drain_stderr() -> None:
        nonlocal last_emit_pct, last_emit_ts, bar_idx, prev_raw_pct, max_mapped
        if proc.stderr is None:
            return
        try:
            for raw_err in proc.stderr:
                clean = ansi_re.sub("", raw_err).strip()
                if not clean:
                    continue
                stderr_lines.append(clean)
                m = tqdm_pct_re.search(clean)
                if m and progress_cb is not None:
                    raw_pct = max(0, min(100, int(m.group(1))))
                    is_dl_bar = any(u in clean for u in ("MiB/s", "KiB/s", "MB/s", "KB/s", "B/s"))
                    if not is_dl_bar:
                        if prev_raw_pct >= 0 and raw_pct < prev_raw_pct - 20:
                            bar_idx = min(bar_idx + 1, total_bars - 1)
                        prev_raw_pct = raw_pct
                    now = time.monotonic()
                    if raw_pct != last_emit_pct and (raw_pct == 100 or raw_pct >= last_emit_pct + 1 or (now - last_emit_ts) >= 1.0 or raw_pct < last_emit_pct):
                        last_emit_pct = raw_pct
                        last_emit_ts = now
                        overall_frac = (bar_idx + (raw_pct / 100.0)) / float(total_bars)
                        candidate = stage_pct_start + (0.12 + 0.85 * overall_frac) * span
                        if is_dl_bar:
                            mapped = max(max_mapped, stage_pct_start + 0.08 * span)
                            sub = "downloading_model"
                            msg = f"{stage_label}: download {clean[:140]}"
                        else:
                            mapped = max(max_mapped, candidate)
                            max_mapped = mapped
                            sub = "separating"
                            msg = f"{stage_label}: {clean[:140]}"
                        progress_cb(mapped, sub, msg)
        except Exception as exc:
            logger.debug("stderr drain exited: %s", exc)

    def _cancel_watcher() -> None:
        if cancel_event is None:
            return
        while proc.poll() is None:
            if cancel_event.is_set():
                logger.info("Cancel requested; terminating worker pid=%d", proc.pid)
                _terminate_process_group(proc)
                return
            time.sleep(0.25)

    stderr_thread = threading.Thread(target=_drain_stderr, daemon=True)
    stderr_thread.start()
    watcher = threading.Thread(target=_cancel_watcher, daemon=True)
    watcher.start()

    try:
        assert proc.stdout is not None
        for line in proc.stdout:
            _check_cancelled(cancel_event)
            raw = line.strip()
            if not raw:
                continue
            try:
                evt = json.loads(raw)
            except json.JSONDecodeError:
                logger.debug("[worker] %s", raw)
                continue

            etype = evt.get("event")
            if etype == "stage":
                sub = str(evt.get("sub_stage", "separating"))
                detail = str(evt.get("detail", stage_label))
                if progress_cb:
                    pct = stage_pct_start + (0.08 if sub == "downloading_model" else 0.12) * span
                    if last_emit_pct < 0 or sub == "downloading_model":
                        progress_cb(pct, sub, f"{stage_label}: {detail}")
            elif etype == "done":
                output_files = [str(f) for f in (evt.get("files") or [])]
            elif etype == "error":
                worker_error = (str(evt.get("code", "runtime_error")), str(evt.get("message", "Erro desconhecido")))

        rc = proc.wait()
        stderr_thread.join(timeout=3.0)
        stderr_tail = "\n".join(stderr_lines)[-1200:]
    finally:
        if process_cb is not None:
            process_cb(None)
        _terminate_process_group(proc)

    _check_cancelled(cancel_event)

    if rc != 0 or worker_error is not None:
        code, msg = worker_error or ("runtime_error", stderr_tail.strip() or f"Worker retornou código {rc}")
        logger.error("audio-separator stage failed: model=%s rc=%d code=%s msg=%s stderr=%s", model_name, rc, code, msg, stderr_tail)
        if code == "backend_unavailable":
            raise BackendUnavailableError(msg)
        if code == "download_error":
            raise ModelDownloadError(
                f"Falha ao baixar o modelo {model_name}. Verifique sua conexão com a internet para o cache inicial em {models_dir}. Detalhe: {msg}"
            )
        if code == "oom" or rc in (-9, 137):
            raise SeparationOOMError(
                f"Memória RAM insuficiente ao executar {model_name}. Feche outros programas ou selecione um perfil mais leve (ex.: Demucs ou DSP Rápido)."
            )
        raise SeparationError(f"Falha na separação com {model_name}: {msg}")

    mapped: Dict[str, Path] = {}
    for f in output_files:
        p = Path(f)
        if not p.exists():
            continue
        k = _match_stem_key(p)
        if k:
            mapped[k] = p
    if not mapped:
        for p in output_dir.glob("*.wav"):
            k = _match_stem_key(p)
            if k:
                mapped[k] = p
    return mapped


class LocalAudioSeparatorBackend:
    backend_id = "local"

    def separate(
        self,
        request: SeparationRequest,
        progress_cb: Optional[ProgressCb] = None,
        cancel_event: Optional[threading.Event] = None,
        process_cb: Optional[ProcessCb] = None,
        local_sub_stage_cb: Optional[LocalSubStageCb] = None,
        job_meta_cb: Optional[JobMetaCb] = None,
    ) -> SeparationResult:
        if not is_audio_separator_available():
            raise BackendUnavailableError(
                "Pacote 'audio-separator' não está instalado no ambiente Python."
            )

        _acquire_local_neural_slot(cancel_event)
        try:
            return self._separate_locked(
                request=request,
                progress_cb=_wrap_local_progress_cb(progress_cb, local_sub_stage_cb),
                cancel_event=cancel_event,
                process_cb=process_cb,
                job_meta_cb=job_meta_cb,
            )
        finally:
            local_neural_semaphore.release()

    def _separate_locked(
        self,
        request: SeparationRequest,
        progress_cb: Optional[ProgressCb],
        cancel_event: Optional[threading.Event],
        process_cb: Optional[ProcessCb],
        job_meta_cb: Optional[JobMetaCb],
    ) -> SeparationResult:
        t0 = time.monotonic()
        sr = request.sample_rate
        target_len = request.target_samples
        models_dir = resolve_models_dir()
        device = detect_compute_device()
        if job_meta_cb is not None:
            job_meta_cb({"execution_mode": "local", "device": device})
        full_audio, _ = load_audio_stereo(request.canonical_wav_path, sr=sr)
        full_audio = pad_or_trim(full_audio, target_len)

        if request.engine == SeparationEngine.BS_ROFORMER_CASCADE:
            owns_temp = request.work_dir is None
            if request.work_dir is not None:
                work_root = request.work_dir / f"sep_work_{uuid.uuid4().hex[:8]}"
                work_root.mkdir(parents=True, exist_ok=True)
            else:
                work_root = Path(tempfile.mkdtemp(prefix="maestro_roformer_"))

            warnings: List[str] = []
            try:
                # Non-SIGSTOP-able prefetch of all 3 stages before compute workers launch
                for idx, model_name in enumerate(
                    (BS_ROFORMER_RESURRECTION_MODEL, HTDEMUCS_FT_MODEL, BS_ROFORMER_6S_MODEL),
                    start=1,
                ):
                    prefetch_model_if_needed(
                        model_name=model_name,
                        models_dir=models_dir,
                        stage_pct=0.01,
                        stage_label=f"Separando instrumentos (etapa {idx} de 3)",
                        progress_cb=progress_cb,
                        cancel_event=cancel_event,
                    )

                stage1_dir = work_root / "stage1"
                stage2_dir = work_root / "stage2"
                stage3_dir = work_root / "stage3"
                stage1_dir.mkdir(parents=True, exist_ok=True)

                # Stage 1: BS-Roformer Resurrection (Vocals / Instrumental)
                s1_files = _run_audio_separator_stage(
                    input_wav=request.canonical_wav_path,
                    output_dir=stage1_dir,
                    model_name=BS_ROFORMER_RESURRECTION_MODEL,
                    models_dir=models_dir,
                    sr=sr,
                    stage_pct_start=0.02,
                    stage_pct_end=0.34,
                    stage_label="Separando instrumentos (etapa 1 de 3)",
                    progress_cb=progress_cb,
                    cancel_event=cancel_event,
                    process_cb=process_cb,
                    total_bars=1,
                )
                if "vocals" not in s1_files or "instrumental" not in s1_files:
                    raise SeparationError(f"Etapa 1 não retornou 'vocals' e 'instrumental': {list(s1_files.keys())}")

                vocals_raw, _ = load_audio_stereo(s1_files["vocals"], sr=sr)
                inst_raw, _ = load_audio_stereo(s1_files["instrumental"], sr=sr)
                vocals_raw = pad_or_trim(vocals_raw, target_len)
                inst_raw = pad_or_trim(inst_raw, target_len)

                lag1, conf1 = measure_alignment_lag_with_confidence(
                    full_audio, vocals_raw + inst_raw, max_lag_samples=MAX_LAG_SAMPLES, sr=sr
                )
                if conf1 >= LAG_CONFIDENCE_THRESHOLD:
                    if lag1 != 0:
                        logger.warning("Correcting stage-1 alignment lag of %d samples (conf=%.3f)", lag1, conf1)
                        vocals_raw = shift_audio_samples(vocals_raw, lag1)
                        inst_raw = shift_audio_samples(inst_raw, lag1)
                else:
                    warnings.append(f"Alinhamento da etapa 1 com baixa confiança (r={conf1:.3f}); ajuste ignorado.")
                    lag1 = 0
                pre_snr_s1 = compute_reconstruction_snr_db(full_audio, vocals_raw + inst_raw)

                # Delete Stage-1 outputs before launching Stage 2
                shutil.rmtree(stage1_dir, ignore_errors=True)
                _check_cancelled(cancel_event)

                stage2_in = work_root / "_stage2_in_inst.wav"
                save_audio_wav(stage2_in, inst_raw, sr=sr, bit_depth=32, peak_limit=False)
                stage2_dir.mkdir(parents=True, exist_ok=True)

                # Stage 2: htdemucs_ft.yaml (4-model bag -> drums, bass, other, residual vocals)
                s2_files = _run_audio_separator_stage(
                    input_wav=stage2_in,
                    output_dir=stage2_dir,
                    model_name=HTDEMUCS_FT_MODEL,
                    models_dir=models_dir,
                    sr=sr,
                    stage_pct_start=0.34,
                    stage_pct_end=0.67,
                    stage_label="Separando instrumentos (etapa 2 de 3)",
                    progress_cb=progress_cb,
                    cancel_event=cancel_event,
                    process_cb=process_cb,
                    total_bars=4,
                )
                s2_loaded: Dict[str, np.ndarray] = {}
                for k in ("drums", "bass", "other", "vocals"):
                    if k in s2_files:
                        arr, _ = load_audio_stereo(s2_files[k], sr=sr)
                        s2_loaded[k] = pad_or_trim(arr, target_len).astype(np.float32)
                    else:
                        s2_loaded[k] = np.zeros((2, target_len), dtype=np.float32)

                s2_sum = (
                    s2_loaded["drums"] + s2_loaded["bass"] + s2_loaded["other"] + s2_loaded["vocals"]
                )
                lag2, conf2 = measure_alignment_lag_with_confidence(
                    inst_raw, s2_sum, max_lag_samples=MAX_LAG_SAMPLES, sr=sr
                )
                if conf2 >= LAG_CONFIDENCE_THRESHOLD:
                    if lag2 != 0:
                        logger.warning("Correcting stage-2 alignment lag of %d samples (conf=%.3f)", lag2, conf2)
                        for k in s2_loaded:
                            s2_loaded[k] = shift_audio_samples(s2_loaded[k], lag2)
                else:
                    warnings.append(f"Alinhamento da etapa 2 com baixa confiança (r={conf2:.3f}); ajuste ignorado.")
                    lag2 = 0
                pre_snr_s2 = compute_reconstruction_snr_db(
                    inst_raw,
                    s2_loaded["drums"] + s2_loaded["bass"] + s2_loaded["other"] + s2_loaded["vocals"],
                )

                # Harmonic bed absorbs any residual stage-2 vocals
                harmonic_bed = (
                    inst_raw.astype(np.float64)
                    - s2_loaded["drums"].astype(np.float64)
                    - s2_loaded["bass"].astype(np.float64)
                ).astype(np.float32)

                # Delete Stage-2 outputs before launching Stage 3
                shutil.rmtree(stage2_dir, ignore_errors=True)
                stage2_in.unlink(missing_ok=True)
                _check_cancelled(cancel_event)

                stage3_in = work_root / "_stage3_in_bed.wav"
                save_audio_wav(stage3_in, harmonic_bed, sr=sr, bit_depth=32, peak_limit=False)
                stage3_dir.mkdir(parents=True, exist_ok=True)

                # Stage 3: BS-Roformer-SW on harmonic_bed -> guitar, piano, conserved other
                s3_files = _run_audio_separator_stage(
                    input_wav=stage3_in,
                    output_dir=stage3_dir,
                    model_name=BS_ROFORMER_6S_MODEL,
                    models_dir=models_dir,
                    sr=sr,
                    stage_pct_start=0.67,
                    stage_pct_end=0.98,
                    stage_label="Separando instrumentos (etapa 3 de 3)",
                    progress_cb=progress_cb,
                    cancel_event=cancel_event,
                    process_cb=process_cb,
                    total_bars=1,
                )
                sw_all: Dict[str, np.ndarray] = {}
                for k in CANONICAL_STEMS:
                    if k in s3_files:
                        arr, _ = load_audio_stereo(s3_files[k], sr=sr)
                        sw_all[k] = pad_or_trim(arr, target_len).astype(np.float32)
                    else:
                        sw_all[k] = np.zeros((2, target_len), dtype=np.float32)

                s3_sum = sum(sw_all[k] for k in CANONICAL_STEMS)
                lag3, conf3 = measure_alignment_lag_with_confidence(
                    harmonic_bed, s3_sum, max_lag_samples=MAX_LAG_SAMPLES, sr=sr
                )
                if conf3 >= LAG_CONFIDENCE_THRESHOLD:
                    if lag3 != 0:
                        logger.warning("Correcting stage-3 alignment lag of %d samples (conf=%.3f)", lag3, conf3)
                        for k in CANONICAL_STEMS:
                            sw_all[k] = shift_audio_samples(sw_all[k], lag3)
                    pre_snr_s3 = compute_reconstruction_snr_db(
                        harmonic_bed, sum(sw_all[k] for k in CANONICAL_STEMS)
                    )
                    other_stem = (
                        harmonic_bed.astype(np.float64)
                        - sw_all["guitar"].astype(np.float64)
                        - sw_all["piano"].astype(np.float64)
                    ).astype(np.float32)
                    residual_policy = "harmonic_bed_3stage_ft"
                else:
                    lag3 = 0
                    pre_snr_s3 = compute_reconstruction_snr_db(harmonic_bed, s3_sum)
                    other_stem = sw_all["other"]
                    residual_policy = "direct_sw_low_conf_fallback"
                    warnings.append(
                        f"Alinhamento da etapa 3 com baixa confiança (r={conf3:.3f}); usado fallback direto."
                    )

                # Non-tautological pre-residual SNR comparing harmonic_bed vs direct SW harmonic stems
                bed_snr = compute_reconstruction_snr_db(
                    harmonic_bed, sw_all["guitar"] + sw_all["piano"] + sw_all["other"]
                )

                stems: Dict[str, np.ndarray] = {
                    "vocals": vocals_raw.astype(np.float32),
                    "drums": s2_loaded["drums"].astype(np.float32),
                    "bass": s2_loaded["bass"].astype(np.float32),
                    "guitar": sw_all["guitar"].astype(np.float32),
                    "piano": sw_all["piano"].astype(np.float32),
                    "other": other_stem,
                }

                # Clean Stage-3 artifacts
                shutil.rmtree(stage3_dir, ignore_errors=True)
                stage3_in.unlink(missing_ok=True)
                _check_cancelled(cancel_event)

                if progress_cb:
                    progress_cb(1.0, "separating", "Separação em 3 estágios concluída.")

                return SeparationResult(
                    stems=stems,
                    engine_used=SeparationEngine.BS_ROFORMER_CASCADE.value,
                    backend_id=self.backend_id,
                    models_used=[BS_ROFORMER_RESURRECTION_MODEL, HTDEMUCS_FT_MODEL, BS_ROFORMER_6S_MODEL],
                    device=device,
                    residual_policy=residual_policy,
                    harmonic_bed_snr_db=bed_snr,
                    alignment_lag_samples=lag1,
                    separate_sec=round(time.monotonic() - t0, 2),
                    stage_alignment_lags_samples={"stage1": lag1, "stage2": lag2, "stage3": lag3},
                    stage_lag_confidences={"stage1": conf1, "stage2": conf2, "stage3": conf3},
                    stage_pre_residual_snr_db={"stage1": pre_snr_s1, "stage2": pre_snr_s2, "stage3": pre_snr_s3},
                    warnings=warnings,
                    pipeline_fingerprint=PIPELINE_FINGERPRINT,
                )
            finally:
                if owns_temp or work_root.exists():
                    shutil.rmtree(work_root, ignore_errors=True)

        # Single-pass BS-RoFormer-SW (6 stems)
        if request.work_dir is not None:
            work_root_sw = request.work_dir / f"sep_sw_{uuid.uuid4().hex[:8]}"
            work_root_sw.mkdir(parents=True, exist_ok=True)
        else:
            work_root_sw = Path(tempfile.mkdtemp(prefix="maestro_roformer_sw_"))
        warnings_sw: List[str] = []
        try:
            prefetch_model_if_needed(
                model_name=BS_ROFORMER_6S_MODEL,
                models_dir=models_dir,
                stage_pct=0.02,
                stage_label="Separação 6 Stems (BS-Roformer-SW)",
                progress_cb=progress_cb,
                cancel_event=cancel_event,
            )
            out_dir = work_root_sw / "out"
            out_dir.mkdir(parents=True, exist_ok=True)
            s_files = _run_audio_separator_stage(
                input_wav=request.canonical_wav_path,
                output_dir=out_dir,
                model_name=BS_ROFORMER_6S_MODEL,
                models_dir=models_dir,
                sr=sr,
                stage_pct_start=0.05,
                stage_pct_end=0.95,
                stage_label="Separação 6 Stems (BS-Roformer-SW)",
                progress_cb=progress_cb,
                cancel_event=cancel_event,
                process_cb=process_cb,
                total_bars=1,
            )
            stems = {}
            for k in CANONICAL_STEMS:
                if k in s_files:
                    arr, _ = load_audio_stereo(s_files[k], sr=sr)
                    stems[k] = pad_or_trim(arr, target_len).astype(np.float32)
                else:
                    stems[k] = np.zeros((2, target_len), dtype=np.float32)

            recon_sum = sum(stems[k] for k in CANONICAL_STEMS)
            lag, conf = measure_alignment_lag_with_confidence(
                full_audio, recon_sum, max_lag_samples=MAX_LAG_SAMPLES, sr=sr
            )
            if conf >= LAG_CONFIDENCE_THRESHOLD:
                if lag != 0:
                    logger.warning("Correcting BS-RoFormer-SW alignment lag of %d samples (conf=%.3f)", lag, conf)
                    for k in CANONICAL_STEMS:
                        stems[k] = shift_audio_samples(stems[k], lag)
            else:
                warnings_sw.append(f"Alinhamento BS-RoFormer-SW com baixa confiança (r={conf:.3f}); ajuste ignorado.")
                lag = 0

            # Non-tautological reconstruction SNR comparing full_audio vs sum of all 6 SW stems
            bed_snr = compute_reconstruction_snr_db(full_audio, sum(stems[k] for k in CANONICAL_STEMS))

            if progress_cb:
                progress_cb(1.0, "separating", "Separação BS-RoFormer-SW concluída.")

            return SeparationResult(
                stems=stems,
                engine_used=SeparationEngine.BS_ROFORMER_SW.value,
                backend_id=self.backend_id,
                models_used=[BS_ROFORMER_6S_MODEL],
                device=device,
                residual_policy="direct_sw",
                harmonic_bed_snr_db=bed_snr,
                alignment_lag_samples=lag,
                separate_sec=round(time.monotonic() - t0, 2),
                stage_alignment_lags_samples={"stage1": lag},
                stage_lag_confidences={"stage1": conf},
                stage_pre_residual_snr_db={"stage1": bed_snr},
                warnings=warnings_sw,
                pipeline_fingerprint=PIPELINE_FINGERPRINT,
            )
        finally:
            shutil.rmtree(work_root_sw, ignore_errors=True)


class LocalDemucsBackend:
    backend_id = "local"

    def separate(
        self,
        request: SeparationRequest,
        progress_cb: Optional[ProgressCb] = None,
        cancel_event: Optional[threading.Event] = None,
        process_cb: Optional[ProcessCb] = None,
        local_sub_stage_cb: Optional[LocalSubStageCb] = None,
        job_meta_cb: Optional[JobMetaCb] = None,
    ) -> SeparationResult:
        if not is_demucs_available():
            raise BackendUnavailableError("Demucs não está instalado no ambiente Python.")

        _acquire_local_neural_slot(cancel_event)
        try:
            return self._separate_locked(
                request=request,
                progress_cb=_wrap_local_progress_cb(progress_cb, local_sub_stage_cb),
                cancel_event=cancel_event,
                process_cb=process_cb,
                job_meta_cb=job_meta_cb,
            )
        finally:
            local_neural_semaphore.release()

    def _separate_locked(
        self,
        request: SeparationRequest,
        progress_cb: Optional[ProgressCb],
        cancel_event: Optional[threading.Event],
        process_cb: Optional[ProcessCb],
        job_meta_cb: Optional[JobMetaCb],
    ) -> SeparationResult:
        t0 = time.monotonic()
        model_name = request.engine.value
        sr = request.sample_rate
        target_len = request.target_samples
        device = detect_compute_device()
        if job_meta_cb is not None:
            job_meta_cb({"execution_mode": "local", "device": device})
        full_audio, _ = load_audio_stereo(request.canonical_wav_path, sr=sr)
        full_audio = pad_or_trim(full_audio, target_len)

        if progress_cb:
            progress_cb(0.10, "separating", f"Executando Demucs ({model_name}, {device.upper()})...")

        with tempfile.TemporaryDirectory(prefix="maestro_demucs_") as tmpdir:
            tmp_path = Path(tmpdir)
            threads = compute_bg_thread_cap()
            env = build_low_priority_env(threads=threads)
            cmd = [
                sys.executable, "-m", "demucs",
                "-n", model_name,
                "-j", str(threads),
                "-o", str(tmp_path),
                "--float32",
                str(request.canonical_wav_path),
            ]
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
                **_popen_platform_kwargs(),
            )
            apply_subprocess_low_priority(proc)
            if process_cb is not None:
                process_cb(proc)
            try:
                while proc.poll() is None:
                    if cancel_event is not None and cancel_event.is_set():
                        _terminate_process_group(proc)
                        raise SeparationCancelledError("Separação Demucs cancelada pelo usuário.")
                    time.sleep(0.25)
                stderr_tail = proc.stderr.read()[-800:] if proc.stderr is not None else ""
                rc = proc.wait()
            finally:
                if process_cb is not None:
                    process_cb(None)
                _terminate_process_group(proc)

            if rc != 0:
                raise SeparationError(f"Falha no Demucs ({model_name}): {stderr_tail}")

            if progress_cb:
                progress_cb(0.85, "separating", "Carregando stems separados pelo Demucs...")

            model_dir = tmp_path / model_name
            subdirs = [d for d in model_dir.iterdir() if d.is_dir()]
            if not subdirs:
                raise SeparationError("Demucs não produziu arquivos de saída.")
            track_dir = subdirs[0]

            stems: Dict[str, np.ndarray] = {}
            for stem_file in track_dir.glob("*.wav"):
                key = stem_file.stem.lower()
                arr, _ = load_audio_stereo(stem_file, sr=sr)
                stems[key] = pad_or_trim(arr, target_len).astype(np.float32)

            if model_name != "htdemucs_6s" and "other" in stems:
                other_full = stems["other"]
                stems.setdefault("piano", _bandpass(other_full, sr, FOUR_STEM_PIANO_BAND_HZ[0], FOUR_STEM_PIANO_BAND_HZ[1], order=4))
                stems.setdefault("guitar", _bandpass(other_full, sr, FOUR_STEM_GUITAR_BAND_HZ[0], FOUR_STEM_GUITAR_BAND_HZ[1], order=4))
                stems["other"] = (other_full - stems["piano"] - stems["guitar"]).astype(np.float32)

            for key in CANONICAL_STEMS:
                if key not in stems:
                    stems[key] = np.zeros((2, target_len), dtype=np.float32)

            recon_sum = sum(stems[k] for k in CANONICAL_STEMS)
            lag = measure_alignment_lag(full_audio, recon_sum, max_lag_samples=MAX_LAG_SAMPLES)
            if lag != 0:
                for key in CANONICAL_STEMS:
                    stems[key] = shift_audio_samples(stems[key], lag)
            snr = compute_reconstruction_snr_db(full_audio, sum(stems[k] for k in CANONICAL_STEMS))

            if progress_cb:
                progress_cb(1.0, "separating", f"Separação Demucs ({model_name}) concluída.")

            return SeparationResult(
                stems=stems,
                engine_used=model_name,
                backend_id=self.backend_id,
                models_used=[model_name],
                device=device,
                residual_policy="demucs_direct",
                harmonic_bed_snr_db=snr,
                alignment_lag_samples=lag,
                separate_sec=round(time.monotonic() - t0, 2),
                pipeline_fingerprint=PIPELINE_FINGERPRINT,
            )


class LocalFastDspBackend:
    backend_id = "local"

    def separate(
        self,
        request: SeparationRequest,
        progress_cb: Optional[ProgressCb] = None,
        cancel_event: Optional[threading.Event] = None,
        process_cb: Optional[ProcessCb] = None,
        local_sub_stage_cb: Optional[LocalSubStageCb] = None,
        job_meta_cb: Optional[JobMetaCb] = None,
    ) -> SeparationResult:
        wrapped_cb = _wrap_local_progress_cb(progress_cb, local_sub_stage_cb)
        if job_meta_cb is not None:
            job_meta_cb({"execution_mode": "local", "device": "cpu"})

        t0 = time.monotonic()
        sr = request.sample_rate
        audio, _ = load_audio_stereo(request.canonical_wav_path, sr=sr)
        audio = pad_or_trim(audio, request.target_samples)
        _check_cancelled(cancel_event)

        if wrapped_cb:
            wrapped_cb(0.15, "separating", "Separando transientes percussivos e conteúdo harmônico (HPSS)...")

        left, right = audio[0], audio[1]
        n_fft = 2048
        hop = 512
        D_l = librosa.stft(left, n_fft=n_fft, hop_length=hop)
        D_r = librosa.stft(right, n_fft=n_fft, hop_length=hop)

        H_l, P_l = librosa.decompose.hpss(D_l, margin=(1.4, 2.2))
        H_r, P_r = librosa.decompose.hpss(D_r, margin=(1.4, 2.2))
        _check_cancelled(cancel_event)

        perc_l = librosa.istft(P_l, hop_length=hop, length=len(left))
        perc_r = librosa.istft(P_r, hop_length=hop, length=len(right))
        harm_l = librosa.istft(H_l, hop_length=hop, length=len(left))
        harm_r = librosa.istft(H_r, hop_length=hop, length=len(right))

        drums = np.stack([perc_l, perc_r], axis=0).astype(np.float32)
        harm = np.stack([harm_l, harm_r], axis=0).astype(np.float32)

        if wrapped_cb:
            wrapped_cb(0.55, "separating", "Isolando graves (baixo), centro vocal e camadas instrumentais...")

        bass = _bandpass(harm, sr, 24.0, 195.0, order=4)
        harm_above_bass = harm - bass
        h_mid = 0.5 * (harm_above_bass[0] + harm_above_bass[1])
        h_side = 0.5 * (harm_above_bass[0] - harm_above_bass[1])

        vocals_mid = _bandpass(h_mid, sr, 240.0, 3800.0, order=4) * 0.78
        vocals = np.stack([vocals_mid, vocals_mid], axis=0).astype(np.float32)

        rem_mid = h_mid - vocals_mid
        rem_harm = np.stack([rem_mid + h_side, rem_mid - h_side], axis=0).astype(np.float32)

        piano = _bandpass(rem_harm, sr, 190.0, 1350.0, order=4)
        guitar = _bandpass(rem_harm, sr, 1350.0, 4800.0, order=4)
        other = (rem_harm - piano - guitar).astype(np.float32)

        stems = {
            "drums": drums,
            "bass": bass.astype(np.float32),
            "guitar": guitar.astype(np.float32),
            "piano": piano.astype(np.float32),
            "vocals": vocals,
            "other": other,
        }
        snr = compute_reconstruction_snr_db(rem_harm, piano + guitar + other)

        if wrapped_cb:
            wrapped_cb(1.0, "separating", "Separação DSP de 6 stems concluída.")

        return SeparationResult(
            stems=stems,
            engine_used=SeparationEngine.FAST_DSP.value,
            backend_id=self.backend_id,
            models_used=["fast_dsp_hpss"],
            device="cpu",
            residual_policy="harmonic_bed_dsp",
            harmonic_bed_snr_db=snr,
            alignment_lag_samples=0,
            separate_sec=round(time.monotonic() - t0, 2),
        )
