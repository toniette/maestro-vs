from __future__ import annotations

import logging
import os
import shutil
import subprocess
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Deque, Dict, List, Literal, Optional, Tuple

from .models import JobProgress, ProcessingConfig, SeparationEngine
from .separation_backends import (
    SeparationCancelledError,
    compute_bg_thread_cap,
    detect_compute_device,
    resume_process_group,
    suspend_process_group,
)

logger = logging.getLogger(__name__)

JobKind = Literal["import", "demo", "reseparate", "transpose"]
JobLane = Literal["heavy", "fast"]
TERMINAL_STATUSES = ("completed", "failed", "cancelled")
MAX_TERMINAL_HISTORY = 30
DEFAULT_MAX_QUEUE_DEPTH = 10
DEFAULT_LEASE_TTL_SEC = 12.0


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def is_neural_engine(engine: SeparationEngine) -> bool:
    return engine not in (SeparationEngine.FAST_DSP, SeparationEngine.NONE)


def infer_sub_stage(stage: str, detail: str) -> str:
    txt = f"{stage} {detail}".lower()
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
    runner: Callable[[threading.Event, Callable[[float, str, str], None], Callable[[Optional[subprocess.Popen[str]]], None]], None] = field(repr=False, default=lambda *_: None)
    cleanup_cb: Optional[Callable[[], None]] = field(repr=False, default=None)


class QueueFullError(RuntimeError):
    pass


class ProjectBusyError(RuntimeError):
    pass


class JobNotFoundError(KeyError):
    pass


class JobQueueManager:
    """
    Dual-lane FIFO background job coordinator (T2 = Option B):
      - Heavy lane: concurrency=1 FIFO for neural separation jobs.
      - Fast lane:  concurrency=1 FIFO for fast_dsp and demo synthesis jobs.
    """

    def __init__(
        self,
        max_queue_depth: Optional[int] = None,
        max_terminal_history: int = MAX_TERMINAL_HISTORY,
        start_workers: bool = True,
    ) -> None:
        self._lock = threading.Lock()
        self._jobs: Dict[str, JobProgress] = {}
        self._cancel_events: Dict[str, threading.Event] = {}
        self._cleanup_cbs: Dict[str, Callable[[], None]] = {}
        self._project_active_jobs: Dict[str, str] = {}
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

    def _on_pause_state_change(self, job_id: str, paused: bool) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job and job.status == "running":
                job.paused_for_audio = paused

    def _recompute_positions_locked(self, lane: JobLane) -> None:
        for pos, task in enumerate(self._lanes[lane], start=1):
            job = self._jobs.get(task.job_id)
            if job and job.status == "queued":
                job.queue_position = pos

    def _prune_terminal_locked(self) -> None:
        terminal = [j for j in self._jobs.values() if j.status in TERMINAL_STATUSES]
        if len(terminal) <= self._max_terminal_history:
            return
        terminal.sort(key=lambda j: j.finished_at or j.queued_at or "", reverse=True)
        for old in terminal[self._max_terminal_history :]:
            self._jobs.pop(old.job_id, None)
            self._cancel_events.pop(old.job_id, None)

    def is_project_busy(self, project_id: str) -> bool:
        with self._lock:
            return project_id in self._project_active_jobs

    def ensure_project_not_busy(self, project_id: str) -> None:
        with self._lock:
            if project_id in self._project_active_jobs:
                raise ProjectBusyError(
                    "Esta música está sendo processada no momento. Aguarde ou cancele antes de editar."
                )

    def _run_cleanup_once(self, job_id: str) -> None:
        with self._lock:
            cb = self._cleanup_cbs.pop(job_id, None)
        if cb is not None:
            try:
                cb()
            except Exception as exc:
                logger.warning("cleanup_cb failed job_id=%s: %s", job_id, exc)

    def enqueue(
        self,
        job_id: str,
        project_id: str,
        title: str,
        kind: JobKind,
        separation_engine: SeparationEngine = SeparationEngine.NONE,
        runner: Callable[[threading.Event, Callable[[float, str, str], None], Callable[[Optional[subprocess.Popen[str]]], None]], None] = lambda *_: None,
        cleanup_cb: Optional[Callable[[], None]] = None,
    ) -> JobProgress:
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
                cleanup_cb=cleanup_cb,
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
            )
            self._jobs[job_id] = job
            self._cancel_events[job_id] = cancel_evt
            if cleanup_cb is not None:
                self._cleanup_cbs[job_id] = cleanup_cb
            self._project_active_jobs[project_id] = job_id
            self._lanes[lane].append(task)
            self._recompute_positions_locked(lane)
            depth = len(self._lanes[lane])
            snapshot = job.model_copy()
            self._conds[lane].notify()

        logger.info(
            "job_enqueued job_id=%s project_id=%s kind=%s lane=%s engine=%s queue_depth=%d",
            job_id, project_id, kind, lane, separation_engine.value, depth,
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
                key=lambda j: (0 if j.lane == "heavy" else 1, j.queued_at or ""),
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
        cleanup_cb: Optional[Callable[[], None]] = None
        should_resume_terminate = False
        with self._lock:
            job = self._jobs.get(job_id)
            evt = self._cancel_events.get(job_id)
            if not job or not evt:
                raise JobNotFoundError(job_id)
            if job.status in TERMINAL_STATUSES:
                return job.model_copy()

            evt.set()
            if job.status == "queued":
                # Remove immediately from lane & release project lock (zero stale 409 window)
                lane_dq = self._lanes[job.lane]
                removed: Optional[_QueuedTask] = None
                for t in list(lane_dq):
                    if t.job_id == job_id:
                        removed = t
                        lane_dq.remove(t)
                        break
                self._recompute_positions_locked(job.lane)
                if self._project_active_jobs.get(job.project_id) == job_id:
                    self._project_active_jobs.pop(job.project_id, None)
                job.status = "cancelled"
                job.stage = "Cancelado"
                job.sub_stage = "cancelled"
                job.queue_position = None
                job.cancellable = False
                job.paused_for_audio = False
                job.finished_at = _now_iso()
                self._prune_terminal_locked()
                cleanup_cb = self._cleanup_cbs.pop(job_id, None) or (removed.cleanup_cb if removed else None)
                snapshot = job.model_copy()
            else:
                job.stage = "Cancelando processamento..."
                job.sub_stage = "cancelling"
                job.cancellable = False
                should_resume_terminate = True
                snapshot = job.model_copy()

        if should_resume_terminate:
            self.playback_guard.resume_before_terminate(job_id)
        if cleanup_cb is not None:
            try:
                cleanup_cb()
            except Exception as exc:
                logger.warning("cleanup_cb failed on queued cancel job_id=%s: %s", job_id, exc)
        if snapshot.status == "cancelled":
            logger.info("job_cancelled_queued job_id=%s project_id=%s kind=%s", job_id, snapshot.project_id, snapshot.kind)
        return snapshot

    def delete_job(self, job_id: str) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                raise JobNotFoundError(job_id)
            if job.status not in TERMINAL_STATUSES:
                raise ProjectBusyError("Não é possível remover uma tarefa em andamento.")
            self._jobs.pop(job_id, None)
            self._cancel_events.pop(job_id, None)

    def clear_finished(self) -> int:
        with self._lock:
            to_del = [jid for jid, j in self._jobs.items() if j.status in TERMINAL_STATUSES]
            for jid in to_del:
                self._jobs.pop(jid, None)
                self._cancel_events.pop(jid, None)
            return len(to_del)

    def _update_job(self, job_id: str, **kwargs: Any) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return
            for k, v in kwargs.items():
                setattr(job, k, v)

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
                if not job.started_at:
                    job.started_at = _now_iso()
                job.progress = 2.0
                job.stage = "Iniciando..."
                job.sub_stage = "starting"
                job.cancellable = True
                early_exit = False
        if early_exit:
            self._run_cleanup_once(job_id)
            return

        queue_wait_sec = round(time.monotonic() - task.enqueued_mono, 2)
        t_start = time.monotonic()
        logger.info(
            "job_started job_id=%s project_id=%s kind=%s lane=%s engine=%s queue_wait_sec=%.2f threads=%d",
            job_id, project_id, task.kind, task.lane, task.separation_engine, queue_wait_sec, compute_bg_thread_cap(),
        )

        def progress_cb(pct: float, stage: str, detail: str, sub_stage: Optional[str] = None) -> None:
            sub = sub_stage or infer_sub_stage(stage, detail)
            self._update_job(
                job_id,
                progress=round(float(pct), 1),
                stage=stage,
                sub_stage=sub,
                detail=detail,
            )
            self.playback_guard.update_worker_sub_stage(job_id, sub)

        def process_cb(proc: Optional[subprocess.Popen[str]]) -> None:
            if proc is None:
                self.playback_guard.unregister_worker(job_id)
            else:
                with self._lock:
                    cur_sub = self._jobs[job_id].sub_stage if job_id in self._jobs else "loading_model"
                self.playback_guard.register_worker(job_id, proc, sub_stage=cur_sub)

        try:
            task.runner(cancel_evt, progress_cb, process_cb)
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
                    job.finished_at = _now_iso()
                self._prune_terminal_locked()
            logger.info(
                "job_completed job_id=%s project_id=%s kind=%s total_sec=%.2f",
                job_id, project_id, task.kind, total_sec,
            )
        except SeparationCancelledError as exc:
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
                    job.finished_at = _now_iso()
                self._prune_terminal_locked()
            logger.info("job_cancelled job_id=%s project_id=%s kind=%s", job_id, project_id, task.kind)
        except Exception as exc:
            logger.exception("job_failed job_id=%s project_id=%s kind=%s", job_id, project_id, task.kind)
            with self._lock:
                job = self._jobs.get(job_id)
                if job:
                    job.status = "failed"
                    job.stage = "Não foi possível concluir"
                    job.sub_stage = "failed"
                    job.error = str(exc)
                    job.detail = "Ocorreu um problema durante o processamento."
                    job.cancellable = False
                    job.paused_for_audio = False
                    job.finished_at = _now_iso()
                self._prune_terminal_locked()
        finally:
            self.playback_guard.unregister_worker(job_id)
            with self._lock:
                if self._project_active_jobs.get(project_id) == job_id:
                    self._project_active_jobs.pop(project_id, None)
            self._run_cleanup_once(job_id)

    def _worker_loop(self, lane: JobLane) -> None:
        cond = self._conds[lane]
        dq = self._lanes[lane]
        while not self._stop_evt.is_set():
            with self._lock:
                while not dq and not self._stop_evt.is_set():
                    cond.wait(timeout=0.5)
                if self._stop_evt.is_set():
                    return
                task = dq.popleft()
                self._recompute_positions_locked(lane)
                # Mark task in-flight BEFORE releasing lock so queued-cancel cannot race
                job = self._jobs.get(task.job_id)
                evt = self._cancel_events.get(task.job_id)
                if job and evt and not evt.is_set() and job.status == "queued":
                    job.status = "running"
                    job.queue_position = None
                    job.started_at = _now_iso()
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
