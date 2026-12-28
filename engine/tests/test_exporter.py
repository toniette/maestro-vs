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
