from __future__ import annotations

import json
import zipfile
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

import maestro_engine.server as server_mod
from maestro_engine.archive_utils import inspect_show_backup_archive
from maestro_engine.audio_io import save_audio_wav
from maestro_engine.models import ProjectMap, StemTrackInfo, TranspositionCacheEntry
from maestro_engine.pipeline import save_project_map
from maestro_engine.show_backup import export_show_backup, import_show_backup
from maestro_engine.show_plans import ShowPlan, ShowSongItem, save_show_plan


def _make_song(projects_dir: Path, pid: str, title: str, wav_names: list[str], sr: int = 8000) -> ProjectMap:
    pdir = projects_dir / pid
    tdir = pdir / "tracks"
    tdir.mkdir(parents=True, exist_ok=True)
    tracks = []
    for name in wav_names:
        audio = np.zeros((2, sr // 10), dtype=np.float32)
        save_audio_wav(tdir / f"{name}.wav", audio, sr=sr, bit_depth=16, peak_limit=False)
        tracks.append(
            StemTrackInfo(
                id=name if name in ("click", "regencia", "drums", "bass", "guitar", "piano", "vocals", "other") else "other",
                name=name,
                filename=f"{name}.wav",
                category="guide" if name in ("click", "regencia") else "stem",
                color="#ffffff",
            )
        )
    # Create a fake transpositions/ dir that must be excluded from backup
    trans_dir = pdir / "transpositions" / "m2"
    trans_dir.mkdir(parents=True, exist_ok=True)
    (trans_dir / "piano.wav").write_bytes(b"should_not_pack")

    proj = ProjectMap(
        project_id=pid,
        title=title,
        source_filename="a.wav",
        created_at="2026-12-28T00:00:00+00:00",
        sample_rate=sr,
        total_num_samples=sr // 10,
        total_duration_sec=0.1,
        tracks=tracks,
        cached_transpositions=[
            TranspositionCacheEntry(semitones=-2, transpose_drums=False, dir_key="m2")
        ],
        transpose_semitones=-2,
    )
    save_project_map(proj, base_dir=projects_dir)
    return proj


def test_show_backup_full_roundtrip_over_64_wavs_and_excludes_transpositions(tmp_path: Path):
    src_shows = tmp_path / "src_shows"
    src_projs = tmp_path / "src_projs"
    dst_shows = tmp_path / "dst_shows"
    dst_projs = tmp_path / "dst_projs"

    # 11 songs x 6 WAVs = 66 WAVs (>64 multitrack cap!)
    items = []
    for i in range(11):
        pid = f"vs_song_{i:02d}"
        _make_song(src_projs, pid, f"Song {i}", ["click", "regencia", "drums", "bass", "piano", "vocals"])
        items.append(ShowSongItem(project_id=pid, cached_title=f"Song {i}"))

    plan = ShowPlan(show_id="show_big", name="Festival 66", items=items)
    save_show_plan(plan, src_shows)

    out_zip = tmp_path / "festival.maestroshow.zip"
    exp = export_show_backup("show_big", "full", out_zip, src_shows, src_projs, include_raw_stems=False)
    assert exp.zip_path.exists()
    assert exp.missing_project_ids == []

    # Verify archive excludes transpositions/ and resets cached_transpositions
    with zipfile.ZipFile(out_zip, "r") as zf:
        names = zf.namelist()
        assert not any("transpositions/" in n for n in names)
        wavs = [n for n in names if n.endswith(".wav")]
        assert len(wavs) == 66
        archived_p0 = json.loads(zf.read("projects/vs_song_00/project.json").decode("utf-8"))
        assert archived_p0["cached_transpositions"] == []
        assert archived_p0["transpose_semitones"] == 0

    # Import into existing library with create_new preserves original project
    _make_song(dst_projs, "vs_song_00", "Existing Library Song", ["click"])
    imp = import_show_backup(out_zip, dst_shows, dst_projs, conflict_policy="create_new")
    assert len(imp.imported_project_ids) == 11
    # vs_song_00 must have been remapped to a new ID so Existing Library Song is untouched
    existing_json = json.loads((dst_projs / "vs_song_00" / "project.json").read_text(encoding="utf-8"))
    assert existing_json["title"] == "Existing Library Song"
    assert imp.show.show_id != "show_big"


def test_show_backup_metadata_zero_audio_and_security_rejections(tmp_path: Path):
    src_shows = tmp_path / "src_shows"
    src_projs = tmp_path / "src_projs"
    dst_shows = tmp_path / "dst_shows"
    dst_projs = tmp_path / "dst_projs"

    _make_song(src_projs, "vs_m1", "Meta Only", ["click"])
    save_show_plan(ShowPlan(show_id="show_meta", name="Meta", items=[ShowSongItem(project_id="vs_m1", cached_title="Meta Only")]), src_shows)

    meta_zip = tmp_path / "meta.maestroshow.zip"
    export_show_backup("show_meta", "metadata", meta_zip, src_shows, src_projs)
    insp = inspect_show_backup_archive(meta_zip)
    assert insp.audio_count == 0
    imp = import_show_backup(meta_zip, dst_shows, dst_projs, conflict_policy="create_new")
    assert imp.show.name == "Meta"

    # Reject corrupted SHA-256
    tampered = tmp_path / "tampered.maestroshow.zip"
    with zipfile.ZipFile(meta_zip, "r") as zin, zipfile.ZipFile(tampered, "w") as zout:
        for info in zin.infolist():
            data = zin.read(info.filename)
            if info.filename == "show.json":
                data = data.replace(b'"Meta"', b'"Evil"')
            zout.writestr(info.filename, data)
    with pytest.raises(ValueError, match="integridade"):
        import_show_backup(tampered, dst_shows, dst_projs)

    # Reject future project_schema_version > 5
    future_zip = tmp_path / "future.maestroshow.zip"
    with zipfile.ZipFile(meta_zip, "r") as zin, zipfile.ZipFile(future_zip, "w") as zout:
        for info in zin.infolist():
            data = zin.read(info.filename)
            if info.filename == "manifest.json":
                mf = json.loads(data.decode("utf-8"))
                mf["project_schema_version"] = 99
                data = json.dumps(mf).encode("utf-8")
            zout.writestr(info.filename, data)
    with pytest.raises(ValueError, match="Versão de projeto"):
        import_show_backup(future_zip, dst_shows, dst_projs)

    # Reject zip-slip member
    slip_zip = tmp_path / "slip.maestroshow.zip"
    with zipfile.ZipFile(slip_zip, "w") as zf:
        zf.writestr("../escape.json", "{}")
    with pytest.raises(ValueError, match="inseguro"):
        inspect_show_backup_archive(slip_zip)


def test_show_backup_route_path_traversal_400():
    client = TestClient(server_mod.app)
    assert client.get("/api/shows/bad$id/backups/foo.maestroshow.zip").status_code == 400
    assert client.get("/api/shows/show_ok/backups/..%2Fsecret.maestroshow.zip").status_code in (400, 404)
    assert client.get("/api/shows/show_ok/backups/not_backup.txt").status_code == 400


def test_show_backup_roundtrips_track_dsp_master_chain_and_stage_output_mode(tmp_path: Path):
    from maestro_engine.dsp_models import EqParams, MasterChainSettings, PolimentoParams, TrackDspSettings

    src_shows = tmp_path / "src_shows"
    src_projs = tmp_path / "src_projs"
    dst_shows = tmp_path / "dst_shows"
    dst_projs = tmp_path / "dst_projs"

    proj = _make_song(src_projs, "vs_dsp_rt", "DSP Roundtrip", ["click", "drums"])
    proj.track_dsp = {
        "drums": TrackDspSettings(
            enabled=True,
            customized=True,
            polish=PolimentoParams(enabled=True, amount=0.55),
            eq=EqParams(enabled=True, hpf_hz=45.0, high_db=1.5),
        )
    }
    save_project_map(proj, base_dir=src_projs)

    plan = ShowPlan(
        show_id="show_dsp_rt",
        name="Show DSP",
        target_lufs=-13.5,
        stage_output_mode="split_lr_guides_right",
        master_chain=MasterChainSettings(enabled=True, mb_enabled=True, limiter_ceiling_dbtp=-1.0),
        items=[ShowSongItem(project_id="vs_dsp_rt", cached_title="DSP Roundtrip")],
    )
    save_show_plan(plan, src_shows)

    out_zip = tmp_path / "dsp_rt.maestroshow.zip"
    export_show_backup("show_dsp_rt", "full", out_zip, src_shows, src_projs)
    imp = import_show_backup(out_zip, dst_shows, dst_projs, conflict_policy="create_new")

    assert imp.show.stage_output_mode == "split_lr_guides_right"
    assert imp.show.master_chain is not None and imp.show.master_chain.enabled is True
    assert imp.show.master_chain.mb_enabled is True
    dst_pid = imp.imported_project_ids[0]
    dst_proj = json.loads((dst_projs / dst_pid / "project.json").read_text(encoding="utf-8"))
    assert dst_proj["track_dsp"]["drums"]["polish"]["amount"] == pytest.approx(0.55)
    assert dst_proj["track_dsp"]["drums"]["customized"] is True


def test_show_backup_rejects_unlisted_extra_file_and_bad_ids(tmp_path: Path):
    src_shows = tmp_path / "src_shows"
    src_projs = tmp_path / "src_projs"
    dst_shows = tmp_path / "dst_shows"
    dst_projs = tmp_path / "dst_projs"

    _make_song(src_projs, "vs_sec1", "Sec Song", ["click"])
    save_show_plan(
        ShowPlan(show_id="show_sec1", name="Sec", items=[ShowSongItem(project_id="vs_sec1", cached_title="Sec Song")]),
        src_shows,
    )
    ok_zip = tmp_path / "ok.maestroshow.zip"
    export_show_backup("show_sec1", "metadata", ok_zip, src_shows, src_projs)

    # Extra unhashed file omitted from manifest.json["files"] must be rejected
    extra_zip = tmp_path / "extra.maestroshow.zip"
    with zipfile.ZipFile(ok_zip, "r") as zin, zipfile.ZipFile(extra_zip, "w") as zout:
        for info in zin.infolist():
            zout.writestr(info.filename, zin.read(info.filename))
        zout.writestr("projects/vs_sec1/sneaky.json", "{}")
    with pytest.raises(ValueError, match="manifesto"):
        import_show_backup(extra_zip, dst_shows, dst_projs)

    # Cross-show backup download rejected
    client = TestClient(server_mod.app)
    assert client.get("/api/shows/show_a/backups/show_b_12345678.maestroshow.zip").status_code == 403
