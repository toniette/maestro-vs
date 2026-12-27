# Background Processing Queue & Boot Loading Screen

* **Author:** toniette
* **Date:** 2026-12-27
* **Status:** Proposed
* **Predecessor Brief:** [concepts_brief.md](../../concepts_brief.md)

---

## 1. The Problem

MaestroVS already executes long-running audio operations (song import, demo synthesis, and instrument re-separation) on backend threads, but four concrete defects prevent musicians from working in parallel or starting the app reliably:

1. **Global UI and Playback Lockout**: The frontend holds a single `activeJob` state and mounts a blocking fullscreen modal (`ProcessingView.tsx`). While any import or re-separation runs, `App.tsx` disables Studio/Show mode switching (`isBusy`), blocks Spacebar Play/Pause and Show Mode arrow navigation, and forces `openProjectIntoStudio()` on completion — interrupting active playback and discarding unsaved edits.
2. **Audio Contention on CPU-Only Hosts**: Neural separation workers claim up to 8 threads (`audio_separator`) or all logical CPUs (`demucs`, uncapped) at default OS scheduling priority (`nice=0`) with OpenMP active spin-wait, while `AudioContext` uses `latencyHint: "interactive"`. Live Web Audio playback and UI responsiveness suffer dropouts during heavy background processing.
3. **Queue, Lifecycle, and Storage Defects**: `api_list_jobs()` sorts completed jobs oldest-first (`reverse=False`) and truncates newest items past 20; `JobProgress` lacks `title`, `kind`, `queued_at`, and `finished_at`; `NEURAL_JOB_SEMAPHORE(1)` polling is non-FIFO while `fast_dsp` runs unbounded in parallel; uploads copy synchronously on Uvicorn's event loop into RAM-backed `/tmp` (`tmpfs`); cancellation is ignored after step 3 (55–100%); failed/cancelled imports leave orphaned `projects/vs_<hex>/` directories; and `reseparate_project()` swaps tracks without coordinating `_get_project_lock(project_id)` with track reads or exports.
4. **Startup `ImportModal` Flash & Unhandled Cold Start**: On initial load or page reload, `App.tsx` renders `<ImportModal canClose={false} />` whenever `activeProject === null`, flashing the upload screen before `health`, `projects`, and `jobs` finish loading. If the audio engine is slow to start or unreachable, requests have no timeout and the app only shows a disappearing toast with no retry path.

## 2. Overview

This design replaces the blocking processing modal with a **non-blocking, dual-lane FIFO background processing queue** limited strictly to long-running tasks (song import, demo synthesis, and instrument re-separation). Short and medium edits (regions/BPM, regência, click, trim, and export) remain direct save calls.

Key user-facing behaviors:
- **Explicit Boot Loading Screen**: On first open or reload, the app displays a calm MaestroVS loading screen until control-plane metadata (`health`, `projects`, `jobs`) resolves, eliminating the `ImportModal` flash and offering a persistent retry screen if unreachable. Audio WAV decoding starts asynchronously after the Studio renders.
- **Empty-Library Waiting Workspace**: If the library has zero songs and an import/demo job is queued, running, failed, or completed-unopened, the main canvas shows a calm waiting workspace with progress, cancel, and open actions instead of trapping the user inside an uncloseable `ImportModal`.
- **Compact Topbar Trigger & Jargon-Free Popover (`JobsPopover.tsx`)**: Retires `ProcessingView.tsx`. A single mode-invariant, project-invariant pill in the right transport bar opens a popover showing active progress, FIFO waiting items (without fake progress bars), completed items, and errors — with individual cancellation, clear-finished, and context-aware Open/Reload CTAs. All visible text maps strictly through `uiLabels.ts`.
- **Notify-Only Completion**: Finishing a job never switches the open song or interrupts playback. In Studio, users click `"Abrir música"`, `"Abrir música atualizada"`, or `"Aplicar novos instrumentos"` (routed through the unsaved-drafts guard). In Show Mode, completion toasts are suppressed and `"Abrir"` actions stay disabled while playing live.
- **Orthogonal Per-Song Edit Lock**: Only the specific song currently undergoing re-separation locks edits, cue dragging, export, and re-separation (with a clear inline banner and cancel link). Playback, mixer controls, Spacebar, Show Mode switching, queuing additional songs, and editing other songs stay unlocked.
- **Live Audio Protection (T1 = Option B)**: Background worker subprocesses run with capped threads, passive OpenMP spin-wait, and reduced OS scheduling priority, AND pause dynamically (`SIGSTOP`/`SIGCONT` on POSIX) during active audio playback or Show Mode via a self-healing 12-second heartbeat lease watchdog.

## 3. Goals

- Allow musicians to enqueue multiple imports, demos, and re-separations sequentially while continuing to play, mix, switch modes, and edit other songs.
- Protect live Web Audio playback on CPU-only machines through static worker throttling, `latencyHint: "playback"`, and dynamic Playback-Guard suspension during playback and Show Mode.
- Keep fast demos and `fast_dsp` previews responsive in a dedicated Fast FIFO lane while keeping heavy neural jobs serialized in a Heavy FIFO lane.
- Prevent transient 404 or mixed-stem races during re-separation via locked atomic directory swap (`_get_project_lock`) with zero schema migration to `project.json`.
- Enforce 100% jargon-free Portuguese UI across boot, popover, lock banner, toasts, and error recovery surfaces.
- Eliminate the `ImportModal` flash on startup/reload and handle unreachable backend startup cleanly with timeout + retry.
- Fix existing backend queue bugs (sort order, `JobProgress` metadata, async disk-backed upload streaming, import disk guard, post-separation cancellation, orphan directory cleanup, and parent-death worker cleanup).

## 4. Non-Goals

- Persistent SQLite/disk job database or mid-inference crash-resume across backend restarts (in-memory `JOBS` + startup cleanup suffices for a local single-process engine).
- WebSockets or Server-Sent Events (adaptive ~1 s `GET /api/jobs` polling with 0 req/s when idle suffices).
- Drag-to-reorder queue UI or manual priority sliders.
- Moving short/medium edits (regions/BPM, regência, click, trim, export) into the background queue.
- User-facing manual Pause/Resume buttons (dynamic pause is automatic via Playback-Guard; users only cancel or remove from queue).
- Schema change (`tracks_r<N>/` revisioned directories or `expected_revision` fields in `project.json`).
- Remote cloud GPU worker execution (the `JobQueueManager` boundary stays clean for future migration, not built now).

## 5. Locked Architectural Decisions

| Decision | Choice | Summary |
| :--- | :--- | :--- |
| **Queue Scope** | Long tasks only | Import, demo synthesis, and re-separation only. |
| **Completion Policy** | Notify-only | Never auto-switch active song or interrupt playback. |
| **UI Surface** | Topbar popover | Compact mode-invariant trigger + `JobsPopover.tsx` (retires `ProcessingView.tsx`). |
| **T1 — Audio Protection** | Option B | Static low priority + thread cap + `latencyHint: "playback"` + dynamic `SIGSTOP`/`SIGCONT` Playback-Guard (gated to `sub_stage == "separating"`, 4 s heartbeat, 12 s lease watchdog). |
| **T2 — Queue Topology** | Option B | Dual-Lane FIFO `JobQueueManager`: Lane 1 Heavy Neural (`concurrency = 1`), Lane 2 Fast Preview/Demo (`concurrency = 1`). |
| **T3 — Track Swap Safety** | Option A | Locked atomic swap using `_get_project_lock(project_id)` around `_swap_dir_atomic()` + `save_project_map()`, `api_get_track_wav()`, and `api_export_project()`. No `project.json` schema change. |

---

## 6. Technical Plan

### 6.1 High-Level Architecture

```mermaid
flowchart TB
  subgraph UI["Frontend (React + Web Audio)"]
    Boot["Boot State Machine\n(booting -> ready | error)"]
    JobsHook["useBackgroundJobs\n(1s adaptive poll, localStorage dedupe)"]
    GuardHB["Playback-Guard Heartbeat\n(POST every 4s while playing or Show Mode)"]
    TopBar["TopTransportBar\n(mode-invariant trigger)"]
    Popover["JobsPopover\n(replaces ProcessingView)"]
    EmptyWait["WaitingWorkspace\n(0 projects + active import)"]
    App["App.tsx\n(isActiveProjectLocked)"]
    Audio["MultitrackAudioEngine\n(latencyHint: playback)"]
  end

  subgraph API["FastAPI Engine (server.py)"]
    Routes["REST Routes\n(/api/jobs, /api/system/playback-guard,\n/upload, /demo, /reseparate)"]
    JQM["JobQueueManager\n(Heavy FIFO + Fast FIFO, concurrency=1 each)"]
    Locks["PROJECT_LOCKS + JOBS_LOCK\n(atomic registration & locked swap)"]
    PG["PlaybackGuardController\n(12s lease watchdog, SIGSTOP/SIGCONT)"]
  end

  subgraph Workers["Isolated Low-Priority Subprocesses"]
    AudioSep["separation_worker.py\n(nice +15, capped threads, PASSIVE OMP, PDEATHSIG)"]
    Demucs["demucs CLI\n(nice +15, capped threads, PASSIVE OMP, PDEATHSIG)"]
  end

  Boot -->|"timeout 5s + retry"| Routes
  JobsHook -->|"GET /api/jobs (0 req/s idle)"| Routes
  GuardHB -->|"POST /api/system/playback-guard"| PG
  TopBar --> Popover
  JobsHook --> App
  App --> EmptyWait
  App --> Audio
  Routes --> JQM
  Routes --> Locks
  JQM --> AudioSep
  JQM --> Demucs
  PG -->|"SIGSTOP/SIGCONT (separating only)"| AudioSep
  PG -->|"SIGSTOP/SIGCONT (separating only)"| Demucs
```

### 6.2 Backend: Dual-Lane FIFO `JobQueueManager` (`engine/maestro_engine/job_queue.py`)

Extract job orchestration and locking boilerplate out of `server.py` into a cohesive `JobQueueManager` module (keeping a clean `JobStore` + `JobExecutor` boundary so local subprocess workers can later be swapped for a remote queue without altering REST routes or UI code).

#### 6.2.1 `JobProgress` Schema Extension (`models.py` + `frontend/src/types.ts`)
Backward-compatible optional/defaulted fields added to `JobProgress`:
- `title: str = ""` — human-readable song title captured at enqueue time (survives reloads and failed/queued imports before `project.json` exists).
- `kind: Literal["import", "demo", "reseparate"] = "import"` — removes fragile `projects.some(...)` inference.
- `lane: Literal["heavy", "fast"] = "heavy"` — `"fast"` for `SeparationEngine.FAST_DSP` and demo synthesis; `"heavy"` for neural engines (`bs_roformer_cascade`, `bs_roformer_sw`, `htdemucs_6s`, `htdemucs`).
- `separation_engine: Optional[str] = None` — mapped solely via `getEngineLabel()` in UI.
- `queue_position: Optional[int] = None` — 1-based position within its lane while `status == "queued"`; `None` otherwise.
- `queued_at: Optional[str] = None` — ISO-8601 UTC set at enqueue.
- `started_at: Optional[str] = None` — ISO-8601 UTC set **only** when transitioning from `"queued"` to `"running"` (so elapsed timers measure active runtime, excluding queue wait).
- `finished_at: Optional[str] = None` — ISO-8601 UTC set when entering `"completed" | "failed" | "cancelled"`.

#### 6.2.2 Dual-Lane FIFO Execution (T2 = Option B)
- Replace `NEURAL_JOB_SEMAPHORE` busy-wait polling and unbounded daemon threads with two `collections.deque` + `threading.Condition` lanes inside `JobQueueManager`, each serviced by a single daemon worker thread (`concurrency = 1` per lane):
  - **Heavy Lane**: all neural imports and neural re-separations (`bs_roformer_*`, `htdemucs*`).
  - **Fast Lane**: `FAST_DSP` imports, demo generation (`generate_demo_song()` moved inside the worker, off the HTTP handler thread), and `FAST_DSP` re-separations.
- **Strict FIFO ordering**: items execute in exact enqueue order within their lane; `queue_position` recomputes atomically whenever an item starts or is cancelled.
- **Atomic registration**: `_ensure_project_not_busy(project_id)` and `PROJECT_ACTIVE_JOBS[project_id] = job_id` execute inside a single `JOBS_LOCK` critical section, eliminating the TOCTOU double-submit race in `api_reseparate_project()`.
- **Instant queued cancellation**: `POST /api/jobs/{job_id}/cancel` checks if the target job is `"queued"`. If so, it removes the item from its lane deque, sets `status = "cancelled"`, `finished_at = now`, and removes `PROJECT_ACTIVE_JOBS[project_id]` immediately under `JOBS_LOCK` (zero 300 ms stale-409 window).
- **Running cancellation**: sets `cancel_event`, invokes `PlaybackGuardController.resume_before_terminate(job_id)` (mandatory `SIGCONT` before `SIGTERM` so Linux does not defer termination on a `SIGSTOP`-ed process), and terminates the worker process group.
- **Post-separation cancellation**: `run_full_pipeline()` checks `cancel_event` at every phase boundary after separation returns (tempo analysis, quantization, structure analysis, guide rendering, and final write) and raises `SeparationCancelledError` cleanly instead of finishing a cancelled import.

#### 6.2.3 Fixed `GET /api/jobs` Ordering, Clearing & Pruning
- Sort order returned by `GET /api/jobs`:
  1. `"running"` (tier 0), ascending by `started_at`.
  2. `"queued"` (tier 1), sorted by `lane` (`"heavy"` then `"fast"`), ascending by `queued_at` (true FIFO order).
  3. Terminal (`"completed" | "failed" | "cancelled"`, tier 2), **descending** by `finished_at` (newest first).
- Never slice out active jobs. Retain all active jobs plus up to 30 most recent terminal jobs; prune older entries from `JOBS`, `JOB_CANCEL_EVENTS`, and active-process registries.
- Add `DELETE /api/jobs/{job_id}` (rejects `409` if still active; deletes terminal entry) and `POST /api/jobs/clear-finished` (removes all terminal entries) so dismissal persists cleanly across browser reloads and tabs.

#### 6.2.4 Upload Streaming, Quotas & Orphan Disk Cleanup
- Replace blocking `shutil.copyfileobj` inside async `api_upload_project()` with chunked async streaming (e.g., 1 MiB chunks via `run_in_threadpool`) writing to `PROJECTS_BASE_DIR/.queue_uploads/<job_id>/` (same filesystem as projects, avoiding Linux RAM-backed `/tmp` `tmpfs` exhaustion).
- Enforce admission quotas before enqueueing:
  - Max upload size: `500 MiB` (`MAESTRO_MAX_UPLOAD_MB`).
  - Max queued+running jobs: `10` total (`MAESTRO_MAX_QUEUE_DEPTH`).
  - Free disk guard: `MIN_FREE_DISK_BYTES` (`1.5 GiB`) checked on **both** `run_full_pipeline()` and `reseparate_project()` (not only re-separation), returning a friendly HTTP `507`/`400` error when insufficient.
- On import failure or cancellation, delete **both** the upload folder `.queue_uploads/<job_id>/` and any incomplete `projects/<project_id>/` (when `project.json` was not committed).
- On FastAPI startup, run a safe sweep deleting stale `.queue_uploads/*`, `projects/*/staging/resep_*`, and orphan `projects/vs_*` directories missing `project.json` (never touching active valid projects).

#### 6.2.5 Locked Atomic Track Swap (T3 = Option A)
- No schema change to `project.json`.
- Acquire `_get_project_lock(project_id)` around:
  1. Final commit/swap phase in `reseparate_project()` (`_swap_dir_atomic()` + `save_project_map()`). Also re-read/verify project still exists immediately before commit (if deleted mid-run, discard staging cleanly).
  2. `api_get_track_wav()` file serving (`FileResponse` path resolution + ensuring directory is not mid-swap). Note: file open/streaming reads should hold the lock only briefly around opening/verifying the track path or keep `_swap_dir_atomic` fast under the same lock so concurrent WAV reads never hit a transient 404.
  3. `api_export_project()` (which currently lacks `_get_project_lock`).
- Note on cross-platform swap: document that on Linux/macOS `os.replace` swaps unlinked open descriptors cleanly; on Windows, retries around `PermissionError` handle transient scanner/reader locks.

#### 6.2.6 Structured Lifecycle Logs
Emit structured INFO logs for `job_enqueued` (lane, queue_depth), `job_started` (queue_wait_sec, threads, os_priority), `job_paused`/`job_resumed` (reason), `job_completed` (total_sec), `job_cancelled`, and `job_failed` with `job_id`, `project_id`, `kind`, and `separation_engine`.

---

### 6.3 OS Priority, Thread Headroom & Dynamic Playback-Guard (T1 = Option B)

#### 6.3.1 Static Worker Throttling (Both `audio_separator` and `demucs`)
Never call `os.nice()` inside the FastAPI server process. Apply static limits strictly to child worker subprocesses via one shared helper in `separation_backends.py`:
- **Thread cap**: `bg_threads = max(1, min(6, (os.cpu_count() or 4) - 2))` (overridable via `MAESTRO_BG_THREADS`; leaves at least 2 logical cores free for Web Audio, Chromium compositor, and FastAPI I/O on 8-core machines).
- **Worker environment variables** (applied to `separation_worker.py`, `demucs`, and `rubberband` when invoked by background jobs):
  - `OMP_NUM_THREADS=bg_threads`, `MKL_NUM_THREADS=bg_threads`, `OPENBLAS_NUM_THREADS=bg_threads`, `NUMEXPR_NUM_THREADS=bg_threads`
  - `OMP_WAIT_POLICY=PASSIVE` (eliminates active spin-wait at OpenMP barriers)
  - `KMP_BLOCKTIME=0` (releases worker threads immediately after matrix ops)
- Inside `separation_worker.py`: call `torch.set_num_threads(bg_threads)` and `torch.set_num_interop_threads(1)`.
- **OS Priority**:
  - POSIX (Linux/macOS): call `os.nice(15)` inside `separation_worker.py` startup, or `os.setpriority(os.PRIO_PROCESS, proc.pid, 15)` immediately after `Popen` for external binaries (`demucs`), wrapped in `try/except (PermissionError, OSError)`. Avoid `preexec_fn` (deadlock-prone in multithreaded CPython). Best-effort `ionice -c 3` / `-c 2 -n 7` on Linux when `ionice` exists.
  - Windows: pass `creationflags=subprocess.BELOW_NORMAL_PRIORITY_CLASS | subprocess.CREATE_NEW_PROCESS_GROUP` (do not use `IDLE_PRIORITY_CLASS`).
- **Parent-death self-termination**:
  - Linux: install a lightweight `PR_SET_PDEATHSIG(SIGTERM)` check or parent-PID watchdog thread (`os.getppid()`) inside `separation_worker.py` so if the FastAPI server exits unexpectedly, workers terminate instead of burning CPU as orphans for hours.
- **Cross-platform process termination**: keep POSIX `os.killpg` path and add Windows `taskkill /T /F` / `CTRL_BREAK_EVENT` branch in `_terminate_process_group()`.

#### 6.3.2 Dynamic Playback-Guard (`SIGSTOP` / `SIGCONT` + Lease Watchdog)
Because neural separation workers run in isolated process groups (`start_new_session=True`), `PlaybackGuardController` pauses CPU/L3/DRAM contention automatically whenever audio is playing or Show Mode is active:
- **New endpoint**: `POST /api/system/playback-guard` with body `{ "client_id": string, "active": boolean, "reason": "playing" | "show_mode" | "idle" }`.
  - Records a lease entry per `client_id` with `expires_at = monotonic() + 12.0` when `active == true`; removes lease immediately when `active == false`.
- **Frontend heartbeat**: sends `active: true` immediately when `isPlaying || appMode === "show"`, renews every **4 s** while true, and sends `active: false` on pause/stop, leaving Show Mode, and `navigator.sendBeacon`/unload.
- **Pause gating rule (critical safety invariant)**:
  - Only suspend a worker process group when `sub_stage == "separating"` (compute-only phase). **Never** suspend during `"downloading_model"` (freezes TCP reads and aborts model downloads) or final commit/swap.
  - If a running job enters `"separating"` while an active lease already exists, pause immediately.
  - A lightweight watchdog thread checks every **1 s**: if all leases expired (`monotonic() >= expires_at`), automatically send `SIGCONT` (POSIX) / resume (Windows) to all paused workers and log `job_resumed(reason="lease_expired")`.
- **Deadlock-safe cancel**: `_terminate_process_group()` **always** sends `SIGCONT` immediately after `SIGTERM` (and before polling exit) so Linux delivers `SIGTERM` promptly instead of stalling until `SIGKILL`.
- **Optional UI indicator**: `JobProgress` exposes `paused_for_audio: bool = False`. Popover renders a calm, jargon-free note (*"Em espera para manter o som fluindo sem interrupções"* — never mentioning `SIGSTOP`, `CPU`, `thread`, or `nice`).
- **Windows suspend/resume**: implement behind a small `_suspend_pg` / `_resume_pg` helper (POSIX: `os.killpg(pgid, signal.SIGSTOP/SIGCONT)`; Windows: best-effort `psutil` suspend/resume if installed, falling back gracefully to static `BELOW_NORMAL_PRIORITY_CLASS`).
- **Web Audio jitter tolerance**: change `MultitrackAudioEngine.ensureContext()` from `new AudioContext({ latencyHint: "interactive" })` to `new AudioContext({ latencyHint: "playback" })`. Sample-accurate playhead tracking remains unaffected (`ctx.currentTime`).

---

### 6.4 Frontend: Boot Loading Screen & Empty-Library Waiting Workspace

```mermaid
stateDiagram-v2
  [*] --> booting
  booting --> ready: health + projects + jobs OK
  booting --> error: timeout (5s) x3 retries failed
  error --> booting: user clicks "Tentar novamente"
  ready --> Studio: projects.length > 0 (WAV decode runs async)
  ready --> EmptyWaiting: projects.length == 0 & active/queued/unopened import exists
  ready --> ImportModal: projects.length == 0 & no import jobs
  EmptyWaiting --> Studio: user clicks "Abrir música"
  ImportModal --> EmptyWaiting: user submits first song
```

- **Request timeout & cold-start retry (`api.ts`)**: add a `fetchWithTimeout(url, opts, timeoutMs = 5000)` helper using `AbortController`. During boot, retry `initApiBase()` + `fetchHealth()` + `fetchProjects()` up to 3 times (`500 ms`, `1000 ms`, `1500 ms` backoff) so slow local server cold starts recover smoothly instead of flashing errors. `fetchActiveJobs()` failure on boot is non-fatal (defaults to `[]`).
- **StrictMode safety**: guard async boot hydration with a local `alive` flag and a monotonic `audioLoadTokenRef` in `App.tsx` so an aborted `loadProjectTracks()` call's `finally` block never clears `isLoadingAudio` for a newer load.
- **Control-Plane before Data-Plane**:
  1. Populate `health`, `projects`, and `backgroundJobs` **before** flipping `bootStatus` to `"ready"` (ensures any active re-separation edit lock on `projects[0]` is active on frame 1).
  2. Immediately mount Studio when `projects.length > 0` (precomputed peaks, regions, cues, inspector, and topbar popover render immediately).
  3. Trigger `openProjectIntoStudio(projects[0])` asynchronously so WAV decoding uses transport `isLoadingAudio` + existing `onProgress` (`"Carregando áudio 3/8..."`) instead of holding the full-screen splash for seconds.
- **Boot screen UI**: calm centered MaestroVS emblem + spinner + plain-language copy (`"Preparando o MaestroVS..."` / `"Carregando suas músicas..."`). No `ImportModal` chrome, zero jargon.
- **Offline/Error screen UI**: persistent full-screen card stating `"Não foi possível conectar ao som do MaestroVS. Verifique se o aplicativo abriu corretamente e tente novamente."` with primary **"Tentar novamente"** button.
- **Empty-Library Waiting Workspace**: when `bootStatus === "ready" && projects.length === 0` and at least one import/demo job exists, render a centered non-modal canvas showing the active/queued song cards (progress, plain stage label, elapsed timer, cancel button) plus a secondary **"Adicionar outra música"** button (opens closable `ImportModal`). When the first song finishes, render **"Sua música está pronta!"** with primary **"Abrir [Nome da Música]"** right in the center (also accessible from the topbar popover).

---

### 6.5 Frontend: `useBackgroundJobs` Hook & `JobsPopover.tsx`

#### 6.5.1 `frontend/src/hooks/useBackgroundJobs.ts`
Mirrors `useShowMode.ts` so `App.tsx` does not grow further:
- **Adaptive polling**: polls `GET /api/jobs` every **1000 ms** *only* while `hasActiveJobs` (`queued` or `running`) is true; stops polling (`0 req/s`) when idle. Re-arms immediately on enqueue, `window.focus`, `visibilitychange` (visible), and popover open.
- **Optimistic enqueue seed**: on `upload`/`demo`/`reseparate` response `{ job_id, project_id, ... }`, immediately inserts an optimistic `queued` entry so fast `FAST_DSP`/demo completions never miss transition detection.
- **Resilient error handling**: never mutates a real backend job's `status` to `"failed"` on poll errors. Sets `isReconnecting = true` after 2 consecutive failures with capped backoff (up to 5 s) and clears on next successful poll.
- **Reload-safe notification deduplication**: tracks `notifiedJobIds` in `localStorage` (`maestro_notified_job_ids_v1`, pruned against latest `GET /api/jobs`, max 50).
  - On boot hydration, pre-existing terminal jobs are added to `notifiedJobIds` silently (no catch-up toast spam on F5) while remaining visible as unread in the popover.
  - During an active session, transitioning into `"completed" | "failed" | "cancelled"` fires `onJobTerminal(job)` **exactly once**.
- **Separate unread vs. dismissed state**:
  - Opening the popover clears the unread count/dot for currently terminal jobs without deleting rows.
  - Dismissing a row calls `DELETE /api/jobs/{id}`; **"Limpar concluídas"** calls `POST /api/jobs/clear-finished`.
  - Opening/switching to a `project_id` via project dropdown or setlist automatically marks any matching completed re-separation job as consumed/read.
- **Derived selectors**: `busyProjectIds: ReadonlySet<string>`, `isProjectBusy(projectId)`, `getActiveJobForProject(projectId)`, `activeCount`, `unreadCount`, `hasError`, `hasReady`.
- **Unload warning**: attaches `beforeunload` warning only when `activeCount > 0`.

#### 6.5.2 `JobsPopover.tsx` (Retires `ProcessingView.tsx`)
- Mounted in a **mode-invariant, project-invariant** slot inside `.transport-right` of `TopTransportBar.tsx` (outside `{activeProject && ...}` and outside `{!isShow && ...}`).
- **Trigger visibility & states** (hidden when `jobs.length === 0`):
  - Active job running: subtle spinner + active `%` (plus queue count if total active > 1, e.g. `"42% · 1/3"`).
  - Paused for audio (no active unpaused progress moving): subtle amber dot + `"Em espera"`.
  - Idle with unread completed job(s): emerald pill (`"Pronta"` / `"2 prontas"`).
  - Idle with unread error(s): coral pill (`"Atenção"` / `"1 erro"`).
  - Trigger calls `e.currentTarget.blur()` on click; popover closes on `Escape` or outside click (protecting Spacebar Play/Pause).
- **Card rendering (100% jargon-free)**:
  - **Active card**: song `title`, type tag (`"Nova música"` / `"Atualização de instrumentos"`), quality label (`getEngineLabel(job.separation_engine)`), progress bar, `%`, single non-duplicated stage label (`getSubStageLabel(job.sub_stage)` or audio-pause note when `paused_for_audio`), elapsed timer (from `started_at`), and **"Cancelar"** button.
  - **Queued card**: song `title`, type tag, **no progress bar / no fake percentage**, clear text (`"Aguardando na fila (posição N)"`, or `"Iniciando..."` when position 1 and starting), and **"Remover da fila"** button.
  - **Completed card**: context-aware CTA:
    - Import / Demo → **"Abrir música"**
    - Re-separation of inactive song → **"Abrir música atualizada"**
    - Re-separation of currently open song → **"Aplicar novos instrumentos"**
    - Disabled in Show Mode while `isPlaying === true` with tooltip `"Pause a música para abrir"`.
  - **Failed / Cancelled card**: friendly copy via `getFriendlyErrorMessage(job.error)` (never raw `job.error` or `job.detail` or `job.device`) + dismiss button.
- **Pop-out warning in `ImportModal`**: adds `isSubmitting` guard against double-clicks; when `activeProject !== null`, submitting immediately closes `ImportModal`, resets the form, shows a reassuring toast, and pulses the topbar trigger so users can queue multiple songs back-to-back.

---

### 6.6 Orthogonal Lock Matrix & Notify-Only Completion Behavior

Split `isBusy` in `App.tsx` into:
- `isTransitionBusy` = saving drafts | exporting | loading audio (gates mode switch & project switch).
- `isActiveProjectLocked` = `Boolean(activeProject && backgroundJobs.isProjectBusy(activeProject.project_id))` (gates **only** persistent/destructive mutations on the open song).

| Action | Other song busy | Active song re-separating |
| :--- | :---: | :---: |
| Play / Pause / Stop / Seek / Loop / Spacebar | Allowed | Allowed |
| Mixer faders / pan / mute / solo | Allowed | Allowed |
| Switch Estúdio ↔ Modo Show | Allowed | Allowed |
| Switch to another song / Setlist navigation | Allowed | Allowed |
| Edit Show Plans (`PUT /api/shows/{id}`) | Allowed | Allowed |
| Queue new import / demo / re-separate *other* song | Allowed | Allowed |
| Edit/Save Regions, Cues, Click, Trim, Cue Drag | Allowed | **Locked** (`readOnly`) |
| Export WAVs | Allowed | **Locked** (`readOnly`) |
| Click "Refazer separação" on active song | Allowed | **Locked** (disabled) |

**Inline lock banner** (rendered inside Studio inspector / workspace whenever `isActiveProjectLocked === true`):
> *"Instrumentos desta música sendo atualizados (X%). Você pode ouvir normalmente; as edições ficam pausadas até concluir."* — actions: **"Ver andamento"** (opens popover) and **"Cancelar"**.

**Dirty drafts before re-separation**: add small unsaved-change indicator dots on inspector tabs (`Partes`, `Regência`, `Click & Exportar`) and offer **"Salvar alterações e iniciar"** inside the re-separation modal (reusing the sequential `trim → regions → click → cues` save helper).

**Notify-only completion handler (`onJobTerminal`)**:
- **Import / Demo completed**: refresh `projects` list silently (`fetchProjects()`), show toast in Studio (suppressed in Show Mode). Never auto-switch.
- **Re-separation of inactive song completed**: refresh `projects` list + call `bumpProjectVersion(job.project_id)` (clears `projectCacheRef` and `MultitrackAudioEngine` preload slot so Show Mode lookahead uses updated stems). Show toast in Studio (suppressed in Show Mode).
- **Re-separation of currently open song completed**: call `bumpProjectVersion(job.project_id)` + refresh `projects` list; **never** interrupt playback or reset playhead. Render a non-blocking banner `"Novos instrumentos prontos"` with **"Aplicar novos instrumentos"** (and same CTA in popover). Clicking it stops playback (after `hasDirtyDrafts` guard if dirty) and reloads fresh buffers preserving `mixStates` in Studio or re-resolving via `showMode.resolveMixForProject(proj, activeItem)` in Show Mode.
- **Show Mode preload guard**: skip `preloadNextTrackSet()` for any `project_id` present in `busyProjectIds` so lookahead never decodes a song mid-re-separation.
- **Fix `ShowSetlistPanel.tsx`**: derive default add-song dropdown value as `songToAddId || projects[0]?.project_id || ""` so a first song imported asynchronously appears immediately.

---

### 6.7 Zero-Jargon Vocabulary & `FORBIDDEN_UI_TERMS` Expansion

Standardize copy across all surfaces:
- Popover title: `"Preparo de músicas"`
- Re-separation action everywhere: `"Refazer separação"` (status: `"Atualizando instrumentos"`)
- Connection error: `"Não foi possível conectar ao som do MaestroVS. Tente novamente em instantes."`
- Distinct sub-stages in `uiLabels.ts`: `starting` → `"Iniciando"`, `loading_model` → `"Analisando música"`, `downloading_model` → `"Preparando recursos"`, `separating` → `"Separando instrumentos"`, `quantizing` → `"Ajustando andamento"`, `rendering_guides` → `"Gerando Click e Regência"`.
- First-run download pill in `ImportModal`: `"Pronto para usar sem internet"` / `"Na primeira vez, prepara recursos pela internet"`.

Expand `FORBIDDEN_UI_TERMS` in `frontend/src/uiLabels.ts` (and therefore `dejargon.test.ts`) to reject: `"job"`, `"jobs"`, `"worker"`, `"queue"`, `"background"`, `"thread"`, `"nice"`, `"semaphore"`, `"polling"`, `"backend"`, `"servidor"`, `"api"`, `"localhost"`, `"stems"`, `"engine"`, `"modelo"`, `"pid"`, `"cache"`, `"lock"`, `"boot"`, `"reload"`, `"audio-separator"`, `"ckpt"`, `"sigstop"`, `"sigcont"`.

---

## 7. Alternatives Considered

- **T1 Option A (Static low priority + thread cap only, no dynamic `SIGSTOP`/`SIGCONT`)**: Rejected by author — on CPU-only laptops running heavy neural separation, AVX2 memory-bandwidth saturation during live Show Mode playback can still cause rare audio dropouts without dynamic suspension.
- **T2 Option A (Single global FIFO queue, concurrency = 1)**: Rejected by author — blocks quick 10-second demos and `fast_dsp` previews behind 2-hour high-quality separations.
- **T3 Option B (Immutable revisioned track directories `tracks_r<N>/` + `?rev=<N>`)**: Rejected by author — adds `project.json` schema migration (`v3 → v4`), `expected_revision` plumbing, and temporary 2× disk overhead (~400–550 MB per re-separation) when locked atomic swap solves concurrent read safety with zero schema change.
- **WebSockets / SSE for progress updates**: Rejected — introduces reconnect/backoff loops, proxy/CORS edge cases, and split-brain sync vs. 1 s adaptive `GET /api/jobs` polling (`0 req/s` when idle).
- **Persistent SQLite / JSON job ledger with crash-resume**: Rejected — single-user local engine kills child workers on process exit; crash-resume adds complex state machines for minimal value over in-memory `JOBS` + startup cleanup.
- **Process-wide `os.nice()` inside FastAPI thread**: Rejected — lowers priority of the entire HTTP server, degrading live WAV track streaming and health checks.
- **Auto-switching active song on job completion**: Rejected by author — hijacks playback and risks discarding unsaved Studio drafts or cutting live Show Mode audio.
- **Keeping fullscreen `ProcessingView.tsx` alongside `JobsPopover.tsx`**: Rejected — duplicates progress UI, keeps dead code, and traps empty-library users during their first import.
- **Blocking Boot Loading Screen until all 8 WAV `AudioBuffer`s decode**: Rejected — adds 2–10 s cold-start delay and allows a single corrupted track to trap the app on startup.
- **User-facing manual Pause/Resume buttons**: Rejected — dynamic pause is handled automatically by Playback-Guard; cancel-only keeps the popover simple and predictable.

---

## 8. Detailed Implementation Plan

### 8.1 Backend (`engine/`)

1. **Modify [models.py](../../engine/maestro_engine/models.py)**
   - Extend `JobProgress` with backward-compatible fields: `title: str = ""`, `kind: Literal["import", "demo", "reseparate"] = "import"`, `lane: Literal["heavy", "fast"] = "heavy"`, `separation_engine: Optional[str] = None`, `queue_position: Optional[int] = None`, `queued_at: Optional[str] = None`, `started_at: Optional[str] = None` (set only when entering `"running"`), `finished_at: Optional[str] = None`, and `paused_for_audio: bool = False`.
   - Add `PlaybackGuardPayload` Pydantic model (`client_id: str`, `active: bool`, `reason: Literal["playing", "show_mode", "idle"] = "idle"`).

2. **Create `engine/maestro_engine/job_queue.py`**
   - Implement `JobQueueManager` encapsulating `JOBS`, `JOB_CANCEL_EVENTS`, `PROJECT_ACTIVE_JOBS`, `JOBS_LOCK`, two strict FIFO lanes (`heavy` and `fast`, each `collections.deque` + `threading.Condition` + single daemon worker thread), and `PlaybackGuardController` (client lease table with 12 s TTL, 1 s watchdog thread, pause/resume registry keyed by `job_id` -> active `subprocess.Popen` group).
   - Provide clean interfaces (`enqueue_import`, `enqueue_demo`, `enqueue_reseparate`, `list_jobs`, `get_job`, `cancel_job`, `delete_job`, `clear_finished`, `is_project_busy`, `update_playback_guard`, `register_worker_process`, `unregister_worker_process`, `startup_cleanup`) so a future cloud executor can replace the local worker runner without changing REST routes.
   - Implement sorted `list_jobs()` (`running` ascending by `started_at` → `queued` by lane ascending by `queued_at` → terminal descending by `finished_at`), retaining all active jobs plus latest 30 terminal entries and pruning older `JOBS` + `JOB_CANCEL_EVENTS`.
   - Make project busy checks and `PROJECT_ACTIVE_JOBS` registration atomic under `JOBS_LOCK`, and release `PROJECT_ACTIVE_JOBS` immediately when cancelling a `"queued"` job.
   - Enforce `MAESTRO_MAX_QUEUE_DEPTH` (default `10`).
   - Run `startup_cleanup()` deleting stale `.queue_uploads/*`, `projects/*/staging/resep_*`, and orphan `projects/vs_*` directories without `project.json`.
   - Emit structured lifecycle logs (`job_enqueued`, `job_started`, `job_paused`, `job_resumed`, `job_completed`, `job_cancelled`, `job_failed`).

3. **Modify [separation_worker.py](../../engine/maestro_engine/separation_worker.py)**
   - Apply `os.nice(15)` on POSIX (wrapped in `try/except (PermissionError, OSError)`), `torch.set_num_interop_threads(1)`, `OMP_WAIT_POLICY=PASSIVE`, and `KMP_BLOCKTIME=0` before importing/invoking heavy models.
   - Install parent-death self-termination watchdog (Linux `PR_SET_PDEATHSIG(SIGTERM)` via `ctypes` or lightweight `os.getppid()` daemon check thread) so workers exit cleanly if the FastAPI process terminates unexpectedly.

4. **Modify [separation_backends.py](../../engine/maestro_engine/separation_backends.py)**
   - Add shared helpers:
     - `compute_bg_thread_cap()` (`max(1, min(6, (os.cpu_count() or 4) - 2))`, overridable via `MAESTRO_BG_THREADS`).
     - `build_low_priority_env(threads)` setting `OMP_NUM_THREADS`, `MKL_NUM_THREADS`, `OPENBLAS_NUM_THREADS`, `NUMEXPR_NUM_THREADS`, `OMP_WAIT_POLICY=PASSIVE`, and `KMP_BLOCKTIME=0`.
     - `apply_subprocess_low_priority(proc)` (POSIX `os.setpriority` + optional `ionice -c 3` / `-c 2 -n 7` best-effort; Windows `BELOW_NORMAL_PRIORITY_CLASS | CREATE_NEW_PROCESS_GROUP` passed at `Popen`).
     - `suspend_process_group(proc)` / `resume_process_group(proc)` (POSIX `SIGSTOP`/`SIGCONT`; Windows best-effort `psutil` fallback to no-op if unavailable).
   - Apply these helpers uniformly to **both** `_run_audio_separator_stage()` and `LocalDemucsBackend.separate()` (which currently lacks any thread cap or low priority).
   - Accept optional `process_cb` callback in `separate_stems_with_result()` / backend methods so `JobQueueManager` registers/unregisters active worker `Popen` objects with `PlaybackGuardController` and gates suspension strictly to `sub_stage == "separating"`.
   - Fix `_terminate_process_group()` to **always send `SIGCONT` immediately after `SIGTERM`** on POSIX (avoiding deferred signal hang on `SIGSTOP`-ed workers) and add Windows `taskkill /T /F` branch.

5. **Modify [pipeline.py](../../engine/maestro_engine/pipeline.py)**
   - Check `cancel_event` at every phase boundary in `run_full_pipeline()` after separation returns (tempo analysis, quantization, structure analysis, guide rendering, final save), raising `SeparationCancelledError` cleanly.
   - Check `MIN_FREE_DISK_BYTES` (`1.5 GiB`) at the start of `run_full_pipeline()` (matching `reseparate_project()`).
   - On `SeparationCancelledError` or exception in `run_full_pipeline()`, delete incomplete `projects/<project_id>/` when `project.json` has not been committed.
   - Accept optional `project_lock` in `reseparate_project()` and acquire it around the final commit/swap phase (`_swap_dir_atomic()` + `save_project_map()`), verifying the project still exists before swapping (discarding staging if deleted mid-run).

6. **Modify [server.py](../../engine/maestro_engine/server.py)**
   - Wire `JobQueueManager` singleton and invoke `startup_cleanup()` on FastAPI startup.
   - Update `GET /api/jobs` to return `job_queue.list_jobs()`.
   - Add `DELETE /api/jobs/{job_id}` (409 if active) and `POST /api/jobs/clear-finished`.
   - Add `POST /api/system/playback-guard` updating `PlaybackGuardController` leases.
   - Rewrite `api_upload_project()` to stream file chunks asynchronously (`run_in_threadpool` / 1 MiB chunks) into `PROJECTS_BASE_DIR/.queue_uploads/<job_id>/` (avoiding `/tmp` `tmpfs` and event-loop blocking), enforcing `MAESTRO_MAX_UPLOAD_MB` (`500 MiB`).
   - Move `generate_demo_song()` out of `api_create_demo()` into the Fast Lane worker task.
   - Pass `_get_project_lock(project_id)` into `reseparate_project()` commit phase, into `api_get_track_wav()` path check/open, and into `api_export_project()`.
   - Guard `api_delete_project()` against active jobs atomically under `JOBS_LOCK` (same lock order as `JobQueueManager`: `project_lock` -> `JOBS_LOCK` or documented consistent order to prevent deadlocks).

7. **Create `engine/tests/test_job_queue.py`**
   - Test Dual-Lane FIFO order (heavy vs. fast isolation, fast demo finishes while heavy job is queued/running).
   - Test `GET /api/jobs` sort order (`running` -> `queued` FIFO -> terminal newest-first, >20 finished jobs retained/pruned to 30 without dropping active jobs).
   - Test atomic double-submit rejection (`409`) on re-separation and immediate lock release on queued cancel.
   - Test post-separation cancellation and orphan import dir cleanup on cancel/error.
   - Test `DELETE /api/jobs/{id}` (409 on active, 200 on finished) and `POST /api/jobs/clear-finished`.
   - Test `PlaybackGuardController` lease TTL auto-resume, gating strictly on `sub_stage == "separating"` (never pausing during `downloading_model`), and `SIGCONT`-before-`SIGTERM` termination ordering (mocked `killpg` assertions).
   - Test `build_low_priority_env` and `compute_bg_thread_cap` leave >=2 cores free when `cpu_count >= 4` and set `OMP_WAIT_POLICY=PASSIVE` + `KMP_BLOCKTIME=0`.
   - Test locked atomic swap prevents concurrent `api_get_track_wav` 404s.

---

### 8.2 Frontend (`frontend/`)

1. **Modify [types.ts](../../frontend/src/types.ts)**
   - Extend `JobProgress` with `title`, `kind`, `lane`, `separation_engine`, `queue_position`, `queued_at`, `started_at`, `finished_at`, and `paused_for_audio`.
   - Add `BootStatus = "booting" | "ready" | "error"` and `JobEnqueueResponse` helpers.

2. **Modify [uiLabels.ts](../../frontend/src/uiLabels.ts)**
   - Expand `FORBIDDEN_UI_TERMS` with queue/boot/OS jargon (`"job"`, `"jobs"`, `"worker"`, `"queue"`, `"background"`, `"thread"`, `"nice"`, `"semaphore"`, `"polling"`, `"backend"`, `"servidor"`, `"api"`, `"localhost"`, `"stems"`, `"engine"`, `"modelo"`, `"pid"`, `"cache"`, `"lock"`, `"boot"`, `"reload"`, `"audio-separator"`, `"ckpt"`, `"sigstop"`, `"sigcont"`).
   - Differentiate `starting` (`"Iniciando"`), `loading_model` (`"Analisando música"`), `downloading_model` (`"Preparando recursos"`), standardize re-separation copy (`"Refazer separação"` / `"Atualizando instrumentos"`), and fix connection error copy (`"Não foi possível conectar ao som do MaestroVS. Tente novamente em instantes."`).

3. **Modify [api.ts](../../frontend/src/api.ts)**
   - Add `fetchWithTimeout(url, init, timeoutMs = 5000)` helper and apply to boot/discovery requests (`fetchHealth`, `fetchProjects`, `fetchActiveJobs`).
   - Add `deleteJob(jobId)`, `clearFinishedJobs()`, and `sendPlaybackGuard(clientId, active, reason)` (supporting `keepalive: true` on unload).
   - Update upload/demo/reseparate response types to include returned initial `JobProgress` metadata if available.

4. **Modify [MultitrackAudioEngine.ts](../../frontend/src/audio/MultitrackAudioEngine.ts)**
   - Switch `new AudioContext({ latencyHint: "interactive" })` to `new AudioContext({ latencyHint: "playback" })`.

5. **Create `frontend/src/hooks/useBackgroundJobs.ts`**
   - Mirror `useShowMode.ts` architecture.
   - Manage `jobs`, `isOpen` popover state, `unreadIds`, `isReconnecting`, `busyProjectIds`, `activeCount`, `unreadCount`, `hasError`, `hasReady`.
   - Adaptive `GET /api/jobs` polling: 1000 ms while `activeCount > 0`, `0 req/s` when idle; immediate refresh on enqueue, `window.focus`, `visibilitychange`, and popover open.
   - Resilient poll failures: `isReconnecting = true` with capped backoff (up to 5 s), never mutating job `status` to `"failed"`.
   - Optimistic enqueue seed (`registerEnqueuedJob`) solving fast-completion transition races.
   - `localStorage` deduplication (`maestro_notified_job_ids_v1`, pruned against latest `GET /api/jobs`, max 50) so F5 reload never duplicates completion toasts; opening popover clears unread dots; opening a project consumes matching completed re-separation unread state.
   - Attach `beforeunload` confirmation while `activeCount > 0`.

6. **Create `frontend/src/components/JobsPopover.tsx` and Delete [ProcessingView.tsx](../../frontend/src/components/ProcessingView.tsx)**
   - Move `formatElapsed()` helper into `JobsPopover.tsx` (or a tiny local helper) and delete `ProcessingView.tsx` completely (zero dead code).
   - Render compact topbar trigger pill (hidden when `jobs.length === 0`, calls `e.currentTarget.blur()` on click) + dropdown popover (`Escape` and outside-click close).
   - Render running card (progress bar, `%`, single stage label or `"Em espera para manter o som fluindo sem interrupções"` when `paused_for_audio`, elapsed timer from `started_at`, **"Cancelar"**), waiting card (no progress bar, `"Aguardando na fila (posição N)"`, **"Remover da fila"**), completed card (context-aware CTA: **"Abrir música"** / **"Abrir música atualizada"** / **"Aplicar novos instrumentos"**, disabled while `appMode === "show" && isPlaying`), and failed/cancelled card (friendly error via `getFriendlyErrorMessage`, dismiss button).
   - Include `"Reconectando..."` subtle banner when `isReconnecting === true`, and **"Limpar concluídas"** footer action.
   - Never render raw `job.stage`, `job.detail`, `job.error`, or `job.device`.

7. **Create `frontend/src/components/BootScreen.tsx`**
   - Render `"booting"` state (calm centered MaestroVS emblem + spinner + `"Preparando o MaestroVS..."` / `"Carregando suas músicas..."`), `"error"` state (persistent recovery card with `"Tentar novamente"` button), and export `EmptyWaitingWorkspace` (centered non-modal progress/cancel/open cards when `projects.length === 0` and import jobs exist).

8. **Modify [TopTransportBar.tsx](../../frontend/src/components/TopTransportBar.tsx)**
   - Mount `<JobsPopover />` trigger in a **mode-invariant, project-invariant** slot inside `.transport-right` (outside `{activeProject && ...}` and outside `{!isShow && ...}`).
   - Accept `isActiveProjectLocked: boolean` to disable `#btn-reseparate-header` and `#btn-export-header` for the currently re-separating song with plain-language tooltip.
   - Standardize re-separation label to `"Refazer separação"`.
   - Show subtle audio-load progress inside Play button when `audioLoadProgress` is present during async boot WAV decode.

9. **Modify [ImportModal.tsx](../../frontend/src/components/ImportModal.tsx)**
   - Add `isSubmitting` guard against double-submit during upload/demo HTTP requests.
   - Reset form fields cleanly after successful enqueue; when `canClose === true` (a song is already open), close immediately on submit to hand off smoothly to the topbar queue.
   - Replace mildly technical copy (`"Recursos prontos offline"` / `"Download inicial único na 1ª execução"`) with `"Pronto para usar sem internet"` / `"Na primeira vez, prepara recursos pela internet"`.

10. **Modify [RegionInspector.tsx](../../frontend/src/components/RegionInspector.tsx), [CueInspector.tsx](../../frontend/src/components/CueInspector.tsx), [ExportInspector.tsx](../../frontend/src/components/ExportInspector.tsx), [TrimPanel.tsx](../../frontend/src/components/TrimPanel.tsx), and [TimelineWorkspace.tsx](../../frontend/src/components/TimelineWorkspace.tsx)**
    - Add narrow `readOnly?: boolean` prop to each inspector (`RegionInspector`, `CueInspector`, `ExportInspector`, `TrimPanel`) disabling editing inputs, Save/Apply buttons, and Export while `isActiveProjectLocked === true`.
    - Guard cue dragging in `TimelineWorkspace` when `readOnly` (`onMoveCue` undefined when locked).

11. **Modify [ShowSetlistPanel.tsx](../../frontend/src/components/ShowSetlistPanel.tsx)**
    - Accept optional `busyProjectIds?: ReadonlySet<string>` to display a subtle `"Atualizando..."` chip on any setlist song undergoing re-separation (Show Plan editing stays unlocked).
    - Derive `songToAddId` fallback as `songToAddId || projects[0]?.project_id || ""` so asynchronously imported first songs appear immediately.

12. **Modify [App.tsx](../../frontend/src/App.tsx)**
    - Add `bootStatus: BootStatus` with 3-attempt cold-start retry backoff, StrictMode `alive` guard, and `audioLoadTokenRef` fixing the aborted-load `finally` race.
    - Hydrate `health`, `projects`, and `useBackgroundJobs` *before* setting `bootStatus = "ready"`, then decode `projects[0]` audio asynchronously.
    - Add Playback-Guard heartbeat `useEffect` (`POST /api/system/playback-guard` every 4 s when `isPlaying || appMode === "show"`, immediate `active: false` on pause/stop/leave Show Mode/unload via `keepalive`/beacon).
    - Remove `Boolean(activeJob)` from `isBusy` (renamed `isTransitionBusy`) and from Spacebar / ArrowUp / ArrowDown keyboard guards.
    - Derive `isActiveProjectLocked = Boolean(activeProject && backgroundJobs.isProjectBusy(activeProject.project_id))`.
    - Route notify-only `onJobTerminal(job)` handler: refresh `projects`, call `bumpProjectVersion(job.project_id)` for re-separations, suppress toasts in Show Mode, and display persistent inline banner on the active song when locked (`"Instrumentos desta música sendo atualizados (X%)..."`) or when new stems finish (`"Novos instrumentos prontos · Aplicar novos instrumentos"`).
    - Skip Show Mode `preloadNextTrackSet()` for any `project_id` in `backgroundJobs.busyProjectIds`.
    - Route all popover `"Abrir"` / `"Aplicar"` actions through `hasDirtyDrafts` guard (preserving Show Mode Live-Guard).
    - Add dirty-dot indicators on inspector tabs (`Partes`, `Regência`, `Click & Exportar`) and **"Salvar alterações e iniciar"** inside the re-separation modal when `hasDirtyDrafts === true`.
    - Remove `<ProcessingView />` rendering and `activeJob` / `activeJobIsReseparation` state.

13. **Modify [studio.css](../../frontend/src/styles/studio.css)**
    - Add styles for `.boot-screen`, `.boot-card`, `.empty-waiting-canvas`, `.jobs-trigger` (`.running`, `.paused`, `.ready`, `.error`), `.jobs-popover`, `.job-card` (`.active`, `.queued`, `.done`, `.error`), `.project-lock-banner`, `.project-update-banner`, and `.inspector-tab-dirty-dot`.

14. **Create / Update Frontend Tests**
    - Create `frontend/src/__tests__/useBackgroundJobs.test.ts` (or pure helper tests in `frontend/src/utils/jobHelpers.ts` + `frontend/src/__tests__/jobHelpers.test.ts`): test unread vs. notified deduplication, boot silent seeding, completion CTA label selection, and fast-completion optimistic seed transitions.
    - Re-run [dejargon.test.ts](../../frontend/src/__tests__/dejargon.test.ts) against all new/modified components and expanded `FORBIDDEN_UI_TERMS`.

---

### 8.3 Verification Plan

1. **Backend tests**:
   - `PYTHONPATH=engine engine/.venv/bin/pytest -v engine/tests/test_job_queue.py engine/tests/test_shows.py engine/tests/test_pipeline.py engine/tests/test_separation_pipeline.py engine/tests/test_trim_and_lead_in.py`
2. **Frontend unit tests + de-jargon audit + production build**:
   - `npm --prefix frontend test`
   - `npm --prefix frontend run build`
3. **Manual live verification (after active `job_0c6482f13e` finishes and engine restarts)**:
   - Hard-reload page: confirm Boot Loading Screen renders cleanly with zero `ImportModal` flash and Studio opens promptly.
   - Stop engine and reload: confirm friendly offline screen + `"Tentar novamente"` works.
   - Enqueue 1 neural re-separation + 1 fast demo: confirm Fast Lane finishes without waiting behind Heavy Lane, Spacebar playback + mixer + Show Mode switching stay unlocked, Playback-Guard pauses/resumes worker cleanly, and active song shows read-only lock banner.
   - Cancel a queued job and verify immediate unlock (no 409) and clean popover state.
   - Verify Show Mode hides completion toasts and disables `"Abrir"` while playing live.


