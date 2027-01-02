from __future__ import annotations

import os
import signal
import subprocess
import threading
import time
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from maestro_engine import server
from maestro_engine.job_queue import (
    JobQueueManager,
    PlaybackGuardController,
    ProjectBusyError,
    QueueFullError,
    startup_cleanup,
)
from maestro_engine.models import SeparationEngine
from maestro_engine.separation_backends import (
    _terminate_process_group,
    build_low_priority_env,
    compute_bg_thread_cap,
)


def test_dual_lane_fifo_and_fast_lane_not_blocked():
    q = JobQueueManager(max_queue_depth=10, start_workers=True)
    heavy_started = threading.Event()
    heavy_release = threading.Event()
    fast_done = threading.Event()
    heavy_order: list[str] = []

    try:
        def heavy_runner_1(cancel_evt, _pcb, _proccb):
            heavy_order.append("h1")
            heavy_started.set()
            heavy_release.wait(timeout=3.0)

        def heavy_runner_2(cancel_evt, _pcb, _proccb):
            heavy_order.append("h2")

        def fast_runner(cancel_evt, _pcb, _proccb):
            fast_done.set()

        q.enqueue("j_h1", "p_h1", "Heavy 1", "import", SeparationEngine.BS_ROFORMER_CASCADE, heavy_runner_1)
        assert heavy_started.wait(timeout=2.0)

        j_h2 = q.enqueue("j_h2", "p_h2", "Heavy 2", "import", SeparationEngine.BS_ROFORMER_SW, heavy_runner_2)
        assert j_h2.lane == "heavy"
        assert j_h2.queue_position == 1

        j_fast = q.enqueue("j_f1", "p_f1", "Fast Demo", "demo", SeparationEngine.FAST_DSP, fast_runner)
        assert j_fast.lane == "fast"
        assert fast_done.wait(timeout=2.0), "Fast lane must not block behind Heavy lane"

        heavy_release.set()
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline and q.get_job("j_h2").status != "completed":
            time.sleep(0.05)

        assert heavy_order == ["h1", "h2"]
        assert q.get_job("j_h2").status == "completed"
    finally:
        heavy_release.set()
        q.stop()


def test_list_jobs_sort_order_and_pruning():
    q = JobQueueManager(max_queue_depth=5, max_terminal_history=5, start_workers=False)
    try:
        # Enqueue 8 finished jobs by executing synchronously via _execute_task
        for i in range(8):
            q.enqueue(
                f"j_done_{i}",
                f"p_done_{i}",
                f"Song {i}",
                "demo",
                SeparationEngine.FAST_DSP,
                lambda _c, _p, _pr: None,
            )
            task = q._lanes["fast"].popleft()
            q._execute_task(task)
            time.sleep(0.005)

        # Keep 1 running and 1 queued heavy job
        q.enqueue("j_run", "p_run", "Running Song", "import", SeparationEngine.BS_ROFORMER_CASCADE, lambda *_: None)
        t_run = q._lanes["heavy"].popleft()
        q._jobs["j_run"].status = "running"
        q._jobs["j_run"].started_at = "2026-12-27T00:00:01+00:00"
        _ = t_run

        q.enqueue("j_q1", "p_q1", "Queued 1", "import", SeparationEngine.BS_ROFORMER_CASCADE, lambda *_: None)

        listed = q.list_jobs()
        assert listed[0].job_id == "j_run"
        assert listed[1].job_id == "j_q1"
        terminal = [j for j in listed if j.status == "completed"]
        assert len(terminal) == 5
        # Newest finished first
        assert terminal[0].job_id == "j_done_7"
        assert terminal[-1].job_id == "j_done_3"
    finally:
        q.stop()


def test_atomic_double_submit_and_instant_queued_cancel():
    q = JobQueueManager(max_queue_depth=4, start_workers=False)
    cleanup_called = threading.Event()
    try:
        q.enqueue("j1", "p1", "Track 1", "reseparate", SeparationEngine.BS_ROFORMER_CASCADE, lambda *_: None, cleanup_cb=cleanup_called.set)
        with pytest.raises(ProjectBusyError):
            q.enqueue("j2", "p1", "Track 1", "reseparate", SeparationEngine.BS_ROFORMER_CASCADE, lambda *_: None)

        cancelled = q.cancel_job("j1")
        assert cancelled.status == "cancelled"
        assert cancelled.queue_position is None
        assert cleanup_called.is_set()
        # Project lock must be released immediately after queued cancel
        assert not q.is_project_busy("p1")
        q.ensure_project_not_busy("p1")
    finally:
        q.stop()


def test_queue_full_and_delete_clear_endpoints():
    q = JobQueueManager(max_queue_depth=1, start_workers=False)
    try:
        q.enqueue("j1", "p1", "Song 1", "import", SeparationEngine.BS_ROFORMER_CASCADE, lambda *_: None)
        with pytest.raises(QueueFullError):
            q.enqueue("j2", "p2", "Song 2", "import", SeparationEngine.BS_ROFORMER_CASCADE, lambda *_: None)

        with pytest.raises(ProjectBusyError):
            q.delete_job("j1")

        q.cancel_job("j1")
        assert q.clear_finished() == 1
        assert q.list_jobs() == []
    finally:
        q.stop()


def test_server_job_endpoints_and_playback_guard():
    client = TestClient(server.app)
    res_pg = client.post("/api/system/playback-guard", json={"client_id": "test_c1", "active": True, "reason": "playing"})
    assert res_pg.status_code == 200
    assert res_pg.json()["active"] is True

    res_pg_off = client.post("/api/system/playback-guard", json={"client_id": "test_c1", "active": False, "reason": "idle"})
    assert res_pg_off.status_code == 200
    assert res_pg_off.json()["active"] is False

    res_clear = client.post("/api/jobs/clear-finished")
    assert res_clear.status_code == 200
    assert "cleared" in res_clear.json()


def test_playback_guard_gating_and_lease_expiry():
    suspended: list[str] = []
    resumed: list[str] = []
    fake_proc = MagicMock(spec=subprocess.Popen)
    fake_proc.poll.return_value = None

    ctrl = PlaybackGuardController(
        lease_ttl_sec=0.15,
        suspend_fn=lambda _p: (suspended.append("stop") or True),
        resume_fn=lambda _p: (resumed.append("cont") or True),
        start_watchdog=False,
    )

    # Never suspend during downloading_model
    ctrl.register_worker("j1", fake_proc, sub_stage="downloading_model")
    ctrl.update_lease("c1", True, "playing")
    assert suspended == []

    # Entering separating while lease active pauses immediately
    ctrl.update_worker_sub_stage("j1", "separating")
    assert suspended == ["stop"]

    # After lease expires, watchdog check resumes automatically
    time.sleep(0.2)
    ctrl.check_leases_once()
    assert resumed == ["cont"]


def test_terminate_process_group_sends_sigcont_after_sigterm():
    if os.name != "posix":
        pytest.skip("POSIX signal ordering check")
    fake_proc = MagicMock(spec=subprocess.Popen)
    fake_proc.pid = 424242
    fake_proc.poll.return_value = None
    fake_proc.wait.return_value = 0

    calls: list[tuple[int, int]] = []
    with (
        patch("maestro_engine.separation.local_backend.os.getpgid", return_value=424242),
        patch("maestro_engine.separation.local_backend.os.killpg", side_effect=lambda pgid, sig: calls.append((pgid, sig))),
    ):
        _terminate_process_group(fake_proc)

    assert calls == [(424242, signal.SIGTERM), (424242, signal.SIGCONT)]


def test_thread_cap_and_low_priority_env():
    with patch("maestro_engine.separation.local_backend.os.cpu_count", return_value=8), patch.dict(os.environ, {}, clear=False):
        os.environ.pop("MAESTRO_BG_THREADS", None)
        cap = compute_bg_thread_cap()
        assert cap == 6  # Leaves 2 cores free on 8-core machine
        env = build_low_priority_env(cap)
        assert env["OMP_NUM_THREADS"] == "6"
        assert env["OMP_WAIT_POLICY"] == "PASSIVE"
        assert env["KMP_BLOCKTIME"] == "0"


def test_startup_cleanup_removes_orphans_and_preserves_valid_projects(tmp_path: Path):
    q_up = tmp_path / ".queue_uploads" / "job_stale"
    q_up.mkdir(parents=True)
    (q_up / "upload.wav").write_bytes(b"123")

    orphan = tmp_path / "vs_orphan1"
    orphan.mkdir(parents=True)
    (orphan / "source.wav").write_bytes(b"123")

    valid = tmp_path / "vs_valid1"
    valid.mkdir(parents=True)
    (valid / "project.json").write_text("{}", encoding="utf-8")
    stale_staging = valid / "staging" / "resep_abc"
    stale_staging.mkdir(parents=True)
    (stale_staging / "tmp.wav").write_bytes(b"123")
    stale_sep = valid / "staging" / "sep_xyz"
    stale_sep.mkdir(parents=True)
    (stale_sep / "tmp.wav").write_bytes(b"123")

    startup_cleanup(tmp_path)

    assert not q_up.exists()
    assert not orphan.exists()
    assert not stale_staging.exists()
    assert not stale_sep.exists()
    assert valid.exists()
    assert (valid / "project.json").exists()


def test_explicit_sub_stage_prevents_suspend_during_download():
    suspended: list[str] = []
    fake_proc = MagicMock(spec=subprocess.Popen)
    fake_proc.poll.return_value = None

    q = JobQueueManager(max_queue_depth=4, start_workers=False)
    q.playback_guard._suspend_fn = lambda _p: (suspended.append("stop") or True)
    q.playback_guard._resume_fn = lambda _p: True
    try:
        q.playback_guard.update_lease("c_dl", True, "playing")

        def runner(_cancel, pcb, proccb):
            # Explicit sub_stage='downloading_model' even though stage text says 'Separando instrumentos'
            pcb(20.0, "Separando instrumentos", "etapa 1 de 3", "downloading_model")
            proccb(fake_proc)
            assert suspended == []
            pcb(40.0, "Separando instrumentos", "etapa 1 de 3", "separating")
            assert suspended == ["stop"]
            proccb(None)

        q.enqueue("j_dl", "p_dl", "Download Guard", "import", SeparationEngine.BS_ROFORMER_CASCADE, runner)
        task = q._lanes["heavy"].popleft()
        q._execute_task(task)
    finally:
        q.stop()


def test_has_active_stage_or_playback_lease_covers_show_mode_and_playing():
    ctrl = PlaybackGuardController(lease_ttl_sec=5.0, start_watchdog=False)
    assert ctrl.has_active_show_lease() is False
    assert ctrl.has_active_stage_or_playback_lease() is False

    ctrl.update_lease("c1", True, "show_mode")
    assert ctrl.has_active_show_lease() is False
    assert ctrl.has_active_stage_or_playback_lease() is True

    ctrl.update_lease("c1", True, "playing")
    assert ctrl.has_active_show_lease() is True
    assert ctrl.has_active_stage_or_playback_lease() is True

    ctrl.update_lease("c1", False, "idle")
    assert ctrl.has_active_show_lease() is False
    assert ctrl.has_active_stage_or_playback_lease() is False


def test_separation_engine_none_uses_fast_lane():
    from maestro_engine.job_queue import is_neural_engine
    from maestro_engine.models import SeparationEngine

    assert is_neural_engine(SeparationEngine.NONE) is False
    assert is_neural_engine(SeparationEngine.FAST_DSP) is False
    assert is_neural_engine(SeparationEngine.BS_ROFORMER_CASCADE) is True


def test_playback_guard_ignores_idle_lease():
    suspended: list[str] = []
    fake_proc = MagicMock(spec=subprocess.Popen)
    fake_proc.poll.return_value = None

    ctrl = PlaybackGuardController(
        lease_ttl_sec=5.0,
        suspend_fn=lambda _p: (suspended.append("stop") or True),
        resume_fn=lambda _p: True,
        start_watchdog=False,
    )
    ctrl.register_worker("j_idle", fake_proc, sub_stage="separating")
    assert ctrl.update_lease("c_idle", True, "idle") is False
    assert suspended == []
    assert ctrl.has_active_stage_or_playback_lease() is False


def test_playback_guard_never_suspends_after_resume_before_terminate():
    import threading

    events: list[str] = []
    fake_proc = MagicMock(spec=subprocess.Popen)
    fake_proc.poll.return_value = None

    ctrl = PlaybackGuardController(
        lease_ttl_sec=5.0,
        suspend_fn=lambda _p: (events.append("suspend") or True),
        resume_fn=lambda _p: (events.append("resume") or True),
        start_watchdog=False,
    )
    ctrl.register_worker("j_term", fake_proc, sub_stage="separating")
    ctrl.update_lease("c_play", True, "playing")
    assert events == ["suspend"]

    # Mark terminating via resume_before_terminate, then try to suspend again via lease/stage update
    ctrl.resume_before_terminate("j_term")
    events.clear()
    ctrl.update_worker_sub_stage("j_term", "separating")
    ctrl.update_lease("c_play2", True, "playing")
    assert "suspend" not in events


def test_queued_cancel_invokes_cleanup_once_even_after_dequeue():
    cleaned = 0

    def _cleanup():
        nonlocal cleaned
        cleaned += 1

    q = JobQueueManager(max_queue_depth=4, start_workers=False)
    try:
        q.enqueue("j_c1", "p_c1", "Cancel Race", "import", SeparationEngine.NONE, lambda *_: None, cleanup_cb=_cleanup)
        # Simulate race where task was popped from deque and marked running before cancel arrived
        task = q._lanes["fast"].popleft()
        q.cancel_job("j_c1")
        q._execute_task(task)
        assert cleaned == 1
    finally:
        q.stop()


def test_atomic_tail_requeue_preserves_upload_and_runs_peer_first():
    from maestro_engine.separation import RetryableSeparationError

    seen_order: list[tuple[str, int]] = []
    attempt_cleanups = 0
    terminal_cleanups = 0
    observed_statuses_j1: list[str] = []

    q = JobQueueManager(max_queue_depth=10, start_workers=False, single_item_cooldown_sec=0.0)
    try:
        def _runner_j1(cancel_evt, progress_cb, process_cb, *, attempt=1, **kw):
            seen_order.append(("j1", attempt))
            if attempt == 1:
                raise RetryableSeparationError("transient drop")

        def _runner_j2(cancel_evt, progress_cb, process_cb, *, attempt=1, **kw):
            seen_order.append(("j2", attempt))

        q.enqueue(
            "j1", "p1", "Song 1", "import", SeparationEngine.FAST_DSP, _runner_j1,
            max_attempts=3,
            attempt_cleanup_cb=lambda: nonlocal_inc("attempt"),
            terminal_cleanup_cb=lambda: nonlocal_inc("term"),
        )
        def nonlocal_inc(kind: str):
            nonlocal attempt_cleanups, terminal_cleanups
            if kind == "attempt":
                attempt_cleanups += 1
            else:
                terminal_cleanups += 1

        q.enqueue("j2", "p2", "Song 2", "import", SeparationEngine.FAST_DSP, _runner_j2, max_attempts=3)

        # Pop and run j1 attempt 1 -> must fail retryably and requeue to tail BEHIND j2
        t1 = q._lanes["fast"].popleft()
        q._execute_task(t1)
        j1_after = q.get_job("j1")
        observed_statuses_j1.append(j1_after.status)
        assert j1_after.status == "queued"
        assert j1_after.attempt == 2
        assert j1_after.last_error == "transient drop"
        assert attempt_cleanups == 1
        assert terminal_cleanups == 0
        assert q.is_project_busy("p1") is True

        # Next in FIFO is j2!
        t_next = q._lanes["fast"].popleft()
        assert t_next.job_id == "j2"
        q._execute_task(t_next)

        # Then j1 attempt 2 runs and completes, firing terminal cleanup once
        t_retry = q._lanes["fast"].popleft()
        assert t_retry.job_id == "j1"
        q._execute_task(t_retry)
        assert q.get_job("j1").status == "completed"
        assert terminal_cleanups == 1
        assert seen_order == [("j1", 1), ("j2", 1), ("j1", 2)]
        assert "failed" not in observed_statuses_j1
    finally:
        q.stop()


def test_deterministic_oom_and_systemic_cloud_classification():
    from maestro_engine.separation import (
        PermanentSeparationError,
        ResourceLimitSeparationError,
        SystemicCloudError,
        get_cloud_runtime_registry,
        reset_cloud_runtime_registry,
    )

    # 1. Deterministic PermanentSeparationError -> 0 retries, can_retry=False
    term_count = 0
    q = JobQueueManager(max_queue_depth=10, start_workers=False, single_item_cooldown_sec=0.0, local_ml_available_fn=lambda _: True)
    try:
        q.enqueue(
            "j_det", "p_det", "Corrupt", "import", SeparationEngine.BS_ROFORMER_CASCADE,
            lambda *_, **__: (_ for _ in ()).throw(PermanentSeparationError("bad file")),
            max_attempts=3,
            terminal_cleanup_cb=lambda: None,
        )
        t = q._lanes["heavy"].popleft()
        q._execute_task(t)
        j = q.get_job("j_det")
        assert j.status == "failed"
        assert j.attempt == 1
        assert j.can_retry is False
    finally:
        q.stop()

    # 2. ResourceLimitSeparationError with local ML -> requeues with force_local=True
    seen_hints: list[dict] = []
    q2 = JobQueueManager(max_queue_depth=10, start_workers=False, single_item_cooldown_sec=0.0, local_ml_available_fn=lambda _: True)
    try:
        def _oom_then_ok(cancel_evt, progress_cb, process_cb, *, retry_hint=None, attempt=1, **kw):
            seen_hints.append(dict(retry_hint or {}))
            if attempt == 1:
                raise ResourceLimitSeparationError("CUDA OOM")

        q2.enqueue("j_oom", "p_oom", "Medley", "import", SeparationEngine.BS_ROFORMER_CASCADE, _oom_then_ok, max_attempts=3)
        q2._execute_task(q2._lanes["heavy"].popleft())
        assert q2.get_job("j_oom").status == "queued"
        q2._execute_task(q2._lanes["heavy"].popleft())
        assert q2.get_job("j_oom").status == "completed"
        assert seen_hints == [{}, {"force_local": True}]
    finally:
        q2.stop()

    # 3. SystemicCloudError -> trips breaker, does NOT increment attempt
    breaker = MagicMock()
    reg = reset_cloud_runtime_registry()
    reg.register_remote(remote_backend=None, circuit_breaker=breaker)
    q3 = JobQueueManager(max_queue_depth=10, start_workers=False, single_item_cooldown_sec=0.0, local_ml_available_fn=lambda _: True)
    try:
        attempts_seen: list[int] = []

        def _cloud_down(cancel_evt, progress_cb, process_cb, *, retry_hint=None, attempt=1, **kw):
            attempts_seen.append(attempt)
            if not (retry_hint or {}).get("force_local"):
                raise SystemicCloudError("quota full", reason="quota_full", self_healing=False)

        q3.enqueue("j_sys", "p_sys", "CloudDown", "import", SeparationEngine.BS_ROFORMER_CASCADE, _cloud_down, max_attempts=3)
        q3._execute_task(q3._lanes["heavy"].popleft())
        j_sys = q3.get_job("j_sys")
        assert j_sys.status == "queued"
        assert j_sys.attempt == 1
        assert j_sys.cloud_notice
        breaker.trip.assert_called_once_with(reason="quota_full", self_healing=False)
        q3._execute_task(q3._lanes["heavy"].popleft())
        assert q3.get_job("j_sys").status == "completed"
        assert attempts_seen == [1, 1]
    finally:
        q3.stop()
        reset_cloud_runtime_registry()

    # 4. SystemicCloudError without local ML -> terminal failed, can_retry=False
    q4 = JobQueueManager(max_queue_depth=10, start_workers=False, single_item_cooldown_sec=0.0, local_ml_available_fn=lambda _: False)
    try:
        q4.enqueue(
            "j_noml", "p_noml", "NoML", "import", SeparationEngine.BS_ROFORMER_CASCADE,
            lambda *_, **__: (_ for _ in ()).throw(SystemicCloudError("quota full", reason="quota_full", self_healing=False)),
            max_attempts=3,
            terminal_cleanup_cb=lambda: (term_count := term_count + 1) if False else None,
        )
        q4._execute_task(q4._lanes["heavy"].popleft())
        j4 = q4.get_job("j_noml")
        assert j4.status == "failed"
        assert j4.can_retry is False
    finally:
        q4.stop()
        assert get_cloud_runtime_registry() is not None


def test_lru_failed_upload_retention_and_cleanup_paths():
    from maestro_engine.job_queue import JobNotFoundError

    cleaned: list[str] = []
    q = JobQueueManager(
        max_queue_depth=10,
        max_terminal_history=3,
        start_workers=False,
        max_failed_upload_retain_count=2,
        max_failed_upload_retain_bytes=100,
    )
    try:
        for i in range(3):
            jid = f"j_lru_{i}"
            q.enqueue(
                jid, f"p_lru_{i}", f"Song {i}", "import", SeparationEngine.FAST_DSP,
                lambda *_, **__: (_ for _ in ()).throw(RuntimeError("boom")),
                max_attempts=1,
                upload_bytes=40,
                terminal_cleanup_cb=(lambda name=jid: cleaned.append(name)),
            )
            q._execute_task(q._lanes["fast"].popleft())

        # Count cap is 2 -> j_lru_0 evicted and cleaned
        assert q.get_job("j_lru_0").can_retry is False
        assert q.get_job("j_lru_1").can_retry is True
        assert q.get_job("j_lru_2").can_retry is True
        assert cleaned == ["j_lru_0"]

        # Manual retry mints a fresh job_id and removes old failed card without deleting upload
        retried = q.retry_job("j_lru_1")
        assert retried.job_id != "j_lru_1"
        assert retried.project_id == "p_lru_1"
        assert retried.status == "queued"
        with pytest.raises(JobNotFoundError):
            q.get_job("j_lru_1")

        # delete_job runs terminal cleanup on retained j_lru_2
        q.delete_job("j_lru_2")
        assert "j_lru_2" in cleaned

        # clear_finished runs terminal cleanup on evicted j_lru_0 (already cleaned, no duplicate)
        cleared = q.clear_finished()
        assert cleared == 1
    finally:
        q.stop()


def test_cancel_all_and_playback_guard_dual_trigger():
    q = JobQueueManager(max_queue_depth=10, start_workers=False)
    try:
        j1 = q.enqueue("ja1", "pa1", "A1", "import", SeparationEngine.FAST_DSP, batch_id="b1")
        j2 = q.enqueue("ja2", "pa2", "A2", "import", SeparationEngine.FAST_DSP, batch_id="b2")
        assert j1.batch_id == "b1"
        cancelled = q.cancel_all(batch_id="b1")
        assert cancelled == ["ja1"]
        assert q.get_job("ja1").status == "cancelled"
        assert q.get_job("ja2").status == "queued"

        # Dual-trigger paused_for_audio recomputation
        q._update_job("ja2", status="running")
        q._on_pause_state_change("ja2", True)
        assert q.get_job("ja2").paused_for_audio is True
        with q._lock:
            q._remote_advancing["ja2"] = True
            q._recompute_paused_for_audio_locked("ja2")
        assert q.get_job("ja2").paused_for_audio is False
        with q._lock:
            q._remote_advancing["ja2"] = False
            q._recompute_paused_for_audio_locked("ja2")
        assert q.get_job("ja2").paused_for_audio is True
    finally:
        q.stop()


def test_server_batch_preflight_corrupt_upload_cancel_all_and_retry(tmp_path: Path, monkeypatch):
    from fastapi.testclient import TestClient
    import maestro_engine.server as srv

    monkeypatch.setattr(srv, "PROJECTS_BASE_DIR", tmp_path)
    monkeypatch.setattr(srv, "JOB_QUEUE", JobQueueManager(max_queue_depth=5, start_workers=False))
    client = TestClient(srv.app)

    # /api/health exposes queue depth fields
    h = client.get("/api/health")
    assert h.status_code == 200
    assert h.json()["max_queue_depth"] == 5
    assert h.json()["queue_depth"] == 0

    # batch-preflight passes for small batch and rejects over-capacity batch
    pf_ok = client.post(
        "/api/projects/batch-preflight",
        json={"file_count": 2, "total_bytes": 1024, "separation_engine": "fast_dsp"},
    )
    assert pf_ok.status_code == 200
    assert pf_ok.json()["ok"] is True

    pf_full = client.post(
        "/api/projects/batch-preflight",
        json={"file_count": 6, "total_bytes": 1024, "separation_engine": "fast_dsp"},
    )
    assert pf_full.status_code == 200
    assert pf_full.json()["ok"] is False

    # Corrupt .wav rejected synchronously with HTTP 400
    bad_up = client.post(
        "/api/projects/upload",
        files={"file": ("broken.wav", b"not-a-valid-wav-header", "audio/wav")},
        data={"title": "Broken", "config_json": '{"separation_engine":"fast_dsp"}'},
    )
    assert bad_up.status_code == 400

    # Valid WAV enqueues and cancel-all cancels it
    import io
    import numpy as np
    import soundfile as sf

    buf = io.BytesIO()
    sf.write(buf, np.zeros((4410, 2), dtype=np.float32), 44100, format="WAV")
    good_up = client.post(
        "/api/projects/upload",
        files={"file": ("good.wav", buf.getvalue(), "audio/wav")},
        data={"title": "Good", "batch_id": "batch_test", "config_json": '{"separation_engine":"fast_dsp"}'},
    )
    assert good_up.status_code == 200
    jid = good_up.json()["job_id"]
    assert good_up.json()["job"]["batch_id"] == "batch_test"

    ca = client.post("/api/jobs/cancel-all", json={"batch_id": "batch_test"})
    assert ca.status_code == 200
    assert ca.json()["cancelled_ids"] == [jid]

    # Retrying a cancelled job -> 409; missing -> 404
    assert client.post(f"/api/jobs/{jid}/retry").status_code == 409
    assert client.post("/api/jobs/job_missing/retry").status_code == 404

    srv.JOB_QUEUE.stop()
