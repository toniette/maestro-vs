from __future__ import annotations

import json
import os
import time
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

import maestro_engine.pipeline as pipeline_mod
import maestro_engine.regencia_generator as reg_gen
import maestro_engine.server as server_mod
from maestro_engine.audio_io import save_audio_wav
from maestro_engine.count_in_patterns import (
    advance_click_beats,
    bpm_to_count_in_rate,
    expand_count_in_steps,
    rate_to_espeak_wpm,
)
from maestro_engine.models import (
    ClickSettings,
    CueCategory,
    CueEvent,
    ProcessingConfig,
    ProjectMap,
    RegenciaSettings,
    StemTrackInfo,
    TempoRegion,
    migrate_project_map,
)
from maestro_engine.regencia_scheduler import (
    build_regencia_schedule,
    build_regencia_schedule_with_result,
    compose_regencia_peaks_from_schedule,
    normalize_phrase_key,
)

GOLDEN_PATH = Path(__file__).parent / "fixtures" / "regencia_count_in_golden.json"


def _golden_regions() -> list[TempoRegion]:
    return [
        TempoRegion(
            id="r1",
            name="Intro",
            start_bar=1,
            end_bar=9,
            start_time_orig=0.0,
            end_time_orig=16.0,
            start_time_quant=4.0,
            end_time_quant=20.0,
            original_bpm=120.0,
            target_bpm=120.0,
            time_signature_num=4,
            time_signature_den=4,
            color="#d97706",
        )
    ]


def _count_in_cue(cue_id: str = "ci_1", bar: int = -1, beat: float = 1.0, pattern: str = "bar_1") -> CueEvent:
    return CueEvent(
        id=cue_id,
        text="Contagem",
        display_label="Contagem 4/4",
        category=CueCategory.COUNT_IN,
        cue_kind="count_in",
        count_in_pattern=pattern,
        event_bar=bar,
        event_beat=beat,
        lead_beats=0.0,
        time_quant=0.0,
        speak_time_quant=0.0,
        enabled=True,
    )


def test_shared_golden_fixture_parity():
    data = json.loads(GOLDEN_PATH.read_text(encoding="utf-8"))

    for case in data["bpm_rate_cases"]:
        rate = bpm_to_count_in_rate(case["bpm"])
        assert rate == case["expected_rate"]
        assert rate_to_espeak_wpm(rate) == case["expected_espeak_wpm"]

    for pat in data["pattern_matrix"]:
        steps = expand_count_in_steps(pat["pattern"], pat["num"])
        assert [s.word for s in steps] == pat["words"]
        assert [s.beat_offset for s in steps] == [float(o) for o in pat["offsets"]]

    for sc in data["schedule_cases"]:
        regions = [TempoRegion(**r) for r in sc["regions"]]
        cues = [CueEvent(**c) for c in sc["cues"]]
        settings = RegenciaSettings(**sc["settings"])
        res = build_regencia_schedule_with_result(
            cues=cues,
            regions=regions,
            settings=settings,
            lead_in_bars=0,
            count_in_bars_config=0,
            announcement_active=sc["announcement_active"],
            announcement_text=sc["announcement_text"],
            count_in_start_sec=0.0,
            total_duration_sec=sc["total_duration_sec"],
            clip_durations=sc["clip_durations"],
        )
        assert [c.text for c in res.clips] == sc["expected_texts"], sc["name"]
        for got, exp in zip(res.clips, sc["expected_starts"]):
            assert abs(got.start_sec - exp) <= 1e-6, f"{sc['name']}: {got.text} {got.start_sec} != {exp}"
        assert res.suppressed_cue_ids == sc["expected_suppressed_ids"], sc["name"]
        assert res.out_of_window_ids == sc["expected_out_of_window_ids"], sc["name"]
        assert res.announcement_suppressed == sc["expected_announcement_suppressed"], sc["name"]


def test_event_bar_zero_and_unknown_pattern_rejected():
    with pytest.raises(ValidationError):
        CueEvent(
            id="bad_zero",
            text="Intro",
            display_label="Intro",
            event_bar=0,
        )
    with pytest.raises(ValidationError):
        CueEvent(
            id="bad_pat",
            text="Contagem",
            display_label="Contagem",
            cue_kind="count_in",
            count_in_pattern="nonexistent_pattern",
            event_bar=-1,
        )


def test_v4_to_v5_migration_is_one_shot_and_idempotent():
    raw_v4 = {
        "schema_version": 4,
        "project_id": "vs_mig_v4",
        "title": "Old v4",
        "source_filename": "x.wav",
        "created_at": "2026-12-27T00:00:00+00:00",
        "lead_in_bars": 1,
        "lead_in_beats": 0,  # Fallback to lead_in_bars * n_beats_first
        "config": {"regencia": {"include_count_in": True, "include_structure": False}},
        "regions": [
            {
                "id": "r1", "name": "-", "start_bar": 1, "end_bar": 5,
                "original_bpm": 120.0, "target_bpm": 120.0,
                "time_signature_num": 4, "time_signature_den": 4,
            }
        ],
        "cues": [],
    }
    mig = migrate_project_map(raw_v4)
    assert mig["schema_version"] == 5
    assert len(mig["cues"]) == 1
    assert mig["cues"][0]["cue_kind"] == "count_in"
    assert mig["cues"][0]["event_bar"] == -1
    assert mig["cues"][0]["category"] == "contagem"

    # Deleting count-in and re-migrating v5 MUST NOT resurrect it
    mig["cues"] = []
    mig2 = migrate_project_map(mig)
    assert mig2["schema_version"] == 5
    assert mig2["cues"] == []


def test_advance_click_beats_zero_less_and_cross_region_fractional():
    regs = [
        TempoRegion(
            id="r1", name="A", start_bar=1, end_bar=3,
            original_bpm=100.0, target_bpm=100.0,
            time_signature_num=3, time_signature_den=4,
            start_time_orig=0.0, end_time_orig=3.6,
            start_time_quant=1.8, end_time_quant=5.4,
        ),
        TempoRegion(
            id="r2", name="B", start_bar=3, end_bar=6,
            original_bpm=120.0, target_bpm=120.0,
            time_signature_num=4, time_signature_den=4,
            start_time_orig=3.6, end_time_orig=9.6,
            start_time_quant=5.4, end_time_quant=11.4,
        ),
    ]
    # -1:3 + 1 -> 1:1 (skips Bar 0)
    assert advance_click_beats(-1, 3.0, 1.0, regs) == (1, 1.0)
    # Fractional 1.5 inside 3/4
    assert advance_click_beats(1, 1.0, 1.5, regs) == (1, 2.5)
    # Crossing from 3/4 region into 4/4 region
    assert advance_click_beats(2, 2.0, 3.0, regs) == (3, 2.0)


def test_compose_regencia_peaks_projects_mini_peaks():
    sched = build_regencia_schedule(
        cues=[
            CueEvent(
                id="c1",
                text="Refrão",
                display_label="Refrão",
                category=CueCategory.STRUCTURE,
                event_bar=2,
                event_beat=1.0,
                lead_beats=0.0,
                time_quant=6.0,
                speak_time_quant=6.0,
                enabled=True,
            )
        ],
        regions=_golden_regions(),
        settings=RegenciaSettings(include_count_in=False, speech_rate="+0%"),
        lead_in_bars=0,
        count_in_bars_config=0,
        announcement_active=False,
        announcement_text="",
        count_in_start_sec=0.0,
        total_duration_sec=10.0,
        clip_durations={normalize_phrase_key("+0%", "Refrão"): 0.5},
    )
    peaks = compose_regencia_peaks_from_schedule(
        schedule=sched,
        mini_peaks_by_key={normalize_phrase_key("+0%", "Refrão"): [0.8] * 15},
        total_duration_sec=10.0,
        volume=0.5,
        num_points=100,
    )
    assert len(peaks) == 100
    assert peaks[0] == 0.0
    # Bar 2 beat 1 in _golden_regions() (start_time_quant=4.0, 4/4 @ 120 BPM) = 6.0s -> bin 60
    assert peaks[60] == 0.4  # 0.8 * 0.5
    assert peaks[99] == 0.0


def test_truncation_fade_copies_without_mutating_cached_clip():
    src = np.ones(4410, dtype=np.float32) * 0.8
    orig = src.copy()
    seg = reg_gen._apply_truncation_fade_copy(src[:1000].copy(), 44100)
    assert np.allclose(src, orig)
    assert seg[-1] == 0.0
    assert seg[0] == pytest.approx(0.8)


def test_voice_clip_manifest_and_clip_download_endpoints(tmp_path: Path):
    reg_gen.clear_polished_clip_cache()
    reg_gen.reset_edge_tts_circuit()
    client = TestClient(server_mod.app)
    fake_clip = 0.3 * np.ones(2205, dtype=np.float32)

    with patch.object(reg_gen, "synthesize_cue_phrase_with_meta", return_value=(fake_clip, "edge-tts", 0.1)):
        resp = client.post(
            "/api/voice/clips/manifest",
            json={
                "voice": "pt-BR-AntonioNeural",
                "speech_rate": "+10%",
                "sample_rate": 22050,
                "items": [
                    {"text": "Refrão"},
                    {"text": "refrão"},  # deduplicated
                    {"text": "Um", "rate": "+22%"},
                ],
            },
        )
        assert resp.status_code == 200
        clips = resp.json()["clips"]
        assert len(clips) == 2
        key0 = clips[0]["key"]
        assert len(clips[0]["mini_peaks"]) >= 1

        dl = client.get(f"/api/voice/clip/{key0}")
        assert dl.status_code == 200
        assert dl.headers["content-type"] == "audio/wav"
        assert "immutable" in dl.headers.get("cache-control", "")
        assert dl.content[:4] == b"RIFF"

        miss = client.get("/api/voice/clip/0000000000000000")
        assert miss.status_code == 404


def test_defer_wav_skips_write_and_materializes_on_track_get(tmp_path: Path):
    pid = "vs_defer_reg"
    sr = 22050
    pdir = tmp_path / pid
    tracks_dir = pdir / "tracks"
    tracks_dir.mkdir(parents=True, exist_ok=True)
    total_samples = sr * 8
    stereo = np.zeros((2, total_samples), dtype=np.float32)
    reg_wav = tracks_dir / "regencia.wav"
    save_audio_wav(reg_wav, stereo, sr=sr, bit_depth=24, peak_limit=True)
    save_audio_wav(tracks_dir / "click.wav", stereo, sr=sr, bit_depth=24, peak_limit=True)
    old_mtime = time.time() - 20
    os.utime(reg_wav, (old_mtime, old_mtime))

    proj = ProjectMap(
        project_id=pid,
        title="Defer Test",
        source_filename="a.wav",
        created_at="2026-12-27T00:00:00+00:00",
        sample_rate=sr,
        total_bars=4,
        total_duration_sec=8.0,
        total_num_samples=total_samples,
        count_in_bars=0,
        lead_in_bars=0,
        count_in_duration_sec=0.0,
        average_bpm=120.0,
        regions=[
            TempoRegion(
                id="r1",
                name="Intro",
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
        ],
        cues=[
            CueEvent(
                id="c1",
                text="Refrão",
                display_label="Refrão",
                category=CueCategory.STRUCTURE,
                event_bar=2,
                event_beat=1.0,
                lead_beats=2.0,
                time_quant=2.0,
                speak_time_quant=1.0,
                enabled=True,
            )
        ],
        tracks=[
            StemTrackInfo(
                id="regencia",
                name="Regência",
                category="guide",
                color="#38bdf8",
                filename="regencia.wav",
                duration_sec=8.0,
                default_volume=0.95,
                default_pan=0.0,
                peaks=[0.0] * 16,
            )
        ],
        config=ProcessingConfig(
            click=ClickSettings(count_in_bars=0),
            regencia=RegenciaSettings(include_count_in=False),
        ),
    )
    pipeline_mod.save_project_map(proj, base_dir=tmp_path)

    fake_clip = np.ones(1100, dtype=np.float32) * 0.4
    with patch.object(reg_gen, "synthesize_cue_phrase_with_meta", return_value=(fake_clip, "edge-tts", 0.05)):
        with patch.object(pipeline_mod, "synthesize_cue_phrase_with_meta", return_value=(fake_clip, "edge-tts", 0.05)):
            updated = pipeline_mod.rerender_guides_only(
                project_id=pid,
                cues=proj.cues,
                base_dir=tmp_path,
                defer_regencia_wav=True,
            )
            assert updated.regencia_wav_dirty is True
            assert abs(reg_wav.stat().st_mtime - old_mtime) < 0.01

            mat = pipeline_mod.ensure_regencia_wav_materialized(pid, base_dir=tmp_path)
            assert mat.regencia_wav_dirty is False
            assert reg_wav.stat().st_mtime > old_mtime + 1.0


def test_pass1_priority_and_out_of_window_count_in():
    reg_4 = [_golden_regions()[0].model_copy(update={"start_time_quant": 2.0, "end_time_quant": 18.0})]
    res = build_regencia_schedule_with_result(
        cues=[_count_in_cue("ci_out", bar=-2), _count_in_cue("ci_ok", bar=-1)],
        regions=reg_4,
        settings=RegenciaSettings(include_count_in=False, announce_track_name=True, track_name_text="Música"),
        lead_in_bars=1,
        count_in_bars_config=0,
        announcement_active=True,
        announcement_text="Música",
        count_in_start_sec=0.0,
        total_duration_sec=18.0,
        clip_durations={normalize_phrase_key("+12%", "Música"): 1.0},
    )
    assert [s.text for s in res.clips] == ["Um", "Dois", "Três", "Quatro"]
    assert [s.start_sec for s in res.clips] == [0.0, 0.5, 1.0, 1.5]
    assert res.out_of_window_ids == ["ci_out"]
    assert res.announcement_suppressed is True
