from __future__ import annotations

import logging
import math
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import librosa
import numpy as np
import soundfile as sf
from scipy.signal import resample_poly

from .models import ProjectMap
from .stems_catalog import SIMPLE_MUSIC_ID

logger = logging.getLogger(__name__)

# Exact 24-key canonical subset of frontend/src/utils/musicalKey.ts MUSICAL_KEY_OPTIONS
CANONICAL_KEYS_MAJOR: Tuple[str, ...] = (
    "C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B",
)
CANONICAL_KEYS_MINOR: Tuple[str, ...] = (
    "Cm", "C#m", "Dm", "Ebm", "Em", "Fm", "F#m", "Gm", "G#m", "Am", "Bbm", "Bm",
)
ALL_CANONICAL_KEYS: Tuple[str, ...] = CANONICAL_KEYS_MAJOR + CANONICAL_KEYS_MINOR

HARMONIC_STEM_PRIORITY: Tuple[str, ...] = ("bass", "piano", "guitar", "other")
TARGET_SR = 11025
HOP_LENGTH = 2048
WINDOW_SEC = 12.0
WINDOW_HOP_SEC = 6.0
LOW_CONFIDENCE_THRESHOLD = 0.20
SELF_TRANSITION_BONUS = 0.14

# Krumhansl-Schmuckler major & minor pitch-class profiles (starting at C)
_KS_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88], dtype=np.float64)
_KS_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17], dtype=np.float64)


def _build_key_templates() -> np.ndarray:
    """Build (24, 12) zero-mean unit-norm correlation templates ordered as ALL_CANONICAL_KEYS."""
    templates = np.zeros((24, 12), dtype=np.float64)
    for i in range(12):
        maj = np.roll(_KS_MAJOR, i)
        maj = maj - maj.mean()
        templates[i] = maj / (np.linalg.norm(maj) + 1e-12)
        mn = np.roll(_KS_MINOR, i)
        mn = mn - mn.mean()
        templates[12 + i] = mn / (np.linalg.norm(mn) + 1e-12)
    return templates


_KEY_TEMPLATES = _build_key_templates()


@dataclass
class KeyDetectionResult:
    key: str
    confidence: float
    low_confidence: bool
    modulation_detected: bool
    second_candidate: Optional[str]
    tuning_cents: float
    stems_used: List[str] = field(default_factory=list)
    elapsed_sec: float = 0.0


def _downsample_to_target(mono: np.ndarray, sr: int, target_sr: int = TARGET_SR) -> np.ndarray:
    if mono.size == 0 or sr == target_sr:
        return mono.astype(np.float32, copy=False)
    g = math.gcd(int(sr), int(target_sr))
    up = int(target_sr) // g
    down = int(sr) // g
    return resample_poly(mono.astype(np.float32, copy=False), up, down).astype(np.float32)


def _read_wav_mono_downsampled(
    wav_path: Path,
    skip_sec: float = 0.0,
    target_sr: int = TARGET_SR,
) -> Optional[np.ndarray]:
    """Stream-read a single WAV file (skipping leading lead-in) and downsample to mono target_sr."""
    if not wav_path.exists():
        return None
    try:
        info = sf.info(str(wav_path))
        sr = int(info.samplerate)
        start_frame = max(0, min(int(info.frames), int(round(skip_sec * sr))))
        if start_frame >= info.frames:
            return None
        data, _ = sf.read(str(wav_path), start=start_frame, dtype="float32", always_2d=True)
        if data.size == 0:
            return None
        mono = np.mean(data, axis=1, dtype=np.float32)
        del data
        return _downsample_to_target(mono, sr, target_sr)
    except Exception as exc:
        logger.warning("Failed to read WAV for key detection (%s): %s", wav_path, exc)
        return None


def _viterbi_smooth(scores: np.ndarray, self_bonus: float = SELF_TRANSITION_BONUS) -> List[int]:
    """Lightweight 24-state Viterbi smoothing over window correlation scores."""
    n_win, n_states = scores.shape
    if n_win == 0:
        return []
    if n_win == 1:
        return [int(np.argmax(scores[0]))]

    dp = np.zeros((n_win, n_states), dtype=np.float64)
    back = np.zeros((n_win, n_states), dtype=np.int32)
    dp[0] = scores[0]
    for t in range(1, n_win):
        prev = dp[t - 1]
        best_prev_idx = int(np.argmax(prev))
        best_prev_val = prev[best_prev_idx]
        for s in range(n_states):
            stay = prev[s] + self_bonus
            switch = best_prev_val
            if stay >= switch:
                dp[t, s] = stay + scores[t, s]
                back[t, s] = s
            else:
                dp[t, s] = switch + scores[t, s]
                back[t, s] = best_prev_idx

    path = [0] * n_win
    path[-1] = int(np.argmax(dp[-1]))
    for t in range(n_win - 2, -1, -1):
        path[t] = int(back[t + 1, path[t + 1]])
    return path


def _extract_stable_runs(path: List[int], min_len: int = 2) -> List[Tuple[int, int]]:
    """Return list of (state_idx, run_length) for contiguous runs with length >= min_len."""
    if not path:
        return []
    runs: List[Tuple[int, int]] = []
    cur = path[0]
    length = 1
    for s in path[1:]:
        if s == cur:
            length += 1
        else:
            if length >= min_len:
                runs.append((cur, length))
            cur = s
            length = 1
    if length >= min_len:
        runs.append((cur, length))
    return runs


def _harmonic_filter_simple_mix(y_mono: np.ndarray) -> np.ndarray:
    """Lightweight STFT median-filter percussive suppression for unseparated Simple VS audio."""
    try:
        return librosa.effects.harmonic(y_mono, margin=2.0).astype(np.float32)
    except Exception:
        return y_mono


def _safe_correlate_chroma(vec: np.ndarray) -> np.ndarray:
    if vec.size != 12:
        return np.zeros(24, dtype=np.float64)
    v = vec.astype(np.float64) - float(np.mean(vec))
    norm = float(np.linalg.norm(v))
    if not np.isfinite(norm) or norm < 1e-9:
        return np.zeros(24, dtype=np.float64)
    return _KEY_TEMPLATES @ (v / norm)


def detect_key_from_mono(
    y_mono: np.ndarray,
    sr: int,
    bass_mono: Optional[np.ndarray] = None,
    stems_used: Optional[List[str]] = None,
    apply_harmonic_filter: bool = False,
) -> KeyDetectionResult:
    """
    Detect the musical key (and modulation) from mono audio.
    If modulation is detected across >= 2 stable plateaus, adopts the FIRST stable key.
    Always returns a canonical key from ALL_CANONICAL_KEYS (NaN-safe on silence/noise).
    """
    t0 = time.monotonic()
    used = list(stems_used or [])

    if y_mono is None or y_mono.size == 0:
        return KeyDetectionResult(
            key="C",
            confidence=0.0,
            low_confidence=True,
            modulation_detected=False,
            second_candidate=None,
            tuning_cents=0.0,
            stems_used=used,
            elapsed_sec=round(time.monotonic() - t0, 3),
        )

    y = _downsample_to_target(np.nan_to_num(y_mono, nan=0.0, posinf=0.0, neginf=0.0), sr, TARGET_SR)
    b_sig = (
        _downsample_to_target(np.nan_to_num(bass_mono, nan=0.0, posinf=0.0, neginf=0.0), sr, TARGET_SR)
        if bass_mono is not None and bass_mono.size > 0
        else None
    )

    overall_rms = float(np.sqrt(np.mean(y * y))) if y.size else 0.0
    if not np.isfinite(overall_rms) or overall_rms < 1e-5 or y.size < TARGET_SR // 2:
        return KeyDetectionResult(
            key="C",
            confidence=0.0,
            low_confidence=True,
            modulation_detected=False,
            second_candidate=None,
            tuning_cents=0.0,
            stems_used=used,
            elapsed_sec=round(time.monotonic() - t0, 3),
        )

    if apply_harmonic_filter:
        y = _harmonic_filter_simple_mix(y)

    # Tuning estimation (clamped to [-0.5, 0.5] semitones)
    tuning = 0.0
    try:
        est = float(librosa.estimate_tuning(y=y, sr=TARGET_SR))
        if np.isfinite(est):
            tuning = max(-0.5, min(0.5, est))
    except Exception:
        tuning = 0.0

    # Chroma extraction (tuning-compensated CQT)
    try:
        harm_chroma = librosa.feature.chroma_cqt(
            y=y,
            sr=TARGET_SR,
            hop_length=HOP_LENGTH,
            tuning=tuning,
        )
    except Exception as exc:
        logger.warning("chroma_cqt failed; falling back to C/low confidence: %s", exc)
        return KeyDetectionResult(
            key="C",
            confidence=0.0,
            low_confidence=True,
            modulation_detected=False,
            second_candidate=None,
            tuning_cents=round(tuning * 100.0, 1),
            stems_used=used,
            elapsed_sec=round(time.monotonic() - t0, 3),
        )

    n_frames = harm_chroma.shape[1]
    if b_sig is not None:
        try:
            bass_chroma = librosa.feature.chroma_cqt(
                y=b_sig,
                sr=TARGET_SR,
                hop_length=HOP_LENGTH,
                fmin=float(librosa.note_to_hz("C1")),
                n_octaves=3,
                tuning=tuning,
            )
            min_f = min(n_frames, bass_chroma.shape[1])
            harm_chroma = harm_chroma[:, :min_f]
            bass_chroma = bass_chroma[:, :min_f]
            blended_chroma = 0.75 * harm_chroma + 0.25 * bass_chroma
            n_frames = min_f
        except Exception:
            blended_chroma = harm_chroma
    else:
        try:
            low_chroma = librosa.feature.chroma_cqt(
                y=y,
                sr=TARGET_SR,
                hop_length=HOP_LENGTH,
                fmin=float(librosa.note_to_hz("C1")),
                n_octaves=3,
                tuning=tuning,
            )
            min_f = min(n_frames, low_chroma.shape[1])
            blended_chroma = 0.75 * harm_chroma[:, :min_f] + 0.25 * low_chroma[:, :min_f]
            n_frames = min_f
        except Exception:
            blended_chroma = harm_chroma

    frame_rms = librosa.feature.rms(y=y, frame_length=4096, hop_length=HOP_LENGTH)[0]
    min_f = min(n_frames, len(frame_rms))
    blended_chroma = blended_chroma[:, :min_f]
    frame_rms = frame_rms[:min_f]

    # Gate silent / very low-energy frames
    active_frame_thresh = max(10.0 ** (-45.0 / 20.0), 0.15 * float(np.median(frame_rms[frame_rms > 1e-5])) if np.any(frame_rms > 1e-5) else 0.0)
    fps = TARGET_SR / float(HOP_LENGTH)
    win_frames = max(4, int(round(WINDOW_SEC * fps)))
    hop_frames = max(2, int(round(WINDOW_HOP_SEC * fps)))

    win_scores_list: List[np.ndarray] = []
    win_indices: List[int] = []
    if min_f <= win_frames:
        mask = frame_rms >= active_frame_thresh
        c_vec = np.mean(blended_chroma[:, mask], axis=1) if np.any(mask) else np.mean(blended_chroma, axis=1)
        win_scores_list.append(_safe_correlate_chroma(c_vec))
        win_indices.append(0)
    else:
        starts = list(range(0, min_f - win_frames + 1, hop_frames))
        tail_start = min_f - win_frames
        if not starts or starts[-1] != tail_start:
            starts.append(tail_start)
        for win_pos, start in enumerate(starts):
            end = start + win_frames
            w_rms = frame_rms[start:end]
            mask = w_rms >= active_frame_thresh
            if int(np.sum(mask)) < max(2, win_frames // 4):
                continue
            c_vec = np.mean(blended_chroma[:, start:end][:, mask], axis=1)
            win_scores_list.append(_safe_correlate_chroma(c_vec))
            win_indices.append(win_pos)

    if not win_scores_list:
        c_vec = np.mean(blended_chroma, axis=1)
        win_scores_list.append(_safe_correlate_chroma(c_vec))
        win_indices.append(0)

    # Split into contiguous non-silent segments so silent gaps break Viterbi/run contiguity
    segments: List[List[int]] = [[0]]
    for k in range(1, len(win_indices)):
        if win_indices[k] == win_indices[k - 1] + 1:
            segments[-1].append(k)
        else:
            segments.append([k])

    score_mat = np.stack(win_scores_list, axis=0)
    path: List[int] = [0] * len(win_scores_list)
    runs: List[Tuple[int, int]] = []
    for seg in segments:
        seg_scores = score_mat[seg]
        seg_path = _viterbi_smooth(seg_scores, self_bonus=SELF_TRANSITION_BONUS)
        for local_i, global_i in enumerate(seg):
            path[global_i] = seg_path[local_i]
        runs.extend(_extract_stable_runs(seg_path, min_len=2))

    distinct_stable_keys: List[int] = []
    for state_idx, _length in runs:
        if not distinct_stable_keys or distinct_stable_keys[-1] != state_idx:
            distinct_stable_keys.append(state_idx)

    # First stable key wins on modulation; otherwise dominant state across all active windows
    if len(set(distinct_stable_keys)) >= 2:
        modulation_detected = True
        winner_idx = distinct_stable_keys[0]
        # Score confidence from the windows belonging to the first stable run
        first_run_len = runs[0][1]
        first_indices = [i for i, s in enumerate(path) if s == winner_idx][:first_run_len]
        mean_scores = np.mean(score_mat[first_indices], axis=0)
    else:
        modulation_detected = False
        if runs:
            winner_idx = max(runs, key=lambda r: r[1])[0]
        else:
            winner_idx = int(np.argmax(np.mean(score_mat, axis=0)))
        mean_scores = np.mean(score_mat, axis=0)

    sorted_indices = np.argsort(mean_scores)[::-1]
    second_idx = int(sorted_indices[1]) if sorted_indices[0] == winner_idx else int(sorted_indices[0])
    win_score = float(mean_scores[winner_idx])
    sec_score = float(mean_scores[second_idx])
    raw_margin = max(0.0, win_score - sec_score)
    # Normalize margin cleanly to [0, 1] (a 0.35 Pearson gap is strong key certainty)
    confidence = round(max(0.0, min(1.0, raw_margin / 0.35)), 3)
    if win_score <= 0.15:
        confidence = min(confidence, 0.15)
    low_conf = confidence < LOW_CONFIDENCE_THRESHOLD

    return KeyDetectionResult(
        key=ALL_CANONICAL_KEYS[winner_idx],
        confidence=confidence,
        low_confidence=low_conf,
        modulation_detected=modulation_detected,
        second_candidate=ALL_CANONICAL_KEYS[second_idx],
        tuning_cents=round(tuning * 100.0, 1),
        stems_used=used,
        elapsed_sec=round(time.monotonic() - t0, 3),
    )


def detect_key_from_stems_dict(
    stems: Dict[str, np.ndarray],
    sr: int,
    start_sample: int = 0,
    end_sample: Optional[int] = None,
) -> Optional[KeyDetectionResult]:
    """Run key detection directly on in-memory stems during import/reanalysis."""
    if not stems:
        return None
    harmonic_keys = [k for k in HARMONIC_STEM_PRIORITY if k in stems]
    use_harmonic_filter = False
    if harmonic_keys:
        chosen = harmonic_keys
    elif SIMPLE_MUSIC_ID in stems:
        chosen = [SIMPLE_MUSIC_ID]
        use_harmonic_filter = True
    elif "vocals" in stems:
        chosen = ["vocals"]
    else:
        return None

    acc: Optional[np.ndarray] = None
    bass_mono: Optional[np.ndarray] = None
    for k in chosen:
        arr = stems[k]
        s0 = max(0, min(arr.shape[1], int(start_sample)))
        s1 = arr.shape[1] if end_sample is None else max(s0, min(arr.shape[1], int(end_sample)))
        if s1 <= s0:
            continue
        seg = arr[:, s0:s1]
        mono = np.mean(seg, axis=0, dtype=np.float32) if seg.ndim == 2 else seg.astype(np.float32)
        ds = _downsample_to_target(mono, sr, TARGET_SR)
        if k == "bass":
            bass_mono = ds
        if acc is None:
            acc = ds.copy()
        else:
            mlen = max(len(acc), len(ds))
            if len(acc) < mlen:
                acc = np.pad(acc, (0, mlen - len(acc)))
            if len(ds) < mlen:
                ds = np.pad(ds, (0, mlen - len(ds)))
            acc += ds

    if acc is None:
        return None
    return detect_key_from_mono(
        y_mono=acc,
        sr=TARGET_SR,
        bass_mono=bass_mono,
        stems_used=chosen,
        apply_harmonic_filter=use_harmonic_filter,
    )


def detect_key_from_wav_files(pdir: Path, project: ProjectMap) -> Optional[KeyDetectionResult]:
    """
    Stream base untransposed tracks/*.wav one file at a time into a single mono 11025 Hz buffer.
    Never reads from transpositions/. Skips count_in_duration_sec lead-in silence.
    """
    tracks_dir = pdir / "tracks"
    if not tracks_dir.exists():
        return None

    skip_sec = float(project.count_in_duration_sec or 0.0)
    track_files = {tr.id: tracks_dir / tr.filename for tr in project.tracks}
    harmonic_keys = [k for k in HARMONIC_STEM_PRIORITY if k in track_files and track_files[k].exists()]
    use_harmonic_filter = False
    if harmonic_keys:
        chosen = harmonic_keys
    elif SIMPLE_MUSIC_ID in track_files and track_files[SIMPLE_MUSIC_ID].exists():
        chosen = [SIMPLE_MUSIC_ID]
        use_harmonic_filter = True
    elif "vocals" in track_files and track_files["vocals"].exists():
        chosen = ["vocals"]
    else:
        return None

    acc: Optional[np.ndarray] = None
    bass_mono: Optional[np.ndarray] = None
    used: List[str] = []
    for k in chosen:
        ds = _read_wav_mono_downsampled(track_files[k], skip_sec=skip_sec, target_sr=TARGET_SR)
        if ds is None:
            continue
        used.append(k)
        if k == "bass":
            bass_mono = ds
        if acc is None:
            acc = ds.copy()
        else:
            mlen = max(len(acc), len(ds))
            if len(acc) < mlen:
                acc = np.pad(acc, (0, mlen - len(acc)))
            if len(ds) < mlen:
                ds = np.pad(ds, (0, mlen - len(ds)))
            acc += ds

    if acc is None:
        return None
    return detect_key_from_mono(
        y_mono=acc,
        sr=TARGET_SR,
        bass_mono=bass_mono,
        stems_used=used,
        apply_harmonic_filter=use_harmonic_filter,
    )
