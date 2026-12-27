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

    # Verify all 8 tracks generated with identical duration
    track_ids = [t.id for t in project.tracks]
    assert track_ids == ["click", "regencia", "drums", "bass", "guitar", "piano", "vocals", "other"]
    durations = [t.duration_sec for t in project.tracks]
    assert max(durations) - min(durations) < 0.01, f"Durações desalinhadas: {durations}"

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
