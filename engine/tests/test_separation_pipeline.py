from __future__ import annotations

import json
import threading
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

from maestro_engine import audio_io, pipeline, separation_backends, separation_worker, server, tempo_quantizer
from maestro_engine.separation import local_backend
from maestro_engine.models import (
    ClickSettings,
    ProcessingConfig,
    ProjectMap,
    RegenciaSettings,
    SeparationEngine,
    migrate_project_map,
)
from maestro_engine.separation_backends import (
    SeparationCancelledError,
    SeparationError,
    SeparationResult,
)
from maestro_engine.stems_catalog import CANONICAL_STEMS


def _make_harmonic_song(sr: int = 44100, bpm: float = 120.4, duration_sec: float = 28.0) -> np.ndarray:
    n = int(duration_sec * sr)
    t = np.arange(n, dtype=np.float64) / sr
    beat_dur = 60.0 / bpm
    audio = np.zeros((2, n), dtype=np.float32)

    # Steady kick/pulse on every beat
    total_beats = int(duration_sec / beat_dur)
    for b in range(total_beats):
        idx = int(round(b * beat_dur * sr))
        dur = min(int(0.11 * sr), n - idx)
        if dur <= 0:
            continue
        tb = np.arange(dur) / sr
        freq = 140.0 * np.exp(-tb * 30.0) + 48.0
        amp = 0.85 if b % 4 == 0 else 0.6
        kick = (np.sin(2.0 * np.pi * np.cumsum(freq) / sr) * np.exp(-tb * 18.0) * amp).astype(np.float32)
        audio[:, idx : idx + dur] += kick

    # Add gentle continuous chord pad
    pad = (0.08 * np.sin(2.0 * np.pi * 220.0 * t) + 0.06 * np.sin(2.0 * np.pi * 330.0 * t)).astype(np.float32)
    audio[0] += pad
    audio[1] += pad
    return audio


def test_linked_gain_and_float32_preserve_harmonic_bed_snr(tmp_path: Path):
    sr = 44100
    n = sr * 2
    rng = np.random.default_rng(7)
    inst = (0.35 * rng.standard_normal((2, n))).astype(np.float32)
    drums = (0.9 * rng.standard_normal((2, n))).astype(np.float32)  # exceeds 0.966 peak!
    bass = (0.2 * rng.standard_normal((2, n))).astype(np.float32)
    guitar = (0.18 * rng.standard_normal((2, n))).astype(np.float32)
    piano = (0.15 * rng.standard_normal((2, n))).astype(np.float32)
    backing_bed = inst - drums - bass
    other = backing_bed - guitar - piano

    stems = {
        "drums": drums,
        "bass": bass,
        "guitar": guitar,
        "piano": piano,
        "vocals": np.zeros((2, n), dtype=np.float32),
        "other": other,
    }

    # Float32 intermediate save must not clamp drums
    raw_dir = tmp_path / "raw"
    audio_io.save_audio_wav(raw_dir / "drums.wav", drums, sr=sr, bit_depth=32, peak_limit=False)
    loaded_drums, _ = audio_io.load_audio_stereo(raw_dir / "drums.wav", sr=sr)
    assert np.max(np.abs(loaded_drums)) == pytest.approx(np.max(np.abs(drums)), rel=1e-6)

    snr_raw = audio_io.compute_reconstruction_snr_db(backing_bed, guitar + piano + other)
    assert snr_raw >= 110.0

    # Linked gain on PCM_24 preserves exact relative balance across guitar + piano + other
    g, g_db = audio_io.compute_linked_gain(stems, ceiling=0.966, stem_keys=CANONICAL_STEMS)
    assert g < 1.0 and g_db < 0.0

    out_dir = tmp_path / "tracks"
    for k in CANONICAL_STEMS:
        audio_io.save_audio_wav(out_dir / f"{k}.wav", stems[k], sr=sr, bit_depth=24, peak_limit=False, gain_scale=g)

    lg, _ = audio_io.load_audio_stereo(out_dir / "guitar.wav", sr=sr)
    lp, _ = audio_io.load_audio_stereo(out_dir / "piano.wav", sr=sr)
    lo, _ = audio_io.load_audio_stereo(out_dir / "other.wav", sr=sr)
    snr_linked = audio_io.compute_reconstruction_snr_db(backing_bed * g, lg + lp + lo)
    assert snr_linked >= 80.0


def test_alignment_lag_detection_and_correction():
    sr = 44100
    rng = np.random.default_rng(42)
    ref = (0.3 * rng.standard_normal((2, sr * 2))).astype(np.float32)
    delayed = audio_io.shift_audio_samples(ref, -317)  # delay right by 317 samples
    lag = audio_io.measure_alignment_lag(ref, delayed, max_lag_samples=1024)
    assert lag == 317
    aligned = audio_io.shift_audio_samples(delayed, lag)
    snr = audio_io.compute_reconstruction_snr_db(ref[:, 1000:-1000], aligned[:, 1000:-1000])
    assert snr >= 90.0


def test_snap_target_bpm_rule_c():
    cases = [
        (79.92, 80.0),
        (120.4, 120.0),
        (121.4, 120.0),
        (121.5, 120.0),
        (121.6, 122.0),
        (122.0, 122.0),
        (123.4, 123.0),
        (123.5, 125.0),
        (128.1, 128.0),
        (133.9, 135.0),
        (25.0, 40.0),
        (300.0, 240.0),
    ]
    for raw, expected in cases:
        out = tempo_quantizer.snap_target_bpm(raw)
        assert out == expected, f"snap_target_bpm({raw}) -> {out}, expected {expected}"
        assert out.is_integer()


def test_steady_fractional_bpm_preserves_tempo_and_bypasses_rubberband(monkeypatch):
    sr = 44100

    # 1) Steady exact integer BPM (120.0) with exact beats hits bit-exact bypass_identity
    exact_audio = _make_harmonic_song(sr=sr, bpm=120.0, duration_sec=28.0)
    exact_oracle = [i * 0.5 for i in range(56)]
    exact_analysis = tempo_quantizer.analyze_tempo_regions(
        stems={"drums": exact_audio, "bass": np.zeros_like(exact_audio)},
        full_audio=exact_audio,
        sr=sr,
        count_in_bars=1,
        tempo_change_sensitivity=0.6,
        oracle_beats_orig=exact_oracle,
    )
    assert len(exact_analysis.regions) == 1
    assert exact_analysis.regions[0].name == "-"
    assert exact_analysis.regions[0].target_bpm == 120.0

    can_bypass, max_drift_ms = tempo_quantizer.should_bypass_quantization(exact_analysis, sr=sr, max_drift_ms=4.0)
    assert can_bypass is True and max_drift_ms <= 4.0

    def _forbid_rb(*args, **kwargs):
        raise AssertionError("RubberBand must be bypassed on steady exact-BPM track with drift <= 4 ms")

    monkeypatch.setattr(tempo_quantizer, "_warp_audio_rubberband", _forbid_rb)

    stems = {k: exact_audio.copy() for k in CANONICAL_STEMS}
    quantized, report = tempo_quantizer.quantize_stems(stems, exact_analysis, sr=sr, return_report=True)
    assert report.mode == "bypass_identity"
    assert report.max_drift_ms <= 4.0

    # Null test against aligned body after count-in
    origin = int(round(exact_analysis.first_beat_orig_sec * sr))
    count_in = int(round(exact_analysis.count_in_duration_sec * sr))
    body = exact_audio[:, origin:]
    q_body = quantized["drums"][:, count_in : count_in + body.shape[1]]
    n_cmp = min(body.shape[1], q_body.shape[1])
    max_err = float(np.max(np.abs(q_body[:, :n_cmp] - body[:, :n_cmp])))
    assert max_err < 1e-6  # <= -120 dBFS (bit-exact bypass)

    # 2) Steady fractional track (120.4 BPM) snaps target_bpm to 120 (exact integer, 5-BPM rule C)
    frac_audio = _make_harmonic_song(sr=sr, bpm=120.4, duration_sec=28.0)
    frac_analysis = tempo_quantizer.analyze_tempo_regions(
        stems={"drums": frac_audio, "bass": np.zeros_like(frac_audio)},
        full_audio=frac_audio,
        sr=sr,
        count_in_bars=1,
        tempo_change_sensitivity=0.6,
    )
    assert len(frac_analysis.regions) == 1
    assert frac_analysis.regions[0].target_bpm == 120.0
    assert frac_analysis.regions[0].target_bpm.is_integer()
    assert 120.2 <= frac_analysis.regions[0].original_bpm <= 120.6


def test_schema_v1_migration_in_list_and_load(tmp_path: Path):
    proj_dir = tmp_path / "projects" / "vs_legacy"
    proj_dir.mkdir(parents=True)
    legacy = {
        "project_id": "vs_legacy",
        "title": "Legado HTDemucs",
        "source_filename": "song.mp3",
        "created_at": "2026-01-01T00:00:00Z",
        "sample_rate": 44100,
        "count_in_bars": 1,
        "count_in_duration_sec": 2.0,
        "total_bars": 4,
        "total_duration_sec": 10.0,
        "average_bpm": 120.0,
        "separation_engine_used": "htdemucs_6s",
        "config": {"separation_engine": "htdemucs_6s"},
    }
    (proj_dir / "project.json").write_text(json.dumps(legacy), encoding="utf-8")

    migrated = migrate_project_map(legacy)
    assert migrated["schema_version"] == 5
    loaded = pipeline.load_project_map("vs_legacy", base_dir=tmp_path / "projects")
    assert loaded.schema_version == 5
    assert loaded.separation_engine_used == "htdemucs_6s"
    assert loaded.config.trim.enabled is False
    assert loaded.config.regencia.announce_track_name is False
    assert loaded.config.click.stop_before_tail is False
    listed = pipeline.list_projects(base_dir=tmp_path / "projects")
    assert [p.project_id for p in listed] == ["vs_legacy"]


def test_reseparate_atomic_preserves_edits_and_rolls_back_on_error(tmp_path: Path, monkeypatch):
    sr = 44100
    song = _make_harmonic_song(sr=sr, bpm=120.0, duration_sec=20.0)
    src_wav = tmp_path / "song.wav"
    audio_io.save_audio_wav(src_wav, song, sr=sr, bit_depth=24, peak_limit=False)
    projects_dir = tmp_path / "projects"

    proj = pipeline.run_full_pipeline(
        source_audio_path=src_wav,
        title="Atomic Test",
        config=ProcessingConfig(
            separation_engine=SeparationEngine.FAST_DSP,
            click=ClickSettings(count_in_bars=1),
            regencia=RegenciaSettings(voice="offline-espeak-pt-br"),
        ),
        base_dir=projects_dir,
    )
    # Customize region name and cue label
    proj.regions[0].name = "Minha Intro Editada"
    if proj.cues:
        proj.cues[0].text = "Cue customizado"
    proj.tracks[2].muted = True  # drums muted
    pipeline.save_project_map(proj, base_dir=projects_dir)

    orig_drum_bytes = (projects_dir / proj.project_id / "tracks" / "drums.wav").read_bytes()

    # 1) Inject failure -> must NOT corrupt existing project and must NOT silently fall back
    def _fail_sep(*args, **kwargs):
        raise SeparationError("Simulated RoFormer failure")

    monkeypatch.setattr(pipeline, "separate_stems_with_result", _fail_sep)
    with pytest.raises(SeparationError):
        pipeline.reseparate_project(
            project_id=proj.project_id,
            engine=SeparationEngine.BS_ROFORMER_CASCADE,
            base_dir=projects_dir,
        )
    assert (projects_dir / proj.project_id / "tracks" / "drums.wav").read_bytes() == orig_drum_bytes
    assert not (projects_dir / proj.project_id / "staging").exists()

    # 2) Mock successful BS-RoFormer cascade -> preserves regions, cues, and muted state
    seen_work_dirs: list[Path] = []
    seen_key_stems: list[dict] = []
    real_detect_key = pipeline.detect_key_from_stems_dict

    def _spy_detect_key(stems_dict, *args, **kwargs):
        seen_key_stems.append(stems_dict)
        return real_detect_key(stems_dict, *args, **kwargs)

    monkeypatch.setattr(pipeline, "detect_key_from_stems_dict", _spy_detect_key)

    def _fake_roformer(
        canonical_wav_path,
        target_samples,
        sr,
        engine,
        progress_cb=None,
        cancel_event=None,
        process_cb=None,
        work_dir=None,
    ):
        assert work_dir is not None
        seen_work_dirs.append(Path(work_dir))
        stems = {k: np.full((2, target_samples), 0.05 if k != "guitar" else 0.25, dtype=np.float32) for k in CANONICAL_STEMS}
        return SeparationResult(
            stems=stems,
            engine_used=SeparationEngine.BS_ROFORMER_CASCADE.value,
            backend_id="local",
            models_used=["mock_res", "mock_ft", "mock_sw"],
            device="cpu",
            residual_policy="harmonic_bed_3stage_ft",
            harmonic_bed_snr_db=16.6,
            alignment_lag_samples=3,
            separate_sec=0.1,
            stage_alignment_lags_samples={"stage1": 3, "stage2": 0, "stage3": 0},
            stage_lag_confidences={"stage1": 0.99, "stage2": 0.99, "stage3": 0.99},
            stage_pre_residual_snr_db={"stage1": 24.5, "stage2": 23.4, "stage3": 20.1},
            warnings=[],
        )

    monkeypatch.setattr(pipeline, "separate_stems_with_result", _fake_roformer)
    updated = pipeline.reseparate_project(
        project_id=proj.project_id,
        engine=SeparationEngine.BS_ROFORMER_CASCADE,
        base_dir=projects_dir,
    )
    assert len(seen_work_dirs) == 1
    assert len(seen_key_stems) == 1
    assert set(seen_key_stems[0].keys()) == set(CANONICAL_STEMS)
    assert updated.separation_engine_used == "bs_roformer_cascade"
    assert updated.regions[0].name == "Minha Intro Editada"
    if updated.cues:
        assert updated.cues[0].text == "Cue customizado"
    drums_track = next(t for t in updated.tracks if t.id == "drums")
    assert drums_track.muted is True
    assert updated.processing_telemetry is not None
    assert updated.processing_telemetry.harmonic_bed_snr_db == 16.6
    assert updated.processing_telemetry.alignment_lag_samples == 3
    assert updated.processing_telemetry.stage_alignment_lags_samples == {"stage1": 3, "stage2": 0, "stage3": 0}
    assert updated.processing_telemetry.stage_lag_confidences["stage1"] == 0.99
    assert updated.processing_telemetry.stage_pre_residual_snr_db["stage2"] == 23.4
    assert not (projects_dir / proj.project_id / "staging").exists()


def test_no_silent_fallback_to_fast_dsp_on_neural_error(monkeypatch):
    def _boom(self, request, progress_cb=None, cancel_event=None):
        raise SeparationError("Simulated neural crash")

    monkeypatch.setattr(separation_backends.LocalAudioSeparatorBackend, "separate", _boom)
    from maestro_engine.separator import separate_stems_with_result

    with pytest.raises(SeparationError, match="Simulated neural crash"):
        separate_stems_with_result(
            canonical_wav_path=Path("/nonexistent.wav"),
            target_samples=44100,
            sr=44100,
            engine=SeparationEngine.BS_ROFORMER_CASCADE,
        )


def test_server_jobs_cancel_and_project_lock_409(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(server, "PROJECTS_BASE_DIR", tmp_path / "projects")
    proj_dir = tmp_path / "projects" / "vs_lock"
    proj_dir.mkdir(parents=True)
    p = ProjectMap(
        project_id="vs_lock",
        title="Locked Project",
        source_filename="s.wav",
        created_at="2026-12-27T00:00:00Z",
    )
    pipeline.save_project_map(p, base_dir=tmp_path / "projects")

    client = TestClient(server.app)

    # Simulate active job holding project lock
    evt = threading.Event()
    with server.JOBS_LOCK:
        server.PROJECT_ACTIVE_JOBS["vs_lock"] = "job_active_1"
        server.JOB_CANCEL_EVENTS["job_active_1"] = evt
        server.JOBS["job_active_1"] = server.JobProgress(
            job_id="job_active_1",
            project_id="vs_lock",
            status="running",
            stage="Separando...",
            sub_stage="separating",
            progress=40.0,
            cancellable=True,
        )

    try:
        r_health = client.get("/api/health")
        assert r_health.status_code == 200
        h = r_health.json()
        assert "audio_separator_available" in h
        assert "models_dir" in h
        assert "device" in h

        r_jobs = client.get("/api/jobs")
        assert r_jobs.status_code == 200
        assert any(j["job_id"] == "job_active_1" for j in r_jobs.json())

        # Concurrent mutation must return 409 Conflict
        r_conflict = client.post("/api/projects/vs_lock/reseparate", json={"separation_engine": "bs_roformer_sw"})
        assert r_conflict.status_code == 409

        r_del = client.delete("/api/projects/vs_lock")
        assert r_del.status_code == 409

        # Cancel sets event cleanly
        r_cancel = client.post("/api/jobs/job_active_1/cancel")
        assert r_cancel.status_code == 200
        assert evt.is_set() is True
    finally:
        with server.JOBS_LOCK:
            server.PROJECT_ACTIVE_JOBS.pop("vs_lock", None)
            server.JOB_CANCEL_EVENTS.pop("job_active_1", None)
            server.JOBS.pop("job_active_1", None)


def test_worker_stderr_flood_no_deadlock_and_parses_tqdm(tmp_path: Path, monkeypatch):
    """Regression test: >256 KB of tqdm \\r progress on stderr must never deadlock pipe_write."""
    import subprocess
    import sys

    out_dir = tmp_path / "stage_out"
    out_dir.mkdir()
    fake_stem = out_dir / "test_(Vocals).wav"
    fake_stem.write_bytes(b"RIFF")

    flood_script = (
        "import json, sys; "
        "print(json.dumps({'event': 'stage', 'sub_stage': 'separating', 'detail': 'start'}), flush=True); "
        "[sys.stderr.write(f'\\r{i % 101:3d}%|##########| {i}/3000 [00:01<00:02, 100it/s] ' + 'x'*80) for i in range(3000)]; "
        "sys.stderr.write('\\n100%|##########| 3000/3000 [00:03<00:00, 100it/s]\\n'); sys.stderr.flush(); "
        f"print(json.dumps({{'event': 'done', 'files': [{str(fake_stem)!r}]}}), flush=True)"
    )

    real_popen = subprocess.Popen

    def _fake_popen(cmd, **kwargs):
        return real_popen([sys.executable, "-c", flood_script], **kwargs)

    monkeypatch.setattr(local_backend.subprocess, "Popen", _fake_popen)

    events = []
    res = local_backend._run_audio_separator_stage(
        input_wav=tmp_path / "in.wav",
        output_dir=out_dir,
        model_name="mock.ckpt",
        models_dir=tmp_path,
        sr=44100,
        stage_pct_start=0.0,
        stage_pct_end=0.5,
        stage_label="Estágio 1/2",
        progress_cb=lambda pct, sub, msg: events.append((pct, sub, msg)),
    )
    assert "vocals" in res
    assert any("100%" in msg for _, _, msg in events)
    assert max(pct for pct, _, _ in events) >= 0.45


def test_rubberband_preserves_gain_above_0dbfs():
    """Regression test: RubberBand CLI must not auto-normalize/clip >0 dBFS float32 stems."""
    import shutil

    if shutil.which("rubberband") is None:
        pytest.skip("rubberband binary unavailable")

    sr = 44100
    dur = 2.0
    t = np.linspace(0.0, dur, int(sr * dur), endpoint=False)
    # +2.9 dBFS peak (simulates raw separated drum/vocal transient above 0 dBFS)
    sig = np.stack([1.4 * np.sin(2 * np.pi * 440.0 * t)] * 2, axis=0).astype(np.float32)
    n = sig.shape[1]
    out = tempo_quantizer._warp_audio_rubberband(sig, sr, [(0, 0), (n, n)])

    in_rms = 20.0 * np.log10(float(np.sqrt(np.mean(sig ** 2))) + 1e-12)
    out_rms = 20.0 * np.log10(float(np.sqrt(np.mean(out ** 2))) + 1e-12)
    assert abs(out_rms - in_rms) < 0.25, f"Expected RMS preserved: in={in_rms:.2f} out={out_rms:.2f}"
    assert float(np.max(np.abs(out))) > 1.25


def test_steady_live_pocket_locks_linear_grid_and_bypasses_rubberband():
    """Regression test: steady 87.02 BPM track with ±32 ms live pocket must lock linear grid."""
    rng = np.random.default_rng(42)
    true_bpm = 87.02
    bd = 60.0 / true_bpm
    t0 = 1.26
    n_beats = 280
    # ~32 ms median jitter + 10% half-beat slips mimicking real sertanejo live pocket
    jitter = rng.uniform(-0.048, 0.048, size=n_beats)
    beats = [t0 + i * bd + float(jitter[i]) for i in range(n_beats)]
    for i in range(0, 28):
        beats[i] += 0.5 * bd

    fit = tempo_quantizer._fit_linear_beat_grid(beats, target_bpm=87.0, t_start=0.0, t_end=200.0)
    assert fit is not None, "Steady live-pocket track should lock linear grid to enable zero-warp bypass"
    fitted_beats, fitted_bpm = fit
    assert abs(fitted_bpm - true_bpm) <= 0.15
    assert len(fitted_beats) > 250


def test_measure_alignment_lag_with_confidence_active_window_and_rejection():
    sr = 44100
    rng = np.random.default_rng(123)
    # 70 s signal: first 45 s silent (middle is silent!), last 25 s active noise
    total = sr * 70
    ref = np.zeros((2, total), dtype=np.float32)
    ref[:, sr * 45 :] = (0.4 * rng.standard_normal((2, sr * 25))).astype(np.float32)
    delayed = audio_io.shift_audio_samples(ref, -211)

    lag, conf = audio_io.measure_alignment_lag_with_confidence(ref, delayed, max_lag_samples=1024, sr=sr)
    assert lag == 211
    assert conf >= 0.95

    # Uncorrelated noise must produce low confidence (< 0.7)
    noise_a = (0.3 * rng.standard_normal((2, sr * 4))).astype(np.float32)
    noise_b = (0.3 * rng.standard_normal((2, sr * 4))).astype(np.float32)
    _, low_conf = audio_io.measure_alignment_lag_with_confidence(noise_a, noise_b, max_lag_samples=512, sr=sr)
    assert low_conf < 0.7


def test_3stage_cascade_independent_lags_conservation_and_stage_cleanup(tmp_path: Path, monkeypatch):
    sr = 44100
    n = sr * 2
    rng = np.random.default_rng(99)
    vocals = (0.20 * rng.standard_normal((2, n))).astype(np.float32)
    drums = (0.25 * rng.standard_normal((2, n))).astype(np.float32)
    bass = (0.20 * rng.standard_normal((2, n))).astype(np.float32)
    guitar = (0.18 * rng.standard_normal((2, n))).astype(np.float32)
    piano = (0.12 * rng.standard_normal((2, n))).astype(np.float32)
    other_true = (0.15 * rng.standard_normal((2, n))).astype(np.float32)
    inst = drums + bass + guitar + piano + other_true
    full_audio = vocals + inst

    work_dir = tmp_path / "staging" / "sep_test"
    work_dir.mkdir(parents=True)
    canon_wav = work_dir / "canonical.wav"
    audio_io.save_audio_wav(canon_wav, full_audio, sr=sr, bit_depth=32, peak_limit=False)

    monkeypatch.setattr(local_backend, "is_audio_separator_available", lambda: True)
    monkeypatch.setattr(local_backend, "prefetch_model_if_needed", lambda **kwargs: None)

    seen_calls: list[dict] = []

    def _fake_stage(**kwargs):
        out_dir: Path = kwargs["output_dir"]
        in_wav: Path = kwargs["input_wav"]
        model_name: str = kwargs["model_name"]
        seen_calls.append({
            "model": model_name,
            "input_name": in_wav.name,
            "total_bars": kwargs.get("total_bars"),
            "stage1_exists": (out_dir.parent / "stage1").exists(),
            "stage2_exists": (out_dir.parent / "stage2").exists(),
        })
        assert "(" not in in_wav.name and ")" not in in_wav.name
        if model_name == local_backend.BS_ROFORMER_RESURRECTION_MODEL:
            # Stage 1 delayed by 120 samples
            v_p = out_dir / "s1_(Vocals).wav"
            i_p = out_dir / "s1_(Instrumental).wav"
            audio_io.save_audio_wav(v_p, audio_io.shift_audio_samples(vocals, -120), sr=sr, bit_depth=32, peak_limit=False)
            audio_io.save_audio_wav(i_p, audio_io.shift_audio_samples(inst, -120), sr=sr, bit_depth=32, peak_limit=False)
            return {"vocals": v_p, "instrumental": i_p}
        if model_name == local_backend.HTDEMUCS_FT_MODEL:
            # Stage 1 temp dir must already be deleted before Stage 2 runs
            assert not (out_dir.parent / "stage1").exists()
            # Stage 2 has its OWN lag of 45 samples (NOT 120!)
            d_p = out_dir / "s2_(Drums).wav"
            b_p = out_dir / "s2_(Bass).wav"
            o_p = out_dir / "s2_(Other).wav"
            audio_io.save_audio_wav(d_p, audio_io.shift_audio_samples(drums, -45), sr=sr, bit_depth=32, peak_limit=False)
            audio_io.save_audio_wav(b_p, audio_io.shift_audio_samples(bass, -45), sr=sr, bit_depth=32, peak_limit=False)
            audio_io.save_audio_wav(o_p, audio_io.shift_audio_samples(guitar + piano + other_true, -45), sr=sr, bit_depth=32, peak_limit=False)
            return {"drums": d_p, "bass": b_p, "other": o_p}
        # Stage 3: Stage 2 temp dir must already be deleted before Stage 3 runs
        assert not (out_dir.parent / "stage2").exists()
        assert not (out_dir.parent / "_stage2_in_inst.wav").exists()
        g_p = out_dir / "s3_(Guitar).wav"
        p_p = out_dir / "s3_(Piano).wav"
        # Perturb direct SW other slightly so pre-residual bed_snr is NOT tautological 120 dB
        o_p = out_dir / "s3_(Other).wav"
        audio_io.save_audio_wav(g_p, audio_io.shift_audio_samples(guitar, -15), sr=sr, bit_depth=32, peak_limit=False)
        audio_io.save_audio_wav(p_p, audio_io.shift_audio_samples(piano, -15), sr=sr, bit_depth=32, peak_limit=False)
        noisy_other = other_true + (0.015 * rng.standard_normal((2, n))).astype(np.float32)
        audio_io.save_audio_wav(o_p, audio_io.shift_audio_samples(noisy_other, -15), sr=sr, bit_depth=32, peak_limit=False)
        return {"guitar": g_p, "piano": p_p, "other": o_p}

    monkeypatch.setattr(local_backend, "_run_audio_separator_stage", _fake_stage)

    backend = local_backend.LocalAudioSeparatorBackend()
    res = backend.separate(
        separation_backends.SeparationRequest(
            canonical_wav_path=canon_wav,
            sample_rate=sr,
            engine=SeparationEngine.BS_ROFORMER_CASCADE,
            target_samples=n,
            work_dir=work_dir,
        )
    )
    assert [c["model"] for c in seen_calls] == [
        separation_backends.BS_ROFORMER_RESURRECTION_MODEL,
        separation_backends.HTDEMUCS_FT_MODEL,
        separation_backends.BS_ROFORMER_6S_MODEL,
    ]
    assert seen_calls[1]["total_bars"] == 4
    assert seen_calls[1]["input_name"] == "_stage2_in_inst.wav"
    assert seen_calls[2]["input_name"] == "_stage3_in_bed.wav"
    assert res.residual_policy == "harmonic_bed_3stage_ft"
    assert res.alignment_lag_samples == 120
    assert res.stage_alignment_lags_samples == {"stage1": 120, "stage2": 45, "stage3": 15}
    assert all(c >= 0.7 for c in res.stage_lag_confidences.values())
    # Non-tautological bed_snr should reflect the perturbed SW other (< 60 dB, not 120 dB)
    assert res.harmonic_bed_snr_db is not None and res.harmonic_bed_snr_db < 60.0
    # Conserved sum guitar + piano + other reproduces harmonic_bed (inst - drums - bass)
    harmonic_bed_ref = inst - drums - bass
    cons_snr = audio_io.compute_reconstruction_snr_db(
        harmonic_bed_ref[:, 1000:-1000],
        (res.stems["guitar"] + res.stems["piano"] + res.stems["other"])[:, 1000:-1000],
    )
    assert cons_snr >= 60.0
    # sep_work_* temp subdir must be removed
    assert not list(work_dir.glob("sep_work_*"))


def test_3stage_cascade_stage3_low_conf_fallback(tmp_path: Path, monkeypatch):
    sr = 44100
    n = sr * 2
    rng = np.random.default_rng(77)
    vocals = (0.15 * rng.standard_normal((2, n))).astype(np.float32)
    drums = (0.15 * rng.standard_normal((2, n))).astype(np.float32)
    bass = (0.15 * rng.standard_normal((2, n))).astype(np.float32)
    harm = (0.20 * rng.standard_normal((2, n))).astype(np.float32)
    full_audio = vocals + drums + bass + harm

    canon_wav = tmp_path / "canonical.wav"
    audio_io.save_audio_wav(canon_wav, full_audio, sr=sr, bit_depth=32, peak_limit=False)
    sw_other_uncorr = (0.20 * rng.standard_normal((2, n))).astype(np.float32)

    monkeypatch.setattr(local_backend, "is_audio_separator_available", lambda: True)
    monkeypatch.setattr(local_backend, "prefetch_model_if_needed", lambda **kwargs: None)

    def _fake_stage(**kwargs):
        out_dir: Path = kwargs["output_dir"]
        model_name: str = kwargs["model_name"]
        if model_name == local_backend.BS_ROFORMER_RESURRECTION_MODEL:
            v_p, i_p = out_dir / "a_(Vocals).wav", out_dir / "a_(Instrumental).wav"
            audio_io.save_audio_wav(v_p, vocals, sr=sr, bit_depth=32, peak_limit=False)
            audio_io.save_audio_wav(i_p, drums + bass + harm, sr=sr, bit_depth=32, peak_limit=False)
            return {"vocals": v_p, "instrumental": i_p}
        if model_name == local_backend.HTDEMUCS_FT_MODEL:
            d_p, b_p, o_p = out_dir / "b_(Drums).wav", out_dir / "b_(Bass).wav", out_dir / "b_(Other).wav"
            audio_io.save_audio_wav(d_p, drums, sr=sr, bit_depth=32, peak_limit=False)
            audio_io.save_audio_wav(b_p, bass, sr=sr, bit_depth=32, peak_limit=False)
            audio_io.save_audio_wav(o_p, harm, sr=sr, bit_depth=32, peak_limit=False)
            return {"drums": d_p, "bass": b_p, "other": o_p}
        # Uncorrelated Stage-3 output forces conf3 < 0.7
        o_p = out_dir / "c_(Other).wav"
        audio_io.save_audio_wav(o_p, sw_other_uncorr, sr=sr, bit_depth=32, peak_limit=False)
        return {"other": o_p}

    monkeypatch.setattr(local_backend, "_run_audio_separator_stage", _fake_stage)
    res = local_backend.LocalAudioSeparatorBackend().separate(
        separation_backends.SeparationRequest(
            canonical_wav_path=canon_wav,
            sample_rate=sr,
            engine=SeparationEngine.BS_ROFORMER_CASCADE,
            target_samples=n,
            work_dir=tmp_path,
        )
    )
    assert res.residual_policy == "direct_sw_low_conf_fallback"
    assert res.stage_alignment_lags_samples["stage3"] == 0
    assert res.stage_lag_confidences["stage3"] < 0.7
    assert np.allclose(res.stems["other"], sw_other_uncorr, atol=1e-5)
    assert any("etapa 3" in w.lower() for w in res.warnings)


def test_multishard_htdemucs_ft_cache_validation(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(local_backend, "_min_valid_model_file_bytes", lambda p: 16)
    monkeypatch.setattr(local_backend, "MODEL_SHA256", {})
    mdir = tmp_path / "models"
    mdir.mkdir()

    # Empty dir -> not cached
    assert local_backend.is_model_cached(local_backend.HTDEMUCS_FT_MODEL, mdir) is False
    assert local_backend.is_engine_cached(SeparationEngine.BS_ROFORMER_CASCADE, mdir) is False

    # Write yaml + 3 of 4 shards -> still False
    (mdir / local_backend.HTDEMUCS_FT_MODEL).write_bytes(b"models: ['f7e0c4bc']")
    for shard in local_backend.HTDEMUCS_FT_SHARDS[:3]:
        (mdir / shard).write_bytes(b"x" * 32)
    assert local_backend.is_model_cached(local_backend.HTDEMUCS_FT_MODEL, mdir) is False

    # 4th shard truncated -> still False
    (mdir / local_backend.HTDEMUCS_FT_SHARDS[3]).write_bytes(b"x" * 4)
    assert local_backend.is_model_cached(local_backend.HTDEMUCS_FT_MODEL, mdir) is False

    # 4th shard valid -> True
    (mdir / local_backend.HTDEMUCS_FT_SHARDS[3]).write_bytes(b"x" * 32)
    assert local_backend.is_model_cached(local_backend.HTDEMUCS_FT_MODEL, mdir) is True

    # Populate RoFormer files -> cascade engine ready
    for f in (
        local_backend.BS_ROFORMER_RESURRECTION_MODEL,
        local_backend.BS_ROFORMER_RESURRECTION_CONFIG,
        local_backend.BS_ROFORMER_6S_MODEL,
        local_backend.BS_ROFORMER_6S_CONFIG,
    ):
        (mdir / f).write_bytes(b"x" * 32)
    assert local_backend.is_engine_cached(SeparationEngine.BS_ROFORMER_CASCADE, mdir) is True


def test_multibar_tqdm_rollover_is_monotonic(tmp_path: Path, monkeypatch):
    import subprocess
    import sys

    out_dir = tmp_path / "stage_out"
    out_dir.mkdir()
    fake_stem = out_dir / "track_(Drums).wav"
    fake_stem.write_bytes(b"RIFF")

    bars_script = (
        "import json, sys; "
        "print(json.dumps({'event': 'stage', 'sub_stage': 'separating', 'detail': 'start'}), flush=True); "
        "["
        "  (sys.stderr.write(f'\\r{p:3d}%|#####| {p}/100 [00:01<00:00, 50it/s]'), sys.stderr.flush()) "
        "  for _bar in range(4) for p in (0, 25, 50, 75, 100)"
        "]; "
        f"print(json.dumps({{'event': 'done', 'files': [{str(fake_stem)!r}]}}), flush=True)"
    )
    real_popen = subprocess.Popen
    monkeypatch.setattr(local_backend.subprocess, "Popen", lambda cmd, **kw: real_popen([sys.executable, "-c", bars_script], **kw))

    pcts: list[float] = []
    res = local_backend._run_audio_separator_stage(
        input_wav=tmp_path / "in.wav",
        output_dir=out_dir,
        model_name="htdemucs_ft.yaml",
        models_dir=tmp_path,
        sr=44100,
        stage_pct_start=0.34,
        stage_pct_end=0.67,
        stage_label="Etapa 2/3",
        total_bars=4,
        progress_cb=lambda pct, sub, msg: pcts.append(pct) if sub == "separating" else None,
    )
    assert "drums" in res
    assert len(pcts) >= 8
    assert all(b >= a for a, b in zip(pcts, pcts[1:])), f"Progress must be monotonic: {pcts}"
    # End of 4th bar must reach near stage_pct_end (~0.66)
    assert pcts[-1] >= 0.65


def test_inter_stage_cancellation_cleans_staging(tmp_path: Path, monkeypatch):
    sr = 44100
    n = sr * 2
    full_audio = np.zeros((2, n), dtype=np.float32)
    work_dir = tmp_path / "staging" / "sep_cancel"
    work_dir.mkdir(parents=True)
    canon_wav = work_dir / "canonical.wav"
    audio_io.save_audio_wav(canon_wav, full_audio, sr=sr, bit_depth=32, peak_limit=False)

    cancel_evt = threading.Event()
    monkeypatch.setattr(local_backend, "is_audio_separator_available", lambda: True)
    monkeypatch.setattr(local_backend, "prefetch_model_if_needed", lambda **kwargs: None)

    def _cancel_after_stage1(**kwargs):
        out_dir: Path = kwargs["output_dir"]
        v_p, i_p = out_dir / "x_(Vocals).wav", out_dir / "x_(Instrumental).wav"
        audio_io.save_audio_wav(v_p, full_audio, sr=sr, bit_depth=32, peak_limit=False)
        audio_io.save_audio_wav(i_p, full_audio, sr=sr, bit_depth=32, peak_limit=False)
        cancel_evt.set()
        return {"vocals": v_p, "instrumental": i_p}

    monkeypatch.setattr(local_backend, "_run_audio_separator_stage", _cancel_after_stage1)

    with pytest.raises(SeparationCancelledError):
        local_backend.LocalAudioSeparatorBackend().separate(
            local_backend.SeparationRequest(
                canonical_wav_path=canon_wav,
                sample_rate=sr,
                engine=SeparationEngine.BS_ROFORMER_CASCADE,
                target_samples=n,
                work_dir=work_dir,
            ),
            cancel_event=cancel_evt,
        )
    assert not list(work_dir.glob("sep_work_*"))


def test_corrupt_model_sha256_evicted(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(local_backend, "_min_valid_model_file_bytes", lambda p: 8)
    fake_file = tmp_path / "dummy.ckpt"
    fake_file.write_bytes(b"corrupt-model-bytes")
    monkeypatch.setattr(local_backend, "MODEL_SHA256", {"dummy.ckpt": "0" * 64})

    assert local_backend.is_model_file_valid(fake_file) is False
    assert not fake_file.exists()


def test_separation_worker_cuda_oom_emits_oom_code():
    class OutOfMemoryError(RuntimeError):
        pass

    assert separation_worker._is_oom_error(MemoryError("ram")) is True
    assert separation_worker._is_oom_error(OutOfMemoryError("vram")) is True
    assert separation_worker._is_oom_error(RuntimeError("CUDA out of memory. Tried to allocate 2.00 GiB")) is True
    assert separation_worker._is_oom_error(RuntimeError("unexpected shape mismatch")) is False
