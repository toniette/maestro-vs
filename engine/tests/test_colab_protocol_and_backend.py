from __future__ import annotations

import json
import os
import stat
import threading
import time
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Dict
from urllib.parse import parse_qs, urlparse

import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient

from maestro_engine.audio_io import compute_linked_gain
from maestro_engine.models import SeparationEngine
from maestro_engine.separation.colab_backend import (
    QUOTA_MIN_CACHED_BYTES,
    QUOTA_MIN_UNCACHED_BYTES,
    CloudCircuitBreaker,
    ColabDriveSeparationBackend,
)
from maestro_engine.separation.colab_protocol import (
    DRIVE_META_FILENAME,
    JOB_LEASE_TTL_SEC,
    SlotJobManifest,
    WorkerHeartbeat,
    decode_flac24_bytes,
    encode_flac24_bytes,
    pack_input_archive,
    pack_stems_archive,
    unpack_input_archive,
    unpack_stems_archive,
    utc_now_iso,
)
from maestro_engine.separation.drive_transport import LocalFakeDriveTransport
from maestro_engine.separation.google_auth import (
    GoogleAuthService,
    GoogleReauthRequiredError,
    TokenStore,
)
from maestro_engine.separation.spec import (
    CASCADE_REQUIRED_ARTIFACTS,
    PIPELINE_FINGERPRINT,
    PROTOCOL_VERSION,
    RetryableSeparationError,
    SeparationRequest,
    SystemicCloudError,
)
from maestro_engine.stems_catalog import CANONICAL_STEMS


def _snr_db(ref: np.ndarray, test: np.ndarray) -> float:
    err = ref.astype(np.float64) - test.astype(np.float64)
    p_sig = float(np.mean(ref.astype(np.float64) ** 2))
    p_err = float(np.mean(err ** 2))
    if p_err == 0.0:
        return 144.0
    return 10.0 * float(np.log10(p_sig / p_err))


class _FakeKeyring:
    def __init__(self, *, fail: bool = False) -> None:
        self.fail = fail
        self.store: Dict[tuple[str, str], str] = {}

    def get_keyring(self):
        class _FailKeyring:
            pass

        class _OkKeyring:
            pass

        return _FailKeyring() if self.fail else _OkKeyring()

    def get_password(self, service: str, account: str):
        return self.store.get((service, account))

    def set_password(self, service: str, account: str, value: str) -> None:
        self.store[(service, account)] = value

    def delete_password(self, service: str, account: str) -> None:
        self.store.pop((service, account), None)


def _make_connected_auth(tmp_path: Path, *, email: str = "banda@gmail.com") -> GoogleAuthService:
    ts = TokenStore(tmp_path / "state", keyring_module=_FakeKeyring(fail=False))
    ts.set_refresh_token("fake-refresh-token")
    auth = GoogleAuthService(
        state_dir=tmp_path / "state",
        client_id="client-id.apps.googleusercontent.com",
        client_secret="client-secret",
        token_store=ts,
    )
    st = auth.get_state()
    st.email = email
    st.reauth_required = False
    auth.save_state(st)
    return auth


def test_flac24_headroom_snr_and_over_0dbfs_gain_parity(tmp_path: Path):
    sr = 44100
    n = sr
    t = np.arange(n, dtype=np.float64) / sr

    # Fixture 1: -20 dBFS sine wave -> SNR must be >= 120 dB
    amp_m20 = 10.0 ** (-20.0 / 20.0)
    sig_m20 = np.stack(
        [amp_m20 * np.sin(2 * np.pi * 440.0 * t), amp_m20 * np.cos(2 * np.pi * 440.0 * t)],
        axis=0,
    ).astype(np.float32)
    raw_flac, scale = encode_flac24_bytes(sig_m20, sr)
    assert scale == 1.0
    decoded = decode_flac24_bytes(raw_flac, scale, sr, target_samples=n)
    assert _snr_db(sig_m20, decoded) >= 120.0

    # Fixture 2: > 0 dBFS peak preserved via 1-LSB headroom scaling for compute_linked_gain
    sig_hot = (sig_m20 * 25.0).astype(np.float32)  # peak ~ 2.5 (+8 dBFS)
    raw_hot, scale_hot = encode_flac24_bytes(sig_hot, sr)
    assert scale_hot > 2.4
    decoded_hot = decode_flac24_bytes(raw_hot, scale_hot, sr, target_samples=n)
    assert _snr_db(sig_hot, decoded_hot) >= 120.0

    g_ref, _ = compute_linked_gain({"drums": sig_hot}, ceiling=0.966)
    g_dec, _ = compute_linked_gain({"drums": decoded_hot}, ceiling=0.966)
    assert abs(g_ref - g_dec) < 1e-4

    # Non-finite rejection
    bad = sig_m20.copy()
    bad[0, 10] = float("nan")
    with pytest.raises(ValueError, match="non_finite_audio"):
        encode_flac24_bytes(bad, sr)


def test_archive_safety_sha256_and_nonce_validation(tmp_path: Path):
    sr = 44100
    n = 1024
    audio = np.zeros((2, n), dtype=np.float32)
    inp = tmp_path / "input.zip"
    size, sha = pack_input_archive(
        audio, sr, inp, job_id="j1", job_nonce="nonceA", engine="bs_roformer_cascade", target_samples=n
    )
    assert size > 0
    dec, meta = unpack_input_archive(inp, expected_sha256=sha, expected_job_nonce="nonceA")
    assert dec.shape == (2, n)
    assert meta["job_nonce"] == "nonceA"

    # Tampered SHA-256 rejected
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        unpack_input_archive(inp, expected_sha256="0" * 64)

    # Wrong job_nonce rejected
    with pytest.raises(ValueError, match="job_nonce mismatch"):
        unpack_input_archive(inp, expected_sha256=sha, expected_job_nonce="wrong")

    # Zip traversal member rejected via archive_utils.validate_zip_member_safety
    evil = tmp_path / "evil.zip"
    with zipfile.ZipFile(evil, "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr("../escape.flac", b"bad")
    with pytest.raises(ValueError):
        unpack_stems_archive(evil, expected_sr=sr, target_samples=n)

    # Symlink member rejected
    sym = tmp_path / "sym.zip"
    with zipfile.ZipFile(sym, "w", compression=zipfile.ZIP_STORED) as zf:
        zi = zipfile.ZipInfo("drums.flac")
        zi.external_attr = (stat.S_IFLNK | 0o777) << 16
        zf.writestr(zi, b"/etc/passwd")
    with pytest.raises(ValueError):
        unpack_stems_archive(sym, expected_sr=sr, target_samples=n)


def test_colab_backend_happy_path_disposable_delete_and_cache_clear(tmp_path: Path):
    sr = 44100
    n = 4096
    audio = np.full((2, n), 0.1, dtype=np.float32)
    src = tmp_path / "canonical.wav"
    import soundfile as sf

    sf.write(src, audio.T, sr, subtype="FLOAT")

    auth = _make_connected_auth(tmp_path)
    drive = LocalFakeDriveTransport(tmp_path / "fake_drive", limit_bytes=15 * 1024**3, usage_bytes=0)
    breaker = CloudCircuitBreaker()
    backend = ColabDriveSeparationBackend(
        auth_service=auth,
        transport=drive,
        circuit_breaker=breaker,
        poll_interval_sec=0.01,
        sleep_fn=lambda _: None,
    )
    meta = backend.ensure_provisioned()
    slot = meta.slots[0]

    # Seed fresh compatible heartbeat with all 9 models cached
    hb = WorkerHeartbeat(
        worker_id="colab-t4-1",
        protocol_version=PROTOCOL_VERSION,
        worker_version="1.1.0",
        pipeline_fingerprint=PIPELINE_FINGERPRINT,
        gpu_name="Tesla T4",
        vram_gb=15.0,
        gpu_available=True,
        cached_models=list(CASCADE_REQUIRED_ARTIFACTS),
        state="idle",
        updated_at_utc=utc_now_iso(),
    )
    drive.write_json_in_place(meta.heartbeat_file_id, hb.to_dict())

    # Simulate Colab worker thread completing the job as soon as slot_0/job.json becomes pending
    stop_worker = threading.Event()

    def _fake_colab():
        while not stop_worker.is_set():
            raw = drive.read_json(slot.job_file_id) or {}
            jm = SlotJobManifest.from_dict(raw)
            if jm.state == "pending" and jm.stems_file_id:
                stems_zip = tmp_path / "worker_stems.zip"
                stems = {k: np.full((2, n), 0.05, dtype=np.float32) for k in CANONICAL_STEMS}
                sz, sha = pack_stems_archive(
                    stems,
                    sr,
                    stems_zip,
                    job_id=jm.job_id,
                    job_nonce=jm.job_nonce,
                    telemetry={
                        "models_used": ["m1"],
                        "residual_policy": "harmonic_bed_3stage_ft",
                        "harmonic_bed_snr_db": 45.0,
                        "alignment_lag_samples": 0,
                        "colab_gpu_name": "Tesla T4",
                        "colab_infer_sec": 0.42,
                        "pipeline_fingerprint": PIPELINE_FINGERPRINT,
                    },
                )
                drive.upload_file_in_place(jm.stems_file_id, stems_zip)
                drive.write_json_in_place(
                    slot.status_file_id,
                    {
                        "job_id": jm.job_id,
                        "job_nonce": jm.job_nonce,
                        "worker_id": "colab-t4-1",
                        "pipeline_fingerprint": PIPELINE_FINGERPRINT,
                        "state": "completed",
                        "pct": 100.0,
                        "stems_size": sz,
                        "stems_sha256": sha,
                        "updated_at_utc": utc_now_iso(),
                    },
                )
                return
            time.sleep(0.01)

    t = threading.Thread(target=_fake_colab, daemon=True)
    t.start()
    try:
        res = backend.separate(
            SeparationRequest(
                canonical_wav_path=src,
                sample_rate=sr,
                engine=SeparationEngine.BS_ROFORMER_CASCADE,
                target_samples=n,
                job_id="job_colab_1",
            )
        )
    finally:
        stop_worker.set()
        t.join(timeout=2.0)

    assert res.backend_id == "colab_gpu"
    assert res.pipeline_fingerprint == PIPELINE_FINGERPRINT
    assert res.stage_timings_sec["colab_infer"] == 0.42
    # Both disposable input_*.zip and stems_*.zip must be permanently deleted (zero Trash)
    leftovers = [e for e in drive.list_children(meta.queue_folder_id) if e.name.endswith(".zip")]
    assert leftovers == []
    assert len(drive.deleted_ids) == 2
    assert drive.trashed_ids == []

    # Populate 2 model cache placeholders and verify clear_model_cache() works offline from Colab
    dummy_model = tmp_path / "dummy_model.bin"
    dummy_model.write_bytes(b"M" * 4096)
    first_key = CASCADE_REQUIRED_ARTIFACTS[0]
    drive.upload_file_in_place(meta.cache_file_ids[first_key], dummy_model)
    assert backend.get_cache_size_bytes() == 4096

    cleared = backend.clear_model_cache()
    assert cleared["deleted_count"] == len(CASCADE_REQUIRED_ARTIFACTS)
    assert cleared["reclaimed_bytes"] == 4096
    assert backend.get_cache_size_bytes() == 0


def test_quota_guard_version_mismatch_fencing_and_janitor(tmp_path: Path):
    sr = 44100
    n = 1024
    src = tmp_path / "canonical.wav"
    import soundfile as sf

    sf.write(src, np.zeros((n, 2), dtype=np.float32), sr, subtype="FLOAT")

    auth = _make_connected_auth(tmp_path)
    drive = LocalFakeDriveTransport(tmp_path / "fake_drive", limit_bytes=10 * 1024**3, usage_bytes=0)
    breaker = CloudCircuitBreaker()
    backend = ColabDriveSeparationBackend(auth_service=auth, transport=drive, circuit_breaker=breaker)
    meta = backend.ensure_provisioned()
    slot = meta.slots[0]

    # 1. Version mismatch trips non-self-healing breaker
    drive.write_json_in_place(
        meta.heartbeat_file_id,
        WorkerHeartbeat(
            worker_id="w1",
            protocol_version=PROTOCOL_VERSION,
            worker_version="0.9.0",
            pipeline_fingerprint="badbeef000000000",
            gpu_name="T4",
            gpu_available=True,
            state="idle",
            updated_at_utc=utc_now_iso(),
        ).to_dict(),
    )
    with pytest.raises(SystemicCloudError) as ei:
        backend.separate(
            SeparationRequest(canonical_wav_path=src, sample_rate=sr, engine=SeparationEngine.BS_ROFORMER_CASCADE, target_samples=n)
        )
    assert ei.value.reason == "version_mismatch"
    assert ei.value.self_healing is False
    assert breaker.is_open() is True
    breaker.reset()

    # 2. Quota guard: < 3 GiB uncached trips quota_full
    drive.write_json_in_place(
        meta.heartbeat_file_id,
        WorkerHeartbeat(
            worker_id="w1",
            protocol_version=PROTOCOL_VERSION,
            worker_version="1.1.0",
            pipeline_fingerprint=PIPELINE_FINGERPRINT,
            gpu_name="T4",
            gpu_available=True,
            cached_models=[],
            state="idle",
            updated_at_utc=utc_now_iso(),
        ).to_dict(),
    )
    drive.set_quota(limit_bytes=QUOTA_MIN_UNCACHED_BYTES - 1, usage_bytes=0)
    with pytest.raises(SystemicCloudError) as ei2:
        backend.separate(
            SeparationRequest(canonical_wav_path=src, sample_rate=sr, engine=SeparationEngine.BS_ROFORMER_CASCADE, target_samples=n)
        )
    assert ei2.value.reason == "quota_full"
    assert ei2.value.self_healing is False
    breaker.reset()

    # 3. Cached models only require >= 1 GiB
    drive.write_json_in_place(
        meta.heartbeat_file_id,
        WorkerHeartbeat(
            worker_id="w1",
            protocol_version=PROTOCOL_VERSION,
            worker_version="1.1.0",
            pipeline_fingerprint=PIPELINE_FINGERPRINT,
            gpu_name="T4",
            gpu_available=True,
            cached_models=list(CASCADE_REQUIRED_ARTIFACTS),
            state="idle",
            updated_at_utc=utc_now_iso(),
        ).to_dict(),
    )
    drive.set_quota(limit_bytes=QUOTA_MIN_CACHED_BYTES - 1, usage_bytes=0)
    with pytest.raises(SystemicCloudError) as ei3:
        backend.separate(
            SeparationRequest(canonical_wav_path=src, sample_rate=sr, engine=SeparationEngine.BS_ROFORMER_CASCADE, target_samples=n)
        )
    assert ei3.value.reason == "quota_full"
    breaker.reset()

    # 4. Multi-instance lease fencing refuses clobbering another client's active lease
    drive.set_quota(limit_bytes=15 * 1024**3, usage_bytes=0)
    future_exp = (datetime.now(timezone.utc) + timedelta(minutes=10)).isoformat()
    drive.write_json_in_place(
        slot.job_file_id,
        SlotJobManifest(
            state="pending",
            client_instance_id="other-desktop-id",
            job_id="other_job",
            job_nonce="n_other",
            lease_expires_at_utc=future_exp,
        ).to_dict(),
    )
    with pytest.raises(RetryableSeparationError):
        backend.separate(
            SeparationRequest(canonical_wav_path=src, sample_rate=sr, engine=SeparationEngine.BS_ROFORMER_CASCADE, target_samples=n)
        )

    # 5. TTL orphan janitor ignores fresh lease, sweeps expired lease + orphan zip
    assert backend.sweep_expired_slots() == {"reset_slots": 0, "deleted_orphans": 0}
    old_exp = (datetime.now(timezone.utc) - timedelta(seconds=JOB_LEASE_TTL_SEC)).isoformat()
    orphan_in = drive.create_binary_file(meta.queue_folder_id, "input_old.zip")
    drive.set_modified_time(orphan_in, old_exp)
    drive.write_json_in_place(
        slot.job_file_id,
        SlotJobManifest(
            state="pending",
            client_instance_id="other-desktop-id",
            job_id="old_job",
            job_nonce="n_old",
            input_file_id=orphan_in,
            lease_expires_at_utc=old_exp,
        ).to_dict(),
    )
    swept = backend.sweep_expired_slots()
    assert swept["reset_slots"] == 1
    assert swept["deleted_orphans"] >= 1
    assert (drive.read_json(slot.job_file_id) or {})["state"] == "idle"


def test_google_auth_pkce_state_refresh_invalid_grant_and_headless_fallback(tmp_path: Path):
    def _mock_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/token":
            body = parse_qs(request.content.decode("utf-8"))
            if body.get("grant_type") == ["authorization_code"]:
                assert "code_verifier" in body
                return httpx.Response(
                    200,
                    json={"access_token": "acc-1", "refresh_token": "ref-1", "expires_in": 3600},
                )
            if body.get("grant_type") == ["refresh_token"]:
                return httpx.Response(400, json={"error": "invalid_grant"})
        if request.url.path == "/oauth2/v3/userinfo":
            return httpx.Response(200, json={"email": "musico@gmail.com"})
        return httpx.Response(200, json={})

    client = httpx.Client(transport=httpx.MockTransport(_mock_handler))
    ts = TokenStore(tmp_path / "headless", keyring_module=_FakeKeyring(fail=True))
    auth = GoogleAuthService(
        state_dir=tmp_path / "headless",
        client_id="cid",
        client_secret="csec",
        http_client=client,
        token_store=ts,
    )

    flow = auth.create_auth_url("http://127.0.0.1:8765/api/cloud/google/callback")
    parsed = urlparse(flow["auth_url"])
    qs = parse_qs(parsed.query)
    assert qs["code_challenge_method"] == ["S256"]
    assert "https://www.googleapis.com/auth/drive.file" in qs["scope"][0]

    # Invalid CSRF state rejected
    with pytest.raises(ValueError, match="Estado CSRF inválido"):
        auth.handle_callback("code123", "wrong-state")

    res = auth.handle_callback("code123", flow["state"])
    assert res["email"] == "musico@gmail.com"
    assert res["headless_token_warning"] is True
    assert auth.headless_token_warning is True
    if os.name == "posix":
        mode = (tmp_path / "headless" / "cloud_token.json").stat().st_mode & 0o777
        assert mode == 0o600

    # Single-use state cannot be replayed
    with pytest.raises(ValueError):
        auth.handle_callback("code123", flow["state"])

    # invalid_grant transitions to reauth_required
    with pytest.raises(GoogleReauthRequiredError):
        auth.get_access_token(force_refresh=True)
    assert auth.get_state().reauth_required is True
    assert auth.is_connected() is False


def test_cloud_routes_local_token_and_shutdown_guard(tmp_path: Path, monkeypatch):
    import maestro_engine.server as srv

    monkeypatch.setenv("MAESTRO_LOCAL_TOKEN", "secret-local-token")
    auth = GoogleAuthService(state_dir=tmp_path / "srv_state", client_id="", client_secret="")
    drive = LocalFakeDriveTransport(tmp_path / "srv_drive")
    cb = CloudCircuitBreaker()
    backend = ColabDriveSeparationBackend(auth_service=auth, transport=drive, circuit_breaker=cb)
    monkeypatch.setattr(srv, "GOOGLE_AUTH", auth)
    monkeypatch.setattr(srv, "DRIVE_TRANSPORT", drive)
    monkeypatch.setattr(srv, "CLOUD_CIRCUIT_BREAKER", cb)
    monkeypatch.setattr(srv, "COLAB_BACKEND", backend)

    client = TestClient(srv.app)

    # Missing token -> 403
    assert client.get("/api/cloud/google/status").status_code == 403
    assert client.post("/api/shutdown").status_code == 403

    # Cross-site header / bad Origin -> 403 even with token
    headers = {"X-Maestro-Local-Token": "secret-local-token"}
    assert client.get(
        "/api/cloud/google/status", headers={**headers, "Sec-Fetch-Site": "cross-site"}
    ).status_code == 403
    assert client.get(
        "/api/cloud/google/status", headers={**headers, "Origin": "https://evil.example"}
    ).status_code == 403

    # Valid token returns unconfigured status + /api/health includes cloud
    st = client.get("/api/cloud/google/status", headers=headers)
    assert st.status_code == 200
    assert st.json()["configured"] is False
    assert st.json()["worker_status"] == "disconnected"

    assert client.post("/api/cloud/google/auth-url", headers=headers).status_code == 503

    nb = client.get("/api/cloud/google/notebook-url", headers=headers)
    assert nb.status_code == 200
    assert nb.json()["pipeline_fingerprint"] == PIPELINE_FINGERPRINT

    h = client.get("/api/health")
    assert h.status_code == 200
    assert h.json()["cloud"]["worker_status"] == "disconnected"

    # Callback with bogus state returns 400
    assert client.get("/api/cloud/google/callback?code=x&state=bad").status_code == 400

    # Shutdown returns cancelled count
    sd = client.post("/api/shutdown", headers=headers)
    assert sd.status_code == 200
    assert "cancelled_jobs" in sd.json()


def test_colab_worker_runner_round_trip_and_cuda_oom(tmp_path: Path):
    import soundfile as sf
    from maestro_engine.separation.colab_worker import ColabWorkerRunner
    from maestro_engine.separation.spec import ResourceLimitSeparationError, SeparationOOMError, SeparationResult

    sr = 44100
    n = 2048
    src = tmp_path / "canonical.wav"
    sf.write(src, np.full((n, 2), 0.1, dtype=np.float32), sr, subtype="FLOAT")

    auth = _make_connected_auth(tmp_path)
    drive = LocalFakeDriveTransport(tmp_path / "worker_drive", limit_bytes=15 * 1024**3, usage_bytes=0)
    breaker = CloudCircuitBreaker()
    backend = ColabDriveSeparationBackend(
        auth_service=auth,
        transport=drive,
        circuit_breaker=breaker,
        poll_interval_sec=0.01,
        sleep_fn=lambda _: None,
    )
    meta = backend.ensure_provisioned()
    slot = meta.slots[0]

    fail_oom = [False]

    class _FakeGpuBackend:
        def separate(self, request, progress_cb=None, cancel_event=None):
            if fail_oom[0]:
                raise SeparationOOMError("CUDA out of memory")
            return SeparationResult(
                stems={k: np.full((2, request.target_samples), 0.05, dtype=np.float32) for k in CANONICAL_STEMS},
                engine_used=request.engine.value,
                backend_id="local",
                models_used=["m_ok"],
                device="cuda",
                residual_policy="harmonic_bed_3stage_ft",
                harmonic_bed_snr_db=42.0,
                alignment_lag_samples=0,
                separate_sec=0.25,
                pipeline_fingerprint=PIPELINE_FINGERPRINT,
            )

    runner = ColabWorkerRunner(
        transport=drive,
        models_dir=tmp_path / "worker_models",
        gpu_detector=lambda: (True, "Tesla T4", 15.0),
        backend_selector=lambda _: _FakeGpuBackend(),
        poll_sec=0.01,
    )
    runner._set_hb_state("idle", None, meta)

    # 1. Happy-path round-trip between ColabDriveSeparationBackend and ColabWorkerRunner
    def _run_once_when_pending():
        for _ in range(100):
            if runner.process_slot_once(meta):
                return
            time.sleep(0.01)

    t = threading.Thread(target=_run_once_when_pending, daemon=True)
    t.start()
    res = backend.separate(
        SeparationRequest(
            canonical_wav_path=src,
            sample_rate=sr,
            engine=SeparationEngine.BS_ROFORMER_CASCADE,
            target_samples=n,
            job_id="job_e2e_1",
        )
    )
    t.join(timeout=2.0)
    assert res.backend_id == "colab_gpu"
    assert res.colab_gpu_name == "Tesla T4"
    assert res.pipeline_fingerprint == PIPELINE_FINGERPRINT

    # 2. CUDA OOM classified and mapped to ResourceLimitSeparationError
    fail_oom[0] = True
    t2 = threading.Thread(target=_run_once_when_pending, daemon=True)
    t2.start()
    with pytest.raises(ResourceLimitSeparationError):
        backend.separate(
            SeparationRequest(
                canonical_wav_path=src,
                sample_rate=sr,
                engine=SeparationEngine.BS_ROFORMER_CASCADE,
                target_samples=n,
                job_id="job_e2e_oom",
            )
        )
    t2.join(timeout=2.0)
    assert (drive.read_json(slot.status_file_id) or {})["error_code"] == "CUDA_OOM"


def test_google_auth_loads_console_downloaded_client_json(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("MAESTRO_GOOGLE_CLIENT_ID", raising=False)
    monkeypatch.delenv("MAESTRO_GOOGLE_CLIENT_SECRET", raising=False)
    state_dir = tmp_path / "oauth_state"
    state_dir.mkdir()

    auth = GoogleAuthService(state_dir=state_dir)
    assert auth.is_configured() is False

    # 1. Native Google Cloud Console download format: client_secret_*.json with {"installed": ...}
    console_file = state_dir / "client_secret_12345.apps.googleusercontent.com.json"
    console_file.write_text(
        json.dumps(
            {
                "installed": {
                    "client_id": "console-id.apps.googleusercontent.com",
                    "client_secret": "console-secret",
                }
            }
        ),
        encoding="utf-8",
    )
    assert auth.is_configured() is True
    assert auth.client_id == "console-id.apps.googleusercontent.com"
    assert auth.client_secret == "console-secret"

    # 2. Preferred flat google_oauth_client.json overrides client_secret_*.json
    flat_file = state_dir / "google_oauth_client.json"
    flat_file.write_text(
        json.dumps({"client_id": "flat-id", "client_secret": "flat-secret"}),
        encoding="utf-8",
    )
    assert auth.client_id == "flat-id"
    assert auth.client_secret == "flat-secret"

