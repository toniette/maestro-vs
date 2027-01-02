from __future__ import annotations

import hashlib
import json
import subprocess
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Protocol, Tuple

import numpy as np

from ..models import SeparationEngine

PROTOCOL_VERSION = 1
WORKER_CODE_VERSION = "1.1.0"
PINNED_AUDIO_SEPARATOR_VERSION = "0.49.2"

BS_ROFORMER_VOCAL_MODEL = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"
BS_ROFORMER_RESURRECTION_MODEL = "bs_roformer_instrumental_resurrection_unwa.ckpt"
BS_ROFORMER_RESURRECTION_CONFIG = "config_bs_roformer_instrumental_resurrection_unwa.yaml"
HTDEMUCS_FT_MODEL = "htdemucs_ft.yaml"
HTDEMUCS_FT_SHARDS: Tuple[str, ...] = (
    "f7e0c4bc-ba3fe64a.th",
    "d12395a8-e57c48e6.th",
    "92cfc3b6-ef3bcb9c.th",
    "04573f0d-f3cf25b2.th",
)
BS_ROFORMER_6S_MODEL = "BS-Roformer-SW.ckpt"
BS_ROFORMER_6S_CONFIG = "BS-Roformer-SW.yaml"

CASCADE_REQUIRED_ARTIFACTS: Tuple[str, ...] = (
    BS_ROFORMER_RESURRECTION_MODEL,
    BS_ROFORMER_RESURRECTION_CONFIG,
    HTDEMUCS_FT_MODEL,
    *HTDEMUCS_FT_SHARDS,
    BS_ROFORMER_6S_MODEL,
    BS_ROFORMER_6S_CONFIG,
)

LAG_CONFIDENCE_THRESHOLD = 0.7
MAX_LAG_SAMPLES = 2048
FOUR_STEM_PIANO_BAND_HZ: Tuple[float, float] = (180.0, 1400.0)
FOUR_STEM_GUITAR_BAND_HZ: Tuple[float, float] = (1400.0, 4800.0)

ENGINE_SPECS: Dict[str, Dict[str, Any]] = {
    SeparationEngine.BS_ROFORMER_CASCADE.value: {
        "stages": [
            BS_ROFORMER_RESURRECTION_MODEL,
            HTDEMUCS_FT_MODEL,
            BS_ROFORMER_6S_MODEL,
        ],
        "max_lag_samples": MAX_LAG_SAMPLES,
        "lag_confidence_threshold": LAG_CONFIDENCE_THRESHOLD,
        "residual_policy": "harmonic_bed_3stage_ft",
    },
    SeparationEngine.BS_ROFORMER_SW.value: {
        "stages": [BS_ROFORMER_6S_MODEL],
        "max_lag_samples": MAX_LAG_SAMPLES,
        "lag_confidence_threshold": LAG_CONFIDENCE_THRESHOLD,
        "residual_policy": "direct_sw",
    },
    SeparationEngine.HTDEMUCS_6S.value: {
        "stages": [SeparationEngine.HTDEMUCS_6S.value],
        "max_lag_samples": MAX_LAG_SAMPLES,
        "residual_policy": "demucs_direct",
    },
    SeparationEngine.HTDEMUCS.value: {
        "stages": [SeparationEngine.HTDEMUCS.value],
        "max_lag_samples": MAX_LAG_SAMPLES,
        "residual_policy": "demucs_direct",
        "four_stem_piano_band_hz": list(FOUR_STEM_PIANO_BAND_HZ),
        "four_stem_guitar_band_hz": list(FOUR_STEM_GUITAR_BAND_HZ),
    },
}

# Pinned SHA-256 digests per BS_ROFORMER_CASCADE artifact (verified with audio-separator 0.49.2).
MODEL_SHA256: Dict[str, str] = {
    "bs_roformer_instrumental_resurrection_unwa.ckpt": "16311025a5133ae6411760ccfe9e3e66b31a01d9d8bec0a03fa7ec4bedac7a15",
    "config_bs_roformer_instrumental_resurrection_unwa.yaml": "d28c16f35e3118c8db3b5b28320d70e3fbb7ab46ab1ff1e60e0332b1e5871ba1",
    "htdemucs_ft.yaml": "69470b8c1bbd674437b51bc9fb491327a10ab0396b702c93389b9cf750016346",
    "f7e0c4bc-ba3fe64a.th": "ba3fe64ae8ef66ac9a4857222ce48efbdc5eb3ad375cb79dd13debee5aaa4066",
    "d12395a8-e57c48e6.th": "e57c48e6b0e38af4f7118d7bd08c49f0a0c0edf7d09143bdd902ea0d237303e6",
    "92cfc3b6-ef3bcb9c.th": "ef3bcb9c8b40d14ae5d51b6db2587339cc12c6b77c0be151ce6d69002e087bf2",
    "04573f0d-f3cf25b2.th": "f3cf25b222c4eed7cd49dd8b2c9597d50c18bd154090f7b919cfa5f93cf22c49",
    "BS-Roformer-SW.ckpt": "24e7d35ee9c64415673d3fd33e06a67cac2c103c5df6267ba1576459c775916e",
    "BS-Roformer-SW.yaml": "b558996f1e25eb48798bd6502505a5de94c4f966d6edfb1a0420f06cc40b501a",
}


def compute_file_sha256(path: Path, chunk_bytes: int = 1024 * 1024) -> str:
    """Return lowercase streaming SHA-256 hex digest for a file."""
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(chunk_bytes)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest().lower()


def verify_model_sha256(
    path: Path,
    expected_sha256: Optional[str] = None,
    sha256_map: Optional[Dict[str, str]] = None,
) -> Tuple[bool, Optional[str], Optional[str]]:
    """Verify a model artifact's SHA-256 digest when pinned.

    Returns (ok, actual_digest, expected_digest). When no digest is pinned,
    returns (True, None, None).
    """
    table = MODEL_SHA256 if sha256_map is None else sha256_map
    raw_expected = expected_sha256 or table.get(path.name)
    if not raw_expected:
        return True, None, None
    expected = raw_expected.lower()
    try:
        actual = compute_file_sha256(path)
    except OSError:
        return False, None, expected
    return actual == expected, actual, expected


def compute_pipeline_fingerprint(
    protocol_version: int = PROTOCOL_VERSION,
    worker_code_version: str = WORKER_CODE_VERSION,
    audio_separator_version: str = PINNED_AUDIO_SEPARATOR_VERSION,
    engine_specs: Optional[Dict[str, Dict[str, Any]]] = None,
    model_sha256: Optional[Dict[str, str]] = None,
) -> str:
    """Compute a 16-hex SHA-256 fingerprint over the separation spec and pinned weights."""
    payload = {
        "protocol_version": protocol_version,
        "worker_code_version": worker_code_version,
        "audio_separator_version": audio_separator_version,
        "engine_specs": ENGINE_SPECS if engine_specs is None else engine_specs,
        "model_sha256": MODEL_SHA256 if model_sha256 is None else model_sha256,
    }
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]


PIPELINE_FINGERPRINT: str = compute_pipeline_fingerprint()


class SeparationError(RuntimeError):
    """Base explicit error for stem separation failures."""


class BackendUnavailableError(SeparationError):
    pass


class ModelDownloadError(SeparationError):
    pass


class SeparationCancelledError(SeparationError):
    pass


class SeparationOOMError(SeparationError):
    pass


class RetryableSeparationError(SeparationError):
    """Transient failure eligible for end-of-queue tail requeue."""


class PermanentSeparationError(SeparationError):
    """Deterministic failure that must not be retried automatically."""


class ResourceLimitSeparationError(SeparationError):
    """Item-specific memory/VRAM limit error eligible for local fallback requeue."""


class SystemicCloudError(SeparationError):
    """Cloud-level fault that trips the circuit breaker without burning item attempts."""

    def __init__(
        self,
        message: str,
        *,
        reason: str = "cloud_error",
        self_healing: bool = True,
    ) -> None:
        super().__init__(message)
        self.reason = reason
        self.self_healing = self_healing


@dataclass
class BackendCapabilities:
    backend_id: str
    audio_separator_available: bool
    demucs_available: bool
    device: str
    models_dir: str
    cached_models: List[str] = field(default_factory=list)


@dataclass
class SeparationRequest:
    canonical_wav_path: Path
    sample_rate: int
    engine: SeparationEngine
    target_samples: int
    work_dir: Optional[Path] = None
    job_id: Optional[str] = None
    attempt: int = 1
    retry_hint: Optional[Dict[str, Any]] = None
    has_queued_peers: Optional[Callable[[], bool]] = None


@dataclass
class SeparationResult:
    stems: Dict[str, np.ndarray]
    engine_used: str
    backend_id: str
    models_used: List[str]
    device: str
    residual_policy: str
    harmonic_bed_snr_db: Optional[float]
    alignment_lag_samples: int
    separate_sec: float
    stage_alignment_lags_samples: Dict[str, int] = field(default_factory=dict)
    stage_lag_confidences: Dict[str, float] = field(default_factory=dict)
    stage_pre_residual_snr_db: Dict[str, float] = field(default_factory=dict)
    warnings: List[str] = field(default_factory=list)
    pipeline_fingerprint: str = ""
    colab_gpu_name: Optional[str] = None
    colab_worker_version: Optional[str] = None
    stage_timings_sec: Dict[str, float] = field(default_factory=dict)
    race_log_meta: Dict[str, Any] = field(default_factory=dict)


ProgressCb = Callable[[float, str, str], None]
ProcessCb = Callable[[Optional[subprocess.Popen[str]]], None]
LocalSubStageCb = Callable[[str], None]
JobMetaCb = Callable[[Dict[str, Any]], None]


class SeparationBackend(Protocol):
    backend_id: str

    def separate(
        self,
        request: SeparationRequest,
        progress_cb: Optional[ProgressCb] = None,
        cancel_event: Optional[threading.Event] = None,
        process_cb: Optional[ProcessCb] = None,
    ) -> SeparationResult:
        ...
