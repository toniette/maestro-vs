from __future__ import annotations

import json
import shutil
import threading
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

import maestro_engine.server as server_mod
from maestro_engine.audio_io import load_audio_stereo, save_audio_wav
from maestro_engine.job_queue import infer_sub_stage
from maestro_engine.models import ProjectMap, StemTrackInfo
from maestro_engine.pitch_transposer import (
    _rubberband_args_for_track,
    clear_project_transpositions,
    get_transposition_dir,
    transpose_dir_key,
    transpose_key_label,
    transpose_project_stems,
)


def test_transpose_key_label_and_dir_key_isolation():
    assert transpose_key_label("G", -1) == "F#"
    assert transpose_key_label("G", -2) == "F"
    assert transpose_key_label("Bb", 2) == "C"
    assert transpose_key_label("Eb", -1) == "D"
    assert transpose_key_label("Ebm", 1) == "Em"
    assert transpose_key_label("F#m", -3) == "D#m"
    assert transpose_key_label("C", -1) == "B"
    assert transpose_key_label("B", 1) == "C"
    assert transpose_key_label(None, 2) is None

    assert transpose_dir_key(-2, False) == "m2"
    assert transpose_dir_key(-2, True) == "m2_d"
    assert transpose_dir_key(1, False) == "p1"
    assert transpose_dir_key(3, True) == "p3_d"


def test_rubberband_args_formant_strictly_on_vocals():
    assert _rubberband_args_for_track("vocals", -2) == ["-p", "-2", "-F"]
    assert _rubberband_args_for_track("music", -2) == ["-p", "-2"]
    assert _rubberband_args_for_track("piano", 3) == ["-p", "3"]
    assert _rubberband_args_for_track("drums", -1) == ["-p", "-1"]


def test_infer_sub_stage_transposing():
    assert infer_sub_stage("Ajustando tom (-2 st)...", "Preparando faixas") == "transposing"


def test_transpose_impulse_alignment_and_exempt_tracks(tmp_path: Path):
    if not shutil.which("rubberband"):
        pytest.skip("rubberband binary not installed")

    sr = 44100
    n = sr * 2  # 2 seconds
    impulse_idx = sr // 2  # 0.500 s

    def _make_impulse_stem() -> np.ndarray:
        sig = np.zeros((2, n), dtype=np.float32)
        t = np.arange(int(0.2 * sr), dtype=np.float32) / sr
        tone = 0.6 * np.sin(2.0 * np.pi * 440.0 * t) * np.exp(-t * 20.0)
        sig[:, impulse_idx : impulse_idx + len(t)] = tone[None, :]
        return sig

    pdir = tmp_path / "vs_imp"
    tdir = pdir / "tracks"
    tdir.mkdir(parents=True)

    stem_audio = _make_impulse_stem()
    for name in ("vocals", "piano", "drums", "click"):
        save_audio_wav(tdir / f"{name}.wav", stem_audio, sr=sr, bit_depth=24, peak_limit=False)

    proj = ProjectMap(
        project_id="vs_imp",
        title="Impulse Test",
        source_filename="a.wav",
        created_at="2026-12-28T00:00:00+00:00",
        sample_rate=sr,
        total_num_samples=n,
        total_duration_sec=2.0,
        musical_key="G",
        tracks=[
            StemTrackInfo(id="click", name="Click", filename="click.wav", category="guide", color="#f59e0b"),
            StemTrackInfo(id="drums", name="Bateria", filename="drums.wav", category="stem", color="#ef4444"),
            StemTrackInfo(id="piano", name="Teclado", filename="piano.wav", category="stem", color="#3b82f6"),
            StemTrackInfo(id="vocals", name="Voz", filename="vocals.wav", category="stem", color="#ec4899"),
        ],
    )

    entry = transpose_project_stems(pdir, proj, semitones=-3, transpose_drums=False)
    assert entry.dir_key == "m3"
    out_dir = get_transposition_dir(pdir, -3, False)
    assert (out_dir / "vocals.wav").exists()
    assert (out_dir / "piano.wav").exists()
    assert not (out_dir / "drums.wav").exists()  # exempt by default
    assert not (out_dir / "click.wav").exists()  # guide untouched
    assert (out_dir / "meta.json").exists()

    meta = json.loads((out_dir / "meta.json").read_text(encoding="utf-8"))
    assert meta["dir_key"] == "m3"
    assert "loudness_lufs" in meta

    # Verify <= 2 ms onset alignment between vocals -3 -F, piano -3, and untouched drums/click
    def _onset_ms(path: Path) -> float:
        audio, _ = load_audio_stereo(path, sr=sr)
        env = np.max(np.abs(audio), axis=0)
        return float(np.argmax(env > 0.1 * float(env.max()))) * 1000.0 / sr

    ms_click = _onset_ms(tdir / "click.wav")
    ms_drums = _onset_ms(tdir / "drums.wav")
    ms_vocals = _onset_ms(out_dir / "vocals.wav")
    ms_piano = _onset_ms(out_dir / "piano.wav")
    assert abs(ms_vocals - ms_click) <= 2.0, f"vocals drift: {ms_vocals - ms_click:.3f} ms"
    assert abs(ms_piano - ms_click) <= 2.0, f"piano drift: {ms_piano - ms_click:.3f} ms"
    assert abs(ms_vocals - ms_piano) <= 2.0, f"vocals vs piano drift: {ms_vocals - ms_piano:.3f} ms"
    assert abs(ms_drums - ms_click) <= 0.1

    # Clearing transpositions removes directory & resets cache list
    proj.cached_transpositions = [entry]
    clear_project_transpositions(pdir, proj)
    assert not (pdir / "transpositions").exists()
    assert proj.cached_transpositions == []
    assert proj.transpose_semitones == 0


def test_transpose_cancel_event_stops_cleanly(tmp_path: Path):
    if not shutil.which("rubberband"):
        pytest.skip("rubberband binary not installed")
    sr = 44100
    n = sr
    pdir = tmp_path / "vs_cancel"
    tdir = pdir / "tracks"
    tdir.mkdir(parents=True)
    save_audio_wav(tdir / "piano.wav", np.zeros((2, n), dtype=np.float32), sr=sr, bit_depth=24, peak_limit=False)
    proj = ProjectMap(
        project_id="vs_cancel",
        title="Cancel Test",
        source_filename="a.wav",
        created_at="2026-12-28T00:00:00+00:00",
        sample_rate=sr,
        total_num_samples=n,
        total_duration_sec=1.0,
        tracks=[StemTrackInfo(id="piano", name="Teclado", filename="piano.wav", category="stem", color="#3b82f6")],
    )
    cancel_evt = threading.Event()
    cancel_evt.set()
    with pytest.raises(Exception):
        transpose_project_stems(pdir, proj, semitones=-2, cancel_event=cancel_evt)


def test_track_wav_transpose_param_validation():
    client = TestClient(server_mod.app)
    assert client.get("/api/projects/vs_any/tracks/piano.wav?transpose=9").status_code == 400
    assert client.get("/api/projects/vs_any/tracks/not_valid.wav?transpose=-2").status_code == 400
    assert client.post("/api/projects/bad$id/transpose", json={"semitones": -2}).status_code == 400
    assert client.post("/api/projects/vs_any/transpose", json={"semitones": 9}).status_code == 400


def test_transpose_route_200_and_202_and_active_show_lease_409(tmp_path: Path, monkeypatch):
    if not shutil.which("rubberband"):
        pytest.skip("rubberband binary not installed")
    from maestro_engine.pipeline import save_project_map

    monkeypatch.setattr(server_mod, "PROJECTS_BASE_DIR", tmp_path)
    sr = 44100
    n = sr // 2
    pdir = tmp_path / "vs_route"
    tdir = pdir / "tracks"
    tdir.mkdir(parents=True)
    t = np.arange(n, dtype=np.float32) / sr
    tone = (0.3 * np.sin(2.0 * np.pi * 440.0 * t))[None, :]
    tone2 = np.vstack([tone, tone])
    save_audio_wav(tdir / "piano.wav", tone2, sr=sr, bit_depth=24, peak_limit=False)
    save_audio_wav(tdir / "click.wav", tone2, sr=sr, bit_depth=24, peak_limit=False)

    proj = ProjectMap(
        project_id="vs_route",
        title="Route Test",
        source_filename="a.wav",
        created_at="2026-12-28T00:00:00+00:00",
        sample_rate=sr,
        total_num_samples=n,
        total_duration_sec=0.5,
        musical_key="G",
        tracks=[
            StemTrackInfo(id="click", name="Click", filename="click.wav", category="guide", color="#f59e0b"),
            StemTrackInfo(id="piano", name="Teclado", filename="piano.wav", category="stem", color="#3b82f6"),
        ],
    )
    save_project_map(proj, base_dir=tmp_path)

    client = TestClient(server_mod.app)
    # 200 OK for semitones=0
    r0 = client.post("/api/projects/vs_route/transpose", json={"semitones": 0})
    assert r0.status_code == 200
    assert r0.json()["transpose_semitones"] == 0

    # 409 when active playing lease is held
    server_mod.JOB_QUEUE.playback_guard.update_lease("test_client", True, "playing")
    try:
        r409 = client.post("/api/projects/vs_route/transpose", json={"semitones": -2})
        assert r409.status_code == 409
    finally:
        server_mod.JOB_QUEUE.playback_guard.update_lease("test_client", False, "idle")

    # 202 Accepted when enqueuing new transposition
    r202 = client.post("/api/projects/vs_route/transpose", json={"semitones": -2, "transpose_drums": False})
    assert r202.status_code == 202
    assert r202.json()["kind"] == "transpose"
    assert r202.json()["lane"] == "heavy"

    # Wait briefly for background job completion
    import time
    for _ in range(100):
        st = client.get(f"/api/jobs/{r202.json()['job_id']}").json()
        if st["status"] in ("completed", "failed", "cancelled"):
            break
        time.sleep(0.05)
    assert st["status"] == "completed"

    # Cached hit returns 200 immediately
    rc = client.post("/api/projects/vs_route/transpose", json={"semitones": -2, "transpose_drums": False})
    assert rc.status_code == 200
    assert rc.json()["transpose_semitones"] == -2
