from __future__ import annotations

import json
import os
import zipfile
from pathlib import Path
from typing import Dict, List, Tuple

import numpy as np

from .audio_io import compute_linked_gain, load_audio_stereo, pad_or_trim, save_audio_wav
from .models import ExportRequest, ProjectMap
from .pitch_transposer import resolve_track_wav_for_transpose
from .stems_catalog import EXPORT_FILE_NAMING, MUSICAL_TRACK_IDS, SIMPLE_MUSIC_ID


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
    use_original_regencia = (
        bool(getattr(project_map, "has_original_regencia", False))
        and getattr(project_map, "active_regencia_source", "generated") == "original"
        and (tracks_dir / "regencia_original.wav").exists()
    )
    export_mono_music = getattr(project_map, "source_channel_mode", "stereo") == "mono"

    loaded: Dict[str, np.ndarray] = {}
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
        audio, _ = load_audio_stereo(wav_path, sr=sr)
        gain = float(request.track_gains.get(track_info.id, 1.0))
        loaded[track_info.id] = (audio * gain).astype(np.float32)
        max_len = max(max_len, audio.shape[1])

    if max_len == 0:
        raise RuntimeError("Nenhuma faixa encontrada para exportação.")

    # Align all tracks to exact identical sample length
    for k in list(loaded.keys()):
        loaded[k] = pad_or_trim(loaded[k], max_len)

    exported_files: List[str] = []

    # Compute unified export gain across musical stems and 10_VS_Mix_Sem_Click.wav
    exported_stem_keys = [sk for sk in MUSICAL_TRACK_IDS if sk in loaded and sk in request.include_tracks]
    linked_gain, _ = compute_linked_gain(loaded, ceiling=0.966, stem_keys=exported_stem_keys)
    requested_trim_scale = 10.0 ** (float(getattr(request, "vs_trim_db", 0.0) or 0.0) / 20.0)

    stem_peak = max(
        (float(np.max(np.abs(loaded[sk]))) for sk in exported_stem_keys if loaded[sk].size),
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
            has_any_in_mix = True
        if has_any_in_mix:
            vs_mix_buf = tmp_mix
            mix_peak = float(np.max(np.abs(vs_mix_buf))) if vs_mix_buf.size else 0.0
            if mix_peak > 1e-6:
                safe_sum_headroom_scale = min(safe_sum_headroom_scale, 0.966 / mix_peak)

    export_gain_scale = min(requested_trim_scale, safe_sum_headroom_scale) if request.vs_trim_db else linked_gain

    # 1) Individual selected tracks
    for tid in request.include_tracks:
        if tid in loaded and tid in EXPORT_FILE_NAMING:
            fname = EXPORT_FILE_NAMING[tid]
            if tid in MUSICAL_TRACK_IDS:
                is_mono = (tid == SIMPLE_MUSIC_ID and export_mono_music)
                save_audio_wav(
                    out_dir / fname,
                    loaded[tid],
                    sr=sr,
                    bit_depth=bit_depth,
                    peak_limit=False,
                    gain_scale=export_gain_scale,
                    mono=is_mono,
                )
            else:
                save_audio_wav(out_dir / fname, loaded[tid], sr=sr, bit_depth=bit_depth, peak_limit=True)
            exported_files.append(fname)

    # 2) Combined Guide track (03_Click_e_Regencia.wav) — unity sum (volumes already baked)
    if request.include_combined_guide and ("click" in loaded or "regencia" in loaded):
        guide_mix = np.zeros((2, max_len), dtype=np.float32)
        if "click" in loaded:
            guide_mix += loaded["click"]
        if "regencia" in loaded:
            guide_mix += loaded["regencia"]
        fname = "03_Click_e_Regencia.wav"
        save_audio_wav(out_dir / fname, guide_mix, sr=sr, bit_depth=bit_depth, peak_limit=True)
        exported_files.append(fname)

    # 3) Combined VS Mix without click/regência (10_VS_Mix_Sem_Click.wav)
    if vs_mix_buf is not None:
        fname = "10_VS_Mix_Sem_Click.wav"
        is_single_mono_mix = (
            export_mono_music
            and len(exported_stem_keys) == 1
            and exported_stem_keys[0] == SIMPLE_MUSIC_ID
        )
        save_audio_wav(
            out_dir / fname,
            vs_mix_buf,
            sr=sr,
            bit_depth=bit_depth,
            peak_limit=True,
            gain_scale=export_gain_scale,
            mono=is_single_mono_mix,
        )
        exported_files.append(fname)

    # 4) Export clean JSON Song Map (mapa_vs.json)
    map_payload = project_map.model_dump()
    # Omit bulky peak arrays from exported JSON map so it stays clean & readable
    map_payload.pop("source_peaks_db", None)
    map_payload.pop("original_regencia_peaks", None)
    for tr in map_payload.get("tracks", []):
        tr.pop("peaks", None)
    map_file = out_dir / "mapa_vs.json"
    map_file.write_text(json.dumps(map_payload, ensure_ascii=False, indent=2), encoding="utf-8")
    exported_files.append("mapa_vs.json")

    # Verify exact sample parity across all exported WAVs
    import soundfile as sf
    wav_lengths = {
        fname: sf.info(str(out_dir / fname)).frames
        for fname in exported_files
        if fname.endswith(".wav")
    }
    if len(set(wav_lengths.values())) > 1:
        raise RuntimeError(f"Exportação com comprimentos divergentes de WAV: {wav_lengths}")

    if request.as_zip and not request.output_dir:
        zip_path = out_dir.parent / f"{out_dir.name}.zip"
        with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as zf:
            for fname in exported_files:
                zf.write(out_dir / fname, arcname=f"{out_dir.name}/{fname}")
        return zip_path, exported_files

    return out_dir, exported_files
