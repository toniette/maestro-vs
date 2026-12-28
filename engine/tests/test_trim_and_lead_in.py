from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from maestro_engine import audio_io, pipeline, regencia_generator, tempo_quantizer
from maestro_engine.audio_trimmer import (
    compute_source_peaks_db,
    detect_conservative_trim_bounds,
    detect_tail_click_stop_sample,
    resolve_effective_trim,
)
from maestro_engine.click_generator import generate_click_track
from maestro_engine.exporter import export_project_multitrack
from maestro_engine.lead_in_planner import MAX_EXTRA_ANNOUNCEMENT_BARS, plan_lead_in
from maestro_engine.models import (
    ClickSettings,
    CueCategory,
    CueEvent,
    ExportRequest,
    ProcessingConfig,
    RegenciaSettings,
    SeparationEngine,
    TempoRegion,
    TrimSettings,
    migrate_project_map,
)
from maestro_engine.stems_catalog import CANONICAL_STEMS


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _make_pulsed_song(sr: int = 44100, bpm: float = 120.0, duration_sec: float = 16.0) -> np.ndarray:
    n = int(round(duration_sec * sr))
    t = np.arange(n, dtype=np.float32) / float(sr)
    sig = np.zeros(n, dtype=np.float32)
    beat_dur = 60.0 / bpm
    b_idx = 0
    while b_idx * beat_dur < duration_sec - 0.1:
        s0 = int(round(b_idx * beat_dur * sr))
        ln = min(int(0.18 * sr), n - s0)
        tt = np.arange(ln, dtype=np.float32) / float(sr)
        freq = 110.0 if b_idx % 4 == 0 else 220.0
        sig[s0 : s0 + ln] += 0.45 * np.sin(2.0 * np.pi * freq * tt) * np.exp(-tt * 20.0)
        b_idx += 1
    sig += 0.12 * np.sin(2.0 * np.pi * 330.0 * t)
    return np.stack([sig, sig], axis=0).astype(np.float32)


def test_conservative_trim_preserves_soft_fade_in_and_reverb_tail():
    sr = 44100
    rng = np.random.default_rng(7)
    head_silence = (10 ** (-62.0 / 20.0)) * rng.standard_normal((2, int(2.5 * sr))).astype(np.float32)
    # Soft -30 dBFS fade-in over 0.6s
    fade_len = int(0.6 * sr)
    t_fade = np.linspace(0.0, 1.0, fade_len, dtype=np.float32)
    soft_intro = (0.032 * t_fade * np.sin(2.0 * np.pi * 440.0 * np.arange(fade_len) / sr)).astype(np.float32)
    soft_intro_st = np.stack([soft_intro, soft_intro], axis=0)

    body = _make_pulsed_song(sr=sr, bpm=120.0, duration_sec=6.0)
    # Decaying reverb tail over 2.5s
    tail_len = int(2.5 * sr)
    t_tail = np.arange(tail_len, dtype=np.float32) / float(sr)
    reverb = (0.20 * np.exp(-t_tail * 2.1) * np.sin(2.0 * np.pi * 330.0 * t_tail)).astype(np.float32)
    reverb_st = np.stack([reverb, reverb], axis=0)
    end_silence = (10 ** (-65.0 / 20.0)) * rng.standard_normal((2, int(3.0 * sr))).astype(np.float32)

    full = np.concatenate([head_silence, soft_intro_st, body, reverb_st, end_silence], axis=1)
    analysis = detect_conservative_trim_bounds(full, sr=sr)

    head_start_true = head_silence.shape[1]
    reverb_end_true = head_silence.shape[1] + fade_len + body.shape[1] + int(1.2 * sr)
    assert analysis.bailout_reason is None
    assert 0 < analysis.auto_start_sample <= head_start_true + int(0.25 * sr)
    assert analysis.auto_end_sample is not None
    assert reverb_end_true <= analysis.auto_end_sample < full.shape[1]

    peaks_db = compute_source_peaks_db(full, num_bins=400, floor_db=-72.0)
    assert len(peaks_db) == 400
    assert all(0.0 <= p <= 1.0 for p in peaks_db)


def test_conservative_trim_tight_and_all_silent_bailout():
    sr = 44100
    tight = _make_pulsed_song(sr=sr, bpm=120.0, duration_sec=6.0)
    tight_analysis = detect_conservative_trim_bounds(tight, sr=sr)
    assert tight_analysis.auto_start_sample == 0
    assert tight_analysis.auto_end_sample == tight.shape[1]

    silent = np.zeros((2, int(5.0 * sr)), dtype=np.float32)
    silent_analysis = detect_conservative_trim_bounds(silent, sr=sr)
    assert silent_analysis.auto_start_sample == 0
    assert silent_analysis.auto_end_sample == silent.shape[1]
    assert silent_analysis.bailout_reason == "all_silent"


def test_lead_in_planner_oq2_c_combinations_and_anti_beep():
    sr = 44100
    reg = TempoRegion(
        id="reg_1",
        name="Intro",
        start_bar=1,
        end_bar=5,
        original_bpm=120.0,
        target_bpm=120.0,  # 1 bar = 2.0s in 4/4
        time_signature_num=4,
        time_signature_den=4,
    )

    def _measure_short(text: str, voice: str, rate: str, _sr: int):
        return 1.0, "edge-tts"  # needs 0.05 + 1.0 + 0.25 = 1.3s -> 1 bar

    def _measure_long(text: str, voice: str, rate: str, _sr: int):
        return 3.0, "edge-tts"  # needs 3.3s -> 2 bars

    def _measure_beep(text: str, voice: str, rate: str, _sr: int):
        return 0.16, "beep_fallback"

    def _measure_espeak(text: str, voice: str, rate: str, _sr: int):
        return 1.0, "espeak-ng"

    # 1) Disabled / empty
    p_off = plan_lead_in(
        ClickSettings(count_in_bars=2),
        RegenciaSettings(announce_track_name=False, track_name_text="Então Foge"),
        reg,
        sr,
        measure_tts_fn=_measure_short,
    )
    assert p_off.announcement_active is False
    assert p_off.total_lead_in_bars == 2
    assert p_off.reused_bars == 0 and p_off.extra_announcement_bars == 0

    # 2) count_in=0, enabled
    p_zero = plan_lead_in(
        ClickSettings(count_in_bars=0),
        RegenciaSettings(announce_track_name=True, track_name_text="Então Foge"),
        reg,
        sr,
        measure_tts_fn=_measure_short,
    )
    assert p_zero.announcement_active is True
    assert p_zero.reused_bars == 0 and p_zero.extra_announcement_bars == 1
    assert p_zero.total_lead_in_bars == 1

    # 3) count_in=1, include_count_in=True -> cannot reuse spoken bar, expands by 1
    p_one = plan_lead_in(
        ClickSettings(count_in_bars=1),
        RegenciaSettings(include_count_in=True, announce_track_name=True, track_name_text="Então Foge"),
        reg,
        sr,
        measure_tts_fn=_measure_short,
    )
    assert p_one.reused_bars == 0 and p_one.extra_announcement_bars == 1
    assert p_one.total_lead_in_bars == 2
    assert p_one.count_in_bars_config == 1

    # 4) count_in=2, include_count_in=True -> reuses bar 1 for short title, expands by 1 for long title
    p_two_short = plan_lead_in(
        ClickSettings(count_in_bars=2),
        RegenciaSettings(include_count_in=True, announce_track_name=True, track_name_text="Então Foge"),
        reg,
        sr,
        measure_tts_fn=_measure_short,
    )
    assert p_two_short.reused_bars == 1 and p_two_short.extra_announcement_bars == 0
    assert p_two_short.total_lead_in_bars == 2

    p_two_long = plan_lead_in(
        ClickSettings(count_in_bars=2),
        RegenciaSettings(include_count_in=True, announce_track_name=True, track_name_text="Título Bem Longo"),
        reg,
        sr,
        measure_tts_fn=_measure_long,
    )
    assert p_two_long.reused_bars == 1 and p_two_long.extra_announcement_bars == 1
    assert p_two_long.total_lead_in_bars == 3

    # 5) Wave 1 decouples plan_lead_in() from include_count_in: always reserves 1 bar when count_in_bars >= 1
    p_two_nocount = plan_lead_in(
        ClickSettings(count_in_bars=2),
        RegenciaSettings(include_count_in=False, announce_track_name=True, track_name_text="Título Bem Longo"),
        reg,
        sr,
        measure_tts_fn=_measure_long,
    )
    assert p_two_nocount.reused_bars == 1 and p_two_nocount.extra_announcement_bars == 1
    assert p_two_nocount.total_lead_in_bars == 3

    # 6) Anti-beep fallback suppresses announcement and emits warning
    p_beep = plan_lead_in(
        ClickSettings(count_in_bars=1),
        RegenciaSettings(announce_track_name=True, track_name_text="Então Foge"),
        reg,
        sr,
        measure_tts_fn=_measure_beep,
    )
    assert p_beep.announcement_active is False
    assert p_beep.total_lead_in_bars == 1
    assert any("bip" in w.lower() for w in p_beep.warnings)

    # 7) Offline espeak emits duration variance warning
    p_espeak = plan_lead_in(
        ClickSettings(count_in_bars=1),
        RegenciaSettings(announce_track_name=True, track_name_text="Então Foge"),
        reg,
        sr,
        measure_tts_fn=_measure_espeak,
    )
    assert p_espeak.announcement_active is True
    assert any("espeak-ng" in w.lower() for w in p_espeak.warnings)

    # 8) Cap MAX_EXTRA_ANNOUNCEMENT_BARS
    p_huge = plan_lead_in(
        ClickSettings(count_in_bars=1),
        RegenciaSettings(announce_track_name=True, track_name_text="Frase gigante " * 5),
        reg,
        sr,
        measure_tts_fn=lambda *_: (25.0, "edge-tts"),
    )
    assert p_huge.extra_announcement_bars == MAX_EXTRA_ANNOUNCEMENT_BARS


def test_non_destructive_trim_pickup_clamp_and_announcement_escalation(tmp_path: Path, monkeypatch):
    sr = 44100
    rng = np.random.default_rng(12)
    head_noise = (0.004 * rng.standard_normal((2, int(2.2 * sr)))).astype(np.float32)  # ~-48 dBFS noise
    song = _make_pulsed_song(sr=sr, bpm=120.0, duration_sec=16.0)
    tail_silence = np.zeros((2, int(3.0 * sr)), dtype=np.float32)
    full = np.concatenate([head_noise, song, tail_silence], axis=1)

    src_wav = tmp_path / "src_trim.wav"
    audio_io.save_audio_wav(src_wav, full, sr=sr, bit_depth=24, peak_limit=False)
    projects_dir = tmp_path / "projects"

    # Fake deterministic TTS clip (0.9s sine, non-beep) so test never needs network
    def _fake_synth_meta(text: str, voice: str, rate: str, _sr: int, cache_dir=None):
        ln = int(0.9 * _sr)
        t = np.arange(ln, dtype=np.float32) / float(_sr)
        clip = (0.25 * np.sin(2.0 * np.pi * 240.0 * t)).astype(np.float32)
        return clip, "edge-tts", 0.9

    monkeypatch.setattr(regencia_generator, "synthesize_cue_phrase_with_meta", _fake_synth_meta)
    monkeypatch.setattr(pipeline, "measure_cue_phrase_duration", lambda text, v, r, s: (0.9, "edge-tts"))

    proj = pipeline.run_full_pipeline(
        source_audio_path=src_wav,
        title="Trim Non-Destructive",
        config=ProcessingConfig(
            separation_engine=SeparationEngine.FAST_DSP,
            click=ClickSettings(count_in_bars=1, stop_before_tail=True),
            regencia=RegenciaSettings(voice="pt-BR-AntonioNeural", announce_track_name=False, track_name_text=""),
            trim=TrimSettings(enabled=True, mode="auto", tail_fade_out_ms=120),
        ),
        base_dir=projects_dir,
    )

    pdir = projects_dir / proj.project_id
    raw_hashes_before = {
        p.name: (_sha256(p), sf.info(str(p)).frames)
        for p in sorted((pdir / "raw_stems").glob("*.wav"))
    }
    src_hash_before = (_sha256(pdir / "source.wav"), sf.info(str(pdir / "source.wav")).frames)

    # Exact 0-sample parity across all 8 Studio WAVs
    studio_frames = {tr.filename: sf.info(str(pdir / "tracks" / tr.filename)).frames for tr in proj.tracks}
    assert len(set(studio_frames.values())) == 1

    # Customize region & cue before lightweight recalc
    proj.regions[0].name = "Região Editada"
    custom_cue = CueEvent(
        id="cue_custom",
        text="Atenção banda",
        display_label="Atenção",
        category=CueCategory.CUSTOM,
        event_bar=2,
        event_beat=1.0,
        lead_beats=1.0,
    )
    proj.cues.append(custom_cue)
    pipeline.save_project_map(proj, base_dir=projects_dir)

    # Forbid neural separation during lightweight trim & lead-in edits
    def _forbid_sep(*args, **kwargs):
        raise AssertionError("Separation must NOT run on lightweight trim / announcement recalculation")

    monkeypatch.setattr(pipeline, "separate_stems_with_result", _forbid_sep)

    # Auto mode stays clamped <= first_beat_orig_sample to protect Bar 1
    first_beat_sample = int(round(proj.beat_times_orig[0] * sr))
    auto_past = TrimSettings(enabled=True, mode="auto", start_sample=first_beat_sample + sr * 2)
    eff_auto_start, _ = resolve_effective_trim(
        proj.trim_analysis, auto_past, proj.source_num_samples, first_beat_sample, sr=sr
    )
    assert eff_auto_start <= first_beat_sample

    # Phase 3: Manual mode allows free head trim PAST Bar 1 (phase-locked non-destructive re-anchoring)
    manual_trim = TrimSettings(
        enabled=True,
        mode="manual",
        start_sample=first_beat_sample + sr * 2,
        end_sample=proj.source_num_samples - sr,
        tail_fade_out_ms=100,
    )
    eff_start, _ = resolve_effective_trim(
        proj.trim_analysis, manual_trim, proj.source_num_samples, first_beat_sample, sr=sr
    )
    assert eff_start == first_beat_sample + sr * 2

    trimmed_proj = pipeline.rerender_trim_and_lead_in(
        project_id=proj.project_id,
        trim_settings=manual_trim,
        base_dir=projects_dir,
    )
    assert trimmed_proj.regions[0].name == "Região Editada"
    assert any(c.id == "cue_custom" for c in trimmed_proj.cues)
    assert trimmed_proj.trimmed_leading_bars >= 1
    assert trimmed_proj.head_overhang_sec > 0.5
    assert len(trimmed_proj.orig_to_quant_anchors) >= 2
    assert trimmed_proj.processing_telemetry.trimmed_head_past_bar1 is True
    assert trimmed_proj.processing_telemetry.shifted_bars == trimmed_proj.trimmed_leading_bars
    assert trimmed_proj.processing_telemetry.head_trim_sec == pytest.approx(eff_start / sr, abs=0.01)

    # Expanding start back to 0 restores all leading bars and cues non-destructively
    restored_proj = pipeline.rerender_trim_and_lead_in(
        project_id=proj.project_id,
        trim_settings=TrimSettings(enabled=True, mode="manual", start_sample=0, end_sample=proj.source_num_samples, tail_fade_out_ms=100),
        base_dir=projects_dir,
    )
    assert restored_proj.trimmed_leading_bars == 0
    assert any(c.id == "cue_custom" for c in restored_proj.cues)

    # Re-apply manual trim before checking announcement escalation parity
    trimmed_proj = pipeline.rerender_trim_and_lead_in(
        project_id=proj.project_id,
        trim_settings=manual_trim,
        base_dir=projects_dir,
    )

    # Enable Track Name announcement on count_in_bars=1 -> escalates rerender_guides_only to 8-track rebuild
    new_reg = trimmed_proj.config.regencia.model_copy(
        update={"announce_track_name": True, "track_name_text": "Então Foge"}
    )
    announced_proj = pipeline.rerender_guides_only(
        project_id=proj.project_id,
        regencia_settings=new_reg,
        base_dir=projects_dir,
    )
    assert announced_proj.config.click.count_in_bars == 1
    assert announced_proj.lead_in_bars == 2
    assert announced_proj.announcement_bars == 1

    # Verify exact 0-sample parity across all 8 Studio WAVs after escalation
    studio_frames_after = {
        tr.filename: sf.info(str(pdir / "tracks" / tr.filename)).frames for tr in announced_proj.tracks
    }
    assert len(set(studio_frames_after.values())) == 1

    # Verify raw_stems/ and source.wav are byte-identical (immutable)
    raw_hashes_after = {
        p.name: (_sha256(p), sf.info(str(p)).frames)
        for p in sorted((pdir / "raw_stems").glob("*.wav"))
    }
    src_hash_after = (_sha256(pdir / "source.wav"), sf.info(str(pdir / "source.wav")).frames)
    assert raw_hashes_after == raw_hashes_before
    assert src_hash_after == src_hash_before

    # Export at 48 kHz -> exact 0-sample parity and mapa_vs.json omits source_peaks_db
    exp_dir = tmp_path / "export_48k"
    _, files = export_project_multitrack(
        project_dir=pdir,
        project_map=announced_proj,
        request=ExportRequest(output_dir=str(exp_dir), sample_rate=48000, bit_depth=24, as_zip=False),
    )
    exp_frames = {f: sf.info(str(exp_dir / f)).frames for f in files if f.endswith(".wav")}
    assert len(set(exp_frames.values())) == 1
    mapa = json.loads((exp_dir / "mapa_vs.json").read_text(encoding="utf-8"))
    assert "source_peaks_db" not in mapa


def test_pickup_splice_clamped_to_trim_start():
    sr = 44100
    n = 6 * sr
    stem = np.zeros((2, n), dtype=np.float32)
    # Loud unwanted pre-song noise in [0, 1.0s), clean music from 1.0s onward
    stem[:, :sr] = 0.5
    stem[:, sr:] = 0.2
    analysis = tempo_quantizer.TempoAnalysisResult(
        regions=[
            TempoRegion(
                id="reg_1",
                name="R1",
                start_bar=1,
                end_bar=3,
                original_bpm=120.0,
                target_bpm=120.0,
                start_time_orig=0.0,
                end_time_orig=6.0,
                start_time_quant=2.0,
                end_time_quant=6.0,
            )
        ],
        beat_times_orig=[2.0, 2.5, 3.0, 3.5],
        beat_times_quant=[2.0, 2.5, 3.0, 3.5],
        bar_start_times_quant=[2.0, 4.0],
        bpm_curve=[],
        count_in_duration_sec=2.0,
        total_bars=2,
        total_duration_quant=6.0,
        average_bpm=120.0,
        timemap_pairs=[(0, 0), (4 * sr, 4 * sr)],
        first_beat_orig_sec=2.0,
    )
    out = tempo_quantizer.quantize_stems(
        {"drums": stem},
        analysis,
        sr=sr,
        lead_in_samples=2 * sr,
        trim_start_sample=int(1.5 * sr),  # excludes [0, 1.5s) including the loud noise
        trim_end_sample=n,
        total_target_samples=6 * sr,
    )
    # First 1.5s of lead-in must be exact digital silence (zero leaked noise)
    assert float(np.max(np.abs(out["drums"][:, : int(1.4 * sr)]))) == 0.0
    # Pickup [1.5s..2.0s) is preserved right before Bar 1 (2.0s)
    assert float(np.max(np.abs(out["drums"][:, int(1.6 * sr) : int(1.95 * sr)]))) > 0.1


def test_early_click_stop_before_decay_tail():
    sr = 44100
    lead_in_samples = 2 * sr  # 1 bar @ 120 BPM
    reg = TempoRegion(
        id="reg_1",
        name="R1",
        start_bar=1,
        end_bar=5,  # 8s music (total 10s with lead-in)
        original_bpm=120.0,
        target_bpm=120.0,
        start_time_quant=2.0,
        end_time_quant=10.0,
    )
    total_samples = 10 * sr
    # Active audio for 4s (bars 1-2), then decaying reverb tail for 4s (bars 3-4)
    mix = np.zeros((2, total_samples), dtype=np.float32)
    mix[:, 2 * sr : 6 * sr] = 0.35
    tail_len = 4 * sr
    t_tail = np.arange(tail_len, dtype=np.float32) / float(sr)
    mix[:, 6 * sr :] = (0.18 * np.exp(-t_tail * 2.5)).astype(np.float32)

    stems = {k: (mix if k == "other" else np.zeros_like(mix)) for k in CANONICAL_STEMS}
    stop_sample = detect_tail_click_stop_sample(stems, [reg], lead_in_samples, total_samples, sr)
    assert stop_sample < total_samples - int(1.5 * sr)

    click = generate_click_track(
        regions=[reg],
        total_duration_sec=total_samples / float(sr),
        count_in_bars=1,
        sr=sr,
        settings=ClickSettings(count_in_bars=1, stop_before_tail=True),
        total_target_samples=total_samples,
        click_stop_sample=stop_sample,
    )
    assert click.shape == (2, total_samples)
    # After click hit decay (~100 ms past stop_sample), Click must be exact digital silence
    assert float(np.max(np.abs(click[:, stop_sample + int(0.1 * sr) :]))) == 0.0


def test_atomic_rollback_on_render_error(tmp_path: Path, monkeypatch):
    sr = 44100
    song = _make_pulsed_song(sr=sr, bpm=120.0, duration_sec=10.0)
    src_wav = tmp_path / "song.wav"
    audio_io.save_audio_wav(src_wav, song, sr=sr, bit_depth=24, peak_limit=False)
    projects_dir = tmp_path / "projects"

    proj = pipeline.run_full_pipeline(
        source_audio_path=src_wav,
        title="Rollback Trim",
        config=ProcessingConfig(
            separation_engine=SeparationEngine.FAST_DSP,
            click=ClickSettings(count_in_bars=1),
            regencia=RegenciaSettings(voice="offline-espeak-pt-br"),
            trim=TrimSettings(enabled=True, mode="auto"),
        ),
        base_dir=projects_dir,
    )
    tracks_dir = projects_dir / proj.project_id / "tracks"
    before = {p.name: _sha256(p) for p in sorted(tracks_dir.glob("*.wav"))}

    real_build = pipeline._build_track_infos
    calls = {"n": 0}

    def _boom(*args, **kwargs):
        calls["n"] += 1
        raise RuntimeError("Injected disk write failure")

    monkeypatch.setattr(pipeline, "_build_track_infos", _boom)
    with pytest.raises(RuntimeError, match="Injected disk write failure"):
        pipeline.rerender_trim_and_lead_in(
            project_id=proj.project_id,
            trim_settings=TrimSettings(enabled=False, mode="manual", start_sample=0),
            base_dir=projects_dir,
        )
    monkeypatch.setattr(pipeline, "_build_track_infos", real_build)

    after = {p.name: _sha256(p) for p in sorted(tracks_dir.glob("*.wav"))}
    assert after == before
    assert calls["n"] == 1


def test_v2_to_v3_migration_is_noop():
    v2 = {
        "schema_version": 2,
        "project_id": "vs_v2",
        "title": "Projeto v2",
        "source_filename": "song.wav",
        "created_at": "2026-12-27T00:00:00Z",
        "sample_rate": 44100,
        "count_in_bars": 2,
        "count_in_duration_sec": 4.0,
        "config": {"separation_engine": "bs_roformer_cascade", "click": {"count_in_bars": 2}},
    }
    migrated = migrate_project_map(v2)
    assert migrated["schema_version"] == 5
    assert migrated["config"]["trim"]["enabled"] is False
    assert migrated["config"]["trim"]["extra_head_beats"] == 0
    assert migrated["config"]["regencia"]["announce_track_name"] is False
    assert migrated["config"]["click"]["stop_before_tail"] is False
    assert migrated["lead_in_bars"] == 2
    assert migrated["import_mode"] == "single_separated"
    assert migrated["source_channel_mode"] == "stereo"
    assert migrated["has_original_regencia"] is False
    assert migrated["active_regencia_source"] == "generated"


def test_put_trim_endpoint_accepts_wrapped_and_bare_payloads(monkeypatch):
    from fastapi.testclient import TestClient
    from maestro_engine import server

    captured = []

    def _fake_rerender(project_id, trim_settings, click_settings=None, base_dir=None):
        captured.append((project_id, trim_settings, click_settings))
        from maestro_engine.models import ProjectMap

        return ProjectMap(
            project_id=project_id,
            title="Fake",
            source_filename="s.wav",
            created_at="2026-12-28T00:00:00Z",
            sample_rate=44100,
        )

    monkeypatch.setattr(server, "rerender_trim_and_lead_in", _fake_rerender)
    monkeypatch.setattr(server, "_ensure_project_not_busy", lambda _pid: None)

    client = TestClient(server.app)

    # 1) Unified wrapped payload { trim, click }
    resp_wrapped = client.put(
        "/api/projects/vs_test/trim",
        json={
            "trim": {"enabled": True, "mode": "manual", "start_sample": 1000, "end_sample": 50000, "tail_fade_out_ms": 80, "extra_head_beats": 4},
            "click": {"count_in_bars": 2, "stop_before_tail": True},
        },
    )
    assert resp_wrapped.status_code == 200
    assert len(captured) == 1
    assert captured[0][0] == "vs_test"
    assert captured[0][1].start_sample == 1000
    assert captured[0][1].extra_head_beats == 4
    assert captured[0][1].mode == "manual"
    assert captured[0][2] is not None
    assert captured[0][2].count_in_bars == 2
    assert captured[0][2].stop_before_tail is True

    # 2) Backwards-compatible bare TrimSettings payload
    resp_bare = client.put(
        "/api/projects/vs_test/trim",
        json={"enabled": True, "mode": "auto", "start_sample": 0, "tail_fade_out_ms": 120},
    )
    assert resp_bare.status_code == 200
    assert len(captured) == 2
    assert captured[1][1].mode == "auto"
    assert captured[1][2] is None


def test_extra_head_beats_meters_clamp_auto_countin_and_announcement():
    sr = 44100

    # Clamp at 2 * time_signature_num across 4/4, 3/4, 6/8
    for ts_num, ts_den in ((4, 4), (3, 4), (6, 8)):
        reg = TempoRegion(
            id=f"r_{ts_num}_{ts_den}",
            name="Intro",
            start_bar=1,
            end_bar=5,
            original_bpm=120.0,
            target_bpm=120.0,
            time_signature_num=ts_num,
            time_signature_den=ts_den,
        )
        p_clamped = plan_lead_in(
            ClickSettings(count_in_bars=0),
            RegenciaSettings(include_count_in=True, announce_track_name=False),
            reg,
            sr,
            extra_head_beats=99,
        )
        assert p_clamped.extra_head_beats == 2 * ts_num
        assert p_clamped.total_lead_in_beats == 2 * ts_num
        assert p_clamped.spoken_count_in_active is True
        beat_dur = 60.0 / 120.0
        bar_dur = ts_num * beat_dur
        lead_in_sec = p_clamped.lead_in_samples / float(sr)
        assert p_clamped.count_in_start_sec == pytest.approx(lead_in_sec - bar_dur, abs=0.002)

    reg_44 = TempoRegion(
        id="r44",
        name="Intro",
        start_bar=1,
        end_bar=5,
        original_bpm=120.0,
        target_bpm=120.0,
        time_signature_num=4,
        time_signature_den=4,
    )

    # count_in_bars=0 + 2 extra beats (< 1 full bar) -> Click-only (no spoken count-in)
    p_partial = plan_lead_in(
        ClickSettings(count_in_bars=0),
        RegenciaSettings(include_count_in=True, announce_track_name=False),
        reg_44,
        sr,
        extra_head_beats=2,
    )
    assert p_partial.total_lead_in_beats == 2
    assert p_partial.spoken_count_in_active is False
    assert p_partial.lead_in_samples == int(round(1.0 * sr))

    # count_in_bars=0 + 4 extra beats (== 1 full bar) -> auto-activates spoken count-in on -1:1 (0.0s)
    p_one_bar = plan_lead_in(
        ClickSettings(count_in_bars=0),
        RegenciaSettings(include_count_in=True, announce_track_name=False),
        reg_44,
        sr,
        extra_head_beats=4,
    )
    assert p_one_bar.total_lead_in_beats == 4
    assert p_one_bar.spoken_count_in_active is True
    assert p_one_bar.count_in_start_sec == pytest.approx(0.0, abs=1e-4)

    # count_in_bars=0 + 6 extra beats + announcement -> count-in anchored at -1:1, announcement fixed at 0.05s
    p_ann = plan_lead_in(
        ClickSettings(count_in_bars=0),
        RegenciaSettings(include_count_in=True, announce_track_name=True, track_name_text="Então Foge"),
        reg_44,
        sr,
        measure_tts_fn=lambda *_: (0.9, "edge-tts"),
        extra_head_beats=6,
    )
    assert p_ann.spoken_count_in_active is True
    assert p_ann.extra_head_beats == 6
    assert p_ann.total_lead_in_beats == 10  # 1 bar announcement (4) + 6 extra beats
    lead_in_sec = p_ann.lead_in_samples / float(sr)
    assert p_ann.count_in_start_sec == pytest.approx(lead_in_sec - 2.0, abs=0.002)
    assert p_ann.announcement_window_end_sec < p_ann.count_in_start_sec


def test_click_backward_anchored_accent_partial_negative_bar():
    sr = 44100
    beat_dur = 0.5  # 120 BPM
    lead_in_beats = 6  # -2:3, -2:4, -1:1 (accent), -1:2, -1:3, -1:4, then 1:1 (accent) at 3.0s
    lead_in_sec = lead_in_beats * beat_dur
    reg = TempoRegion(
        id="r1",
        name="R1",
        start_bar=1,
        end_bar=3,
        original_bpm=120.0,
        target_bpm=120.0,
        time_signature_num=4,
        time_signature_den=4,
        start_time_quant=lead_in_sec,
        end_time_quant=lead_in_sec + 4.0,
    )
    total_samples = int(round((lead_in_sec + 4.0) * sr))
    click = generate_click_track(
        regions=[reg],
        total_duration_sec=total_samples / float(sr),
        count_in_bars=2,
        sr=sr,
        settings=ClickSettings(count_in_bars=0),
        total_target_samples=total_samples,
        lead_in_beats=lead_in_beats,
    )

    def _beat_peak(t_sec: float) -> float:
        s0 = max(0, int(round(t_sec * sr)))
        s1 = min(total_samples, s0 + int(0.05 * sr))
        return float(np.max(np.abs(click[:, s0:s1])))

    p_neg2_3 = _beat_peak(0.0)
    p_neg2_4 = _beat_peak(0.5)
    p_neg1_1 = _beat_peak(1.0)
    p_bar1_1 = _beat_peak(3.0)

    assert p_neg2_3 > 0.1
    assert p_neg2_4 > 0.1
    # Downbeats (-1:1 and 1:1) carry hi_hit accent and exceed non-downbeats (-2:3, -2:4)
    assert p_neg1_1 > p_neg2_3 + 0.05
    assert p_neg1_1 > p_neg2_4 + 0.05
    assert p_neg1_1 == pytest.approx(p_bar1_1, abs=0.05)


def test_extra_head_beats_pipeline_parity_and_mutual_exclusion(tmp_path: Path, monkeypatch):
    sr = 44100
    song = _make_pulsed_song(sr=sr, bpm=120.0, duration_sec=10.0)
    src_wav = tmp_path / "song_neg.wav"
    audio_io.save_audio_wav(src_wav, song, sr=sr, bit_depth=24, peak_limit=False)
    projects_dir = tmp_path / "projects"

    def _fake_synth_meta(text: str, voice: str, rate: str, _sr: int, cache_dir=None):
        ln = int(0.35 * _sr)
        t = np.arange(ln, dtype=np.float32) / float(_sr)
        return (0.25 * np.sin(2.0 * np.pi * 240.0 * t)).astype(np.float32), "edge-tts", 0.35

    monkeypatch.setattr(regencia_generator, "synthesize_cue_phrase_with_meta", _fake_synth_meta)
    monkeypatch.setattr(pipeline, "measure_cue_phrase_duration", lambda text, v, r, s: (0.35, "edge-tts"))

    proj = pipeline.run_full_pipeline(
        source_audio_path=src_wav,
        title="Neg Bar Test",
        config=ProcessingConfig(
            separation_engine=SeparationEngine.FAST_DSP,
            click=ClickSettings(count_in_bars=0),
            regencia=RegenciaSettings(voice="pt-BR-AntonioNeural", include_count_in=True),
            trim=TrimSettings(enabled=False, mode="auto"),
        ),
        base_dir=projects_dir,
    )

    # Mutual exclusion: extra_head_beats > 0 forces effective start_sample == 0
    neg_trim = TrimSettings(
        enabled=True,
        mode="manual",
        start_sample=50000,
        end_sample=proj.source_num_samples,
        tail_fade_out_ms=0,
        extra_head_beats=6,
    )
    eff_start, _ = resolve_effective_trim(
        proj.trim_analysis, neg_trim, proj.source_num_samples, 0, sr=sr
    )
    assert eff_start == 0

    trimmed = pipeline.rerender_trim_and_lead_in(
        project_id=proj.project_id,
        trim_settings=neg_trim,
        base_dir=projects_dir,
    )
    assert trimmed.extra_head_beats == 6
    assert trimmed.lead_in_beats == 6
    assert trimmed.regions[0].start_bar == 1
    first_bar_dur = trimmed.regions[0].time_signature_num * (60.0 / trimmed.regions[0].target_bpm)
    assert trimmed.count_in_start_sec == pytest.approx(
        trimmed.count_in_duration_sec - first_bar_dur, abs=0.002
    )

    pdir = projects_dir / trimmed.project_id
    studio_frames = {tr.filename: sf.info(str(pdir / "tracks" / tr.filename)).frames for tr in trimmed.tracks}
    assert len(set(studio_frames.values())) == 1

    # Secondary guides re-render keeps 0-sample parity
    guides_proj = pipeline.rerender_guides_only(
        project_id=trimmed.project_id,
        cues=trimmed.cues,
        base_dir=projects_dir,
    )
    guides_frames = {tr.filename: sf.info(str(pdir / "tracks" / tr.filename)).frames for tr in guides_proj.tracks}
    assert len(set(guides_frames.values())) == 1

    # Export keeps 0-sample parity
    exp_dir = tmp_path / "exp_neg"
    _, files = export_project_multitrack(
        project_dir=pdir,
        project_map=guides_proj,
        request=ExportRequest(output_dir=str(exp_dir), sample_rate=44100, bit_depth=24, as_zip=False),
    )
    exp_frames = {f: sf.info(str(exp_dir / f)).frames for f in files if f.endswith(".wav")}
    assert len(set(exp_frames.values())) == 1


def test_fast_manual_click_stop_skips_stem_rewrite_and_silences_tail(tmp_path: Path, monkeypatch):
    sr = 44100
    song = _make_pulsed_song(sr=sr, bpm=120.0, duration_sec=12.0)
    src_wav = tmp_path / "song_click_stop.wav"
    audio_io.save_audio_wav(src_wav, song, sr=sr, bit_depth=24, peak_limit=False)
    projects_dir = tmp_path / "projects"

    proj = pipeline.run_full_pipeline(
        source_audio_path=src_wav,
        title="Click Stop Test",
        config=ProcessingConfig(
            separation_engine=SeparationEngine.FAST_DSP,
            click=ClickSettings(count_in_bars=1, stop_before_tail=False),
            regencia=RegenciaSettings(voice="offline-espeak-pt-br"),
            trim=TrimSettings(enabled=False, mode="auto"),
        ),
        base_dir=projects_dir,
    )
    pdir = projects_dir / proj.project_id
    stem_hashes_before = {
        tr.filename: _sha256(pdir / "tracks" / tr.filename)
        for tr in proj.tracks
        if tr.id not in ("click", "regencia")
    }

    # Verify guides default centered pan (0.0) and single-tempo region name is "-"
    for tr in proj.tracks:
        if tr.id in ("click", "regencia"):
            assert tr.default_pan == 0.0
    if len(proj.regions) == 1:
        assert proj.regions[0].name == "-"

    # Fast manual click stop at Bar 3 Beat 2
    stop_click = proj.config.click.model_copy(
        update={"stop_before_tail": True, "manual_stop_bar": 3, "manual_stop_beat": 2}
    )
    updated = pipeline.rerender_guides_only(
        project_id=proj.project_id,
        click_settings=stop_click,
        base_dir=projects_dir,
    )
    assert updated.click_stop_sample is not None
    # Verify exact 0-sample parity and stem WAVs untouched
    lengths = {tr.filename: sf.info(str(pdir / "tracks" / tr.filename)).frames for tr in updated.tracks}
    assert len(set(lengths.values())) == 1
    stem_hashes_after = {
        tr.filename: _sha256(pdir / "tracks" / tr.filename)
        for tr in updated.tracks
        if tr.id not in ("click", "regencia")
    }
    assert stem_hashes_after == stem_hashes_before

    # Click track must be silent past click_stop_sample + 100ms hit decay
    click_data, _ = audio_io.load_audio_stereo(pdir / "tracks" / "click.wav", sr=sr)
    tail_after = click_data[:, updated.click_stop_sample + int(0.1 * sr) :]
    assert float(np.max(np.abs(tail_after))) == 0.0
