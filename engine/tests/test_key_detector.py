from __future__ import annotations

import numpy as np
import pytest
from fastapi.testclient import TestClient

import maestro_engine.server as server_mod
from maestro_engine.audio_io import save_audio_wav
from maestro_engine.key_detector import ALL_CANONICAL_KEYS, detect_key_from_mono
from maestro_engine.models import ProjectMap, StemTrackInfo, migrate_project_map
from maestro_engine.pipeline import save_project_map

FRONTEND_MUSICAL_KEY_OPTIONS = {
    "C", "C#", "Db", "D", "Eb", "E", "F", "F#", "Gb", "G", "Ab", "A", "Bb", "B",
    "Cm", "C#m", "Dm", "Ebm", "Em", "Fm", "F#m", "Gm", "G#m", "Am", "Bbm", "Bm",
}


def _synth_triad(root_hz: float, is_minor: bool, dur_sec: float, sr: int = 22050) -> np.ndarray:
    t = np.arange(int(dur_sec * sr), dtype=np.float32) / sr
    ratios = [1.0, 2 ** (3 / 12) if is_minor else 2 ** (4 / 12), 2 ** (7 / 12)]
    sig = np.zeros_like(t)
    for r in ratios:
        f = root_hz * r
        sig += 0.30 * np.sin(2 * np.pi * f * t) + 0.10 * np.sin(2 * np.pi * 2 * f * t)
    # Also add bass octave tonic + fifth progression feel
    sig += 0.25 * np.sin(2 * np.pi * (root_hz * 0.5) * t)
    return (sig * 0.5).astype(np.float32)


def test_canonical_keys_are_strict_subset_of_frontend_options():
    assert len(ALL_CANONICAL_KEYS) == 24
    assert set(ALL_CANONICAL_KEYS).issubset(FRONTEND_MUSICAL_KEY_OPTIONS)


def test_detect_steady_major_minor_and_detuned_30_cents():
    sr = 22050
    g_maj = _synth_triad(196.00, False, 18.0, sr)
    res_g = detect_key_from_mono(g_maj, sr)
    assert res_g.key == "G"
    assert res_g.modulation_detected is False

    a_min = _synth_triad(220.00, True, 18.0, sr)
    res_am = detect_key_from_mono(a_min, sr)
    assert res_am.key == "Am"

    # Detuned +30 cents sharp
    g_sharp_30c = _synth_triad(196.00 * (2 ** (0.30 / 12.0)), False, 18.0, sr)
    res_det = detect_key_from_mono(g_sharp_30c, sr)
    assert res_det.key == "G"


def test_detect_modulation_adopts_first_stable_key_and_skips_noise_intro():
    sr = 22050
    rng = np.random.default_rng(7)
    noise_intro = (rng.standard_normal(int(4.0 * sr)) * 0.002).astype(np.float32)
    part_g = _synth_triad(196.00, False, 24.0, sr)
    part_a = _synth_triad(220.00, False, 24.0, sr)
    mix = np.concatenate([noise_intro, part_g, part_a])
    res = detect_key_from_mono(mix, sr)
    assert res.key == "G"
    assert res.modulation_detected is True


def test_detect_silence_and_zero_energy_are_nan_safe():
    res_sil = detect_key_from_mono(np.zeros(22050 * 4, dtype=np.float32), 22050)
    assert res_sil.key in ALL_CANONICAL_KEYS
    assert res_sil.confidence == 0.0
    assert res_sil.low_confidence is True


def test_migration_marks_legacy_manual_keys_and_preserves_unset():
    legacy_with_key = migrate_project_map({
        "schema_version": 5,
        "project_id": "vs_leg1",
        "title": "Leg1",
        "source_filename": "a.wav",
        "created_at": "2026-12-28T00:00:00+00:00",
        "musical_key": "E",
        "regions": [{"id": "r1", "name": "-", "start_bar": 1, "end_bar": 5, "original_bpm": 120.0, "target_bpm": 120.0}],
    })
    assert legacy_with_key["musical_key_source"] == "manual"
    assert legacy_with_key["regions"][0]["click_multiplier"] == 1.0

    legacy_unset = migrate_project_map({
        "schema_version": 5,
        "project_id": "vs_leg2",
        "title": "Leg2",
        "source_filename": "a.wav",
        "created_at": "2026-12-28T00:00:00+00:00",
        "musical_key": None,
    })
    assert legacy_unset["musical_key_source"] is None


def test_analyze_key_api_manual_protection_409_and_422(tmp_path, monkeypatch):
    monkeypatch.setattr(server_mod, "PROJECTS_BASE_DIR", tmp_path)
    sr = 22050
    sig = _synth_triad(196.00, False, 14.0, sr)
    stereo = np.stack([sig, sig], axis=0)

    pdir = tmp_path / "vs_k1"
    tdir = pdir / "tracks"
    tdir.mkdir(parents=True)
    save_audio_wav(tdir / "piano.wav", stereo, sr=sr, bit_depth=24, peak_limit=False)
    proj = ProjectMap(
        project_id="vs_k1",
        title="Key API",
        source_filename="a.wav",
        created_at="2026-12-28T00:00:00+00:00",
        sample_rate=sr,
        total_num_samples=len(sig),
        total_duration_sec=14.0,
        tracks=[StemTrackInfo(id="piano", name="Teclado", filename="piano.wav", category="stem", color="#3b82f6")],
    )
    save_project_map(proj, base_dir=tmp_path)

    # Empty project with no WAVs (metadata-only backup simulation)
    proj_empty = ProjectMap(
        project_id="vs_empty",
        title="Empty",
        source_filename="a.wav",
        created_at="2026-12-28T00:00:00+00:00",
        sample_rate=sr,
        tracks=[],
    )
    save_project_map(proj_empty, base_dir=tmp_path)

    client = TestClient(server_mod.app)

    # 422 on missing audio
    assert client.post("/api/projects/vs_empty/analyze-key").status_code == 422

    # 409 during active playback lease
    server_mod.JOB_QUEUE.playback_guard.update_lease("k_client", True, "playing")
    try:
        assert client.post("/api/projects/vs_k1/analyze-key").status_code == 409
    finally:
        server_mod.JOB_QUEUE.playback_guard.update_lease("k_client", False, "idle")

    # Auto-detect populates G / auto
    r_auto = client.post("/api/projects/vs_k1/analyze-key", json={"force": False})
    assert r_auto.status_code == 200
    assert r_auto.json()["musical_key"] == "G"
    assert r_auto.json()["musical_key_source"] == "auto"

    # Manual clear sets musical_key_source="manual"
    r_clear = client.put("/api/projects/vs_k1/key", json={"musical_key": None})
    assert r_clear.status_code == 200
    assert r_clear.json()["musical_key"] is None
    assert r_clear.json()["musical_key_source"] == "manual"

    # Non-forced re-detect must NOT overwrite manual clear
    r_skip = client.post("/api/projects/vs_k1/analyze-key", json={"force": False})
    assert r_skip.status_code == 200
    assert r_skip.json()["musical_key"] is None
    assert r_skip.json()["musical_key_source"] == "manual"

    # Forced explicit "Detectar tom" updates back to G / auto
    r_force = client.post("/api/projects/vs_k1/analyze-key", json={"force": True})
    assert r_force.status_code == 200
    assert r_force.json()["musical_key"] == "G"
    assert r_force.json()["musical_key_source"] == "auto"
