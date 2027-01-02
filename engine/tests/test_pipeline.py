from __future__ import annotations

from pathlib import Path

import soundfile as sf

from maestro_engine.demo_generator import generate_demo_song
from maestro_engine.exporter import export_project_multitrack
from maestro_engine.models import (
    ClickSettings,
    ExportRequest,
    ProcessingConfig,
    RegenciaSettings,
    SeparationEngine,
)
from maestro_engine.pipeline import (
    rerender_guides_only,
    rerender_regions_and_quantization,
    run_full_pipeline,
)


def test_end_to_end_demo_pipeline(tmp_path: Path):
    demo_wav = tmp_path / "demo.wav"
    generate_demo_song(demo_wav, sr=44100)
    assert demo_wav.exists()

    config = ProcessingConfig(
        separation_engine=SeparationEngine.FAST_DSP,
        sample_rate=44100,
        tempo_change_sensitivity=0.65,
        click=ClickSettings(count_in_bars=1),
        regencia=RegenciaSettings(voice="offline-espeak-pt-br"),
    )

    project = run_full_pipeline(
        source_audio_path=demo_wav,
        title="Teste Demo Multi-BPM",
        config=config,
        base_dir=tmp_path / "projects",
    )

    # Verify multi-region tempo detection & quantization
    assert len(project.regions) >= 2, f"Esperava múltiplas regiões de andamento, obteve {project.regions}"
    assert project.total_bars >= 20
    assert project.count_in_duration_sec > 1.5

    # Verify all 8 tracks generated with exact 0-sample length parity
    track_ids = [t.id for t in project.tracks]
    assert track_ids == ["click", "regencia", "drums", "bass", "guitar", "piano", "vocals", "other"]
    durations = [t.duration_sec for t in project.tracks]
    assert max(durations) - min(durations) < 0.01, f"Durações desalinhadas: {durations}"
    studio_tracks_dir = tmp_path / "projects" / project.project_id / "tracks"
    studio_frames = {t.filename: sf.info(str(studio_tracks_dir / t.filename)).frames for t in project.tracks}
    assert len(set(studio_frames.values())) == 1, f"Faixas do estúdio com samples divergentes: {studio_frames}"

    # Verify rich Portuguese regência cues detected (structure + musical events)
    cue_labels = [c.display_label for c in project.cues]
    assert len(project.cues) >= 5, f"Poucos cues detectados: {cue_labels}"
    categories = {c.category.value for c in project.cues}
    assert "estrutura" in categories

    # Verify re-quantization when user edits BPM of region 1
    edited_regions = [r.model_copy() for r in project.regions]
    edited_regions[0].target_bpm = 100.0
    updated = rerender_regions_and_quantization(
        project_id=project.project_id,
        new_regions=edited_regions,
        base_dir=tmp_path / "projects",
    )
    assert updated.regions[0].target_bpm == 100.0

    # Verify fast guide re-render
    updated2 = rerender_guides_only(
        project_id=project.project_id,
        cues=updated.cues,
        base_dir=tmp_path / "projects",
    )
    assert len(updated2.cues) == len(updated.cues)

    # Verify Multitrack WAV Export to folder
    export_dir = tmp_path / "export_out"
    out_path, files = export_project_multitrack(
        project_dir=tmp_path / "projects" / project.project_id,
        project_map=updated2,
        request=ExportRequest(output_dir=str(export_dir), as_zip=False, bit_depth=24),
    )
    assert out_path == export_dir
    assert "01_Click.wav" in files
    assert "02_Regencia.wav" in files
    assert "04_Bateria.wav" in files
    assert "10_VS_Mix_Sem_Click.wav" in files
    assert "mapa_vs.json" in files

    # Confirm all exported WAVs have exact identical frame count!
    wav_lengths = set()
    for f in files:
        if f.endswith(".wav"):
            info = sf.info(str(export_dir / f))
            wav_lengths.add(info.frames)
            assert info.samplerate == 44100
    assert len(wav_lengths) == 1, f"WAVs exportados com comprimentos diferentes: {wav_lengths}"


def test_health_endpoint_reports_tts_capabilities():
    from fastapi.testclient import TestClient
    from maestro_engine.server import app

    client = TestClient(app)
    resp = client.get("/api/health")
    assert resp.status_code == 200
    data = resp.json()
    assert "edge_tts_available" in data
    assert "espeak_available" in data
    offline_voices = [v for v in data["voices"] if v["id"] == "offline-espeak-pt-br"]
    assert len(offline_voices) == 1
    assert offline_voices[0]["available"] == data["espeak_available"]


def test_rubberband_warp_uses_cli_without_fallback(monkeypatch):
    import shutil
    import numpy as np
    import pytest
    from maestro_engine import tempo_quantizer

    if shutil.which("rubberband") is None:
        pytest.skip("rubberband binary not available")

    def _fail_fallback(*args, **kwargs):
        raise AssertionError("Should not fall back to librosa when rubberband is available")

    monkeypatch.setattr(tempo_quantizer, "_warp_audio_librosa_fallback", _fail_fallback)

    sr = 44100
    t = np.linspace(0.0, 1.0, sr, endpoint=False, dtype=np.float32)
    wave = 0.25 * np.sin(2.0 * np.pi * 440.0 * t)
    stereo = np.stack([wave, wave], axis=0)

    warped = tempo_quantizer._warp_audio_rubberband(
        stereo,
        sr=sr,
        timemap_pairs=[(0, 0), (22050, 20000), (44100, 40000)],
        is_percussive=True,
    )
    assert warped.shape == (2, 40000)


def test_regencia_falls_back_from_invalid_voice_to_neural(tmp_path: Path, monkeypatch):
    import numpy as np
    from maestro_engine import regencia_generator as rg
    from maestro_engine.audio_io import save_audio_wav

    called_voices = []

    def _fake_edge_tts(text: str, voice: str, rate: str, out_wav: Path, sr: int) -> bool:
        called_voices.append(voice)
        if voice == "pt-BR-AntonioNeural":
            t = np.linspace(0.0, 0.45, int(sr * 0.45), endpoint=False, dtype=np.float32)
            # Distinct non-660Hz voice-like waveform
            wave = (0.35 * np.sin(2.0 * np.pi * 220.0 * t) + 0.15 * np.sin(2.0 * np.pi * 440.0 * t)).astype(np.float32)
            save_audio_wav(out_wav, np.stack([wave, wave], axis=0), sr=sr, bit_depth=16)
            return True
        return False

    monkeypatch.setattr(rg, "_synth_edge_tts_to_wav", _fake_edge_tts)
    rg._POLISHED_CLIP_CACHE.clear()

    clip = rg.synthesize_cue_phrase(
        text="Refrão",
        voice="pt-BR-FabioNeural",
        rate="+12%",
        sr=44100,
        cache_dir=tmp_path / "tts_cache",
    )
    assert called_voices == ["pt-BR-AntonioNeural"]
    assert len(clip) > int(44100 * 0.30)  # Longer than 0.16s beep fallback
    assert any((tmp_path / "tts_cache").glob("cue_*.wav"))


def test_constant_87bpm_syncopated_groove_stays_single_region():
    import numpy as np
    from maestro_engine.tempo_quantizer import analyze_tempo_regions

    sr = 44100
    bpm = 87.0
    beat_dur = 60.0 / bpm
    duration_sec = 36.0
    n_samples = int(duration_sec * sr)

    drums = np.zeros((2, n_samples), dtype=np.float32)
    bass = np.zeros((2, n_samples), dtype=np.float32)

    def add_kick(idx: int, amp: float = 0.8):
        dur = int(0.14 * sr)
        if idx < 0 or idx >= n_samples:
            return
        t = np.arange(min(dur, n_samples - idx)) / sr
        f = 135.0 * np.exp(-t * 28.0) + 48.0
        w = (np.sin(2.0 * np.pi * np.cumsum(f) / sr) * np.exp(-t * 15.0) * amp).astype(np.float32)
        drums[:, idx : idx + len(w)] += w

    def add_click(idx: int, amp: float = 0.45):
        dur = int(0.05 * sr)
        if idx < 0 or idx >= n_samples:
            return
        t = np.arange(min(dur, n_samples - idx)) / sr
        w = (np.sin(2.0 * np.pi * 1200.0 * t) * np.exp(-t * 60.0) * amp).astype(np.float32)
        drums[:, idx : idx + len(w)] += w

    # 87 BPM 4/4 groove with dotted-eighth (0.75 beat => 116 BPM alias!) syncopated hits
    total_beats = int(duration_sec / beat_dur)
    for b in range(total_beats):
        t_b = b * beat_dur
        beat_in_bar = b % 4
        add_kick(int(t_b * sr), amp=0.95 if beat_in_bar == 0 else 0.72)
        # Strong dotted-eighth syncopation on every 0.75 beat inside the bar
        if beat_in_bar in (0, 2):
            add_click(int((t_b + 0.75 * beat_dur) * sr), amp=0.6)
            add_click(int((t_b + 1.50 * beat_dur) * sr), amp=0.55)
        if beat_in_bar in (1, 3):
            add_click(int(t_b * sr), amp=0.4)

    res = analyze_tempo_regions(
        stems={"drums": drums, "bass": bass},
        full_audio=drums,
        sr=sr,
        count_in_bars=1,
        tempo_change_sensitivity=0.6,
    )
    assert len(res.regions) == 1, f"Expected 1 steady region, got {res.regions}"
    assert 86.0 <= res.regions[0].target_bpm <= 88.0, f"Expected ~87 BPM, got {res.regions[0].target_bpm}"


def test_migrate_project_map_normalizes_legacy_track_names():
    from maestro_engine.models import migrate_project_map

    legacy = {
        "schema_version": 3,
        "tracks": [
            {"id": "regencia", "name": "Regência (Voz Guia)"},
            {"id": "other", "name": "Synths / Metais / Outros"},
            {"id": "drums", "name": "Bateria"},
        ],
    }
    migrated = migrate_project_map(legacy)
    assert migrated["tracks"][0]["name"] == "Regência"
    assert migrated["tracks"][1]["name"] == "Outros"
    assert migrated["tracks"][2]["name"] == "Bateria"
    # Does not mutate input dict
    assert legacy["tracks"][0]["name"] == "Regência (Voz Guia)"
    assert legacy["tracks"][1]["name"] == "Synths / Metais / Outros"
    # Idempotent
    assert migrate_project_map(migrated)["tracks"] == migrated["tracks"]


def test_required_disk_skips_local_model_gate_for_remote_only(monkeypatch):
    from maestro_engine import pipeline
    from maestro_engine.models import SeparationEngine
    from maestro_engine.separation import reset_cloud_runtime_registry

    monkeypatch.setattr(pipeline, "is_audio_separator_available", lambda: False)
    monkeypatch.setattr(pipeline, "is_engine_cached", lambda _: False)
    reg = reset_cloud_runtime_registry()
    try:
        req_local, _ = pipeline._required_free_disk_bytes(SeparationEngine.BS_ROFORMER_CASCADE)
        assert req_local == pipeline.MIN_FREE_DISK_UNCACHED_NEURAL_BYTES

        reg.register_remote(remote_backend=object())
        req_remote, _ = pipeline._required_free_disk_bytes(SeparationEngine.BS_ROFORMER_CASCADE)
        assert req_remote == pipeline.MIN_FREE_DISK_BYTES
    finally:
        reset_cloud_runtime_registry()


def test_pipeline_propagates_remote_stage_timings(tmp_path: Path, monkeypatch):
    import numpy as np
    import soundfile as sf
    from maestro_engine import pipeline
    from maestro_engine.models import ProcessingConfig, SeparationEngine
    from maestro_engine.separation import SeparationResult
    from maestro_engine.stems_catalog import CANONICAL_STEMS

    sr = 44100
    n = sr * 2
    audio = np.zeros((n, 2), dtype=np.float32)
    src = tmp_path / "song.wav"
    sf.write(src, audio, sr)

    fake_res = SeparationResult(
        stems={k: np.zeros((2, n), dtype=np.float32) for k in CANONICAL_STEMS},
        engine_used=SeparationEngine.BS_ROFORMER_CASCADE.value,
        backend_id="colab_gpu",
        models_used=["m1"],
        device="colab_t4",
        residual_policy="harmonic_bed_3stage_ft",
        harmonic_bed_snr_db=40.0,
        alignment_lag_samples=0,
        separate_sec=1.2,
        stage_timings_sec={
            "drive_upload": 0.4,
            "colab_infer": 0.6,
            "drive_download": 0.2,
        },
        race_log_meta={"winner": "remote", "local_spawned": False},
    )
    monkeypatch.setattr(pipeline, "separate_stems_with_result", lambda **kw: fake_res)
    monkeypatch.setattr(pipeline, "_required_free_disk_bytes", lambda _: (1024, "1 KiB"))

    proj = pipeline.run_full_pipeline(
        source_audio_path=src,
        title="Remote Timings",
        config=ProcessingConfig(separation_engine=SeparationEngine.BS_ROFORMER_CASCADE),
        project_id="vs_remote_test",
        base_dir=tmp_path / "projects",
    )
    assert proj.schema_version == 5
    assert proj.processing_telemetry is not None
    assert proj.processing_telemetry.backend_id == "colab_gpu"
    assert proj.processing_telemetry.stage_timings_sec["drive_upload"] == 0.4
    assert proj.processing_telemetry.stage_timings_sec["colab_infer"] == 0.6
    assert proj.processing_telemetry.stage_timings_sec["drive_download"] == 0.2

