from __future__ import annotations

import inspect
import tempfile
import threading
from pathlib import Path
from typing import Any, Callable, Dict, Optional, Tuple

import numpy as np

from .audio_io import pad_or_trim, save_audio_wav
from .models import SeparationEngine
from .separation import (
    JobMetaCb,
    LocalSubStageCb,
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
    local_sub_stage_cb: Optional[LocalSubStageCb] = None,
    job_meta_cb: Optional[JobMetaCb] = None,
    job_id: Optional[str] = None,
    attempt: int = 1,
    retry_hint: Optional[Dict[str, Any]] = None,
    has_queued_peers: Optional[Callable[[], bool]] = None,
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
        job_id=job_id,
        attempt=attempt,
        retry_hint=retry_hint,
        has_queued_peers=has_queued_peers,
    )
    kwargs: Dict[str, Any] = {
        "progress_cb": progress_cb,
        "cancel_event": cancel_event,
    }
    try:
        params = inspect.signature(backend.separate).parameters
    except (TypeError, ValueError):
        params = {}
    accepts_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
    if process_cb is not None and (accepts_var_kw or "process_cb" in params):
        kwargs["process_cb"] = process_cb
    if local_sub_stage_cb is not None and (accepts_var_kw or "local_sub_stage_cb" in params):
        kwargs["local_sub_stage_cb"] = local_sub_stage_cb
    if job_meta_cb is not None and (accepts_var_kw or "job_meta_cb" in params):
        kwargs["job_meta_cb"] = job_meta_cb
    return backend.separate(req, **kwargs)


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
