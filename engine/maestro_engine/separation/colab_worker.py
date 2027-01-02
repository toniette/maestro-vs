"""Google Colab GPU worker CLI communicating strictly via Drive v3 REST API (zero FUSE)."""

from __future__ import annotations

import argparse
import logging
import os
import shutil
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from ..audio_io import save_audio_wav
from ..models import SeparationEngine
from .colab_protocol import (
    JOB_LEASE_TTL_SEC,
    DriveRootMeta,
    SlotEntry,
    SlotJobManifest,
    SlotStatusManifest,
    WorkerHeartbeat,
    pack_stems_archive,
    parse_utc_iso,
    unpack_input_archive,
    utc_now_iso,
)
from .drive_transport import DriveTransport, HttpxDriveTransport
from .local_backend import (
    LocalAudioSeparatorBackend,
    LocalDemucsBackend,
    get_cached_roformer_models,
    is_model_file_valid,
    prefetch_model_if_needed,
)
from .spec import (
    BS_ROFORMER_6S_MODEL,
    BS_ROFORMER_RESURRECTION_MODEL,
    CASCADE_REQUIRED_ARTIFACTS,
    HTDEMUCS_FT_MODEL,
    PIPELINE_FINGERPRINT,
    PROTOCOL_VERSION,
    WORKER_CODE_VERSION,
    SeparationCancelledError,
    SeparationOOMError,
    SeparationRequest,
)

logger = logging.getLogger(__name__)


def detect_colab_gpu() -> Tuple[bool, str, float]:
    """Return (gpu_available, gpu_name, vram_gb)."""
    try:
        import torch  # type: ignore

        if torch.cuda.is_available():
            props = torch.cuda.get_device_properties(0)
            name = str(props.name)
            vram_gb = round(float(props.total_memory) / (1024 ** 3), 2)
            return True, name, vram_gb
    except Exception as exc:
        logger.debug("CUDA detection failed: %s", exc)
    return False, "cpu", 0.0


def build_colab_token_provider() -> Callable[..., str]:
    """Authenticate inside Google Colab via google.auth.default() (zero drive.mount FUSE)."""
    import google.auth  # type: ignore
    from google.auth.transport.requests import Request  # type: ignore

    creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/drive"])
    lock = threading.Lock()

    def _get_token(force_refresh: bool = False) -> str:
        with lock:
            if force_refresh or not creds.valid or not creds.token:
                creds.refresh(Request())
            return str(creds.token)

    return _get_token


def _is_oom_exception(exc: BaseException) -> bool:
    if isinstance(exc, (SeparationOOMError, MemoryError)):
        return True
    if type(exc).__name__ == "OutOfMemoryError":
        return True
    msg = str(exc).lower()
    return "out of memory" in msg or "cuda error: out of memory" in msg


def _default_backend_selector(engine: SeparationEngine) -> Any:
    if engine in (SeparationEngine.BS_ROFORMER_CASCADE, SeparationEngine.BS_ROFORMER_SW):
        return LocalAudioSeparatorBackend()
    return LocalDemucsBackend()


def _model_for_artifact(fname: str) -> str:
    if fname.startswith("bs_roformer_instrumental_resurrection") or fname.startswith(
        "config_bs_roformer_instrumental_resurrection"
    ):
        return BS_ROFORMER_RESURRECTION_MODEL
    if fname.startswith("htdemucs_ft") or fname.endswith(".th"):
        return HTDEMUCS_FT_MODEL
    return BS_ROFORMER_6S_MODEL


class ColabWorkerRunner:
    """Polls MaestroVS's Drive REST slot_0, runs separation verbatim, and returns 24-bit FLAC stems."""

    def __init__(
        self,
        *,
        transport: DriveTransport,
        models_dir: Path,
        gpu_detector: Callable[[], Tuple[bool, str, float]] = detect_colab_gpu,
        backend_selector: Callable[[SeparationEngine], Any] = _default_backend_selector,
        poll_sec: float = 3.0,
        heartbeat_sec: float = 30.0,
        now_utc_fn: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
    ) -> None:
        self.transport = transport
        self.models_dir = Path(models_dir)
        self.models_dir.mkdir(parents=True, exist_ok=True)
        self._gpu_detector = gpu_detector
        self._backend_selector = backend_selector
        self.poll_sec = float(poll_sec)
        self.heartbeat_sec = float(heartbeat_sec)
        self._now_utc = now_utc_fn
        self.worker_id = f"colab_{uuid.uuid4().hex[:8]}"
        self._hb_lock = threading.Lock()
        self._hb_state = "warming_up"
        self._active_job_id: Optional[str] = None
        self._stop_evt = threading.Event()
        self._hb_thread: Optional[threading.Thread] = None
        self._hb_ticks = 0

    def locate_meta(self) -> DriveRootMeta:
        meta = self.transport.find_root_meta()
        if meta is None or not meta.slots:
            raise RuntimeError(
                "Pasta 'MaestroVS (Nuvem)' não encontrada no Google Drive. "
                "Conecte sua conta Google no aplicativo MaestroVS primeiro."
            )
        return meta

    def sweep_expired_slots(self, meta: DriveRootMeta) -> Dict[str, int]:
        now = self._now_utc()
        reset_slots = 0
        deleted_orphans = 0
        has_active_lease = False
        for slot in meta.slots:
            raw = self.transport.read_json(slot.job_file_id)
            if not raw:
                continue
            jm = SlotJobManifest.from_dict(raw)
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
                    has_active_lease = True
        if not has_active_lease and meta.queue_folder_id:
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

    def sync_model_cache(self, meta: DriveRootMeta) -> List[str]:
        """Download SHA-256 verified cascade artifacts from Drive cache (or prefetch + upload)."""
        os.environ["MAESTRO_MODELS_DIR"] = str(self.models_dir)
        cached: List[str] = []
        for fname in CASCADE_REQUIRED_ARTIFACTS:
            dst = self.models_dir / fname
            if is_model_file_valid(dst):
                cached.append(fname)
                continue
            fid = meta.cache_file_ids.get(fname)
            if fid:
                try:
                    entry = self.transport.stat_file(fid)
                    if entry.size_bytes > 0:
                        part = dst.with_name(f"{dst.name}.part")
                        self.transport.download_file(fid, part)
                        if is_model_file_valid(part):
                            os.replace(part, dst)
                            cached.append(fname)
                            continue
                        part.unlink(missing_ok=True)
                except Exception as exc:
                    logger.warning("Failed pulling cached artifact %s from Drive: %s", fname, exc)

            # Fallback: prefetch directly into models_dir then populate Drive placeholder.
            try:
                model_key = _model_for_artifact(fname)
                prefetch_model_if_needed(
                    model_name=model_key,
                    models_dir=self.models_dir,
                    stage_pct=0.0,
                    stage_label=f"Cache {model_key}",
                )
                if is_model_file_valid(dst):
                    cached.append(fname)
                    if fid:
                        self.transport.upload_file_in_place(
                            fid, dst, mime_type="application/octet-stream"
                        )
            except Exception as exc:
                logger.warning("Failed prefetching/caching artifact %s: %s", fname, exc)
        return cached

    def _emit_heartbeat(self, meta: DriveRootMeta) -> None:
        gpu_ok, gpu_name, vram_gb = self._gpu_detector()
        with self._hb_lock:
            state = self._hb_state
            active_jid = self._active_job_id
        hb = WorkerHeartbeat(
            worker_id=self.worker_id,
            protocol_version=PROTOCOL_VERSION,
            worker_version=WORKER_CODE_VERSION,
            pipeline_fingerprint=PIPELINE_FINGERPRINT,
            gpu_name=gpu_name,
            vram_gb=vram_gb,
            gpu_available=gpu_ok,
            cached_models=get_cached_roformer_models(self.models_dir),
            state=state,
            active_job_id=active_jid,
            updated_at_utc=self._now_utc().isoformat(),
        )
        self.transport.write_json_in_place(meta.heartbeat_file_id, hb.to_dict())
        self._hb_ticks += 1
        if self._hb_ticks % 10 == 0:
            try:
                self.transport.purge_old_revisions(meta.heartbeat_file_id, keep_latest=1)
            except Exception:
                pass

    def _set_hb_state(self, state: str, active_job_id: Optional[str], meta: DriveRootMeta) -> None:
        with self._hb_lock:
            self._hb_state = state
            self._active_job_id = active_job_id
        try:
            self._emit_heartbeat(meta)
        except Exception as exc:
            logger.debug("heartbeat update failed: %s", exc)

    def _start_heartbeat_thread(self, meta: DriveRootMeta) -> None:
        def _loop() -> None:
            while not self._stop_evt.is_set():
                try:
                    self._emit_heartbeat(meta)
                except Exception as exc:
                    logger.debug("heartbeat loop tick failed: %s", exc)
                self._stop_evt.wait(timeout=self.heartbeat_sec)

        self._hb_thread = threading.Thread(target=_loop, name="colab-heartbeat", daemon=True)
        self._hb_thread.start()

    def _write_status(
        self,
        slot: SlotEntry,
        jm: SlotJobManifest,
        *,
        state: str,
        sub_stage: str = "",
        pct: float = 0.0,
        stems_size: int = 0,
        stems_sha256: str = "",
        error_code: Optional[str] = None,
        error_detail: Optional[str] = None,
    ) -> None:
        st = SlotStatusManifest(
            job_id=jm.job_id,
            job_nonce=jm.job_nonce,
            worker_id=self.worker_id,
            pipeline_fingerprint=PIPELINE_FINGERPRINT,
            state=state,
            sub_stage=sub_stage,
            pct=round(float(pct), 1),
            stems_size=stems_size,
            stems_sha256=stems_sha256,
            error_code=error_code,
            error_detail=error_detail,
            updated_at_utc=self._now_utc().isoformat(),
        )
        self.transport.write_json_in_place(slot.status_file_id, st.to_dict())

    def process_slot_once(self, meta: DriveRootMeta) -> bool:
        """Inspect slot_0 and process a pending job if present. Returns True if a job was handled."""
        slot = meta.slots[0]
        raw_job = self.transport.read_json(slot.job_file_id)
        if not raw_job:
            return False
        jm = SlotJobManifest.from_dict(raw_job)
        if jm.state != "pending" or jm.cancel_requested:
            return False
        if jm.protocol_version != PROTOCOL_VERSION or jm.pipeline_fingerprint != PIPELINE_FINGERPRINT:
            self._write_status(
                slot,
                jm,
                state="failed",
                error_code="version_mismatch",
                error_detail="Versão incompatível entre o aplicativo e o acelerador na nuvem.",
            )
            return True

        os.environ["MAESTRO_MODELS_DIR"] = str(self.models_dir)
        _, gpu_name, _ = self._gpu_detector()
        self._set_hb_state("busy", jm.job_id, meta)
        self._write_status(slot, jm, state="claimed", sub_stage="claimed", pct=2.0)

        cancel_evt = threading.Event()
        watch_stop = threading.Event()

        def _cancel_watch() -> None:
            while not watch_stop.is_set():
                try:
                    cur = self.transport.read_json(slot.job_file_id) or {}
                    if cur.get("cancel_requested") or cur.get("job_nonce") != jm.job_nonce:
                        cancel_evt.set()
                        return
                except Exception:
                    pass
                watch_stop.wait(timeout=max(0.5, min(4.0, self.poll_sec)))

        watcher = threading.Thread(target=_cancel_watch, name="colab-cancel-watch", daemon=True)
        watcher.start()

        try:
            with tempfile.TemporaryDirectory(prefix="maestro_colab_work_") as td:
                work_dir = Path(td)
                in_zip = work_dir / f"input_{jm.job_nonce}.zip"
                stems_zip = work_dir / f"stems_{jm.job_nonce}.zip"
                canon_wav = work_dir / "canonical_input.wav"

                self.transport.download_file(jm.input_file_id, in_zip)
                audio, _meta_in = unpack_input_archive(
                    in_zip,
                    expected_sha256=jm.input_sha256 or None,
                    expected_job_nonce=jm.job_nonce,
                )
                save_audio_wav(canon_wav, audio, sr=jm.sample_rate, bit_depth=32, peak_limit=False)

                last_pct_push = [0.0]

                def _progress_cb(frac: float, sub: str, detail: str) -> None:
                    if cancel_evt.is_set():
                        return
                    pct = max(0.0, min(100.0, float(frac) * 100.0))
                    now_m = time.monotonic()
                    if now_m - last_pct_push[0] >= 2.0 or pct >= 99.0:
                        last_pct_push[0] = now_m
                        try:
                            self._write_status(slot, jm, state="separating", sub_stage=sub, pct=pct)
                        except Exception:
                            pass

                eng = SeparationEngine(jm.engine)
                backend = self._backend_selector(eng)
                t_infer = time.monotonic()
                res = backend.separate(
                    SeparationRequest(
                        canonical_wav_path=canon_wav,
                        sample_rate=jm.sample_rate,
                        engine=eng,
                        target_samples=jm.target_samples,
                        work_dir=work_dir,
                        job_id=jm.job_id,
                        attempt=jm.attempt,
                    ),
                    progress_cb=_progress_cb,
                    cancel_event=cancel_evt,
                )
                infer_sec = round(time.monotonic() - t_infer, 2)

                if cancel_evt.is_set():
                    raise SeparationCancelledError("Cancelado pelo aplicativo.")

                self._write_status(slot, jm, state="uploading", sub_stage="uploading", pct=96.0)
                telemetry = {
                    "models_used": list(res.models_used),
                    "residual_policy": res.residual_policy,
                    "harmonic_bed_snr_db": res.harmonic_bed_snr_db,
                    "alignment_lag_samples": res.alignment_lag_samples,
                    "stage_alignment_lags_samples": dict(res.stage_alignment_lags_samples or {}),
                    "stage_lag_confidences": dict(res.stage_lag_confidences or {}),
                    "stage_pre_residual_snr_db": dict(res.stage_pre_residual_snr_db or {}),
                    "warnings": list(res.warnings or []),
                    "colab_gpu_name": gpu_name,
                    "colab_infer_sec": infer_sec,
                    "pipeline_fingerprint": PIPELINE_FINGERPRINT,
                }
                stems_size, stems_sha256 = pack_stems_archive(
                    res.stems,
                    jm.sample_rate,
                    stems_zip,
                    job_id=jm.job_id,
                    job_nonce=jm.job_nonce,
                    telemetry=telemetry,
                )

                # Strict causal ordering: stems upload completes (HTTP 200) BEFORE status=completed.
                self.transport.upload_file_in_place(jm.stems_file_id, stems_zip, mime_type="application/zip")
                self._write_status(
                    slot,
                    jm,
                    state="completed",
                    sub_stage="completed",
                    pct=100.0,
                    stems_size=stems_size,
                    stems_sha256=stems_sha256,
                )
                return True
        except SeparationCancelledError:
            self._write_status(slot, jm, state="cancelled", sub_stage="cancelled")
            return True
        except Exception as exc:
            if _is_oom_exception(exc):
                self._write_status(
                    slot,
                    jm,
                    state="failed",
                    error_code="CUDA_OOM",
                    error_detail=f"Memória insuficiente na nuvem: {exc}",
                )
            elif isinstance(exc, ValueError):
                self._write_status(
                    slot,
                    jm,
                    state="failed",
                    error_code="invalid_input",
                    error_detail=str(exc),
                )
            else:
                logger.exception("Colab worker failed job_id=%s", jm.job_id)
                self._write_status(
                    slot,
                    jm,
                    state="failed",
                    error_code="runtime_error",
                    error_detail=str(exc),
                )
            return True
        finally:
            watch_stop.set()
            watcher.join(timeout=2.0)
            self._set_hb_state("idle", None, meta)

    def run_forever(self, *, once: bool = False) -> None:
        gpu_ok, gpu_name, vram_gb = self._gpu_detector()
        logger.info(
            "MaestroVS Colab worker starting (id=%s gpu=%s available=%s vram=%.1fGB fp=%s)",
            self.worker_id,
            gpu_name,
            gpu_ok,
            vram_gb,
            PIPELINE_FINGERPRINT,
        )
        meta = self.locate_meta()
        self._set_hb_state("warming_up", None, meta)
        self._start_heartbeat_thread(meta)
        try:
            self.sweep_expired_slots(meta)
            self.sync_model_cache(meta)
            self._set_hb_state("idle", None, meta)
            logger.info("Acelerador pronto! Aguardando músicas do MaestroVS...")
            if once:
                self.process_slot_once(meta)
                return
            while not self._stop_evt.is_set():
                handled = False
                try:
                    handled = self.process_slot_once(meta)
                except Exception as exc:
                    logger.warning("Slot poll error: %s", exc)
                if not handled:
                    self._stop_evt.wait(timeout=self.poll_sec)
        except KeyboardInterrupt:
            logger.info("Encerrando worker do MaestroVS...")
        finally:
            self._stop_evt.set()
            if self._hb_thread is not None:
                self._hb_thread.join(timeout=3.0)


def main() -> int:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
    )
    parser = argparse.ArgumentParser(description="MaestroVS Google Colab GPU Worker")
    parser.add_argument("--poll-sec", type=float, default=3.0, help="Slot polling interval (seconds).")
    parser.add_argument("--models-dir", type=Path, default=Path("/content/models"), help="Local model cache path.")
    parser.add_argument("--once", action="store_true", help="Process at most one pending job and exit.")
    args = parser.parse_args()

    token_provider = build_colab_token_provider()
    transport = HttpxDriveTransport(token_provider=token_provider)
    runner = ColabWorkerRunner(
        transport=transport,
        models_dir=args.models_dir,
        poll_sec=args.poll_sec,
    )
    runner.run_forever(once=args.once)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
