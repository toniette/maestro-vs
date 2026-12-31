from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

import numpy as np
import pytest
from fastapi.testclient import TestClient

import maestro_engine.server as server_mod
from maestro_engine.audio_io import save_audio_wav
from maestro_engine.loudness import (
    compute_show_trim_db,
    measure_loudness_ebur128_files,
    parse_ebur128_summary,
)


def test_parse_ebur128_summary_reads_strictly_after_summary_header():
    fake_stderr = """
    [Parsed_ebur128_1 @ 0x1] t: 0.1  M: -20.0 S: -18.0 I: -18.5 LUFS  LRA: 2.0 LU
    Summary:

      Integrated loudness:
        I:         -14.2 LUFS
        Threshold: -24.3 LUFS

      True peak:
        Peak:       -2.1 dBFS
    """
    lufs, peak = parse_ebur128_summary(fake_stderr)
    assert lufs == -14.2
    assert peak == -2.1


def test_parse_ebur128_summary_returns_none_on_silence():
    fake_stderr = """
    Summary:
      Integrated loudness:
        I:         -inf LUFS
      True peak:
        Peak:      -inf dBFS
    """
    assert parse_ebur128_summary(fake_stderr) == (None, None)


def test_measure_loudness_ebur128_files_real_ffmpeg(tmp_path: Path):
    sr = 44100
    t = np.linspace(0.0, 2.0, sr * 2, endpoint=False, dtype=np.float32)
    # 1 kHz stereo sine (dual-mono BS.1770 sums L^2 + R^2 = +3 dB): amp ~0.20 ≈ -14 LUFS
    amp = 0.20
    stereo = np.stack([amp * np.sin(2.0 * np.pi * 1000.0 * t)] * 2, axis=0)
    wav = tmp_path / "tone.wav"
    save_audio_wav(wav, stereo, sr=sr, bit_depth=24, peak_limit=False)
    lufs, peak = measure_loudness_ebur128_files([wav])
    assert lufs is not None
    assert peak is not None
    assert -15.0 <= lufs <= -13.0


def test_compute_show_trim_db_parity_and_ceiling():
    assert compute_show_trim_db(-16.0, -4.0, -14.0, 0.0, -1.0) == 2.0
    assert compute_show_trim_db(-16.0, -4.0, -14.0, 1.5, -1.0) == 3.0
    assert compute_show_trim_db(-14.0, -2.0, None, 2.5, -1.0) == 1.0
    assert compute_show_trim_db(-40.0, -30.0, -10.0, 0.0, -1.0) == 12.0
    assert compute_show_trim_db(-2.0, -10.0, -24.0, 0.0, -1.0) == -18.0
    # When limiter_active=True, raw true-peak ceiling relaxes to bounded max_boost_db guardrail
    assert compute_show_trim_db(-20.0, -2.0, -14.0, 0.0, -1.0, limiter_active=False) == 1.0
    assert compute_show_trim_db(-20.0, -2.0, -14.0, 0.0, -1.0, limiter_active=True, max_boost_db=6.0) == 6.0
    assert compute_show_trim_db(-24.0, -2.0, -14.0, 0.0, -1.0, limiter_active=True, max_boost_db=6.0) == 6.0
    assert compute_show_trim_db(-24.0, -2.0, -14.0, 0.0, -1.0, limiter_active=True, max_boost_db=9.0) == 9.0


def test_security_project_id_and_track_id_traversal_return_400():
    client = TestClient(server_mod.app)
    assert client.get("/api/projects/..%2Fetc/tracks/click.wav").status_code in (400, 404)
    assert client.get("/api/projects/valid_id/tracks/..%2Fsecret.wav").status_code in (400, 404)
    assert client.get("/api/projects/bad$id").status_code == 400
    assert client.delete("/api/projects/bad$id").status_code == 400
    assert client.get("/api/projects/bad$id/tracks/click.wav").status_code == 400
    assert client.get("/api/projects/valid_id/tracks/not_a_track.wav").status_code == 400
