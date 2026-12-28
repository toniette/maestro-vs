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


def test_6_8_compound_ballad_avoids_2_3_hemiola_and_noisy_intro_downbeat():
    sr = 44100
    bpm = 174.0  # 58 BPM dotted-quarter
    head_noise_sec = 3.5
    song = _make_metered_song(
        sr=sr,
        bpm=bpm,
        ts_num=6,
        ts_den=8,
        bars=18,
        head_silence_sec=head_noise_sec,
        tail_silence_sec=1.0,
    )
    # Overlay crisp 6/8 acoustic guitar-style eighth-note arpeggio plucks on every beat
    beat_dur = 60.0 / bpm
    pluck_freqs = [261.63, 329.63, 392.00, 523.25, 392.00, 329.63]
    pluck_len = int(0.18 * sr)
    tp = np.arange(pluck_len, dtype=np.float32) / float(sr)
    pluck_env = np.minimum(1.0, tp / 0.008) * np.exp(-tp * 18.0)
    for bar in range(18):
        for b in range(6):
            s0 = int(round((head_noise_sec + (bar * 6 + b) * beat_dur) * sr))
            if s0 < song.shape[1]:
                ln = min(pluck_len, song.shape[1] - s0)
                f = pluck_freqs[b]
                amp = 0.34 if b == 0 else (0.28 if b == 3 else 0.24)
                pluck = (amp * np.sin(2.0 * np.pi * f * tp[:ln]) * pluck_env[:ln]).astype(np.float32)
                song[:, s0 : s0 + ln] += np.stack([pluck, pluck], axis=0)
    # Inject loud crowd/applause burst in the first 3.2s to test downbeat robustness
    rng = np.random.default_rng(123)
    noise_len = int(3.2 * sr)
    noise = rng.standard_normal(noise_len).astype(np.float32) * 0.45
    song[:, :noise_len] += np.stack([noise, noise], axis=0)
    peak = float(np.max(np.abs(song)))
    if peak > 0.98:
        song *= 0.95 / peak

    res = tempo_quantizer.analyze_tempo_regions(
        stems={k: song if k == "drums" else np.zeros_like(song) for k in CANONICAL_STEMS[:1]},
        full_audio=song,
        sr=sr,
    )
    assert len(res.regions) == 1
    reg = res.regions[0]
    meter = (reg.time_signature_num, reg.time_signature_den)
    # Must NEVER trap at 4/4 or the 110..122 BPM 2:3 hemiola cross-rhythm:
    # accept 6/8 @ 170..176 BPM or its exact bar-equivalent 3/4 @ 85..88 BPM (both 2.069s/bar).
    assert not (110.0 <= reg.target_bpm <= 122.0), (
        f"Trapped on 2:3 cross-rhythm alias: {meter} @ {reg.target_bpm} BPM"
    )
    assert (
        (meter == (6, 8) and 170.0 <= reg.target_bpm <= 176.0)
        or (meter == (3, 4) and 85.0 <= reg.target_bpm <= 88.0)
    ), f"Expected 6/8 @ ~174 BPM (or equivalent 3/4 @ ~87 BPM), got {meter} @ {reg.target_bpm} BPM"

    # Downbeats after the noisy intro must land tightly on true 2.069s bar starts
    bar_dur = 6.0 * 60.0 / bpm
    beat_times = np.asarray(res.beat_times_orig, dtype=np.float64)
    downbeats = beat_times[:: reg.time_signature_num]
    body_dbs = downbeats[downbeats >= head_noise_sec - 0.1]
    assert len(body_dbs) >= 6
    phase_errs = ((body_dbs - head_noise_sec + 0.5 * bar_dur) % bar_dur) - 0.5 * bar_dur
    assert float(np.median(np.abs(phase_errs))) < 0.08, (
        f"Downbeat misaligned after noisy intro: median phase err={np.median(np.abs(phase_errs)):.3f}s"
    )

    # Direct 3:2 guard check: a 174 BPM 6/8 envelope with crisp 1-beat pulses + 3/6-beat accents
    # must resolve to 172..176 BPM (never locking onto the 116 BPM 2:3 cross-rhythm).
    hop = 256
    fps = sr / float(hop)
    env_len = int(40.0 * fps)
    oenv = np.zeros(env_len, dtype=np.float32)
    kenv = np.zeros(env_len, dtype=np.float32)
    period_frames = fps * 60.0 / 174.0
    for k in range(int(env_len / period_frames)):
        idx = int(round(k * period_frames))
        if idx >= env_len:
            break
        oenv[idx] = 1.0 if (k % 6 == 0) else (0.78 if (k % 3 == 0) else 0.52)
        kenv[idx] = 1.0 if (k % 6 == 0) else (0.55 if (k % 3 == 0) else 0.18)
    _, _, g_bpm, _ = tempo_quantizer._estimate_local_tempo_curve(oenv, sr=sr, hop_length=hop, kick_env=kenv)
    assert not (110.0 <= g_bpm <= 122.0), f"Trapped on 116 BPM 2:3 cross-rhythm: {g_bpm}"
    assert (172.0 <= g_bpm <= 176.0) or (85.0 <= g_bpm <= 88.0), (
        f"Expected 174 BPM 6/8 pulse (or exact 1/2 alias 87 BPM), got {g_bpm}"
    )


def test_trim_preserves_tempo_and_bars_even_with_stale_beat_times_orig(tmp_path: Path, monkeypatch):
    sr = 44100
    song = _make_metered_song(
        sr=sr,
        bpm=173.0,
        ts_num=6,
        ts_den=8,
        bars=16,
        head_silence_sec=1.0,
        tail_silence_sec=1.0,
    )
    src_wav = tmp_path / "stale_beats_6_8.wav"
    audio_io.save_audio_wav(src_wav, song, sr=sr, bit_depth=24, peak_limit=False)
    projects_dir = tmp_path / "projects"

    monkeypatch.setattr(
        regencia_generator,
        "synthesize_cue_phrase_with_meta",
        lambda text, v, r, _sr, cache_dir=None: (np.zeros(int(0.2 * _sr), dtype=np.float32), "edge-tts", 0.2),
    )
    monkeypatch.setattr(pipeline, "measure_cue_phrase_duration", lambda text, v, r, s: (0.2, "edge-tts"))

    proj = pipeline.run_full_pipeline(
        source_audio_path=src_wav,
        title="Stale Beats Guard",
        config=ProcessingConfig(
            separation_engine=SeparationEngine.FAST_DSP,
            click=ClickSettings(count_in_bars=1, stop_before_tail=False),
            regencia=RegenciaSettings(voice="pt-BR-AntonioNeural"),
            trim=TrimSettings(enabled=False, mode="manual"),
        ),
        base_dir=projects_dir,
    )
    # Force a clean 6/8 @ 173 BPM region matching source duration and deliberately corrupt
    # project.beat_times_orig to 2/3 of the true beat count (reproducing the legacy 116 vs 173 BPM bug).
    src_dur = proj.source_num_samples / float(sr)
    true_bars = max(4, int(round(src_dur / (6.0 * 60.0 / 173.0))))
    reg_68 = proj.regions[0].model_copy(
        update={
            "start_bar": 1,
            "end_bar": 1 + true_bars,
            "original_bpm": 173.2,
            "target_bpm": 173.0,
            "time_signature_num": 6,
            "time_signature_den": 8,
            "start_time_orig": 0.0,
            "end_time_orig": round(src_dur, 4),
        }
    )
    stale_count = max(8, int(round(true_bars * 6 * (2.0 / 3.0))))
    proj.regions = [reg_68]
    proj.beat_times_orig = [round(i * (src_dur / stale_count), 4) for i in range(stale_count)]
    pipeline.save_project_map(proj, base_dir=projects_dir)

    # Move start trim forward and back; region bar count must NEVER shrink to 2/3!
    fwd = pipeline.rerender_trim_and_lead_in(
        proj.project_id,
        TrimSettings(
            enabled=True,
            mode="manual",
            start_sample=int(2.2 * sr),
            end_sample=proj.source_num_samples,
            extra_head_beats=0,
        ),
        base_dir=projects_dir,
    )
    assert fwd.regions[0].end_bar - fwd.regions[0].start_bar == true_bars
    assert fwd.regions[0].time_signature_num == 6
    assert fwd.regions[0].time_signature_den == 8
    anchors = fwd.orig_to_quant_anchors
    ratios = [
        ((anchors[i][0] - anchors[i - 1][0]) / sr) / (anchors[i][1] - anchors[i - 1][1])
        for i in range(1, len(anchors))
        if (anchors[i][1] - anchors[i - 1][1]) > 0.1
    ]
    assert 0.90 <= float(np.median(ratios)) <= 1.10, f"Unexpected speed ratio after trim: {np.median(ratios):.3f}"

    back = pipeline.rerender_trim_and_lead_in(
        proj.project_id,
        TrimSettings(
            enabled=True,
            mode="manual",
            start_sample=0,
            end_sample=proj.source_num_samples,
            extra_head_beats=0,
        ),
        base_dir=projects_dir,
    )
    assert back.regions[0].end_bar - back.regions[0].start_bar == true_bars
    assert abs(back.total_duration_sec - back.count_in_duration_sec - src_dur) / src_dur <= 0.08
