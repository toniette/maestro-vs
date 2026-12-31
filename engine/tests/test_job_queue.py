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
        patch("maestro_engine.separation_backends.os.getpgid", return_value=424242),
        patch("maestro_engine.separation_backends.os.killpg", side_effect=lambda pgid, sig: calls.append((pgid, sig))),
    ):
        _terminate_process_group(fake_proc)

    assert calls == [(424242, signal.SIGTERM), (424242, signal.SIGCONT)]


def test_thread_cap_and_low_priority_env():
    with patch("maestro_engine.separation_backends.os.cpu_count", return_value=8), patch.dict(os.environ, {}, clear=False):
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
