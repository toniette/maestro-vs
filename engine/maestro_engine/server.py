from __future__ import annotations

import json
import os
import shutil
import tempfile
import threading
import uuid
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
)
from .pipeline import (
    WORKSPACE_PROJECTS_DIR,
    get_project_dir,
    list_projects,
    load_project_map,
    rerender_guides_only,
    rerender_regions_and_quantization,
    run_full_pipeline,
)
from .regencia_generator import (
    get_available_voices,
    is_edge_tts_available,
    is_espeak_available,
    synthesize_cue_phrase,
)
from .separator import is_demucs_available

app = FastAPI(title="MaestroVS Audio Engine API", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# In-memory job tracker
JOBS: Dict[str, JobProgress] = {}
JOBS_LOCK = threading.Lock()

PROJECTS_BASE_DIR = Path(os.environ.get("MAESTRO_PROJECTS_DIR", str(WORKSPACE_PROJECTS_DIR)))
PROJECTS_BASE_DIR.mkdir(parents=True, exist_ok=True)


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


def _set_job(job_id: str, **kwargs) -> None:
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if job:
            for k, v in kwargs.items():
                setattr(job, k, v)


def _run_pipeline_bg(
    job_id: str,
    project_id: str,
    source_path: Path,
    title: str,
    config: ProcessingConfig,
    cleanup_source_parent: bool = False,
) -> None:
    try:
        _set_job(job_id, status="running", progress=2.0, stage="Iniciando pipeline VS...")

        def cb(pct: float, stage: str, detail: str) -> None:
            _set_job(job_id, status="running", progress=round(pct, 1), stage=stage, detail=detail)

        run_full_pipeline(
            source_audio_path=source_path,
            title=title,
            config=config,
            project_id=project_id,
            base_dir=PROJECTS_BASE_DIR,
            progress_cb=cb,
        )
        _set_job(job_id, status="completed", progress=100.0, stage="Concluído", detail="Projeto VS pronto.")
    except Exception as exc:
        _set_job(job_id, status="failed", stage="Erro no processamento", error=str(exc), detail=str(exc))
    finally:
        if cleanup_source_parent and source_path.parent.exists():
            shutil.rmtree(source_path.parent, ignore_errors=True)


@app.get("/api/health")
def health():
    return {
        "status": "ok",
        "version": "1.0.0",
        "demucs_available": is_demucs_available(),
        "rubberband_available": shutil.which("rubberband") is not None,
        "ffmpeg_available": shutil.which("ffmpeg") is not None,
        "edge_tts_available": is_edge_tts_available(),
        "espeak_available": is_espeak_available(),
        "voices": get_available_voices(),
    }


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
        JOBS[job_id] = JobProgress(job_id=job_id, project_id=project_id, status="queued", stage="Na fila...")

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
        JOBS[job_id] = JobProgress(job_id=job_id, project_id=project_id, status="queued", stage="Preparando música demo...")

    t = threading.Thread(
        target=_run_pipeline_bg,
        args=(job_id, project_id, demo_wav, payload.title, payload.config, True),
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
        raise HTTPException(status_code=500, detail=str(exc))


@app.put("/api/projects/{project_id}/cues", response_model=ProjectMap)
def api_update_cues(project_id: str, payload: UpdateCuesPayload):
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
        raise HTTPException(status_code=500, detail=str(exc))


@app.put("/api/projects/{project_id}/click", response_model=ProjectMap)
def api_update_click(project_id: str, click_settings: ClickSettings):
    try:
        return rerender_guides_only(
            project_id=project_id,
            click_settings=click_settings,
            base_dir=PROJECTS_BASE_DIR,
        )
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Projeto não encontrado.")
    except Exception as exc:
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
    host = os.environ.get("MAESTRO_HOST", "127.0.0.1")
    uvicorn.run(app, host=host, port=port, log_level="info")


if __name__ == "__main__":
    main()
