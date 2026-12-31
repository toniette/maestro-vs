from __future__ import annotations

import tempfile
import threading
from pathlib import Path
from typing import Callable, Dict, Optional, Tuple

import numpy as np

from .audio_io import pad_or_trim, save_audio_wav
from .models import SeparationEngine
from .separation_backends import (
    ProcessCb,
    ProgressCb,
    SeparationRequest,
    SeparationResult,
    is_audio_separator_available,
    is_demucs_available,
    select_backend,
)
from .stems_catalog import CANONICAL_STEMS, STEM_METADATA, STEM_ORDER

__all__ = [
    "CANONICAL_STEMS",
    "STEM_METADATA",
    "STEM_ORDER",
    "is_audio_separator_available",
    "is_demucs_available",
    "separate_stems",
    "separate_stems_with_result",
]


def separate_stems_with_result(
    canonical_wav_path: Path,
    target_samples: int,
    sr: int,
    engine: SeparationEngine,
    progress_cb: Optional[ProgressCb] = None,
    cancel_event: Optional[threading.Event] = None,
    process_cb: Optional[ProcessCb] = None,
    work_dir: Optional[Path] = None,
) -> SeparationResult:
    """
    Execute stem separation via the configured SeparationBackend.
    Never silently falls back to fast_dsp on neural failures.
    """
    backend = select_backend(engine)
    req = SeparationRequest(
        canonical_wav_path=canonical_wav_path,
        sample_rate=sr,
        engine=engine,
        target_samples=target_samples,
        work_dir=work_dir,
    )
    if process_cb is not None:
        return backend.separate(
            req,
            progress_cb=progress_cb,
            cancel_event=cancel_event,
            process_cb=process_cb,
        )
    return backend.separate(
        req,
        progress_cb=progress_cb,
        cancel_event=cancel_event,
    )


def separate_stems(
    source_path: Path,
    audio: np.ndarray,
    sr: int,
    engine: SeparationEngine,
    progress_cb: Optional[Callable[[float, str], None]] = None,
    cancel_event: Optional[threading.Event] = None,
    work_dir: Optional[Path] = None,
) -> Tuple[Dict[str, np.ndarray], str]:
    """
    Backward-compatible facade around separate_stems_with_result().
    Materializes a canonical float32 WAV in work_dir (or temp dir if omitted)
    and propagates neural errors explicitly.
    """
    def _wrap_cb(pct: float, _sub: str, detail: str) -> None:
        if progress_cb:
            progress_cb(pct, detail)

    if work_dir is not None:
        work_dir.mkdir(parents=True, exist_ok=True)
        canon_wav = work_dir / "canonical_input.wav"
        try:
            save_audio_wav(canon_wav, pad_or_trim(audio, audio.shape[1]), sr=sr, bit_depth=32, peak_limit=False)
            res = separate_stems_with_result(
                canonical_wav_path=canon_wav,
                target_samples=audio.shape[1],
                sr=sr,
                engine=engine,
                progress_cb=_wrap_cb if progress_cb else None,
                cancel_event=cancel_event,
                work_dir=work_dir,
            )
            return res.stems, res.engine_used
        finally:
            try:
                canon_wav.unlink(missing_ok=True)
            except Exception:
                pass

    with tempfile.TemporaryDirectory(prefix="maestro_canon_") as td:
        canon_wav = Path(td) / "canonical_input.wav"
        save_audio_wav(canon_wav, pad_or_trim(audio, audio.shape[1]), sr=sr, bit_depth=32, peak_limit=False)
        res = separate_stems_with_result(
            canonical_wav_path=canon_wav,
            target_samples=audio.shape[1],
            sr=sr,
            engine=engine,
            progress_cb=_wrap_cb if progress_cb else None,
            cancel_event=cancel_event,
        )
        return res.stems, res.engine_used
