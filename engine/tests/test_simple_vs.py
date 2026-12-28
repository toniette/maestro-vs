from __future__ import annotations

from pathlib import Path

import numpy as np
import soundfile as sf

from maestro_engine import audio_io, pipeline, regencia_generator
from maestro_engine.exporter import export_project_multitrack
from maestro_engine.job_queue import is_neural_engine
from maestro_engine.models import (
    ClickSettings,
    CueCategory,
    ExportRequest,
    ProcessingConfig,
    RegenciaSettings,
    SeparationEngine,
    TrimSettings,
)


def _make_pulsed_song(sr: int = 44100, bpm: float = 120.0, duration_sec: float = 12.0) -> np.ndarray:
    n = int(round(duration_sec * sr))
    t = np.arange(n, dtype=np.float32) / float(sr)
    sig = np.zeros(n, dtype=np.float32)
    beat_dur = 60.0 / bpm
    b_idx = 0
    while b_idx * beat_dur < duration_sec - 0.1:
        s0 = int(round(b_idx * beat_dur * sr))
        ln = min(int(0.16 * sr), n - s0)
        tt = np.arange(ln, dtype=np.float32) / float(sr)
        freq = 110.0 if b_idx % 4 == 0 else 220.0
        sig[s0 : s0 + ln] += 0.4 * np.sin(2.0 * np.pi * freq * tt) * np.exp(-tt * 22.0)
        b_idx += 1
    sig += 0.12 * np.sin(2.0 * np.pi * 330.0 * t)
    return np.stack([sig, sig], axis=0).astype(np.float32)


def _stub_tts(monkeypatch):
    def _fake_synth_meta(text: str, voice: str, rate: str, _sr: int, cache_dir=None):
        ln = int(0.35 * _sr)
        t = np.arange(ln, dtype=np.float32) / float(_sr)
        clip = (0.20 * np.sin(2.0 * np.pi * 240.0 * t)).astype(np.float32)
        return clip, "edge-tts", 0.35

    monkeypatch.setattr(regencia_generator, "synthesize_cue_phrase_with_meta", _fake_synth_meta)
    monkeypatch.setattr(pipeline, "measure_cue_phrase_duration", lambda text, v, r, s: (0.35, "edge-tts"))


def test_simple_vs_skip_separation_mono_export_and_upgrade(tmp_path: Path, monkeypatch):
    _stub_tts(monkeypatch)
    assert is_neural_engine(SeparationEngine.NONE) is False

    sr = 44100
    mono_song = _make_pulsed_song(sr=sr, bpm=120.0, duration_sec=12.0)[0]
    src_mono = tmp_path / "simple_mono.wav"
    sf.write(str(src_mono), mono_song, sr, subtype="PCM_24")

    projects_dir = tmp_path / "projects"
    proj = pipeline.run_full_pipeline(
        source_audio_path=src_mono,
        title="VS Simples Mono",
        config=ProcessingConfig(
            separation_engine=SeparationEngine.NONE,
            click=ClickSettings(count_in_bars=1, stop_before_tail=True),
            regencia=RegenciaSettings(voice="pt-BR-AntonioNeural"),
            trim=TrimSettings(enabled=True, mode="auto", tail_fade_out_ms=80),
        ),
        skip_separation=True,
        base_dir=projects_dir,
    )

    assert proj.schema_version == 4
    assert proj.import_mode == "single_unseparated"
    assert proj.source_channel_mode == "mono"
    assert [t.id for t in proj.tracks] == ["click", "regencia", "music"]

    # Structure analyzer on unseparated VS must NOT emit single-instrument entrance/solo/fill/phrase cues
    forbidden_cats = {CueCategory.ENTRANCE, CueCategory.SOLO, CueCategory.FILL, CueCategory.PHRASE}
    assert all(c.category not in forbidden_cats for c in proj.cues)

    # Export produces true 1-channel mono 04_Musica.wav and non-silent 10_VS_Mix_Sem_Click.wav
    pdir = projects_dir / proj.project_id
    exp_dir = tmp_path / "exp_mono"
    _, files = export_project_multitrack(
        project_dir=pdir,
        project_map=proj,
        request=ExportRequest(
            output_dir=str(exp_dir),
            include_tracks=["click", "regencia", "music"],
            include_vs_mix=True,
            as_zip=False,
        ),
    )
    assert "04_Musica.wav" in files
    assert "10_VS_Mix_Sem_Click.wav" in files
    assert sf.info(str(exp_dir / "04_Musica.wav")).channels == 1
    assert sf.info(str(exp_dir / "10_VS_Mix_Sem_Click.wav")).channels == 1
    mix_data, _ = sf.read(str(exp_dir / "10_VS_Mix_Sem_Click.wav"), dtype="float32")
    assert float(np.sqrt(np.mean(mix_data ** 2))) > 0.05

    # Upgrade to 6 stems via reseparate_project (FAST_DSP)
    upgraded = pipeline.reseparate_project(
        project_id=proj.project_id,
        engine=SeparationEngine.FAST_DSP,
        base_dir=projects_dir,
    )
    assert upgraded.import_mode == "single_separated"
    assert "music" not in [t.id for t in upgraded.tracks]
    assert "drums" in [t.id for t in upgraded.tracks]
    assert "vocals" in [t.id for t in upgraded.tracks]


def test_simple_vs_split_channel_extracts_right_music_and_discards_left_guide(tmp_path: Path, monkeypatch):
    _stub_tts(monkeypatch)
    sr = 44100
    n = int(10.0 * sr)

    # Left channel: high-pitch click/guide (1200 Hz pulses)
    left = np.zeros(n, dtype=np.float32)
    beat_dur = 0.5  # 120 BPM
    b = 0
    while b * beat_dur < 10.0 - 0.05:
        s0 = int(round(b * beat_dur * sr))
        ln = min(int(0.03 * sr), n - s0)
        tt = np.arange(ln, dtype=np.float32) / float(sr)
        left[s0 : s0 + ln] = 0.85 * np.sin(2.0 * np.pi * 1200.0 * tt) * np.exp(-tt * 90.0)
        b += 1

    # Right channel: musical bed (220 Hz pulsed)
    right = _make_pulsed_song(sr=sr, bpm=120.0, duration_sec=10.0)[0]
    split_stereo = np.stack([left, right], axis=0)
    src_split = tmp_path / "split_vs.wav"
    audio_io.save_audio_wav(src_split, split_stereo, sr=sr, bit_depth=24, peak_limit=False)

    projects_dir = tmp_path / "projects"
    proj = pipeline.run_full_pipeline(
        source_audio_path=src_split,
        title="VS Dividido E/D",
        config=ProcessingConfig(
            separation_engine=SeparationEngine.NONE,
            click=ClickSettings(count_in_bars=1),
            regencia=RegenciaSettings(voice="pt-BR-AntonioNeural"),
            trim=TrimSettings(enabled=True, mode="auto"),
        ),
        skip_separation=True,
        split_channel_music_side="right",
        base_dir=projects_dir,
    )

    assert proj.import_mode == "single_unseparated"
    assert proj.source_channel_mode == "mono"
    assert proj.split_channel_music_side == "right"
    assert [t.id for t in proj.tracks] == ["click", "regencia", "music"]

    # Confirm music track does NOT contain the discarded 1200 Hz left-channel click tone
    music_data, _ = sf.read(str(projects_dir / proj.project_id / "tracks" / "music.wav"), dtype="float32")
    mono_m = np.mean(music_data, axis=1)
    spec = np.abs(np.fft.rfft(mono_m[: min(len(mono_m), sr * 4)]))
    freqs = np.fft.rfftfreq(min(len(mono_m), sr * 4), 1.0 / sr)
    band_220 = float(np.max(spec[(freqs >= 200) & (freqs <= 240)]))
    band_1200 = float(np.max(spec[(freqs >= 1150) & (freqs <= 1250)]))
    assert band_220 > band_1200 * 5.0
