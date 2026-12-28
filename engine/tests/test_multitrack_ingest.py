from __future__ import annotations

import zipfile
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

from maestro_engine import audio_io, pipeline, regencia_generator, server
from maestro_engine.archive_utils import (
    MAX_ARCHIVE_AUDIO_FILES,
    inspect_zip_archive,
)
from maestro_engine.exporter import export_project_multitrack
from maestro_engine.models import (
    ClickSettings,
    ExportRequest,
    ProcessingConfig,
    RegenciaSettings,
    SeparationEngine,
    TrimSettings,
)
from maestro_engine.multitrack_classifier import classify_multitrack_filename
from maestro_engine.multitrack_ingest import ingest_multitrack_pack


def _make_tone(sr: int, freq: float, duration_sec: float = 8.0, amp: float = 0.25, pulse_bpm: float = 0.0) -> np.ndarray:
    n = int(round(sr * duration_sec))
    t = np.arange(n, dtype=np.float32) / float(sr)
    sig = amp * np.sin(2.0 * np.pi * freq * t)
    if pulse_bpm > 0.0:
        beat_dur = 60.0 / pulse_bpm
        env = np.zeros(n, dtype=np.float32)
        b = 0
        while b * beat_dur < duration_sec:
            s0 = int(round(b * beat_dur * sr))
            ln = min(int(0.06 * sr), n - s0)
            tt = np.arange(ln, dtype=np.float32) / float(sr)
            env[s0 : s0 + ln] = np.exp(-tt * 45.0)
            b += 1
        sig = sig * (0.15 + 0.85 * env)
    return np.stack([sig, sig], axis=0).astype(np.float32)


def _make_click(sr: int, bpm: float = 120.0, duration_sec: float = 8.0) -> np.ndarray:
    n = int(round(sr * duration_sec))
    sig = np.zeros(n, dtype=np.float32)
    beat_dur = 60.0 / bpm
    b = 0
    while b * beat_dur < duration_sec - 0.05:
        s0 = int(round(b * beat_dur * sr))
        ln = min(int(0.03 * sr), n - s0)
        tt = np.arange(ln, dtype=np.float32) / float(sr)
        sig[s0 : s0 + ln] = 0.8 * np.sin(2.0 * np.pi * 1200.0 * tt) * np.exp(-tt * 90.0)
        b += 1
    return np.stack([sig, sig], axis=0).astype(np.float32)


def test_multitrack_classifier_rules_and_precedence():
    assert classify_multitrack_filename("Click_120bpm.wav").role == "discard_click"
    assert classify_multitrack_filename("Click_Perc.wav").role == "discard_click"
    assert classify_multitrack_filename("Metrônomo.mp3").role == "discard_click"
    assert classify_multitrack_filename("Voz_Guia_PT.wav").role == "regencia_original"
    assert classify_multitrack_filename("Regência_Original.wav").role == "regencia_original"
    assert classify_multitrack_filename("MD_Cues.wav").role == "regencia_original"
    assert classify_multitrack_filename("Bateria_Kick.wav").role == "drums"
    assert classify_multitrack_filename("Baixo_DI.flac").role == "bass"
    assert classify_multitrack_filename("Lead_Guitar.wav").role == "guitar"
    assert classify_multitrack_filename("Violão_Base.wav").role == "guitar"
    assert classify_multitrack_filename("Teclado_Nord.wav").role == "piano"
    assert classify_multitrack_filename("Voz_Principal.wav").role == "vocals"
    assert classify_multitrack_filename("Synth_Pad_01.wav").role == "other"
    assert classify_multitrack_filename("Synth_Pad_01.wav").needs_review is False

    unknown = classify_multitrack_filename("Track_04.wav")
    assert unknown.role == "other"
    assert unknown.needs_review is True


def test_zip_security_rejections(tmp_path: Path):
    # 1) Path traversal
    z_trav = tmp_path / "trav.zip"
    with zipfile.ZipFile(z_trav, "w") as zf:
        zf.writestr("../evil.wav", b"data")
    with pytest.raises(ValueError, match="inseguro"):
        inspect_zip_archive(z_trav)

    # 2) Absolute path
    z_abs = tmp_path / "abs.zip"
    with zipfile.ZipFile(z_abs, "w") as zf:
        zf.writestr("/etc/passwd.wav", b"data")
    with pytest.raises(ValueError, match="absoluto"):
        inspect_zip_archive(z_abs)

    # 3) Symlink
    z_sym = tmp_path / "sym.zip"
    with zipfile.ZipFile(z_sym, "w") as zf:
        zi = zipfile.ZipInfo("link.wav")
        zi.external_attr = (0o120777 << 16)
        zf.writestr(zi, "/tmp/target.wav")
    with pytest.raises(ValueError, match="simbólicos"):
        inspect_zip_archive(z_sym)

    # 4) Nested zip
    z_nest = tmp_path / "nest.zip"
    with zipfile.ZipFile(z_nest, "w") as zf:
        zf.writestr("inner.zip", b"PK\x03\x04")
    with pytest.raises(ValueError, match="dentro de outro ZIP"):
        inspect_zip_archive(z_nest)

    # 5) Encrypted flag (Python's writestr clears flag_bits bit 0x1, so flip it in the ZIP headers directly)
    z_enc = tmp_path / "enc.zip"
    with zipfile.ZipFile(z_enc, "w") as zf:
        zf.writestr("secret.wav", b"1234")
    raw_zip = bytearray(z_enc.read_bytes())
    # Set bit 0 in local header (offset 6) and central directory header (signature 0x02014b50 + 8)
    raw_zip[6] |= 0x01
    cd_pos = raw_zip.find(b"PK\x01\x02")
    assert cd_pos >= 0
    raw_zip[cd_pos + 8] |= 0x01
    z_enc.write_bytes(bytes(raw_zip))
    with pytest.raises(ValueError, match="senha"):
        inspect_zip_archive(z_enc)

    # 6) Too many audio files
    z_many = tmp_path / "many.zip"
    with zipfile.ZipFile(z_many, "w") as zf:
        for i in range(MAX_ARCHIVE_AUDIO_FILES + 1):
            zf.writestr(f"track_{i:02d}.wav", b"x")
    with pytest.raises(ValueError, match="64"):
        inspect_zip_archive(z_many)

    # 7) Ignores __MACOSX and .DS_Store cleanly
    z_ok = tmp_path / "ok.zip"
    with zipfile.ZipFile(z_ok, "w") as zf:
        zf.writestr("__MACOSX/._drums.wav", b"junk")
        zf.writestr(".DS_Store", b"junk")
        zf.writestr("drums.wav", b"fake")
    insp = inspect_zip_archive(z_ok)
    assert len(insp.audio_members) == 1
    assert insp.audio_members[0].filename == "drums.wav"
    assert insp.ignored_count == 2


def test_multitrack_pipeline_omit_empty_stems_click_oracle_and_regencia_toggle(tmp_path: Path, monkeypatch):
    pack = tmp_path / "pack"
    pack.mkdir()
    sr = 44100

    # Mixed sample rates (44.1 kHz and 48 kHz) and slight length mismatch (8.0s vs 7.5s)
    audio_io.save_audio_wav(pack / "Bateria.wav", _make_tone(sr, 110.0, 8.0, pulse_bpm=120.0), sr=sr)
    audio_io.save_audio_wav(pack / "Baixo.wav", _make_tone(48000, 65.0, 7.5, pulse_bpm=120.0), sr=48000)
    audio_io.save_audio_wav(pack / "Teclado.wav", _make_tone(sr, 440.0, 8.0, amp=0.18), sr=sr)
    audio_io.save_audio_wav(pack / "Track_04.wav", _make_tone(sr, 660.0, 8.0, amp=0.10), sr=sr)  # override -> other
    audio_io.save_audio_wav(pack / "Click_120.wav", _make_click(sr, bpm=120.0, duration_sec=8.0), sr=sr)
    # Distinct 880 Hz tone inside original regência so export tests verify which file is selected
    audio_io.save_audio_wav(pack / "Guia_Original.wav", _make_tone(sr, 880.0, 8.0, amp=0.30), sr=sr)

    def _fake_synth_meta(text: str, voice: str, rate: str, _sr: int, cache_dir=None):
        ln = int(0.4 * _sr)
        t = np.arange(ln, dtype=np.float32) / float(_sr)
        clip = (0.20 * np.sin(2.0 * np.pi * 220.0 * t)).astype(np.float32)
        return clip, "edge-tts", 0.4

    monkeypatch.setattr(regencia_generator, "synthesize_cue_phrase_with_meta", _fake_synth_meta)
    monkeypatch.setattr(pipeline, "measure_cue_phrase_duration", lambda text, v, r, s: (0.4, "edge-tts"))

    ingest = ingest_multitrack_pack(
        paths=[pack],
        target_sr=sr,
        role_overrides={"Track_04.wav": "other"},
    )
    assert set(ingest.raw_stems.keys()) == {"drums", "bass", "piano", "other", "regencia_original"}
    assert "vocals" not in ingest.raw_stems
    assert "guitar" not in ingest.raw_stems
    assert ingest.has_original_regencia is True
    assert ingest.discarded_files == ["Click_120.wav"]
    assert ingest.click_oracle_beats is not None and len(ingest.click_oracle_beats) >= 10

    projects_dir = tmp_path / "projects"
    proj = pipeline.run_multitrack_pipeline(
        paths=[pack],
        title="Pack Sertanejo",
        config=ProcessingConfig(
            separation_engine=SeparationEngine.NONE,
            click=ClickSettings(count_in_bars=1),
            regencia=RegenciaSettings(voice="pt-BR-AntonioNeural"),
            trim=TrimSettings(enabled=True, mode="auto", tail_fade_out_ms=80),
        ),
        role_overrides={"Track_04.wav": "other"},
        base_dir=projects_dir,
    )

    assert proj.schema_version == 5
    assert proj.import_mode == "multitrack"
    assert proj.has_original_regencia is True
    assert proj.active_regencia_source == "original"
    assert len(proj.original_regencia_peaks) == 900

    track_ids = [t.id for t in proj.tracks]
    assert track_ids == ["click", "regencia", "drums", "bass", "piano", "other"]
    # No 9th track row for regencia_original
    assert "regencia_original" not in track_ids
    assert "vocals" not in track_ids
    assert "guitar" not in track_ids

    pdir = projects_dir / proj.project_id
    # Strict 0-sample parity across all Studio WAVs including regencia_original.wav
    lengths = {p.name: sf.info(str(p)).frames for p in (pdir / "tracks").glob("*.wav")}
    assert len(set(lengths.values())) == 1
    assert "regencia_original.wav" in lengths

    # Export with active_regencia_source == "original" -> uses 880 Hz regencia_original.wav
    exp_orig = tmp_path / "exp_orig"
    _, files_orig = export_project_multitrack(
        project_dir=pdir,
        project_map=proj,
        request=ExportRequest(output_dir=str(exp_orig), include_tracks=track_ids, as_zip=False),
    )
    assert "02_Regencia.wav" in files_orig
    assert "03_Click_e_Regencia.wav" in files_orig
    assert "08_Voz.wav" not in files_orig
    reg_orig_data, _ = sf.read(str(exp_orig / "02_Regencia.wav"), dtype="float32")
    orig_rms = float(np.sqrt(np.mean(reg_orig_data ** 2)))
    assert orig_rms > 0.10

    # Toggle to generated regencia -> updates persisted active_regencia_source
    proj_gen = pipeline.set_project_regencia_source(proj.project_id, "generated", base_dir=projects_dir)
    assert proj_gen.active_regencia_source == "generated"
    exp_gen = tmp_path / "exp_gen"
    export_project_multitrack(
        project_dir=pdir,
        project_map=proj_gen,
        request=ExportRequest(output_dir=str(exp_gen), include_tracks=track_ids, as_zip=False),
    )
    reg_gen_data, _ = sf.read(str(exp_gen / "02_Regencia.wav"), dtype="float32")
    assert not np.allclose(reg_orig_data, reg_gen_data)

    # Non-separation operations (trim with negative margin, guides, materialize, export) MUST succeed on multitrack
    proj_neg = pipeline.rerender_trim_and_lead_in(
        project_id=proj.project_id,
        trim_settings=TrimSettings(
            enabled=True,
            mode="manual",
            start_sample=0,
            end_sample=proj.source_num_samples,
            tail_fade_out_ms=80,
            extra_head_beats=2,
        ),
        base_dir=projects_dir,
    )
    assert proj_neg.extra_head_beats == 2
    lengths_neg = {p.name: sf.info(str(p)).frames for p in (pdir / "tracks").glob("*.wav")}
    assert len(set(lengths_neg.values())) == 1
    assert "regencia_original.wav" in lengths_neg

    proj_guides = pipeline.rerender_guides_only(
        project_id=proj.project_id,
        cues=proj_neg.cues,
        base_dir=projects_dir,
        defer_regencia_wav=True,
    )
    assert proj_guides.regencia_wav_dirty is True
    proj_mat = pipeline.ensure_regencia_wav_materialized(proj.project_id, base_dir=projects_dir)
    assert proj_mat.regencia_wav_dirty is False
    lengths_mat = {p.name: sf.info(str(p)).frames for p in (pdir / "tracks").glob("*.wav")}
    assert len(set(lengths_mat.values())) == 1

    exp_neg = tmp_path / "exp_mt_neg"
    _, files_mt_neg = export_project_multitrack(
        project_dir=pdir,
        project_map=proj_mat,
        request=ExportRequest(output_dir=str(exp_neg), include_tracks=track_ids, as_zip=False),
    )
    exp_mt_lengths = {f: sf.info(str(exp_neg / f)).frames for f in files_mt_neg if f.endswith(".wav")}
    assert len(set(exp_mt_lengths.values())) == 1

    # Reseparate on multitrack must fail cleanly
    with pytest.raises(ValueError, match="multipista"):
        pipeline.reseparate_project(proj.project_id, SeparationEngine.FAST_DSP, base_dir=projects_dir)


def test_server_multitrack_upload_and_reseparate_guard(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(server, "PROJECTS_BASE_DIR", tmp_path / "projects")
    monkeypatch.setattr(
        server,
        "load_project_map",
        lambda pid, base_dir=None: pipeline.ProjectMap(
            project_id=pid,
            title="MT",
            source_filename="MT",
            created_at="2026-12-28T00:00:00Z",
            import_mode="multitrack",
        ),
    )
    client = TestClient(server.app)
    resp = client.post("/api/projects/vs_mt/reseparate", json={"separation_engine": "fast_dsp"})
    assert resp.status_code == 409
