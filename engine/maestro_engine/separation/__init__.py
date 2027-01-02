from __future__ import annotations

import os

from ..models import SeparationEngine
from .colab_backend import (
    CloudCircuitBreaker,
    ColabDriveSeparationBackend,
)
from .drive_transport import (
    DriveTransport,
    HttpxDriveTransport,
    LocalFakeDriveTransport,
)
from .google_auth import (
    GoogleAuthError,
    GoogleAuthService,
    GoogleReauthRequiredError,
)
from .local_backend import (
    LocalAudioSeparatorBackend,
    LocalDemucsBackend,
    LocalFastDspBackend,
    _min_valid_model_file_bytes,
    _run_audio_separator_stage,
    _terminate_process_group,
    apply_subprocess_low_priority,
    build_low_priority_env,
    compute_bg_thread_cap,
    detect_compute_device,
    get_backend_capabilities,
    get_cached_roformer_models,
    is_audio_separator_available,
    is_demucs_available,
    is_engine_cached,
    is_model_cached,
    is_model_file_valid,
    local_neural_semaphore,
    prefetch_model_if_needed,
    resolve_models_dir,
    resolve_required_model_files,
    resolve_required_model_files_for_engine,
    resume_process_group,
    suspend_process_group,
)
from .racing_backend import (
    CloudRuntimeRegistry,
    PhaseAwareHedgePolicy,
    RacingSeparationBackend,
    RemoteHeartbeatSnapshot,
    get_cloud_runtime_registry,
    reset_cloud_runtime_registry,
)
from .spec import (
    BS_ROFORMER_6S_CONFIG,
    BS_ROFORMER_6S_MODEL,
    BS_ROFORMER_RESURRECTION_CONFIG,
    BS_ROFORMER_RESURRECTION_MODEL,
    BS_ROFORMER_VOCAL_MODEL,
    CASCADE_REQUIRED_ARTIFACTS,
    ENGINE_SPECS,
    FOUR_STEM_GUITAR_BAND_HZ,
    FOUR_STEM_PIANO_BAND_HZ,
    HTDEMUCS_FT_MODEL,
    HTDEMUCS_FT_SHARDS,
    LAG_CONFIDENCE_THRESHOLD,
    MAX_LAG_SAMPLES,
    MODEL_SHA256,
    PINNED_AUDIO_SEPARATOR_VERSION,
    PIPELINE_FINGERPRINT,
    PROTOCOL_VERSION,
    WORKER_CODE_VERSION,
    BackendCapabilities,
    BackendUnavailableError,
    JobMetaCb,
    LocalSubStageCb,
    ModelDownloadError,
    PermanentSeparationError,
    ProcessCb,
    ProgressCb,
    ResourceLimitSeparationError,
    RetryableSeparationError,
    SeparationBackend,
    SeparationCancelledError,
    SeparationError,
    SeparationOOMError,
    SeparationRequest,
    SeparationResult,
    SystemicCloudError,
    compute_file_sha256,
    compute_pipeline_fingerprint,
    verify_model_sha256,
)


def select_backend(engine: SeparationEngine) -> SeparationBackend:
    if engine in (SeparationEngine.FAST_DSP, SeparationEngine.NONE):
        return LocalFastDspBackend()
    if engine in (SeparationEngine.BS_ROFORMER_CASCADE, SeparationEngine.BS_ROFORMER_SW):
        local: SeparationBackend = LocalAudioSeparatorBackend()
    elif engine in (SeparationEngine.HTDEMUCS_6S, SeparationEngine.HTDEMUCS):
        local = LocalDemucsBackend()
    else:
        return LocalFastDspBackend()

    if os.environ.get("MAESTRO_DISABLE_CLOUD_COLAB") == "1":
        return local

    registry = get_cloud_runtime_registry()
    if registry.remote_backend is not None:
        return RacingSeparationBackend(
            local_backend=local,
            remote_backend=registry.remote_backend,
            policy=registry.hedge_policy,
            circuit_breaker=registry.circuit_breaker,
            heartbeat_provider=registry.get_heartbeat_snapshot,
        )
    return local


__all__ = [
    "BS_ROFORMER_6S_CONFIG",
    "BS_ROFORMER_6S_MODEL",
    "BS_ROFORMER_RESURRECTION_CONFIG",
    "BS_ROFORMER_RESURRECTION_MODEL",
    "BS_ROFORMER_VOCAL_MODEL",
    "CASCADE_REQUIRED_ARTIFACTS",
    "ENGINE_SPECS",
    "FOUR_STEM_GUITAR_BAND_HZ",
    "FOUR_STEM_PIANO_BAND_HZ",
    "HTDEMUCS_FT_MODEL",
    "HTDEMUCS_FT_SHARDS",
    "LAG_CONFIDENCE_THRESHOLD",
    "MAX_LAG_SAMPLES",
    "MODEL_SHA256",
    "PINNED_AUDIO_SEPARATOR_VERSION",
    "PIPELINE_FINGERPRINT",
    "PROTOCOL_VERSION",
    "WORKER_CODE_VERSION",
    "BackendCapabilities",
    "BackendUnavailableError",
    "CloudCircuitBreaker",
    "CloudRuntimeRegistry",
    "ColabDriveSeparationBackend",
    "DriveTransport",
    "GoogleAuthError",
    "GoogleAuthService",
    "GoogleReauthRequiredError",
    "HttpxDriveTransport",
    "JobMetaCb",
    "LocalAudioSeparatorBackend",
    "LocalDemucsBackend",
    "LocalFakeDriveTransport",
    "LocalFastDspBackend",
    "LocalSubStageCb",
    "ModelDownloadError",
    "PermanentSeparationError",
    "PhaseAwareHedgePolicy",
    "ProcessCb",
    "ProgressCb",
    "RacingSeparationBackend",
    "RemoteHeartbeatSnapshot",
    "ResourceLimitSeparationError",
    "RetryableSeparationError",
    "SeparationBackend",
    "SeparationCancelledError",
    "SeparationError",
    "SeparationOOMError",
    "SeparationRequest",
    "SeparationResult",
    "SystemicCloudError",
    "_min_valid_model_file_bytes",
    "_run_audio_separator_stage",
    "_terminate_process_group",
    "apply_subprocess_low_priority",
    "build_low_priority_env",
    "compute_bg_thread_cap",
    "compute_file_sha256",
    "compute_pipeline_fingerprint",
    "detect_compute_device",
    "get_backend_capabilities",
    "get_cached_roformer_models",
    "get_cloud_runtime_registry",
    "is_audio_separator_available",
    "is_demucs_available",
    "is_engine_cached",
    "is_model_cached",
    "is_model_file_valid",
    "local_neural_semaphore",
    "prefetch_model_if_needed",
    "reset_cloud_runtime_registry",
    "resolve_models_dir",
    "resolve_required_model_files",
    "resolve_required_model_files_for_engine",
    "resume_process_group",
    "select_backend",
    "suspend_process_group",
    "verify_model_sha256",
]
