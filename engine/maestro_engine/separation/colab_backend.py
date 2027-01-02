from __future__ import annotations

import logging
import random
import tempfile
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from ..audio_io import load_audio_stereo, pad_or_trim
from ..models import CloudHealthInfo
from .colab_protocol import (
    HEARTBEAT_TTL_SEC,
    JOB_LEASE_TTL_SEC,
    DriveRootMeta,
    SlotEntry,
    SlotJobManifest,
    SlotStatusManifest,
    WorkerHeartbeat,
    pack_input_archive,
    parse_utc_iso,
    unpack_stems_archive,
    utc_now_iso,
)
from .drive_transport import (
    DriveAuthError,
    DriveNotFoundError,
    DriveQuotaExceededError,
    DriveTransientError,
    DriveTransport,
)
from .google_auth import GoogleAuthService, GoogleReauthRequiredError
from .racing_backend import RemoteHeartbeatSnapshot
from .spec import (
    CASCADE_REQUIRED_ARTIFACTS,
    PIPELINE_FINGERPRINT,
    PROTOCOL_VERSION,
    PermanentSeparationError,
    ProgressCb,
    ResourceLimitSeparationError,
    RetryableSeparationError,
    SeparationCancelledError,
    SeparationRequest,
    SeparationResult,
    SystemicCloudError,
)

logger = logging.getLogger(__name__)

QUOTA_MIN_UNCACHED_BYTES = 3 * 1024 * 1024 * 1024  # 3 GiB
QUOTA_MIN_CACHED_BYTES = 1 * 1024 * 1024 * 1024  # 1 GiB
POLL_BASE_SEC = 4.0
POLL_JITTER_FRAC = 0.20
NON_SELF_HEALING_REASONS = frozenset({"quota_full", "reauth_required", "version_mismatch"})


class CloudCircuitBreaker:
    """Tracks cloud outages: non-self-healing faults stay open until reset; transient faults recover."""

    def __init__(
        self,
        *,
        transient_threshold: int = 3,
        cooldown_sec: float = 120.0,
        monotonic_fn: Callable[[], float] = time.monotonic,
    ) -> None:
        self._lock = threading.Lock()
        self._transient_threshold = int(transient_threshold)
        self._cooldown_sec = float(cooldown_sec)
        self._monotonic = monotonic_fn
        self._consecutive_transient = 0
        self._open_reason: Optional[str] = None
        self._self_healing = True
        self._reopen_after_mono: float = 0.0

    @property
    def reason(self) -> Optional[str]:
        with self._lock:
            self._check_half_open_locked()
            return self._open_reason

    def _check_half_open_locked(self) -> None:
        if self._open_reason is not None and self._self_healing:
            if self._monotonic() >= self._reopen_after_mono:
                self._open_reason = None
                self._consecutive_transient = 0

    def is_open(self) -> bool:
        with self._lock:
            self._check_half_open_locked()
            return self._open_reason is not None

    def trip(self, reason: str = "cloud_error", self_healing: bool = True) -> None:
        with self._lock:
            effective_self_healing = bool(self_healing and reason not in NON_SELF_HEALING_REASONS)
            self._open_reason = reason
            self._self_healing = effective_self_healing
            self._reopen_after_mono = (
                self._monotonic() + self._cooldown_sec if effective_self_healing else float("inf")
            )

    def record_transient_failure(self, reason: str = "transient_error") -> bool:
        with self._lock:
            self._consecutive_transient += 1
            if self._consecutive_transient >= self._transient_threshold:
                self._open_reason = reason
                self._self_healing = True
                self._reopen_after_mono = self._monotonic() + self._cooldown_sec
                return True
            return False

    def record_success(self) -> None:
        with self._lock:
            self._consecutive_transient = 0
            if self._self_healing:
                self._open_reason = None

    def reset(self, *, only_reason: Optional[str] = None) -> None:
        with self._lock:
            if only_reason is not None and self._open_reason != only_reason:
                return
            self._open_reason = None
            self._self_healing = True
            self._consecutive_transient = 0
            self._reopen_after_mono = 0.0


class ColabDriveSeparationBackend:
    """Executes stem separation on a user's Google Colab T4 via pure Drive v3 REST API."""

    backend_id = "colab_gpu"

    def __init__(
        self,
        *,
        auth_service: GoogleAuthService,
        transport: DriveTransport,
        circuit_breaker: Optional[CloudCircuitBreaker] = None,
        poll_interval_sec: float = POLL_BASE_SEC,
        monotonic_fn: Callable[[], float] = time.monotonic,
        sleep_fn: Optional[Callable[[float], None]] = None,
        now_utc_fn: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    ) -> None:
        self.auth_service = auth_service
        self.transport = transport
        self.circuit_breaker = circuit_breaker or CloudCircuitBreaker(monotonic_fn=monotonic_fn)
        self.poll_interval_sec = float(poll_interval_sec)
        self._monotonic = monotonic_fn
        self._sleep = sleep_fn
        self._now_utc = now_utc_fn
        self._meta_lock = threading.Lock()
        self._active_slot_lock = threading.Lock()
        self._active_job_nonce: Optional[str] = None
        self._active_slot: Optional[SlotEntry] = None
        self._active_disposable_ids: List[str] = []

    def _sleep_cancelable(self, delay_sec: float, cancel_event: Optional[threading.Event]) -> None:
        if self._sleep is not None:
            self._sleep(delay_sec)
            return
        if cancel_event is not None:
            cancel_event.wait(timeout=delay_sec)
        else:
            time.sleep(delay_sec)

    def _current_meta_from_state(self) -> Optional[DriveRootMeta]:
        st = self.auth_service.get_state()
        if not st.root_folder_id or not st.slots:
            return None
        return DriveRootMeta(
            root_folder_id=st.root_folder_id,
            heartbeat_file_id=st.heartbeat_file_id or "",
            queue_folder_id=st.queue_folder_id or "",
            cache_folder_id=st.cache_folder_id or "",
            slots=[SlotEntry.from_dict(s) for s in st.slots],
            cache_file_ids=dict(st.cache_file_ids),
        )

    def _persist_meta_to_state(self, meta: DriveRootMeta) -> None:
        st = self.auth_service.get_state()
        st.root_folder_id = meta.root_folder_id
        st.heartbeat_file_id = meta.heartbeat_file_id
        st.queue_folder_id = meta.queue_folder_id
        st.cache_folder_id = meta.cache_folder_id
        st.slots = [s.to_dict() for s in meta.slots]
        st.cache_file_ids = dict(meta.cache_file_ids)
        self.auth_service.save_state(st)

    def ensure_provisioned(self) -> DriveRootMeta:
        with self._meta_lock:
            existing = self._current_meta_from_state()
            meta = self.transport.ensure_workspace_layout(existing)
            self._persist_meta_to_state(meta)
            return meta

    def read_heartbeat(self) -> Optional[WorkerHeartbeat]:
        if not self.auth_service.is_connected():
            return None
        st = self.auth_service.get_state()
        hb_id = st.heartbeat_file_id
        if not hb_id:
            try:
                meta = self.ensure_provisioned()
                hb_id = meta.heartbeat_file_id
            except Exception:
                return None
        try:
            raw = self.transport.read_json(hb_id)
        except DriveNotFoundError:
            try:
                meta = self.ensure_provisioned()
                raw = self.transport.read_json(meta.heartbeat_file_id)
            except Exception:
                return None
        except Exception as exc:
            logger.debug("Failed reading worker heartbeat: %s", exc)
            return None
        if not raw:
            return None
        return WorkerHeartbeat.from_dict(raw)

    def get_heartbeat_snapshot(self) -> Optional[RemoteHeartbeatSnapshot]:
        hb = self.read_heartbeat()
        if hb is None:
            return None
        return hb.to_snapshot(now_utc=self._now_utc())

    def get_cache_size_bytes(self) -> int:
        if not self.auth_service.is_connected():
            return 0
        st = self.auth_service.get_state()
        if not st.cache_folder_id:
            return 0
        try:
            children = self.transport.list_children(st.cache_folder_id)
            return sum(max(0, c.size_bytes) for c in children)
        except Exception:
            return 0

    def get_cloud_health_info(self) -> CloudHealthInfo:
        configured = self.auth_service.is_configured()
        st = self.auth_service.get_state()
        connected = self.auth_service.is_connected()
        if st.reauth_required:
            return CloudHealthInfo(
                configured=configured,
                connected=False,
                email=st.email,
                worker_status="reauth_required",
                circuit_open_reason=self.circuit_breaker.reason or "reauth_required",
                headless_token_warning=self.auth_service.headless_token_warning,
            )
        if not connected:
            return CloudHealthInfo(
                configured=configured,
                connected=False,
                email=None,
                worker_status="disconnected",
                circuit_open_reason=self.circuit_breaker.reason,
                headless_token_warning=self.auth_service.headless_token_warning,
            )

        hb = self.read_heartbeat()
        worker_status = "waiting_worker"
        gpu_name: Optional[str] = None
        if hb is not None:
            age = hb.age_sec(now_utc=self._now_utc())
            if age <= HEARTBEAT_TTL_SEC:
                gpu_name = hb.gpu_name or None
                if hb.protocol_version != PROTOCOL_VERSION or hb.pipeline_fingerprint != PIPELINE_FINGERPRINT:
                    worker_status = "version_mismatch"
                elif not hb.gpu_available:
                    worker_status = "gpu_unavailable"
                elif hb.state == "warming_up":
                    worker_status = "warming_up"
                else:
                    worker_status = "ready"

        return CloudHealthInfo(
            configured=configured,
            connected=True,
            email=st.email,
            worker_status=worker_status,
            colab_gpu_name=gpu_name,
            cache_size_bytes=self.get_cache_size_bytes(),
            circuit_open_reason=self.circuit_breaker.reason,
            headless_token_warning=self.auth_service.headless_token_warning,
        )

    def clear_model_cache(self) -> Dict[str, int]:
        if not self.auth_service.is_connected():
            raise GoogleReauthRequiredError("Conta Google não conectada.")
        meta = self.ensure_provisioned()
        deleted_count = 0
        reclaimed_bytes = 0
        new_cache_ids: Dict[str, str] = {}

        for fname in CASCADE_REQUIRED_ARTIFACTS:
            fid = meta.cache_file_ids.get(fname)
            if fid:
                try:
                    entry = self.transport.stat_file(fid)
                    if entry.size_bytes > 0:
                        reclaimed_bytes += entry.size_bytes
                    self.transport.delete_file_permanent(fid)
                    deleted_count += 1
                except DriveNotFoundError:
                    pass
            new_fid = self.transport.create_binary_file(
                meta.cache_folder_id, fname, mime_type="application/octet-stream"
            )
            new_cache_ids[fname] = new_fid

        meta.cache_file_ids = new_cache_ids
        root_meta = self.transport.find_root_meta()
        if root_meta is not None:
            # Best-effort update of meta.json in Drive root
            try:
                children = self.transport.list_children(meta.root_folder_id)
                for c in children:
                    if c.name == "meta.json":
                        self.transport.write_json_in_place(c.file_id, meta.to_dict())
                        break
            except Exception as exc:
                logger.warning("Failed updating meta.json after cache clear: %s", exc)
        self._persist_meta_to_state(meta)
        self.circuit_breaker.reset(only_reason="quota_full")
        return {"deleted_count": deleted_count, "reclaimed_bytes": reclaimed_bytes}

    def sweep_expired_slots(self) -> Dict[str, int]:
        if not self.auth_service.is_connected():
            return {"reset_slots": 0, "deleted_orphans": 0}
        now = self._now_utc()
        meta = self.ensure_provisioned()
        reset_slots = 0
        deleted_orphans = 0
        has_active_foreign_lease = False

        for slot in meta.slots:
            raw_job = self.transport.read_json(slot.job_file_id)
            if not raw_job:
                continue
            jm = SlotJobManifest.from_dict(raw_job)
            if jm.state in ("pending", "draining"):
                if jm.is_lease_expired(now):
                    for dfid in (jm.input_file_id, jm.stems_file_id):
                        if dfid:
                            self.transport.delete_file_permanent(dfid)
                            deleted_orphans += 1
                    self.transport.write_json_in_place(
                        slot.job_file_id, {"state": "idle", "cancel_requested": False}
                    )
                    self.transport.write_json_in_place(slot.status_file_id, {"state": "idle"})
                    reset_slots += 1
                else:
                    has_active_foreign_lease = True

        if not has_active_foreign_lease and meta.queue_folder_id:
            for entry in self.transport.list_children(meta.queue_folder_id):
                if not (entry.name.startswith("input_") or entry.name.startswith("stems_")):
                    continue
                if not entry.name.endswith(".zip"):
                    continue
                mod_dt = parse_utc_iso(entry.modified_time_utc)
                if mod_dt is None or (now - mod_dt).total_seconds() >= JOB_LEASE_TTL_SEC:
                    self.transport.delete_file_permanent(entry.file_id)
                    deleted_orphans += 1

        return {"reset_slots": reset_slots, "deleted_orphans": deleted_orphans}

    def signal_active_job_cancel(self, timeout_sec: float = 1.0) -> int:
        with self._active_slot_lock:
            slot = self._active_slot
            nonce = self._active_job_nonce
            disposables = list(self._active_disposable_ids)
        if slot is None or not nonce:
            return 0
        try:
            raw = self.transport.read_json(slot.job_file_id) or {}
            jm = SlotJobManifest.from_dict(raw)
            if jm.job_nonce == nonce:
                jm.state = "draining"
                jm.cancel_requested = True
                self.transport.write_json_in_place(slot.job_file_id, jm.to_dict())
            for dfid in disposables:
                self.transport.delete_file_permanent(dfid)
            return 1
        except Exception as exc:
            logger.debug("signal_active_job_cancel failed: %s", exc)
            return 0

    def _delete_disposables_async(self, file_ids: List[str]) -> None:
        ids = [fid for fid in file_ids if fid]
        if not ids:
            return
        for fid in ids:
            try:
                self.transport.delete_file_permanent(fid)
            except Exception as exc:
                logger.warning("Failed deleting disposable Drive file %s: %s", fid, exc)

    def separate(
        self,
        request: SeparationRequest,
        progress_cb: Optional[ProgressCb] = None,
        cancel_event: Optional[threading.Event] = None,
        process_cb: Optional[Any] = None,
    ) -> SeparationResult:
        t0 = self._monotonic()
        if cancel_event is not None and cancel_event.is_set():
            raise SeparationCancelledError("Separação cancelada pelo usuário.")

        try:
            meta = self.ensure_provisioned()
        except GoogleReauthRequiredError as exc:
            self.circuit_breaker.trip("reauth_required", self_healing=False)
            raise SystemicCloudError(str(exc), reason="reauth_required", self_healing=False) from exc
        except DriveAuthError as exc:
            self.circuit_breaker.trip("reauth_required", self_healing=False)
            raise SystemicCloudError(str(exc), reason="reauth_required", self_healing=False) from exc
        except DriveQuotaExceededError as exc:
            self.circuit_breaker.trip("quota_full", self_healing=False)
            raise SystemicCloudError(str(exc), reason="quota_full", self_healing=False) from exc

        hb = self.read_heartbeat()
        now = self._now_utc()
        if hb is None or hb.age_sec(now) > HEARTBEAT_TTL_SEC:
            raise RetryableSeparationError("Acelerador na nuvem indisponível no momento.")
        if hb.protocol_version != PROTOCOL_VERSION or hb.pipeline_fingerprint != PIPELINE_FINGERPRINT:
            self.circuit_breaker.trip("version_mismatch", self_healing=False)
            raise SystemicCloudError(
                "Atualize o acelerador na nuvem para continuar.",
                reason="version_mismatch",
                self_healing=False,
            )
        if not hb.gpu_available:
            raise RetryableSeparationError("Acelerador na nuvem sem suporte gráfico disponível.")

        # Quota guard before uploading input zip
        quota = self.transport.get_storage_quota()
        models_cached = len(set(hb.cached_models)) >= len(CASCADE_REQUIRED_ARTIFACTS)
        min_free = QUOTA_MIN_CACHED_BYTES if models_cached else QUOTA_MIN_UNCACHED_BYTES
        if not quota.unlimited and quota.free_bytes is not None and quota.free_bytes < min_free:
            self.circuit_breaker.trip("quota_full", self_healing=False)
            raise SystemicCloudError(
                "Espaço insuficiente no Google Drive para processar na nuvem.",
                reason="quota_full",
                self_healing=False,
            )

        if not meta.slots:
            raise RetryableSeparationError("Nenhum slot configurado na nuvem.")
        slot = meta.slots[0]
        client_instance_id = self.auth_service.get_state().client_instance_id

        # Slot lease & draining quarantine fencing
        cur_job_raw = self.transport.read_json(slot.job_file_id) or {}
        cur_job = SlotJobManifest.from_dict(cur_job_raw)
        if cur_job.state in ("pending", "draining") and not cur_job.is_lease_expired(now):
            if cur_job.state == "draining" and hb.active_job_id == cur_job.job_id:
                raise RetryableSeparationError("Slot na nuvem aguardando liberação.")
            if cur_job.client_instance_id and cur_job.client_instance_id != client_instance_id:
                raise RetryableSeparationError("Slot na nuvem em uso por outra sessão.")

        job_nonce = uuid.uuid4().hex[:16]
        job_id = request.job_id or f"job_{uuid.uuid4().hex[:10]}"
        input_file_id = ""
        stems_file_id = ""
        clean_finish = False

        with tempfile.TemporaryDirectory(prefix="maestro_colab_") as td:
            tmp_dir = Path(td)
            input_zip = tmp_dir / f"input_{job_nonce}.zip"
            stems_zip = tmp_dir / f"stems_{job_nonce}.zip"

            full_audio, _ = load_audio_stereo(request.canonical_wav_path, sr=request.sample_rate)
            full_audio = pad_or_trim(full_audio, request.target_samples)
            input_size, input_sha256 = pack_input_archive(
                full_audio,
                request.sample_rate,
                input_zip,
                job_id=job_id,
                job_nonce=job_nonce,
                engine=request.engine.value,
                target_samples=request.target_samples,
            )

            try:
                input_file_id = self.transport.create_binary_file(
                    meta.queue_folder_id, f"input_{job_nonce}.zip", mime_type="application/zip"
                )
                stems_file_id = self.transport.create_binary_file(
                    meta.queue_folder_id, f"stems_{job_nonce}.zip", mime_type="application/zip"
                )
            except DriveQuotaExceededError as exc:
                self.circuit_breaker.trip("quota_full", self_healing=False)
                self._delete_disposables_async([input_file_id, stems_file_id])
                raise SystemicCloudError(str(exc), reason="quota_full", self_healing=False) from exc

            with self._active_slot_lock:
                self._active_slot = slot
                self._active_job_nonce = job_nonce
                self._active_disposable_ids = [input_file_id, stems_file_id]

            try:
                t_up = self._monotonic()
                if progress_cb:
                    progress_cb(0.05, "uploading_cloud", "Enviando para a nuvem")

                def _on_up(sent: int, total: int) -> None:
                    if progress_cb and total > 0:
                        progress_cb(0.05 + 0.20 * (sent / total), "uploading_cloud", "Enviando para a nuvem")

                self.transport.upload_file_in_place(
                    input_file_id, input_zip, mime_type="application/zip", progress_cb=_on_up
                )
                drive_upload_sec = round(self._monotonic() - t_up, 2)

                lease_exp = (self._now_utc() + timedelta(seconds=JOB_LEASE_TTL_SEC)).isoformat()
                manifest = SlotJobManifest(
                    state="pending",
                    protocol_version=PROTOCOL_VERSION,
                    pipeline_fingerprint=PIPELINE_FINGERPRINT,
                    client_instance_id=client_instance_id,
                    job_id=job_id,
                    attempt=request.attempt,
                    job_nonce=job_nonce,
                    engine=request.engine.value,
                    sample_rate=request.sample_rate,
                    target_samples=request.target_samples,
                    input_file_id=input_file_id,
                    input_size=input_size,
                    input_sha256=input_sha256,
                    stems_file_id=stems_file_id,
                    lease_expires_at_utc=lease_exp,
                    cancel_requested=False,
                    retry_hint=dict(request.retry_hint or {}),
                )
                self.transport.write_json_in_place(slot.status_file_id, {"state": "idle", "job_nonce": job_nonce})
                self.transport.write_json_in_place(slot.job_file_id, manifest.to_dict())

                t_wait = self._monotonic()
                colab_queue_wait_sec = 0.0
                claimed = False
                transient_errors = 0

                while True:
                    if cancel_event is not None and cancel_event.is_set():
                        raise SeparationCancelledError("Separação cancelada pelo usuário.")

                    jitter = 1.0 + random.uniform(-POLL_JITTER_FRAC, POLL_JITTER_FRAC)
                    self._sleep_cancelable(self.poll_interval_sec * jitter, cancel_event)
                    if cancel_event is not None and cancel_event.is_set():
                        raise SeparationCancelledError("Separação cancelada pelo usuário.")

                    try:
                        status_raw = self.transport.read_json(slot.status_file_id)
                        transient_errors = 0
                    except DriveTransientError as exc:
                        transient_errors += 1
                        if self.circuit_breaker.record_transient_failure("drive_transient"):
                            raise SystemicCloudError(str(exc), reason="drive_transient", self_healing=True) from exc
                        if transient_errors >= 5:
                            raise RetryableSeparationError(str(exc)) from exc
                        continue

                    if not status_raw:
                        continue
                    status = SlotStatusManifest.from_dict(status_raw)
                    if status.job_nonce != job_nonce:
                        continue

                    if status.state in ("claimed", "separating", "uploading") and not claimed:
                        claimed = True
                        colab_queue_wait_sec = round(self._monotonic() - t_wait, 2)

                    if status.state == "separating" and progress_cb:
                        progress_cb(
                            0.25 + 0.50 * max(0.0, min(1.0, status.pct / 100.0)),
                            "separating_cloud",
                            "Separando na nuvem",
                        )
                    elif status.state == "uploading" and progress_cb:
                        progress_cb(0.78, "separating_cloud", "Separando na nuvem")
                    elif status.state == "completed":
                        break
                    elif status.state == "cancelled":
                        raise SeparationCancelledError("Separação cancelada na nuvem.")
                    elif status.state == "failed":
                        code = str(status.error_code or "runtime_error")
                        detail = str(status.error_detail or "Falha durante separação na nuvem.")
                        if code == "CUDA_OOM":
                            raise ResourceLimitSeparationError(detail)
                        if code in ("version_mismatch", "invalid_input", "permanent"):
                            raise PermanentSeparationError(detail)
                        raise RetryableSeparationError(detail)

                t_dl = self._monotonic()
                if progress_cb:
                    progress_cb(0.82, "downloading_cloud", "Baixando instrumentos")

                def _on_dl(got: int, total: int) -> None:
                    if progress_cb and total > 0:
                        progress_cb(0.82 + 0.16 * (got / total), "downloading_cloud", "Baixando instrumentos")

                self.transport.download_file(stems_file_id, stems_zip, progress_cb=_on_dl)
                drive_download_sec = round(self._monotonic() - t_dl, 2)

                if progress_cb:
                    progress_cb(0.99, "cloud_handoff", "Recebendo resultado da nuvem")

                stems, telemetry = unpack_stems_archive(
                    stems_zip,
                    expected_sr=request.sample_rate,
                    target_samples=request.target_samples,
                    expected_sha256=status.stems_sha256 or None,
                    expected_job_nonce=job_nonce,
                    expected_fingerprint=PIPELINE_FINGERPRINT,
                )
                self.circuit_breaker.record_success()
                clean_finish = True

                gpu_name = str(telemetry.get("colab_gpu_name") or hb.gpu_name or "gpu")
                colab_infer_sec = float(telemetry.get("colab_infer_sec") or 0.0)
                return SeparationResult(
                    stems=stems,
                    engine_used=request.engine.value,
                    backend_id=self.backend_id,
                    models_used=list(telemetry.get("models_used") or []),
                    device=f"colab_{gpu_name.lower().replace(' ', '_')}",
                    residual_policy=str(telemetry.get("residual_policy") or "harmonic_bed_3stage_ft"),
                    harmonic_bed_snr_db=telemetry.get("harmonic_bed_snr_db"),
                    alignment_lag_samples=int(telemetry.get("alignment_lag_samples") or 0),
                    separate_sec=round(self._monotonic() - t0, 2),
                    stage_alignment_lags_samples=dict(telemetry.get("stage_alignment_lags_samples") or {}),
                    stage_lag_confidences=dict(telemetry.get("stage_lag_confidences") or {}),
                    stage_pre_residual_snr_db=dict(telemetry.get("stage_pre_residual_snr_db") or {}),
                    warnings=list(telemetry.get("warnings") or []),
                    pipeline_fingerprint=str(telemetry.get("pipeline_fingerprint") or PIPELINE_FINGERPRINT),
                    colab_gpu_name=gpu_name,
                    colab_worker_version=hb.worker_version,
                    stage_timings_sec={
                        "drive_upload": drive_upload_sec,
                        "colab_queue_wait": colab_queue_wait_sec,
                        "colab_infer": colab_infer_sec,
                        "drive_download": drive_download_sec,
                    },
                )
            except DriveQuotaExceededError as exc:
                self.circuit_breaker.trip("quota_full", self_healing=False)
                raise SystemicCloudError(str(exc), reason="quota_full", self_healing=False) from exc
            except (DriveAuthError, GoogleReauthRequiredError) as exc:
                self.circuit_breaker.trip("reauth_required", self_healing=False)
                raise SystemicCloudError(str(exc), reason="reauth_required", self_healing=False) from exc
            except ValueError as exc:
                raise PermanentSeparationError(f"Resultado remoto inválido: {exc}") from exc
            finally:
                with self._active_slot_lock:
                    self._active_slot = None
                    self._active_job_nonce = None
                    self._active_disposable_ids = []
                try:
                    if clean_finish:
                        self.transport.write_json_in_place(
                            slot.job_file_id, {"state": "idle", "cancel_requested": False}
                        )
                    else:
                        self.transport.write_json_in_place(
                            slot.job_file_id,
                            {
                                "state": "draining",
                                "client_instance_id": client_instance_id,
                                "job_id": job_id,
                                "job_nonce": job_nonce,
                                "lease_expires_at_utc": (
                                    self._now_utc() + timedelta(seconds=JOB_LEASE_TTL_SEC)
                                ).isoformat(),
                                "cancel_requested": True,
                            },
                        )
                except Exception as exc:
                    logger.debug("Failed releasing/quarantining slot_0: %s", exc)
                self._delete_disposables_async([input_file_id, stems_file_id])
