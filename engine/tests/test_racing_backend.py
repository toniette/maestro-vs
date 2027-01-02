from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional
from unittest.mock import MagicMock, patch

import numpy as np
import pytest

from maestro_engine.models import SeparationEngine
from maestro_engine.separation import (
    PIPELINE_FINGERPRINT,
    PROTOCOL_VERSION,
    BackendUnavailableError,
    PhaseAwareHedgePolicy,
    RacingSeparationBackend,
    RemoteHeartbeatSnapshot,
    ResourceLimitSeparationError,
    SeparationCancelledError,
    SeparationOOMError,
    SeparationRequest,
    SeparationResult,
    SystemicCloudError,
    get_cloud_runtime_registry,
    reset_cloud_runtime_registry,
    select_backend,
)
from maestro_engine.stems_catalog import CANONICAL_STEMS


class FakeClock:
    def __init__(self, start: float = 100.0) -> None:
        self._lock = threading.Lock()
        self.now = start

    def __call__(self) -> float:
        with self._lock:
            return self.now

    def advance(self, dt: float) -> None:
        with self._lock:
            self.now += dt


def _make_request(
    tmp_path: Path,
    *,
    engine: SeparationEngine = SeparationEngine.BS_ROFORMER_CASCADE,
    target_samples: int = 128,
    retry_hint: Optional[Dict[str, Any]] = None,
    has_queued_peers: Optional[Callable[[], bool]] = None,
) -> SeparationRequest:
    wav = tmp_path / "canonical.wav"
    wav.write_bytes(b"RIFF")
    return SeparationRequest(
        canonical_wav_path=wav,
        sample_rate=44100,
        engine=engine,
        target_samples=target_samples,
        work_dir=tmp_path,
        job_id="job-1",
        attempt=1,
        retry_hint=retry_hint,
        has_queued_peers=has_queued_peers,
    )


def _make_result(
    target_samples: int = 128,
    *,
    backend_id: str = "colab_gpu",
    device: str = "colab_t4",
    fingerprint: str = PIPELINE_FINGERPRINT,
    fill_value: float = 0.1,
    missing_stem: Optional[str] = None,
    wrong_length: Optional[int] = None,
) -> SeparationResult:
    stems: Dict[str, np.ndarray] = {}
    for idx, k in enumerate(CANONICAL_STEMS):
        if k == missing_stem:
            continue
        length = wrong_length if (wrong_length is not None and k == "vocals") else target_samples
        stems[k] = np.full((2, length), fill_value + idx * 0.01, dtype=np.float32)
    return SeparationResult(
        stems=stems,
        engine_used=SeparationEngine.BS_ROFORMER_CASCADE.value,
        backend_id=backend_id,
        models_used=["m1"],
        device=device,
        residual_policy="harmonic_bed_3stage_ft",
        harmonic_bed_snr_db=40.0,
        alignment_lag_samples=0,
        separate_sec=0.1,
        pipeline_fingerprint=fingerprint,
    )


def _warm_hb(
    *,
    age_sec: float = 5.0,
    gpu_available: bool = True,
    protocol_version: int = PROTOCOL_VERSION,
    pipeline_fingerprint: str = PIPELINE_FINGERPRINT,
    state: str = "idle",
) -> RemoteHeartbeatSnapshot:
    return RemoteHeartbeatSnapshot(
        worker_id="colab-1",
        protocol_version=protocol_version,
        worker_version="1.1.0",
        pipeline_fingerprint=pipeline_fingerprint,
        gpu_name="Tesla T4",
        gpu_available=gpu_available,
        state=state,
        age_sec=age_sec,
    )


class _FakeBackend:
    def __init__(
        self,
        backend_id: str,
        fn: Callable[..., SeparationResult],
    ) -> None:
        self.backend_id = backend_id
        self.fn = fn
        self.calls = 0

    def separate(
        self,
        request: SeparationRequest,
        progress_cb=None,
        cancel_event=None,
        process_cb=None,
        local_sub_stage_cb=None,
        job_meta_cb=None,
    ) -> SeparationResult:
        self.calls += 1
        return self.fn(
            request,
            progress_cb=progress_cb,
            cancel_event=cancel_event,
            process_cb=process_cb,
            local_sub_stage_cb=local_sub_stage_cb,
            job_meta_cb=job_meta_cb,
        )


@pytest.mark.parametrize(
    "hb,expected_reason",
    [
        (None, "no_heartbeat"),
        (_warm_hb(age_sec=91.0), "stale_heartbeat"),
        (_warm_hb(gpu_available=False), "gpu_unavailable"),
        (_warm_hb(pipeline_fingerprint="deadbeefdeadbeef"), "version_mismatch"),
        (_warm_hb(protocol_version=PROTOCOL_VERSION + 1), "version_mismatch"),
    ],
)
def test_incompatible_or_stale_heartbeat_skips_remote_completely(
    tmp_path: Path, hb: Optional[RemoteHeartbeatSnapshot], expected_reason: str
):
    local = _FakeBackend("local", lambda req, **kw: _make_result(req.target_samples, backend_id="local", device="cpu"))
    remote = _FakeBackend("colab_gpu", lambda req, **kw: _make_result(req.target_samples))
    meta_events: List[Dict[str, Any]] = []

    racing = RacingSeparationBackend(
        local_backend=local,
        remote_backend=remote,
        heartbeat_provider=lambda: hb,
        local_device_fn=lambda: "cpu",
    )
    res = racing.separate(_make_request(tmp_path), job_meta_cb=meta_events.append)

    assert remote.calls == 0
    assert local.calls == 1
    assert res.backend_id == "local"
    assert res.race_log_meta["skip_reason"] == expected_reason
    assert meta_events[0]["execution_mode"] == "local"


def test_warm_progress_suppresses_local_until_45s_stall(tmp_path: Path):
    clock = FakeClock(100.0)
    local_started = threading.Event()
    remote_release = threading.Event()

    def _remote_fn(req, progress_cb=None, cancel_event=None, **kw):
        progress_cb(0.2, "uploading_cloud", "Enviando para a nuvem")
        time.sleep(0.05)
        clock.advance(20.0)
        progress_cb(0.5, "separating_cloud", "Separando na nuvem")
        # Not stalled yet at +20s -> local must still not be started.
        assert not local_started.is_set()
        # Now jump past the 45s stall timeout without emitting progress.
        clock.advance(46.0)
        # Wait until local finishes or wins.
        remote_release.wait(timeout=2.0)
        raise SeparationCancelledError("cancelled")

    def _local_fn(req, **kw):
        local_started.set()
        res = _make_result(req.target_samples, backend_id="local", device="cpu")
        remote_release.set()
        return res

    local = _FakeBackend("local", _local_fn)
    remote = _FakeBackend("colab_gpu", _remote_fn)
    policy = PhaseAwareHedgePolicy(stall_timeout_sec=45.0, poll_interval_sec=0.01, monotonic_fn=clock)

    racing = RacingSeparationBackend(
        local_backend=local,
        remote_backend=remote,
        policy=policy,
        heartbeat_provider=lambda: _warm_hb(),
        local_device_fn=lambda: "cpu",
    )
    res = racing.separate(_make_request(tmp_path))

    assert remote.calls == 1
    assert local.calls == 1
    assert local_started.is_set()
    assert res.backend_id == "local"
    assert res.race_log_meta["remote_stalled"] is True


def test_live_playback_defers_local_spawn_until_pause(tmp_path: Path):
    clock = FakeClock(100.0)
    playing = [True]
    local_spawned_while_playing = [False]
    remote_done = threading.Event()

    def _remote_fn(req, cancel_event=None, **kw):
        remote_done.wait(timeout=2.0)
        raise RuntimeError("remote dropped")

    def _local_fn(req, **kw):
        if playing[0]:
            local_spawned_while_playing[0] = True
        return _make_result(req.target_samples, backend_id="local", device="cpu")

    policy = PhaseAwareHedgePolicy(
        stall_timeout_sec=45.0,
        poll_interval_sec=0.01,
        monotonic_fn=clock,
        is_live_playback_active=lambda: playing[0],
    )
    local = _FakeBackend("local", _local_fn)
    remote = _FakeBackend("colab_gpu", _remote_fn)
    racing = RacingSeparationBackend(
        local_backend=local,
        remote_backend=remote,
        policy=policy,
        heartbeat_provider=lambda: _warm_hb(),
        local_device_fn=lambda: "cpu",
    )

    def _unblock_and_pause():
        remote_done.set()
        time.sleep(0.08)
        assert local.calls == 0  # Still deferred while live audio plays
        playing[0] = False

    t = threading.Thread(target=_unblock_and_pause, daemon=True)
    t.start()
    res = racing.separate(_make_request(tmp_path))
    t.join(timeout=2.0)

    assert local_spawned_while_playing[0] is False
    assert local.calls == 1
    assert res.backend_id == "local"


def test_remote_cuda_oom_propagates_when_peers_queued(tmp_path: Path):
    def _remote_oom(req, **kw):
        raise SeparationOOMError("CUDA out of memory")

    local = _FakeBackend("local", lambda req, **kw: _make_result(req.target_samples, backend_id="local", device="cpu"))
    remote = _FakeBackend("colab_gpu", _remote_oom)
    racing = RacingSeparationBackend(
        local_backend=local,
        remote_backend=remote,
        policy=PhaseAwareHedgePolicy(poll_interval_sec=0.01),
        heartbeat_provider=lambda: _warm_hb(),
        local_device_fn=lambda: "cpu",
    )

    with pytest.raises(ResourceLimitSeparationError):
        racing.separate(_make_request(tmp_path, has_queued_peers=lambda: True))
    assert local.calls == 0

    # Without queued peers, falls back inline to local CPU.
    res = racing.separate(_make_request(tmp_path, has_queued_peers=lambda: False))
    assert local.calls == 1
    assert res.backend_id == "local"


@pytest.mark.parametrize(
    "bad_kwargs",
    [
        {"fill_value": float("nan")},
        {"fill_value": float("inf")},
        {"wrong_length": 64},
        {"missing_stem": "piano"},
        {"fingerprint": "0000000000000000"},
    ],
)
def test_invalid_remote_result_does_not_cancel_surviving_local(tmp_path: Path, bad_kwargs: Dict[str, Any]):
    clock = FakeClock(100.0)
    local_cancelled = [False]

    def _remote_bad(req, **kw):
        return _make_result(req.target_samples, **bad_kwargs)

    def _local_good(req, cancel_event=None, **kw):
        time.sleep(0.05)
        if cancel_event and cancel_event.is_set():
            local_cancelled[0] = True
            raise SeparationCancelledError("should not cancel")
        return _make_result(req.target_samples, backend_id="local", device="cpu")

    local = _FakeBackend("local", _local_good)
    remote = _FakeBackend("colab_gpu", _remote_bad)
    racing = RacingSeparationBackend(
        local_backend=local,
        remote_backend=remote,
        policy=PhaseAwareHedgePolicy(poll_interval_sec=0.01, monotonic_fn=clock),
        heartbeat_provider=lambda: _warm_hb(),
        local_device_fn=lambda: "cpu",
    )
    res = racing.separate(_make_request(tmp_path))

    assert local_cancelled[0] is False
    assert res.backend_id == "local"
    assert res.race_log_meta["winner"] == "local"


def test_remote_progress_isolated_from_local_sub_stage_and_monotonic(tmp_path: Path):
    emitted_pcts: List[float] = []
    local_sub_stages: List[str] = []

    def _remote_fn(req, progress_cb=None, **kw):
        progress_cb(0.20, "uploading_cloud", "Enviando para a nuvem")
        progress_cb(0.50, "separating_cloud", "Separando na nuvem")
        progress_cb(0.35, "separating_cloud", "Out-of-order lower pct")
        progress_cb(0.90, "downloading_cloud", "Baixando instrumentos")
        return _make_result(req.target_samples)

    local = _FakeBackend("local", lambda req, **kw: _make_result(req.target_samples, backend_id="local", device="cpu"))
    remote = _FakeBackend("colab_gpu", _remote_fn)
    racing = RacingSeparationBackend(
        local_backend=local,
        remote_backend=remote,
        policy=PhaseAwareHedgePolicy(poll_interval_sec=0.01),
        heartbeat_provider=lambda: _warm_hb(),
        local_device_fn=lambda: "cpu",
    )
    res = racing.separate(
        _make_request(tmp_path),
        progress_cb=lambda pct, sub, detail: emitted_pcts.append(pct),
        local_sub_stage_cb=local_sub_stages.append,
    )

    assert res.backend_id == "colab_gpu"
    assert local_sub_stages == []
    assert emitted_pcts == [0.20, 0.50, 0.50, 0.90]


def test_remote_win_terminates_sigstopped_local_and_unregisters_proc(tmp_path: Path):
    clock = FakeClock(100.0)
    fake_proc = MagicMock()
    fake_proc.pid = 99999
    fake_proc.poll.return_value = None
    proc_events: List[Any] = []
    local_registered = threading.Event()
    local_cancel_seen = threading.Event()

    def _remote_fn(req, **kw):
        assert local_registered.wait(timeout=2.0)
        return _make_result(req.target_samples)

    def _local_fn(req, cancel_event=None, process_cb=None, **kw):
        process_cb(fake_proc)
        local_registered.set()
        cancel_event.wait(timeout=2.0)
        local_cancel_seen.set()
        raise SeparationCancelledError("local lost")

    local = _FakeBackend("local", _local_fn)
    remote = _FakeBackend("colab_gpu", _remote_fn)
    policy = PhaseAwareHedgePolicy(stall_timeout_sec=0.0, poll_interval_sec=0.01, monotonic_fn=clock)

    with patch("maestro_engine.separation.racing_backend._terminate_process_group") as mock_kill:
        racing = RacingSeparationBackend(
            local_backend=local,
            remote_backend=remote,
            policy=policy,
            heartbeat_provider=lambda: _warm_hb(),
            local_device_fn=lambda: "cpu",
        )
        res = racing.separate(_make_request(tmp_path), process_cb=proc_events.append)

    assert res.backend_id == "colab_gpu"
    assert local_cancel_seen.is_set()
    mock_kill.assert_called_with(fake_proc)
    assert proc_events[-1] is None


def test_local_backend_unavailable_falls_back_to_remote_only(tmp_path: Path):
    clock = FakeClock(100.0)

    def _local_missing(req, **kw):
        raise BackendUnavailableError("audio-separator missing")

    def _remote_slow_ok(req, **kw):
        time.sleep(0.08)
        return _make_result(req.target_samples)

    policy = PhaseAwareHedgePolicy(stall_timeout_sec=0.0, poll_interval_sec=0.01, monotonic_fn=clock)
    racing = RacingSeparationBackend(
        local_backend=_FakeBackend("local", _local_missing),
        remote_backend=_FakeBackend("colab_gpu", _remote_slow_ok),
        policy=policy,
        heartbeat_provider=lambda: _warm_hb(),
        local_device_fn=lambda: "cpu",
    )
    res = racing.separate(_make_request(tmp_path))
    assert res.backend_id == "colab_gpu"

    # If remote also fails with SystemicCloudError, surface deterministic remote error.
    racing_fail = RacingSeparationBackend(
        local_backend=_FakeBackend("local", _local_missing),
        remote_backend=_FakeBackend(
            "colab_gpu",
            lambda req, **kw: (_ for _ in ()).throw(SystemicCloudError("quota full", reason="quota_full", self_healing=False)),
        ),
        policy=PhaseAwareHedgePolicy(poll_interval_sec=0.01, monotonic_fn=clock),
        heartbeat_provider=lambda: _warm_hb(),
        local_device_fn=lambda: "cpu",
    )
    with pytest.raises(SystemicCloudError):
        racing_fail.separate(_make_request(tmp_path))


def test_local_cuda_disable_env_and_fast_dsp_bypass_remote(tmp_path: Path, monkeypatch):
    local = _FakeBackend("local", lambda req, **kw: _make_result(req.target_samples, backend_id="local", device="cuda"))
    remote = _FakeBackend("colab_gpu", lambda req, **kw: _make_result(req.target_samples))

    # 1. Local CUDA bypass
    racing_cuda = RacingSeparationBackend(
        local_backend=local,
        remote_backend=remote,
        heartbeat_provider=lambda: _warm_hb(),
        local_device_fn=lambda: "cuda",
    )
    res = racing_cuda.separate(_make_request(tmp_path))
    assert remote.calls == 0
    assert res.race_log_meta["skip_reason"] == "local_cuda_bypass"

    # 2. FAST_DSP bypass
    racing_dsp = RacingSeparationBackend(
        local_backend=local,
        remote_backend=remote,
        heartbeat_provider=lambda: _warm_hb(),
        local_device_fn=lambda: "cpu",
    )
    res_dsp = racing_dsp.separate(_make_request(tmp_path, engine=SeparationEngine.FAST_DSP))
    assert remote.calls == 0
    assert res_dsp.race_log_meta["skip_reason"] == "non_neural_engine"

    # 3. MAESTRO_DISABLE_CLOUD_COLAB=1 bypass
    monkeypatch.setenv("MAESTRO_DISABLE_CLOUD_COLAB", "1")
    res_env = racing_dsp.separate(_make_request(tmp_path))
    assert remote.calls == 0
    assert res_env.race_log_meta["skip_reason"] == "cloud_disabled_env"

    reg = reset_cloud_runtime_registry()
    reg.register_remote(remote_backend=remote)
    selected = select_backend(SeparationEngine.BS_ROFORMER_CASCADE)
    assert selected.backend_id == "local"
    monkeypatch.delenv("MAESTRO_DISABLE_CLOUD_COLAB")
    selected_racing = select_backend(SeparationEngine.BS_ROFORMER_CASCADE)
    assert selected_racing.backend_id == "racing"
    assert get_cloud_runtime_registry() is reg
    reset_cloud_runtime_registry()
