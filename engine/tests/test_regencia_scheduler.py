from __future__ import annotations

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
    ProjectMap,
    RegenciaSettings,
    StemTrackInfo,
    TempoRegion,
)
from maestro_engine.regencia_scheduler import (
    build_regencia_schedule,
    compose_regencia_peaks_from_schedule,
    normalize_phrase_key,
)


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


def _golden_cues() -> list[CueEvent]:
    return [
        # Bar-1 structure cue whose speak_time collides with announcement (0.2 < 1.40)
        # -> shifted cleanly into free gap [1.40, 1.85] before count-in starts at 2.0s
        CueEvent(
            id="c_intro",
            text="Intro",
            display_label="Intro",
            category=CueCategory.STRUCTURE,
            event_bar=1,
            event_beat=1.0,
            lead_beats=2.0,
            time_quant=4.0,
            speak_time_quant=0.2,
            enabled=True,
        ),
        # Two closely-spaced cues (0.2s apart) — MUST stay separate sequential clips (+0.06s gap), NO composite string merge!
        CueEvent(
            id="c_refrao",
            text="Refrão",
            display_label="Refrão",
            category=CueCategory.STRUCTURE,
            event_bar=5,
            event_beat=1.0,
            lead_beats=2.0,
            time_quant=12.0,
            speak_time_quant=11.0,
            enabled=True,
        ),
        CueEvent(
            id="c_bat",
            text="Entra bateria",
            display_label="Entra bateria",
            category=CueCategory.ENTRANCE,
            event_bar=5,
            event_beat=1.0,
            lead_beats=1.6,
            time_quant=12.0,
            speak_time_quant=11.2,
            enabled=True,
        ),
        # Past total duration — skipped
        CueEvent(
            id="c_tail",
            text="Final",
            display_label="Final",
            category=CueCategory.STRUCTURE,
            event_bar=12,
            event_beat=1.0,
            lead_beats=2.0,
            time_quant=26.0,
            speak_time_quant=25.0,
            enabled=True,
        ),
    ]


def test_golden_schedule_sequential_no_merge_and_announcement_guard():
    regions = _golden_regions()
    cues = _golden_cues()
    settings = RegenciaSettings(
        voice="pt-BR-AntonioNeural",
        speech_rate="+10%",
        include_count_in=True,
        announce_track_name=True,
        track_name_text="Minha Música",
        volume=0.95,
    )
    durations = {
        normalize_phrase_key("+10%", "Minha Música"): 1.2,
        normalize_phrase_key("+18%", "Um"): 0.22,
        normalize_phrase_key("+18%", "Dois"): 0.24,
        normalize_phrase_key("+18%", "Três"): 0.24,
        normalize_phrase_key("+18%", "Quatro"): 0.26,
        normalize_phrase_key("+10%", "Intro"): 0.45,
        normalize_phrase_key("+10%", "Refrão"): 0.50,
        normalize_phrase_key("+10%", "Entra bateria"): 0.70,
    }
    sched = build_regencia_schedule(
        cues=cues,
        regions=regions,
        settings=settings,
        lead_in_bars=2,
        count_in_bars_config=1,
        announcement_active=True,
        announcement_text="Minha Música",
        count_in_start_sec=2.0,
        total_duration_sec=20.0,
        clip_durations=durations,
        announcement_is_beep=False,
    )

    assert [s.text for s in sched] == [
        "Minha Música",
        "Um",
        "Dois",
        "Três",
        "Quatro",
        "Intro",
        "Refrão",
        "Entra bateria",
    ]
    assert sched[0].start_sec == 0.05
    assert sched[0].max_duration_sec == 1.87  # (2.0 - 0.08) - 0.05
    assert sched[1].start_sec == 2.0
    assert sched[4].start_sec == 3.5
    # Bar-1 Intro shifted after announcement guard (0.05 + 1.2 + 0.15 = 1.40)
    assert abs(sched[5].start_sec - 1.4) < 1e-6
    # Adjacent cues MUST stay separate with +0.06s gap (11.0 + 0.50 + 0.06 = 11.56)
    assert abs(sched[6].start_sec - 11.0) < 1e-6
    assert abs(sched[7].start_sec - 11.56) < 1e-6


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
                time_quant=5.0,
                speak_time_quant=5.0,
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
    assert peaks[50] == 0.4  # 0.8 * 0.5
    assert peaks[99] == 0.0


def test_voice_clip_manifest_and_clip_download_endpoints(tmp_path: Path):
    reg_gen.clear_polished_clip_cache()
    client = TestClient(server_mod.app)
    fake_clip = (0.3 * np.ones(2205, dtype=np.float32))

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
                    {"text": "Um", "rate": "+18%"},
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
                default_pan=-1.0,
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


def test_golden_negative_bar_extra_head_beats_cases():
    settings_no_ann = RegenciaSettings(
        voice="pt-BR-AntonioNeural",
        speech_rate="+10%",
        include_count_in=True,
        announce_track_name=False,
        volume=0.95,
    )
    settings_ann = settings_no_ann.model_copy(
        update={"announce_track_name": True, "track_name_text": "Minha Música"}
    )
    durations = {
        normalize_phrase_key("+10%", "Minha Música"): 1.2,
        normalize_phrase_key("+18%", "Um"): 0.22,
        normalize_phrase_key("+18%", "Dois"): 0.24,
        normalize_phrase_key("+18%", "Três"): 0.24,
        normalize_phrase_key("+18%", "Quatro"): 0.26,
        normalize_phrase_key("+10%", "Intro"): 0.45,
    }

    # Case A: extra_head_beats = 2 (< 1 full bar, count_in_bars=0) -> Click-only (no spoken count-in)
    reg_2 = [_golden_regions()[0].model_copy(update={"start_time_quant": 1.0, "end_time_quant": 17.0})]
    sched_2 = build_regencia_schedule(
        cues=[],
        regions=reg_2,
        settings=settings_no_ann,
        lead_in_bars=1,
        count_in_bars_config=0,
        announcement_active=False,
        announcement_text="",
        count_in_start_sec=0.0,
        total_duration_sec=17.0,
        clip_durations=durations,
        total_lead_in_beats=2,
    )
    assert sched_2 == []

    # Case B: extra_head_beats = 4 (== 1 full bar, count_in_bars=0) -> spoken count-in auto-activates at -1:1 (0.0s)
    reg_4 = [_golden_regions()[0].model_copy(update={"start_time_quant": 2.0, "end_time_quant": 18.0})]
    sched_4 = build_regencia_schedule(
        cues=[],
        regions=reg_4,
        settings=settings_no_ann,
        lead_in_bars=1,
        count_in_bars_config=0,
        announcement_active=False,
        announcement_text="",
        count_in_start_sec=0.0,
        total_duration_sec=18.0,
        clip_durations=durations,
        total_lead_in_beats=4,
    )
    assert [s.text for s in sched_4] == ["Um", "Dois", "Três", "Quatro"]
    assert [s.start_sec for s in sched_4] == [0.0, 0.5, 1.0, 1.5]

    # Case C: extra_head_beats = 8 (count_in_bars=0) + announcement fixed at 0.05s, count-in anchored at -1:1 (2.0s)
    sched_8 = build_regencia_schedule(
        cues=[_golden_cues()[0]],
        regions=_golden_regions(),
        settings=settings_ann,
        lead_in_bars=2,
        count_in_bars_config=0,
        announcement_active=True,
        announcement_text="Minha Música",
        count_in_start_sec=2.0,
        total_duration_sec=20.0,
        clip_durations=durations,
        total_lead_in_beats=8,
    )
    assert [s.text for s in sched_8] == ["Minha Música", "Um", "Dois", "Três", "Quatro", "Intro"]
    assert sched_8[0].start_sec == 0.05
    assert [s.start_sec for s in sched_8[1:5]] == [2.0, 2.5, 3.0, 3.5]
    assert abs(sched_8[5].start_sec - 1.4) < 1e-6
