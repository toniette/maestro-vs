from __future__ import annotations

import hashlib
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from maestro_engine import audio_io, pipeline, regencia_generator, tempo_quantizer
from maestro_engine.exporter import export_project_multitrack
from maestro_engine.models import (
    ClickSettings,
    ExportRequest,
    ProcessingConfig,
    RegenciaSettings,
    SeparationEngine,
    TrimSettings,
)
from maestro_engine.stems_catalog import CANONICAL_STEMS


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _make_metered_song(
    *,
    sr: int = 44100,
    bpm: float = 120.0,
    ts_num: int = 4,
    ts_den: int = 4,
    bars: int = 16,
    head_silence_sec: float = 0.0,
    tail_silence_sec: float = 0.0,
) -> np.ndarray:
    """
    Generate a realistic multi-instrument synthetic song with clear meter-defining accents:
    - Beat 1: strong kick (48-140 Hz) + chord root change (alternating chord progression per bar)
    - Secondary strong beat (beat 4 in 6/8, beat 3 in 4/4, beat 4 in 5/4): medium kick/snare
    - Weak beats: lighter hi-hat / snare tick + soft sustained chord bed
    """
    beat_dur = 60.0 / bpm
    music_sec = bars * ts_num * beat_dur
    total_sec = head_silence_sec + music_sec + tail_silence_sec
    n_total = int(round(total_sec * sr))
    sig = np.zeros(n_total, dtype=np.float32)

    chord_roots = [130.81, 164.81, 196.00, 146.83]  # C3, E3, G3, D3

    for bar in range(bars):
        root = chord_roots[bar % len(chord_roots)]
        bar_t0 = head_silence_sec + bar * ts_num * beat_dur
        bar_s0 = int(round(bar_t0 * sr))
        bar_s1 = min(n_total, int(round((bar_t0 + ts_num * beat_dur) * sr)))
        if bar_s1 > bar_s0:
            tt = np.arange(bar_s1 - bar_s0, dtype=np.float32) / float(sr)
            # Sustained chord triad per bar so harmonic novelty peaks cleanly on Bar 1
            chord = (
                0.14 * np.sin(2.0 * np.pi * root * tt)
                + 0.10 * np.sin(2.0 * np.pi * root * 1.25 * tt)
                + 0.10 * np.sin(2.0 * np.pi * root * 1.50 * tt)
            )
            env = np.minimum(1.0, tt / 0.02) * np.minimum(1.0, (tt[-1] - tt) / 0.02 + 0.01)
            sig[bar_s0:bar_s1] += (chord * env).astype(np.float32)

        for b in range(ts_num):
            s0 = int(round((bar_t0 + b * beat_dur) * sr))
            if s0 >= n_total:
                continue
            ln = min(int(0.14 * sr), n_total - s0)
            tb = np.arange(ln, dtype=np.float32) / float(sr)
            if b == 0:
                # Strong downbeat kick
                freq = 145.0 * np.exp(-tb * 28.0) + 50.0
                hit = 0.85 * np.sin(2.0 * np.pi * np.cumsum(freq) / sr) * np.exp(-tb * 15.0)
            elif (ts_num == 6 and b == 3):
                # Compound 6/8 secondary pulse (weaker than beat 1 so 6/8 beats 3/4)
                freq = 120.0 * np.exp(-tb * 28.0) + 58.0
                hit = 0.42 * np.sin(2.0 * np.pi * np.cumsum(freq) / sr) * np.exp(-tb * 19.0)
            elif (ts_num == 4 and b == 2) or (ts_num == 5 and b == 3):
                # Classic snare/secondary accent
                freq = 185.0 * np.exp(-tb * 30.0) + 80.0
                hit = 0.36 * np.sin(2.0 * np.pi * np.cumsum(freq) / sr) * np.exp(-tb * 24.0)
            else:
                # Soft weak-beat tick
                hit = 0.14 * np.sin(2.0 * np.pi * 620.0 * tb) * np.exp(-tb * 38.0)
            sig[s0 : s0 + ln] += hit.astype(np.float32)

    peak = float(np.max(np.abs(sig)))
    if peak > 0.95:
        sig = sig * (0.90 / peak)
    return np.stack([sig, sig], axis=0).astype(np.float32)


@pytest.mark.parametrize(
    ("bpm", "ts_num", "ts_den", "bars"),
    [
        (120.0, 4, 4, 16),
        (115.0, 3, 4, 20),
        (150.0, 6, 8, 14),
        (105.0, 2, 4, 24),
        (125.0, 5, 4, 16),
    ],
)
def test_detect_time_signature_all_meters(bpm: float, ts_num: int, ts_den: int, bars: int):
    sr = 44100
    song = _make_metered_song(sr=sr, bpm=bpm, ts_num=ts_num, ts_den=ts_den, bars=bars)
    res = tempo_quantizer.analyze_tempo_regions(
        stems={"drums": song, "bass": np.zeros_like(song)},
        full_audio=song,
        sr=sr,
        count_in_bars=1,
        tempo_change_sensitivity=0.5,
    )
    assert len(res.regions) == 1
    reg = res.regions[0]
    assert reg.name == "-"
    assert (reg.time_signature_num, reg.time_signature_den) == (ts_num, ts_den), (
        f"Expected {ts_num}/{ts_den} @ {bpm} BPM, got {reg.time_signature_num}/{reg.time_signature_den} @ {reg.target_bpm}"
    )
    assert reg.target_bpm.is_integer()
    assert abs(reg.target_bpm - bpm) <= 5.0


def test_meter_change_preserves_duration_and_clamps_extra_head_beats(tmp_path: Path, monkeypatch):
    sr = 44100
    song = _make_metered_song(sr=sr, bpm=120.0, ts_num=4, ts_den=4, bars=12)
    src_wav = tmp_path / "meter_switch.wav"
    audio_io.save_audio_wav(src_wav, song, sr=sr, bit_depth=24, peak_limit=False)
    projects_dir = tmp_path / "projects"

    def _fake_synth_meta(text: str, voice: str, rate: str, _sr: int, cache_dir=None):
        ln = int(0.3 * _sr)
        t = np.arange(ln, dtype=np.float32) / float(_sr)
        return (0.22 * np.sin(2.0 * np.pi * 240.0 * t)).astype(np.float32), "edge-tts", 0.3

    monkeypatch.setattr(regencia_generator, "synthesize_cue_phrase_with_meta", _fake_synth_meta)
    monkeypatch.setattr(pipeline, "measure_cue_phrase_duration", lambda text, v, r, s: (0.3, "edge-tts"))

    proj = pipeline.run_full_pipeline(
        source_audio_path=src_wav,
        title="Meter Switch Sim",
        config=ProcessingConfig(
            separation_engine=SeparationEngine.FAST_DSP,
            click=ClickSettings(count_in_bars=1),
            regencia=RegenciaSettings(voice="pt-BR-AntonioNeural"),
            trim=TrimSettings(enabled=True, mode="manual", start_sample=0, extra_head_beats=8),
        ),
        base_dir=projects_dir,
    )
    base_music_sec = proj.total_duration_sec - proj.count_in_duration_sec
    pdir = projects_dir / proj.project_id

    # Deliberately pass STALE end_bar from 4/4 while switching meter: 4/4 -> 3/4 -> 6/8 -> 2/4
    for new_num, new_den in ((3, 4), (6, 8), (2, 4)):
        stale_regs = [
            r.model_copy(update={"time_signature_num": new_num, "time_signature_den": new_den})
            for r in proj.regions
        ]
        proj = pipeline.rerender_regions_and_quantization(
            project_id=proj.project_id,
            new_regions=stale_regs,
            base_dir=projects_dir,
        )
        cur_music_sec = proj.total_duration_sec - proj.count_in_duration_sec
        assert abs(cur_music_sec - base_music_sec) / max(1.0, base_music_sec) <= 0.08, (
            f"Meter {new_num}/{new_den} warped music duration: {cur_music_sec:.2f}s vs {base_music_sec:.2f}s"
        )
        assert proj.extra_head_beats <= 2 * new_num
        assert proj.regions[0].time_signature_num == new_num
        assert proj.regions[0].time_signature_den == new_den
        frames = {tr.filename: sf.info(str(pdir / "tracks" / tr.filename)).frames for tr in proj.tracks}
        assert len(set(frames.values())) == 1
        assert all(bt < proj.total_duration_sec - 0.005 for bt in proj.bar_start_times_quant)


def test_full_trim_negative_margin_overhang_recovery_and_click_stop_torture(tmp_path: Path, monkeypatch):
    sr = 44100
    song = _make_metered_song(
        sr=sr,
        bpm=120.0,
        ts_num=4,
        ts_den=4,
        bars=14,
        head_silence_sec=1.5,
        tail_silence_sec=2.0,
    )
    src_wav = tmp_path / "torture.wav"
    audio_io.save_audio_wav(src_wav, song, sr=sr, bit_depth=24, peak_limit=False)
    projects_dir = tmp_path / "projects"

    def _fake_synth_meta(text: str, voice: str, rate: str, _sr: int, cache_dir=None):
        ln = int(0.3 * _sr)
        t = np.arange(ln, dtype=np.float32) / float(_sr)
        return (0.20 * np.sin(2.0 * np.pi * 240.0 * t)).astype(np.float32), "edge-tts", 0.3

    monkeypatch.setattr(regencia_generator, "synthesize_cue_phrase_with_meta", _fake_synth_meta)
    monkeypatch.setattr(pipeline, "measure_cue_phrase_duration", lambda text, v, r, s: (0.3, "edge-tts"))

    proj = pipeline.run_full_pipeline(
        source_audio_path=src_wav,
        title="Torture Sim",
        config=ProcessingConfig(
            separation_engine=SeparationEngine.FAST_DSP,
            click=ClickSettings(count_in_bars=1, stop_before_tail=False),
            regencia=RegenciaSettings(voice="pt-BR-AntonioNeural"),
            trim=TrimSettings(enabled=True, mode="auto", tail_fade_out_ms=100),
        ),
        base_dir=projects_dir,
    )
    pdir = projects_dir / proj.project_id
    raw_hashes_init = {p.name: _sha256(p) for p in sorted((pdir / "raw_stems").glob("*.wav"))}

    def _check_invariants(p: pipeline.ProjectMap, step_name: str):
        frames = {tr.filename: sf.info(str(pdir / "tracks" / tr.filename)).frames for tr in p.tracks}
        assert len(set(frames.values())) == 1, f"{step_name}: sample parity broken {frames}"
        assert all(bt < p.total_duration_sec - 0.005 for bt in p.bar_start_times_quant), (
            f"{step_name}: phantom bar past total_duration_sec {p.bar_start_times_quant[-2:]} vs {p.total_duration_sec}"
        )
        assert p.total_bars == max(1, len(p.bar_start_times_quant)), f"{step_name}: total_bars mismatch"
        assert p.bar_start_times_quant[0] == pytest.approx(p.count_in_duration_sec, abs=0.003), (
            f"{step_name}: Bar 1 misaligned"
        )

    _check_invariants(proj, "1_auto")

    # 2) +6 extra negative beats
    proj = pipeline.rerender_trim_and_lead_in(
        proj.project_id,
        TrimSettings(enabled=True, mode="manual", start_sample=0, extra_head_beats=6, end_sample=proj.source_num_samples),
        base_dir=projects_dir,
    )
    assert proj.extra_head_beats == 6
    _check_invariants(proj, "2_extra_neg_6")

    # 3) Head trim 4 bars past Bar 1
    first_beat_s = int(round(proj.beat_times_orig[0] * sr))
    cut_4_bars = min(proj.source_num_samples - sr * 4, first_beat_s + int(8.2 * sr))
    proj = pipeline.rerender_trim_and_lead_in(
        proj.project_id,
        TrimSettings(enabled=True, mode="manual", start_sample=cut_4_bars, extra_head_beats=0, end_sample=proj.source_num_samples),
        base_dir=projects_dir,
    )
    assert proj.trimmed_leading_bars >= 3
    assert proj.head_overhang_sec > 5.0
    _check_invariants(proj, "3_head_trim_4bars")

    # 4) Partial intro recovery (~2 bars)
    recover_2_bars = max(0, first_beat_s + int(4.1 * sr))
    proj = pipeline.rerender_trim_and_lead_in(
        proj.project_id,
        TrimSettings(enabled=True, mode="manual", start_sample=recover_2_bars, extra_head_beats=0, end_sample=proj.source_num_samples),
        base_dir=projects_dir,
    )
    assert 1 <= proj.trimmed_leading_bars <= 3
    _check_invariants(proj, "4_recover_2bars")

    # 5) Full intro restore + tail cut 4s off end
    tail_cut_end = max(sr * 8, proj.source_num_samples - int(4.0 * sr))
    proj = pipeline.rerender_trim_and_lead_in(
        proj.project_id,
        TrimSettings(enabled=True, mode="manual", start_sample=0, extra_head_beats=0, end_sample=tail_cut_end, tail_fade_out_ms=120),
        base_dir=projects_dir,
    )
    assert proj.trimmed_leading_bars == 0
    assert proj.tail_overhang_sec > 2.5
    _check_invariants(proj, "5_restore_head_and_tail_cut")

    # 6) Fast manual Click stop at Bar 3 Beat 2
    proj = pipeline.rerender_guides_only(
        proj.project_id,
        click_settings=proj.config.click.model_copy(update={"stop_before_tail": True, "manual_stop_bar": 3, "manual_stop_beat": 2}),
        base_dir=projects_dir,
    )
    assert proj.click_stop_sample is not None
    _check_invariants(proj, "6_manual_click_stop")

    # 7) Restore Original (no trim) + 48 kHz export parity
    proj = pipeline.rerender_trim_and_lead_in(
        proj.project_id,
        TrimSettings(enabled=False, mode="manual", start_sample=0, extra_head_beats=0, end_sample=proj.source_num_samples),
        base_dir=projects_dir,
    )
    assert proj.trimmed_leading_bars == 0
    _check_invariants(proj, "7_restore_original")

    raw_hashes_end = {p.name: _sha256(p) for p in sorted((pdir / "raw_stems").glob("*.wav"))}
    assert raw_hashes_end == raw_hashes_init

    exp_dir = tmp_path / "exp_48k_torture"
    _, files = export_project_multitrack(
        project_dir=pdir,
        project_map=proj,
        request=ExportRequest(output_dir=str(exp_dir), sample_rate=48000, bit_depth=24, as_zip=False),
    )
    exp_frames = {f: sf.info(str(exp_dir / f)).frames for f in files if f.endswith(".wav")}
    assert len(set(exp_frames.values())) == 1
