from __future__ import annotations

import json
import logging
import os
import shutil
import tempfile
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Literal, Optional

from fastapi import Body, FastAPI, File, Form, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .audio_io import save_audio_wav
from .demo_generator import generate_demo_song
from .exporter import export_project_multitrack
from .job_queue import (
    JobNotFoundError,
    JobQueueManager,
    ProjectBusyError,
    QueueFullError,
    startup_cleanup,
)
from .models import (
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
from .pipeline import (
    WORKSPACE_PROJECTS_DIR,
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
    set_project_regencia_source,
)
from .regencia_generator import (
    get_available_voices,
    get_clip_wav_bytes_by_key,
    get_phrase_clip_meta,
    is_edge_tts_available,
    is_espeak_available,
    prewarm_regencia_phrases,
    synthesize_cue_phrase,
)
from .separation_backends import (
    SeparationCancelledError,
    detect_compute_device,
    get_backend_capabilities,
)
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

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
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


@app.on_event("startup")
def _on_startup() -> None:
    try:
        startup_cleanup(PROJECTS_BASE_DIR)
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
    regions: List[TempoRegion]
    click: Optional[ClickSettings] = None
    regencia: Optional[RegenciaSettings] = None


class UpdateCuesPayload(BaseModel):
    cues: List[CueEvent]
    regencia: Optional[RegenciaSettings] = None
    defer_wav: bool = False


class VoiceClipManifestItem(BaseModel):
    text: str
    rate: Optional[str] = None


class VoiceClipManifestPayload(BaseModel):
    voice: str
    speech_rate: str = "+10%"
    sample_rate: int = 44100
    items: List[VoiceClipManifestItem] = []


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
    text: str
    voice: str = "pt-BR-AntonioNeural"
    speech_rate: str = "+12%"


class DemoRequestPayload(BaseModel):
    title: str = "Demo · Novo Dia (Multi-BPM)"
    config: ProcessingConfig = ProcessingConfig(separation_engine=SeparationEngine.FAST_DSP)


class ReseparatePayload(BaseModel):
    separation_engine: SeparationEngine = SeparationEngine.BS_ROFORMER_CASCADE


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
        "active_backend": caps["active_backend"],
        "voices": get_available_voices(),
    }


@app.get("/api/jobs", response_model=List[JobProgress])
def api_list_jobs():
    return JOB_QUEUE.list_jobs()


@app.post("/api/jobs/clear-finished")
def api_clear_finished_jobs():
    removed = JOB_QUEUE.clear_finished()
    return {"cleared": removed}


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


@app.get("/api/projects/{project_id}", response_model=ProjectMap)
def api_get_project(project_id: str):
    try:
        return load_project_map(project_id, base_dir=PROJECTS_BASE_DIR)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Projeto não encontrado.")


@app.delete("/api/projects/{project_id}")
def api_delete_project(project_id: str):
    _ensure_project_not_busy(project_id)
    with _get_project_lock(project_id):
        _ensure_project_not_busy(project_id)
        pdir = get_project_dir(project_id, base_dir=PROJECTS_BASE_DIR)
        if not pdir.exists():
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        shutil.rmtree(pdir, ignore_errors=True)
        return {"deleted": True, "project_id": project_id}


MAX_MULTITRACK_UPLOAD_BYTES = 3 * 1024 * 1024 * 1024  # 3 GiB aggregate cap


class RegenciaSourcePayload(BaseModel):
    source: Literal["generated", "original"]


class MultitrackLocalImportPayload(BaseModel):
    title: Optional[str] = None
    paths: List[str]
    role_overrides: Dict[str, str] = {}
    config: ProcessingConfig = ProcessingConfig(separation_engine=SeparationEngine.NONE)


@app.post("/api/projects/upload")
async def api_upload_project(
    file: UploadFile = File(...),
    title: Optional[str] = Form(default=None),
    config_json: Optional[str] = Form(default=None),
    skip_separation: bool = Form(default=False),
    split_channel_music_side: Optional[str] = Form(default=None),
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

    song_title = (title or Path(file.filename).stem).strip() or "Nova Música VS"
    project_id = f"vs_{uuid.uuid4().hex[:10]}"
    job_id = f"job_{uuid.uuid4().hex[:10]}"

    upload_dir = PROJECTS_BASE_DIR / ".queue_uploads" / job_id
    upload_dir.mkdir(parents=True, exist_ok=True)
    suffix = Path(file.filename).suffix.lower() or ".wav"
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
    except Exception:
        shutil.rmtree(upload_dir, ignore_errors=True)
        raise

    def _cleanup() -> None:
        shutil.rmtree(upload_dir, ignore_errors=True)

    def _runner(cancel_evt, progress_cb, process_cb) -> None:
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
        )

    try:
        job = JOB_QUEUE.enqueue(
            job_id=job_id,
            project_id=project_id,
            title=song_title,
            kind="import",
            separation_engine=config.separation_engine,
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


@app.post("/api/projects/import-multitrack-local")
def api_import_multitrack_local(payload: MultitrackLocalImportPayload):
    if not payload.paths:
        raise HTTPException(status_code=400, detail="Nenhum arquivo ou pasta selecionado.")

    resolved_paths: List[Path] = []
    for raw_p in payload.paths:
        p = Path(raw_p)
        if not p.is_absolute():
            raise HTTPException(status_code=400, detail=f"Caminho local inválido: {raw_p}")
        if p.is_symlink():
            raise HTTPException(status_code=400, detail=f"Links simbólicos não são permitidos: {p.name}")
        if not p.exists():
            raise HTTPException(status_code=400, detail=f"Caminho não encontrado: {p.name}")
        if not (p.is_file() or p.is_dir()):
            raise HTTPException(status_code=400, detail=f"Tipo de item inválido: {p.name}")
        resolved_paths.append(p.resolve())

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
            raw_name = Path(up.filename or f"track_{idx}.wav").name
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

    def _runner(cancel_evt, progress_cb, process_cb) -> None:
        reseparate_project(
            project_id=project_id,
            engine=payload.separation_engine,
            base_dir=PROJECTS_BASE_DIR,
            progress_cb=progress_cb,
            cancel_event=cancel_evt,
            process_cb=process_cb,
            project_lock=project_lock,
        )

    try:
        job = JOB_QUEUE.enqueue(
            job_id=job_id,
            project_id=project_id,
            title=proj.title,
            kind="reseparate",
            separation_engine=payload.separation_engine,
            runner=_runner,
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


@app.put("/api/projects/{project_id}/regencia-source", response_model=ProjectMap)
def api_set_regencia_source(project_id: str, payload: RegenciaSourcePayload):
    _ensure_project_not_busy(project_id)
    with _get_project_lock(project_id):
        _ensure_project_not_busy(project_id)
        try:
            return set_project_regencia_source(
                project_id=project_id,
                source=payload.source,
                base_dir=PROJECTS_BASE_DIR,
            )
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/projects/{project_id}/tracks/{track_id}.wav")
def api_get_track_wav(project_id: str, track_id: str):
    with _get_project_lock(project_id):
        if track_id == "regencia":
            try:
                ensure_regencia_wav_materialized(project_id, base_dir=PROJECTS_BASE_DIR)
            except FileNotFoundError:
                raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        pdir = get_project_dir(project_id, base_dir=PROJECTS_BASE_DIR)
        wav_path = pdir / "tracks" / f"{track_id}.wav"
        if not wav_path.exists():
            raise HTTPException(status_code=404, detail=f"Faixa '{track_id}' não encontrada.")
        return FileResponse(
            path=str(wav_path),
            media_type="audio/wav",
            filename=f"{track_id}.wav",
            headers={"Cache-Control": "no-store"},
        )


@app.put("/api/projects/{project_id}/regions", response_model=ProjectMap)
def api_update_regions(project_id: str, payload: UpdateRegionsPayload):
    _ensure_project_not_busy(project_id)
    with _get_project_lock(project_id):
        _ensure_project_not_busy(project_id)
        try:
            return rerender_regions_and_quantization(
                project_id=project_id,
                new_regions=payload.regions,
                click_settings=payload.click,
                regencia_settings=payload.regencia,
                base_dir=PROJECTS_BASE_DIR,
            )
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        except Exception as exc:
            logger.exception("Failed to update regions: project_id=%s", project_id)
            raise HTTPException(status_code=500, detail=str(exc))


class ResetCuesPayload(BaseModel):
    regencia: Optional[RegenciaSettings] = None


@app.put("/api/projects/{project_id}/cues", response_model=ProjectMap)
def api_update_cues(project_id: str, payload: UpdateCuesPayload):
    _ensure_project_not_busy(project_id)
    # Prewarm TTS phrases outside _get_project_lock so network retries never block WAV reads
    try:
        snapshot = load_project_map(project_id, base_dir=PROJECTS_BASE_DIR)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Projeto não encontrado.")
    eff_reg = payload.regencia if payload.regencia is not None else snapshot.config.regencia
    prewarm_regencia_phrases(payload.cues, eff_reg, sr=snapshot.sample_rate)

    with _get_project_lock(project_id):
        _ensure_project_not_busy(project_id)
        try:
            updated = rerender_guides_only(
                project_id=project_id,
                cues=payload.cues,
                regencia_settings=payload.regencia,
                base_dir=PROJECTS_BASE_DIR,
                defer_regencia_wav=payload.defer_wav,
            )
            if payload.defer_wav and updated.regencia_wav_dirty:
                _schedule_regencia_materialization(project_id, delay_sec=2.0)
            return updated
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        except Exception as exc:
            logger.exception("Failed to update cues: project_id=%s", project_id)
            raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/projects/{project_id}/cues/reset", response_model=ProjectMap)
def api_reset_cues(project_id: str, payload: Optional[ResetCuesPayload] = Body(default=None)):
    _ensure_project_not_busy(project_id)
    with _get_project_lock(project_id):
        _ensure_project_not_busy(project_id)
        try:
            return reset_cues_from_current_regions(
                project_id=project_id,
                regencia_settings=payload.regencia if payload is not None else None,
                base_dir=PROJECTS_BASE_DIR,
            )
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        except Exception as exc:
            logger.exception("Failed to reset cues: project_id=%s", project_id)
            raise HTTPException(status_code=500, detail=str(exc))


@app.put("/api/projects/{project_id}/click", response_model=ProjectMap)
def api_update_click(project_id: str, click_settings: ClickSettings):
    _ensure_project_not_busy(project_id)
    with _get_project_lock(project_id):
        _ensure_project_not_busy(project_id)
        try:
            return rerender_guides_only(
                project_id=project_id,
                click_settings=click_settings,
                base_dir=PROJECTS_BASE_DIR,
            )
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        except Exception as exc:
            logger.exception("Failed to update click: project_id=%s", project_id)
            raise HTTPException(status_code=500, detail=str(exc))


class UpdateTrimPayload(BaseModel):
    trim: TrimSettings
    click: Optional[ClickSettings] = None


@app.put("/api/projects/{project_id}/trim", response_model=ProjectMap)
def api_update_trim(project_id: str, payload: dict = Body(...)):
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
    for item in payload.items:
        txt = (item.text or "").strip()
        if not txt:
            continue
        rate = (item.rate or payload.speech_rate or "+10%").strip()
        dedup = (rate, txt.lower())
        if dedup in seen:
            continue
        seen.add(dedup)
        clips.append(get_phrase_clip_meta(txt, payload.voice, rate, sr))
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
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=True) as tmp:
        save_audio_wav(tmp.name, clip, sr=44100, bit_depth=16)
        data = Path(tmp.name).read_bytes()
    return Response(content=data, media_type="audio/wav", headers={"Cache-Control": "no-store"})


@app.post("/api/projects/{project_id}/export")
def api_export_project(project_id: str, request: ExportRequest):
    _ensure_project_not_busy(project_id)
    with _get_project_lock(project_id):
        _ensure_project_not_busy(project_id)
        try:
            project = ensure_regencia_wav_materialized(project_id, base_dir=PROJECTS_BASE_DIR)
            pdir = get_project_dir(project_id, base_dir=PROJECTS_BASE_DIR)
            export_path, files = export_project_multitrack(pdir, project, request)
            is_zip = export_path.suffix.lower() == ".zip"
            return {
                "success": True,
                "path": str(export_path),
                "is_zip": is_zip,
                "download_url": f"/api/projects/{project_id}/exports/{export_path.name}" if is_zip else None,
                "files": files,
            }
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        except Exception as exc:
            logger.exception("Failed to export project: project_id=%s", project_id)
            raise HTTPException(status_code=500, detail=str(exc))


@app.get("/api/projects/{project_id}/exports/{filename}")
def api_download_export(project_id: str, filename: str):
    pdir = get_project_dir(project_id, base_dir=PROJECTS_BASE_DIR)
    file_path = pdir / "exports" / Path(filename).name
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="Arquivo de exportação não encontrado.")
    return FileResponse(path=str(file_path), media_type="application/zip", filename=file_path.name)


# Serve built frontend automatically when packaged or run standalone
FRONTEND_DIST = Path(__file__).resolve().parent.parent.parent / "frontend" / "dist"
if FRONTEND_DIST.exists():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIST), html=True), name="frontend")


def main() -> None:
    import uvicorn

    port = int(os.environ.get("MAESTRO_PORT", "8765"))
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="info")


if __name__ == "__main__":
    main()
