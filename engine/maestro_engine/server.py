from __future__ import annotations

import hmac
import json
import logging
import os
import shutil
import subprocess
import tempfile
import threading
import uuid
import zipfile
import zlib
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Literal, Optional
from urllib.parse import urlparse

import soundfile as sf

from fastapi import Body, Depends, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .archive_utils import AUDIO_EXTENSIONS
from .audio_io import save_audio_wav
from .demo_generator import generate_demo_song
from .exporter import export_project_multitrack
from .job_queue import (
    JobNotFoundError,
    JobQueueManager,
    ProjectBusyError,
    QueueFullError,
    UploadEvictedError,
    startup_cleanup,
)
from .models import (
    BatchPreflightRequest,
    BatchPreflightResponse,
    ClickSettings,
    CueEvent,
    ExportRequest,
    JobProgress,
    PlaybackGuardPayload,
    ProcessingConfig,
    ProjectMap,
    RegenciaSettings,
    SeparationEngine,
    TempoRegion,
    TrimSettings,
)
from .key_detector import detect_key_from_wav_files
from .pipeline import (
    WORKSPACE_PROJECTS_DIR,
    analyze_project_loudness,
    commit_detected_key,
    ensure_regencia_wav_materialized,
    get_project_dir,
    list_projects,
    load_project_map,
    reanalyze_project_from_raw_stems,
    rerender_guides_only,
    rerender_regions_and_quantization,
    rerender_trim_and_lead_in,
    reseparate_project,
    reset_cues_from_current_regions,
    run_full_pipeline,
    run_multitrack_pipeline,
    save_project_map,
    set_project_regencia_source,
    update_region_click_multipliers,
    validate_project_id,
)
from .pitch_transposer import (
    SUPPORTED_SEMITONES,
    find_cached_transposition,
    resolve_track_wav_for_transpose,
    transpose_project_stems,
)
from .stems_catalog import ALL_KNOWN_TRACK_IDS
from .regencia_generator import (
    get_available_voices,
    get_clip_wav_bytes_by_key,
    get_phrase_clip_meta,
    is_edge_tts_available,
    is_edge_tts_circuit_open,
    is_espeak_available,
    prewarm_regencia_phrases,
    synthesize_cue_phrase,
)
from .separation import (
    PIPELINE_FINGERPRINT,
    PROTOCOL_VERSION,
    CloudCircuitBreaker,
    ColabDriveSeparationBackend,
    GoogleAuthError,
    GoogleAuthService,
    GoogleReauthRequiredError,
    HttpxDriveTransport,
    PhaseAwareHedgePolicy,
    SeparationCancelledError,
    detect_compute_device,
    get_backend_capabilities,
    get_cloud_runtime_registry,
)
from .dsp_models import TrackDspSettings, compute_track_dsp_hash
from .loudness import measure_project_processed_loudness
from .stems_catalog import MUSICAL_TRACK_IDS
from .show_backup import export_show_backup, import_show_backup
from .show_plans import (
    ShowPlan,
    delete_show_plan,
    duplicate_show_plan,
    list_show_plans,
    load_show_plan,
    save_show_plan,
    validate_show_id,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
)
logger = logging.getLogger(__name__)

app = FastAPI(title="MaestroVS Audio Engine API", version="1.1.0")

_DEFAULT_CORS_ORIGINS = [
    "http://127.0.0.1:5173",
    "http://localhost:5173",
    "http://127.0.0.1:8765",
    "http://localhost:8765",
    "http://127.0.0.1:4173",
    "http://localhost:4173",
]


def _parse_cors_origins() -> tuple[List[str], bool]:
    raw = (os.environ.get("MAESTRO_CORS_ORIGINS") or "").strip()
    if not raw:
        return list(_DEFAULT_CORS_ORIGINS), True
    origins = [o.strip() for o in raw.split(",") if o.strip()]
    if "*" in origins:
        return ["*"], False
    return origins, True


_CORS_ORIGINS, _CORS_CREDENTIALS = _parse_cors_origins()

app.add_middleware(
    CORSMiddleware,
    allow_origins=_CORS_ORIGINS,
    allow_credentials=_CORS_CREDENTIALS,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Dual-lane FIFO background job coordinator (aliases preserve existing test references)
JOB_QUEUE = JobQueueManager()
JOBS: Dict[str, JobProgress] = JOB_QUEUE._jobs
JOB_CANCEL_EVENTS: Dict[str, threading.Event] = JOB_QUEUE._cancel_events
PROJECT_ACTIVE_JOBS: Dict[str, str] = JOB_QUEUE._project_active_jobs
JOBS_LOCK = JOB_QUEUE._lock
PROJECT_LOCKS: Dict[str, threading.Lock] = {}
PROJECT_LOCKS_GUARD = threading.Lock()
MAX_UPLOAD_BYTES = int(os.environ.get("MAESTRO_MAX_UPLOAD_MB", "500")) * 1024 * 1024
MAX_SHOW_BACKUP_UPLOAD_BYTES = 16 * 1024 * 1024 * 1024
BACKUP_TTL_SEC = 3600


def _get_project_lock(project_id: str) -> threading.Lock:
    with PROJECT_LOCKS_GUARD:
        lock = PROJECT_LOCKS.get(project_id)
        if lock is None:
            lock = threading.Lock()
            PROJECT_LOCKS[project_id] = lock
        return lock


PROJECTS_BASE_DIR = Path(os.environ.get("MAESTRO_PROJECTS_DIR", str(WORKSPACE_PROJECTS_DIR)))
PROJECTS_BASE_DIR.mkdir(parents=True, exist_ok=True)
SHOWS_BASE_DIR = Path(os.environ.get("MAESTRO_SHOWS_DIR", str(PROJECTS_BASE_DIR.parent / "shows")))
SHOWS_BASE_DIR.mkdir(parents=True, exist_ok=True)
SHOW_LOCKS: Dict[str, threading.Lock] = {}
SHOW_LOCKS_GUARD = threading.Lock()
_LOUDNESS_REFRESH_GUARD = threading.Lock()
_LOUDNESS_REFRESH_INFLIGHT: Dict[str, str] = {}


def _schedule_processed_loudness_refresh(
    project_id: str, expected_hash: str, base_dir: Optional[Path] = None
) -> None:
    """Single-flight background post-DSP loudness refresh; commits only if hash still matches."""
    target_base_dir = base_dir if base_dir is not None else PROJECTS_BASE_DIR
    with _LOUDNESS_REFRESH_GUARD:
        _LOUDNESS_REFRESH_INFLIGHT[project_id] = expected_hash

    def _run() -> None:
        try:
            pdir = get_project_dir(project_id, target_base_dir)
            proj = load_project_map(project_id, base_dir=target_base_dir)
            if compute_track_dsp_hash(proj.track_dsp) != expected_hash:
                return
            lufs, peak = measure_project_processed_loudness(pdir, proj)
            with _get_project_lock(project_id):
                cur = load_project_map(project_id, base_dir=target_base_dir)
                if compute_track_dsp_hash(cur.track_dsp) != expected_hash:
                    return
                cur.processed_loudness_lufs = lufs
                cur.processed_true_peak_db = peak
                cur.processed_loudness_hash = expected_hash
                cur.processed_loudness_dirty = False
                save_project_map(cur, base_dir=target_base_dir)
        except Exception as exc:
            logger.warning("processed loudness refresh failed project_id=%s: %s", project_id, exc)
            try:
                with _get_project_lock(project_id):
                    cur = load_project_map(project_id, base_dir=target_base_dir)
                    if compute_track_dsp_hash(cur.track_dsp) == expected_hash:
                        cur.processed_loudness_dirty = False
                        save_project_map(cur, base_dir=target_base_dir)
            except Exception:
                pass
        finally:
            with _LOUDNESS_REFRESH_GUARD:
                if _LOUDNESS_REFRESH_INFLIGHT.get(project_id) == expected_hash:
                    _LOUDNESS_REFRESH_INFLIGHT.pop(project_id, None)

    threading.Thread(target=_run, name=f"dsp-loudness-{project_id}", daemon=True).start()


def _cleanup_expired_show_backups() -> None:
    bdir = SHOWS_BASE_DIR / ".backups"
    if not bdir.exists():
        return
    now_ts = datetime.now(timezone.utc).timestamp()
    for pattern in ("*.maestroshow.zip", "*.tmp"):
        for fp in bdir.glob(pattern):
            try:
                if now_ts - fp.stat().st_mtime > BACKUP_TTL_SEC:
                    fp.unlink()
            except OSError:
                pass


def _has_symlink_in_path(path: Path) -> bool:
    cur = path
    while True:
        if cur.is_symlink():
            return True
        if cur.parent == cur:
            break
        cur = cur.parent
    return False


def _parse_allowlist_dirs(env_var: str) -> List[Path]:
    raw = (os.environ.get(env_var) or "").strip()
    if not raw:
        return []
    out: List[Path] = []
    for part in raw.split(os.pathsep):
        cleaned = part.strip()
        if cleaned:
            out.append(Path(cleaned).resolve())
    return out


def _sanitize_upload_filename(filename: Optional[str], fallback: str) -> str:
    norm = (filename or fallback).replace("\\", "/")
    name = Path(norm).name
    name = "".join(ch for ch in name if ord(ch) >= 32 and ch not in "/\\")
    name = name.strip().strip(".")
    return name or fallback


DEFAULT_COLAB_NOTEBOOK_URL = (
    "https://colab.research.google.com/github/toniette/maestro-vs/blob/v1.1.0/notebooks/maestro_colab_worker.ipynb"
)
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1", "testclient"})
_LOOPBACK_ORIGIN_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


def _is_loopback_client(request: Request) -> bool:
    host = request.client.host if request.client else ""
    return host in _LOOPBACK_HOSTS


def require_local_token(request: Request) -> None:
    if not _is_loopback_client(request):
        raise HTTPException(status_code=403, detail="Acesso permitido apenas localmente.")
    sec_fetch = (request.headers.get("sec-fetch-site") or "").strip().lower()
    if sec_fetch == "cross-site":
        raise HTTPException(status_code=403, detail="Requisição entre sites bloqueada.")
    origin = (request.headers.get("origin") or "").strip()
    if origin:
        parsed_origin = urlparse(origin)
        if (parsed_origin.hostname or "").lower() not in _LOOPBACK_ORIGIN_HOSTS:
            raise HTTPException(status_code=403, detail="Origem não autorizada.")
    expected = os.environ.get("MAESTRO_LOCAL_TOKEN", "").strip()
    if expected:
        provided = (request.headers.get("x-maestro-local-token") or "").strip()
        if not provided or not hmac.compare_digest(provided, expected):
            raise HTTPException(status_code=403, detail="Token local inválido.")


GOOGLE_AUTH = GoogleAuthService()
CLOUD_CIRCUIT_BREAKER = CloudCircuitBreaker()
DRIVE_TRANSPORT = HttpxDriveTransport(token_provider=GOOGLE_AUTH.get_access_token)
COLAB_BACKEND = ColabDriveSeparationBackend(
    auth_service=GOOGLE_AUTH,
    transport=DRIVE_TRANSPORT,
    circuit_breaker=CLOUD_CIRCUIT_BREAKER,
)


def _init_cloud_runtime_registry() -> None:
    reg = get_cloud_runtime_registry()
    reg.register_remote(
        remote_backend=COLAB_BACKEND,
        circuit_breaker=CLOUD_CIRCUIT_BREAKER,
        hedge_policy=PhaseAwareHedgePolicy(
            is_live_playback_active=JOB_QUEUE.playback_guard.has_active_stage_or_playback_lease,
        ),
        auth_service=GOOGLE_AUTH,
        transport=DRIVE_TRANSPORT,
        heartbeat_provider=COLAB_BACKEND.get_heartbeat_snapshot,
    )


_init_cloud_runtime_registry()


def _spawn_startup_cloud_janitor() -> None:
    if os.environ.get("MAESTRO_DISABLE_CLOUD_COLAB") == "1":
        return
    if not GOOGLE_AUTH.is_connected():
        return

    def _run() -> None:
        try:
            COLAB_BACKEND.sweep_expired_slots()
        except Exception as exc:
            logger.debug("startup cloud janitor failed: %s", exc)

    threading.Thread(target=_run, name="maestro-cloud-janitor", daemon=True).start()


@app.on_event("startup")
def _on_startup() -> None:
    try:
        startup_cleanup(PROJECTS_BASE_DIR)
        _cleanup_expired_show_backups()
        _spawn_startup_cloud_janitor()
    except Exception as exc:
        logger.warning("startup_cleanup failed: %s", exc)


def _get_show_lock(show_id: str) -> threading.Lock:
    with SHOW_LOCKS_GUARD:
        lock = SHOW_LOCKS.get(show_id)
        if lock is None:
            lock = threading.Lock()
            SHOW_LOCKS[show_id] = lock
        return lock


class UpdateRegionsPayload(BaseModel):
    regions: List[TempoRegion] = Field(max_length=500)
    click: Optional[ClickSettings] = None
    regencia: Optional[RegenciaSettings] = None


class UpdateCuesPayload(BaseModel):
    cues: List[CueEvent] = Field(max_length=1000)
    regencia: Optional[RegenciaSettings] = None
    defer_wav: bool = False


class VoiceClipManifestItem(BaseModel):
    text: str = Field(max_length=300)
    rate: Optional[str] = Field(default=None, max_length=16)


class VoiceClipManifestPayload(BaseModel):
    voice: str = Field(max_length=64)
    speech_rate: str = Field(default="+10%", max_length=16)
    sample_rate: int = Field(default=44100, ge=8000, le=96000)
    items: List[VoiceClipManifestItem] = Field(default_factory=list, max_length=500)


_REGENCIA_MAT_TIMERS: Dict[str, threading.Timer] = {}
_REGENCIA_MAT_GUARD = threading.Lock()


def _schedule_regencia_materialization(project_id: str, delay_sec: float = 2.0) -> None:
    def _run() -> None:
        with _REGENCIA_MAT_GUARD:
            _REGENCIA_MAT_TIMERS.pop(project_id, None)
        if JOB_QUEUE.is_project_busy(project_id):
            return
        try:
            with _get_project_lock(project_id):
                if JOB_QUEUE.is_project_busy(project_id):
                    return
                ensure_regencia_wav_materialized(project_id, base_dir=PROJECTS_BASE_DIR)
        except FileNotFoundError:
            pass
        except Exception:
            logger.exception("Background regencia.wav materialization failed: project=%s", project_id)

    with _REGENCIA_MAT_GUARD:
        existing = _REGENCIA_MAT_TIMERS.pop(project_id, None)
        if existing is not None:
            existing.cancel()
        t = threading.Timer(delay_sec, _run)
        t.daemon = True
        _REGENCIA_MAT_TIMERS[project_id] = t
        t.start()


class VoicePreviewPayload(BaseModel):
    text: str = Field(min_length=1, max_length=300)
    voice: str = Field(default="pt-BR-AntonioNeural", max_length=64)
    speech_rate: str = Field(default="+12%", max_length=16)


class DemoRequestPayload(BaseModel):
    title: str = "Demo · Novo Dia (Multi-BPM)"
    config: ProcessingConfig = ProcessingConfig(separation_engine=SeparationEngine.FAST_DSP)


class ReseparatePayload(BaseModel):
    separation_engine: SeparationEngine = SeparationEngine.BS_ROFORMER_CASCADE


class CancelAllPayload(BaseModel):
    batch_id: Optional[str] = None


_LIBSNDFILE_NATIVE_EXTS = frozenset({".wav", ".flac", ".ogg", ".aiff", ".aif"})


def _probe_uploaded_audio_header(path: Path) -> None:
    """Validate uploaded audio header before enqueueing. Raises HTTPException(400) on corrupt audio."""
    try:
        info = sf.info(str(path))
        if info.frames <= 0 or info.channels <= 0 or info.samplerate <= 0:
            raise HTTPException(status_code=400, detail="Arquivo de áudio inválido ou vazio.")
        return
    except HTTPException:
        raise
    except sf.LibsndfileError:
        pass
    except Exception:
        pass

    ffprobe = shutil.which("ffprobe")
    if ffprobe:
        try:
            proc = subprocess.run(
                [
                    ffprobe,
                    "-v", "error",
                    "-select_streams", "a:0",
                    "-show_entries", "stream=channels,duration",
                    "-of", "json",
                    str(path),
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=10,
            )
        except Exception:
            raise HTTPException(status_code=400, detail="Não foi possível validar o arquivo de áudio enviado.")
        if proc.returncode != 0:
            raise HTTPException(status_code=400, detail="Arquivo de áudio corrompido ou ilegível.")
        try:
            parsed = json.loads(proc.stdout or "{}")
            streams = parsed.get("streams") or []
            if not streams:
                raise HTTPException(status_code=400, detail="Arquivo não contém faixa de áudio válida.")
            s0 = streams[0]
            if int(s0.get("channels") or 0) <= 0:
                raise HTTPException(status_code=400, detail="Arquivo de áudio sem canais válidos.")
            raw_dur = s0.get("duration")
            if raw_dur is not None and raw_dur != "N/A":
                if float(raw_dur) <= 0.0:
                    raise HTTPException(status_code=400, detail="Arquivo de áudio com duração inválida.")
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(status_code=400, detail="Arquivo de áudio corrompido ou ilegível.")
        return

    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        try:
            proc = subprocess.run(
                [ffmpeg, "-v", "error", "-i", str(path), "-f", "null", "-t", "0.1", "-"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
                timeout=10,
            )
        except Exception:
            raise HTTPException(status_code=400, detail="Não foi possível validar o arquivo de áudio enviado.")
        if proc.returncode != 0:
            raise HTTPException(status_code=400, detail="Arquivo de áudio corrompido ou ilegível.")
        return

    if path.suffix.lower() in _LIBSNDFILE_NATIVE_EXTS:
        raise HTTPException(status_code=400, detail="Arquivo de áudio corrompido ou ilegível.")


def _ensure_project_not_busy(project_id: str) -> None:
    try:
        JOB_QUEUE.ensure_project_not_busy(project_id)
    except ProjectBusyError as exc:
        raise HTTPException(status_code=409, detail=str(exc))


@app.post("/api/system/playback-guard")
def api_playback_guard(payload: PlaybackGuardPayload):
    active = JOB_QUEUE.playback_guard.update_lease(
        client_id=payload.client_id,
        active=payload.active,
        reason=payload.reason,
    )
    return {"active": active}


@app.get("/api/health")
def health():
    caps = get_backend_capabilities()
    snap = JOB_QUEUE.get_capacity_snapshot()
    try:
        cloud_info = COLAB_BACKEND.get_cloud_health_info().model_dump()
    except Exception as exc:
        logger.debug("cloud health probe failed: %s", exc)
        cloud_info = {
            "configured": GOOGLE_AUTH.is_configured(),
            "connected": False,
            "email": None,
            "worker_status": "disconnected",
            "colab_gpu_name": None,
            "cache_size_bytes": 0,
            "circuit_open_reason": CLOUD_CIRCUIT_BREAKER.reason,
            "headless_token_warning": GOOGLE_AUTH.headless_token_warning,
        }
    return {
        "status": "ok",
        "version": "1.1.0",
        "demucs_available": caps["demucs_available"],
        "audio_separator_available": caps["audio_separator_available"],
        "rubberband_available": shutil.which("rubberband") is not None,
        "ffmpeg_available": shutil.which("ffmpeg") is not None,
        "edge_tts_available": is_edge_tts_available(),
        "espeak_available": is_espeak_available(),
        "device": caps["device"],
        "models_dir": caps["models_dir"],
        "cached_models": caps["cached_models"],
        "cached_ready_engines": caps["cached_ready_engines"],
        "active_backend": caps["active_backend"],
        "voices": get_available_voices(),
        "queue_depth": snap["active_count"],
        "max_queue_depth": snap["max_queue_depth"],
        "cloud": cloud_info,
    }


@app.post("/api/cloud/google/auth-url", dependencies=[Depends(require_local_token)])
def api_cloud_google_auth_url(request: Request):
    if not GOOGLE_AUTH.is_configured():
        raise HTTPException(
            status_code=503,
            detail="Conexão Google não está configurada neste ambiente.",
        )
    redirect_uri = str(request.base_url).rstrip("/") + "/api/cloud/google/callback"
    try:
        data = GOOGLE_AUTH.create_auth_url(redirect_uri=redirect_uri)
        return {"auth_url": data["auth_url"]}
    except GoogleAuthError as exc:
        raise HTTPException(status_code=503, detail=str(exc))


@app.get("/api/cloud/google/callback", response_class=HTMLResponse)
def api_cloud_google_callback(request: Request, code: str = "", state: str = ""):
    if not _is_loopback_client(request):
        raise HTTPException(status_code=403, detail="Acesso permitido apenas localmente.")
    try:
        result = GOOGLE_AUTH.handle_callback(code=code, state=state)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except GoogleAuthError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    try:
        COLAB_BACKEND.ensure_provisioned()
        CLOUD_CIRCUIT_BREAKER.reset()
        _spawn_startup_cloud_janitor()
    except Exception as exc:
        logger.warning("Drive workspace provisioning after OAuth failed: %s", exc)

    email = result.get("email") or "sua conta"
    html = (
        "<!doctype html><html lang='pt-BR'><head><meta charset='utf-8'>"
        "<title>MaestroVS — Conta conectada</title>"
        "<style>body{font-family:system-ui,sans-serif;background:#0f1115;color:#f3f4f6;"
        "display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;}"
        ".card{max-width:440px;padding:28px;border-radius:12px;background:#181c24;"
        "border:1px solid #2b3240;text-align:center;}h1{font-size:20px;margin:0 0 10px;color:#34d399;}"
        "p{font-size:14px;color:#cbd5e1;line-height:1.5;}</style></head><body>"
        f"<div class='card'><h1>Conta Google conectada!</h1>"
        f"<p>Conectado como <strong>{email}</strong>. Você já pode fechar esta aba e voltar ao MaestroVS.</p>"
        "</div></body></html>"
    )
    return HTMLResponse(content=html, status_code=200)


@app.get("/api/cloud/google/status", dependencies=[Depends(require_local_token)])
def api_cloud_google_status():
    return COLAB_BACKEND.get_cloud_health_info().model_dump()


@app.post("/api/cloud/google/disconnect", dependencies=[Depends(require_local_token)])
def api_cloud_google_disconnect():
    GOOGLE_AUTH.disconnect()
    CLOUD_CIRCUIT_BREAKER.reset()
    return {"disconnected": True}


@app.post("/api/cloud/google/clear-cache", dependencies=[Depends(require_local_token)])
def api_cloud_google_clear_cache():
    try:
        return COLAB_BACKEND.clear_model_cache()
    except GoogleReauthRequiredError as exc:
        raise HTTPException(status_code=401, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Não foi possível limpar o espaço na nuvem: {exc}")


@app.get("/api/cloud/google/notebook-url", dependencies=[Depends(require_local_token)])
def api_cloud_google_notebook_url():
    url = os.environ.get("MAESTRO_COLAB_NOTEBOOK_URL", "").strip() or DEFAULT_COLAB_NOTEBOOK_URL
    return {
        "url": url,
        "pipeline_fingerprint": PIPELINE_FINGERPRINT,
        "protocol_version": PROTOCOL_VERSION,
    }


@app.post("/api/shutdown", dependencies=[Depends(require_local_token)])
def api_shutdown():
    cancelled = JOB_QUEUE.cancel_all()
    if GOOGLE_AUTH.is_connected():
        t = threading.Thread(
            target=COLAB_BACKEND.signal_active_job_cancel,
            kwargs={"timeout_sec": 1.0},
            daemon=True,
        )
        t.start()
        t.join(timeout=1.1)
    return {"cancelled_jobs": len(cancelled)}


@app.get("/api/jobs", response_model=List[JobProgress])
def api_list_jobs():
    return JOB_QUEUE.list_jobs()


@app.post("/api/jobs/clear-finished")
def api_clear_finished_jobs():
    removed = JOB_QUEUE.clear_finished()
    return {"cleared": removed}


@app.post("/api/jobs/cancel-all")
def api_cancel_all_jobs(payload: Optional[CancelAllPayload] = Body(default=None)):
    batch_id = payload.batch_id if payload is not None else None
    cancelled_ids = JOB_QUEUE.cancel_all(batch_id=batch_id)
    return {"cancelled_ids": cancelled_ids, "count": len(cancelled_ids)}


@app.post("/api/jobs/{job_id}/retry")
def api_retry_job(job_id: str):
    try:
        new_job = JOB_QUEUE.retry_job(job_id)
        return {"job_id": new_job.job_id, "project_id": new_job.project_id, "job": new_job.model_dump()}
    except JobNotFoundError:
        raise HTTPException(status_code=404, detail="Job não encontrado.")
    except UploadEvictedError as exc:
        raise HTTPException(status_code=410, detail=str(exc))
    except QueueFullError as exc:
        raise HTTPException(status_code=429, detail=str(exc))
    except ProjectBusyError as exc:
        raise HTTPException(status_code=409, detail=str(exc))


@app.post("/api/jobs/{job_id}/cancel", response_model=JobProgress)
def api_cancel_job(job_id: str):
    try:
        return JOB_QUEUE.cancel_job(job_id)
    except JobNotFoundError:
        raise HTTPException(status_code=404, detail="Job não encontrado.")


@app.delete("/api/jobs/{job_id}")
def api_delete_job(job_id: str):
    try:
        JOB_QUEUE.delete_job(job_id)
        return {"deleted": True, "job_id": job_id}
    except JobNotFoundError:
        raise HTTPException(status_code=404, detail="Job não encontrado.")
    except ProjectBusyError as exc:
        raise HTTPException(status_code=409, detail=str(exc))


@app.get("/api/projects", response_model=List[ProjectMap])
def api_list_projects():
    return list_projects(base_dir=PROJECTS_BASE_DIR)


def _safe_pid(project_id: str) -> str:
    try:
        return validate_project_id(project_id, base_dir=PROJECTS_BASE_DIR)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/projects/{project_id}", response_model=ProjectMap)
def api_get_project(project_id: str):
    safe_id = _safe_pid(project_id)
    try:
        return load_project_map(safe_id, base_dir=PROJECTS_BASE_DIR)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Projeto não encontrado.")


@app.delete("/api/projects/{project_id}")
def api_delete_project(project_id: str):
    safe_id = _safe_pid(project_id)
    _ensure_project_not_busy(safe_id)
    with _get_project_lock(safe_id):
        _ensure_project_not_busy(safe_id)
        pdir = get_project_dir(safe_id, base_dir=PROJECTS_BASE_DIR)
        if not pdir.exists():
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        shutil.rmtree(pdir, ignore_errors=True)
        return {"deleted": True, "project_id": safe_id}


MAX_MULTITRACK_UPLOAD_BYTES = 3 * 1024 * 1024 * 1024  # 3 GiB aggregate cap


class RegenciaSourcePayload(BaseModel):
    source: Literal["generated", "original"]


class MultitrackLocalImportPayload(BaseModel):
    title: Optional[str] = None
    paths: List[str]
    role_overrides: Dict[str, str] = {}
    config: ProcessingConfig = ProcessingConfig(separation_engine=SeparationEngine.NONE)


BATCH_PER_FILE_DISK_MARGIN_BYTES = 700 * 1024 * 1024  # 700 MiB working margin per song


@app.post("/api/projects/batch-preflight", response_model=BatchPreflightResponse)
def api_batch_preflight(payload: BatchPreflightRequest):
    snap = JOB_QUEUE.get_capacity_snapshot()
    available = snap["available_slots"]
    required_disk = int(payload.total_bytes) + (int(payload.file_count) * BATCH_PER_FILE_DISK_MARGIN_BYTES)
    PROJECTS_BASE_DIR.mkdir(parents=True, exist_ok=True)
    free_disk = shutil.disk_usage(PROJECTS_BASE_DIR).free

    if payload.file_count > available:
        return BatchPreflightResponse(
            ok=False,
            available_slots=available,
            required_disk_bytes=required_disk,
            free_disk_bytes=free_disk,
            reason=f"A fila aceita até {available} música(s) adicionais no momento.",
        )
    if free_disk < required_disk:
        return BatchPreflightResponse(
            ok=False,
            available_slots=available,
            required_disk_bytes=required_disk,
            free_disk_bytes=free_disk,
            reason="Espaço livre insuficiente no disco para importar todo o lote com segurança.",
        )
    return BatchPreflightResponse(
        ok=True,
        available_slots=available,
        required_disk_bytes=required_disk,
        free_disk_bytes=free_disk,
        reason=None,
    )


@app.post("/api/projects/upload")
async def api_upload_project(
    file: UploadFile = File(...),
    title: Optional[str] = Form(default=None),
    config_json: Optional[str] = Form(default=None),
    skip_separation: bool = Form(default=False),
    split_channel_music_side: Optional[str] = Form(default=None),
    batch_id: Optional[str] = Form(default=None),
    max_attempts: int = Form(default=3, ge=1, le=5),
):
    if not file.filename:
        raise HTTPException(status_code=400, detail="Nenhum arquivo enviado.")

    config = ProcessingConfig()
    if config_json:
        try:
            config = ProcessingConfig.model_validate_json(config_json)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Configuração inválida: {exc}")

    side_norm: Optional[Literal["left", "right"]] = None
    if split_channel_music_side:
        s = split_channel_music_side.strip().lower()
        if s not in ("left", "right"):
            raise HTTPException(status_code=400, detail="Lado de canal inválido. Use 'left' ou 'right'.")
        side_norm = s  # type: ignore[assignment]

    if skip_separation:
        config.separation_engine = SeparationEngine.NONE

    clean_upload_name = _sanitize_upload_filename(file.filename, "upload.wav")
    suffix = Path(clean_upload_name).suffix.lower() or ".wav"
    if suffix not in AUDIO_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail=f"Formato de áudio não suportado: '{suffix}'.",
        )
    song_title = (title or Path(clean_upload_name).stem).strip() or "Nova Música VS"
    project_id = f"vs_{uuid.uuid4().hex[:10]}"
    job_id = f"job_{uuid.uuid4().hex[:10]}"

    upload_dir = PROJECTS_BASE_DIR / ".queue_uploads" / job_id
    upload_dir.mkdir(parents=True, exist_ok=True)
    tmp_file = upload_dir / f"upload{suffix}"

    total_written = 0
    chunk_size = 1024 * 1024
    try:
        def _open_dst():
            return open(tmp_file, "wb")

        out = await run_in_threadpool(_open_dst)
        try:
            while True:
                chunk = await file.read(chunk_size)
                if not chunk:
                    break
                total_written += len(chunk)
                if total_written > MAX_UPLOAD_BYTES:
                    raise HTTPException(
                        status_code=413,
                        detail="Arquivo muito grande. O limite máximo é 500 MB.",
                    )
                await run_in_threadpool(out.write, chunk)
        finally:
            await run_in_threadpool(out.close)

        await run_in_threadpool(_probe_uploaded_audio_header, tmp_file)
    except Exception:
        shutil.rmtree(upload_dir, ignore_errors=True)
        raise

    def _attempt_cleanup() -> None:
        pdir = get_project_dir(project_id, base_dir=PROJECTS_BASE_DIR)
        if pdir.exists() and not (pdir / "project.json").exists():
            shutil.rmtree(pdir, ignore_errors=True)

    def _terminal_cleanup() -> None:
        shutil.rmtree(upload_dir, ignore_errors=True)

    def _runner(
        cancel_evt,
        progress_cb,
        process_cb,
        *,
        local_sub_stage_cb=None,
        job_meta_cb=None,
        retry_hint=None,
        has_queued_peers=None,
        attempt: int = 1,
    ) -> None:
        run_full_pipeline(
            source_audio_path=tmp_file,
            title=song_title,
            config=config,
            project_id=project_id,
            base_dir=PROJECTS_BASE_DIR,
            progress_cb=progress_cb,
            cancel_event=cancel_evt,
            process_cb=process_cb,
            skip_separation=skip_separation,
            split_channel_music_side=side_norm,
            local_sub_stage_cb=local_sub_stage_cb,
            job_meta_cb=job_meta_cb,
            job_id=job_id,
            attempt=attempt,
            retry_hint=retry_hint,
            has_queued_peers=has_queued_peers,
        )

    try:
        job = JOB_QUEUE.enqueue(
            job_id=job_id,
            project_id=project_id,
            title=song_title,
            kind="import",
            separation_engine=config.separation_engine,
            runner=_runner,
            batch_id=batch_id,
            max_attempts=max_attempts,
            upload_bytes=total_written,
            attempt_cleanup_cb=_attempt_cleanup,
            terminal_cleanup_cb=_terminal_cleanup,
        )
    except QueueFullError as exc:
        _terminal_cleanup()
        raise HTTPException(status_code=429, detail=str(exc))
    except ProjectBusyError as exc:
        _terminal_cleanup()
        raise HTTPException(status_code=409, detail=str(exc))

    return {"job_id": job_id, "project_id": project_id, "job": job.model_dump()}


@app.post("/api/projects/import-multitrack-local")
def api_import_multitrack_local(payload: MultitrackLocalImportPayload):
    allow_local = os.environ.get("MAESTRO_ALLOW_LOCAL_EXPORT_DIR") == "1"
    allowlist_dirs = _parse_allowlist_dirs("MAESTRO_IMPORT_ALLOWLIST_DIRS")
    if not allow_local and not allowlist_dirs:
        raise HTTPException(
            status_code=403,
            detail="Importação direta de caminho local está desativada neste servidor.",
        )
    if not payload.paths:
        raise HTTPException(status_code=400, detail="Nenhum arquivo ou pasta selecionado.")

    resolved_paths: List[Path] = []
    for raw_p in payload.paths:
        p = Path(raw_p)
        if not p.is_absolute():
            raise HTTPException(status_code=400, detail=f"Caminho local inválido: {raw_p}")
        if _has_symlink_in_path(p):
            raise HTTPException(status_code=400, detail=f"Links simbólicos não são permitidos: {p.name}")
        if not p.exists():
            raise HTTPException(status_code=400, detail=f"Caminho não encontrado: {p.name}")
        if not (p.is_file() or p.is_dir()):
            raise HTTPException(status_code=400, detail=f"Tipo de item inválido: {p.name}")
        rp = p.resolve()
        if allowlist_dirs and not any(rp.is_relative_to(root) for root in allowlist_dirs):
            raise HTTPException(status_code=403, detail=f"Caminho fora dos diretórios permitidos: {p.name}")
        resolved_paths.append(rp)

    song_title = (payload.title or resolved_paths[0].stem).strip() or "VS Multipista"
    cfg = payload.config.model_copy(deep=True)
    cfg.separation_engine = SeparationEngine.NONE
    project_id = f"vs_{uuid.uuid4().hex[:10]}"
    job_id = f"job_{uuid.uuid4().hex[:10]}"

    def _runner(cancel_evt, progress_cb, _process_cb) -> None:
        run_multitrack_pipeline(
            paths=resolved_paths,
            title=song_title,
            config=cfg,
            role_overrides=payload.role_overrides,
            project_id=project_id,
            base_dir=PROJECTS_BASE_DIR,
            progress_cb=progress_cb,
            cancel_event=cancel_evt,
        )

    try:
        job = JOB_QUEUE.enqueue(
            job_id=job_id,
            project_id=project_id,
            title=song_title,
            kind="import",
            separation_engine=SeparationEngine.NONE,
            runner=_runner,
        )
    except QueueFullError as exc:
        raise HTTPException(status_code=429, detail=str(exc))
    except ProjectBusyError as exc:
        raise HTTPException(status_code=409, detail=str(exc))

    return {"job_id": job_id, "project_id": project_id, "job": job.model_dump()}


@app.post("/api/projects/import-multitrack")
async def api_import_multitrack(
    files: List[UploadFile] = File(...),
    title: Optional[str] = Form(default=None),
    config_json: Optional[str] = Form(default=None),
    role_overrides_json: Optional[str] = Form(default=None),
):
    if not files:
        raise HTTPException(status_code=400, detail="Nenhum arquivo enviado.")

    config = ProcessingConfig(separation_engine=SeparationEngine.NONE)
    if config_json:
        try:
            config = ProcessingConfig.model_validate_json(config_json)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Configuração inválida: {exc}")
    config.separation_engine = SeparationEngine.NONE

    role_overrides: Dict[str, str] = {}
    if role_overrides_json:
        try:
            parsed_ov = json.loads(role_overrides_json)
            if isinstance(parsed_ov, dict):
                role_overrides = {str(k): str(v) for k, v in parsed_ov.items()}
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Mapeamento de faixas inválido: {exc}")

    project_id = f"vs_{uuid.uuid4().hex[:10]}"
    job_id = f"job_{uuid.uuid4().hex[:10]}"
    upload_dir = PROJECTS_BASE_DIR / ".queue_uploads" / job_id
    upload_dir.mkdir(parents=True, exist_ok=True)

    saved_paths: List[Path] = []
    total_written = 0
    chunk_size = 1024 * 1024
    try:
        for idx, up in enumerate(files):
            raw_name = _sanitize_upload_filename(up.filename, f"track_{idx}.wav")
            ext = Path(raw_name).suffix.lower()
            if ext not in AUDIO_EXTENSIONS and ext != ".zip":
                raise HTTPException(
                    status_code=400,
                    detail=f"Extensão de arquivo não permitida: '{raw_name}'.",
                )
            safe_name = f"{idx:02d}_{raw_name}"
            dst = upload_dir / safe_name
            out = await run_in_threadpool(open, dst, "wb")
            try:
                while True:
                    chunk = await up.read(chunk_size)
                    if not chunk:
                        break
                    total_written += len(chunk)
                    if total_written > MAX_MULTITRACK_UPLOAD_BYTES:
                        raise HTTPException(
                            status_code=413,
                            detail="O pacote enviado ultrapassa o limite máximo de 3 GB.",
                        )
                    await run_in_threadpool(out.write, chunk)
            finally:
                await run_in_threadpool(out.close)
            saved_paths.append(dst)
            if raw_name in role_overrides and safe_name not in role_overrides:
                role_overrides[safe_name] = role_overrides[raw_name]
    except Exception:
        shutil.rmtree(upload_dir, ignore_errors=True)
        raise

    first_stem = Path(files[0].filename or "VS Multipista").stem
    song_title = (title or first_stem).strip() or "VS Multipista"

    def _cleanup() -> None:
        shutil.rmtree(upload_dir, ignore_errors=True)

    def _runner(cancel_evt, progress_cb, _process_cb) -> None:
        run_multitrack_pipeline(
            paths=saved_paths,
            title=song_title,
            config=config,
            role_overrides=role_overrides,
            project_id=project_id,
            base_dir=PROJECTS_BASE_DIR,
            progress_cb=progress_cb,
            cancel_event=cancel_evt,
        )

    try:
        job = JOB_QUEUE.enqueue(
            job_id=job_id,
            project_id=project_id,
            title=song_title,
            kind="import",
            separation_engine=SeparationEngine.NONE,
            runner=_runner,
            cleanup_cb=_cleanup,
        )
    except QueueFullError as exc:
        _cleanup()
        raise HTTPException(status_code=429, detail=str(exc))
    except ProjectBusyError as exc:
        _cleanup()
        raise HTTPException(status_code=409, detail=str(exc))

    return {"job_id": job_id, "project_id": project_id, "job": job.model_dump()}


@app.post("/api/projects/demo")
def api_create_demo(payload: DemoRequestPayload = Body(default_factory=DemoRequestPayload)):
    project_id = f"vs_{uuid.uuid4().hex[:10]}"
    job_id = f"job_{uuid.uuid4().hex[:10]}"
    upload_dir = PROJECTS_BASE_DIR / ".queue_uploads" / job_id
    upload_dir.mkdir(parents=True, exist_ok=True)
    demo_wav = upload_dir / "demo_novo_dia.wav"

    def _cleanup() -> None:
        shutil.rmtree(upload_dir, ignore_errors=True)

    def _runner(cancel_evt, progress_cb, process_cb) -> None:
        progress_cb(3.0, "Preparando música de exemplo...", "Sintetizando áudio...")
        generate_demo_song(demo_wav, sr=payload.config.sample_rate)
        if cancel_evt.is_set():
            raise SeparationCancelledError("Cancelado antes de processar a música de exemplo.")
        run_full_pipeline(
            source_audio_path=demo_wav,
            title=payload.title,
            config=payload.config,
            project_id=project_id,
            base_dir=PROJECTS_BASE_DIR,
            progress_cb=progress_cb,
            cancel_event=cancel_evt,
            process_cb=process_cb,
        )

    try:
        job = JOB_QUEUE.enqueue(
            job_id=job_id,
            project_id=project_id,
            title=payload.title,
            kind="demo",
            separation_engine=payload.config.separation_engine,
            runner=_runner,
            cleanup_cb=_cleanup,
        )
    except QueueFullError as exc:
        _cleanup()
        raise HTTPException(status_code=429, detail=str(exc))
    except ProjectBusyError as exc:
        _cleanup()
        raise HTTPException(status_code=409, detail=str(exc))

    return {"job_id": job_id, "project_id": project_id, "job": job.model_dump()}


@app.post("/api/projects/{project_id}/reseparate")
def api_reseparate_project(project_id: str, payload: ReseparatePayload = Body(default_factory=ReseparatePayload)):
    project_id = _safe_pid(project_id)
    try:
        proj = load_project_map(project_id, base_dir=PROJECTS_BASE_DIR)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Projeto não encontrado.")
    if proj.import_mode == "multitrack":
        raise HTTPException(
            status_code=409,
            detail="Projetos importados em multipista já estão separados em faixas.",
        )

    job_id = f"job_{uuid.uuid4().hex[:10]}"
    project_lock = _get_project_lock(project_id)

    def _resep_attempt_cleanup() -> None:
        staging = get_project_dir(project_id, base_dir=PROJECTS_BASE_DIR) / "staging"
        if staging.exists():
            for st in staging.glob("resep_*"):
                shutil.rmtree(st, ignore_errors=True)

    def _runner(
        cancel_evt,
        progress_cb,
        process_cb,
        *,
        local_sub_stage_cb=None,
        job_meta_cb=None,
        retry_hint=None,
        has_queued_peers=None,
        attempt: int = 1,
    ) -> None:
        reseparate_project(
            project_id=project_id,
            engine=payload.separation_engine,
            base_dir=PROJECTS_BASE_DIR,
            progress_cb=progress_cb,
            cancel_event=cancel_evt,
            process_cb=process_cb,
            project_lock=project_lock,
            local_sub_stage_cb=local_sub_stage_cb,
            job_meta_cb=job_meta_cb,
            job_id=job_id,
            attempt=attempt,
            retry_hint=retry_hint,
            has_queued_peers=has_queued_peers,
        )

    try:
        job = JOB_QUEUE.enqueue(
            job_id=job_id,
            project_id=project_id,
            title=proj.title,
            kind="reseparate",
            separation_engine=payload.separation_engine,
            runner=_runner,
            max_attempts=3,
            attempt_cleanup_cb=_resep_attempt_cleanup,
        )
    except QueueFullError as exc:
        raise HTTPException(status_code=429, detail=str(exc))
    except ProjectBusyError as exc:
        raise HTTPException(status_code=409, detail=str(exc))

    return {"job_id": job_id, "project_id": project_id, "job": job.model_dump()}


@app.get("/api/jobs/{job_id}", response_model=JobProgress)
def api_get_job(job_id: str):
    try:
        return JOB_QUEUE.get_job(job_id)
    except JobNotFoundError:
        raise HTTPException(status_code=404, detail="Job não encontrado.")


@app.get("/api/shows", response_model=List[ShowPlan])
def api_list_shows():
    return list_show_plans(base_dir=SHOWS_BASE_DIR)


@app.post("/api/shows", response_model=ShowPlan, status_code=201)
def api_create_show(plan: ShowPlan):
    try:
        validate_show_id(plan.show_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    with _get_show_lock(plan.show_id):
        target = SHOWS_BASE_DIR / f"{plan.show_id}.json"
        if target.exists():
            raise HTTPException(
                status_code=409,
                detail=f"Já existe um plano de show com o identificador '{plan.show_id}'.",
            )
        save_show_plan(plan, base_dir=SHOWS_BASE_DIR)
        return load_show_plan(plan.show_id, base_dir=SHOWS_BASE_DIR)


@app.get("/api/shows/{show_id}", response_model=ShowPlan)
def api_get_show(show_id: str):
    try:
        return load_show_plan(show_id, base_dir=SHOWS_BASE_DIR)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Plano de show não encontrado.")


@app.put("/api/shows/{show_id}", response_model=ShowPlan)
def api_update_show(show_id: str, plan: ShowPlan):
    try:
        safe_id = validate_show_id(show_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    with _get_show_lock(safe_id):
        plan.show_id = safe_id
        save_show_plan(plan, base_dir=SHOWS_BASE_DIR)
        return load_show_plan(safe_id, base_dir=SHOWS_BASE_DIR)


@app.post("/api/shows/{show_id}/duplicate", response_model=ShowPlan, status_code=201)
def api_duplicate_show(show_id: str):
    try:
        safe_id = validate_show_id(show_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    with _get_show_lock(safe_id):
        try:
            return duplicate_show_plan(safe_id, base_dir=SHOWS_BASE_DIR)
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Plano de show não encontrado.")


@app.delete("/api/shows/{show_id}")
def api_delete_show(show_id: str):
    try:
        safe_id = validate_show_id(show_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    with _get_show_lock(safe_id):
        try:
            delete_show_plan(safe_id, base_dir=SHOWS_BASE_DIR)
            return {"deleted": True, "show_id": safe_id}
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Plano de show não encontrado.")


class TransposePayload(BaseModel):
    semitones: int
    transpose_drums: bool = False


class UpdateKeyPayload(BaseModel):
    musical_key: Optional[str] = None


class AnalyzeKeyPayload(BaseModel):
    force: bool = False


class ClickMultipliersPayload(BaseModel):
    region_multipliers: Dict[str, float]


@app.put("/api/projects/{project_id}/key", response_model=ProjectMap)
def api_update_project_key(project_id: str, payload: UpdateKeyPayload):
    safe_id = _safe_pid(project_id)
    with _get_project_lock(safe_id):
        try:
            proj = load_project_map(safe_id, base_dir=PROJECTS_BASE_DIR)
            raw_key = (payload.musical_key or "").strip()
            proj.musical_key = raw_key[:16] if raw_key else None
            proj.musical_key_source = "manual"
            save_project_map(proj, base_dir=PROJECTS_BASE_DIR)
            return proj
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")


@app.post("/api/projects/{project_id}/analyze-key", response_model=ProjectMap)
def api_analyze_project_key(project_id: str, payload: AnalyzeKeyPayload = Body(default_factory=AnalyzeKeyPayload)):
    safe_id = _safe_pid(project_id)
    _ensure_project_not_busy(safe_id)
    if JOB_QUEUE.playback_guard.has_active_show_lease():
        raise HTTPException(status_code=409, detail="Aguarde o fim da reprodução para detectar o tom.")

    # Load snapshot under lock, then release lock during librosa DSP so WAV streaming never blocks
    with _get_project_lock(safe_id):
        try:
            proj_snap = load_project_map(safe_id, base_dir=PROJECTS_BASE_DIR)
            pdir = get_project_dir(safe_id, base_dir=PROJECTS_BASE_DIR)
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        if not payload.force and proj_snap.musical_key_source == "manual":
            return proj_snap

    result = detect_key_from_wav_files(pdir, proj_snap)
    if result is None:
        raise HTTPException(
            status_code=422,
            detail="Nenhum áudio legível encontrado neste projeto para detectar o tom.",
        )

    with _get_project_lock(safe_id):
        try:
            proj_fresh = load_project_map(safe_id, base_dir=PROJECTS_BASE_DIR)
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        commit_detected_key(proj_fresh, result, force=payload.force)
        save_project_map(proj_fresh, base_dir=PROJECTS_BASE_DIR)
        return proj_fresh


@app.put("/api/projects/{project_id}/click-multipliers", response_model=ProjectMap)
def api_update_click_multipliers(project_id: str, payload: ClickMultipliersPayload):
    safe_id = _safe_pid(project_id)
    _ensure_project_not_busy(safe_id)
    with _get_project_lock(safe_id):
        _ensure_project_not_busy(safe_id)
        try:
            return update_region_click_multipliers(
                project_id=safe_id,
                region_multipliers=payload.region_multipliers,
                base_dir=PROJECTS_BASE_DIR,
            )
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/projects/{project_id}/transpose")
def api_transpose_project(project_id: str, payload: TransposePayload):
    safe_id = _safe_pid(project_id)
    s = int(payload.semitones)
    if s not in SUPPORTED_SEMITONES:
        raise HTTPException(status_code=400, detail="Transposição inválida. Use entre -6 e +6 semitons.")
    if JOB_QUEUE.playback_guard.has_active_show_lease():
        raise HTTPException(status_code=409, detail="Aguarde o fim da reprodução para ajustar o tom.")
    _ensure_project_not_busy(safe_id)

    with _get_project_lock(safe_id):
        try:
            proj = load_project_map(safe_id, base_dir=PROJECTS_BASE_DIR)
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")

        if s == 0:
            proj.transpose_semitones = 0
            proj.transpose_drums = bool(payload.transpose_drums)
            save_project_map(proj, base_dir=PROJECTS_BASE_DIR)
            return Response(content=proj.model_dump_json(), media_type="application/json", status_code=200)

        pdir_check = get_project_dir(safe_id, base_dir=PROJECTS_BASE_DIR)
        cached = find_cached_transposition(proj, s, bool(payload.transpose_drums), pdir=pdir_check)
        if cached is not None:
            proj.transpose_semitones = s
            proj.transpose_drums = bool(payload.transpose_drums)
            save_project_map(proj, base_dir=PROJECTS_BASE_DIR)
            return Response(content=proj.model_dump_json(), media_type="application/json", status_code=200)

        if not shutil.which("rubberband"):
            raise HTTPException(
                status_code=503,
                detail="Ferramenta de ajuste de tom indisponível neste computador.",
            )

    job_id = f"job_{uuid.uuid4().hex[:10]}"
    tdrums = bool(payload.transpose_drums)

    def _runner(cancel_evt, progress_cb, process_cb):
        pdir_local = get_project_dir(safe_id, base_dir=PROJECTS_BASE_DIR)
        with _get_project_lock(safe_id):
            proj_local = load_project_map(safe_id, base_dir=PROJECTS_BASE_DIR)
        entry = transpose_project_stems(
            pdir=pdir_local,
            project=proj_local,
            semitones=s,
            transpose_drums=tdrums,
            cancel_event=cancel_evt,
            progress_cb=progress_cb,
            process_cb=process_cb,
        )
        with _get_project_lock(safe_id):
            proj_fresh = load_project_map(safe_id, base_dir=PROJECTS_BASE_DIR)
            existing_list = [
                c for c in proj_fresh.cached_transpositions
                if not (c.semitones == entry.semitones and bool(c.transpose_drums) == bool(entry.transpose_drums))
            ]
            existing_list.append(entry)
            proj_fresh.cached_transpositions = existing_list
            proj_fresh.transpose_semitones = s
            proj_fresh.transpose_drums = tdrums
            save_project_map(proj_fresh, base_dir=PROJECTS_BASE_DIR)

    try:
        job = JOB_QUEUE.enqueue(
            job_id=job_id,
            project_id=safe_id,
            title=proj.title,
            kind="transpose",
            separation_engine=SeparationEngine.NONE,
            runner=_runner,
        )
    except QueueFullError as exc:
        raise HTTPException(status_code=429, detail=str(exc))
    except ProjectBusyError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    return Response(content=job.model_dump_json(), media_type="application/json", status_code=202)


class ExportShowBackupPayload(BaseModel):
    mode: Literal["metadata", "full"] = "full"
    include_raw_stems: bool = False
    output_path: Optional[str] = None


@app.post("/api/shows/{show_id}/export-backup")
def api_export_show_backup(show_id: str, payload: ExportShowBackupPayload = Body(default_factory=ExportShowBackupPayload)):
    try:
        safe_sid = validate_show_id(show_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    _cleanup_expired_show_backups()
    allow_local = os.environ.get("MAESTRO_ALLOW_LOCAL_EXPORT_DIR") == "1"
    export_allowlist = _parse_allowlist_dirs("MAESTRO_EXPORT_ALLOWLIST_DIRS")
    if payload.output_path and allow_local:
        raw_out = Path(payload.output_path)
        if not raw_out.name.lower().endswith(".maestroshow.zip"):
            raise HTTPException(status_code=400, detail="O caminho de backup deve terminar com '.maestroshow.zip'.")
        if _has_symlink_in_path(raw_out):
            raise HTTPException(status_code=400, detail="Links simbólicos não são permitidos no destino.")
        out_path = raw_out.resolve()
        if export_allowlist and not any(out_path.is_relative_to(root) for root in export_allowlist):
            raise HTTPException(status_code=403, detail="Destino fora dos diretórios permitidos.")
        filename = out_path.name
        download_url = None
    else:
        bdir = SHOWS_BASE_DIR / ".backups"
        bdir.mkdir(parents=True, exist_ok=True)
        backup_id = f"{safe_sid}_{uuid.uuid4().hex[:8]}"
        filename = f"{backup_id}.maestroshow.zip"
        out_path = bdir / filename
        download_url = f"/api/shows/{safe_sid}/backups/{filename}"

    try:
        res = export_show_backup(
            show_id=safe_sid,
            mode=payload.mode,
            out_path=out_path,
            shows_dir=SHOWS_BASE_DIR,
            projects_dir=PROJECTS_BASE_DIR,
            include_raw_stems=payload.include_raw_stems,
        )
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Plano de show não encontrado.")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {
        "filename": filename,
        "download_url": download_url,
        "path": str(res.zip_path),
        "size_bytes": res.size_bytes,
        "missing_project_ids": res.missing_project_ids,
        "warnings": res.warnings,
    }


@app.get("/api/shows/{show_id}/backups/{filename}")
def api_download_show_backup(show_id: str, filename: str):
    try:
        safe_sid = validate_show_id(show_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    if "/" in filename or "\\" in filename or ".." in filename or not filename.endswith(".maestroshow.zip"):
        raise HTTPException(status_code=400, detail="Nome de arquivo inválido.")
    if not filename.startswith(f"{safe_sid}_"):
        raise HTTPException(status_code=403, detail="Backup não pertence ao show informado.")
    base = (SHOWS_BASE_DIR / ".backups").resolve()
    raw_target = SHOWS_BASE_DIR / ".backups" / filename
    if raw_target.is_symlink():
        raise HTTPException(status_code=400, detail="Nome de arquivo inválido.")
    target = raw_target.resolve()
    if not target.is_relative_to(base) or not target.exists():
        raise HTTPException(status_code=404, detail="Pacote de show não encontrado ou expirado.")
    return FileResponse(path=str(target), media_type="application/zip", filename=filename)


@app.post("/api/shows/import-backup")
async def api_import_show_backup(
    file: UploadFile = File(...),
    conflict_policy: Literal["create_new", "skip_existing"] = Form("create_new"),
):
    bdir = SHOWS_BASE_DIR / ".backups"
    bdir.mkdir(parents=True, exist_ok=True)
    tmp_path = bdir / f".backup_upload_{uuid.uuid4().hex[:10]}.zip.tmp"
    out = None
    try:
        out = await run_in_threadpool(open, tmp_path, "wb")
        try:
            written = 0
            while True:
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                written += len(chunk)
                if written > MAX_SHOW_BACKUP_UPLOAD_BYTES:
                    raise HTTPException(status_code=413, detail="Pacote excede o limite de 16 GB.")
                await run_in_threadpool(out.write, chunk)
        finally:
            await run_in_threadpool(out.close)
            out = None
        res = await run_in_threadpool(
            import_show_backup,
            zip_path=tmp_path,
            shows_dir=SHOWS_BASE_DIR,
            projects_dir=PROJECTS_BASE_DIR,
            conflict_policy=conflict_policy,
        )
        return {
            "show": res.show.model_dump(),
            "imported_project_ids": res.imported_project_ids,
            "warnings": res.warnings,
        }
    except HTTPException:
        raise
    except (ValueError, zipfile.BadZipFile, zlib.error, EOFError, OSError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    finally:
        if out is not None:
            try:
                await run_in_threadpool(out.close)
            except OSError:
                pass
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


@app.post("/api/projects/{project_id}/analyze-loudness", response_model=ProjectMap)
def api_analyze_loudness(project_id: str):
    safe_id = _safe_pid(project_id)
    with _get_project_lock(safe_id):
        try:
            return analyze_project_loudness(safe_id, base_dir=PROJECTS_BASE_DIR)
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        except Exception as exc:
            logger.exception("Failed to analyze loudness: project_id=%s", safe_id)
            raise HTTPException(status_code=500, detail=str(exc))


@app.put("/api/projects/{project_id}/regencia-source", response_model=ProjectMap)
def api_set_regencia_source(project_id: str, payload: RegenciaSourcePayload):
    safe_id = _safe_pid(project_id)
    _ensure_project_not_busy(safe_id)
    with _get_project_lock(safe_id):
        _ensure_project_not_busy(safe_id)
        try:
            return set_project_regencia_source(
                project_id=safe_id,
                source=payload.source,
                base_dir=PROJECTS_BASE_DIR,
            )
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))


_ALLOWED_WAV_TRACK_IDS = set(ALL_KNOWN_TRACK_IDS) | {"regencia_original"}


@app.get("/api/projects/{project_id}/tracks/{track_id}.wav")
def api_get_track_wav(
    project_id: str,
    track_id: str,
    v: Optional[str] = None,
    transpose: int = 0,
    drums: int = 0,
):
    safe_id = _safe_pid(project_id)
    if track_id not in _ALLOWED_WAV_TRACK_IDS:
        raise HTTPException(status_code=400, detail=f"Identificador de faixa inválido: '{track_id}'.")
    st = int(transpose)
    if st not in SUPPORTED_SEMITONES:
        raise HTTPException(status_code=400, detail="Transposição inválida. Use entre -6 e +6 semitons.")
    with _get_project_lock(safe_id):
        if track_id == "regencia":
            try:
                ensure_regencia_wav_materialized(safe_id, base_dir=PROJECTS_BASE_DIR)
            except FileNotFoundError:
                raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        pdir = get_project_dir(safe_id, base_dir=PROJECTS_BASE_DIR)
        if st != 0:
            try:
                proj = load_project_map(safe_id, base_dir=PROJECTS_BASE_DIR)
                wav_path = resolve_track_wav_for_transpose(
                    pdir,
                    proj,
                    track_id,
                    st,
                    transpose_drums=bool(drums),
                )
            except FileNotFoundError:
                raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        else:
            wav_path = pdir / "tracks" / f"{track_id}.wav"
        if not wav_path.exists():
            raise HTTPException(status_code=404, detail=f"Faixa '{track_id}' não encontrada.")
        cache_hdr = (
            "private, max-age=31536000, immutable"
            if (v is not None and v.strip())
            else "no-store"
        )
        return FileResponse(
            path=str(wav_path),
            media_type="audio/wav",
            filename=f"{track_id}.wav",
            headers={"Cache-Control": cache_hdr},
        )


@app.put("/api/projects/{project_id}/regions", response_model=ProjectMap)
def api_update_regions(project_id: str, payload: UpdateRegionsPayload):
    safe_id = _safe_pid(project_id)
    _ensure_project_not_busy(safe_id)
    with _get_project_lock(safe_id):
        _ensure_project_not_busy(safe_id)
        try:
            return rerender_regions_and_quantization(
                project_id=safe_id,
                new_regions=payload.regions,
                click_settings=payload.click,
                regencia_settings=payload.regencia,
                base_dir=PROJECTS_BASE_DIR,
            )
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        except Exception as exc:
            logger.exception("Failed to update regions: project_id=%s", safe_id)
            raise HTTPException(status_code=500, detail=str(exc))


class ResetCuesPayload(BaseModel):
    regencia: Optional[RegenciaSettings] = None


@app.put("/api/projects/{project_id}/cues", response_model=ProjectMap)
def api_update_cues(project_id: str, payload: UpdateCuesPayload):
    safe_id = _safe_pid(project_id)
    _ensure_project_not_busy(safe_id)
    # Prewarm TTS phrases outside _get_project_lock so network retries never block WAV reads
    try:
        snapshot = load_project_map(safe_id, base_dir=PROJECTS_BASE_DIR)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Projeto não encontrado.")
    eff_reg = payload.regencia if payload.regencia is not None else snapshot.config.regencia
    prewarm_regencia_phrases(payload.cues, eff_reg, sr=snapshot.sample_rate, regions=snapshot.regions)

    with _get_project_lock(safe_id):
        _ensure_project_not_busy(safe_id)
        try:
            updated = rerender_guides_only(
                project_id=safe_id,
                cues=payload.cues,
                regencia_settings=payload.regencia,
                base_dir=PROJECTS_BASE_DIR,
                defer_regencia_wav=payload.defer_wav,
            )
            if payload.defer_wav and updated.regencia_wav_dirty:
                _schedule_regencia_materialization(safe_id, delay_sec=2.0)
            return updated
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        except Exception as exc:
            logger.exception("Failed to update cues: project_id=%s", safe_id)
            raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/projects/{project_id}/cues/reset", response_model=ProjectMap)
def api_reset_cues(project_id: str, payload: Optional[ResetCuesPayload] = Body(default=None)):
    safe_id = _safe_pid(project_id)
    _ensure_project_not_busy(safe_id)
    with _get_project_lock(safe_id):
        _ensure_project_not_busy(safe_id)
        try:
            return reset_cues_from_current_regions(
                project_id=safe_id,
                regencia_settings=payload.regencia if payload is not None else None,
                base_dir=PROJECTS_BASE_DIR,
            )
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        except Exception as exc:
            logger.exception("Failed to reset cues: project_id=%s", safe_id)
            raise HTTPException(status_code=500, detail=str(exc))


@app.put("/api/projects/{project_id}/click", response_model=ProjectMap)
def api_update_click(project_id: str, click_settings: ClickSettings):
    safe_id = _safe_pid(project_id)
    _ensure_project_not_busy(safe_id)
    with _get_project_lock(safe_id):
        _ensure_project_not_busy(safe_id)
        try:
            return rerender_guides_only(
                project_id=safe_id,
                click_settings=click_settings,
                base_dir=PROJECTS_BASE_DIR,
            )
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        except Exception as exc:
            logger.exception("Failed to update click: project_id=%s", safe_id)
            raise HTTPException(status_code=500, detail=str(exc))


class UpdateTrimPayload(BaseModel):
    trim: TrimSettings
    click: Optional[ClickSettings] = None


@app.put("/api/projects/{project_id}/trim", response_model=ProjectMap)
def api_update_trim(project_id: str, payload: dict = Body(...)):
    project_id = _safe_pid(project_id)
    _ensure_project_not_busy(project_id)
    if "trim" in payload and isinstance(payload["trim"], dict):
        parsed = UpdateTrimPayload.model_validate(payload)
        trim_settings = parsed.trim
        click_settings = parsed.click
    else:
        trim_settings = TrimSettings.model_validate(payload)
        click_settings = None
    with _get_project_lock(project_id):
        _ensure_project_not_busy(project_id)
        try:
            return rerender_trim_and_lead_in(
                project_id=project_id,
                trim_settings=trim_settings,
                click_settings=click_settings,
                base_dir=PROJECTS_BASE_DIR,
            )
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        except Exception as exc:
            logger.exception("Failed to update trim: project_id=%s", project_id)
            raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/projects/{project_id}/reanalyze", response_model=ProjectMap)
def api_reanalyze_project(project_id: str):
    project_id = _safe_pid(project_id)
    _ensure_project_not_busy(project_id)
    with _get_project_lock(project_id):
        _ensure_project_not_busy(project_id)
        try:
            return reanalyze_project_from_raw_stems(
                project_id=project_id,
                base_dir=PROJECTS_BASE_DIR,
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        except Exception as exc:
            logger.exception("Failed to reanalyze project: project_id=%s", project_id)
            raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/voice/clips/manifest")
def api_voice_clips_manifest(payload: VoiceClipManifestPayload):
    seen: set[tuple[str, str]] = set()
    clips = []
    sr = max(8000, min(96000, int(payload.sample_rate or 44100)))
    skip_edge = is_edge_tts_circuit_open()
    consecutive_non_neural = 0
    for item in payload.items:
        txt = (item.text or "").strip()
        if not txt:
            continue
        rate = (item.rate or payload.speech_rate or "+10%").strip()
        dedup = (rate, txt.lower())
        if dedup in seen:
            continue
        seen.add(dedup)
        meta = get_phrase_clip_meta(txt, payload.voice, rate, sr, skip_edge_tts=skip_edge)
        clips.append(meta)
        if meta.get("engine_used") != "edge-tts" and payload.voice != "offline-espeak-pt-br":
            consecutive_non_neural += 1
            if is_edge_tts_circuit_open() or consecutive_non_neural >= 2:
                skip_edge = True
        else:
            consecutive_non_neural = 0
    return {"clips": clips}


@app.get("/api/voice/clip/{clip_key}")
def api_get_voice_clip(clip_key: str):
    data = get_clip_wav_bytes_by_key(clip_key)
    if data is None:
        raise HTTPException(status_code=404, detail="Clipe de voz não encontrado.")
    return Response(
        content=data,
        media_type="audio/wav",
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )


@app.post("/api/voice/preview")
def api_preview_voice(payload: VoicePreviewPayload):
    text = payload.text.strip()
    if not text:
        raise HTTPException(status_code=400, detail="Texto vazio.")
    clip = synthesize_cue_phrase(text, payload.voice, payload.speech_rate, sr=44100)
    tmp_path: Optional[Path] = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
            tmp_path = Path(tmp.name)
        save_audio_wav(tmp_path, clip, sr=44100, bit_depth=16)
        data = tmp_path.read_bytes()
    finally:
        if tmp_path is not None and tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
    return Response(content=data, media_type="audio/wav", headers={"Cache-Control": "no-store"})


@app.put("/api/projects/{project_id}/dsp", response_model=ProjectMap)
def api_update_project_dsp(project_id: str, track_dsp: Dict[str, TrackDspSettings]):
    safe_id = _safe_pid(project_id)
    bad_keys = [k for k in track_dsp.keys() if k not in MUSICAL_TRACK_IDS]
    if bad_keys:
        raise HTTPException(
            status_code=400,
            detail=f"Chaves de tratamento inválidas: {bad_keys}. Permitido apenas em {list(MUSICAL_TRACK_IDS)}.",
        )
    if JOB_QUEUE.playback_guard.has_active_stage_or_playback_lease():
        raise HTTPException(
            status_code=409,
            detail="Não é possível alterar o tratamento das faixas durante reprodução ou no modo Show.",
        )
    _ensure_project_not_busy(safe_id)
    with _get_project_lock(safe_id):
        _ensure_project_not_busy(safe_id)
        try:
            project = load_project_map(safe_id, base_dir=PROJECTS_BASE_DIR)
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        project.track_dsp = dict(track_dsp)
        target_hash = compute_track_dsp_hash(project.track_dsp)
        project.processed_loudness_dirty = True
        save_project_map(project, base_dir=PROJECTS_BASE_DIR)
    _schedule_processed_loudness_refresh(safe_id, target_hash, base_dir=PROJECTS_BASE_DIR)
    return project


@app.post("/api/projects/{project_id}/export")
def api_export_project(project_id: str, request: ExportRequest):
    safe_id = _safe_pid(project_id)
    _ensure_project_not_busy(safe_id)
    with _get_project_lock(safe_id):
        _ensure_project_not_busy(safe_id)
        try:
            project = ensure_regencia_wav_materialized(safe_id, base_dir=PROJECTS_BASE_DIR)
            pdir = get_project_dir(safe_id, base_dir=PROJECTS_BASE_DIR)
            eff_req = request
            if request.output_dir:
                if os.environ.get("MAESTRO_ALLOW_LOCAL_EXPORT_DIR") != "1":
                    eff_req = request.model_copy(update={"output_dir": None})
                else:
                    raw_out = Path(request.output_dir)
                    if _has_symlink_in_path(raw_out):
                        raise HTTPException(status_code=400, detail="Links simbólicos não são permitidos no destino.")
                    resolved_out = raw_out.resolve()
                    export_allowlist = _parse_allowlist_dirs("MAESTRO_EXPORT_ALLOWLIST_DIRS")
                    if export_allowlist and not any(resolved_out.is_relative_to(root) for root in export_allowlist):
                        raise HTTPException(status_code=403, detail="Destino fora dos diretórios permitidos.")
                    eff_req = request.model_copy(update={"output_dir": str(resolved_out)})
            export_path, files = export_project_multitrack(pdir, project, eff_req)
            is_zip = export_path.suffix.lower() == ".zip"
            return {
                "success": True,
                "path": str(export_path),
                "is_zip": is_zip,
                "download_url": f"/api/projects/{safe_id}/exports/{export_path.name}" if is_zip else None,
                "files": files,
            }
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        except Exception as exc:
            logger.exception("Failed to export project: project_id=%s", safe_id)
            raise HTTPException(status_code=500, detail=str(exc))


@app.get("/api/projects/{project_id}/exports/{filename}")
def api_download_export(project_id: str, filename: str):
    safe_id = _safe_pid(project_id)
    if (
        "/" in filename
        or "\\" in filename
        or Path(filename).name != filename
        or ".." in filename
        or not filename.lower().endswith(".zip")
    ):
        raise HTTPException(status_code=400, detail="Nome de arquivo inválido.")
    pdir = get_project_dir(safe_id, base_dir=PROJECTS_BASE_DIR)
    exports_dir = (pdir / "exports").resolve()
    raw_file = pdir / "exports" / filename
    if raw_file.is_symlink():
        raise HTTPException(status_code=400, detail="Nome de arquivo inválido.")
    file_path = raw_file.resolve()
    if not file_path.is_relative_to(exports_dir) or not file_path.exists():
        raise HTTPException(status_code=404, detail="Arquivo de exportação não encontrado.")
    return FileResponse(path=str(file_path), media_type="application/zip", filename=file_path.name)


# Serve built frontend automatically when packaged or run standalone
FRONTEND_DIST = Path(__file__).resolve().parent.parent.parent / "frontend" / "dist"
if FRONTEND_DIST.exists():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIST), html=True), name="frontend")


def main() -> None:
    import uvicorn

    host = os.environ.get("MAESTRO_HOST", "127.0.0.1")
    port = int(os.environ.get("MAESTRO_PORT", "8765"))
    uvicorn.run(app, host=host, port=port, log_level="info")


if __name__ == "__main__":
    main()
