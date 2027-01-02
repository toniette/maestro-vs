from __future__ import annotations

import inspect
import json
import logging
import os
import shutil
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Dict, List, Literal, Optional, Sequence, Tuple

import numpy as np

from .audio_io import (
    compute_linked_gain,
    compute_waveform_peaks,
    load_audio_stereo,
    pad_or_trim,
    save_audio_wav,
)
from .audio_trimmer import (
    compute_source_peaks_db,
    detect_conservative_trim_bounds,
    detect_tail_click_stop_sample,
    resolve_effective_trim,
    resolve_extra_head_beats,
)
from .click_generator import generate_click_track
from .count_in_patterns import (
    DEFAULT_COUNT_IN_PATTERN,
    extract_required_count_in_tokens,
    format_count_in_canonical_text,
    format_count_in_display_label,
)
from .key_detector import (
    KeyDetectionResult,
    detect_key_from_stems_dict,
    detect_key_from_wav_files,
)
from .lead_in_planner import LeadInPlan, plan_lead_in
from .loudness import measure_project_vs_loudness
from .pitch_transposer import clear_project_transpositions
from .models import (
    ClickSettings,
    CueCategory,
    CueEvent,
    ProcessingConfig,
    ProcessingTelemetry,
    ProjectMap,
    RegenciaSettings,
    SeparationEngine,
    StemTrackInfo,
    TempoRegion,
    TrimAnalysis,
    TrimSettings,
    migrate_project_map,
)
from .regencia_generator import (
    UNSUPPORTED_EDGE_VOICES,
    compute_clip_mini_peaks,
    generate_regencia_track,
    generate_regencia_track_with_result,
    is_edge_tts_circuit_open,
    measure_cue_phrase_duration,
    synthesize_cue_phrase_with_meta,
)
from .regencia_scheduler import (
    RegenciaScheduleResult,
    build_regencia_schedule_with_result,
    compose_regencia_peaks_from_schedule,
    normalize_phrase_key,
)
from .multitrack_ingest import (
    detect_source_channel_mode,
    extract_click_oracle_beats,
    extract_split_channel_audio,
    ingest_multitrack_pack,
)
from .separation import (
    SeparationCancelledError,
    get_cloud_runtime_registry,
    is_audio_separator_available,
    is_engine_cached,
)
from .separator import separate_stems_with_result
from .stems_catalog import (
    CANONICAL_STEMS,
    GUIDE_METADATA,
    MUSICAL_STEM_IDS,
    MUSICAL_TRACK_IDS,
    SIMPLE_MUSIC_ID,
    STEM_METADATA,
    STEM_ORDER,
    get_musical_track_metadata,
)
from .show_plans import SAFE_ID_RE
from .structure_analyzer import analyze_structure_and_cues, recompute_all_cue_times
from .tempo_quantizer import (
    TempoAnalysisResult,
    analyze_tempo_regions,
    bar_beat_to_quant_time,
    build_orig_to_quant_anchors,
    build_quantized_grid_from_regions,
    build_shifted_regions_for_trim,
    project_orig_to_quant_samples,
    project_orig_to_quant_sec,
    quantize_stems,
    resolve_head_trim_bar_anchor,
    should_bypass_quantization,
)

logger = logging.getLogger(__name__)

WORKSPACE_PROJECTS_DIR = Path(__file__).resolve().parent.parent / "projects"
MIN_FREE_DISK_BYTES = int(1.5 * 1024 * 1024 * 1024)  # 1.5 GiB safety margin for staging
MIN_FREE_DISK_CACHED_NEURAL_BYTES = int(2.0 * 1024 * 1024 * 1024)
MIN_FREE_DISK_UNCACHED_NEURAL_BYTES = int(4.0 * 1024 * 1024 * 1024)

ProgressCb = Callable[..., None]


def _required_free_disk_bytes(engine: SeparationEngine) -> Tuple[int, str]:
    if engine in (SeparationEngine.BS_ROFORMER_CASCADE, SeparationEngine.BS_ROFORMER_SW):
        if (
            not is_audio_separator_available()
            and get_cloud_runtime_registry().remote_backend is not None
        ):
            return MIN_FREE_DISK_BYTES, "1,5 GiB"
        if is_engine_cached(engine):
            return MIN_FREE_DISK_CACHED_NEURAL_BYTES, "2,0 GiB"
        return MIN_FREE_DISK_UNCACHED_NEURAL_BYTES, "4,0 GiB"
    return MIN_FREE_DISK_BYTES, "1,5 GiB"


def _progress_accepts_sub_stage(cb: Optional[ProgressCb]) -> bool:
    if cb is None:
        return False
    try:
        sig = inspect.signature(cb)
        params = list(sig.parameters.values())
        if any(p.kind in (inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD) for p in params):
            return True
        return len(params) >= 4
    except (TypeError, ValueError):
        return False


def validate_project_id(project_id: str, base_dir: Optional[Path] = None) -> str:
    """Validate project_id against SAFE_ID_RE and prevent path traversal outside base_dir."""
    if not project_id or not SAFE_ID_RE.match(project_id):
        raise ValueError(f"Identificador de projeto inválido: '{project_id}'.")
    if base_dir is not None:
        base_resolved = base_dir.resolve()
        candidate = (base_resolved / project_id).resolve()
        if not candidate.is_relative_to(base_resolved):
            raise ValueError(f"Identificador de projeto inválido: '{project_id}'.")
    return project_id


def get_project_dir(project_id: str, base_dir: Path = WORKSPACE_PROJECTS_DIR) -> Path:
    safe_id = validate_project_id(project_id, base_dir=base_dir)
    return base_dir.resolve() / safe_id


def analyze_project_loudness(
    project_id: str,
    base_dir: Path = WORKSPACE_PROJECTS_DIR,
) -> ProjectMap:
    """Measure integrated LUFS and True Peak (dBTP) across VS musical stems and persist."""
    project = load_project_map(project_id, base_dir=base_dir)
    pdir = get_project_dir(project_id, base_dir)
    lufs, peak = measure_project_vs_loudness(pdir, project)
    project.loudness_lufs = lufs
    project.true_peak_db = peak
    save_project_map(project, base_dir=base_dir)
    return project


def _find_source_file(project_dir: Path, project: Optional[ProjectMap] = None) -> Path:
    if project and project.source_relpath:
        cand = project_dir / project.source_relpath
        if cand.exists():
            return cand
    source_candidates = sorted(p for p in project_dir.glob("source.*") if p.is_file())
    if not source_candidates:
        raise FileNotFoundError(f"Arquivo source não encontrado em '{project_dir}'.")
    return source_candidates[0]


def load_project_map(project_id: str, base_dir: Path = WORKSPACE_PROJECTS_DIR) -> ProjectMap:
    pdir = get_project_dir(project_id, base_dir)
    map_path = pdir / "project.json"
    if not map_path.exists():
        raise FileNotFoundError(f"Projeto '{project_id}' não encontrado.")
    raw = json.loads(map_path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"Projeto '{project_id}' inválido: esperado objeto JSON.")
    migrated = migrate_project_map(raw)
    return ProjectMap.model_validate(migrated)


def save_project_map(project: ProjectMap, base_dir: Path = WORKSPACE_PROJECTS_DIR) -> Path:
    pdir = get_project_dir(project.project_id, base_dir)
    pdir.mkdir(parents=True, exist_ok=True)
    map_path = pdir / "project.json"
    tmp_path = pdir / f".project_{uuid.uuid4().hex[:8]}.json.tmp"
    try:
        with open(tmp_path, "w", encoding="utf-8") as f:
            f.write(project.model_dump_json(indent=2))
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, map_path)
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    return map_path


def list_projects(base_dir: Path = WORKSPACE_PROJECTS_DIR) -> List[ProjectMap]:
    if not base_dir.exists():
        return []
    projects: List[ProjectMap] = []
    for sub in sorted(base_dir.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True):
        map_path = sub / "project.json"
        if sub.is_dir() and map_path.exists():
            try:
                raw = json.loads(map_path.read_text(encoding="utf-8"))
                if not isinstance(raw, dict):
                    logger.warning("Skipping non-object project map %s", map_path)
                    continue
                migrated = migrate_project_map(raw)
                projects.append(ProjectMap.model_validate(migrated))
            except Exception as exc:
                logger.warning("Failed to load project map %s: %s", map_path, exc)
                continue
    return projects


def _musical_keys(stems: Dict[str, np.ndarray]) -> List[str]:
    return [k for k in MUSICAL_TRACK_IDS if k in stems]


def _load_present_raw_stems(raw_stems_dir: Path, sr: int) -> Dict[str, np.ndarray]:
    stems: Dict[str, np.ndarray] = {}
    for key in [SIMPLE_MUSIC_ID, *STEM_ORDER, "regencia_original"]:
        p = raw_stems_dir / f"{key}.wav"
        if p.exists():
            arr, _ = load_audio_stereo(p, sr=sr)
            stems[key] = arr
    return stems


def _build_track_infos(
    tracks_dir: Path,
    track_arrays: Dict[str, np.ndarray],
    sr: int,
    linked_gain: float = 1.0,
    preserve_from: Optional[List[StemTrackInfo]] = None,
) -> List[StemTrackInfo]:
    tracks_dir.mkdir(parents=True, exist_ok=True)
    prev_map = {t.id: t for t in (preserve_from or [])}
    infos: List[StemTrackInfo] = []
    ordered_keys = ["click", "regencia", SIMPLE_MUSIC_ID] + STEM_ORDER
    for key in ordered_keys:
        if key not in track_arrays:
            continue
        arr = track_arrays[key]
        fname = f"{key}.wav"
        if key in MUSICAL_TRACK_IDS:
            save_audio_wav(tracks_dir / fname, arr, sr=sr, bit_depth=24, peak_limit=False, gain_scale=linked_gain)
            peaks = compute_waveform_peaks(arr * linked_gain, num_points=900)
        else:
            save_audio_wav(tracks_dir / fname, arr, sr=sr, bit_depth=24, peak_limit=True)
            peaks = compute_waveform_peaks(arr, num_points=900)

        dur = round(arr.shape[1] / float(sr), 4)
        prev = prev_map.get(key)
        if key in GUIDE_METADATA:
            meta = GUIDE_METADATA[key]
            infos.append(
                StemTrackInfo(
                    id=key,
                    name=str(meta["name"]),
                    filename=fname,
                    category="guide",
                    color=str(meta["color"]),
                    default_volume=prev.default_volume if prev else float(meta["default_volume"]),
                    default_pan=prev.default_pan if prev else float(meta["default_pan"]),
                    muted=prev.muted if prev else False,
                    solo=prev.solo if prev else False,
                    duration_sec=dur,
                    peaks=peaks,
                )
            )
        else:
            meta = get_musical_track_metadata(key)
            infos.append(
                StemTrackInfo(
                    id=key,
                    name=str(meta["name"]),
                    filename=fname,
                    category="stem",
                    color=str(meta["color"]),
                    default_volume=prev.default_volume if prev else float(meta["default_volume"]),
                    default_pan=prev.default_pan if prev else 0.0,
                    muted=prev.muted if prev else False,
                    solo=prev.solo if prev else False,
                    duration_sec=dur,
                    peaks=peaks,
                )
            )
    return infos


def _assert_sample_parity(tracks: Dict[str, np.ndarray], expected_samples: int) -> None:
    """Enforce strict 0-sample length parity across all Studio tracks."""
    mismatches = {k: int(v.shape[1]) for k, v in tracks.items() if int(v.shape[1]) != int(expected_samples)}
    if mismatches:
        raise RuntimeError(
            f"Falha de paridade de samples (esperado={expected_samples}, divergentes={mismatches})."
        )


def _compute_total_target_samples(
    tempo_res: TempoAnalysisResult,
    lead_in_samples: int,
    trim_end_sample: Optional[int],
    source_num_samples: Optional[int],
    trim_enabled: bool,
    sr: int,
    active_bar_quant_start_samples: int = 0,
) -> int:
    min_surv = max(1, int(round(1.0 * sr)))
    if not trim_enabled or trim_end_sample is None:
        return max(min_surv, int(round(tempo_res.total_duration_quant * sr)) - active_bar_quant_start_samples)
    if source_num_samples is not None and int(trim_end_sample) >= int(source_num_samples):
        return max(min_surv, int(round(tempo_res.total_duration_quant * sr)) - active_bar_quant_start_samples)
    origin_sample = max(0, int(round(tempo_res.first_beat_orig_sec * sr)))
    bypass, _ = should_bypass_quantization(tempo_res, sr=sr, max_drift_ms=4.0)
    final_ratio = 1.0
    if tempo_res.regions:
        lr = tempo_res.regions[-1]
        if lr.target_bpm > 0 and lr.original_bpm > 0:
            final_ratio = float(lr.original_bpm) / float(lr.target_bpm)
    tail_quant = project_orig_to_quant_samples(
        orig_sample=trim_end_sample,
        origin_sample=origin_sample,
        timemap_pairs=tempo_res.timemap_pairs,
        bypass=bypass,
        final_ratio=final_ratio,
    )
    return max(1, int(lead_in_samples) + max(min_surv, tail_quant - int(active_bar_quant_start_samples)))


def _make_default_count_in_cue(
    first_reg: Optional[TempoRegion],
    count_in_start_sec: float = 0.0,
) -> CueEvent:
    n_beats = max(1, int(first_reg.time_signature_num)) if first_reg is not None else 4
    den = max(1, int(first_reg.time_signature_den)) if first_reg is not None else 4
    return CueEvent(
        id=f"cue_ci_{uuid.uuid4().hex[:8]}",
        text=format_count_in_canonical_text(DEFAULT_COUNT_IN_PATTERN),
        display_label=format_count_in_display_label(DEFAULT_COUNT_IN_PATTERN, n_beats, den),
        category=CueCategory.COUNT_IN,
        cue_kind="count_in",
        count_in_pattern=DEFAULT_COUNT_IN_PATTERN,
        event_bar=-1,
        event_beat=1.0,
        lead_beats=0.0,
        time_quant=round(max(0.0, float(count_in_start_sec)), 4),
        speak_time_quant=round(max(0.0, float(count_in_start_sec)), 4),
        enabled=True,
        auto_detected=True,
        confidence=1.0,
        instrument=None,
    )


def _format_schedule_warnings(result: RegenciaScheduleResult) -> List[str]:
    warnings: List[str] = []
    if result.out_of_window_ids:
        n = len(result.out_of_window_ids)
        warnings.append(
            f"{n} aviso(s) fora do trecho ativo."
            if n > 1
            else "1 aviso fora do trecho ativo."
        )
    if result.suppressed_cue_ids:
        n = len(result.suppressed_cue_ids)
        warnings.append(
            f"{n} aviso(s) ocultado(s) por sobreposição com contagem."
            if n > 1
            else "1 aviso ocultado por sobreposição com contagem."
        )
    if result.skipped_overlap_slots:
        n = len(result.skipped_overlap_slots)
        warnings.append(
            f"{n} tempo(s) de contagem sobreposto(s) ignorado(s)."
            if n > 1
            else "1 tempo de contagem sobreposto ignorado."
        )
    if result.announcement_suppressed:
        warnings.append("Anúncio do nome da faixa ocultado por falta de espaço antes da contagem.")
    return warnings


def _build_active_cues_for_trim(
    cues: List[CueEvent],
    trimmed_leading_bars: int,
    active_bar_quant_start_sec: float,
    lead_in_sec: float,
    active_regions: Optional[List[TempoRegion]] = None,
) -> List[CueEvent]:
    """
    Dual-frame zero-less cue projection into the active trimmed timeline:
    - event_bar < 0: anchored backward from active Bar 1 (lead_in_sec), invariant to trimmed_leading_bars,
      resolved against active_regions[0].
    - event_bar >= 1: anchored to unshifted musical score bars (shifted by -trimmed_leading_bars).
    """
    first_active_bar = 1 + max(0, int(trimmed_leading_bars))
    out: List[CueEvent] = []
    for c in cues:
        if c.event_bar < 0:
            if active_regions:
                t_ev = bar_beat_to_quant_time(
                    c.event_bar, c.event_beat, active_regions, lead_in_sec, clamp_zero=False
                )
                bpm = float(active_regions[0].target_bpm)
                lead_sec = 0.0 if c.cue_kind == "count_in" else float(c.lead_beats) * (60.0 / max(30.0, bpm))
                out.append(
                    c.model_copy(
                        update={
                            "time_quant": round(t_ev, 4),
                            "speak_time_quant": round(t_ev - lead_sec, 4),
                        }
                    )
                )
            else:
                out.append(c)
            continue

        if trimmed_leading_bars <= 0:
            out.append(c)
            continue
        if c.event_bar < first_active_bar:
            continue
        new_bar = max(1, c.event_bar - trimmed_leading_bars)
        if active_regions:
            t_ev = bar_beat_to_quant_time(
                new_bar, c.event_beat, active_regions, lead_in_sec, clamp_zero=False
            )
            reg = active_regions[0]
            for r in active_regions:
                if r.start_bar <= new_bar < r.end_bar:
                    reg = r
                    break
            lead_sec = 0.0 if c.cue_kind == "count_in" else float(c.lead_beats) * (60.0 / max(30.0, reg.target_bpm))
            t_speak = t_ev - lead_sec
        else:
            t_ev = c.time_quant - active_bar_quant_start_sec
            t_speak = c.speak_time_quant - active_bar_quant_start_sec
        out.append(
            c.model_copy(
                update={
                    "event_bar": new_bar,
                    "time_quant": round(t_ev, 4),
                    "speak_time_quant": round(t_speak, 4),
                }
            )
        )
    return out


def _regions_cache_hash(regions: List[TempoRegion], sr: int, origin_sample: int) -> str:
    import hashlib
    payload = json.dumps(
        {
            "sr": int(sr),
            "origin": int(origin_sample),
            "regions": [
                (r.start_bar, r.end_bar, round(r.original_bpm, 4), round(r.target_bpm, 4), r.time_signature_num, r.time_signature_den)
                for r in regions
            ],
        },
        sort_keys=True,
    )
    return hashlib.sha1(payload.encode("utf-8")).hexdigest()[:12]


def _effective_click_stop_tolerance_sec(regions: List[TempoRegion], bar: int) -> float:
    """Tighten click_stop_sample tolerance proportionally to effective pulse spacing."""
    eff_bpm = 120.0
    mult = 1.0
    for r in regions:
        if r.start_bar <= bar < r.end_bar:
            eff_bpm = max(30.0, float(r.target_bpm))
            mult = float(getattr(r, "click_multiplier", 1.0) or 1.0)
            break
    else:
        if regions:
            eff_bpm = max(30.0, float(regions[-1].target_bpm))
            mult = float(getattr(regions[-1], "click_multiplier", 1.0) or 1.0)
    beat_sec = 60.0 / eff_bpm
    eff_pulse_sec = beat_sec / (2.0 if mult == 2.0 else (0.5 if mult == 0.5 else 1.0))
    return min(0.06, 0.25 * eff_pulse_sec)


def _apply_detected_key(
    project: ProjectMap,
    result: Optional[KeyDetectionResult],
    force: bool = False,
) -> bool:
    """
    Record key-detection diagnostics on telemetry and update project.musical_key unless
    a manual override exists (when force=False). Returns True if project.musical_key changed.
    """
    if result is None:
        return False
    if project.processing_telemetry is None:
        project.processing_telemetry = ProcessingTelemetry()
    tel = project.processing_telemetry
    tel.detected_key = result.key
    tel.key_confidence = result.confidence
    tel.key_low_confidence = result.low_confidence
    tel.key_modulation_detected = result.modulation_detected
    tel.key_second_candidate = result.second_candidate
    tel.key_tuning_cents = result.tuning_cents
    tel.key_stems_used = list(result.stems_used)
    tel.stage_timings_sec["key_detection_sec"] = result.elapsed_sec

    skipped_manual = (not force) and (project.musical_key_source == "manual")
    changed = False
    if not skipped_manual:
        changed = (project.musical_key != result.key) or (project.musical_key_source != "auto")
        project.musical_key = result.key
        project.musical_key_source = "auto"

    logger.info(
        "key_detected project_id=%s key=%s source=%s confidence=%.3f low_confidence=%s "
        "modulated=%s stems=%s elapsed_sec=%.3f skipped_manual=%s",
        project.project_id,
        result.key,
        project.musical_key_source,
        result.confidence,
        result.low_confidence,
        result.modulation_detected,
        ",".join(result.stems_used),
        result.elapsed_sec,
        skipped_manual,
    )
    return changed


def commit_detected_key(
    project: ProjectMap,
    result: Optional[KeyDetectionResult],
    force: bool = False,
) -> bool:
    """Public wrapper used by server POST /analyze-key under project lock."""
    return _apply_detected_key(project, result, force=force)


def _resolve_click_stop_sample(
    click_settings: ClickSettings,
    quantized_stems: Dict[str, np.ndarray],
    tempo_res: TempoAnalysisResult,
    lead_in_samples: int,
    total_target_samples: int,
    sr: int,
) -> Optional[int]:
    if click_settings.manual_stop_bar is not None:
        beat = float(click_settings.manual_stop_beat or 1.0)
        stop_bar = int(click_settings.manual_stop_bar)
        stop_sec = bar_beat_to_quant_time(
            bar=stop_bar,
            beat=beat,
            regions=tempo_res.regions,
            count_in_duration_sec=tempo_res.count_in_duration_sec,
        )
        tol_sec = _effective_click_stop_tolerance_sec(tempo_res.regions, stop_bar)
        return max(0, min(total_target_samples, int(round(stop_sec * sr)) + int(round(tol_sec * sr))))
    if click_settings.stop_before_tail:
        return detect_tail_click_stop_sample(
            quantized_stems=quantized_stems,
            regions=tempo_res.regions,
            lead_in_samples=lead_in_samples,
            total_target_samples=total_target_samples,
            sr=sr,
        )
    return None


def _plan_project_lead_in(
    click_settings: ClickSettings,
    regencia_settings: RegenciaSettings,
    trim_settings: Optional[TrimSettings],
    first_reg: Optional[TempoRegion],
    sr: int,
) -> LeadInPlan:
    n_beats = int(first_reg.time_signature_num) if first_reg is not None else 4
    extra_beats = resolve_extra_head_beats(trim_settings, n_beats)
    return plan_lead_in(
        click_settings=click_settings,
        regencia_settings=regencia_settings,
        first_reg=first_reg,
        sr=sr,
        measure_tts_fn=measure_cue_phrase_duration,
        extra_head_beats=extra_beats,
    )


def _render_tracks_to_dir(
    tracks_dir: Path,
    raw_stems: Dict[str, np.ndarray],
    tempo_res: TempoAnalysisResult,
    cues: List[CueEvent],
    click_settings: ClickSettings,
    regencia_settings: RegenciaSettings,
    sr: int,
    preserve_from: Optional[List[StemTrackInfo]] = None,
    lead_in_plan: Optional[LeadInPlan] = None,
    trim_start_sample: int = 0,
    trim_end_sample: Optional[int] = None,
    source_num_samples: Optional[int] = None,
    trim_settings: Optional[TrimSettings] = None,
    atomic_swap: bool = False,
) -> Dict[str, object]:
    """
    Unified post-separation rendering orchestrator:
    quantizes (or bypasses) stems, computes single authoritative total_target_samples,
    applies linked gain G after trim/fade, synthesizes Click (with optional early tail stop)
    and Regência (with non-colliding Track Name announcement), enforces strict 0-sample parity
    across all 8 WAVs, and optionally commits via atomic staging swap.
    """
    eff_trim_cfg = trim_settings or TrimSettings(enabled=False, tail_fade_out_ms=0)
    eff_lead_in = lead_in_plan or _plan_project_lead_in(
        click_settings=click_settings,
        regencia_settings=regencia_settings,
        trim_settings=eff_trim_cfg,
        first_reg=tempo_res.regions[0] if tempo_res.regions else None,
        sr=sr,
    )
    eff_lead_in_samples = eff_lead_in.lead_in_samples
    lead_in_sec = eff_lead_in_samples / float(sr)
    origin_sample = max(0, int(round(tempo_res.first_beat_orig_sec * sr)))
    bypass, _ = should_bypass_quantization(tempo_res, sr=sr, max_drift_ms=4.0)
    final_ratio = 1.0
    if tempo_res.regions:
        lr = tempo_res.regions[-1]
        if lr.target_bpm > 0 and lr.original_bpm > 0:
            final_ratio = float(lr.original_bpm) / float(lr.target_bpm)

    trimmed_leading_bars, active_bar_q_start_samples, _ = resolve_head_trim_bar_anchor(
        eff_trim_start=trim_start_sample if eff_trim_cfg.enabled else 0,
        origin_sample=origin_sample,
        analysis=tempo_res,
        sr=sr,
        bypass=bypass,
        final_ratio=final_ratio,
    )
    active_bar_q_start_sec = active_bar_q_start_samples / float(sr)

    total_target_samples = _compute_total_target_samples(
        tempo_res=tempo_res,
        lead_in_samples=eff_lead_in_samples,
        trim_end_sample=trim_end_sample,
        source_num_samples=source_num_samples,
        trim_enabled=eff_trim_cfg.enabled,
        sr=sr,
        active_bar_quant_start_samples=active_bar_q_start_samples,
    )

    # Lightweight warped-stem cache keyed by region geometry avoids redundant RubberBand R3 runs on trim-only edits
    warped_cache: Optional[Dict[str, np.ndarray]] = None
    cache_file: Optional[Path] = None
    if not bypass and len(tempo_res.timemap_pairs) >= 2:
        cache_dir = tracks_dir.parent / ".warped_cache"
        cache_hash = _regions_cache_hash(tempo_res.regions, sr, origin_sample)
        cache_file = cache_dir / f"warped_{cache_hash}.npz"
        warped_cache = {}
        if cache_file.exists():
            try:
                with np.load(str(cache_file)) as npz:
                    for k in raw_stems.keys():
                        if k in npz.files:
                            warped_cache[k] = npz[k].astype(np.float32)
            except Exception:
                warped_cache = {}

    t_q = time.monotonic()
    prev_cache_keys = set(warped_cache.keys()) if warped_cache is not None else set()
    quantized_stems, q_report = quantize_stems(
        raw_stems,
        tempo_res,
        sr=sr,
        return_report=True,
        lead_in_samples=eff_lead_in_samples,
        trim_start_sample=trim_start_sample,
        trim_end_sample=trim_end_sample,
        total_target_samples=total_target_samples,
        tail_fade_out_ms=eff_trim_cfg.tail_fade_out_ms if eff_trim_cfg.enabled else 0,
        source_num_samples=source_num_samples,
        warped_cache=warped_cache,
    )
    quant_sec = round(time.monotonic() - t_q, 2)

    if warped_cache is not None and cache_file is not None and set(warped_cache.keys()) != prev_cache_keys:
        try:
            cache_file.parent.mkdir(parents=True, exist_ok=True)
            # Keep only the latest regions hash cache to avoid disk bloat
            for old in cache_file.parent.glob("warped_*.npz"):
                if old != cache_file:
                    old.unlink(missing_ok=True)
            np.savez(str(cache_file), **warped_cache)
        except Exception:
            logger.warning("Failed to persist warped cache %s", cache_file)

    active_regions = build_shifted_regions_for_trim(
        tempo_res.regions, trimmed_leading_bars, active_bar_q_start_sec, lead_in_sec
    )
    active_cues = _build_active_cues_for_trim(
        cues, trimmed_leading_bars, active_bar_q_start_sec, lead_in_sec, active_regions=active_regions
    )

    eff_source_samples = int(source_num_samples) if source_num_samples is not None else max(
        [arr.shape[1] for arr in raw_stems.values()] or [total_target_samples]
    )
    orig_to_quant_anchors = build_orig_to_quant_anchors(
        origin_sample=origin_sample,
        source_num_samples=eff_source_samples,
        timemap_pairs=tempo_res.timemap_pairs,
        bypass=bypass,
        final_ratio=final_ratio,
        lead_in_sec=lead_in_sec,
        active_bar_quant_start_sec=active_bar_q_start_sec,
        sr=sr,
    )
    start_q_sec = project_orig_to_quant_sec(0, orig_to_quant_anchors)
    end_q_sec = project_orig_to_quant_sec(eff_source_samples, orig_to_quant_anchors)
    total_dur_sec = total_target_samples / float(sr)
    head_overhang_sec = round(max(0.0, -start_q_sec), 4)
    tail_overhang_sec = round(max(0.0, end_q_sec - total_dur_sec), 4)

    linked_gain, linked_gain_db = compute_linked_gain(
        quantized_stems, ceiling=0.966, stem_keys=_musical_keys(quantized_stems)
    )
    active_tempo_res = tempo_res
    if trimmed_leading_bars > 0:
        active_tempo_res = TempoAnalysisResult(
            regions=active_regions,
            bpm_curve=tempo_res.bpm_curve,
            beat_times_orig=tempo_res.beat_times_orig,
            beat_times_quant=[max(0.0, t - active_bar_q_start_sec) for t in tempo_res.beat_times_quant if t >= active_bar_q_start_sec - 1e-3],
            bar_start_times_quant=[max(lead_in_sec, t - active_bar_q_start_sec) for t in tempo_res.bar_start_times_quant[trimmed_leading_bars:]],
            timemap_pairs=tempo_res.timemap_pairs,
            count_in_duration_sec=lead_in_sec,
            first_beat_orig_sec=tempo_res.first_beat_orig_sec,
            total_bars=max(1, tempo_res.total_bars - trimmed_leading_bars),
            total_duration_quant=total_dur_sec,
            average_bpm=tempo_res.average_bpm,
        )
    click_stop_sample = _resolve_click_stop_sample(
        click_settings=click_settings,
        quantized_stems=quantized_stems,
        tempo_res=active_tempo_res,
        lead_in_samples=eff_lead_in_samples,
        total_target_samples=total_target_samples,
        sr=sr,
    )

    if active_regions:
        assert abs(float(active_regions[0].start_time_quant) - (eff_lead_in_samples / float(sr))) <= 0.002, (
            f"Bar 1 start_time_quant misaligned: {active_regions[0].start_time_quant} vs {eff_lead_in_samples / float(sr)}"
        )

    click_audio = generate_click_track(
        regions=active_regions,
        total_duration_sec=total_dur_sec,
        count_in_bars=eff_lead_in.total_lead_in_bars,
        sr=sr,
        settings=click_settings,
        total_target_samples=total_target_samples,
        click_stop_sample=click_stop_sample,
        lead_in_beats=eff_lead_in.total_lead_in_beats,
    )
    regencia_audio = generate_regencia_track(
        cues=active_cues,
        regions=active_regions,
        total_duration_sec=total_dur_sec,
        count_in_bars=eff_lead_in.total_lead_in_bars,
        sr=sr,
        settings=regencia_settings,
        total_target_samples=total_target_samples,
        lead_in_plan=eff_lead_in,
    )

    click_audio = pad_or_trim(click_audio, total_target_samples)
    regencia_audio = pad_or_trim(regencia_audio, total_target_samples)
    all_tracks = {"click": click_audio, "regencia": regencia_audio, **quantized_stems}
    _assert_sample_parity(all_tracks, total_target_samples)

    original_regencia_peaks: List[float] = []
    has_original_regencia = "regencia_original" in quantized_stems

    if atomic_swap:
        staging_dir = tracks_dir.parent / f".staging_tracks_{uuid.uuid4().hex[:8]}"
        staging_dir.mkdir(parents=True, exist_ok=True)
        try:
            track_infos = _build_track_infos(
                tracks_dir=staging_dir,
                track_arrays=all_tracks,
                sr=sr,
                linked_gain=linked_gain,
                preserve_from=preserve_from,
            )
            if has_original_regencia:
                orig_reg = pad_or_trim(quantized_stems["regencia_original"], total_target_samples)
                save_audio_wav(staging_dir / "regencia_original.wav", orig_reg, sr=sr, bit_depth=24, peak_limit=True)
                original_regencia_peaks = compute_waveform_peaks(orig_reg, num_points=900)
            _swap_dir_atomic(staging_dir, tracks_dir)
        finally:
            if staging_dir.exists():
                shutil.rmtree(staging_dir, ignore_errors=True)
    else:
        track_infos = _build_track_infos(
            tracks_dir=tracks_dir,
            track_arrays=all_tracks,
            sr=sr,
            linked_gain=linked_gain,
            preserve_from=preserve_from,
        )
        if has_original_regencia:
            orig_reg = pad_or_trim(quantized_stems["regencia_original"], total_target_samples)
            save_audio_wav(tracks_dir / "regencia_original.wav", orig_reg, sr=sr, bit_depth=24, peak_limit=True)
            original_regencia_peaks = compute_waveform_peaks(orig_reg, num_points=900)

    return {
        "track_infos": track_infos,
        "linked_gain": linked_gain,
        "linked_gain_db": linked_gain_db,
        "quant_mode": q_report.mode,
        "max_drift_ms": q_report.max_drift_ms,
        "quant_sec": quant_sec,
        "lead_in_plan": eff_lead_in,
        "total_target_samples": total_target_samples,
        "click_stop_sample": click_stop_sample,
        "quantized_stems": quantized_stems,
        "trimmed_leading_bars": trimmed_leading_bars,
        "active_bar_quant_start_sec": active_bar_q_start_sec,
        "head_overhang_sec": head_overhang_sec,
        "tail_overhang_sec": tail_overhang_sec,
        "orig_to_quant_anchors": orig_to_quant_anchors,
        "has_original_regencia": has_original_regencia,
        "original_regencia_peaks": original_regencia_peaks,
    }


def _swap_dir_atomic(src_dir: Path, dst_dir: Path) -> None:
    """Replace dst_dir with src_dir using a sibling backup rename so failures leave dst_dir intact."""
    backup_dir = dst_dir.parent / f".backup_{dst_dir.name}_{uuid.uuid4().hex[:6]}"
    had_dst = dst_dir.exists()
    if had_dst:
        os.replace(dst_dir, backup_dir)
    try:
        os.replace(src_dir, dst_dir)
    except Exception:
        if had_dst and backup_dir.exists():
            os.replace(backup_dir, dst_dir)
        raise
    else:
        if backup_dir.exists():
            shutil.rmtree(backup_dir, ignore_errors=True)


def run_full_pipeline(
    source_audio_path: Path,
    title: str,
    config: ProcessingConfig,
    project_id: Optional[str] = None,
    base_dir: Path = WORKSPACE_PROJECTS_DIR,
    progress_cb: Optional[ProgressCb] = None,
    cancel_event: Optional[threading.Event] = None,
    process_cb: Optional[Callable[[object], None]] = None,
    skip_separation: bool = False,
    split_channel_music_side: Optional[Literal["left", "right"]] = None,
    local_sub_stage_cb: Optional[Callable[[str], None]] = None,
    job_meta_cb: Optional[Callable[[dict], None]] = None,
    job_id: Optional[str] = None,
    attempt: int = 1,
    retry_hint: Optional[dict] = None,
    has_queued_peers: Optional[Callable[[], bool]] = None,
) -> ProjectMap:
    """
    Execute the complete MaestroVS audio pipeline:
      1. Decode input audio once into canonical 44.1 kHz float32 WAV
      2. Separate 6 stems via pluggable SeparationBackend (BS-RoFormer cascade/SW, Demucs, or Fast DSP)
      3. Persist lossless float32 raw_stems (no independent peak clamping)
      4. Detect beat grid, tempo regions (preserving native fractional BPM on steady tracks)
      5. Quantize (or identity-bypass) all 6 stems + synthesize Click & PT-BR Regência
      6. Apply single linked gain factor G on final 24-bit PCM stems
      7. Persist ProjectMap (schema_version=5) atomically with ProcessingTelemetry
    """
    t_total = time.monotonic()
    pid = project_id or f"vs_{uuid.uuid4().hex[:10]}"
    pdir = get_project_dir(pid, base_dir)
    base_dir.mkdir(parents=True, exist_ok=True)
    req_disk, req_disk_label = _required_free_disk_bytes(config.separation_engine)
    free_bytes = shutil.disk_usage(base_dir).free
    if free_bytes < req_disk:
        raise RuntimeError(
            f"Espaço livre insuficiente para importar com segurança ({free_bytes / (1024**3):.2f} GiB livres; mínimo {req_disk_label})."
        )

    raw_stems_dir = pdir / "raw_stems"
    tracks_dir = pdir / "tracks"
    pdir.mkdir(parents=True, exist_ok=True)
    raw_stems_dir.mkdir(parents=True, exist_ok=True)
    tracks_dir.mkdir(parents=True, exist_ok=True)
    committed = False
    cb_supports_sub = _progress_accepts_sub_stage(progress_cb)

    def emit(pct: float, stage: str, detail: str = "", sub_stage: Optional[str] = None) -> None:
        if progress_cb:
            if cb_supports_sub:
                progress_cb(pct, stage, detail, sub_stage)
            else:
                progress_cb(pct, stage, detail)

    def check_cancel() -> None:
        if cancel_event is not None and cancel_event.is_set():
            raise SeparationCancelledError("Importação cancelada pelo usuário.")

    try:
        sr = config.sample_rate
        check_cancel()
        emit(5.0, "Carregando áudio original", f"Lendo {source_audio_path.name}...")

        oracle_beats: Optional[List[float]] = None
        if split_channel_music_side in ("left", "right"):
            source_channel_mode: Literal["stereo", "mono"] = "mono"
            full_audio, guide_mono = extract_split_channel_audio(
                source_audio_path, music_side=split_channel_music_side, sr=sr
            )
            stored_source = pdir / "source.wav"
            save_audio_wav(stored_source, full_audio, sr=sr, bit_depth=32, peak_limit=False)
            oracle_beats = extract_click_oracle_beats(guide_mono, full_audio, sr=sr)
        else:
            source_channel_mode = detect_source_channel_mode(source_audio_path)
            stored_source = pdir / f"source{source_audio_path.suffix.lower() or '.wav'}"
            if source_audio_path.resolve() != stored_source.resolve():
                shutil.copy2(source_audio_path, stored_source)
            full_audio, sr = load_audio_stereo(stored_source, sr=sr)

        source_num_samples = int(full_audio.shape[1])
        do_skip_sep = bool(skip_separation or config.separation_engine == SeparationEngine.NONE)
        if do_skip_sep:
            config.separation_engine = SeparationEngine.NONE
            import_mode: Literal["single_separated", "single_unseparated", "multitrack"] = "single_unseparated"
        else:
            import_mode = "single_separated"

        # Normalize retired/unsupported edge-tts voices automatically
        if config.regencia.voice in UNSUPPORTED_EDGE_VOICES:
            config.regencia.voice = "pt-BR-AntonioNeural"

        # Step 2: Conservative auto-trim detection + dB overview peaks on canonical decoded source
        check_cancel()
        t_trim = time.monotonic()
        trim_analysis = detect_conservative_trim_bounds(full_audio, sr=sr)
        source_peaks_db = compute_source_peaks_db(full_audio, num_bins=800, floor_db=-72.0)
        trim_sec = round(time.monotonic() - t_trim, 3)

        init_trim_start, init_trim_end = resolve_effective_trim(
            analysis=trim_analysis,
            settings=config.trim,
            source_num_samples=source_num_samples,
        )

        # Step 3: Separate stems (or keep single unseparated 'music' track for Simple VS)
        check_cancel()
        if do_skip_sep:
            emit(25.0, "Preparando faixa musical", "Mantendo o áudio original sem separar instrumentos...")
            raw_stems: Dict[str, np.ndarray] = {SIMPLE_MUSIC_ID: full_audio.astype(np.float32)}
            sep_backend_id = "none"
            sep_models_used: List[str] = []
            sep_device = "cpu"
            sep_residual_policy = "direct"
            sep_harmonic_snr: Optional[float] = None
            sep_lag_samples = 0
            sep_separate_sec = 0.0
            sep_engine_used = SeparationEngine.NONE.value
            sep_stage_lags: Dict[str, int] = {}
            sep_stage_confs: Dict[str, float] = {}
            sep_stage_snrs: Dict[str, float] = {}
            sep_warnings: List[str] = []
            sep_extra_timings: Dict[str, float] = {}
        else:
            emit(10.0, "Separando instrumentos", "Isolando voz, bateria, baixo, guitarra e teclado...", sub_stage="loading_model")

            def sep_cb(frac: float, sub: str, msg: str) -> None:
                emit(10.0 + frac * 45.0, "Separando instrumentos", msg, sub_stage=sub)

            staging_sep = pdir / "staging" / f"sep_{uuid.uuid4().hex[:8]}"
            staging_sep.mkdir(parents=True, exist_ok=True)
            try:
                canon_wav = staging_sep / "canonical_44k1_f32.wav"
                save_audio_wav(canon_wav, full_audio, sr=sr, bit_depth=32, peak_limit=False)
                sep_kwargs = dict(
                    canonical_wav_path=canon_wav,
                    target_samples=source_num_samples,
                    sr=sr,
                    engine=config.separation_engine,
                    progress_cb=sep_cb,
                    cancel_event=cancel_event,
                    work_dir=staging_sep,
                )
                if process_cb is not None:
                    sep_kwargs["process_cb"] = process_cb
                if local_sub_stage_cb is not None:
                    sep_kwargs["local_sub_stage_cb"] = local_sub_stage_cb
                if job_meta_cb is not None:
                    sep_kwargs["job_meta_cb"] = job_meta_cb
                if job_id is not None:
                    sep_kwargs["job_id"] = job_id
                if attempt != 1:
                    sep_kwargs["attempt"] = attempt
                if retry_hint is not None:
                    sep_kwargs["retry_hint"] = retry_hint
                if has_queued_peers is not None:
                    sep_kwargs["has_queued_peers"] = has_queued_peers
                sep_res = separate_stems_with_result(**sep_kwargs)
            finally:
                shutil.rmtree(staging_sep, ignore_errors=True)
                staging_parent = pdir / "staging"
                if staging_parent.exists() and not any(staging_parent.iterdir()):
                    staging_parent.rmdir()

            check_cancel()
            raw_stems = sep_res.stems
            sep_backend_id = sep_res.backend_id
            sep_models_used = sep_res.models_used
            sep_device = sep_res.device
            sep_residual_policy = sep_res.residual_policy
            sep_harmonic_snr = sep_res.harmonic_bed_snr_db
            sep_lag_samples = sep_res.alignment_lag_samples
            sep_separate_sec = sep_res.separate_sec
            sep_engine_used = sep_res.engine_used
            sep_stage_lags = dict(getattr(sep_res, "stage_alignment_lags_samples", {}) or {})
            sep_stage_confs = dict(getattr(sep_res, "stage_lag_confidences", {}) or {})
            sep_stage_snrs = dict(getattr(sep_res, "stage_pre_residual_snr_db", {}) or {})
            sep_warnings = list(getattr(sep_res, "warnings", []) or [])
            sep_extra_timings = dict(getattr(sep_res, "stage_timings_sec", {}) or {})
            race_meta = getattr(sep_res, "race_log_meta", None)
            if race_meta:
                logger.info("separation_race_meta job_id=%s attempt=%d meta=%s", job_id, attempt, race_meta)

        for key, arr in raw_stems.items():
            save_audio_wav(raw_stems_dir / f"{key}.wav", arr, sr=sr, bit_depth=32, peak_limit=False)

        # Step 4: Tempo region analysis inside active trim window, mapped back to full source coordinates
        check_cancel()
        emit(58.0, "Mapeando regiões e variações de andamento", "Detectando batidas, compassos e estabilidade de BPM...")

        def tempo_cb(frac: float, msg: str) -> None:
            emit(58.0 + frac * 12.0, "Mapeando regiões e variações de andamento", msg)

        tempo_res = analyze_tempo_regions(
            stems=raw_stems,
            full_audio=full_audio,
            sr=sr,
            count_in_bars=config.click.count_in_bars,
            tempo_change_sensitivity=config.tempo_change_sensitivity,
            force_single_bpm=config.force_single_bpm,
            progress_cb=tempo_cb,
            analysis_window_samples=(init_trim_start, init_trim_end),
            oracle_beats_orig=oracle_beats,
        )

        check_cancel()
        first_beat_sample = int(round(tempo_res.first_beat_orig_sec * sr))
        eff_trim_start, eff_trim_end = resolve_effective_trim(
            analysis=trim_analysis,
            settings=config.trim,
            source_num_samples=source_num_samples,
            first_beat_orig_sample=first_beat_sample,
            sr=sr,
        )

        # Plan lead-in (OQ2 = C) and rebuild grid if extra announcement bars are needed
        lead_in_plan = _plan_project_lead_in(
            click_settings=config.click,
            regencia_settings=config.regencia,
            trim_settings=config.trim,
            first_reg=tempo_res.regions[0] if tempo_res.regions else None,
            sr=sr,
        )
        first_n_beats = int(tempo_res.regions[0].time_signature_num) if tempo_res.regions else 4
        if lead_in_plan.total_lead_in_beats != config.click.count_in_bars * first_n_beats:
            existing_raw_bpms = [pt.raw_bpm for pt in tempo_res.bpm_curve]
            tempo_res = build_quantized_grid_from_regions(
                regions=tempo_res.regions,
                beats_orig=tempo_res.beat_times_orig,
                bar_raw_bpms=existing_raw_bpms,
                duration_orig=source_num_samples / float(sr),
                sr=sr,
                count_in_bars=lead_in_plan.total_lead_in_bars,
                lead_in_beats=lead_in_plan.total_lead_in_beats,
            )

        total_preview_samples = _compute_total_target_samples(
            tempo_res=tempo_res,
            lead_in_samples=lead_in_plan.lead_in_samples,
            trim_end_sample=eff_trim_end,
            source_num_samples=source_num_samples,
            trim_enabled=config.trim.enabled,
            sr=sr,
        )

        # Step 5: Quantize (or zero-warp bypass) for structure analysis
        check_cancel()
        emit(72.0, "Alinhando faixas", "Sincronizando instrumentos na grade de andamento...")
        quantized_preview, _ = quantize_stems(
            raw_stems,
            tempo_res,
            sr=sr,
            return_report=True,
            lead_in_samples=lead_in_plan.lead_in_samples,
            trim_start_sample=eff_trim_start,
            trim_end_sample=eff_trim_end,
            total_target_samples=total_preview_samples,
            tail_fade_out_ms=config.trim.tail_fade_out_ms if config.trim.enabled else 0,
            source_num_samples=source_num_samples,
        )

        # Step 6: Structure & cue detection
        check_cancel()
        emit(82.0, "Analisando estrutura e eventos para regência", "Detectando Intro, Partes, Refrão, entradas, solos e viradas...")
        cues = analyze_structure_and_cues(
            quantized_stems=quantized_preview,
            regions=tempo_res.regions,
            bar_start_times_quant=tempo_res.bar_start_times_quant,
            count_in_duration_sec=tempo_res.count_in_duration_sec,
            total_duration_quant=total_preview_samples / float(sr),
            sr=sr,
            regencia_settings=config.regencia,
        )

        # Seed initial explicit count-in block when requested for a new project
        first_reg_seed = tempo_res.regions[0] if tempo_res.regions else None
        first_n_seed = int(first_reg_seed.time_signature_num) if first_reg_seed is not None else 4
        if (
            config.regencia.include_count_in
            and lead_in_plan.total_lead_in_beats >= first_n_seed
            and not any(c.cue_kind == "count_in" for c in cues)
        ):
            cues.insert(0, _make_default_count_in_cue(first_reg_seed, lead_in_plan.count_in_start_sec))

        # Step 7: Unified track rendering with strict 0-sample parity & linked gain G
        check_cancel()
        emit(90.0, "Gerando Click e Regência", "Preparando metrônomo e guia falada em Português...")
        rendered = _render_tracks_to_dir(
            tracks_dir=tracks_dir,
            raw_stems=raw_stems,
            tempo_res=tempo_res,
            cues=cues,
            click_settings=config.click,
            regencia_settings=config.regencia,
            sr=sr,
            lead_in_plan=lead_in_plan,
            trim_start_sample=eff_trim_start,
            trim_end_sample=eff_trim_end,
            source_num_samples=source_num_samples,
            trim_settings=config.trim,
            atomic_swap=True,
        )

        check_cancel()
        warnings: List[str] = list(lead_in_plan.warnings) + sep_warnings
        if trim_analysis.bailout_reason:
            warnings.append(f"Auto-trim ignorado com segurança ({trim_analysis.bailout_reason}).")

        total_samples = int(rendered["total_target_samples"])
        click_stop_sample = rendered["click_stop_sample"]
        telemetry = ProcessingTelemetry(
            backend_id=sep_backend_id,
            models_used=sep_models_used,
            device=sep_device,
            residual_policy=sep_residual_policy,
            harmonic_bed_snr_db=sep_harmonic_snr,
            alignment_lag_samples=sep_lag_samples,
            stage_alignment_lags_samples=sep_stage_lags,
            stage_lag_confidences=sep_stage_confs,
            stage_pre_residual_snr_db=sep_stage_snrs,
            linked_gain_scale=round(float(rendered["linked_gain"]), 6),
            linked_gain_db=float(rendered["linked_gain_db"]),
            quantization_mode=str(rendered["quant_mode"]),
            max_timemap_drift_ms=float(rendered["max_drift_ms"]),
            trim_mode=config.trim.mode if config.trim.enabled else "disabled",
            head_trim_sec=round(eff_trim_start / float(sr), 4),
            tail_trim_sec=round(eff_trim_end / float(sr), 4),
            auto_head_trim_sec=round(trim_analysis.auto_start_sample / float(sr), 4),
            auto_tail_trim_sec=(
                round(trim_analysis.auto_end_sample / float(sr), 4)
                if trim_analysis.auto_end_sample is not None
                else None
            ),
            head_floor_db=trim_analysis.head_floor_db,
            tail_floor_db=trim_analysis.tail_floor_db,
            tail_fade_out_ms=config.trim.tail_fade_out_ms if config.trim.enabled else 0,
            click_stop_sec=(round(click_stop_sample / float(sr), 4) if click_stop_sample is not None else None),
            announcement_engine=lead_in_plan.announcement_engine,
            announcement_duration_sec=lead_in_plan.announcement_sec,
            announcement_bars=lead_in_plan.announcement_bars,
            lead_in_bars=lead_in_plan.total_lead_in_bars,
            extra_head_beats=lead_in_plan.extra_head_beats,
            total_lead_in_beats=lead_in_plan.total_lead_in_beats,
            count_in_start_sec=lead_in_plan.count_in_start_sec,
            total_num_samples=total_samples,
            stage_timings_sec={
                **sep_extra_timings,
                "trim_sec": trim_sec,
                "separate_sec": sep_separate_sec,
                "quantize_sec": float(rendered["quant_sec"]),
                "total_sec": round(time.monotonic() - t_total, 2),
            },
            warnings=warnings,
            import_mode=import_mode,
            channel_mode=source_channel_mode,
            has_original_regencia=False,
        )

        project = ProjectMap(
            schema_version=5,
            project_id=pid,
            title=title,
            source_filename=source_audio_path.name,
            source_relpath=stored_source.name,
            source_num_samples=source_num_samples,
            created_at=datetime.now(timezone.utc).isoformat(),
            sample_rate=sr,
            count_in_bars=lead_in_plan.total_lead_in_bars,
            count_in_duration_sec=round(lead_in_plan.lead_in_samples / float(sr), 4),
            announcement_bars=lead_in_plan.announcement_bars,
            reused_announcement_bars=lead_in_plan.reused_bars,
            extra_announcement_bars=lead_in_plan.extra_announcement_bars,
            lead_in_bars=lead_in_plan.total_lead_in_bars,
            lead_in_beats=lead_in_plan.total_lead_in_beats,
            extra_head_beats=lead_in_plan.extra_head_beats,
            count_in_start_sec=lead_in_plan.count_in_start_sec,
            announcement_duration_sec=lead_in_plan.announcement_sec,
            total_bars=tempo_res.total_bars,
            total_duration_sec=round(total_samples / float(sr), 4),
            total_num_samples=total_samples,
            click_stop_sample=click_stop_sample,
            average_bpm=tempo_res.average_bpm,
            separation_engine_used=sep_engine_used,
            processing_telemetry=telemetry,
            trim_analysis=trim_analysis,
            source_peaks_db=source_peaks_db,
            config=config,
            regions=tempo_res.regions,
            cues=cues,
            tracks=rendered["track_infos"],
            bpm_curve=tempo_res.bpm_curve,
            beat_times_orig=tempo_res.beat_times_orig,
            beat_times_quant=tempo_res.beat_times_quant,
            bar_start_times_quant=tempo_res.bar_start_times_quant,
            trimmed_leading_bars=int(rendered.get("trimmed_leading_bars", 0)),
            head_overhang_sec=float(rendered.get("head_overhang_sec", 0.0)),
            tail_overhang_sec=float(rendered.get("tail_overhang_sec", 0.0)),
            orig_to_quant_anchors=list(rendered.get("orig_to_quant_anchors", [])),
            import_mode=import_mode,
            source_channel_mode=source_channel_mode,
            split_channel_music_side=split_channel_music_side if split_channel_music_side in ("left", "right") else None,
            has_original_regencia=False,
            active_regencia_source="generated",
        )
        lufs_val, peak_val = measure_project_vs_loudness(pdir, project)
        project.loudness_lufs = lufs_val
        project.true_peak_db = peak_val
        try:
            key_res = detect_key_from_stems_dict(raw_stems, sr=sr, start_sample=eff_trim_start, end_sample=eff_trim_end)
            _apply_detected_key(project, key_res, force=False)
        except Exception as exc:
            logger.warning("Key detection failed on import project_id=%s: %s", project_id, exc)
        save_project_map(project, base_dir=base_dir)
        committed = True
        logger.info(
            "Pipeline completed: project=%s mode=%s engine=%s quant=%s drift=%.2fms trim=[%.2fs..%.2fs] lead_in=%db samples=%d total=%.1fs",
            pid,
            import_mode,
            sep_engine_used,
            rendered["quant_mode"],
            float(rendered["max_drift_ms"]),
            eff_trim_start / float(sr),
            eff_trim_end / float(sr),
            lead_in_plan.total_lead_in_bars,
            total_samples,
            telemetry.stage_timings_sec["total_sec"],
        )
        emit(100.0, "Concluído", "Música pronta no estúdio!")
        return project
    finally:
        if not committed and pdir.exists() and not (pdir / "project.json").exists():
            shutil.rmtree(pdir, ignore_errors=True)


def run_multitrack_pipeline(
    paths: Sequence[Path],
    title: str,
    config: ProcessingConfig,
    role_overrides: Optional[Dict[str, str]] = None,
    project_id: Optional[str] = None,
    base_dir: Path = WORKSPACE_PROJECTS_DIR,
    progress_cb: Optional[ProgressCb] = None,
    cancel_event: Optional[threading.Event] = None,
) -> ProjectMap:
    """
    Ingest a pre-separated multitrack VS pack (files, folder, or .zip) via 2-pass streaming,
    omit empty stems, discard incoming Click (optionally using it as beat oracle), and keep
    any incoming Regência inside the single 'Regência' lane defaulting to 'original'.
    """
    t_total = time.monotonic()
    pid = project_id or f"vs_{uuid.uuid4().hex[:10]}"
    pdir = get_project_dir(pid, base_dir)
    base_dir.mkdir(parents=True, exist_ok=True)
    req_disk, req_disk_label = _required_free_disk_bytes(config.separation_engine)
    free_bytes = shutil.disk_usage(base_dir).free
    if free_bytes < req_disk:
        raise RuntimeError(
            f"Espaço livre insuficiente para importar com segurança ({free_bytes / (1024**3):.2f} GiB livres; mínimo {req_disk_label})."
        )

    raw_stems_dir = pdir / "raw_stems"
    tracks_dir = pdir / "tracks"
    pdir.mkdir(parents=True, exist_ok=True)
    raw_stems_dir.mkdir(parents=True, exist_ok=True)
    tracks_dir.mkdir(parents=True, exist_ok=True)
    committed = False
    cb_supports_sub = _progress_accepts_sub_stage(progress_cb)

    def emit(pct: float, stage: str, detail: str = "", sub_stage: Optional[str] = None) -> None:
        if progress_cb:
            if cb_supports_sub:
                progress_cb(pct, stage, detail, sub_stage)
            else:
                progress_cb(pct, stage, detail)

    def check_cancel() -> None:
        if cancel_event is not None and cancel_event.is_set():
            raise SeparationCancelledError("Importação cancelada pelo usuário.")

    try:
        sr = config.sample_rate
        config.separation_engine = SeparationEngine.NONE
        if config.regencia.voice in UNSUPPORTED_EDGE_VOICES:
            config.regencia.voice = "pt-BR-AntonioNeural"

        check_cancel()
        emit(8.0, "Importando multipista", "Agrupando faixas enviadas...")
        t_ingest = time.monotonic()
        ingest_res = ingest_multitrack_pack(
            paths=paths,
            target_sr=sr,
            role_overrides=role_overrides,
            progress_cb=lambda frac, msg: emit(8.0 + frac * 42.0, "Importando multipista", msg),
            min_free_disk_bytes=MIN_FREE_DISK_BYTES,
        )
        ingest_sec = round(time.monotonic() - t_ingest, 2)
        check_cancel()

        raw_stems = ingest_res.raw_stems
        full_audio = ingest_res.source_mix
        source_num_samples = ingest_res.source_num_samples
        stored_source = pdir / "source.wav"
        save_audio_wav(stored_source, full_audio, sr=sr, bit_depth=32, peak_limit=False)
        for key, arr in raw_stems.items():
            save_audio_wav(raw_stems_dir / f"{key}.wav", arr, sr=sr, bit_depth=32, peak_limit=False)

        emit(52.0, "Analisando silêncio e picos", "Preparando limites iniciais...")
        trim_analysis = detect_conservative_trim_bounds(full_audio, sr=sr)
        source_peaks_db = compute_source_peaks_db(full_audio, num_bins=800, floor_db=-72.0)
        init_trim_start, init_trim_end = resolve_effective_trim(
            analysis=trim_analysis,
            settings=config.trim,
            source_num_samples=source_num_samples,
        )

        check_cancel()
        emit(58.0, "Mapeando regiões e variações de andamento", "Detectando batidas e compassos...")
        musical_only = {k: v for k, v in raw_stems.items() if k in MUSICAL_STEM_IDS}
        tempo_res = analyze_tempo_regions(
            stems=musical_only,
            full_audio=full_audio,
            sr=sr,
            count_in_bars=config.click.count_in_bars,
            tempo_change_sensitivity=config.tempo_change_sensitivity,
            force_single_bpm=config.force_single_bpm,
            progress_cb=lambda frac, msg: emit(58.0 + frac * 14.0, "Mapeando regiões e variações de andamento", msg),
            analysis_window_samples=(init_trim_start, init_trim_end),
            oracle_beats_orig=ingest_res.click_oracle_beats,
        )

        first_beat_sample = int(round(tempo_res.first_beat_orig_sec * sr))
        eff_trim_start, eff_trim_end = resolve_effective_trim(
            analysis=trim_analysis,
            settings=config.trim,
            source_num_samples=source_num_samples,
            first_beat_orig_sample=first_beat_sample,
            sr=sr,
        )

        lead_in_plan = _plan_project_lead_in(
            click_settings=config.click,
            regencia_settings=config.regencia,
            trim_settings=config.trim,
            first_reg=tempo_res.regions[0] if tempo_res.regions else None,
            sr=sr,
        )
        first_n_beats = int(tempo_res.regions[0].time_signature_num) if tempo_res.regions else 4
        if lead_in_plan.total_lead_in_beats != config.click.count_in_bars * first_n_beats:
            existing_raw_bpms = [pt.raw_bpm for pt in tempo_res.bpm_curve]
            tempo_res = build_quantized_grid_from_regions(
                regions=tempo_res.regions,
                beats_orig=tempo_res.beat_times_orig,
                bar_raw_bpms=existing_raw_bpms,
                duration_orig=source_num_samples / float(sr),
                sr=sr,
                count_in_bars=lead_in_plan.total_lead_in_bars,
                lead_in_beats=lead_in_plan.total_lead_in_beats,
            )

        total_preview_samples = _compute_total_target_samples(
            tempo_res=tempo_res,
            lead_in_samples=lead_in_plan.lead_in_samples,
            trim_end_sample=eff_trim_end,
            source_num_samples=source_num_samples,
            trim_enabled=config.trim.enabled,
            sr=sr,
        )

        emit(74.0, "Alinhando faixas", "Sincronizando instrumentos na grade de andamento...")
        quantized_preview, _ = quantize_stems(
            musical_only,
            tempo_res,
            sr=sr,
            return_report=True,
            lead_in_samples=lead_in_plan.lead_in_samples,
            trim_start_sample=eff_trim_start,
            trim_end_sample=eff_trim_end,
            total_target_samples=total_preview_samples,
            tail_fade_out_ms=config.trim.tail_fade_out_ms if config.trim.enabled else 0,
            source_num_samples=source_num_samples,
        )

        emit(82.0, "Analisando estrutura", "Detectando partes, entradas e pausas...")
        cues = analyze_structure_and_cues(
            quantized_stems=quantized_preview,
            regions=tempo_res.regions,
            bar_start_times_quant=tempo_res.bar_start_times_quant,
            count_in_duration_sec=lead_in_plan.lead_in_samples / float(sr),
            total_duration_quant=total_preview_samples / float(sr),
            sr=sr,
            regencia_settings=config.regencia,
        )

        if (
            config.regencia.include_count_in
            and lead_in_plan.total_lead_in_beats >= first_n_beats
            and not any(c.cue_kind == "count_in" for c in cues)
        ):
            cues.insert(
                0,
                _make_default_count_in_cue(
                    tempo_res.regions[0] if tempo_res.regions else None,
                    lead_in_plan.count_in_start_sec,
                ),
            )

        emit(90.0, "Gerando Click e Regência", "Preparando metrônomo e guia falada...")
        rendered = _render_tracks_to_dir(
            tracks_dir=tracks_dir,
            raw_stems=raw_stems,
            tempo_res=tempo_res,
            cues=cues,
            click_settings=config.click,
            regencia_settings=config.regencia,
            sr=sr,
            lead_in_plan=lead_in_plan,
            trim_start_sample=eff_trim_start,
            trim_end_sample=eff_trim_end,
            source_num_samples=source_num_samples,
            trim_settings=config.trim,
            atomic_swap=True,
        )

        has_orig_reg = bool(rendered.get("has_original_regencia", False))
        warnings = list(ingest_res.warnings) + list(lead_in_plan.warnings)
        total_samples = int(rendered["total_target_samples"])
        click_stop_sample = rendered["click_stop_sample"]

        telemetry = ProcessingTelemetry(
            backend_id="multitrack_ingest",
            models_used=[],
            device="cpu",
            residual_policy="direct",
            linked_gain_scale=round(float(rendered["linked_gain"]), 6),
            linked_gain_db=float(rendered["linked_gain_db"]),
            quantization_mode=str(rendered["quant_mode"]),
            max_timemap_drift_ms=float(rendered["max_drift_ms"]),
            trim_mode=config.trim.mode if config.trim.enabled else "disabled",
            head_trim_sec=round(eff_trim_start / float(sr), 4),
            tail_trim_sec=round(eff_trim_end / float(sr), 4),
            tail_fade_out_ms=config.trim.tail_fade_out_ms if config.trim.enabled else 0,
            click_stop_sec=(round(click_stop_sample / float(sr), 4) if click_stop_sample is not None else None),
            announcement_engine=lead_in_plan.announcement_engine,
            announcement_duration_sec=lead_in_plan.announcement_sec,
            announcement_bars=lead_in_plan.announcement_bars,
            lead_in_bars=lead_in_plan.total_lead_in_bars,
            extra_head_beats=lead_in_plan.extra_head_beats,
            total_lead_in_beats=lead_in_plan.total_lead_in_beats,
            count_in_start_sec=lead_in_plan.count_in_start_sec,
            total_num_samples=total_samples,
            stage_timings_sec={
                "ingest_sec": ingest_sec,
                "quantize_sec": float(rendered["quant_sec"]),
                "total_sec": round(time.monotonic() - t_total, 2),
            },
            warnings=warnings,
            import_mode="multitrack",
            channel_mode="stereo",
            has_original_regencia=has_orig_reg,
            discarded_files=ingest_res.discarded_files,
            imported_file_map=ingest_res.imported_file_map,
        )

        project = ProjectMap(
            schema_version=5,
            project_id=pid,
            title=title,
            source_filename=title,
            source_relpath=stored_source.name,
            source_num_samples=source_num_samples,
            created_at=datetime.now(timezone.utc).isoformat(),
            sample_rate=sr,
            count_in_bars=lead_in_plan.total_lead_in_bars,
            count_in_duration_sec=round(lead_in_plan.lead_in_samples / float(sr), 4),
            announcement_bars=lead_in_plan.announcement_bars,
            reused_announcement_bars=lead_in_plan.reused_bars,
            extra_announcement_bars=lead_in_plan.extra_announcement_bars,
            lead_in_bars=lead_in_plan.total_lead_in_bars,
            lead_in_beats=lead_in_plan.total_lead_in_beats,
            extra_head_beats=lead_in_plan.extra_head_beats,
            count_in_start_sec=lead_in_plan.count_in_start_sec,
            announcement_duration_sec=lead_in_plan.announcement_sec,
            total_bars=tempo_res.total_bars,
            total_duration_sec=round(total_samples / float(sr), 4),
            total_num_samples=total_samples,
            click_stop_sample=click_stop_sample,
            average_bpm=tempo_res.average_bpm,
            separation_engine_used=SeparationEngine.NONE.value,
            processing_telemetry=telemetry,
            trim_analysis=trim_analysis,
            source_peaks_db=source_peaks_db,
            config=config,
            regions=tempo_res.regions,
            cues=cues,
            tracks=rendered["track_infos"],
            bpm_curve=tempo_res.bpm_curve,
            beat_times_orig=tempo_res.beat_times_orig,
            beat_times_quant=tempo_res.beat_times_quant,
            bar_start_times_quant=tempo_res.bar_start_times_quant,
            trimmed_leading_bars=int(rendered.get("trimmed_leading_bars", 0)),
            head_overhang_sec=float(rendered.get("head_overhang_sec", 0.0)),
            tail_overhang_sec=float(rendered.get("tail_overhang_sec", 0.0)),
            orig_to_quant_anchors=list(rendered.get("orig_to_quant_anchors", [])),
            import_mode="multitrack",
            source_channel_mode="stereo",
            has_original_regencia=has_orig_reg,
            active_regencia_source="original" if has_orig_reg else "generated",
            original_regencia_peaks=list(rendered.get("original_regencia_peaks", [])),
        )
        lufs_mt, peak_mt = measure_project_vs_loudness(pdir, project)
        project.loudness_lufs = lufs_mt
        project.true_peak_db = peak_mt
        try:
            key_res_mt = detect_key_from_stems_dict(raw_stems, sr=sr, start_sample=eff_trim_start, end_sample=eff_trim_end)
            _apply_detected_key(project, key_res_mt, force=False)
        except Exception as exc:
            logger.warning("Key detection failed on multitrack import project_id=%s: %s", project_id, exc)
        save_project_map(project, base_dir=base_dir)
        committed = True
        emit(100.0, "Concluído", "VS Multipista pronto no estúdio!")
        return project
    finally:
        if not committed and pdir.exists() and not (pdir / "project.json").exists():
            shutil.rmtree(pdir, ignore_errors=True)


def set_project_regencia_source(
    project_id: str,
    source: Literal["generated", "original"],
    base_dir: Path = WORKSPACE_PROJECTS_DIR,
) -> ProjectMap:
    """Switch active single-lane Regência source between 'original' and 'generated'."""
    project = load_project_map(project_id, base_dir=base_dir)
    if source == "original":
        pdir = get_project_dir(project_id, base_dir)
        if not project.has_original_regencia or not (pdir / "tracks" / "regencia_original.wav").exists():
            raise ValueError("Este projeto não possui regência original importada.")
    project.active_regencia_source = source
    save_project_map(project, base_dir=base_dir)
    return project


def _ensure_source_metadata(project: ProjectMap, pdir: Path, raw_stems: Dict[str, np.ndarray], sr: int) -> int:
    """Lazily backfill source_num_samples (and trim_analysis/peaks when source exists) for migrated v1/v2 projects."""
    if project.source_num_samples and project.source_num_samples > 0:
        return int(project.source_num_samples)
    inferred = max((arr.shape[1] for arr in raw_stems.values()), default=0)
    try:
        src_path = _find_source_file(pdir, project)
        full_audio, _ = load_audio_stereo(src_path, sr=sr)
        inferred = int(full_audio.shape[1])
        project.source_relpath = src_path.name
        if project.trim_analysis is None:
            project.trim_analysis = detect_conservative_trim_bounds(full_audio, sr=sr)
        if not project.source_peaks_db:
            project.source_peaks_db = compute_source_peaks_db(full_audio, num_bins=800, floor_db=-72.0)
    except Exception as exc:
        logger.warning("Could not backfill source metadata for %s: %s", project.project_id, exc)
    project.source_num_samples = inferred
    return inferred


def _apply_render_metadata(
    project: ProjectMap,
    tempo_res: TempoAnalysisResult,
    updated_cues: List[CueEvent],
    rendered: Dict[str, object],
    eff_trim_start: int,
    eff_trim_end: int,
    sr: int,
    update_beat_times_orig: bool = False,
) -> None:
    lead_in_plan: LeadInPlan = rendered["lead_in_plan"]
    total_samples = int(rendered["total_target_samples"])
    click_stop_sample = rendered["click_stop_sample"]

    tel = project.processing_telemetry or ProcessingTelemetry(
        backend_id="local",
        models_used=[project.separation_engine_used],
    )
    tel.linked_gain_scale = round(float(rendered["linked_gain"]), 6)
    tel.linked_gain_db = float(rendered["linked_gain_db"])
    tel.quantization_mode = str(rendered["quant_mode"])
    tel.max_timemap_drift_ms = float(rendered["max_drift_ms"])
    tel.trim_mode = project.config.trim.mode if project.config.trim.enabled else "disabled"
    tel.head_trim_sec = round(eff_trim_start / float(sr), 4)
    tel.tail_trim_sec = round(eff_trim_end / float(sr), 4)
    if project.trim_analysis is not None:
        tel.auto_head_trim_sec = round(project.trim_analysis.auto_start_sample / float(sr), 4)
        tel.auto_tail_trim_sec = (
            round(project.trim_analysis.auto_end_sample / float(sr), 4)
            if project.trim_analysis.auto_end_sample is not None
            else None
        )
        tel.head_floor_db = project.trim_analysis.head_floor_db
        tel.tail_floor_db = project.trim_analysis.tail_floor_db
    tel.tail_fade_out_ms = project.config.trim.tail_fade_out_ms if project.config.trim.enabled else 0
    tel.click_stop_sec = round(click_stop_sample / float(sr), 4) if click_stop_sample is not None else None
    tel.announcement_engine = lead_in_plan.announcement_engine
    tel.announcement_duration_sec = lead_in_plan.announcement_sec
    tel.announcement_bars = lead_in_plan.announcement_bars
    tel.lead_in_bars = lead_in_plan.total_lead_in_bars
    tel.extra_head_beats = lead_in_plan.extra_head_beats
    tel.total_lead_in_beats = lead_in_plan.total_lead_in_beats
    tel.count_in_start_sec = lead_in_plan.count_in_start_sec
    tel.total_num_samples = total_samples
    tel.stage_timings_sec["quantize_sec"] = float(rendered["quant_sec"])
    trimmed_leading = int(rendered.get("trimmed_leading_bars", 0))
    active_bar_q_start_sec = float(rendered.get("active_bar_quant_start_sec", 0.0))
    tel.trimmed_head_past_bar1 = trimmed_leading > 0
    tel.shifted_bars = trimmed_leading
    for w in lead_in_plan.warnings:
        if w not in tel.warnings:
            tel.warnings.append(w)
    project.processing_telemetry = tel

    project.schema_version = 5
    project.tracks = rendered["track_infos"]
    if "has_original_regencia" in rendered:
        project.has_original_regencia = bool(rendered["has_original_regencia"])
    if rendered.get("original_regencia_peaks"):
        project.original_regencia_peaks = list(rendered["original_regencia_peaks"])
    project.regions = tempo_res.regions
    project.cues = updated_cues
    project.bpm_curve = tempo_res.bpm_curve
    if (update_beat_times_orig or not project.beat_times_orig) and tempo_res.beat_times_orig:
        project.beat_times_orig = [round(float(t), 4) for t in tempo_res.beat_times_orig]
    project.count_in_bars = lead_in_plan.total_lead_in_bars
    project.count_in_duration_sec = round(lead_in_plan.lead_in_samples / float(sr), 4)
    project.announcement_bars = lead_in_plan.announcement_bars
    project.reused_announcement_bars = lead_in_plan.reused_bars
    project.extra_announcement_bars = lead_in_plan.extra_announcement_bars
    project.lead_in_bars = lead_in_plan.total_lead_in_bars
    project.lead_in_beats = lead_in_plan.total_lead_in_beats
    project.extra_head_beats = lead_in_plan.extra_head_beats
    project.count_in_start_sec = lead_in_plan.count_in_start_sec
    project.announcement_duration_sec = lead_in_plan.announcement_sec
    total_dur_sec = total_samples / float(sr)
    project.total_duration_sec = round(total_dur_sec, 4)
    project.total_num_samples = total_samples
    project.click_stop_sample = click_stop_sample
    project.average_bpm = tempo_res.average_bpm
    project.trimmed_leading_bars = trimmed_leading
    project.head_overhang_sec = float(rendered.get("head_overhang_sec", 0.0))
    project.tail_overhang_sec = float(rendered.get("tail_overhang_sec", 0.0))
    project.orig_to_quant_anchors = list(rendered.get("orig_to_quant_anchors", []))
    project.regencia_wav_dirty = False
    if trimmed_leading > 0:
        lead_in_s = lead_in_plan.lead_in_samples / float(sr)
        raw_beats = [
            round(max(0.0, t - active_bar_q_start_sec), 4)
            for t in tempo_res.beat_times_quant
            if t >= active_bar_q_start_sec - 1e-3
        ]
        raw_bars = [
            round(max(lead_in_s, t - active_bar_q_start_sec), 4)
            for t in tempo_res.bar_start_times_quant[trimmed_leading:]
        ]
    else:
        raw_beats = list(tempo_res.beat_times_quant)
        raw_bars = list(tempo_res.bar_start_times_quant)

    # Clip bar/beat markers strictly inside the trimmed total duration so tail cuts never leave phantom bars
    clipped_beats = [t for t in raw_beats if t < total_dur_sec - 0.01]
    clipped_bars = [t for t in raw_bars if t < total_dur_sec - 0.01]
    if not clipped_bars and raw_bars:
        clipped_bars = [raw_bars[0]]
    project.beat_times_quant = clipped_beats
    project.bar_start_times_quant = clipped_bars
    project.total_bars = max(1, len(clipped_bars))


def _regions_only_click_multiplier_changed(
    prev_regions: List[TempoRegion],
    next_regions: List[TempoRegion],
) -> bool:
    if len(prev_regions) != len(next_regions) or not prev_regions:
        return False
    any_mult_diff = False
    for a, b in zip(sorted(prev_regions, key=lambda r: r.start_bar), sorted(next_regions, key=lambda r: r.start_bar)):
        if (
            a.id != b.id
            or a.name != b.name
            or a.start_bar != b.start_bar
            or a.end_bar != b.end_bar
            or abs(float(a.target_bpm) - float(b.target_bpm)) > 1e-6
            or int(a.time_signature_num) != int(b.time_signature_num)
            or int(a.time_signature_den) != int(b.time_signature_den)
            or a.color != b.color
            or a.section_type != b.section_type
        ):
            return False
        if float(getattr(a, "click_multiplier", 1.0) or 1.0) != float(getattr(b, "click_multiplier", 1.0) or 1.0):
            any_mult_diff = True
    return any_mult_diff


def update_region_click_multipliers(
    project_id: str,
    region_multipliers: Dict[str, float],
    base_dir: Path = WORKSPACE_PROJECTS_DIR,
) -> ProjectMap:
    """
    Fast click-only update for per-region click_multiplier (0.5 / 1.0 / 2.0).
    Skips stem re-quantization, skips Regência WAV rebuild, and preserves cached_transpositions.
    """
    for rid, val in region_multipliers.items():
        fv = float(val)
        if fv not in (0.5, 1.0, 2.0):
            raise ValueError(f"Multiplicador de click inválido ({val}) para região '{rid}'. Use 0.5, 1.0 ou 2.0.")

    project = load_project_map(project_id, base_dir=base_dir)
    updated_any = False
    for reg in project.regions:
        if reg.id in region_multipliers:
            new_m = float(region_multipliers[reg.id])
            if float(getattr(reg, "click_multiplier", 1.0) or 1.0) != new_m:
                reg.click_multiplier = new_m
                updated_any = True

    if updated_any:
        save_project_map(project, base_dir=base_dir)
    logger.info(
        "click_multipliers_updated project_id=%s multipliers=%s",
        project_id,
        {r.id: float(getattr(r, "click_multiplier", 1.0) or 1.0) for r in project.regions},
    )
    return rerender_guides_only(
        project_id=project_id,
        click_settings=project.config.click,
        base_dir=base_dir,
        skip_regencia=True,
        force_recompute_click_stop=True,
    )


def rerender_regions_and_quantization(
    project_id: str,
    new_regions: List[TempoRegion],
    click_settings: Optional[ClickSettings] = None,
    regencia_settings: Optional[RegenciaSettings] = None,
    trim_settings: Optional[TrimSettings] = None,
    base_dir: Path = WORKSPACE_PROJECTS_DIR,
) -> ProjectMap:
    """
    Re-quantize all stems from immutable raw_stems whenever tempo regions, BPM, meter,
    count-in, Track Name announcement, or TrimSettings change — preserving all user cue edits
    and committing via atomic staging swap. Click-multiplier-only diffs take the fast
    click-only path without clearing cached transpositions.
    """
    project = load_project_map(project_id, base_dir=base_dir)
    if (
        click_settings is None
        and regencia_settings is None
        and trim_settings is None
        and _regions_only_click_multiplier_changed(project.regions, new_regions)
    ):
        return update_region_click_multipliers(
            project_id=project_id,
            region_multipliers={r.id: float(getattr(r, "click_multiplier", 1.0) or 1.0) for r in new_regions},
            base_dir=base_dir,
        )
    pdir = get_project_dir(project_id, base_dir)
    raw_stems_dir = pdir / "raw_stems"
    tracks_dir = pdir / "tracks"
    sr = project.sample_rate

    if click_settings is not None:
        project.config.click = click_settings
    if regencia_settings is not None:
        project.config.regencia = regencia_settings
    if trim_settings is not None:
        project.config.trim = trim_settings

    raw_stems = _load_present_raw_stems(raw_stems_dir, sr)
    duration_orig = max((arr.shape[1] / float(sr) for arr in raw_stems.values()), default=0.0)

    source_num_samples = _ensure_source_metadata(project, pdir, raw_stems, sr)
    existing_raw_bpms = [pt.raw_bpm for pt in project.bpm_curve]
    sorted_regs = [
        r.model_copy(
            update={
                "target_bpm": float(int(round(max(40.0, min(240.0, float(r.target_bpm)))))),
            }
        )
        for r in sorted(new_regions, key=lambda r: r.start_bar)
    ]

    # Beat-preservation guard: when a region's meter changes (e.g. 4/4 -> 3/4) with stale bar counts,
    # recompute n_bars from expected beats inside [start_time_orig, end_time_orig] and re-pack contiguously
    # so changing time signature never speeds up or slows down the audio by 33%!
    if sorted_regs:
        repacked_regs: List[TempoRegion] = []
        bar_cursor = 1
        beats_orig_ref = project.beat_times_orig or []
        for r in sorted_regs:
            ts_num = max(1, int(r.time_signature_num))
            cur_bars = max(1, int(r.end_bar) - int(r.start_bar))
            new_bars = cur_bars
            if r.end_time_orig > r.start_time_orig + 0.1:
                bpm_expected = (r.end_time_orig - r.start_time_orig) * max(30.0, float(r.original_bpm)) / 60.0
                cand_beats = [
                    bt for bt in beats_orig_ref
                    if (r.start_time_orig - 0.08) <= bt < (r.end_time_orig - 0.04)
                ]
                if len(cand_beats) >= 4 and abs(len(cand_beats) - bpm_expected) / max(1.0, bpm_expected) <= 0.15:
                    expected_beats = float(len(cand_beats))
                else:
                    expected_beats = bpm_expected
                cur_beats = cur_bars * ts_num
                if abs(cur_beats - expected_beats) / max(1.0, expected_beats) > 0.12:
                    new_bars = max(1, int(round(expected_beats / float(ts_num))))
            repacked_regs.append(
                r.model_copy(
                    update={
                        "start_bar": bar_cursor,
                        "end_bar": bar_cursor + new_bars,
                    }
                )
            )
            bar_cursor += new_bars
        sorted_regs = repacked_regs

        # Clamp extra_head_beats if the first region's meter shrunk
        max_extra_neg = 2 * max(1, int(sorted_regs[0].time_signature_num))
        if (project.config.trim.extra_head_beats or 0) > max_extra_neg:
            project.config.trim = project.config.trim.model_copy(
                update={"extra_head_beats": max_extra_neg}
            )

    lead_in_plan = _plan_project_lead_in(
        click_settings=project.config.click,
        regencia_settings=project.config.regencia,
        trim_settings=project.config.trim,
        first_reg=sorted_regs[0] if sorted_regs else None,
        sr=sr,
    )
    tempo_res = build_quantized_grid_from_regions(
        regions=sorted_regs,
        beats_orig=project.beat_times_orig,
        bar_raw_bpms=existing_raw_bpms,
        duration_orig=duration_orig or (source_num_samples / float(sr)),
        sr=sr,
        count_in_bars=lead_in_plan.total_lead_in_bars,
        lead_in_beats=lead_in_plan.total_lead_in_beats,
    )

    first_beat_sample = int(round(tempo_res.first_beat_orig_sec * sr))
    eff_trim_start, eff_trim_end = resolve_effective_trim(
        analysis=project.trim_analysis,
        settings=project.config.trim,
        source_num_samples=source_num_samples,
        first_beat_orig_sample=first_beat_sample,
        sr=sr,
    )

    updated_cues = recompute_all_cue_times(project.cues, tempo_res.regions, lead_in_plan.lead_in_samples / float(sr))
    rendered = _render_tracks_to_dir(
        tracks_dir=tracks_dir,
        raw_stems=raw_stems,
        tempo_res=tempo_res,
        cues=updated_cues,
        click_settings=project.config.click,
        regencia_settings=project.config.regencia,
        sr=sr,
        preserve_from=project.tracks,
        lead_in_plan=lead_in_plan,
        trim_start_sample=eff_trim_start,
        trim_end_sample=eff_trim_end,
        source_num_samples=source_num_samples,
        trim_settings=project.config.trim,
        atomic_swap=True,
    )

    _apply_render_metadata(project, tempo_res, updated_cues, rendered, eff_trim_start, eff_trim_end, sr)
    clear_project_transpositions(pdir, project)
    lufs_r, peak_r = measure_project_vs_loudness(pdir, project)
    project.loudness_lufs = lufs_r
    project.true_peak_db = peak_r
    save_project_map(project, base_dir=base_dir)
    logger.info(
        "Re-rendered project=%s trim=[%.2fs..%.2fs] lead_in=%db samples=%d click_stop=%s quant=%s",
        project_id,
        eff_trim_start / float(sr),
        eff_trim_end / float(sr),
        lead_in_plan.total_lead_in_bars,
        int(rendered["total_target_samples"]),
        rendered["click_stop_sample"],
        rendered["quant_mode"],
    )
    return project


def rerender_trim_and_lead_in(
    project_id: str,
    trim_settings: TrimSettings,
    click_settings: Optional[ClickSettings] = None,
    base_dir: Path = WORKSPACE_PROJECTS_DIR,
) -> ProjectMap:
    """
    Lightweight recalculation of head/tail trim, fade-out, lead-in, and click stop
    directly from immutable raw_stems/ (never invokes neural stem separation).
    Preserves user-edited TempoRegions, CueEvents, and mixer states.
    """
    project = load_project_map(project_id, base_dir=base_dir)
    return rerender_regions_and_quantization(
        project_id=project_id,
        new_regions=project.regions,
        click_settings=click_settings,
        trim_settings=trim_settings,
        base_dir=base_dir,
    )


def reseparate_project(
    project_id: str,
    engine: SeparationEngine,
    base_dir: Path = WORKSPACE_PROJECTS_DIR,
    progress_cb: Optional[ProgressCb] = None,
    cancel_event: Optional[threading.Event] = None,
    process_cb: Optional[Callable[[object], None]] = None,
    project_lock: Optional[threading.Lock] = None,
    local_sub_stage_cb: Optional[Callable[[str], None]] = None,
    job_meta_cb: Optional[Callable[[dict], None]] = None,
    job_id: Optional[str] = None,
    attempt: int = 1,
    retry_hint: Optional[dict] = None,
    has_queued_peers: Optional[Callable[[], bool]] = None,
) -> ProjectMap:
    """
    Atomically re-separate an existing project from its immutable source.* file while preserving
    user-edited TempoRegions, CueEvents, Click/Regência settings, and mixer states.
    On error or cancellation, cleans up staging and leaves the existing project untouched.
    """
    t_total = time.monotonic()
    project = load_project_map(project_id, base_dir=base_dir)
    if project.import_mode == "multitrack":
        raise ValueError("Projetos importados em multipista já estão separados.")
    pdir = get_project_dir(project_id, base_dir)
    sr = project.sample_rate
    source_path = _find_source_file(pdir, project)

    # Disk safety check before creating staging copies
    req_disk, req_disk_label = _required_free_disk_bytes(engine)
    free_bytes = shutil.disk_usage(pdir).free
    if free_bytes < req_disk:
        raise RuntimeError(
            f"Espaço livre insuficiente para re-separação segura ({free_bytes / (1024**3):.2f} GiB livres; mínimo {req_disk_label})."
        )

    cb_supports_sub = _progress_accepts_sub_stage(progress_cb)

    def emit(pct: float, stage: str, detail: str = "", sub_stage: Optional[str] = None) -> None:
        if progress_cb:
            if cb_supports_sub:
                progress_cb(pct, stage, detail, sub_stage)
            else:
                progress_cb(pct, stage, detail)

    staging_root = pdir / "staging" / f"resep_{uuid.uuid4().hex[:8]}"
    staging_raw = staging_root / "raw_stems"
    staging_tracks = staging_root / "tracks"
    staging_raw.mkdir(parents=True, exist_ok=True)
    staging_tracks.mkdir(parents=True, exist_ok=True)

    try:
        emit(5.0, "Preparando nova separação", f"Lendo {source_path.name}...", sub_stage="loading_model")
        full_audio, sr = load_audio_stereo(source_path, sr=sr)
        target_len = int(full_audio.shape[1])

        canon_wav = staging_root / "canonical_44k1_f32.wav"
        save_audio_wav(canon_wav, full_audio, sr=sr, bit_depth=32, peak_limit=False)

        def sep_cb(frac: float, sub: str, msg: str) -> None:
            emit(8.0 + frac * 68.0, "Separando instrumentos novamente", msg, sub_stage=sub)

        sep_kwargs = dict(
            canonical_wav_path=canon_wav,
            target_samples=target_len,
            sr=sr,
            engine=engine,
            progress_cb=sep_cb,
            cancel_event=cancel_event,
            work_dir=staging_root,
        )
        if process_cb is not None:
            sep_kwargs["process_cb"] = process_cb
        if local_sub_stage_cb is not None:
            sep_kwargs["local_sub_stage_cb"] = local_sub_stage_cb
        if job_meta_cb is not None:
            sep_kwargs["job_meta_cb"] = job_meta_cb
        if job_id is not None:
            sep_kwargs["job_id"] = job_id
        if attempt != 1:
            sep_kwargs["attempt"] = attempt
        if retry_hint is not None:
            sep_kwargs["retry_hint"] = retry_hint
        if has_queued_peers is not None:
            sep_kwargs["has_queued_peers"] = has_queued_peers
        sep_res = separate_stems_with_result(**sep_kwargs)
        rs_race_meta = getattr(sep_res, "race_log_meta", None)
        if rs_race_meta:
            logger.info("separation_race_meta job_id=%s attempt=%d meta=%s", job_id, attempt, rs_race_meta)

        if cancel_event is not None and cancel_event.is_set():
            raise SeparationCancelledError("Re-separação cancelada pelo usuário.")

        emit(80.0, "Salvando instrumentos", "Organizando faixas separadas...")
        for key, arr in sep_res.stems.items():
            save_audio_wav(staging_raw / f"{key}.wav", arr, sr=sr, bit_depth=32, peak_limit=False)

        emit(88.0, "Mantendo suas edições", "Re-alinhando faixas com suas regiões e avisos...")
        duration_orig = target_len / float(sr)
        existing_raw_bpms = [pt.raw_bpm for pt in project.bpm_curve]
        sorted_regs = sorted(project.regions, key=lambda r: r.start_bar)
        lead_in_plan = _plan_project_lead_in(
            click_settings=project.config.click,
            regencia_settings=project.config.regencia,
            trim_settings=project.config.trim,
            first_reg=sorted_regs[0] if sorted_regs else None,
            sr=sr,
        )
        tempo_res = build_quantized_grid_from_regions(
            regions=sorted_regs,
            beats_orig=project.beat_times_orig,
            bar_raw_bpms=existing_raw_bpms,
            duration_orig=duration_orig,
            sr=sr,
            count_in_bars=lead_in_plan.total_lead_in_bars,
            lead_in_beats=lead_in_plan.total_lead_in_beats,
        )
        first_beat_sample = int(round(tempo_res.first_beat_orig_sec * sr))
        eff_trim_start, eff_trim_end = resolve_effective_trim(
            analysis=project.trim_analysis,
            settings=project.config.trim,
            source_num_samples=target_len,
            first_beat_orig_sample=first_beat_sample,
            sr=sr,
        )
        updated_cues = recompute_all_cue_times(project.cues, tempo_res.regions, lead_in_plan.lead_in_samples / float(sr))
        rendered = _render_tracks_to_dir(
            tracks_dir=staging_tracks,
            raw_stems=sep_res.stems,
            tempo_res=tempo_res,
            cues=updated_cues,
            click_settings=project.config.click,
            regencia_settings=project.config.regencia,
            sr=sr,
            preserve_from=project.tracks,
            lead_in_plan=lead_in_plan,
            trim_start_sample=eff_trim_start,
            trim_end_sample=eff_trim_end,
            source_num_samples=target_len,
            trim_settings=project.config.trim,
            atomic_swap=False,
        )

        if cancel_event is not None and cancel_event.is_set():
            raise SeparationCancelledError("Re-separação cancelada pelo usuário.")

        emit(96.0, "Finalizando", "Atualizando faixas da música...")
        def _commit_swap() -> None:
            if not (pdir / "project.json").exists():
                raise FileNotFoundError(f"Projeto '{project_id}' foi removido durante a separação.")
            _swap_dir_atomic(staging_raw, pdir / "raw_stems")
            _swap_dir_atomic(staging_tracks, pdir / "tracks")
            shutil.rmtree(pdir / ".warped_cache", ignore_errors=True)
            project.source_relpath = source_path.name
            project.source_num_samples = target_len
            project.config.separation_engine = engine
            project.separation_engine_used = sep_res.engine_used
            project.import_mode = "single_separated"
            project.processing_telemetry = ProcessingTelemetry(
                backend_id=sep_res.backend_id,
                models_used=sep_res.models_used,
                device=sep_res.device,
                residual_policy=sep_res.residual_policy,
                harmonic_bed_snr_db=sep_res.harmonic_bed_snr_db,
                alignment_lag_samples=sep_res.alignment_lag_samples,
                stage_alignment_lags_samples=dict(getattr(sep_res, "stage_alignment_lags_samples", {}) or {}),
                stage_lag_confidences=dict(getattr(sep_res, "stage_lag_confidences", {}) or {}),
                stage_pre_residual_snr_db=dict(getattr(sep_res, "stage_pre_residual_snr_db", {}) or {}),
                stage_timings_sec={
                    **dict(getattr(sep_res, "stage_timings_sec", {}) or {}),
                    "separate_sec": sep_res.separate_sec,
                    "total_sec": round(time.monotonic() - t_total, 2),
                },
                warnings=list(getattr(sep_res, "warnings", []) or []),
            )
            _apply_render_metadata(project, tempo_res, updated_cues, rendered, eff_trim_start, eff_trim_end, sr)
            clear_project_transpositions(pdir, project)
            lufs_rs, peak_rs = measure_project_vs_loudness(pdir, project)
            project.loudness_lufs = lufs_rs
            project.true_peak_db = peak_rs
            try:
                key_res_rs = detect_key_from_stems_dict(sep_res.stems, sr=sr, start_sample=eff_trim_start, end_sample=eff_trim_end)
                _apply_detected_key(project, key_res_rs, force=False)
            except Exception as exc:
                logger.warning("Key detection failed on reseparate project_id=%s: %s", project_id, exc)
            save_project_map(project, base_dir=base_dir)

        if project_lock is not None:
            with project_lock:
                _commit_swap()
        else:
            _commit_swap()
        emit(100.0, "Concluído", "Instrumentos atualizados com suas regiões e avisos preservados.")
        return project
    finally:
        if staging_root.exists():
            shutil.rmtree(staging_root, ignore_errors=True)
        staging_parent = pdir / "staging"
        if staging_parent.exists() and not any(staging_parent.iterdir()):
            staging_parent.rmdir()


def reanalyze_project_from_raw_stems(
    project_id: str,
    base_dir: Path = WORKSPACE_PROJECTS_DIR,
    progress_cb: Optional[ProgressCb] = None,
) -> ProjectMap:
    """
    Fast re-analysis of tempo regions, quantization/bypass, structure/cues, Click, and Regência
    reusing already-separated raw_stems/ (skips neural separation).
    """
    project = load_project_map(project_id, base_dir=base_dir)
    pdir = get_project_dir(project_id, base_dir)
    raw_stems_dir = pdir / "raw_stems"
    tracks_dir = pdir / "tracks"
    sr = project.sample_rate

    def emit(pct: float, stage: str, detail: str = "") -> None:
        if progress_cb:
            progress_cb(pct, stage, detail)

    source_path = _find_source_file(pdir, project)
    full_audio, sr = load_audio_stereo(source_path, sr=sr)
    shutil.rmtree(pdir / ".warped_cache", ignore_errors=True)

    raw_stems = _load_present_raw_stems(raw_stems_dir, sr)

    if not raw_stems:
        raise FileNotFoundError(f"Stems originais não encontrados em '{raw_stems_dir}'.")

    if project.config.regencia.voice in UNSUPPORTED_EDGE_VOICES:
        project.config.regencia.voice = "pt-BR-AntonioNeural"

    source_num_samples = int(full_audio.shape[1])
    if project.config.trim.mode == "auto" or project.trim_analysis is None:
        project.trim_analysis = detect_conservative_trim_bounds(full_audio, sr=sr)
    if not project.source_peaks_db:
        project.source_peaks_db = compute_source_peaks_db(full_audio, num_bins=800, floor_db=-72.0)

    init_trim_start, init_trim_end = resolve_effective_trim(
        analysis=project.trim_analysis,
        settings=project.config.trim,
        source_num_samples=source_num_samples,
    )

    emit(15.0, "Reanalisando andamento", "Identificando batidas e compassos...")
    tempo_res = analyze_tempo_regions(
        stems=raw_stems,
        full_audio=full_audio,
        sr=sr,
        count_in_bars=project.config.click.count_in_bars,
        tempo_change_sensitivity=project.config.tempo_change_sensitivity,
        force_single_bpm=project.config.force_single_bpm,
        analysis_window_samples=(init_trim_start, init_trim_end),
    )

    first_beat_sample = int(round(tempo_res.first_beat_orig_sec * sr))
    eff_trim_start, eff_trim_end = resolve_effective_trim(
        analysis=project.trim_analysis,
        settings=project.config.trim,
        source_num_samples=source_num_samples,
        first_beat_orig_sample=first_beat_sample,
        sr=sr,
    )
    lead_in_plan = _plan_project_lead_in(
        click_settings=project.config.click,
        regencia_settings=project.config.regencia,
        trim_settings=project.config.trim,
        first_reg=tempo_res.regions[0] if tempo_res.regions else None,
        sr=sr,
    )
    first_n_beats = int(tempo_res.regions[0].time_signature_num) if tempo_res.regions else 4
    if lead_in_plan.total_lead_in_beats != project.config.click.count_in_bars * first_n_beats:
        existing_raw_bpms = [pt.raw_bpm for pt in tempo_res.bpm_curve]
        tempo_res = build_quantized_grid_from_regions(
            regions=tempo_res.regions,
            beats_orig=tempo_res.beat_times_orig,
            bar_raw_bpms=existing_raw_bpms,
            duration_orig=source_num_samples / float(sr),
            sr=sr,
            count_in_bars=lead_in_plan.total_lead_in_bars,
            lead_in_beats=lead_in_plan.total_lead_in_beats,
        )

    total_preview_samples = _compute_total_target_samples(
        tempo_res=tempo_res,
        lead_in_samples=lead_in_plan.lead_in_samples,
        trim_end_sample=eff_trim_end,
        source_num_samples=source_num_samples,
        trim_enabled=project.config.trim.enabled,
        sr=sr,
    )

    emit(50.0, "Alinhando faixas", "Sincronizando instrumentos na grade...")
    quantized_preview, _ = quantize_stems(
        raw_stems,
        tempo_res,
        sr=sr,
        return_report=True,
        lead_in_samples=lead_in_plan.lead_in_samples,
        trim_start_sample=eff_trim_start,
        trim_end_sample=eff_trim_end,
        total_target_samples=total_preview_samples,
        tail_fade_out_ms=project.config.trim.tail_fade_out_ms if project.config.trim.enabled else 0,
        source_num_samples=source_num_samples,
    )

    emit(72.0, "Reanalisando estrutura e cues", "Detectando seções, entradas, solos, viradas e pausas...")
    cues = analyze_structure_and_cues(
        quantized_stems=quantized_preview,
        regions=tempo_res.regions,
        bar_start_times_quant=tempo_res.bar_start_times_quant,
        count_in_duration_sec=lead_in_plan.lead_in_samples / float(sr),
        total_duration_quant=total_preview_samples / float(sr),
        sr=sr,
        regencia_settings=project.config.regencia,
    )

    emit(85.0, "Gerando Click e Regência", "Preparando metrônomo e guia falada em Português...")
    rendered = _render_tracks_to_dir(
        tracks_dir=tracks_dir,
        raw_stems=raw_stems,
        tempo_res=tempo_res,
        cues=cues,
        click_settings=project.config.click,
        regencia_settings=project.config.regencia,
        sr=sr,
        preserve_from=project.tracks,
        lead_in_plan=lead_in_plan,
        trim_start_sample=eff_trim_start,
        trim_end_sample=eff_trim_end,
        source_num_samples=source_num_samples,
        trim_settings=project.config.trim,
        atomic_swap=True,
    )

    project.source_relpath = source_path.name
    project.source_num_samples = source_num_samples
    project.beat_times_orig = tempo_res.beat_times_orig
    _apply_render_metadata(project, tempo_res, cues, rendered, eff_trim_start, eff_trim_end, sr)
    clear_project_transpositions(pdir, project)
    lufs_ra, peak_ra = measure_project_vs_loudness(pdir, project)
    project.loudness_lufs = lufs_ra
    project.true_peak_db = peak_ra
    try:
        key_res_ra = detect_key_from_stems_dict(raw_stems, sr=sr, start_sample=eff_trim_start, end_sample=eff_trim_end)
        _apply_detected_key(project, key_res_ra, force=False)
    except Exception as exc:
        logger.warning("Key detection failed on reanalyze project_id=%s: %s", project_id, exc)

    save_project_map(project, base_dir=base_dir)
    emit(100.0, "Concluído", "Projeto reanalisado com sucesso!")
    return project


def _active_view_for_project(
    project: ProjectMap,
    lead_in_sec: float,
) -> Tuple[List[TempoRegion], List[CueEvent]]:
    """Project immutable project regions/cues into the active trimmed window for Click/Regência synthesis."""
    trimmed_leading = int(project.trimmed_leading_bars or 0)
    if trimmed_leading <= 0 or not project.regions:
        return project.regions, project.cues
    first_active_bar = 1 + trimmed_leading
    active_bar_q_start_sec = bar_beat_to_quant_time(
        bar=first_active_bar,
        beat=1.0,
        regions=project.regions,
        count_in_duration_sec=lead_in_sec,
    ) - lead_in_sec
    active_bar_q_start_sec = max(0.0, active_bar_q_start_sec)
    active_regs = build_shifted_regions_for_trim(
        project.regions, trimmed_leading, active_bar_q_start_sec, lead_in_sec
    )
    active_cues = _build_active_cues_for_trim(
        project.cues, trimmed_leading, active_bar_q_start_sec, lead_in_sec, active_regions=active_regs
    )
    return active_regs, active_cues


def ensure_regencia_wav_materialized(
    project_id: str,
    base_dir: Path = WORKSPACE_PROJECTS_DIR,
) -> ProjectMap:
    """Materialize tracks/regencia.wav atomically if deferred cue edits marked it dirty."""
    project = load_project_map(project_id, base_dir=base_dir)
    pdir = get_project_dir(project_id, base_dir)
    tracks_dir = pdir / "tracks"
    reg_wav_path = tracks_dir / "regencia.wav"
    if not project.regencia_wav_dirty and reg_wav_path.exists():
        return project

    sr = project.sample_rate
    total_target_samples = (
        int(project.total_num_samples)
        if project.total_num_samples > 0
        else max(1, int(round(project.total_duration_sec * sr)))
    )
    lead_in_plan = _plan_project_lead_in(
        click_settings=project.config.click,
        regencia_settings=project.config.regencia,
        trim_settings=project.config.trim,
        first_reg=project.regions[0] if project.regions else None,
        sr=sr,
    )
    active_regs_mat, active_cues_mat = _active_view_for_project(project, lead_in_plan.lead_in_samples / float(sr))
    regencia_audio = generate_regencia_track(
        cues=active_cues_mat,
        regions=active_regs_mat,
        total_duration_sec=total_target_samples / float(sr),
        count_in_bars=lead_in_plan.total_lead_in_bars,
        sr=sr,
        settings=project.config.regencia,
        total_target_samples=total_target_samples,
        lead_in_plan=lead_in_plan,
    )
    regencia_audio = pad_or_trim(regencia_audio, total_target_samples)
    _assert_sample_parity({"regencia": regencia_audio}, total_target_samples)

    tmp_reg = tracks_dir / f".regencia_{uuid.uuid4().hex[:6]}.wav"
    try:
        save_audio_wav(tmp_reg, regencia_audio, sr=sr, bit_depth=24, peak_limit=True)
        os.replace(tmp_reg, reg_wav_path)
    finally:
        if tmp_reg.exists():
            tmp_reg.unlink(missing_ok=True)

    for tr in project.tracks:
        if tr.id == "regencia":
            tr.peaks = compute_waveform_peaks(regencia_audio, num_points=900)
    project.regencia_wav_dirty = False
    save_project_map(project, base_dir=base_dir)
    logger.info("Materialized deferred regencia.wav: project=%s samples=%d", project_id, total_target_samples)
    return project


def rerender_guides_only(
    project_id: str,
    cues: Optional[List[CueEvent]] = None,
    click_settings: Optional[ClickSettings] = None,
    regencia_settings: Optional[RegenciaSettings] = None,
    base_dir: Path = WORKSPACE_PROJECTS_DIR,
    defer_regencia_wav: bool = False,
    skip_regencia: bool = False,
    force_recompute_click_stop: bool = False,
) -> ProjectMap:
    """
    Fast re-render of Click and/or Regência tracks. Skips regenerating click.wav when only
    regência/cues changed (and vice-versa). Automatically escalates to full atomic 8-track
    re-alignment whenever lead_in_bars/samples or Track Name announcement geometry changes.
    """
    project = load_project_map(project_id, base_dir=base_dir)
    pdir = get_project_dir(project_id, base_dir)
    tracks_dir = pdir / "tracks"
    sr = project.sample_rate

    prev_click = project.config.click
    eff_click = click_settings if click_settings is not None else prev_click
    eff_reg = regencia_settings if regencia_settings is not None else project.config.regencia

    new_plan = _plan_project_lead_in(
        click_settings=eff_click,
        regencia_settings=eff_reg,
        trim_settings=project.config.trim,
        first_reg=project.regions[0] if project.regions else None,
        sr=sr,
    )
    first_n_beats = int(project.regions[0].time_signature_num) if project.regions else 4
    prev_lead_in_beats = (
        int(project.lead_in_beats)
        if getattr(project, "lead_in_beats", 0) > 0
        else (project.lead_in_bars if project.lead_in_bars > 0 else project.count_in_bars) * first_n_beats
    )
    prev_lead_in_samples = int(round(project.count_in_duration_sec * sr))
    lead_in_tol_samples = max(2, int(0.001 * sr))
    click_stop_changed = force_recompute_click_stop or (
        click_settings is not None and (
            click_settings.stop_before_tail != prev_click.stop_before_tail
            or click_settings.manual_stop_bar != prev_click.manual_stop_bar
            or click_settings.manual_stop_beat != prev_click.manual_stop_beat
        )
    )
    needs_full_realign = (
        new_plan.total_lead_in_beats != prev_lead_in_beats
        or abs(new_plan.lead_in_samples - prev_lead_in_samples) > lead_in_tol_samples
    )

    if needs_full_realign:
        if skip_regencia:
            raise RuntimeError(
                "A alteração exigiu realinhamento completo das faixas; use o fluxo de atualização de regiões."
            )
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

    update_click = click_settings is not None
    update_regencia = (not skip_regencia) and (
        (cues is not None)
        or (regencia_settings is not None)
        or (click_settings is not None and click_settings.count_in_bars != prev_click.count_in_bars)
    )

    project.config.click = eff_click
    project.config.regencia = eff_reg
    lead_in_sec_g = new_plan.lead_in_samples / float(sr)
    # Compute active_regs_g before recomputing cue timestamps so dual-frame negative cues resolve against active regions[0]
    if cues is not None:
        project.cues = list(cues)
    active_regs_g, active_cues_g = _active_view_for_project(project, lead_in_sec_g)
    if cues is not None:
        project.cues = recompute_all_cue_times(project.cues, project.regions, lead_in_sec_g)
        _, active_cues_g = _active_view_for_project(project, lead_in_sec_g)

    total_target_samples = (
        int(project.total_num_samples)
        if project.total_num_samples > 0
        else max(1, int(round(project.total_duration_sec * sr)))
    )
    click_stop_sample = project.click_stop_sample

    click_audio: Optional[np.ndarray] = None
    regencia_audio: Optional[np.ndarray] = None
    parity_map: Dict[str, np.ndarray] = {}

    if click_stop_changed:
        lead_in_samples_g = int(new_plan.lead_in_samples)
        if eff_click.manual_stop_bar is not None:
            stop_beat = float(eff_click.manual_stop_beat or 1.0)
            stop_bar_g = int(eff_click.manual_stop_bar)
            stop_sec = bar_beat_to_quant_time(
                bar=stop_bar_g,
                beat=stop_beat,
                regions=active_regs_g,
                count_in_duration_sec=lead_in_samples_g / float(sr),
            )
            tol_sec_g = _effective_click_stop_tolerance_sec(active_regs_g, stop_bar_g)
            click_stop_sample = max(0, min(total_target_samples, int(round(stop_sec * sr)) + int(round(tol_sec_g * sr))))
        elif eff_click.stop_before_tail:
            present_musical = {}
            for tr in project.tracks:
                if tr.id in MUSICAL_TRACK_IDS:
                    wp = tracks_dir / tr.filename
                    if wp.exists():
                        arr, _ = load_audio_stereo(wp, sr=sr)
                        present_musical[tr.id] = arr
            click_stop_sample = detect_tail_click_stop_sample(
                quantized_stems=present_musical,
                regions=active_regs_g,
                lead_in_samples=lead_in_samples_g,
                total_target_samples=total_target_samples,
                sr=sr,
            )
        else:
            click_stop_sample = None
        project.click_stop_sample = click_stop_sample
        if project.processing_telemetry is not None:
            project.processing_telemetry.click_stop_sec = (
                round(click_stop_sample / float(sr), 4) if click_stop_sample is not None else None
            )

    if update_click:
        click_audio = generate_click_track(
            regions=active_regs_g,
            total_duration_sec=total_target_samples / float(sr),
            count_in_bars=new_plan.total_lead_in_bars,
            sr=sr,
            settings=project.config.click,
            total_target_samples=total_target_samples,
            click_stop_sample=click_stop_sample,
            lead_in_beats=new_plan.total_lead_in_beats,
        )
        click_audio = pad_or_trim(click_audio, total_target_samples)
        parity_map["click"] = click_audio

    if update_regencia and defer_regencia_wav and not update_click:
        # Fast metadata-only commit (<5ms): compute schedule + peaks in memory and defer WAV write
        clip_durations: Dict[str, float] = {}
        mini_peaks_by_key: Dict[str, List[float]] = {}
        ann_is_beep = False
        ann_text = new_plan.announcement_text if new_plan.announcement_active else ""
        skip_edge = is_edge_tts_circuit_open()
        consecutive_non_neural = 0

        def _meta(phrase: str, rate: str) -> str:
            nonlocal skip_edge, consecutive_non_neural
            cleaned = (phrase or "").strip()
            p_key = normalize_phrase_key(rate, cleaned)
            if p_key in clip_durations:
                return "cached"
            audio, eng, dur = synthesize_cue_phrase_with_meta(
                cleaned, project.config.regencia.voice, rate, sr, skip_edge_tts=skip_edge
            )
            if eng != "edge-tts" and project.config.regencia.voice != "offline-espeak-pt-br":
                consecutive_non_neural += 1
                if is_edge_tts_circuit_open() or consecutive_non_neural >= 2:
                    skip_edge = True
            else:
                consecutive_non_neural = 0
            clip_durations[p_key] = dur
            mini_peaks_by_key[p_key] = compute_clip_mini_peaks(audio, sr, bins_per_sec=30)
            return eng

        if new_plan.announcement_active and ann_text.strip():
            ann_is_beep = _meta(ann_text, project.config.regencia.speech_rate) == "beep_fallback"
        if active_regs_g:
            for rate, word in extract_required_count_in_tokens(active_cues_g, active_regs_g):
                _meta(word, rate)
        total_sec_limit = total_target_samples / float(max(1, sr))
        for c in active_cues_g:
            if c.enabled and getattr(c, "cue_kind", "spoken") != "count_in" and (c.text or "").strip():
                _meta(c.text, project.config.regencia.speech_rate)

        sched_res = build_regencia_schedule_with_result(
            cues=active_cues_g,
            regions=active_regs_g,
            settings=project.config.regencia,
            lead_in_bars=new_plan.total_lead_in_bars,
            count_in_bars_config=new_plan.count_in_bars_config,
            announcement_active=new_plan.announcement_active,
            announcement_text=ann_text,
            count_in_start_sec=new_plan.count_in_start_sec,
            total_duration_sec=total_sec_limit,
            clip_durations=clip_durations,
            announcement_is_beep=ann_is_beep,
            total_lead_in_beats=new_plan.total_lead_in_beats,
        )
        fast_peaks = compose_regencia_peaks_from_schedule(
            schedule=sched_res.clips,
            mini_peaks_by_key=mini_peaks_by_key,
            total_duration_sec=total_sec_limit,
            volume=project.config.regencia.volume,
            num_points=900,
        )
        for tr in project.tracks:
            if tr.id == "regencia":
                tr.peaks = fast_peaks

        project.regencia_wav_dirty = True
        project.announcement_bars = new_plan.announcement_bars
        project.reused_announcement_bars = new_plan.reused_bars
        project.extra_announcement_bars = new_plan.extra_announcement_bars
        project.lead_in_bars = new_plan.total_lead_in_bars
        project.announcement_duration_sec = new_plan.announcement_sec
        if project.processing_telemetry is not None:
            project.processing_telemetry.announcement_engine = new_plan.announcement_engine
            project.processing_telemetry.announcement_duration_sec = new_plan.announcement_sec
            project.processing_telemetry.announcement_bars = new_plan.announcement_bars
            for w in list(new_plan.warnings) + _format_schedule_warnings(sched_res):
                if w not in project.processing_telemetry.warnings:
                    project.processing_telemetry.warnings.append(w)

        save_project_map(project, base_dir=base_dir)
        logger.info("Deferred regencia.wav update: project=%s cues=%d", project_id, len(project.cues))
        return project

    if update_regencia:
        regencia_audio, sched_res = generate_regencia_track_with_result(
            cues=active_cues_g,
            regions=active_regs_g,
            total_duration_sec=total_target_samples / float(sr),
            count_in_bars=new_plan.total_lead_in_bars,
            sr=sr,
            settings=project.config.regencia,
            total_target_samples=total_target_samples,
            lead_in_plan=new_plan,
        )
        regencia_audio = pad_or_trim(regencia_audio, total_target_samples)
        parity_map["regencia"] = regencia_audio
        project.regencia_wav_dirty = False
        if project.processing_telemetry is not None:
            for w in _format_schedule_warnings(sched_res):
                if w not in project.processing_telemetry.warnings:
                    project.processing_telemetry.warnings.append(w)

    if parity_map:
        _assert_sample_parity(parity_map, total_target_samples)

    # Atomic replacement of only the regenerated guide WAV(s) via sibling temp files
    temp_files: List[Tuple[Path, Path, np.ndarray]] = []
    if click_audio is not None:
        temp_files.append((tracks_dir / f".click_{uuid.uuid4().hex[:6]}.wav", tracks_dir / "click.wav", click_audio))
    if regencia_audio is not None:
        temp_files.append((tracks_dir / f".regencia_{uuid.uuid4().hex[:6]}.wav", tracks_dir / "regencia.wav", regencia_audio))
    try:
        for tmp_path, _, audio_arr in temp_files:
            save_audio_wav(tmp_path, audio_arr, sr=sr, bit_depth=24, peak_limit=True)
        for tmp_path, dst_path, _ in temp_files:
            os.replace(tmp_path, dst_path)
    finally:
        for tmp_path, _, _ in temp_files:
            if tmp_path.exists():
                tmp_path.unlink(missing_ok=True)

    for tr in project.tracks:
        if tr.id == "click" and click_audio is not None:
            tr.peaks = compute_waveform_peaks(click_audio, num_points=900)
        elif tr.id == "regencia" and regencia_audio is not None:
            tr.peaks = compute_waveform_peaks(regencia_audio, num_points=900)

    project.announcement_bars = new_plan.announcement_bars
    project.reused_announcement_bars = new_plan.reused_bars
    project.extra_announcement_bars = new_plan.extra_announcement_bars
    project.lead_in_bars = new_plan.total_lead_in_bars
    project.announcement_duration_sec = new_plan.announcement_sec
    if project.processing_telemetry is not None:
        project.processing_telemetry.announcement_engine = new_plan.announcement_engine
        project.processing_telemetry.announcement_duration_sec = new_plan.announcement_sec
        project.processing_telemetry.announcement_bars = new_plan.announcement_bars
        for w in new_plan.warnings:
            if w not in project.processing_telemetry.warnings:
                project.processing_telemetry.warnings.append(w)

    save_project_map(project, base_dir=base_dir)
    logger.info(
        "Updated guides only: project=%s samples=%d click=%s regencia=%s announce_active=%s",
        project_id,
        total_target_samples,
        update_click,
        update_regencia,
        new_plan.announcement_active,
    )
    return project


def reset_cues_from_current_regions(
    project_id: str,
    regencia_settings: Optional[RegenciaSettings] = None,
    base_dir: Path = WORKSPACE_PROJECTS_DIR,
) -> ProjectMap:
    """
    Re-detect automatic regência cues from the existing quantized stem WAVs against a deep copy
    of current project.regions — keeping user-renamed regions, voice/regência settings, click.wav,
    and all 6 stems untouched. Re-renders only regencia.wav unless optional regencia_settings
    changes lead-in geometry.
    """
    project = load_project_map(project_id, base_dir=base_dir)
    pdir = get_project_dir(project_id, base_dir)
    tracks_dir = pdir / "tracks"
    sr = project.sample_rate

    eff_reg = (
        regencia_settings.model_copy(deep=True)
        if regencia_settings is not None
        else project.config.regencia.model_copy(deep=True)
    )
    if eff_reg.voice in UNSUPPORTED_EDGE_VOICES:
        eff_reg.voice = "pt-BR-AntonioNeural"

    quantized_stems: Dict[str, np.ndarray] = {}
    present_musical_ids = [t.id for t in project.tracks if t.id in MUSICAL_TRACK_IDS]
    expected_keys = present_musical_ids if present_musical_ids else list(STEM_ORDER)
    missing_stems: List[str] = []
    for key in expected_keys:
        wav_path = tracks_dir / f"{key}.wav"
        if wav_path.exists():
            arr, _ = load_audio_stereo(wav_path, sr=sr)
            quantized_stems[key] = arr
        else:
            missing_stems.append(key)

    if quantized_stems and not missing_stems:
        # Undo linked_gain_scale so analyze_structure_and_cues sees exact original dB thresholds
        gain_scale = 1.0
        if project.processing_telemetry is not None:
            raw_g = float(getattr(project.processing_telemetry, "linked_gain_scale", 1.0) or 1.0)
            if 0.05 < raw_g <= 10.0:
                gain_scale = raw_g
        if abs(gain_scale - 1.0) > 1e-4:
            quantized_stems = {k: (v / gain_scale).astype(np.float32) for k, v in quantized_stems.items()}
    else:
        raw_stems_dir = pdir / "raw_stems"
        raw_stems = _load_present_raw_stems(raw_stems_dir, sr)
        duration_orig = max((arr.shape[1] / float(sr) for arr in raw_stems.values()), default=0.0)
        if not raw_stems:
            raise FileNotFoundError(f"Stems ausentes para o projeto {project_id}.")
        existing_raw_bpms = [pt.raw_bpm for pt in project.bpm_curve]
        tempo_res = build_quantized_grid_from_regions(
            regions=sorted(project.regions, key=lambda r: r.start_bar),
            beats_orig=project.beat_times_orig,
            bar_raw_bpms=existing_raw_bpms,
            duration_orig=duration_orig,
            sr=sr,
            count_in_bars=project.lead_in_bars if project.lead_in_bars > 0 else project.count_in_bars,
            lead_in_beats=project.lead_in_beats if getattr(project, "lead_in_beats", 0) > 0 else None,
        )
        quantized_stems, _ = quantize_stems(raw_stems, tempo_res, sr=sr, return_report=True)

    total_target_samples = (
        int(project.total_num_samples)
        if project.total_num_samples > 0
        else max(1, int(round(project.total_duration_sec * sr)))
    )

    new_plan = _plan_project_lead_in(
        click_settings=project.config.click,
        regencia_settings=eff_reg,
        trim_settings=project.config.trim,
        first_reg=project.regions[0] if project.regions else None,
        sr=sr,
    )
    first_n_beats = int(project.regions[0].time_signature_num) if project.regions else 4
    prev_lead_in_beats = (
        int(project.lead_in_beats)
        if getattr(project, "lead_in_beats", 0) > 0
        else (project.lead_in_bars if project.lead_in_bars > 0 else project.count_in_bars) * first_n_beats
    )
    prev_lead_in_samples = int(round(project.count_in_duration_sec * sr))
    lead_in_tol_samples = max(2, int(0.001 * sr))
    geometry_changed = (
        new_plan.total_lead_in_beats != prev_lead_in_beats
        or abs(new_plan.lead_in_samples - prev_lead_in_samples) > lead_in_tol_samples
    )

    # Deep copy regions so analyze_structure_and_cues never mutates user-renamed region labels.
    # Q2: Preserve all existing count_in blocks untouched; regenerate only regular spoken cues.
    existing_count_ins = [c.model_copy(deep=True) for c in project.cues if c.cue_kind == "count_in"]
    regions_copy = [r.model_copy(deep=True) for r in project.regions]
    detected_spoken = [
        c
        for c in analyze_structure_and_cues(
            quantized_stems=quantized_stems,
            regions=regions_copy,
            bar_start_times_quant=project.bar_start_times_quant,
            count_in_duration_sec=new_plan.lead_in_samples / float(sr),
            total_duration_quant=total_target_samples / float(sr),
            sr=sr,
            regencia_settings=eff_reg,
        )
        if c.cue_kind != "count_in"
    ]
    if not existing_count_ins and new_plan.total_lead_in_beats >= first_n_beats and project.regions:
        existing_count_ins = [_make_default_count_in_cue(project.regions[0], new_plan.count_in_start_sec)]
    merged_cues = existing_count_ins + detected_spoken

    if geometry_changed:
        return rerender_guides_only(
            project_id=project_id,
            cues=merged_cues,
            regencia_settings=eff_reg,
            base_dir=base_dir,
        )

    project.config.regencia = eff_reg
    lead_in_sec_r = new_plan.lead_in_samples / float(sr)
    project.cues = recompute_all_cue_times(merged_cues, project.regions, lead_in_sec_r)
    active_regs_r, active_cues_r = _active_view_for_project(project, lead_in_sec_r)

    regencia_audio, sched_res_r = generate_regencia_track_with_result(
        cues=active_cues_r,
        regions=active_regs_r,
        total_duration_sec=total_target_samples / float(sr),
        count_in_bars=new_plan.total_lead_in_bars,
        sr=sr,
        settings=project.config.regencia,
        total_target_samples=total_target_samples,
        lead_in_plan=new_plan,
    )
    if project.processing_telemetry is not None:
        for w in _format_schedule_warnings(sched_res_r):
            if w not in project.processing_telemetry.warnings:
                project.processing_telemetry.warnings.append(w)
    regencia_audio = pad_or_trim(regencia_audio, total_target_samples)
    _assert_sample_parity({"regencia": regencia_audio}, total_target_samples)

    tmp_reg = tracks_dir / f".regencia_{uuid.uuid4().hex[:6]}.wav"
    try:
        save_audio_wav(tmp_reg, regencia_audio, sr=sr, bit_depth=24, peak_limit=True)
        os.replace(tmp_reg, tracks_dir / "regencia.wav")
    finally:
        if tmp_reg.exists():
            tmp_reg.unlink(missing_ok=True)

    for tr in project.tracks:
        if tr.id == "regencia":
            tr.peaks = compute_waveform_peaks(regencia_audio, num_points=900)

    project.announcement_bars = new_plan.announcement_bars
    project.reused_announcement_bars = new_plan.reused_bars
    project.extra_announcement_bars = new_plan.extra_announcement_bars
    project.lead_in_bars = new_plan.total_lead_in_bars
    project.announcement_duration_sec = new_plan.announcement_sec
    if project.processing_telemetry is not None:
        project.processing_telemetry.announcement_engine = new_plan.announcement_engine
        project.processing_telemetry.announcement_duration_sec = new_plan.announcement_sec
        project.processing_telemetry.announcement_bars = new_plan.announcement_bars
        for w in new_plan.warnings:
            if w not in project.processing_telemetry.warnings:
                project.processing_telemetry.warnings.append(w)

    save_project_map(project, base_dir=base_dir)
    logger.info(
        "Reset cues from current regions: project=%s cues=%d samples=%d",
        project_id,
        len(project.cues),
        total_target_samples,
    )
    return project
