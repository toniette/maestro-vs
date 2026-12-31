from __future__ import annotations

import json
import math
import os
import shutil
import uuid
import zipfile
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
import soundfile as sf

from .audio_io import compute_linked_gain, load_audio_stereo, pad_or_trim, save_audio_wav
from .dsp_native import NativeChannelStrip, NativeMasterBus, convolve_stereo_room_ir, generate_room_ir
from .models import ExportRequest, ProjectMap
from .pitch_transposer import resolve_track_wav_for_transpose
from .stems_catalog import EXPORT_FILE_NAMING, MUSICAL_TRACK_IDS, SIMPLE_MUSIC_ID


def _apply_pan_matrix(audio: np.ndarray, pan: float, mono: bool) -> np.ndarray:
    """Apply unity balance pan matrix (and optional mono fold) matching frontend computePanMatrix(pan, mono)."""
    try:
        p_raw = float(pan)
    except (TypeError, ValueError):
        p_raw = 0.0
    p = max(-1.0, min(1.0, p_raw if math.isfinite(p_raw) else 0.0))
    if mono:
        left_w = (1.0 - p) if p > 0.0 else 1.0
        right_w = (1.0 + p) if p < 0.0 else 1.0
        ll = 0.5 * left_w
        rl = 0.5 * left_w
        lr = 0.5 * right_w
        rr = 0.5 * right_w
    elif p == 0.0:
        return audio
    elif p < 0.0:
        a = -p
        ll, rl, lr, rr = 1.0 - 0.5 * a, 0.5 * a, 0.0, 1.0 - a
    else:
        a = p
        ll, rl, lr, rr = 1.0 - a, 0.0, 0.5 * a, 1.0 - 0.5 * a

    out = np.empty_like(audio, dtype=np.float32)
    l_ch = audio[0]
    r_ch = audio[1]
    out[0] = l_ch * np.float32(ll) + r_ch * np.float32(rl)
    out[1] = l_ch * np.float32(lr) + r_ch * np.float32(rr)
    return out


def _atomic_write_text(path: Path, content: str) -> None:
    tmp = path.parent / f".{path.name}.{uuid.uuid4().hex[:8]}.tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def export_project_multitrack(
    project_dir: Path,
    project_map: ProjectMap,
    request: ExportRequest,
) -> Tuple[Path, List[str]]:
    """
    Export all selected quantized stems (or single 'music' track on Simple VS), Click, Regência
    (routing from regencia_original.wav when active_regencia_source == 'original'), optional
    combined Guide track, optional VS Mix (without click/regência), and mapa_vs.json to either
    a user-chosen local folder or a downloadable ZIP archive.
    Returns (export_path_or_zip, list_of_exported_filenames).
    """
    tracks_dir = project_dir / "tracks"
    if request.output_dir:
        out_dir = Path(request.output_dir).resolve()
    else:
        safe_title = "".join(c if c.isalnum() or c in " _-" else "_" for c in project_map.title).strip() or "VS_Projeto"
        out_dir = project_dir / "exports" / f"{safe_title}_VS"
    out_dir.mkdir(parents=True, exist_ok=True)

    sr = request.sample_rate
    bit_depth = 24 if request.bit_depth == 24 else 16
    target_subtype = "PCM_24" if bit_depth == 24 else "PCM_16"
    apply_track_dsp = bool(getattr(request, "apply_track_dsp", True))
    global_trim_db = float(getattr(request, "global_trim_db", 0.0) or 0.0)
    global_trim_scale = 10.0 ** (global_trim_db / 20.0)
    show_master_chain = getattr(request, "show_master_chain", None)
    use_master_bus = bool(show_master_chain is not None and show_master_chain.enabled)
    use_original_regencia = (
        bool(getattr(project_map, "has_original_regencia", False))
        and getattr(project_map, "active_regencia_source", "generated") == "original"
        and (tracks_dir / "regencia_original.wav").exists()
    )
    export_mono_music = getattr(project_map, "source_channel_mode", "stereo") == "mono"
    req_track_mono = getattr(request, "track_mono", None) or {}
    req_track_pans = getattr(request, "track_pans", None) or {}

    loaded: Dict[str, np.ndarray] = {}
    raw_source_paths: Dict[str, Path] = {}
    track_gains_used: Dict[str, float] = {}
    track_mono_used: Dict[str, bool] = {}
    track_pans_used: Dict[str, float] = {}
    room_sends: Dict[str, np.ndarray] = {}
    max_len = 0

    req_transpose = int(getattr(request, "transpose_semitones", 0) or 0)
    req_transpose_drums = bool(getattr(request, "transpose_drums", False))
    if req_transpose != 0:
        from .pitch_transposer import get_transposition_dir
        tdir = get_transposition_dir(project_dir, req_transpose, transpose_drums=req_transpose_drums)
        if not tdir.exists():
            raise FileNotFoundError(
                f"Tom {req_transpose:+d} ainda não preparado para exportação. Gere o tom antes de exportar."
            )

    track_dsp_map = getattr(project_map, "track_dsp", None) or {}
    for track_info in project_map.tracks:
        if track_info.id == "regencia" and use_original_regencia:
            wav_path = tracks_dir / "regencia_original.wav"
        elif req_transpose != 0:
            wav_path = resolve_track_wav_for_transpose(
                project_dir,
                project_map,
                track_info.id,
                req_transpose,
                transpose_drums=req_transpose_drums,
            )
        else:
            wav_path = tracks_dir / track_info.filename
        if not wav_path.exists():
            continue
        raw_source_paths[track_info.id] = wav_path
        audio, _ = load_audio_stereo(wav_path, sr=sr)
        gain = float(request.track_gains.get(track_info.id, 1.0))
        track_gains_used[track_info.id] = gain

        # Apply ChannelStripCore, mono fold, and pan law BEFORE per-track gain scaling (matching live Web Audio graph)
        if track_info.id in MUSICAL_TRACK_IDS:
            is_mono_track = bool(
                req_track_mono.get(track_info.id, False)
                or (track_info.id == SIMPLE_MUSIC_ID and export_mono_music)
            )
            pan_val = float(req_track_pans.get(track_info.id, track_info.default_pan))
            track_mono_used[track_info.id] = is_mono_track
            track_pans_used[track_info.id] = pan_val

            rev_send = 0.0
            if apply_track_dsp:
                dsp_cfg = track_dsp_map.get(track_info.id)
                if dsp_cfg is not None and dsp_cfg.is_active():
                    with NativeChannelStrip(sr) as strip:
                        strip.set_settings(dsp_cfg, track_info.id)
                        audio, rev_send = strip.process_stereo(audio)

            audio = _apply_pan_matrix(audio, pan_val, is_mono_track)
            if rev_send > 1e-6 and gain > 1e-6:
                room_sends[track_info.id] = (audio * float(gain * rev_send)).astype(np.float32)

        loaded[track_info.id] = (audio * gain).astype(np.float32)
        max_len = max(max_len, audio.shape[1])

    if max_len == 0:
        raise RuntimeError("Nenhuma faixa encontrada para exportação.")

    # Align all tracks to exact identical sample length
    for k in list(loaded.keys()):
        loaded[k] = pad_or_trim(loaded[k], max_len)
    for k in list(room_sends.keys()):
        room_sends[k] = pad_or_trim(room_sends[k], max_len)

    room_ir: Optional[np.ndarray] = None
    if room_sends:
        room_ir = generate_room_ir(sr)

    exported_files: List[str] = []

    # Compute unified export gain post-ChannelStripCore across musical stems
    # Convolve each wet stem once and reuse for both per-stem output and VS mix summation
    exported_stem_keys = [sk for sk in MUSICAL_TRACK_IDS if sk in loaded and sk in request.include_tracks]
    wet_sends: Dict[str, np.ndarray] = {}
    stem_for_gain: Dict[str, np.ndarray] = {}
    for sk in exported_stem_keys:
        if sk in room_sends and room_ir is not None:
            wet = convolve_stereo_room_ir(room_sends[sk], room_ir, target_len=max_len)
            wet_sends[sk] = wet
            stem_for_gain[sk] = loaded[sk] + wet
        else:
            stem_for_gain[sk] = loaded[sk]

    linked_gain, _ = compute_linked_gain(stem_for_gain, ceiling=0.966, stem_keys=exported_stem_keys)
    requested_trim_scale = 10.0 ** (float(getattr(request, "vs_trim_db", 0.0) or 0.0) / 20.0)

    stem_peak = max(
        (float(np.max(np.abs(stem_for_gain[sk]))) for sk in exported_stem_keys if stem_for_gain[sk].size),
        default=0.0,
    )
    safe_sum_headroom_scale = (0.966 / stem_peak) if stem_peak > 1e-6 else linked_gain

    vs_mix_buf: np.ndarray | None = None
    if request.include_vs_mix and exported_stem_keys:
        tmp_mix = np.zeros((2, max_len), dtype=np.float32)
        has_any_in_mix = False
        for sk in exported_stem_keys:
            if sk == "vocals" and request.exclude_vocals_from_vs_mix:
                continue
            tmp_mix += loaded[sk]
            if sk in wet_sends:
                tmp_mix += wet_sends[sk]
            has_any_in_mix = True
        if has_any_in_mix:
            vs_mix_buf = tmp_mix
            mix_peak = float(np.max(np.abs(vs_mix_buf))) if vs_mix_buf.size else 0.0
            if mix_peak > 1e-6:
                safe_sum_headroom_scale = min(safe_sum_headroom_scale, 0.966 / mix_peak)

    export_gain_scale = min(requested_trim_scale, safe_sum_headroom_scale) if request.vs_trim_db else linked_gain

    stem_scale = (export_gain_scale * global_trim_scale) if not use_master_bus else global_trim_scale
    if global_trim_db > 0.0 and stem_peak > 1e-6:
        max_stem_scale = 0.966 / stem_peak
        if stem_scale > max_stem_scale:
            stem_scale = max_stem_scale

    # 1) Individual selected tracks
    for tid in request.include_tracks:
        if tid in loaded and tid in EXPORT_FILE_NAMING:
            fname = EXPORT_FILE_NAMING[tid]
            if tid in MUSICAL_TRACK_IDS:
                is_mono = track_mono_used.get(tid, False) and abs(track_pans_used.get(tid, 0.0)) < 1e-6
                stem_out = stem_for_gain.get(tid, loaded[tid])
                save_audio_wav(
                    out_dir / fname,
                    stem_out,
                    sr=sr,
                    bit_depth=bit_depth,
                    peak_limit=False,
                    gain_scale=stem_scale,
                    mono=is_mono,
                )
            else:
                src_p = raw_source_paths.get(tid)
                copied_raw = False
                if src_p is not None and abs(track_gains_used.get(tid, 1.0) - 1.0) < 1e-6:
                    try:
                        info = sf.info(str(src_p))
                        if info.samplerate == sr and info.subtype == target_subtype and info.frames == max_len:
                            shutil.copy2(src_p, out_dir / fname)
                            copied_raw = True
                    except Exception:
                        copied_raw = False
                if not copied_raw:
                    save_audio_wav(out_dir / fname, loaded[tid], sr=sr, bit_depth=bit_depth, peak_limit=False)
            exported_files.append(fname)

    # 2) Combined Guide track (03_Click_e_Regencia.wav) — skip peak_limit unless clipping
    if request.include_combined_guide and ("click" in loaded or "regencia" in loaded):
        guide_mix = np.zeros((2, max_len), dtype=np.float32)
        if "click" in loaded:
            guide_mix += loaded["click"]
        if "regencia" in loaded:
            guide_mix += loaded["regencia"]
        fname = "03_Click_e_Regencia.wav"
        will_clip = bool(guide_mix.size and float(np.max(np.abs(guide_mix))) > 1.0)
        save_audio_wav(out_dir / fname, guide_mix, sr=sr, bit_depth=bit_depth, peak_limit=will_clip)
        exported_files.append(fname)

    # 3) Combined VS Mix without click/regência (10_VS_Mix_Sem_Click.wav)
    if vs_mix_buf is not None:
        fname = "10_VS_Mix_Sem_Click.wav"
        mix_stem_keys = [
            sk for sk in exported_stem_keys
            if not (sk == "vocals" and request.exclude_vocals_from_vs_mix)
        ]
        is_single_mono_mix = (
            len(mix_stem_keys) == 1
            and track_mono_used.get(mix_stem_keys[0], False)
            and abs(track_pans_used.get(mix_stem_keys[0], 0.0)) < 1e-6
        )
        if use_master_bus and show_master_chain is not None:
            # Fold global_trim_scale pre-limiter so MasterBusCore enforces true-peak ceiling
            pre_master = (vs_mix_buf * float(requested_trim_scale * global_trim_scale)).astype(np.float32)
            with NativeMasterBus(sr) as mb:
                mb.set_settings(show_master_chain)
                mastered = mb.process_stereo_compensated(pre_master)
            save_audio_wav(
                out_dir / fname,
                mastered,
                sr=sr,
                bit_depth=bit_depth,
                peak_limit=False,  # MasterBusCore owns true-peak ceiling; avoid double limiting
                gain_scale=1.0,
                mono=is_single_mono_mix,
            )
        else:
            save_audio_wav(
                out_dir / fname,
                vs_mix_buf,
                sr=sr,
                bit_depth=bit_depth,
                peak_limit=True,
                gain_scale=export_gain_scale * global_trim_scale,
                mono=is_single_mono_mix,
            )
        exported_files.append(fname)

    # 4) Export clean JSON Song Map (mapa_vs.json — includes track_dsp)
    map_payload = project_map.model_dump()
    # Omit bulky peak arrays from exported JSON map so it stays clean & readable
    map_payload.pop("source_peaks_db", None)
    map_payload.pop("original_regencia_peaks", None)
    for tr in map_payload.get("tracks", []):
        tr.pop("peaks", None)
    map_file = out_dir / "mapa_vs.json"
    _atomic_write_text(map_file, json.dumps(map_payload, ensure_ascii=False, indent=2))
    exported_files.append("mapa_vs.json")

    # Verify exact sample parity across all exported WAVs
    wav_lengths = {
        fname: sf.info(str(out_dir / fname)).frames
        for fname in exported_files
        if fname.endswith(".wav")
    }
    if len(set(wav_lengths.values())) > 1:
        raise RuntimeError(f"Exportação com comprimentos divergentes de WAV: {wav_lengths}")

    if request.as_zip and not request.output_dir:
        zip_path = out_dir.parent / f"{out_dir.name}.zip"
        tmp_zip = out_dir.parent / f".{out_dir.name}.{uuid.uuid4().hex[:8]}.zip.tmp"
        try:
            with zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as zf:
                for fname in exported_files:
                    zf.write(out_dir / fname, arcname=f"{out_dir.name}/{fname}")
            with open(tmp_zip, "rb") as f:
                os.fsync(f.fileno())
            os.replace(tmp_zip, zip_path)
        except BaseException:
            try:
                tmp_zip.unlink(missing_ok=True)
            except OSError:
                pass
            raise
        finally:
            shutil.rmtree(out_dir, ignore_errors=True)
        return zip_path, exported_files

    return out_dir, exported_files
