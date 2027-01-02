from __future__ import annotations

import inspect
import logging
import os
import subprocess
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, Dict, Optional, Tuple

import numpy as np

from ..models import SeparationEngine
from ..stems_catalog import CANONICAL_STEMS
from .local_backend import _terminate_process_group, detect_compute_device
from .spec import (
    PIPELINE_FINGERPRINT,
    PROTOCOL_VERSION,
    BackendUnavailableError,
    JobMetaCb,
    LocalSubStageCb,
    PermanentSeparationError,
    ProcessCb,
    ProgressCb,
    ResourceLimitSeparationError,
    SeparationBackend,
    SeparationCancelledError,
    SeparationOOMError,
    SeparationRequest,
    SeparationResult,
    SystemicCloudError,
)

logger = logging.getLogger(__name__)


@dataclass
class RemoteHeartbeatSnapshot:
    worker_id: str
    protocol_version: int
    worker_version: str
    pipeline_fingerprint: str
    gpu_name: str
    gpu_available: bool
    state: str  # "warming_up" | "idle" | "busy"
    age_sec: float
    active_job_id: Optional[str] = None


class PhaseAwareHedgePolicy:
    """Decides when to dispatch remotely, suppress local CPU, stall-hedge, or defer spawn."""

    def __init__(
        self,
        heartbeat_ttl_sec: float = 90.0,
        stall_timeout_sec: float = 45.0,
        poll_interval_sec: float = 0.25,
        expected_protocol_version: int = PROTOCOL_VERSION,
        expected_pipeline_fingerprint: str = PIPELINE_FINGERPRINT,
        monotonic_fn: Callable[[], float] = time.monotonic,
        is_live_playback_active: Optional[Callable[[], bool]] = None,
    ) -> None:
        self.heartbeat_ttl_sec = float(heartbeat_ttl_sec)
        self.stall_timeout_sec = float(stall_timeout_sec)
        self.poll_interval_sec = float(poll_interval_sec)
        self.expected_protocol_version = int(expected_protocol_version)
        self.expected_pipeline_fingerprint = expected_pipeline_fingerprint
        self.monotonic_fn = monotonic_fn
        self.is_live_playback_active = is_live_playback_active

    def should_dispatch_remote(
        self,
        heartbeat: Optional[RemoteHeartbeatSnapshot],
        request: SeparationRequest,
        local_device: str,
        circuit_open: bool,
    ) -> Tuple[bool, str]:
        if os.environ.get("MAESTRO_DISABLE_CLOUD_COLAB") == "1":
            return False, "cloud_disabled_env"
        if request.engine in (SeparationEngine.FAST_DSP, SeparationEngine.NONE):
            return False, "non_neural_engine"
        if request.retry_hint and request.retry_hint.get("force_local"):
            return False, "force_local_retry_hint"
        if local_device == "cuda":
            return False, "local_cuda_bypass"
        if circuit_open:
            return False, "circuit_breaker_open"
        if heartbeat is None:
            return False, "no_heartbeat"
        if heartbeat.age_sec > self.heartbeat_ttl_sec:
            return False, "stale_heartbeat"
        if not heartbeat.gpu_available:
            return False, "gpu_unavailable"
        if (
            heartbeat.protocol_version != self.expected_protocol_version
            or heartbeat.pipeline_fingerprint != self.expected_pipeline_fingerprint
        ):
            return False, "version_mismatch"
        return True, "warm_compatible_gpu"

    def is_stalled(self, last_progress_mono: float, now_mono: Optional[float] = None) -> bool:
        now = self.monotonic_fn() if now_mono is None else now_mono
        return (now - last_progress_mono) >= self.stall_timeout_sec

    def should_defer_local_spawn(self) -> bool:
        if self.is_live_playback_active is None:
            return False
        try:
            return bool(self.is_live_playback_active())
        except Exception:
            return False


class CloudRuntimeRegistry:
    """Process-wide singleton holding optional remote backend, auth, transport, and breaker."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self.remote_backend: Optional[Any] = None
        self.circuit_breaker: Optional[Any] = None
        self.hedge_policy: PhaseAwareHedgePolicy = PhaseAwareHedgePolicy()
        self.auth_service: Optional[Any] = None
        self.transport: Optional[Any] = None
        self.heartbeat_provider: Optional[Callable[[], Optional[RemoteHeartbeatSnapshot]]] = None

    def register_remote(
        self,
        *,
        remote_backend: Optional[Any],
        circuit_breaker: Optional[Any] = None,
        hedge_policy: Optional[PhaseAwareHedgePolicy] = None,
        auth_service: Optional[Any] = None,
        transport: Optional[Any] = None,
        heartbeat_provider: Optional[Callable[[], Optional[RemoteHeartbeatSnapshot]]] = None,
    ) -> None:
        with self._lock:
            self.remote_backend = remote_backend
            self.circuit_breaker = circuit_breaker
            if hedge_policy is not None:
                self.hedge_policy = hedge_policy
            self.auth_service = auth_service
            self.transport = transport
            self.heartbeat_provider = heartbeat_provider

    def clear(self) -> None:
        with self._lock:
            self.remote_backend = None
            self.circuit_breaker = None
            self.hedge_policy = PhaseAwareHedgePolicy()
            self.auth_service = None
            self.transport = None
            self.heartbeat_provider = None

    def is_circuit_open(self) -> bool:
        with self._lock:
            cb = self.circuit_breaker
        if cb is None:
            return False
        is_open_attr = getattr(cb, "is_open", None)
        if callable(is_open_attr):
            return bool(is_open_attr())
        if isinstance(is_open_attr, bool):
            return is_open_attr
        return False

    def get_heartbeat_snapshot(self) -> Optional[RemoteHeartbeatSnapshot]:
        with self._lock:
            provider = self.heartbeat_provider
            remote = self.remote_backend
        if provider is not None:
            return provider()
        if remote is not None:
            get_hb = getattr(remote, "get_heartbeat_snapshot", None)
            if callable(get_hb):
                return get_hb()
        return None


_REGISTRY_LOCK = threading.Lock()
_CLOUD_RUNTIME_REGISTRY: Optional[CloudRuntimeRegistry] = None


def get_cloud_runtime_registry() -> CloudRuntimeRegistry:
    global _CLOUD_RUNTIME_REGISTRY
    if _CLOUD_RUNTIME_REGISTRY is None:
        with _REGISTRY_LOCK:
            if _CLOUD_RUNTIME_REGISTRY is None:
                _CLOUD_RUNTIME_REGISTRY = CloudRuntimeRegistry()
    return _CLOUD_RUNTIME_REGISTRY


def reset_cloud_runtime_registry() -> CloudRuntimeRegistry:
    global _CLOUD_RUNTIME_REGISTRY
    with _REGISTRY_LOCK:
        _CLOUD_RUNTIME_REGISTRY = CloudRuntimeRegistry()
        return _CLOUD_RUNTIME_REGISTRY


def _validate_separation_result(
    result: SeparationResult,
    request: SeparationRequest,
    expected_fingerprint: str,
    *,
    require_fingerprint: bool = False,
) -> Optional[str]:
    """Validate structural integrity of a separation result before winner commit.

    Returns None when valid, otherwise a short error description.
    """
    if not isinstance(result.stems, dict):
        return "invalid_stems_container"
    for stem_key in CANONICAL_STEMS:
        if stem_key not in result.stems:
            return f"missing_stem:{stem_key}"
        arr = result.stems[stem_key]
        if not isinstance(arr, np.ndarray):
            return f"invalid_stem_type:{stem_key}"
        if arr.shape != (2, request.target_samples):
            return f"wrong_shape:{stem_key}:{arr.shape}"
        if not np.isfinite(arr).all():
            return f"non_finite:{stem_key}"
    if expected_fingerprint:
        if require_fingerprint and not result.pipeline_fingerprint:
            return "missing_pipeline_fingerprint"
        if result.pipeline_fingerprint and result.pipeline_fingerprint != expected_fingerprint:
            return f"fingerprint_mismatch:{result.pipeline_fingerprint}!={expected_fingerprint}"
    return None


def _call_backend_separate(
    backend: Any,
    request: SeparationRequest,
    progress_cb: Optional[ProgressCb],
    cancel_event: Optional[threading.Event],
    process_cb: Optional[ProcessCb] = None,
    local_sub_stage_cb: Optional[LocalSubStageCb] = None,
    job_meta_cb: Optional[JobMetaCb] = None,
) -> SeparationResult:
    kwargs: Dict[str, Any] = {
        "progress_cb": progress_cb,
        "cancel_event": cancel_event,
    }
    try:
        params = inspect.signature(backend.separate).parameters
    except (TypeError, ValueError):
        params = {}
    accepts_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
    if process_cb is not None and ("process_cb" in params or accepts_var_kw):
        kwargs["process_cb"] = process_cb
    if local_sub_stage_cb is not None and ("local_sub_stage_cb" in params or accepts_var_kw):
        kwargs["local_sub_stage_cb"] = local_sub_stage_cb
    if job_meta_cb is not None and ("job_meta_cb" in params or accepts_var_kw):
        kwargs["job_meta_cb"] = job_meta_cb
    return backend.separate(request, **kwargs)


def _is_circuit_open(circuit_breaker: Optional[Any]) -> bool:
    if circuit_breaker is None:
        return False
    is_open = getattr(circuit_breaker, "is_open", None)
    if callable(is_open):
        return bool(is_open())
    if isinstance(is_open, bool):
        return is_open
    return False


def _notify_circuit_breaker(circuit_breaker: Optional[Any], exc: SystemicCloudError) -> None:
    if circuit_breaker is None:
        return
    trip = getattr(circuit_breaker, "trip", None)
    if callable(trip):
        try:
            trip(reason=getattr(exc, "reason", "cloud_error"), self_healing=getattr(exc, "self_healing", True))
        except TypeError:
            try:
                trip(exc)
            except Exception:
                pass
        except Exception:
            pass


class RacingSeparationBackend:
    """Phase-aware adaptive hedged racing decorator over local and remote backends."""

    backend_id = "racing"

    def __init__(
        self,
        local_backend: SeparationBackend,
        remote_backend: Optional[Any],
        policy: Optional[PhaseAwareHedgePolicy] = None,
        circuit_breaker: Optional[Any] = None,
        heartbeat_provider: Optional[Callable[[], Optional[RemoteHeartbeatSnapshot]]] = None,
        local_device_fn: Callable[[], str] = detect_compute_device,
        expected_fingerprint: str = PIPELINE_FINGERPRINT,
        sleep_fn: Optional[Callable[[float], None]] = None,
    ) -> None:
        self.local_backend = local_backend
        self.remote_backend = remote_backend
        self.policy = policy or PhaseAwareHedgePolicy(expected_pipeline_fingerprint=expected_fingerprint)
        self.circuit_breaker = circuit_breaker
        self.heartbeat_provider = heartbeat_provider
        self.local_device_fn = local_device_fn
        self.expected_fingerprint = expected_fingerprint
        self.sleep_fn = sleep_fn

    def _get_heartbeat(self) -> Optional[RemoteHeartbeatSnapshot]:
        if self.heartbeat_provider is not None:
            return self.heartbeat_provider()
        if self.remote_backend is not None:
            getter = getattr(self.remote_backend, "get_heartbeat_snapshot", None)
            if callable(getter):
                return getter()
        return None

    def separate(
        self,
        request: SeparationRequest,
        progress_cb: Optional[ProgressCb] = None,
        cancel_event: Optional[threading.Event] = None,
        process_cb: Optional[ProcessCb] = None,
        local_sub_stage_cb: Optional[LocalSubStageCb] = None,
        job_meta_cb: Optional[JobMetaCb] = None,
    ) -> SeparationResult:
        def _emit_meta(meta: Dict[str, Any]) -> None:
            if job_meta_cb is not None:
                job_meta_cb(meta)

        if self.remote_backend is None:
            _emit_meta({"execution_mode": "local", "remote_actively_advancing": False})
            return _call_backend_separate(
                self.local_backend,
                request,
                progress_cb=progress_cb,
                cancel_event=cancel_event,
                process_cb=process_cb,
                local_sub_stage_cb=local_sub_stage_cb,
                job_meta_cb=job_meta_cb,
            )

        local_device = self.local_device_fn()
        circuit_open = _is_circuit_open(self.circuit_breaker)
        heartbeat = None
        if os.environ.get("MAESTRO_DISABLE_CLOUD_COLAB") != "1" and local_device != "cuda" and not circuit_open:
            heartbeat = self._get_heartbeat()

        dispatch_remote, skip_reason = self.policy.should_dispatch_remote(
            heartbeat=heartbeat,
            request=request,
            local_device=local_device,
            circuit_open=circuit_open,
        )
        if not dispatch_remote:
            _emit_meta({"execution_mode": "local", "remote_actively_advancing": False, "skip_reason": skip_reason})
            result = _call_backend_separate(
                self.local_backend,
                request,
                progress_cb=progress_cb,
                cancel_event=cancel_event,
                process_cb=process_cb,
                local_sub_stage_cb=local_sub_stage_cb,
                job_meta_cb=job_meta_cb,
            )
            result.race_log_meta = {
                "winner": "local",
                "local_spawned": True,
                "remote_stalled": False,
                "skip_reason": skip_reason,
            }
            return result

        # Warm compatible remote GPU heartbeat present -> start adaptive hedged race.
        _emit_meta({"execution_mode": "cloud", "remote_actively_advancing": True})

        remote_cancel = threading.Event()
        local_cancel = threading.Event()
        wake_event = threading.Event()
        winner_lock = threading.Lock()
        progress_lock = threading.Lock()

        state: Dict[str, Any] = {
            "winner_decided": False,
            "winner_leg": None,
            "winner_result": None,
            "remote_done": False,
            "remote_error": None,
            "remote_stalled": False,
            "remote_actively_advancing": True,
            "local_started": False,
            "local_done": False,
            "local_error": None,
            "local_unavailable": False,
            "propagate_oom": None,
            "last_remote_progress_mono": self.policy.monotonic_fn(),
            "max_pct": 0.0,
        }
        local_proc_holder: list[Optional[subprocess.Popen[str]]] = [None]
        local_proc_lock = threading.Lock()

        def _cleanup_local_proc() -> None:
            with local_proc_lock:
                proc = local_proc_holder[0]
                local_proc_holder[0] = None
            if proc is not None:
                try:
                    _terminate_process_group(proc)
                except Exception as exc:
                    logger.debug("Failed terminating losing local process: %s", exc)
                if process_cb is not None:
                    try:
                        process_cb(None)
                    except Exception:
                        pass

        def _local_process_cb(proc: Optional[subprocess.Popen[str]]) -> None:
            with local_proc_lock:
                if local_cancel.is_set() and proc is not None:
                    local_proc_holder[0] = None
                    should_kill = True
                else:
                    local_proc_holder[0] = proc
                    should_kill = False
            if should_kill and proc is not None:
                try:
                    _terminate_process_group(proc)
                except Exception:
                    pass
                if process_cb is not None:
                    process_cb(None)
                return
            if process_cb is not None:
                process_cb(proc)

        def _emit_monotonic_progress(pct: float, sub_stage: str, detail: str) -> None:
            if progress_cb is None:
                return
            with progress_lock:
                if state["winner_decided"]:
                    return
                clamped = max(state["max_pct"], min(1.0, float(pct)))
                state["max_pct"] = clamped
            progress_cb(clamped, sub_stage, detail)

        def _remote_progress_cb(pct: float, sub_stage: str, detail: str) -> None:
            # NEVER invoke local_sub_stage_cb for remote events (PlaybackGuardController isolation).
            now_mono = self.policy.monotonic_fn()
            with winner_lock:
                state["last_remote_progress_mono"] = now_mono
                state["remote_actively_advancing"] = True
            _emit_meta({"remote_actively_advancing": True})
            _emit_monotonic_progress(pct, sub_stage, detail)

        def _local_progress_cb(pct: float, sub_stage: str, detail: str) -> None:
            if local_sub_stage_cb is not None and not local_cancel.is_set():
                local_sub_stage_cb(sub_stage)
            if not local_cancel.is_set():
                _emit_monotonic_progress(pct, sub_stage, detail)

        def _run_remote() -> None:
            try:
                res = _call_backend_separate(
                    self.remote_backend,
                    request,
                    progress_cb=_remote_progress_cb,
                    cancel_event=remote_cancel,
                )
                with winner_lock:
                    if state["winner_decided"]:
                        return
                    err = _validate_separation_result(
                        res,
                        request,
                        self.expected_fingerprint,
                        require_fingerprint=True,
                    )
                    if err is not None:
                        logger.warning("Remote separation result failed validation: %s", err)
                        state["remote_error"] = PermanentSeparationError(
                            f"Resultado remoto inválido ({err})."
                        )
                        state["remote_actively_advancing"] = False
                        return
                    state["winner_decided"] = True
                    state["winner_leg"] = "remote"
                    state["winner_result"] = res
                    local_cancel.set()
                _cleanup_local_proc()
            except SeparationCancelledError:
                pass
            except (ResourceLimitSeparationError, SeparationOOMError) as exc:
                with winner_lock:
                    state["remote_error"] = exc
                    state["remote_actively_advancing"] = False
                    peers_queued = False
                    if request.has_queued_peers is not None:
                        try:
                            peers_queued = bool(request.has_queued_peers())
                        except Exception:
                            peers_queued = False
                    if (
                        peers_queued
                        and not _is_circuit_open(self.circuit_breaker)
                        and not state["local_started"]
                        and not state["winner_decided"]
                    ):
                        state["propagate_oom"] = (
                            exc
                            if isinstance(exc, ResourceLimitSeparationError)
                            else ResourceLimitSeparationError(str(exc))
                        )
            except SystemicCloudError as exc:
                _notify_circuit_breaker(self.circuit_breaker, exc)
                with winner_lock:
                    state["remote_error"] = exc
                    state["remote_actively_advancing"] = False
            except Exception as exc:
                with winner_lock:
                    state["remote_error"] = exc
                    state["remote_actively_advancing"] = False
            finally:
                with winner_lock:
                    state["remote_done"] = True
                wake_event.set()

        def _run_local() -> None:
            try:
                res = _call_backend_separate(
                    self.local_backend,
                    request,
                    progress_cb=_local_progress_cb,
                    cancel_event=local_cancel,
                    process_cb=_local_process_cb,
                    local_sub_stage_cb=None,
                    job_meta_cb=None,
                )
                with winner_lock:
                    if state["winner_decided"]:
                        return
                    err = _validate_separation_result(
                        res,
                        request,
                        self.expected_fingerprint,
                        require_fingerprint=False,
                    )
                    if err is not None:
                        logger.warning("Local separation result failed validation: %s", err)
                        state["local_error"] = PermanentSeparationError(
                            f"Resultado local inválido ({err})."
                        )
                        return
                    state["winner_decided"] = True
                    state["winner_leg"] = "local"
                    state["winner_result"] = res
                    remote_cancel.set()
            except BackendUnavailableError as exc:
                with winner_lock:
                    state["local_unavailable"] = True
                    state["local_error"] = exc
            except SeparationCancelledError:
                pass
            except Exception as exc:
                with winner_lock:
                    state["local_error"] = exc
            finally:
                with winner_lock:
                    state["local_done"] = True
                wake_event.set()

        remote_thread = threading.Thread(target=_run_remote, daemon=True, name="maestro-race-remote")
        local_thread: Optional[threading.Thread] = None
        remote_thread.start()

        try:
            while True:
                if cancel_event is not None and cancel_event.is_set():
                    remote_cancel.set()
                    local_cancel.set()
                    _cleanup_local_proc()
                    raise SeparationCancelledError("Separação cancelada pelo usuário.")

                spawn_local_now = False
                with winner_lock:
                    if state["winner_decided"]:
                        break
                    if state["propagate_oom"] is not None:
                        oom_exc = state["propagate_oom"]
                        remote_cancel.set()
                        local_cancel.set()
                        raise oom_exc

                    remote_done = state["remote_done"]
                    local_started = state["local_started"]
                    local_done = state["local_done"]
                    stalled = (not remote_done) and self.policy.is_stalled(state["last_remote_progress_mono"])
                    if stalled and not state["remote_stalled"]:
                        state["remote_stalled"] = True
                        state["remote_actively_advancing"] = False

                    if local_started and local_done and remote_done:
                        break

                    if not local_started and (stalled or remote_done):
                        state["remote_actively_advancing"] = False
                        if not self.policy.should_defer_local_spawn():
                            state["local_started"] = True
                            spawn_local_now = True

                if spawn_local_now:
                    _emit_meta(
                        {
                            "remote_actively_advancing": False,
                            "execution_mode": "local" if state["remote_done"] else "racing",
                        }
                    )
                    local_thread = threading.Thread(target=_run_local, daemon=True, name="maestro-race-local")
                    local_thread.start()
                    continue

                if stalled or remote_done:
                    _emit_meta({"remote_actively_advancing": False})

                if self.sleep_fn is not None:
                    self.sleep_fn(self.policy.poll_interval_sec)
                else:
                    wake_event.wait(timeout=self.policy.poll_interval_sec)
                    wake_event.clear()
        finally:
            if state["winner_decided"]:
                if state["winner_leg"] == "remote":
                    local_cancel.set()
                    _cleanup_local_proc()
                else:
                    remote_cancel.set()

        # Brief cleanup join for threads without hanging indefinitely on slow remote I/O.
        if local_thread is not None:
            local_thread.join(timeout=2.0)
        remote_thread.join(timeout=2.0)

        if cancel_event is not None and cancel_event.is_set():
            raise SeparationCancelledError("Separação cancelada pelo usuário.")

        winner_result: Optional[SeparationResult] = state["winner_result"]
        if winner_result is not None:
            winner_result.race_log_meta = {
                "winner": state["winner_leg"],
                "local_spawned": bool(state["local_started"]),
                "remote_stalled": bool(state["remote_stalled"]),
                "remote_error": repr(state["remote_error"]) if state["remote_error"] else None,
                "local_error": repr(state["local_error"]) if state["local_error"] else None,
                "skip_reason": None,
            }
            return winner_result

        if state["local_unavailable"] and state["remote_error"] is not None:
            raise state["remote_error"]
        if state["local_error"] is not None:
            raise state["local_error"]
        if state["remote_error"] is not None:
            raise state["remote_error"]
        raise PermanentSeparationError("Nenhum backend de separação concluiu o processamento.")
