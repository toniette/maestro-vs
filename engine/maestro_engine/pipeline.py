from __future__ import annotations

import json
import shutil
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Dict, List, Optional

import numpy as np

from .audio_io import compute_waveform_peaks, load_audio_stereo, save_audio_wav
from .click_generator import generate_click_track
from .models import (
    ClickSettings,
    CueEvent,
    ProcessingConfig,
    ProjectMap,
    RegenciaSettings,
    StemTrackInfo,
    TempoRegion,
)
from .regencia_generator import generate_regencia_track
from .separator import STEM_METADATA, STEM_ORDER, separate_stems
from .structure_analyzer import analyze_structure_and_cues, recompute_all_cue_times
from .tempo_quantizer import (
    analyze_tempo_regions,
    build_quantized_grid_from_regions,
    quantize_stems,
)

WORKSPACE_PROJECTS_DIR = Path(__file__).resolve().parent.parent / "projects"

GUIDE_METADATA = {
    "click": {"name": "Click / Metrônomo", "color": "#f59e0b", "default_volume": 0.85, "default_pan": -1.0},
    "regencia": {"name": "Regência (Voz Guia)", "color": "#38bdf8", "default_volume": 0.95, "default_pan": -1.0},
}


def get_project_dir(project_id: str, base_dir: Path = WORKSPACE_PROJECTS_DIR) -> Path:
    return base_dir / project_id


def load_project_map(project_id: str, base_dir: Path = WORKSPACE_PROJECTS_DIR) -> ProjectMap:
    pdir = get_project_dir(project_id, base_dir)
    map_path = pdir / "project.json"
    if not map_path.exists():
        raise FileNotFoundError(f"Projeto '{project_id}' não encontrado.")
    data = json.loads(map_path.read_text(encoding="utf-8"))
    return ProjectMap.model_validate(data)


def save_project_map(project: ProjectMap, base_dir: Path = WORKSPACE_PROJECTS_DIR) -> Path:
    pdir = get_project_dir(project.project_id, base_dir)
    pdir.mkdir(parents=True, exist_ok=True)
    map_path = pdir / "project.json"
    map_path.write_text(project.model_dump_json(indent=2), encoding="utf-8")
    return map_path


def list_projects(base_dir: Path = WORKSPACE_PROJECTS_DIR) -> List[ProjectMap]:
    if not base_dir.exists():
        return []
    projects: List[ProjectMap] = []
    for sub in sorted(base_dir.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True):
        if sub.is_dir() and (sub / "project.json").exists():
            try:
                projects.append(ProjectMap.model_validate_json((sub / "project.json").read_text(encoding="utf-8")))
            except Exception:
                continue
    return projects


def _build_track_infos(
    tracks_dir: Path,
    track_arrays: Dict[str, np.ndarray],
    sr: int,
) -> List[StemTrackInfo]:
    infos: List[StemTrackInfo] = []
    ordered_keys = ["click", "regencia"] + STEM_ORDER
    for key in ordered_keys:
        if key not in track_arrays:
            continue
        arr = track_arrays[key]
        fname = f"{key}.wav"
        save_audio_wav(tracks_dir / fname, arr, sr=sr, bit_depth=24)
        peaks = compute_waveform_peaks(arr, num_points=900)
        dur = round(arr.shape[1] / float(sr), 4)
        if key in GUIDE_METADATA:
            meta = GUIDE_METADATA[key]
            infos.append(
                StemTrackInfo(
                    id=key,
                    name=meta["name"],
                    filename=fname,
                    category="guide",
                    color=meta["color"],
                    default_volume=meta["default_volume"],
                    default_pan=meta["default_pan"],
                    duration_sec=dur,
                    peaks=peaks,
                )
            )
        else:
            meta = STEM_METADATA[key]
            infos.append(
                StemTrackInfo(
                    id=key,
                    name=meta["name"],
                    filename=fname,
                    category="stem",
                    color=meta["color"],
                    default_volume=meta["default_volume"],
                    default_pan=0.0,
                    duration_sec=dur,
                    peaks=peaks,
                )
            )
    return infos


def run_full_pipeline(
    source_audio_path: Path,
    title: str,
    config: ProcessingConfig,
    project_id: Optional[str] = None,
    base_dir: Path = WORKSPACE_PROJECTS_DIR,
    progress_cb: Optional[Callable[[float, str, str], None]] = None,
) -> ProjectMap:
    """
    Execute the complete MaestroVS audio pipeline:
      1. Decode & normalize input audio
      2. Separate 6 instrument stems (Demucs or Fast DSP) and save unquantized raw stems
      3. Detect beat grid, tempo regions, and build per-region quantization map
      4. Quantize all 6 stems phase-locked with RubberBand timemap + count-in alignment
      5. Analyze quantized stems for sections, entrances, solos, drum fills, phrases & breaks
      6. Synthesize Click track & Portuguese Regência voice track
      7. Compute waveform peaks & persist ProjectMap
    """
    pid = project_id or f"vs_{uuid.uuid4().hex[:10]}"
    pdir = get_project_dir(pid, base_dir)
    raw_stems_dir = pdir / "raw_stems"
    tracks_dir = pdir / "tracks"
    pdir.mkdir(parents=True, exist_ok=True)
    raw_stems_dir.mkdir(parents=True, exist_ok=True)
    tracks_dir.mkdir(parents=True, exist_ok=True)

    sr = config.sample_rate

    def emit(pct: float, stage: str, detail: str = "") -> None:
        if progress_cb:
            progress_cb(pct, stage, detail)

    emit(5.0, "Carregando áudio original", f"Decodificando {source_audio_path.name} em {sr} Hz...")
    stored_source = pdir / f"source{source_audio_path.suffix.lower() or '.wav'}"
    if source_audio_path.resolve() != stored_source.resolve():
        shutil.copy2(source_audio_path, stored_source)

    full_audio, sr = load_audio_stereo(stored_source, sr=sr)

    # Step 2: Separate stems
    emit(12.0, "Separando stems por instrumento", f"Motor selecionado: {config.separation_engine.value}")

    def sep_cb(frac: float, msg: str) -> None:
        emit(12.0 + frac * 33.0, "Separando stems por instrumento", msg)

    raw_stems, actual_engine = separate_stems(
        source_path=stored_source,
        audio=full_audio,
        sr=sr,
        engine=config.separation_engine,
        progress_cb=sep_cb,
    )

    # Persist unquantized raw stems so later tempo-region edits re-quantize cleanly from original audio!
    for key, arr in raw_stems.items():
        save_audio_wav(raw_stems_dir / f"{key}.wav", arr, sr=sr, bit_depth=24)

    # Step 3: Tempo region analysis
    emit(48.0, "Mapeando regiões e variações de andamento", "Detectando batidas, compassos e mudanças de BPM...")

    def tempo_cb(frac: float, msg: str) -> None:
        emit(48.0 + frac * 14.0, "Mapeando regiões e variações de andamento", msg)

    tempo_res = analyze_tempo_regions(
        stems=raw_stems,
        full_audio=full_audio,
        sr=sr,
        count_in_bars=config.click.count_in_bars,
        tempo_change_sensitivity=config.tempo_change_sensitivity,
        force_single_bpm=config.force_single_bpm,
        progress_cb=tempo_cb,
    )

    # Step 4: Per-region quantization of all 6 stems
    emit(64.0, "Quantizando stems por região", "Alinhando cada região ao andamento fixo (RubberBand R3)...")

    def quant_cb(frac: float, msg: str) -> None:
        emit(64.0 + frac * 16.0, "Quantizando stems por região", msg)

    quantized_stems = quantize_stems(raw_stems, tempo_res, sr=sr, progress_cb=quant_cb)

    # Step 5: Musical structure & regência event detection
    emit(82.0, "Analisando estrutura e eventos para regência", "Detectando Intro, Partes A/B/C, Refrão, entradas, solos, viradas e pausas...")
    cues = analyze_structure_and_cues(
        quantized_stems=quantized_stems,
        regions=tempo_res.regions,
        bar_start_times_quant=tempo_res.bar_start_times_quant,
        count_in_duration_sec=tempo_res.count_in_duration_sec,
        total_duration_quant=tempo_res.total_duration_quant,
        sr=sr,
        regencia_settings=config.regencia,
    )

    # Step 6: Click & Regência audio synthesis
    emit(90.0, "Gerando Click e Voz da Regência", "Sintetizando metrônomo e guia falada em Português...")
    click_audio = generate_click_track(
        regions=tempo_res.regions,
        total_duration_sec=tempo_res.total_duration_quant,
        count_in_bars=config.click.count_in_bars,
        sr=sr,
        settings=config.click,
    )
    regencia_audio = generate_regencia_track(
        cues=cues,
        regions=tempo_res.regions,
        total_duration_sec=tempo_res.total_duration_quant,
        count_in_bars=config.click.count_in_bars,
        sr=sr,
        settings=config.regencia,
    )

    # Step 7: Save all tracks + peaks + ProjectMap
    emit(96.0, "Finalizando projeto VS", "Salvando faixas WAV e gerando formas de onda...")
    all_tracks = {"click": click_audio, "regencia": regencia_audio, **quantized_stems}
    track_infos = _build_track_infos(tracks_dir, all_tracks, sr=sr)

    project = ProjectMap(
        project_id=pid,
        title=title,
        source_filename=source_audio_path.name,
        created_at=datetime.now(timezone.utc).isoformat(),
        sample_rate=sr,
        count_in_bars=config.click.count_in_bars,
        count_in_duration_sec=tempo_res.count_in_duration_sec,
        total_bars=tempo_res.total_bars,
        total_duration_sec=tempo_res.total_duration_quant,
        average_bpm=tempo_res.average_bpm,
        separation_engine_used=actual_engine,
        config=config,
        regions=tempo_res.regions,
        cues=cues,
        tracks=track_infos,
        bpm_curve=tempo_res.bpm_curve,
        beat_times_orig=tempo_res.beat_times_orig,
        beat_times_quant=tempo_res.beat_times_quant,
        bar_start_times_quant=tempo_res.bar_start_times_quant,
    )
    save_project_map(project, base_dir=base_dir)
    emit(100.0, "Concluído", "Versão VS multipista pronta no estúdio!")
    return project


def rerender_regions_and_quantization(
    project_id: str,
    new_regions: List[TempoRegion],
    click_settings: Optional[ClickSettings] = None,
    regencia_settings: Optional[RegenciaSettings] = None,
    base_dir: Path = WORKSPACE_PROJECTS_DIR,
) -> ProjectMap:
    """
    Re-quantize all stems from raw_stems whenever the user edits tempo regions, BPM,
    time signatures, or count-in bars — keeping all user cue edits aligned to bars/beats!
    """
    project = load_project_map(project_id, base_dir=base_dir)
    pdir = get_project_dir(project_id, base_dir)
    raw_stems_dir = pdir / "raw_stems"
    tracks_dir = pdir / "tracks"
    sr = project.sample_rate

    if click_settings is not None:
        project.config.click = click_settings
        project.count_in_bars = click_settings.count_in_bars
    if regencia_settings is not None:
        project.config.regencia = regencia_settings

    raw_stems: Dict[str, np.ndarray] = {}
    duration_orig = 0.0
    for key in STEM_ORDER:
        p = raw_stems_dir / f"{key}.wav"
        if p.exists():
            arr, _ = load_audio_stereo(p, sr=sr)
            raw_stems[key] = arr
            duration_orig = max(duration_orig, arr.shape[1] / float(sr))

    existing_raw_bpms = [pt.raw_bpm for pt in project.bpm_curve]
    tempo_res = build_quantized_grid_from_regions(
        regions=new_regions,
        beats_orig=project.beat_times_orig,
        bar_raw_bpms=existing_raw_bpms,
        duration_orig=duration_orig,
        sr=sr,
        count_in_bars=project.count_in_bars,
    )

    quantized_stems = quantize_stems(raw_stems, tempo_res, sr=sr)
    updated_cues = recompute_all_cue_times(project.cues, tempo_res.regions, tempo_res.count_in_duration_sec)

    click_audio = generate_click_track(
        regions=tempo_res.regions,
        total_duration_sec=tempo_res.total_duration_quant,
        count_in_bars=project.count_in_bars,
        sr=sr,
        settings=project.config.click,
    )
    regencia_audio = generate_regencia_track(
        cues=updated_cues,
        regions=tempo_res.regions,
        total_duration_sec=tempo_res.total_duration_quant,
        count_in_bars=project.count_in_bars,
        sr=sr,
        settings=project.config.regencia,
    )

    all_tracks = {"click": click_audio, "regencia": regencia_audio, **quantized_stems}
    project.tracks = _build_track_infos(tracks_dir, all_tracks, sr=sr)
    project.regions = tempo_res.regions
    project.cues = updated_cues
    project.bpm_curve = tempo_res.bpm_curve
    project.count_in_duration_sec = tempo_res.count_in_duration_sec
    project.total_bars = tempo_res.total_bars
    project.total_duration_sec = tempo_res.total_duration_quant
    project.average_bpm = tempo_res.average_bpm
    project.beat_times_quant = tempo_res.beat_times_quant
    project.bar_start_times_quant = tempo_res.bar_start_times_quant

    save_project_map(project, base_dir=base_dir)
    return project


def rerender_guides_only(
    project_id: str,
    cues: Optional[List[CueEvent]] = None,
    click_settings: Optional[ClickSettings] = None,
    regencia_settings: Optional[RegenciaSettings] = None,
    base_dir: Path = WORKSPACE_PROJECTS_DIR,
) -> ProjectMap:
    """Fast re-render of Click and/or Regência tracks (takes < 1s when cues are cached)."""
    project = load_project_map(project_id, base_dir=base_dir)
    pdir = get_project_dir(project_id, base_dir)
    tracks_dir = pdir / "tracks"
    sr = project.sample_rate

    # If count_in_bars changed, we must re-align stems too!
    if click_settings is not None and click_settings.count_in_bars != project.count_in_bars:
        if cues is not None:
            project.cues = cues
            save_project_map(project, base_dir=base_dir)
        return rerender_regions_and_quantization(
            project_id=project_id,
            new_regions=project.regions,
            click_settings=click_settings,
            regencia_settings=regencia_settings,
            base_dir=base_dir,
        )

    if click_settings is not None:
        project.config.click = click_settings
    if regencia_settings is not None:
        project.config.regencia = regencia_settings
    if cues is not None:
        project.cues = recompute_all_cue_times(cues, project.regions, project.count_in_duration_sec)

    click_audio = generate_click_track(
        regions=project.regions,
        total_duration_sec=project.total_duration_sec,
        count_in_bars=project.count_in_bars,
        sr=sr,
        settings=project.config.click,
    )
    regencia_audio = generate_regencia_track(
        cues=project.cues,
        regions=project.regions,
        total_duration_sec=project.total_duration_sec,
        count_in_bars=project.count_in_bars,
        sr=sr,
        settings=project.config.regencia,
    )

    save_audio_wav(tracks_dir / "click.wav", click_audio, sr=sr, bit_depth=24)
    save_audio_wav(tracks_dir / "regencia.wav", regencia_audio, sr=sr, bit_depth=24)

    for tr in project.tracks:
        if tr.id == "click":
            tr.peaks = compute_waveform_peaks(click_audio, num_points=900)
        elif tr.id == "regencia":
            tr.peaks = compute_waveform_peaks(regencia_audio, num_points=900)

    save_project_map(project, base_dir=base_dir)
    return project
