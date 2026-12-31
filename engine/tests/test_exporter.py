from __future__ import annotations

from pathlib import Path

import numpy as np
import soundfile as sf

from maestro_engine.audio_io import load_audio_stereo, save_audio_wav
from maestro_engine.exporter import export_project_multitrack
from maestro_engine.models import (
    ExportRequest,
    ProjectMap,
    StemTrackInfo,
)


def test_exporter_guide_unity_sum_and_vs_trim_db(tmp_path: Path):
    sr = 44100
    n = sr
    pdir = tmp_path / "proj"
    tdir = pdir / "tracks"
    tdir.mkdir(parents=True)

    click = np.full((2, n), 0.25, dtype=np.float32)
    reg = np.full((2, n), 0.15, dtype=np.float32)
    drums = np.full((2, n), 0.20, dtype=np.float32)
    vocals = np.full((2, n), 0.10, dtype=np.float32)

    save_audio_wav(tdir / "click.wav", click, sr=sr, bit_depth=24, peak_limit=False)
    save_audio_wav(tdir / "regencia.wav", reg, sr=sr, bit_depth=24, peak_limit=False)
    save_audio_wav(tdir / "drums.wav", drums, sr=sr, bit_depth=24, peak_limit=False)
    save_audio_wav(tdir / "vocals.wav", vocals, sr=sr, bit_depth=24, peak_limit=False)

    proj = ProjectMap(
        project_id="vs_exp",
        title="ExpTest",
        source_filename="a.wav",
        created_at="2026-12-28T00:00:00+00:00",
        sample_rate=sr,
        total_num_samples=n,
        total_duration_sec=1.0,
        tracks=[
            StemTrackInfo(id="click", name="Click", filename="click.wav", category="guide", color="#f59e0b"),
            StemTrackInfo(id="regencia", name="Regência", filename="regencia.wav", category="guide", color="#38bdf8"),
            StemTrackInfo(id="drums", name="Bateria", filename="drums.wav", category="stem", color="#ef4444"),
            StemTrackInfo(id="vocals", name="Voz", filename="vocals.wav", category="stem", color="#ec4899"),
        ],
    )
    out_dir = tmp_path / "out"
    exp_path, files = export_project_multitrack(
        pdir,
        proj,
        ExportRequest(
            output_dir=str(out_dir),
            sample_rate=sr,
            bit_depth=24,
            include_tracks=["click", "regencia", "drums", "vocals"],
            include_combined_guide=True,
            include_vs_mix=True,
            exclude_vocals_from_vs_mix=True,
            vs_trim_db=6.0,
            as_zip=False,
        ),
    )
    assert "03_Click_e_Regencia.wav" in files
    assert "10_VS_Mix_Sem_Click.wav" in files

    guide, _ = load_audio_stereo(exp_path / "03_Click_e_Regencia.wav", sr=sr)
    # Unity sum: 0.25 + 0.15 = 0.40 (NO legacy 0.85/0.95 scaling)
    assert abs(float(np.mean(guide)) - 0.40) < 0.01

    vs_mix, _ = load_audio_stereo(exp_path / "10_VS_Mix_Sem_Click.wav", sr=sr)
    # Vocals excluded, +6 dB (~1.995x) applied to drums (0.20 * 1.995 = 0.399)
    assert abs(float(np.mean(vs_mix)) - 0.399) < 0.01
    # Identical frame lengths across all WAVs
    lens = {sf.info(str(exp_path / f)).frames for f in files if f.endswith(".wav")}
    assert len(lens) == 1


def test_exporter_track_mono_and_pan_parity(tmp_path: Path):
    sr = 44100
    n = sr // 2
    pdir = tmp_path / "proj"
    tdir = pdir / "tracks"
    tdir.mkdir(parents=True)

    # Asymmetric stereo stem: L=0.6, R=0.2 -> mono fold = 0.4
    drums = np.zeros((2, n), dtype=np.float32)
    drums[0, :] = 0.6
    drums[1, :] = 0.2
    # Stereo stem panned hard left (-1.0): unity balance gives L=0.5*L+0.5*R, R=0.0
    guitar = np.zeros((2, n), dtype=np.float32)
    guitar[0, :] = 0.4
    guitar[1, :] = 0.2
    click = np.full((2, n), 0.25, dtype=np.float32)

    save_audio_wav(tdir / "drums.wav", drums, sr=sr, bit_depth=24, peak_limit=False)
    save_audio_wav(tdir / "guitar.wav", guitar, sr=sr, bit_depth=24, peak_limit=False)
    save_audio_wav(tdir / "click.wav", click, sr=sr, bit_depth=24, peak_limit=False)

    proj = ProjectMap(
        project_id="vs_pan",
        title="PanMonoTest",
        source_filename="a.wav",
        created_at="2026-12-28T00:00:00+00:00",
        sample_rate=sr,
        total_num_samples=n,
        total_duration_sec=0.5,
        tracks=[
            StemTrackInfo(id="click", name="Click", filename="click.wav", category="guide", color="#f59e0b"),
            StemTrackInfo(id="drums", name="Bateria", filename="drums.wav", category="stem", color="#ef4444"),
            StemTrackInfo(id="guitar", name="Guitarra", filename="guitar.wav", category="stem", color="#10b981"),
        ],
    )
    out_dir = tmp_path / "out"
    exp_path, files = export_project_multitrack(
        pdir,
        proj,
        ExportRequest(
            output_dir=str(out_dir),
            sample_rate=sr,
            bit_depth=24,
            include_tracks=["click", "drums", "guitar"],
            include_combined_guide=False,
            include_vs_mix=True,
            track_mono={"drums": True, "click": True},
            track_pans={"drums": 0.0, "guitar": -1.0, "click": 1.0},
            as_zip=False,
        ),
    )
    assert "04_Bateria.wav" in files
    assert "06_Guitarra.wav" in files
    assert "10_VS_Mix_Sem_Click.wav" in files

    # Centered mono stem is written as 1-channel WAV with exact (L+R)*0.5 amplitude
    drums_info = sf.info(str(exp_path / "04_Bateria.wav"))
    assert drums_info.channels == 1
    drums_data, _ = sf.read(str(exp_path / "04_Bateria.wav"), dtype="float32")
    assert abs(float(np.mean(drums_data)) - 0.4) < 0.01

    # Guide track ignores track_mono / track_pans
    click_info = sf.info(str(exp_path / "01_Click.wav"))
    assert click_info.channels == 2
    click_data, _ = load_audio_stereo(exp_path / "01_Click.wav", sr=sr)
    assert abs(float(np.mean(click_data[0])) - 0.25) < 0.01
    assert abs(float(np.mean(click_data[1])) - 0.25) < 0.01

    # Hard-left guitar matches computePanMatrix(-1, false): L = 0.5*0.4 + 0.5*0.2 = 0.3, R = 0.0
    gtr_data, _ = load_audio_stereo(exp_path / "06_Guitarra.wav", sr=sr)
    assert abs(float(np.mean(gtr_data[0])) - 0.3) < 0.01
    assert abs(float(np.mean(gtr_data[1])) - 0.0) < 0.01

    # VS Mix equals sum of folded drums (0.4 L/R) + panned guitar (0.3 L / 0.0 R)
    mix_data, _ = load_audio_stereo(exp_path / "10_VS_Mix_Sem_Click.wav", sr=sr)
    assert abs(float(np.mean(mix_data[0])) - 0.7) < 0.01
    assert abs(float(np.mean(mix_data[1])) - 0.4) < 0.01


def test_exporter_global_trim_db_pre_limiter_and_stem_ceiling(tmp_path: Path):
    from maestro_engine.dsp_models import MasterChainSettings

    sr = 44100
    n = sr // 2
    pdir = tmp_path / "proj"
    tdir = pdir / "tracks"
    tdir.mkdir(parents=True)

    t = np.arange(n, dtype=np.float32) / sr
    sine = (0.5 * np.sin(2.0 * np.pi * 440.0 * t)).astype(np.float32)
    # Apply short 10ms fade-in to avoid cold-start step transient before limiter lookahead fills
    fade_n = max(2, int(0.01 * sr))
    sine[:fade_n] *= np.linspace(0.0, 1.0, fade_n, dtype=np.float32)
    drums = np.stack([sine, sine], axis=0)
    save_audio_wav(tdir / "drums.wav", drums, sr=sr, bit_depth=24, peak_limit=False)

    proj = ProjectMap(
        project_id="vs_trim",
        title="TrimCeilingTest",
        source_filename="a.wav",
        created_at="2026-12-28T00:00:00+00:00",
        sample_rate=sr,
        total_num_samples=n,
        total_duration_sec=0.5,
        tracks=[
            StemTrackInfo(id="drums", name="Bateria", filename="drums.wav", category="stem", color="#ef4444"),
        ],
    )
    out_dir = tmp_path / "out"
    exp_path, _ = export_project_multitrack(
        pdir,
        proj,
        ExportRequest(
            output_dir=str(out_dir),
            sample_rate=sr,
            bit_depth=24,
            include_tracks=["drums"],
            include_combined_guide=False,
            include_vs_mix=True,
            global_trim_db=12.0,
            show_master_chain=MasterChainSettings(enabled=True, limiter_ceiling_dbtp=-1.0),
            as_zip=False,
        ),
    )
    # Stem headroom enforced at <= 0.966 despite +12 dB global_trim_db
    stem_out, _ = load_audio_stereo(exp_path / "04_Bateria.wav", sr=sr)
    assert float(np.max(np.abs(stem_out))) <= 0.968
    # Master bus owns true-peak ceiling (-1.0 dBTP ~ 0.891) because global_trim_scale is pre-limiter
    mix_out, _ = load_audio_stereo(exp_path / "10_VS_Mix_Sem_Click.wav", sr=sr)
    assert float(np.max(np.abs(mix_out))) <= 0.92
    # Steady-state peak must sit at or below the -1.0 dBTP limiter ceiling
    assert float(np.max(np.abs(mix_out[:, 1000:]))) <= 0.90


def test_exporter_zip_cleans_staging_dir(tmp_path: Path):
    sr = 44100
    n = sr // 4
    pdir = tmp_path / "proj"
    tdir = pdir / "tracks"
    tdir.mkdir(parents=True)
    save_audio_wav(tdir / "drums.wav", np.full((2, n), 0.2, dtype=np.float32), sr=sr, bit_depth=24, peak_limit=False)
    proj = ProjectMap(
        project_id="vs_zip",
        title="ZipClean",
        source_filename="a.wav",
        created_at="2026-12-28T00:00:00+00:00",
        sample_rate=sr,
        total_num_samples=n,
        total_duration_sec=0.25,
        tracks=[StemTrackInfo(id="drums", name="Bateria", filename="drums.wav", category="stem", color="#ef4444")],
    )
    zip_path, _ = export_project_multitrack(
        pdir,
        proj,
        ExportRequest(sample_rate=sr, bit_depth=24, include_tracks=["drums"], include_combined_guide=False, as_zip=True),
    )
    assert zip_path.exists() and zip_path.suffix == ".zip"
    assert not (pdir / "exports" / "ZipClean_VS").exists()
