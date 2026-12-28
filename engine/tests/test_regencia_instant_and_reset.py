from __future__ import annotations

import hashlib
import os
import time
from pathlib import Path
from unittest.mock import patch

import numpy as np
from fastapi.testclient import TestClient

import maestro_engine.pipeline as pipeline_mod
import maestro_engine.regencia_generator as reg_gen
import maestro_engine.server as server_mod
from maestro_engine.audio_io import save_audio_wav
from maestro_engine.models import (
    ClickSettings,
    CueCategory,
    CueEvent,
    ProcessingConfig,
    ProcessingTelemetry,
    ProjectMap,
    RegenciaSettings,
    StemTrackInfo,
    TempoRegion,
)


def _make_dummy_project(base_dir: Path, project_id: str = "vs_test_reg", sr: int = 22050, linked_gain: float = 0.5) -> ProjectMap:
    pdir = base_dir / project_id
    tracks_dir = pdir / "tracks"
    tracks_dir.mkdir(parents=True, exist_ok=True)
    total_samples = sr * 8  # 8s project
    t = np.linspace(0.0, 8.0, total_samples, endpoint=False, dtype=np.float32)

    tracks = []
    for tid in ("drums", "bass", "guitar", "piano", "vocals", "other", "click", "regencia"):
        arr = (0.2 * np.sin(2.0 * np.pi * 220.0 * t)).astype(np.float32) if tid == "drums" else np.zeros(total_samples, dtype=np.float32)
        stereo = np.stack([arr * linked_gain, arr * linked_gain], axis=0)
        wav_path = tracks_dir / f"{tid}.wav"
        save_audio_wav(wav_path, stereo, sr=sr, bit_depth=24, peak_limit=True)
        tracks.append(
            StemTrackInfo(
                id=tid,
                name=tid.title(),
                category="guide" if tid in ("click", "regencia") else "stem",
                color="#38bdf8",
                filename=f"{tid}.wav",
                duration_sec=8.0,
                default_volume=0.85,
                default_pan=0.0,
                muted=False,
                peaks=[0.1] * 16,
            )
        )

    reg = TempoRegion(
        id="reg_1",
        name="Minha Intro Custom",
        start_bar=1,
        end_bar=5,
        start_time_orig=0.0,
        end_time_orig=8.0,
        start_time_quant=0.0,
        end_time_quant=8.0,
        original_bpm=120.0,
        target_bpm=120.0,
        time_signature_num=4,
        time_signature_den=4,
        color="#d97706",
    )
    cue = CueEvent(
        id="cue_1",
        text="Intro",
        display_label="Intro",
        category=CueCategory.STRUCTURE,
        event_bar=1,
        event_beat=1.0,
        lead_beats=2.0,
        time_quant=0.0,
        speak_time_quant=0.0,
        enabled=True,
        auto_detected=False,
        confidence=1.0,
    )
    proj = ProjectMap(
        project_id=project_id,
        title="Musica Teste",
        source_filename="teste.mp3",
        created_at="2026-12-27T00:00:00+00:00",
        sample_rate=sr,
        total_bars=4,
        total_duration_sec=8.0,
        total_num_samples=total_samples,
        count_in_bars=0,
        lead_in_bars=0,
        count_in_duration_sec=0.0,
        average_bpm=120.0,
        beat_times_orig=[i * 0.5 for i in range(16)],
        beat_times_quant=[i * 0.5 for i in range(16)],
        bar_start_times_quant=[0.0, 2.0, 4.0, 6.0],
        regions=[reg],
        cues=[cue],
        bpm_curve=[],
        tracks=tracks,
        config=ProcessingConfig(
            click=ClickSettings(count_in_bars=0),
            regencia=RegenciaSettings(voice="pt-BR-FranciscaNeural", include_count_in=False),
        ),
        processing_telemetry=ProcessingTelemetry(linked_gain_scale=linked_gain),
    )
    pipeline_mod.save_project_map(proj, base_dir=base_dir)
    return proj


def test_voice_cache_does_not_collide_between_antonio_and_francisca(tmp_path: Path):
    reg_gen.clear_polished_clip_cache()
    sr = 22050

    def _cache_wav(voice: str, rate: str, text: str) -> Path:
        key = f"{voice}|{rate}|{sr}|{text.strip().lower()}"
        h = hashlib.sha1(key.encode("utf-8")).hexdigest()[:16]
        return tmp_path / f"cue_{h}.wav"

    # Seed Antonio on disk with a 440 Hz tone
    t = np.linspace(0.0, 0.3, int(sr * 0.3), endpoint=False, dtype=np.float32)
    antonio_wav = _cache_wav("pt-BR-AntonioNeural", "+0%", "Refrão")
    save_audio_wav(antonio_wav, np.stack([0.5 * np.sin(2 * np.pi * 440 * t)] * 2, axis=0), sr=sr)

    synth_calls = []

    def _fake_synth(text: str, voice: str, rate: str, out_wav: Path, out_sr: int) -> bool:
        synth_calls.append(voice)
        tone = 0.5 * np.sin(2 * np.pi * 880 * t)
        save_audio_wav(out_wav, np.stack([tone, tone], axis=0), sr=out_sr)
        return True

    with patch.object(reg_gen, "_synth_edge_tts_to_wav", side_effect=_fake_synth):
        audio1, eng1, _ = reg_gen.synthesize_cue_phrase_with_meta(
            "Refrão", "pt-BR-FranciscaNeural", "+0%", sr, cache_dir=tmp_path
        )
        # Second call must hit in-memory LRU without re-synthesizing or reading disk again
        with patch.object(reg_gen, "load_audio_stereo", side_effect=AssertionError("Should hit LRU")):
            audio2, eng2, _ = reg_gen.synthesize_cue_phrase_with_meta(
                "Refrão", "pt-BR-FranciscaNeural", "+0%", sr, cache_dir=tmp_path
            )

    assert synth_calls == ["pt-BR-FranciscaNeural"]
    assert eng1 == "edge-tts"
    assert eng2 == "edge-tts"
    assert np.allclose(audio1, audio2)


def test_rerender_guides_only_skips_click_and_tolerates_rounding(tmp_path: Path):
    proj = _make_dummy_project(tmp_path, project_id="vs_skip_click", sr=22050)
    # Inject a 2-sample rounding offset into count_in_duration_sec
    proj.count_in_duration_sec = 0.0001  # ~2.2 samples at 22050 Hz
    pipeline_mod.save_project_map(proj, base_dir=tmp_path)

    click_path = tmp_path / "vs_skip_click" / "tracks" / "click.wav"
    orig_click_bytes = click_path.read_bytes()
    old_mtime = time.time() - 10
    os.utime(click_path, (old_mtime, old_mtime))

    fake_clip = np.zeros(2205, dtype=np.float32)
    with patch.object(reg_gen, "synthesize_cue_phrase_with_meta", return_value=(fake_clip, "edge-tts", 0.1)):
        with patch.object(
            pipeline_mod,
            "rerender_regions_and_quantization",
            side_effect=AssertionError("Must not escalate to RubberBand on ±2-sample rounding"),
        ):
            updated = pipeline_mod.rerender_guides_only(
                project_id="vs_skip_click",
                cues=proj.cues,
                base_dir=tmp_path,
            )

    assert updated.project_id == "vs_skip_click"
    assert click_path.read_bytes() == orig_click_bytes
    assert abs(click_path.stat().st_mtime - old_mtime) < 0.01


def test_reset_cues_preserves_region_names_undoes_gain_scale_and_skips_click(tmp_path: Path):
    proj = _make_dummy_project(tmp_path, project_id="vs_reset_ok", sr=22050, linked_gain=0.25)
    click_path = tmp_path / "vs_reset_ok" / "tracks" / "click.wav"
    reg_path = tmp_path / "vs_reset_ok" / "tracks" / "regencia.wav"
    orig_click_bytes = click_path.read_bytes()
    old_mtime = time.time() - 10
    os.utime(click_path, (old_mtime, old_mtime))

    observed_drums_peak = {}

    def _fake_analyze(quantized_stems, regions, **_kwargs):
        observed_drums_peak["val"] = float(np.max(np.abs(quantized_stems["drums"])))
        # Simulate analyze_structure_and_cues mutating region name in place
        regions[0].name = "OVERWRITTEN_BY_ANALYZER"
        return [
            CueEvent(
                id="cue_auto",
                text="Refrão",
                display_label="Refrão",
                category=CueCategory.STRUCTURE,
                event_bar=2,
                event_beat=1.0,
                lead_beats=2.0,
                time_quant=2.0,
                speak_time_quant=1.0,
                enabled=True,
                auto_detected=True,
                confidence=0.95,
            )
        ]

    fake_clip = np.ones(1100, dtype=np.float32) * 0.2
    with patch.object(pipeline_mod, "analyze_structure_and_cues", side_effect=_fake_analyze):
        with patch.object(reg_gen, "synthesize_cue_phrase_with_meta", return_value=(fake_clip, "edge-tts", 0.05)):
            updated = pipeline_mod.reset_cues_from_current_regions(
                project_id="vs_reset_ok",
                base_dir=tmp_path,
            )

    assert updated.regions[0].name == "Minha Intro Custom"
    assert updated.config.regencia.voice == "pt-BR-FranciscaNeural"
    assert len(updated.cues) == 1 and updated.cues[0].text == "Refrão"
    # Saved drums peak was 0.2 * 0.25 = 0.05; after dividing out linked_gain_scale=0.25 peak should be ~0.2
    assert 0.18 <= observed_drums_peak["val"] <= 0.22
    assert click_path.read_bytes() == orig_click_bytes
    assert abs(click_path.stat().st_mtime - old_mtime) < 0.01
    assert reg_path.exists() and reg_path.stat().st_size > 100


def test_api_reset_cues_endpoint_status_codes(tmp_path: Path):
    _make_dummy_project(tmp_path, project_id="vs_api_reset", sr=22050)
    client = TestClient(server_mod.app)

    fake_clip = np.zeros(1100, dtype=np.float32)
    with patch.object(server_mod, "PROJECTS_BASE_DIR", tmp_path):
        with patch.object(reg_gen, "synthesize_cue_phrase_with_meta", return_value=(fake_clip, "edge-tts", 0.05)):
            # 404 on unknown project
            r404 = client.post("/api/projects/does_not_exist/cues/reset")
            assert r404.status_code == 404

            # 200 on valid project with empty body
            r200 = client.post("/api/projects/vs_api_reset/cues/reset")
            assert r200.status_code == 200
            data = r200.json()
            assert data["project_id"] == "vs_api_reset"
            assert data["regions"][0]["name"] == "Minha Intro Custom"

            # 409 when project is busy in background job queue
            with patch.object(
                server_mod.JOB_QUEUE,
                "ensure_project_not_busy",
                side_effect=server_mod.ProjectBusyError("Projeto ocupado"),
            ):
                r409 = client.post("/api/projects/vs_api_reset/cues/reset")
                assert r409.status_code == 409
