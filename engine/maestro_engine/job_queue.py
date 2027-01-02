from __future__ import annotations

import errno
import inspect
import logging
import os
import shutil
import subprocess
import threading
import time
import uuid
from collections import OrderedDict, deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Deque, Dict, List, Literal, Optional, Tuple

from .models import JobProgress, SeparationEngine
from .separation import (
    BackendUnavailableError,
    PermanentSeparationError,
    ResourceLimitSeparationError,
    SeparationCancelledError,
    SeparationOOMError,
    SystemicCloudError,
    compute_bg_thread_cap,
    detect_compute_device,
    get_cloud_runtime_registry,
    is_audio_separator_available,
    is_demucs_available,
    resume_process_group,
    suspend_process_group,
)

logger = logging.getLogger(__name__)

JobKind = Literal["import", "demo", "reseparate", "transpose"]
JobLane = Literal["heavy", "fast"]
TERMINAL_STATUSES = ("completed", "failed", "cancelled")
MAX_TERMINAL_HISTORY = 100
DEFAULT_MAX_QUEUE_DEPTH = 50
MAX_FAILED_UPLOAD_RETAIN_COUNT = 5
MAX_FAILED_UPLOAD_RETAIN_BYTES = 1 * 1024 * 1024 * 1024  # 1 GiB
DEFAULT_SINGLE_ITEM_COOLDOWN_SEC = 5.0
DEFAULT_LEASE_TTL_SEC = 12.0

CLOUD_SUB_STAGES = frozenset(
    {"uploading_cloud", "separating_cloud", "downloading_cloud", "cloud_handoff"}
)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def is_neural_engine(engine: SeparationEngine) -> bool:
    return engine not in (SeparationEngine.FAST_DSP, SeparationEngine.NONE)


def _default_local_ml_available(engine: SeparationEngine) -> bool:
    if engine in (SeparationEngine.BS_ROFORMER_CASCADE, SeparationEngine.BS_ROFORMER_SW):
        return is_audio_separator_available()
    if engine in (SeparationEngine.HTDEMUCS_6S, SeparationEngine.HTDEMUCS):
        return is_demucs_available()
    return True


def _is_libsndfile_error(exc: BaseException) -> bool:
    return type(exc).__name__ == "LibsndfileError"


def _is_deterministic_error(exc: BaseException) -> Tuple[bool, bool]:
    """Return (is_deterministic, allow_manual_retry)."""
    if isinstance(exc, (PermanentSeparationError, BackendUnavailableError)):
        return True, False
    if _is_libsndfile_error(exc):
        return True, False
    if isinstance(exc, OSError) and exc.errno == errno.ENOSPC:
        return True, True
    return False, True


def _safe_run_callbacks(cbs: List[Optional[Callable[[], None]]], label: str) -> None:
    for cb in cbs:
        if cb is None:
            continue
        try:
            cb()
        except Exception as exc:
            logger.warning("%s failed: %s", label, exc)


def infer_sub_stage(stage: str, detail: str) -> str:
    txt = f"{stage} {detail}".lower()
    if "enviando para a nuvem" in txt:
        return "uploading_cloud"
    if "baixando instrumentos" in txt:
        return "downloading_cloud"
    if "separando na nuvem" in txt:
        return "separating_cloud"
    if "recebendo resultado da nuvem" in txt:
        return "cloud_handoff"
    if "baixando" in txt or "download" in txt:
        return "downloading_model"
    if "carregando" in txt:
        return "loading_model"
    if "quantiz" in txt or "bypass" in txt or "alinhando" in txt:
        return "quantizing"
    if "separando" in txt or "re-separando" in txt or "estágio" in txt:
        return "separating"
    if "ajustando tom" in txt or "transpos" in txt or "novo tom" in txt:
        return "transposing"
    if "regência" in txt or "click" in txt:
        return "rendering_guides"
    return "processing"


def _runner_accepts_extended_kwargs(runner: Callable[..., Any]) -> bool:
    try:
        params = inspect.signature(runner).parameters
    except (TypeError, ValueError):
        return False
    if any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
        return True
    return "local_sub_stage_cb" in params


def _invoke_runner(
    runner: Callable[..., Any],
    cancel_evt: threading.Event,
    progress_cb: Callable[..., None],
    process_cb: Callable[[Optional[subprocess.Popen[str]]], None],
    *,
    local_sub_stage_cb: Callable[[str], None],
    job_meta_cb: Callable[[Dict[str, Any]], None],
    retry_hint: Dict[str, Any],
    has_queued_peers: Callable[[], bool],
    attempt: int,
) -> None:
    try:
        params = inspect.signature(runner).parameters
    except (TypeError, ValueError):
        params = {}
    accepts_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
    kwargs: Dict[str, Any] = {}
    candidates = {
        "local_sub_stage_cb": local_sub_stage_cb,
        "job_meta_cb": job_meta_cb,
        "retry_hint": retry_hint,
        "has_queued_peers": has_queued_peers,
        "attempt": attempt,
    }
    for key, val in candidates.items():
        if accepts_var_kw or key in params:
            kwargs[key] = val
    runner(cancel_evt, progress_cb, process_cb, **kwargs)


def _trip_global_circuit_breaker(exc: SystemicCloudError) -> None:
    cb = get_cloud_runtime_registry().circuit_breaker
    if cb is None:
        return
    trip = getattr(cb, "trip", None)
    if callable(trip):
        try:
            trip(
                reason=getattr(exc, "reason", "cloud_error"),
                self_healing=getattr(exc, "self_healing", True),
            )
        except TypeError:
            try:
                trip(exc)
            except Exception:
                pass
        except Exception:
            pass


@dataclass
class _WorkerState:
    proc: subprocess.Popen[str]
    sub_stage: str
    paused: bool = False
    terminating: bool = False
    op_lock: threading.Lock = field(default_factory=threading.Lock)


class PlaybackGuardController:
    """
    Tracks active playback/Show Mode client leases (TTL watchdog) and dynamically suspends
    compute-only worker subprocesses (`sub_stage == "separating"`) to eliminate CPU/L3/DRAM
    contention during live audio playback.
    """

    def __init__(
        self,
        lease_ttl_sec: float = DEFAULT_LEASE_TTL_SEC,
        suspend_fn: Callable[[subprocess.Popen[str]], bool] = suspend_process_group,
        resume_fn: Callable[[subprocess.Popen[str]], bool] = resume_process_group,
        on_pause_state_change: Optional[Callable[[str, bool], None]] = None,
        start_watchdog: bool = True,
    ) -> None:
        self._lock = threading.Lock()
        self._lease_ttl_sec = lease_ttl_sec
        self._suspend_fn = suspend_fn
        self._resume_fn = resume_fn
        self._on_pause_state_change = on_pause_state_change
        self._leases: Dict[str, Tuple[float, str]] = {}  # client_id -> (expires_at, reason)
        self._workers: Dict[str, _WorkerState] = {}  # job_id -> _WorkerState
        self._stop_evt = threading.Event()
        self._watchdog_thread: Optional[threading.Thread] = None
        if start_watchdog:
            self._watchdog_thread = threading.Thread(
                target=self._watchdog_loop,
                name="playback-guard-watchdog",
                daemon=True,
            )
            self._watchdog_thread.start()

    def stop(self) -> None:
        self._stop_evt.set()

    def _has_active_lease_locked(self, now: float) -> Optional[str]:
        expired = [cid for cid, (exp, _) in self._leases.items() if now >= exp]
        for cid in expired:
            self._leases.pop(cid, None)
        for _exp, reason in self._leases.values():
            if reason in ("playing", "show_mode"):
                return reason
        return None

    def has_active_show_lease(self) -> bool:
        now = time.monotonic()
        with self._lock:
            expired = [cid for cid, (exp, _) in self._leases.items() if now >= exp]
            for cid in expired:
                self._leases.pop(cid, None)
            return any(reason == "playing" for _, reason in self._leases.values())

    def has_active_stage_or_playback_lease(self) -> bool:
        now = time.monotonic()
        with self._lock:
            expired = [cid for cid, (exp, _) in self._leases.items() if now >= exp]
            for cid in expired:
                self._leases.pop(cid, None)
            return any(reason in ("playing", "show_mode") for _, reason in self._leases.values())

    def _suspend_worker(self, jid: str, st: _WorkerState, active_reason: str) -> None:
        with st.op_lock:
            with self._lock:
                cur = self._workers.get(jid)
                if cur is not st or st.terminating or not st.paused or st.sub_stage != "separating":
                    return
                if self._has_active_lease_locked(time.monotonic()) is None:
                    st.paused = False
                    return
                if st.proc.poll() is not None:
                    st.paused = False
                    return
            ok = self._suspend_fn(st.proc)
            if ok:
                logger.info("job_paused job_id=%s reason=%s", jid, active_reason)
                if self._on_pause_state_change:
                    self._on_pause_state_change(jid, True)
            else:
                with self._lock:
                    if self._workers.get(jid) is st:
                        st.paused = False

    def _resume_worker(self, jid: str, st: _WorkerState, reason: str, notify: bool = True) -> None:
        with st.op_lock:
            self._resume_fn(st.proc)
        logger.info("job_resumed job_id=%s reason=%s", jid, reason)
        if notify and self._on_pause_state_change:
            self._on_pause_state_change(jid, False)

    def update_lease(self, client_id: str, active: bool, reason: str = "idle") -> bool:
        now = time.monotonic()
        to_suspend: List[Tuple[str, _WorkerState]] = []
        to_resume: List[Tuple[str, _WorkerState]] = []
        with self._lock:
            if active and reason in ("playing", "show_mode"):
                self._leases[client_id] = (now + self._lease_ttl_sec, reason)
            else:
                self._leases.pop(client_id, None)
            active_reason = self._has_active_lease_locked(now)
            if active_reason is not None:
                for jid, st in list(self._workers.items()):
                    if not st.terminating and st.sub_stage == "separating" and not st.paused and st.proc.poll() is None:
                        st.paused = True
                        to_suspend.append((jid, st))
            else:
                for jid, st in list(self._workers.items()):
                    if st.paused:
                        st.paused = False
                        to_resume.append((jid, st))

        for jid, st in to_suspend:
            self._suspend_worker(jid, st, active_reason or "playing")

        for jid, st in to_resume:
            self._resume_worker(jid, st, "idle")

        return active_reason is not None

    def register_worker(self, job_id: str, proc: subprocess.Popen[str], sub_stage: str = "loading_model") -> None:
        now = time.monotonic()
        active_reason = None
        should_suspend = False
        with self._lock:
            active_reason = self._has_active_lease_locked(now)
            should_suspend = active_reason is not None and sub_stage == "separating" and proc.poll() is None
            st = _WorkerState(proc=proc, sub_stage=sub_stage, paused=should_suspend, terminating=False)
            self._workers[job_id] = st
        if should_suspend:
            self._suspend_worker(job_id, st, active_reason or "playing")

    def update_worker_sub_stage(self, job_id: str, sub_stage: str) -> None:
        now = time.monotonic()
        do_suspend = False
        do_resume = False
        active_reason = None
        with self._lock:
            st = self._workers.get(job_id)
            if not st or st.terminating:
                return
            st.sub_stage = sub_stage
            active_reason = self._has_active_lease_locked(now)
            if sub_stage == "separating" and active_reason is not None and not st.paused and st.proc.poll() is None:
                st.paused = True
                do_suspend = True
            elif sub_stage != "separating" and st.paused:
                st.paused = False
                do_resume = True

        if do_suspend:
            self._suspend_worker(job_id, st, active_reason or "playing")
        elif do_resume:
            self._resume_worker(job_id, st, "stage_changed")

    def unregister_worker(self, job_id: str) -> None:
        st_to_resume: Optional[_WorkerState] = None
        with self._lock:
            st = self._workers.pop(job_id, None)
            if st is not None:
                st.terminating = True
                if st.paused:
                    st.paused = False
                    st_to_resume = st
        if st_to_resume is not None:
            self._resume_worker(job_id, st_to_resume, "unregistered")

    def resume_before_terminate(self, job_id: str) -> None:
        st_to_resume: Optional[_WorkerState] = None
        with self._lock:
            st = self._workers.get(job_id)
            if st is not None:
                st.terminating = True
                st.paused = False
                st_to_resume = st
        if st_to_resume is not None:
            self._resume_worker(job_id, st_to_resume, "terminate")

    def check_leases_once(self) -> None:
        now = time.monotonic()
        to_resume: List[Tuple[str, _WorkerState]] = []
        with self._lock:
            if self._has_active_lease_locked(now) is None:
                for jid, st in list(self._workers.items()):
                    if st.paused:
                        st.paused = False
                        to_resume.append((jid, st))
        for jid, st in to_resume:
            self._resume_worker(jid, st, "lease_expired")

    def _watchdog_loop(self) -> None:
        while not self._stop_evt.is_set():
            self._stop_evt.wait(timeout=1.0)
            if self._stop_evt.is_set():
                break
            try:
                self.check_leases_once()
            except Exception as exc:
                logger.debug("playback guard watchdog error: %s", exc)


@dataclass
class _QueuedTask:
    job_id: str
    project_id: str
    kind: JobKind
    lane: JobLane
    title: str
    separation_engine: str
    enqueued_mono: float = field(default_factory=time.monotonic)
    runner: Callable[..., None] = field(repr=False, default=lambda *_, **__: None)
    batch_id: Optional[str] = None
    attempt: int = 1
    max_attempts: int = 1
    retry_hint: Dict[str, Any] = field(default_factory=dict)
    next_eligible_mono: float = 0.0
    upload_bytes: int = 0
    attempt_cleanup_cb: Optional[Callable[[], None]] = field(repr=False, default=None)
    terminal_cleanup_cb: Optional[Callable[[], None]] = field(repr=False, default=None)


class QueueFullError(RuntimeError):
    pass


class ProjectBusyError(RuntimeError):
    pass


class JobNotFoundError(KeyError):
    pass


class UploadEvictedError(RuntimeError):
    pass


class JobQueueManager:
    """
    Dual-lane FIFO background job coordinator:
      - Heavy lane: concurrency=1 FIFO for neural separation jobs.
      - Fast lane:  concurrency=1 FIFO for fast_dsp and demo synthesis jobs.
    """

    def __init__(
        self,
        max_queue_depth: Optional[int] = None,
        max_terminal_history: int = MAX_TERMINAL_HISTORY,
        start_workers: bool = True,
        single_item_cooldown_sec: float = DEFAULT_SINGLE_ITEM_COOLDOWN_SEC,
        max_failed_upload_retain_count: int = MAX_FAILED_UPLOAD_RETAIN_COUNT,
        max_failed_upload_retain_bytes: int = MAX_FAILED_UPLOAD_RETAIN_BYTES,
        local_ml_available_fn: Optional[Callable[[SeparationEngine], bool]] = None,
    ) -> None:
        self._lock = threading.Lock()
        self._jobs: Dict[str, JobProgress] = {}
        self._cancel_events: Dict[str, threading.Event] = {}
        self._terminal_cleanup_cbs: Dict[str, Callable[[], None]] = {}
        self._retryable_tasks: OrderedDict[str, _QueuedTask] = OrderedDict()
        self._project_active_jobs: Dict[str, str] = {}
        self._local_paused: Dict[str, bool] = {}
        self._remote_advancing: Dict[str, bool] = {}
        self._lanes: Dict[JobLane, Deque[_QueuedTask]] = {
            "heavy": deque(),
            "fast": deque(),
        }
        self._conds: Dict[JobLane, threading.Condition] = {
            "heavy": threading.Condition(self._lock),
            "fast": threading.Condition(self._lock),
        }
        self._max_queue_depth = (
            max_queue_depth
            if max_queue_depth is not None
            else int(os.environ.get("MAESTRO_MAX_QUEUE_DEPTH", str(DEFAULT_MAX_QUEUE_DEPTH)))
        )
        self._max_terminal_history = max_terminal_history
        self._single_item_cooldown_sec = float(single_item_cooldown_sec)
        self._max_failed_upload_retain_count = int(max_failed_upload_retain_count)
        self._max_failed_upload_retain_bytes = int(max_failed_upload_retain_bytes)
        self._local_ml_available_fn = local_ml_available_fn or _default_local_ml_available
        self._stop_evt = threading.Event()
        self.playback_guard = PlaybackGuardController(
            on_pause_state_change=self._on_pause_state_change,
            start_watchdog=start_workers,
        )
        self._workers: List[threading.Thread] = []
        if start_workers:
            for lane in ("heavy", "fast"):
                t = threading.Thread(
                    target=self._worker_loop,
                    args=(lane,),
                    name=f"maestro-job-worker-{lane}",
                    daemon=True,
                )
                t.start()
                self._workers.append(t)

    def _recompute_paused_for_audio_locked(self, job_id: str) -> None:
        job = self._jobs.get(job_id)
        if not job or job.status != "running":
            return
        local_p = bool(self._local_paused.get(job_id, False))
        remote_adv = bool(self._remote_advancing.get(job_id, False))
        job.paused_for_audio = local_p and not remote_adv

    def _on_pause_state_change(self, job_id: str, paused: bool) -> None:
        with self._lock:
            self._local_paused[job_id] = paused
            self._recompute_paused_for_audio_locked(job_id)

    def _recompute_positions_locked(self, lane: JobLane) -> None:
        for pos, task in enumerate(self._lanes[lane], start=1):
            job = self._jobs.get(task.job_id)
            if job and job.status == "queued":
                job.queue_position = pos

    def _evict_retryable_lru_locked(self) -> List[Callable[[], None]]:
        cleanups: List[Callable[[], None]] = []
        while self._retryable_tasks and (
            len(self._retryable_tasks) > self._max_failed_upload_retain_count
            or sum(t.upload_bytes for t in self._retryable_tasks.values()) > self._max_failed_upload_retain_bytes
        ):
            evicted_id, _ = self._retryable_tasks.popitem(last=False)
            ev_job = self._jobs.get(evicted_id)
            if ev_job is not None:
                ev_job.can_retry = False
            cb = self._terminal_cleanup_cbs.pop(evicted_id, None)
            if cb is not None:
                cleanups.append(cb)
        return cleanups

    def _prune_terminal_locked(self) -> List[Callable[[], None]]:
        cleanups: List[Callable[[], None]] = []
        terminal = [j for j in self._jobs.values() if j.status in TERMINAL_STATUSES]
        if len(terminal) <= self._max_terminal_history:
            return cleanups
        terminal.sort(key=lambda j: j.finished_at or j.queued_at or "", reverse=True)
        for old in terminal[self._max_terminal_history :]:
            self._jobs.pop(old.job_id, None)
            self._cancel_events.pop(old.job_id, None)
            self._retryable_tasks.pop(old.job_id, None)
            self._local_paused.pop(old.job_id, None)
            self._remote_advancing.pop(old.job_id, None)
            cb = self._terminal_cleanup_cbs.pop(old.job_id, None)
            if cb is not None:
                cleanups.append(cb)
        return cleanups

    def get_capacity_snapshot(self) -> Dict[str, int]:
        with self._lock:
            active = len(self._project_active_jobs)
            return {
                "active_count": active,
                "max_queue_depth": self._max_queue_depth,
                "available_slots": max(0, self._max_queue_depth - active),
            }

    def is_project_busy(self, project_id: str) -> bool:
        with self._lock:
            return project_id in self._project_active_jobs

    def ensure_project_not_busy(self, project_id: str) -> None:
        with self._lock:
            if project_id in self._project_active_jobs:
                raise ProjectBusyError(
                    "Esta música está sendo processada no momento. Aguarde ou cancele antes de editar."
                )

    def _run_terminal_cleanup_once(self, job_id: str) -> None:
        with self._lock:
            cb = self._terminal_cleanup_cbs.pop(job_id, None)
            self._retryable_tasks.pop(job_id, None)
        if cb is not None:
            _safe_run_callbacks([cb], f"terminal_cleanup_cb job_id={job_id}")

    def enqueue(
        self,
        job_id: str,
        project_id: str,
        title: str,
        kind: JobKind,
        separation_engine: SeparationEngine = SeparationEngine.NONE,
        runner: Callable[..., None] = lambda *_, **__: None,
        cleanup_cb: Optional[Callable[[], None]] = None,
        *,
        batch_id: Optional[str] = None,
        max_attempts: int = 1,
        upload_bytes: int = 0,
        attempt_cleanup_cb: Optional[Callable[[], None]] = None,
        terminal_cleanup_cb: Optional[Callable[[], None]] = None,
    ) -> JobProgress:
        eff_terminal_cb = terminal_cleanup_cb if terminal_cleanup_cb is not None else cleanup_cb
        eff_max_attempts = max(1, min(5, int(max_attempts)))
        lane: JobLane = "heavy" if (kind == "transpose" or is_neural_engine(separation_engine)) else "fast"
        now = _now_iso()
        with self._lock:
            active_total = len(self._project_active_jobs)
            if active_total >= self._max_queue_depth:
                raise QueueFullError(
                    f"Limite da fila atingido ({self._max_queue_depth} músicas). Aguarde uma terminar antes de adicionar outra."
                )
            if project_id in self._project_active_jobs:
                raise ProjectBusyError(
                    "Esta música está sendo processada no momento. Aguarde ou cancele antes de editar."
                )
            cancel_evt = threading.Event()
            task = _QueuedTask(
                job_id=job_id,
                project_id=project_id,
                kind=kind,
                lane=lane,
                title=title,
                separation_engine=separation_engine.value,
                runner=runner,
                batch_id=batch_id,
                attempt=1,
                max_attempts=eff_max_attempts,
                upload_bytes=max(0, int(upload_bytes)),
                attempt_cleanup_cb=attempt_cleanup_cb,
                terminal_cleanup_cb=eff_terminal_cb,
            )
            job = JobProgress(
                job_id=job_id,
                project_id=project_id,
                title=title,
                kind=kind,
                lane=lane,
                separation_engine=separation_engine.value,
                queue_position=len(self._lanes[lane]) + 1,
                status="queued",
                stage="Aguardando na fila...",
                sub_stage="queued",
                progress=0.0,
                detail="",
                device=detect_compute_device() if lane == "heavy" else "cpu",
                cancellable=True,
                paused_for_audio=False,
                queued_at=now,
                started_at=None,
                finished_at=None,
                batch_id=batch_id,
                attempt=1,
                max_attempts=eff_max_attempts,
                can_retry=False,
            )
            self._jobs[job_id] = job
            self._cancel_events[job_id] = cancel_evt
            if eff_terminal_cb is not None:
                self._terminal_cleanup_cbs[job_id] = eff_terminal_cb
            self._project_active_jobs[project_id] = job_id
            self._lanes[lane].append(task)
            self._recompute_positions_locked(lane)
            depth = len(self._lanes[lane])
            snapshot = job.model_copy()
            self._conds[lane].notify()

        logger.info(
            "job_enqueued job_id=%s project_id=%s kind=%s lane=%s engine=%s batch_id=%s max_attempts=%d queue_depth=%d",
            job_id, project_id, kind, lane, separation_engine.value, batch_id, eff_max_attempts, depth,
        )
        return snapshot

    def list_jobs(self) -> List[JobProgress]:
        with self._lock:
            running = sorted(
                [j.model_copy() for j in self._jobs.values() if j.status == "running"],
                key=lambda j: j.started_at or j.queued_at or "",
            )
            queued = sorted(
                [j.model_copy() for j in self._jobs.values() if j.status == "queued"],
                key=lambda j: (0 if j.lane == "heavy" else 1, j.queue_position or 0, j.queued_at or ""),
            )
            terminal = sorted(
                [j.model_copy() for j in self._jobs.values() if j.status in TERMINAL_STATUSES],
                key=lambda j: j.finished_at or j.started_at or j.queued_at or "",
                reverse=True,
            )[: self._max_terminal_history]
            return running + queued + terminal

    def get_job(self, job_id: str) -> JobProgress:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                raise JobNotFoundError(job_id)
            return job.model_copy()

    def cancel_job(self, job_id: str) -> JobProgress:
        cleanups: List[Optional[Callable[[], None]]] = []
        should_resume_terminate = False
        lane_to_notify: Optional[JobLane] = None
        with self._lock:
            job = self._jobs.get(job_id)
            evt = self._cancel_events.get(job_id)
            if not job or not evt:
                raise JobNotFoundError(job_id)
            if job.status in TERMINAL_STATUSES:
                return job.model_copy()

            evt.set()
            if job.status == "queued":
                lane_dq = self._lanes[job.lane]
                removed: Optional[_QueuedTask] = None
                for t in list(lane_dq):
                    if t.job_id == job_id:
                        removed = t
                        lane_dq.remove(t)
                        break
                self._recompute_positions_locked(job.lane)
                lane_to_notify = job.lane
                if self._project_active_jobs.get(job.project_id) == job_id:
                    self._project_active_jobs.pop(job.project_id, None)
                self._local_paused.pop(job_id, None)
                self._remote_advancing.pop(job_id, None)
                self._retryable_tasks.pop(job_id, None)
                job.status = "cancelled"
                job.stage = "Cancelado"
                job.sub_stage = "cancelled"
                job.queue_position = None
                job.cancellable = False
                job.paused_for_audio = False
                job.can_retry = False
                job.finished_at = _now_iso()
                cleanups.extend(self._prune_terminal_locked())
                term_cb = self._terminal_cleanup_cbs.pop(job_id, None) or (
                    removed.terminal_cleanup_cb if removed else None
                )
                if term_cb is not None:
                    cleanups.append(term_cb)
                snapshot = job.model_copy()
            else:
                job.stage = "Cancelando processamento..."
                job.sub_stage = "cancelling"
                job.cancellable = False
                should_resume_terminate = True
                snapshot = job.model_copy()

            if lane_to_notify is not None:
                self._conds[lane_to_notify].notify_all()

        if should_resume_terminate:
            self.playback_guard.resume_before_terminate(job_id)
        _safe_run_callbacks(cleanups, f"cancel_cleanup job_id={job_id}")
        if snapshot.status == "cancelled":
            logger.info("job_cancelled_queued job_id=%s project_id=%s kind=%s", job_id, snapshot.project_id, snapshot.kind)
        return snapshot

    def cancel_all(self, batch_id: Optional[str] = None) -> List[str]:
        with self._lock:
            target_ids = [
                j.job_id
                for j in self._jobs.values()
                if j.status in ("queued", "running")
                and (batch_id is None or j.batch_id == batch_id)
            ]
        cancelled: List[str] = []
        for jid in target_ids:
            try:
                self.cancel_job(jid)
                cancelled.append(jid)
            except JobNotFoundError:
                pass
        return cancelled

    def retry_job(self, old_job_id: str) -> JobProgress:
        with self._lock:
            old_job = self._jobs.get(old_job_id)
            if not old_job:
                raise JobNotFoundError(old_job_id)
            if old_job.status != "failed":
                raise ProjectBusyError("Somente tarefas com falha podem ser tentadas novamente.")
            old_task = self._retryable_tasks.get(old_job_id)
            if old_task is None or not old_job.can_retry:
                raise UploadEvictedError("O arquivo temporário desta música não está mais disponível. Envie novamente.")
            if old_task.project_id in self._project_active_jobs:
                raise ProjectBusyError(
                    "Esta música está sendo processada no momento. Aguarde ou cancele antes de editar."
                )
            if len(self._project_active_jobs) >= self._max_queue_depth:
                raise QueueFullError(
                    f"Limite da fila atingido ({self._max_queue_depth} músicas). Aguarde uma terminar antes de tentar novamente."
                )
            # Transfer upload ownership atomically to the new job_id.
            self._retryable_tasks.pop(old_job_id, None)
            term_cb = self._terminal_cleanup_cbs.pop(old_job_id, None) or old_task.terminal_cleanup_cb
            self._jobs.pop(old_job_id, None)
            self._cancel_events.pop(old_job_id, None)
            self._local_paused.pop(old_job_id, None)
            self._remote_advancing.pop(old_job_id, None)

        try:
            eng = SeparationEngine(old_task.separation_engine)
        except ValueError:
            eng = SeparationEngine.NONE

        new_job_id = f"job_{uuid.uuid4().hex[:10]}"
        return self.enqueue(
            job_id=new_job_id,
            project_id=old_task.project_id,
            title=old_task.title,
            kind=old_task.kind,
            separation_engine=eng,
            runner=old_task.runner,
            batch_id=old_task.batch_id,
            max_attempts=old_task.max_attempts,
            upload_bytes=old_task.upload_bytes,
            attempt_cleanup_cb=old_task.attempt_cleanup_cb,
            terminal_cleanup_cb=term_cb,
        )

    def delete_job(self, job_id: str) -> None:
        cleanups: List[Optional[Callable[[], None]]] = []
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                raise JobNotFoundError(job_id)
            if job.status not in TERMINAL_STATUSES:
                raise ProjectBusyError("Não é possível remover uma tarefa em andamento.")
            self._jobs.pop(job_id, None)
            self._cancel_events.pop(job_id, None)
            self._retryable_tasks.pop(job_id, None)
            self._local_paused.pop(job_id, None)
            self._remote_advancing.pop(job_id, None)
            cb = self._terminal_cleanup_cbs.pop(job_id, None)
            if cb is not None:
                cleanups.append(cb)
        _safe_run_callbacks(cleanups, f"delete_job_cleanup job_id={job_id}")

    def clear_finished(self) -> int:
        cleanups: List[Optional[Callable[[], None]]] = []
        with self._lock:
            to_del = [jid for jid, j in self._jobs.items() if j.status in TERMINAL_STATUSES]
            for jid in to_del:
                self._jobs.pop(jid, None)
                self._cancel_events.pop(jid, None)
                self._retryable_tasks.pop(jid, None)
                self._local_paused.pop(jid, None)
                self._remote_advancing.pop(jid, None)
                cb = self._terminal_cleanup_cbs.pop(jid, None)
                if cb is not None:
                    cleanups.append(cb)
        _safe_run_callbacks(cleanups, "clear_finished_cleanup")
        return len(to_del)

    def _update_job(self, job_id: str, **kwargs: Any) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return
            for k, v in kwargs.items():
                setattr(job, k, v)

    def _check_local_ml_available(self, engine_value: str) -> bool:
        try:
            eng = SeparationEngine(engine_value)
        except ValueError:
            return True
        return bool(self._local_ml_available_fn(eng))

    def _requeue_atomic(
        self,
        task: _QueuedTask,
        *,
        increment_attempt: bool,
        last_error: str,
        cloud_notice: Optional[str] = None,
    ) -> bool:
        """Atomically move a running task back to the tail of its lane without flashing 'failed'."""
        if task.attempt_cleanup_cb is not None:
            _safe_run_callbacks([task.attempt_cleanup_cb], f"attempt_cleanup_cb job_id={task.job_id}")

        with self._lock:
            cancel_evt = self._cancel_events.get(task.job_id)
            job = self._jobs.get(task.job_id)
            if not job or not cancel_evt or cancel_evt.is_set():
                return False
            if increment_attempt:
                task.attempt += 1
            job.attempt = task.attempt
            job.last_error = last_error
            if cloud_notice is not None:
                job.cloud_notice = cloud_notice
            job.status = "queued"
            job.sub_stage = "retrying_queued"
            job.stage = f"Nova tentativa ({task.attempt} de {task.max_attempts})"
            job.detail = "Aguardando no final da fila."
            job.progress = 0.0
            job.paused_for_audio = False
            job.cancellable = True
            self._local_paused[task.job_id] = False
            self._remote_advancing[task.job_id] = False
            self._project_active_jobs[task.project_id] = task.job_id
            if len(self._lanes[task.lane]) == 0 and self._single_item_cooldown_sec > 0:
                task.next_eligible_mono = time.monotonic() + self._single_item_cooldown_sec
            else:
                task.next_eligible_mono = 0.0
            self._lanes[task.lane].append(task)
            self._recompute_positions_locked(task.lane)
            self._conds[task.lane].notify()
            return True

    def _execute_task(self, task: _QueuedTask) -> None:
        job_id = task.job_id
        project_id = task.project_id
        with self._lock:
            cancel_evt = self._cancel_events.get(job_id)
            job = self._jobs.get(job_id)
            if not job or not cancel_evt or cancel_evt.is_set() or job.status == "cancelled":
                if self._project_active_jobs.get(project_id) == job_id:
                    self._project_active_jobs.pop(project_id, None)
                early_exit = True
            else:
                job.status = "running"
                job.queue_position = None
                job.attempt = task.attempt
                job.max_attempts = task.max_attempts
                if not job.started_at:
                    job.started_at = _now_iso()
                job.progress = 2.0
                job.stage = "Iniciando..."
                job.sub_stage = "starting"
                job.cancellable = True
                self._local_paused[job_id] = False
                self._remote_advancing[job_id] = False
                early_exit = False
        if early_exit:
            self._run_terminal_cleanup_once(job_id)
            return

        queue_wait_sec = round(time.monotonic() - task.enqueued_mono, 2)
        t_start = time.monotonic()
        logger.info(
            "job_started job_id=%s project_id=%s kind=%s lane=%s engine=%s attempt=%d/%d queue_wait_sec=%.2f threads=%d",
            job_id,
            project_id,
            task.kind,
            task.lane,
            task.separation_engine,
            task.attempt,
            task.max_attempts,
            queue_wait_sec,
            compute_bg_thread_cap(),
        )

        extended_runner = _runner_accepts_extended_kwargs(task.runner)

        def local_sub_stage_cb(sub: str) -> None:
            self.playback_guard.update_worker_sub_stage(job_id, sub)

        def job_meta_cb(meta: Dict[str, Any]) -> None:
            with self._lock:
                j = self._jobs.get(job_id)
                if not j:
                    return
                if "execution_mode" in meta and meta["execution_mode"] in ("local", "cloud", "racing"):
                    j.execution_mode = meta["execution_mode"]
                if "cloud_notice" in meta:
                    j.cloud_notice = meta["cloud_notice"]
                if "remote_actively_advancing" in meta:
                    self._remote_advancing[job_id] = bool(meta["remote_actively_advancing"])
                    self._recompute_paused_for_audio_locked(job_id)

        def progress_cb(pct: float, stage: str, detail: str, sub_stage: Optional[str] = None) -> None:
            sub = sub_stage or infer_sub_stage(stage, detail)
            self._update_job(
                job_id,
                progress=round(float(pct), 1),
                stage=stage,
                sub_stage=sub,
                detail=detail,
            )
            if not extended_runner and sub not in CLOUD_SUB_STAGES:
                self.playback_guard.update_worker_sub_stage(job_id, sub)

        def process_cb(proc: Optional[subprocess.Popen[str]]) -> None:
            if proc is None:
                self.playback_guard.unregister_worker(job_id)
            else:
                with self._lock:
                    cur_sub = self._jobs[job_id].sub_stage if job_id in self._jobs else "loading_model"
                self.playback_guard.register_worker(job_id, proc, sub_stage=cur_sub)

        def has_queued_peers() -> bool:
            with self._lock:
                return len(self._lanes[task.lane]) > 0

        requeued = False
        retain_upload = False
        prune_cleanups: List[Callable[[], None]] = []
        run_attempt_cleanup = False

        try:
            _invoke_runner(
                task.runner,
                cancel_evt,
                progress_cb,
                process_cb,
                local_sub_stage_cb=local_sub_stage_cb,
                job_meta_cb=job_meta_cb,
                retry_hint=dict(task.retry_hint),
                has_queued_peers=has_queued_peers,
                attempt=task.attempt,
            )
            if cancel_evt.is_set():
                raise SeparationCancelledError("Cancelado pelo usuário.")
            total_sec = round(time.monotonic() - t_start, 2)
            with self._lock:
                job = self._jobs.get(job_id)
                if job:
                    job.status = "completed"
                    job.progress = 100.0
                    job.stage = "Concluído"
                    job.sub_stage = "completed"
                    job.detail = "Música pronta para uso."
                    job.cancellable = False
                    job.paused_for_audio = False
                    job.can_retry = False
                    job.finished_at = _now_iso()
                prune_cleanups.extend(self._prune_terminal_locked())
            logger.info(
                "job_completed job_id=%s project_id=%s kind=%s total_sec=%.2f",
                job_id, project_id, task.kind, total_sec,
            )
        except SeparationCancelledError as exc:
            run_attempt_cleanup = True
            with self._lock:
                job = self._jobs.get(job_id)
                if job:
                    job.status = "cancelled"
                    job.stage = "Cancelado"
                    job.sub_stage = "cancelled"
                    job.error = str(exc)
                    job.detail = "Operação cancelada."
                    job.cancellable = False
                    job.paused_for_audio = False
                    job.can_retry = False
                    job.finished_at = _now_iso()
                prune_cleanups.extend(self._prune_terminal_locked())
            logger.info("job_cancelled job_id=%s project_id=%s kind=%s", job_id, project_id, task.kind)
        except SystemicCloudError as exc:
            _trip_global_circuit_breaker(exc)
            notice = "Nuvem indisponível — continuando no computador"
            local_ok = self._check_local_ml_available(task.separation_engine)
            if local_ok and not cancel_evt.is_set():
                task.retry_hint = {**task.retry_hint, "force_local": True}
                requeued = self._requeue_atomic(
                    task,
                    increment_attempt=False,
                    last_error=str(exc),
                    cloud_notice=notice,
                )
            if not requeued:
                run_attempt_cleanup = True
                with self._lock:
                    job = self._jobs.get(job_id)
                    if job:
                        job.status = "failed"
                        job.stage = "Não foi possível concluir"
                        job.sub_stage = "failed"
                        job.error = str(exc)
                        job.last_error = str(exc)
                        job.cloud_notice = notice
                        job.detail = "A nuvem está indisponível e não há suporte local instalado."
                        job.cancellable = False
                        job.paused_for_audio = False
                        job.can_retry = False
                        job.finished_at = _now_iso()
                    prune_cleanups.extend(self._prune_terminal_locked())
        except (ResourceLimitSeparationError, SeparationOOMError) as exc:
            local_ok = self._check_local_ml_available(task.separation_engine)
            if (
                local_ok
                and not task.retry_hint.get("force_local")
                and task.attempt < task.max_attempts
                and not cancel_evt.is_set()
            ):
                task.retry_hint = {**task.retry_hint, "force_local": True}
                requeued = self._requeue_atomic(
                    task,
                    increment_attempt=True,
                    last_error=str(exc),
                )
            if not requeued:
                run_attempt_cleanup = True
                with self._lock:
                    job = self._jobs.get(job_id)
                    if job:
                        job.status = "failed"
                        job.stage = "Não foi possível concluir"
                        job.sub_stage = "failed"
                        job.error = str(exc)
                        job.last_error = str(exc)
                        job.detail = "Memória insuficiente durante o processamento."
                        job.cancellable = False
                        job.paused_for_audio = False
                        job.finished_at = _now_iso()
                        if task.kind == "import" and local_ok and job_id in self._terminal_cleanup_cbs:
                            job.can_retry = True
                            self._retryable_tasks[job_id] = task
                            retain_upload = True
                            prune_cleanups.extend(self._evict_retryable_lru_locked())
                        else:
                            job.can_retry = False
                    prune_cleanups.extend(self._prune_terminal_locked())
        except Exception as exc:
            is_det, allow_manual_retry = _is_deterministic_error(exc)
            if not is_det and task.attempt < task.max_attempts and not cancel_evt.is_set():
                logger.warning(
                    "job_retry_scheduled job_id=%s project_id=%s attempt=%d/%d err=%s",
                    job_id, project_id, task.attempt + 1, task.max_attempts, exc,
                )
                requeued = self._requeue_atomic(
                    task,
                    increment_attempt=True,
                    last_error=str(exc),
                )
            if not requeued:
                logger.exception("job_failed job_id=%s project_id=%s kind=%s", job_id, project_id, task.kind)
                run_attempt_cleanup = True
                with self._lock:
                    job = self._jobs.get(job_id)
                    if job:
                        job.status = "failed"
                        job.stage = "Não foi possível concluir"
                        job.sub_stage = "failed"
                        job.error = str(exc)
                        job.last_error = str(exc)
                        job.detail = "Ocorreu um problema durante o processamento."
                        job.cancellable = False
                        job.paused_for_audio = False
                        job.finished_at = _now_iso()
                        if task.kind == "import" and allow_manual_retry and job_id in self._terminal_cleanup_cbs:
                            job.can_retry = True
                            self._retryable_tasks[job_id] = task
                            retain_upload = True
                            prune_cleanups.extend(self._evict_retryable_lru_locked())
                        else:
                            job.can_retry = False
                    prune_cleanups.extend(self._prune_terminal_locked())
        finally:
            self.playback_guard.unregister_worker(job_id)
            if not requeued:
                with self._lock:
                    if self._project_active_jobs.get(project_id) == job_id:
                        self._project_active_jobs.pop(project_id, None)
                    self._local_paused.pop(job_id, None)
                    self._remote_advancing.pop(job_id, None)
                if run_attempt_cleanup and task.attempt_cleanup_cb is not None:
                    _safe_run_callbacks([task.attempt_cleanup_cb], f"attempt_cleanup_cb job_id={job_id}")
                if not retain_upload:
                    self._run_terminal_cleanup_once(job_id)
            if prune_cleanups:
                _safe_run_callbacks(prune_cleanups, "prune_or_lru_cleanup")

    def _worker_loop(self, lane: JobLane) -> None:
        cond = self._conds[lane]
        dq = self._lanes[lane]
        while not self._stop_evt.is_set():
            with self._lock:
                task: Optional[_QueuedTask] = None
                while not self._stop_evt.is_set():
                    if not dq:
                        cond.wait(timeout=0.5)
                        continue
                    now = time.monotonic()
                    ready_idx: Optional[int] = None
                    min_next = float("inf")
                    for idx, cand in enumerate(dq):
                        if cand.next_eligible_mono <= now:
                            ready_idx = idx
                            break
                        if cand.next_eligible_mono < min_next:
                            min_next = cand.next_eligible_mono
                    if ready_idx is not None:
                        task = dq[ready_idx]
                        del dq[ready_idx]
                        self._recompute_positions_locked(lane)
                        job = self._jobs.get(task.job_id)
                        evt = self._cancel_events.get(task.job_id)
                        if job and evt and not evt.is_set() and job.status == "queued":
                            job.status = "running"
                            job.queue_position = None
                            if not job.started_at:
                                job.started_at = _now_iso()
                        break
                    wait_s = max(0.01, min(0.5, min_next - now))
                    cond.wait(timeout=wait_s)
                if self._stop_evt.is_set():
                    return
            if task is not None:
                self._execute_task(task)

    def stop(self) -> None:
        self._stop_evt.set()
        self.playback_guard.stop()
        with self._lock:
            for c in self._conds.values():
                c.notify_all()


def startup_cleanup(projects_base_dir: Path) -> None:
    """Remove stale upload staging dirs, re-separation staging dirs, and orphan project dirs missing project.json."""
    queue_uploads_dir = projects_base_dir / ".queue_uploads"
    if queue_uploads_dir.exists():
        for entry in queue_uploads_dir.iterdir():
            if entry.is_dir():
                shutil.rmtree(entry, ignore_errors=True)
                logger.info("startup_cleanup removed stale upload dir: %s", entry)

    if projects_base_dir.exists():
        for entry in projects_base_dir.iterdir():
            if not entry.is_dir() or entry.name.startswith("."):
                continue
            staging = entry / "staging"
            if staging.exists():
                for pattern in ("resep_*", "sep_*"):
                    for st in staging.glob(pattern):
                        shutil.rmtree(st, ignore_errors=True)
                        logger.info("startup_cleanup removed stale staging dir: %s", st)
            if entry.name.startswith("vs_") and not (entry / "project.json").exists():
                shutil.rmtree(entry, ignore_errors=True)
                logger.info("startup_cleanup removed orphan project dir: %s", entry)
                continue
            for tmp_file in entry.glob(".*.tmp"):
                try:
                    tmp_file.unlink()
                    logger.info("startup_cleanup removed orphan temp file: %s", tmp_file)
                except OSError:
                    pass
            exports_dir = entry / "exports"
            if exports_dir.exists():
                for tmp_exp in exports_dir.glob(".*.tmp"):
                    try:
                        tmp_exp.unlink()
                    except OSError:
                        pass
                for exp_entry in exports_dir.iterdir():
                    if exp_entry.is_dir():
                        zip_sibling = exports_dir / f"{exp_entry.name}.zip"
                        if zip_sibling.exists():
                            shutil.rmtree(exp_entry, ignore_errors=True)
                            logger.info("startup_cleanup removed stale export staging dir: %s", exp_entry)
