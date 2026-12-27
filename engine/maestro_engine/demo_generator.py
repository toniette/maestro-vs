from __future__ import annotations

from pathlib import Path
from typing import List, Tuple

import numpy as np

from .audio_io import save_audio_wav


def _adsr(n: int, sr: int, a: float = 0.005, d: float = 0.05, s: float = 0.7, r: float = 0.05) -> np.ndarray:
    env = np.ones(n, dtype=np.float32) * s
    na = min(n, max(1, int(a * sr)))
    nd = min(max(0, n - na), int(d * sr))
    nr = min(n, max(1, int(r * sr)))
    env[:na] = np.linspace(0.0, 1.0, na)
    if nd > 0:
        env[na : na + nd] = np.linspace(1.0, s, nd)
    env[-nr:] *= np.linspace(1.0, 0.0, nr)
    return env


def _add_kick(buf: np.ndarray, idx: int, sr: int, amp: float = 0.75) -> None:
    dur = int(0.18 * sr)
    t = np.arange(dur) / sr
    freq = 155.0 * np.exp(-t * 28.0) + 46.0
    phase = 2.0 * np.pi * np.cumsum(freq) / sr
    wave = np.sin(phase) * np.exp(-t * 14.0) * amp
    end = min(buf.shape[1], idx + dur)
    if idx < end:
        buf[0, idx:end] += wave[: end - idx]
        buf[1, idx:end] += wave[: end - idx]


def _add_snare(buf: np.ndarray, idx: int, sr: int, amp: float = 0.52, pitch: float = 195.0) -> None:
    dur = int(0.14 * sr)
    t = np.arange(dur) / sr
    rng = np.random.default_rng(idx + 17)
    noise = rng.standard_normal(dur) * np.exp(-t * 24.0)
    body = np.sin(2.0 * np.pi * pitch * t) * np.exp(-t * 32.0)
    wave = (0.65 * noise + 0.35 * body) * amp
    end = min(buf.shape[1], idx + dur)
    if idx < end:
        buf[0, idx:end] += wave[: end - idx]
        buf[1, idx:end] += wave[: end - idx]


def _add_hat(buf: np.ndarray, idx: int, sr: int, amp: float = 0.18) -> None:
    dur = int(0.045 * sr)
    t = np.arange(dur) / sr
    rng = np.random.default_rng(idx + 99)
    noise = rng.standard_normal(dur)
    # Simple high-pass via 1st difference
    hp = np.diff(noise, prepend=0.0) * np.exp(-t * 75.0) * amp
    end = min(buf.shape[1], idx + dur)
    if idx < end:
        buf[0, idx:end] += hp[: end - idx] * 0.85
        buf[1, idx:end] += hp[: end - idx] * 1.0


def _add_note(
    buf: np.ndarray,
    idx: int,
    dur_sec: float,
    freq: float,
    sr: int,
    amp: float,
    timbre: str = "keys",
    pan: float = 0.0,
) -> None:
    n = max(64, int(dur_sec * sr))
    t = np.arange(n) / sr
    if timbre == "bass":
        w = (0.75 * np.sin(2 * np.pi * freq * t) + 0.25 * np.sin(4 * np.pi * freq * t)) * _adsr(n, sr, 0.008, 0.08, 0.72, 0.04)
    elif timbre == "guitar":
        raw = (
            0.55 * np.sin(2 * np.pi * freq * t)
            + 0.35 * np.sin(4 * np.pi * freq * t)
            + 0.28 * np.sin(6 * np.pi * freq * t)
            + 0.15 * np.sin(8 * np.pi * freq * t)
        )
        w = np.tanh(raw * 2.2) * _adsr(n, sr, 0.006, 0.09, 0.65, 0.06)
    elif timbre == "vocal":
        vib = 1.0 + 0.007 * np.sin(2 * np.pi * 5.2 * t)
        phase = 2 * np.pi * np.cumsum(freq * vib) / sr
        w = (0.65 * np.sin(phase) + 0.25 * np.sin(2 * phase) + 0.12 * np.sin(3 * phase)) * _adsr(n, sr, 0.04, 0.06, 0.82, 0.08)
    else:  # warm keys / electric piano
        w = (
            0.70 * np.sin(2 * np.pi * freq * t)
            + 0.22 * np.sin(4 * np.pi * freq * t) * np.exp(-t * 4.0)
            + 0.08 * np.sin(6 * np.pi * freq * t) * np.exp(-t * 8.0)
        ) * _adsr(n, sr, 0.012, 0.18, 0.55, 0.12)

    w = (w * amp).astype(np.float32)
    l_gain = np.sqrt(0.5 * (1.0 - pan))
    r_gain = np.sqrt(0.5 * (1.0 + pan))
    end = min(buf.shape[1], idx + n)
    if idx < end:
        buf[0, idx:end] += w[: end - idx] * l_gain
        buf[1, idx:end] += w[: end - idx] * r_gain


def generate_demo_song(out_path: Path, sr: int = 44100) -> Path:
    """
    Synthesize a musical 28-bar multi-instrument demo song specifically designed to showcase
    EVERY feature of MaestroVS:
      - Bars  1-4 : Intro (92 BPM with slight human drift ~90-94 BPM) — Teclado + Pad suave
      - Bar     4 : Drum Fill ("Virada") leading into tempo jump
      - Bars  5-12: Parte A (122 BPM with slight human drift ~120-124 BPM) — Entra banda + Entra voz
      - Bar    12 : Pausa / Break on beats 3-4, Volta banda on bar 13!
      - Bars 13-16: Refrão (122 BPM) — Full energy band + Voz + Guitarra forte
      - Bars 17-20: Solo de Guitarra (122 BPM) — Vocals out, bright lead guitar solo
      - Bars 21-24: Ponte / Parte B (96 BPM — drops tempo!) — Half-time dramatic groove
      - Bars 25-28: Refrão Final (122 BPM) — Tempo lifts back up + full climax + Final
    """
    # Build human-drifting beat times for 28 bars (112 beats)
    rng = np.random.default_rng(2026)
    section_bpms: List[Tuple[int, int, float]] = [
        (0, 4, 92.0),     # Intro
        (4, 20, 122.0),   # Parte A + Refrão + Solo
        (20, 24, 96.0),   # Ponte (tempo drop!)
        (24, 28, 122.0),  # Refrão Final (tempo lift!)
    ]

    beat_times = [0.0]
    beat_bar_meta: List[Tuple[int, int, float]] = []  # (bar_0idx, beat_0idx, beat_dur)
    cur_t = 0.0
    for b_start, b_end, base_bpm in section_bpms:
        for bar in range(b_start, b_end):
            # Subtle realistic human band drift of ±1.8%
            bar_bpm = base_bpm * (1.0 + 0.016 * np.sin(bar * 0.9) + rng.uniform(-0.008, 0.008))
            beat_dur = 60.0 / bar_bpm
            for beat in range(4):
                beat_bar_meta.append((bar, beat, beat_dur))
                cur_t += beat_dur
                beat_times.append(cur_t)

    total_sec = cur_t + 0.6
    buf = np.zeros((2, int(total_sec * sr)), dtype=np.float32)

    # Chord progression roots in C major / A minor (C, G, Am, F)
    chord_roots = [130.81, 98.00, 110.00, 87.31]  # C3, G2, A2, F2
    chord_triads = [
        [261.63, 329.63, 392.00],  # C
        [196.00, 246.94, 293.66],  # G
        [220.00, 261.63, 329.63],  # Am
        [174.61, 220.00, 261.63],  # F
    ]

    for idx, (bar, beat, bd) in enumerate(beat_bar_meta):
        t0 = beat_times[idx]
        s0 = int(round(t0 * sr))
        c_idx = bar % 4
        root = chord_roots[c_idx]
        triad = chord_triads[c_idx]

        # Break / Pause on bar 11 (0-indexed -> Bar 12), beats 2 & 3 (beats 3 & 4 in 1-indexed)
        is_break = (bar == 11 and beat in (2, 3))
        if is_break:
            if beat == 2:
                _add_kick(buf, s0, sr, amp=0.5)
            continue

        # 1) KEYS / PIANO (rhythmic quarter-note pulse in Intro at 92 BPM, sustained chords in full band)
        if bar < 4:
            amp_k = 0.28 if beat == 0 else 0.16
            for f in triad:
                _add_note(buf, s0, bd * 0.92, f, sr, amp=amp_k, timbre="keys", pan=-0.3)
        elif beat == 0:
            for f in triad:
                _add_note(buf, s0, bd * 3.8, f, sr, amp=0.18, timbre="keys", pan=-0.3)

        # 2) DRUMS (Enters on bar 4 -> Bar 5, plus fill on bar 3 beat 2-3 & bar 15 beat 2-3)
        if bar == 3 and beat in (2, 3):
            # Intro drum fill ("Virada")
            for sub in range(4):
                _add_snare(buf, s0 + int(sub * bd * 0.25 * sr), sr, amp=0.45 + 0.05 * sub, pitch=240.0 - sub * 20)
        elif bar >= 4:
            is_fill_bar = (bar in (7, 15, 19, 23)) and beat in (2, 3)
            if is_fill_bar:
                for sub in range(4):
                    _add_snare(buf, s0 + int(sub * bd * 0.25 * sr), sr, amp=0.48, pitch=250.0 - sub * 22)
            else:
                if beat in (0, 2):
                    _add_kick(buf, s0, sr, amp=0.72 if bar < 12 or bar >= 20 else 0.85)
                if beat in (1, 3):
                    _add_snare(buf, s0, sr, amp=0.52)
                _add_hat(buf, s0, sr, amp=0.16)
                _add_hat(buf, s0 + int(0.5 * bd * sr), sr, amp=0.11)

        # 3) BASS (Enters on bar 4 -> Bar 5)
        if bar >= 4:
            if beat in (0, 2):
                _add_note(buf, s0, bd * 1.7, root * 0.5, sr, amp=0.42, timbre="bass", pan=0.0)

        # 4) VOCALS (Parte A bars 4..11, Refrão bars 12..15, Ponte 20..23, Refrão Final 24..27)
        if (4 <= bar <= 11) or (12 <= bar <= 15) or (20 <= bar <= 27):
            melody_notes = [523.25, 587.33, 659.25, 587.33] if bar >= 12 else [392.00, 440.00, 523.25, 440.00]
            if beat in (0, 1, 2):
                amp_v = 0.28 if (12 <= bar <= 15 or bar >= 24) else 0.21
                _add_note(buf, s0, bd * 0.85, melody_notes[beat], sr, amp=amp_v, timbre="vocal", pan=0.0)

        # 5) GUITAR (Rhythm chords in Refrão, PLUS Lead Solo in bars 16..19!)
        if (12 <= bar <= 15) or (24 <= bar <= 27):
            _add_note(buf, s0, bd * 0.8, triad[2] * 2.0, sr, amp=0.16, timbre="guitar", pan=0.45)
        elif 16 <= bar <= 19:
            # High-energy Guitar Solo (vocals absent!)
            solo_scale = [523.25, 659.25, 783.99, 880.00, 1046.50, 880.00, 783.99, 659.25]
            for sub in range(2):
                note_f = solo_scale[(bar * 3 + beat * 2 + sub) % len(solo_scale)]
                _add_note(buf, s0 + int(sub * 0.5 * bd * sr), bd * 0.45, note_f, sr, amp=0.34, timbre="guitar", pan=0.35)

    # Normalize gently to -1 dBFS
    peak = float(np.max(np.abs(buf)))
    if peak > 1e-6:
        buf = buf * (0.88 / peak)

    save_audio_wav(out_path, buf, sr=sr, bit_depth=24)
    return out_path
