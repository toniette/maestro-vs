from __future__ import annotations

import numpy as np
import pytest
from fastapi.testclient import TestClient

import maestro_engine.server as server_mod
from maestro_engine.audio_io import save_audio_wav
from maestro_engine.click_generator import generate_click_track
from maestro_engine.models import (
    ClickSettings,
    ClickSubdivision,
    ProcessingConfig,
    ProjectMap,
    StemTrackInfo,
    TempoRegion,
    TranspositionCacheEntry,
)
from maestro_engine.pipeline import save_project_map


def _detect_hit_times_sec(stereo: np.ndarray, sr: int, min_gap_sec: float = 0.08, amp_thresh: float = 0.25) -> list[float]:
    mono = np.abs(stereo[0])
    hits: list[float] = []
    min_gap = int(min_gap_sec * sr)
    i = 0
    while i < len(mono):
        if mono[i] >= amp_thresh:
            hits.append(i / float(sr))
            i += min_gap
        else:
            i += 1
    return hits


def _make_region(num: int, den: int, bpm: float, mult: float = 1.0, start_bar: int = 1, end_bar: int = 3) -> TempoRegion:
    bars = end_bar - start_bar
    dur = bars * num * (60.0 / bpm)
    return TempoRegion(
        id="r1",
        name="Parte",
        start_bar=start_bar,
        end_bar=end_bar,
        original_bpm=bpm,
        target_bpm=bpm,
        time_signature_num=num,
        time_signature_den=den,
        start_time_orig=0.0,
        end_time_orig=dur,
        start_time_quant=0.0,
        end_time_quant=dur,
        click_multiplier=mult,
    )


def test_click_pulse_half_time_meter_aware_rules():
    sr = 44100
    settings = ClickSettings(subdivision=ClickSubdivision.QUARTER, accent_downbeat=True, volume=1.0)

    # 4/4 at 120 BPM, ÷2 -> beats 1 and 3 (0.0, 1.0, 2.0, 3.0)
    r44 = _make_region(4, 4, 120.0, mult=0.5)
    hits_44 = _detect_hit_times_sec(generate_click_track([r44], r44.end_time_quant, 0, sr, settings), sr)
    assert len(hits_44) == 4
    assert all(abs(a - b) < 0.01 for a, b in zip(hits_44, [0.0, 1.0, 2.0, 3.0]))

    # 6/8 at 180 BPM (eighth-note), ÷2 -> beats 1 and 4 (dotted-quarter: 0.0, 1.0, 2.0, 3.0)
    r68 = _make_region(6, 8, 180.0, mult=0.5)
    hits_68 = _detect_hit_times_sec(generate_click_track([r68], r68.end_time_quant, 0, sr, settings), sr)
    assert len(hits_68) == 4
    assert all(abs(a - b) < 0.01 for a, b in zip(hits_68, [0.0, 1.0, 2.0, 3.0]))

    # 3/4 at 120 BPM, ÷2 -> beat 1 only (0.0, 1.5)
    r34 = _make_region(3, 4, 120.0, mult=0.5)
    hits_34 = _detect_hit_times_sec(generate_click_track([r34], r34.end_time_quant, 0, sr, settings), sr)
    assert len(hits_34) == 2
    assert all(abs(a - b) < 0.01 for a, b in zip(hits_34, [0.0, 1.5]))

    # 5/4 at 120 BPM, ÷2 -> beat 1 only (0.0, 2.5)
    r54 = _make_region(5, 4, 120.0, mult=0.5)
    hits_54 = _detect_hit_times_sec(generate_click_track([r54], r54.end_time_quant, 0, sr, settings), sr)
    assert len(hits_54) == 2
    assert all(abs(a - b) < 0.01 for a, b in zip(hits_54, [0.0, 2.5]))

    # 2/4 at 120 BPM, ÷2 -> beat 1 only (0.0, 1.0)
    r24 = _make_region(2, 4, 120.0, mult=0.5)
    hits_24 = _detect_hit_times_sec(generate_click_track([r24], r24.end_time_quant, 0, sr, settings), sr)
    assert len(hits_24) == 2
    assert all(abs(a - b) < 0.01 for a, b in zip(hits_24, [0.0, 1.0]))


def test_lead_in_stays_1x_and_2x_does_not_double_trigger_with_eighth_subdivision():
    sr = 44100
    # 1 bar lead-in (4 beats @ 120 BPM = 2.0s) + 1 bar region at 2x
    r = TempoRegion(
        id="r1", name="P1", start_bar=1, end_bar=2,
        original_bpm=120.0, target_bpm=120.0,
        time_signature_num=4, time_signature_den=4,
        start_time_orig=0.0, end_time_orig=2.0,
        start_time_quant=2.0, end_time_quant=4.0,
        click_multiplier=2.0,
    )
    settings_q = ClickSettings(subdivision=ClickSubdivision.QUARTER, accent_downbeat=True, volume=1.0)
    settings_8 = ClickSettings(subdivision=ClickSubdivision.EIGHTH, accent_downbeat=True, volume=1.0)

    audio_q = generate_click_track([r], 4.0, 1, sr, settings_q, lead_in_beats=4)
    audio_8 = generate_click_track([r], 4.0, 1, sr, settings_8, lead_in_beats=4)

    # Lead-in [0..1.9s]: 4 main hits at 1x (0.0, 0.5, 1.0, 1.5)
    lead_hits_q = _detect_hit_times_sec(audio_q[:, : int(1.9 * sr)], sr)
    assert len(lead_hits_q) == 4

    # Region [2.0..4.0s] at 2x: 8 main hits (every 0.25s)
    reg_hits_q = _detect_hit_times_sec(audio_q[:, int(1.98 * sr) :], sr, min_gap_sec=0.1)
    assert len(reg_hits_q) == 8

    # Region with 1/8 subdivision at 2x must match 1/4 region peak amplitude (no double-triggered sample)
    peak_q = float(np.max(np.abs(audio_q[:, int(2.0 * sr) :])))
    peak_8 = float(np.max(np.abs(audio_8[:, int(2.0 * sr) :])))
    assert abs(peak_q - peak_8) < 1e-4


def test_click_multipliers_api_and_regions_fast_path_preserve_transpositions(tmp_path, monkeypatch):
    monkeypatch.setattr(server_mod, "PROJECTS_BASE_DIR", tmp_path)
    sr = 44100
    dur = 4.0
    n = int(dur * sr)
    pdir = tmp_path / "vs_cp"
    tdir = pdir / "tracks"
    tdir.mkdir(parents=True)
    save_audio_wav(tdir / "click.wav", np.zeros((2, n), dtype=np.float32), sr=sr, bit_depth=24, peak_limit=False)
    save_audio_wav(tdir / "piano.wav", np.zeros((2, n), dtype=np.float32), sr=sr, bit_depth=24, peak_limit=False)
    trans_dir = pdir / "transpositions" / "m2"
    trans_dir.mkdir(parents=True)
    (trans_dir / "piano.wav").write_bytes(b"cached_m2")

    reg = TempoRegion(
        id="r1", name="-", start_bar=1, end_bar=3,
        original_bpm=120.0, target_bpm=120.0,
        time_signature_num=4, time_signature_den=4,
        start_time_orig=0.0, end_time_orig=dur,
        start_time_quant=0.0, end_time_quant=dur,
        click_multiplier=1.0,
    )
    proj = ProjectMap(
        project_id="vs_cp",
        title="Pulse Test",
        source_filename="a.wav",
        created_at="2026-12-28T00:00:00+00:00",
        sample_rate=sr,
        count_in_bars=0,
        lead_in_bars=0,
        count_in_duration_sec=0.0,
        total_bars=2,
        total_duration_sec=dur,
        total_num_samples=n,
        config=ProcessingConfig(click=ClickSettings(count_in_bars=0)),
        regions=[reg],
        cached_transpositions=[TranspositionCacheEntry(semitones=-2, transpose_drums=False, dir_key="m2")],
        tracks=[
            StemTrackInfo(id="click", name="Click", filename="click.wav", category="guide", color="#f59e0b"),
            StemTrackInfo(id="piano", name="Teclado", filename="piano.wav", category="stem", color="#3b82f6"),
        ],
    )
    save_project_map(proj, base_dir=tmp_path)

    client = TestClient(server_mod.app)
    # Invalid multiplier rejected
    r_bad = client.put("/api/projects/vs_cp/click-multipliers", json={"region_multipliers": {"r1": 4.0}})
    assert r_bad.status_code == 400

    # Valid update keeps cached_transpositions intact
    r_ok = client.put("/api/projects/vs_cp/click-multipliers", json={"region_multipliers": {"r1": 0.5}})
    assert r_ok.status_code == 200
    body = r_ok.json()
    assert body["regions"][0]["click_multiplier"] == 0.5
    assert len(body["cached_transpositions"]) == 1
    assert (trans_dir / "piano.wav").exists()

    # PUT /regions with ONLY click_multiplier diff also preserves transpositions
    reg_2x = reg.model_copy(update={"click_multiplier": 2.0})
    r_reg = client.put("/api/projects/vs_cp/regions", json={"regions": [reg_2x.model_dump()]})
    assert r_reg.status_code == 200
    assert r_reg.json()["regions"][0]["click_multiplier"] == 2.0
    assert len(r_reg.json()["cached_transpositions"]) == 1
    assert (trans_dir / "piano.wav").exists()
