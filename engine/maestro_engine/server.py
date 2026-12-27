from __future__ import annotations

import logging
import os
import shutil
import tempfile
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Optional

from fastapi import Body, FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .audio_io import save_audio_wav
from .demo_generator import generate_demo_song
from .exporter import export_project_multitrack
from .models import (
    ClickSettings,
    CueEvent,
    ExportRequest,
    JobProgress,
    ProcessingConfig,
    ProjectMap,
    RegenciaSettings,
    SeparationEngine,
    TempoRegion,
    TrimSettings,
)
from .pipeline import (
    WORKSPACE_PROJECTS_DIR,
    get_project_dir,
    list_projects,
    load_project_map,
    reanalyze_project_from_raw_stems,
    rerender_guides_only,
    rerender_regions_and_quantization,
    rerender_trim_and_lead_in,
    reseparate_project,
    run_full_pipeline,
)
from .regencia_generator import (
    get_available_voices,
    is_edge_tts_available,
    is_espeak_available,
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

# In-memory job tracker & concurrency guards
JOBS: Dict[str, JobProgress] = {}
JOB_CANCEL_EVENTS: Dict[str, threading.Event] = {}
PROJECT_ACTIVE_JOBS: Dict[str, str] = {}
JOBS_LOCK = threading.Lock()
PROJECT_LOCKS: Dict[str, threading.Lock] = {}
PROJECT_LOCKS_GUARD = threading.Lock()
NEURAL_JOB_SEMAPHORE = threading.Semaphore(1)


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


class VoicePreviewPayload(BaseModel):
    text: str
    voice: str = "pt-BR-AntonioNeural"
    speech_rate: str = "+12%"


class DemoRequestPayload(BaseModel):
    title: str = "Demo · Novo Dia (Multi-BPM)"
    config: ProcessingConfig = ProcessingConfig(separation_engine=SeparationEngine.FAST_DSP)


class ReseparatePayload(BaseModel):
    separation_engine: SeparationEngine = SeparationEngine.BS_ROFORMER_CASCADE


def _set_job(job_id: str, **kwargs) -> None:
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if job:
            for k, v in kwargs.items():
                setattr(job, k, v)


def _ensure_project_not_busy(project_id: str) -> None:
    with JOBS_LOCK:
        active_id = PROJECT_ACTIVE_JOBS.get(project_id)
        if active_id:
            raise HTTPException(
                status_code=409,
                detail="Esta música está sendo processada no momento. Aguarde ou cancele antes de editar.",
            )


def _is_neural_engine(engine: SeparationEngine) -> bool:
    return engine != SeparationEngine.FAST_DSP


def _infer_sub_stage(stage: str, detail: str) -> str:
    txt = f"{stage} {detail}".lower()
    if "baixando" in txt or "download" in txt:
        return "downloading_model"
    if "carregando" in txt:
        return "loading_model"
    if "quantiz" in txt or "bypass" in txt or "alinhando" in txt:
        return "quantizing"
    if "separando" in txt or "re-separando" in txt or "estágio" in txt:
        return "separating"
    if "regência" in txt or "click" in txt:
        return "rendering_guides"
    return "processing"


def _run_pipeline_bg(
    job_id: str,
    project_id: str,
    source_path: Path,
    title: str,
    config: ProcessingConfig,
    cleanup_source_parent: bool = False,
) -> None:
    cancel_evt = JOB_CANCEL_EVENTS[job_id]
    is_neural = _is_neural_engine(config.separation_engine)
    acquired = False
    try:
        if is_neural:
            _set_job(job_id, status="queued", stage="Aguardando na fila...", sub_stage="queued")
            while not cancel_evt.is_set():
                if NEURAL_JOB_SEMAPHORE.acquire(timeout=0.3):
                    acquired = True
                    break
            if cancel_evt.is_set():
                raise SeparationCancelledError("Cancelado antes de iniciar.")

        _set_job(
            job_id,
            status="running",
            progress=2.0,
            stage="Preparando música...",
            sub_stage="starting",
            cancellable=True,
        )

        def cb(pct: float, stage: str, detail: str) -> None:
            _set_job(
                job_id,
                status="running",
                progress=round(pct, 1),
                stage=stage,
                sub_stage=_infer_sub_stage(stage, detail),
                detail=detail,
            )

        run_full_pipeline(
            source_audio_path=source_path,
            title=title,
            config=config,
            project_id=project_id,
            base_dir=PROJECTS_BASE_DIR,
            progress_cb=cb,
            cancel_event=cancel_evt,
        )
        _set_job(job_id, status="completed", progress=100.0, stage="Concluído", sub_stage="completed", detail="Música pronta para uso.", cancellable=False)
    except SeparationCancelledError as exc:
        logger.info("Job cancelled: job_id=%s project_id=%s", job_id, project_id)
        _set_job(job_id, status="cancelled", stage="Cancelado", sub_stage="cancelled", error=str(exc), detail="Operação cancelada.", cancellable=False)
    except Exception as exc:
        logger.exception("Pipeline job failed: job_id=%s project_id=%s", job_id, project_id)
        _set_job(job_id, status="failed", stage="Não foi possível concluir", sub_stage="failed", error=str(exc), detail="Ocorreu um problema durante o processamento.", cancellable=False)
    finally:
        if acquired:
            NEURAL_JOB_SEMAPHORE.release()
        with JOBS_LOCK:
            if PROJECT_ACTIVE_JOBS.get(project_id) == job_id:
                PROJECT_ACTIVE_JOBS.pop(project_id, None)
        if cleanup_source_parent and source_path.parent.exists():
            shutil.rmtree(source_path.parent, ignore_errors=True)


def _run_reseparate_bg(
    job_id: str,
    project_id: str,
    engine: SeparationEngine,
) -> None:
    cancel_evt = JOB_CANCEL_EVENTS[job_id]
    is_neural = _is_neural_engine(engine)
    acquired = False
    try:
        if is_neural:
            _set_job(job_id, status="queued", stage="Aguardando na fila...", sub_stage="queued")
            while not cancel_evt.is_set():
                if NEURAL_JOB_SEMAPHORE.acquire(timeout=0.3):
                    acquired = True
                    break
            if cancel_evt.is_set():
                raise SeparationCancelledError("Cancelado antes de iniciar.")

        _set_job(
            job_id,
            status="running",
            progress=2.0,
            stage="Preparando nova separação...",
            sub_stage="starting",
            cancellable=True,
        )

        def cb(pct: float, stage: str, detail: str) -> None:
            _set_job(
                job_id,
                status="running",
                progress=round(pct, 1),
                stage=stage,
                sub_stage=_infer_sub_stage(stage, detail),
                detail=detail,
            )

        reseparate_project(
            project_id=project_id,
            engine=engine,
            base_dir=PROJECTS_BASE_DIR,
            progress_cb=cb,
            cancel_event=cancel_evt,
        )
        _set_job(
            job_id,
            status="completed",
            progress=100.0,
            stage="Concluído",
            sub_stage="completed",
            detail="Instrumentos atualizados com suas edições preservadas.",
            cancellable=False,
        )
    except SeparationCancelledError as exc:
        logger.info("Re-separation cancelled: job_id=%s project_id=%s", job_id, project_id)
        _set_job(job_id, status="cancelled", stage="Cancelado", sub_stage="cancelled", error=str(exc), detail="Operação cancelada.", cancellable=False)
    except Exception as exc:
        logger.exception("Re-separation job failed: job_id=%s project_id=%s", job_id, project_id)
        _set_job(job_id, status="failed", stage="Não foi possível concluir", sub_stage="failed", error=str(exc), detail="Ocorreu um problema durante o processamento.", cancellable=False)
    finally:
        if acquired:
            NEURAL_JOB_SEMAPHORE.release()
        with JOBS_LOCK:
            if PROJECT_ACTIVE_JOBS.get(project_id) == job_id:
                PROJECT_ACTIVE_JOBS.pop(project_id, None)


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
    with JOBS_LOCK:
        # Return active jobs first, then recent finished ones (newest first)
        return sorted(
            list(JOBS.values()),
            key=lambda j: (0 if j.status in ("queued", "running") else 1, j.started_at or ""),
            reverse=False,
        )[:20]


@app.post("/api/jobs/{job_id}/cancel", response_model=JobProgress)
def api_cancel_job(job_id: str):
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        evt = JOB_CANCEL_EVENTS.get(job_id)
        if not job or not evt:
            raise HTTPException(status_code=404, detail="Job não encontrado.")
        if job.status in ("completed", "failed", "cancelled"):
            return job
        evt.set()
        job.stage = "Cancelando processamento..."
        job.sub_stage = "cancelling"
        job.cancellable = False
        return job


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


@app.post("/api/projects/upload")
async def api_upload_project(
    file: UploadFile = File(...),
    title: Optional[str] = Form(default=None),
    config_json: Optional[str] = Form(default=None),
):
    if not file.filename:
        raise HTTPException(status_code=400, detail="Nenhum arquivo enviado.")

    config = ProcessingConfig()
    if config_json:
        try:
            config = ProcessingConfig.model_validate_json(config_json)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Configuração inválida: {exc}")

    song_title = (title or Path(file.filename).stem).strip() or "Nova Música VS"
    project_id = f"vs_{uuid.uuid4().hex[:10]}"
    job_id = f"job_{uuid.uuid4().hex[:10]}"

    tmp_dir = Path(tempfile.mkdtemp(prefix="maestro_upload_"))
    suffix = Path(file.filename).suffix.lower() or ".wav"
    tmp_file = tmp_dir / f"upload{suffix}"
    with open(tmp_file, "wb") as out:
        shutil.copyfileobj(file.file, out)

    with JOBS_LOCK:
        JOB_CANCEL_EVENTS[job_id] = threading.Event()
        PROJECT_ACTIVE_JOBS[project_id] = job_id
        JOBS[job_id] = JobProgress(
            job_id=job_id,
            project_id=project_id,
            status="queued",
            stage="Na fila...",
            sub_stage="queued",
            device=detect_compute_device() if _is_neural_engine(config.separation_engine) else "cpu",
            cancellable=True,
            started_at=datetime.now(timezone.utc).isoformat(),
        )

    t = threading.Thread(
        target=_run_pipeline_bg,
        args=(job_id, project_id, tmp_file, song_title, config, True),
        daemon=True,
    )
    t.start()
    return {"job_id": job_id, "project_id": project_id}


@app.post("/api/projects/demo")
def api_create_demo(payload: DemoRequestPayload = Body(default_factory=DemoRequestPayload)):
    project_id = f"vs_{uuid.uuid4().hex[:10]}"
    job_id = f"job_{uuid.uuid4().hex[:10]}"

    tmp_dir = Path(tempfile.mkdtemp(prefix="maestro_demo_"))
    demo_wav = tmp_dir / "demo_novo_dia.wav"
    generate_demo_song(demo_wav, sr=payload.config.sample_rate)

    with JOBS_LOCK:
        JOB_CANCEL_EVENTS[job_id] = threading.Event()
        PROJECT_ACTIVE_JOBS[project_id] = job_id
        JOBS[job_id] = JobProgress(
            job_id=job_id,
            project_id=project_id,
            status="queued",
            stage="Preparando música demo...",
            sub_stage="queued",
            device="cpu",
            cancellable=True,
            started_at=datetime.now(timezone.utc).isoformat(),
        )

    t = threading.Thread(
        target=_run_pipeline_bg,
        args=(job_id, project_id, demo_wav, payload.title, payload.config, True),
        daemon=True,
    )
    t.start()
    return {"job_id": job_id, "project_id": project_id}


@app.post("/api/projects/{project_id}/reseparate")
def api_reseparate_project(project_id: str, payload: ReseparatePayload = Body(default_factory=ReseparatePayload)):
    try:
        load_project_map(project_id, base_dir=PROJECTS_BASE_DIR)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Projeto não encontrado.")

    _ensure_project_not_busy(project_id)
    job_id = f"job_{uuid.uuid4().hex[:10]}"

    with JOBS_LOCK:
        JOB_CANCEL_EVENTS[job_id] = threading.Event()
        PROJECT_ACTIVE_JOBS[project_id] = job_id
        JOBS[job_id] = JobProgress(
            job_id=job_id,
            project_id=project_id,
            status="queued",
            stage="Aguardando na fila...",
            sub_stage="queued",
            device=detect_compute_device() if _is_neural_engine(payload.separation_engine) else "cpu",
            cancellable=True,
            started_at=datetime.now(timezone.utc).isoformat(),
        )

    t = threading.Thread(
        target=_run_reseparate_bg,
        args=(job_id, project_id, payload.separation_engine),
        daemon=True,
    )
    t.start()
    return {"job_id": job_id, "project_id": project_id}


@app.get("/api/jobs/{job_id}", response_model=JobProgress)
def api_get_job(job_id: str):
    with JOBS_LOCK:
        job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job não encontrado.")
    return job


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


@app.get("/api/projects/{project_id}/tracks/{track_id}.wav")
def api_get_track_wav(project_id: str, track_id: str):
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


@app.put("/api/projects/{project_id}/cues", response_model=ProjectMap)
def api_update_cues(project_id: str, payload: UpdateCuesPayload):
    _ensure_project_not_busy(project_id)
    with _get_project_lock(project_id):
        _ensure_project_not_busy(project_id)
        try:
            return rerender_guides_only(
                project_id=project_id,
                cues=payload.cues,
                regencia_settings=payload.regencia,
                base_dir=PROJECTS_BASE_DIR,
            )
        except FileNotFoundError:
            raise HTTPException(status_code=404, detail="Projeto não encontrado.")
        except Exception as exc:
            logger.exception("Failed to update cues: project_id=%s", project_id)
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


@app.put("/api/projects/{project_id}/trim", response_model=ProjectMap)
def api_update_trim(project_id: str, trim_settings: TrimSettings):
    _ensure_project_not_busy(project_id)
    with _get_project_lock(project_id):
        _ensure_project_not_busy(project_id)
        try:
            return rerender_trim_and_lead_in(
                project_id=project_id,
                trim_settings=trim_settings,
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
    try:
        project = load_project_map(project_id, base_dir=PROJECTS_BASE_DIR)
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
