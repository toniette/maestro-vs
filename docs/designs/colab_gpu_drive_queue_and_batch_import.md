# Google Colab GPU Acceleration (Drive REST Slot Pool), Adaptive Hedged Racing & Batch Single-Song Import

*   **Author:** toniettebusinessgroup
*   **Status:** Proposed
*   **Date:** 2027-01-02

--------------------------------------------------------------------------------

## Overview

MaestroVS separates stereo songs into 6 musical stems (`drums`, `bass`, `guitar`, `piano`, `vocals`, `other`) using neural separation pipelines (`BS_ROFORMER_CASCADE`, `BS_ROFORMER_SW`, `HTDEMUCS_6S`, `HTDEMUCS`) implemented in `engine/maestro_engine/separation_backends.py` (alongside `FAST_DSP`, a lightweight CPU-only harmonic/percussive bandpass preview backend). This document specifies a 4-phase design that adds:

1.  **Free Cloud GPU Stem Separation via Google Colab + Google Drive REST API (`drive.file`):** Distributed multi-user desktop installations connect a user's Google account ("Conectar com Google") under the non-restricted `https://www.googleapis.com/auth/drive.file` OAuth scope (avoiding annual paid Cloud Application Security Assessment — CASA — Tier 2 audits). MaestroVS coordinates with a user-started Google Colab GPU worker using a static JSON control plane (`meta.json`, `worker_heartbeat.json`, `slot_0/job.json`, `slot_0/status.json`) and a disposable per-job data plane (`input_<nonce>.zip`, `stems_<nonce>.zip` permanently destroyed via `files.delete()`), persisting `~2.5 GB` of SHA-256-verified model checkpoints in 9 MaestroVS-pre-allocated `cache/models/` placeholders. Colab communicates exclusively via Drive v3 REST API (`google.colab.auth.authenticate_user()` + reused `HttpxDriveTransport`), eliminating `drive.mount` FUSE sync lag and `drive.file` ACL conflicts.
2.  **Adaptive Hedged Racing (`RacingSeparationBackend`):** Routes neural separation through a phase-aware progress lease—skipping Drive uploads when no fresh, version-compatible Colab GPU heartbeat is present; holding local CPU idle while remote bytes or separation stages advance; collapsing to local CPU immediately (`Δt -> 0`) on a 45s stall or remote error (deferring local spawn while live audio plays); isolating `PlaybackGuardController` strictly to the local subprocess; and validating winning stems before cancelling the loser.
3.  **Multi-File Single-Song Batch Import & Backend End-of-Queue Retry:** Upgrades `ImportModal.tsx`, `JobQueueManager`, `JobsPopover.tsx`, and `BootScreen.tsx` (`EmptyWaitingWorkspace`) to accept multiple single-song audio files in one submission—inheriting shared modal settings and deriving each project's title from its filename stem—while moving transient failures atomically to the back of the queue with bounded retry attempts, immediate failure without retry on deterministic errors, and cloud circuit breaking on systemic outages.

## The Problem

Musicians preparing live backing tracks (VS) in MaestroVS face two compounding workflow bottlenecks today:

1.  **High CPU-Only Separation Latency:** Most stage laptops lack an NVIDIA CUDA GPU. Running the 3-stage `BS_ROFORMER_CASCADE` pipeline (`bs_roformer_instrumental_resurrection_unwa.ckpt` -> `htdemucs_ft.yaml` 4-shard bag -> `BS-Roformer-SW.ckpt`, per `./sota_stem_separation_pipeline.md`) on CPU takes 5 to 15 minutes per song (~1.25–3.75 hours for a 15-song setlist), saturates CPU and RAM, increases fan noise during rehearsal, and pauses automatically under `PlaybackGuardController` whenever live audio plays.
2.  **One-by-One Import Friction and Fragile Batch Execution:** `ImportModal.tsx` Tab 1 (`Música única`) accepts only a single file, forcing repetitive uploads for every song in a setlist. Meanwhile, `JobQueueManager` caps active/queued jobs at `DEFAULT_MAX_QUEUE_DEPTH = 10`, deletes staged `.queue_uploads/<job_id>` unconditionally on any failure, and lacks automated retry classification or batch cancellation controls.

Free cloud GPU notebooks (Google Colab T4) reduce 3-stage `BS_ROFORMER_CASCADE` inference on a 4–5 minute song to ~30–60 seconds, but connecting a multi-user desktop app to Colab naïvely creates five structural hazards:
*   **OAuth Scope vs. FUSE Visibility Deadlock:** Under `drive.file`, Google Drive restricts access strictly to files created or opened by MaestroVS's OAuth client ID; permissions do not inherit from parent folders. Any file newly created by Colab's `drive.mount` FUSE client (outputs or `cache/models/` weights) is invisible (`404`) and undeletable from MaestroVS. Switching to the full `drive` Restricted Scope triggers Google verification plus an annual paid CASA Tier 2 audit ($500–$4,500+/year) above 100 users.
*   **Bandwidth, Drive Trash & Binary Revision Exhaustion:** Transferring uncompressed 32-bit float WAVs consumes ~741 MB round-trip for a 5-minute stereo 44.1 kHz song (~106 MB input + ~635 MB for 6 stems). Soft-deleting via Drive Trash retains files for 30 days, and overwriting static binary files via `files.update` retains up to 100 binary revisions for 30 days (~5.3 GB across 20 songs), risking `403 storageQuotaExceeded` and blocking the user's Gmail on a 15 GB account.
*   **Parity Drift & `PlaybackGuardController` `SIGCONT` Race:** Duplicating `LocalAudioSeparatorBackend` / `LocalDemucsBackend` logic (the `audio_separator.separator.uvr_lib_v5.spec_utils.normalize` monkey-patch, 3-stage cross-correlation alignment lag, float64 residual subtraction, and 4th-order Butterworth split) inside notebook cells creates recurring drift risk. In addition, `PlaybackGuardController` only suspends (`SIGSTOP`) the local subprocess while `sub_stage == "separating"` and immediately resumes (`SIGCONT`) it whenever `sub_stage` changes to any other value; sharing a single `progress_cb` across local and remote legs would un-pause a local CPU worker mid-performance whenever Colab emits cloud transfer sub-stages.
*   **Onboarding & Vocabulary Friction:** Musicians must connect Google and launch the Colab notebook under the same Google account without being exposed to internal developer terms banned by `FORBIDDEN_UI_TERMS` (`frontend/src/uiLabels.ts`).

## Goals

*   **G1 — Zero-CASA Multi-User Google Connection:** Support per-user "Conectar com Google" OAuth2 PKCE loopback login on FastAPI scoped strictly to `drive.file` and `userinfo.email`, storing refresh tokens in OS keychain (`keyring`, with a strict `0600` file fallback and explicit headless-Linux warning) and protecting local control routes with a per-launch `X-Maestro-Local-Token` header. Store zero credentials, emails, or Drive IDs in `project.json` or `.maestroshow.zip`.
*   **G2 — Strictly Bounded, Revision-Free Drive Footprint:** Persist up to `~2.5 GB` of SHA-256-verified checkpoints inside 9 MaestroVS-pre-allocated `cache/models/` placeholders so `Limpar espaço na nuvem` can permanently delete and recreate them under `drive.file` even when Colab is offline. Use a static JSON control plane plus disposable per-job `input_<nonce>.zip` / `stems_<nonce>.zip` data files permanently destroyed via `files.delete()` (bypassing Trash and destroying all binary revisions immediately), paired with startup/reconnect TTL orphan sweeping.
*   **G3 — Verifiable Model & DSP Parity:** Run the version-pinned `maestro_engine` worker package inside Colab via a ~30-line `.ipynb` bootstrapper (zero duplicated DSP code), verify all 9 `BS_ROFORMER_CASCADE` artifacts against pinned `MODEL_SHA256` digests, enforce a fail-closed `(protocol_version, pipeline_fingerprint, gpu_available)` heartbeat handshake, and transport lossless 24-bit FLAC (`compression_level=0.125`) with 1-LSB headroom peak scaling inside `ZIP_STORED` validated via `archive_utils.py`, preserving `> 0 dBFS` peaks for `compute_linked_gain(ceiling=0.966)` (the stereo-linked gain normalizer in `engine/maestro_engine/audio_io.py`).
*   **G4 — Audio-Safe Adaptive Hedged Racing:** Route neural separation (`BS_ROFORMER_CASCADE`, `BS_ROFORMER_SW`, `HTDEMUCS_6S`, `HTDEMUCS`, excluding `FAST_DSP` and `NONE`) through `RacingSeparationBackend` using a Phase-Aware Progress Lease (fail-closed local-only when heartbeat is absent/stale/incompatible/CPU-only; local CPU suppressed while remote bytes or stages advance; immediate `Δt -> 0` failover on 45s stall or error; local fallback spawn deferred while live audio plays; local-only when local CUDA is present). Isolate `PlaybackGuardController` exclusively to the local subprocess and validate winning stems before cancelling the loser.
*   **G5 — Resilient Multi-Song Batch Import:** Deliver multi-file single-song batch import in `ImportModal.tsx` (shared modal settings, disambiguated filename-stem titles, preflight capacity/disk check) backed by `JobQueueManager` capacity `50`, atomic `running -> queued` tail-requeue on transient failures, 3-class fault taxonomy, manual `Tentar novamente` (minting a fresh `job_id`), and `Cancelar fila` in `JobsPopover.tsx` and `BootScreen.tsx`.
*   **G6 — Musician-First PT-BR UX & Schema Preservation:** Keep `ProjectMap.schema_version = 5` unchanged (`show_backup.py` ceilings unaffected), keep `ProcessingTelemetry` schema unchanged (reusing `backend_id`, `device`, and `stage_timings_sec` + structured logs), preserve backward compatibility for single-file `/api/projects/upload` and offline local-only runs, and pass `dejargon.test.ts` across all UI components and `getFriendlyErrorMessage()` returns.
*   **G7 — Self-Contained 4-Phase Delivery:** Deliver all four sequential milestones under this single specification where every phase merges with passing automated tests (Phase 0: `separation/` split + `RacingSeparationBackend` offline; Phase 1: complete Batch Import backend + frontend UI + retry offline; Phase 2: `drive.file` Auth + Colab REST smoke test + Slot/Data Plane Protocol + Cloud routes + Electron shutdown; Phase 3: Thin Colab Worker + Cloud Onboarding UI + E2E Parity).

## Non-Goals

*   **NG1 — Managed/Paid Cloud GPU Services:** Operating or billing hosted GPU servers (Modal, RunPod, Replicate, Vertex AI) on behalf of users.
*   **NG2 — Multi-Song Multitrack Batching:** Importing multiple separate multitrack ZIP/folder songs in a single Tab 2 submission (Tab 2 remains one multitrack song per submit).
*   **NG3 — Circumventing Google Colab Limits:** Automating browser clicks or bypassing Colab CAPTCHAs, idle disconnects, or daily free GPU quotas.
*   **NG4 — Persistent Job Queue Across Server Restarts:** Persisting queued batch uploads across full FastAPI restarts (the job queue stays in-memory and `startup_cleanup()` continues clearing stale local uploads; remote Drive orphans are swept on FastAPI startup).
*   **NG5 — Cloud Metadata Inside Song/Show Exports:** Storing Google emails, OAuth tokens, Drive IDs, or ephemeral race diagnostics inside `project.json` or `.maestroshow.zip` backups.
*   **NG6 — Bit-Exact Cross-Hardware Floating-Point Identity:** Enforcing bitwise IEEE-754 equality between CUDA GPU kernels and CPU FP32 inference (parity is defined by identical weights, identical code/parameters, lossless 24-bit FLAC transport, cross-hardware stem SNR `>= 45 dB`, and alignment lag delta `<= 2` samples).

## Open Questions

*   **OQ1 (Phase 2 Early Live Verification — Cross-Client `files.update` Preservation of MaestroVS `drive.file` Access):** When MaestroVS creates a file under `drive.file` (e.g., `slot_0/status.json`, `stems_<nonce>.zip`, or a `cache/models/` placeholder) and Google Colab updates that exact `fileId` via Drive v3 REST API `PATCH /upload/drive/v3/files/{fileId}` authenticated with `google.colab.auth.authenticate_user()`, does MaestroVS reliably retain `drive.file` `files.get` and `files.delete` access to the updated content?
    *   *Resolution Gate:* Verified in a 5-minute live Colab smoke test at the start of Phase 2 before building `colab_worker.py`. Because Google Drive `files.update` mutates content on an existing `fileId` without changing the `drive.file` app-authorized file entry, this check confirms the exact behavior on live Google Drive endpoints.

## Critical User Journeys (CUJs)

### CUJ 1: First-Time Google Connection & Cloud Accelerator Activation (Two-Phase Onboarding)
*   **Given:** A musician on a CPU-only laptop opens the Cloud Accelerator modal from `TopTransportBar` (available in both Studio Mode — song editing — and Show Mode — live setlist playback) or from the compact card inside `ImportModal`, with no Google account connected.
*   **When:** The musician reviews the plain-language storage disclosure (`Usa cerca de 2,5 GB no seu Google Drive para manter os arquivos de separação prontos; suas músicas são apagadas permanentemente do Drive assim que terminam`), clicks `Conectar com Google`, completes OAuth consent in their system browser, sees their connected email (`banda@gmail.com`) with status `Conta conectada — aguardando página da nuvem`, clicks `Abrir acelerador no Google Colab`, signs in with the same email, and starts the single bootstrap cell (approving Colab's one-click Drive authentication).
*   **Then:** While Colab loads checkpoints (`state = "warming_up"`), MaestroVS shows `Preparando acelerador na nuvem`; once ready (`state = "idle"` with GPU verified and matching `(protocol_version, pipeline_fingerprint)`), MaestroVS transitions within one heartbeat poll (`<= 30s`) to `Acelerador pronto`. If the user opened Colab under a different Google account, MaestroVS stays in `aguardando página da nuvem` with an inline hint naming the connected email (`Verifique se a aba está aberta na mesma conta: banda@gmail.com`). If Colab runs an older notebook, MaestroVS shows `Atualize o acelerador na nuvem` and falls back to local CPU.

### CUJ 2: Multi-File Single-Song Batch Import with Shared Settings
*   **Given:** A musician has 12 stereo MP3/WAV songs for a weekend setlist and opens `ImportModal` on Tab 1 (`Música(s) completa(s)`).
*   **When:** The musician drags and drops all 12 audio files onto the dropzone, configures shared separation quality, click preset, count-in bars, voice, and tempo sensitivity, reviews the compact removable file list (titles default to base filenames with case-insensitive duplicate disambiguation `Song`, `Song (2)`, alongside a disambiguation cue clarifying that multitrack stems belong in `VS Multipista`), removes 1 unwanted file, and clicks `Processar 11 Músicas e Gerar VS`.
*   **Then:** MaestroVS calls `POST /api/projects/batch-preflight` to verify queue capacity and aggregate local disk budget upfront, keeps `ImportModal` open while uploading the 11 files sequentially (`Enviando 3 de 11...`) under one `batch_id` (preserving any unsubmitted or rejected files on partial failure), and closes the modal once submission completes while `JobsPopover` (or `EmptyWaitingWorkspace` when the library is empty) tracks progress. Completed songs refresh in the library automatically without stealing focus from any currently open or playing song.

### CUJ 3: Warm Colab Batch Processing & Live Rehearsal Protection (`PlaybackGuardController`)
*   **Given:** A 10-song batch is queued, Colab T4 has a fresh compatible heartbeat, and the musician starts playing an existing song in Studio Mode or Show Mode.
*   **When:** Song #3 begins separation while live audio is playing.
*   **Then:** `RacingSeparationBackend` dispatches Song #3 to Colab (`input_<nonce>.zip` -> `stems_<nonce>.zip`, 24-bit FLAC inside `ZIP_STORED`) and suppresses local CPU separation while remote bytes or stages advance. If Colab stalls (`> 45s` without progress) or loses its heartbeat mid-song while live playback is active, local CPU fallback waits until playback pauses rather than causing an unpaused model-load spike; if playback is idle, local CPU starts immediately (`Δt -> 0`). When Colab finishes first, MaestroVS validates all 6 stems, `target_samples`, `np.isfinite`, `pipeline_fingerprint`, and SHA-256 checksums, cancels any local loser, permanently deletes `input_<nonce>.zip` and `stems_<nonce>.zip` via `files.delete()`, and advances the progress bar monotonically without fatal error alerts or audio dropouts.

### CUJ 4: Admission Rejection, Transient Failure Tail-Requeue, `CUDA_OOM` & Cloud Circuit Breaker
*   **Given:** A 6-song batch includes a corrupted file (Song #2), a transient Colab disconnect (Song #3), a remote `CUDA_OOM` on a long medley (Song #4), and a Drive `403 storageQuotaExceeded` error (Song #5).
*   **When:** The musician submits the batch and the queue processes the accepted songs.
*   **Then:**
    1.  Song #2 fails header-only admission validation synchronously (`HTTP 400`) during sequential upload; `ImportModal` flags Song #2 inline with a plain PT-BR diagnostic while enqueueing the other 5 valid songs cleanly.
    2.  Song #3 transitions atomically `running -> queued` (never flashing `failed`, so `maestro_notified_job_ids_v1` does not fire a premature error toast or suppress final completion), moves to the tail of the Heavy Lane with badge `Nova tentativa (2 de 3) · aguardando no final da fila` while retaining `.queue_uploads/<job_id>`, and Song #4 starts immediately.
    3.  Song #4 hits remote `CUDA_OOM` while queued peers remain; `RacingSeparationBackend` propagates `ResourceLimitSeparationError` so `JobQueueManager` tail-requeues Song #4 with `retry_hint = {"force_local": True}` (allowing Colab to drain remaining GPU-eligible songs instead of head-of-line blocking on CPU for 15 minutes).
    4.  Song #5 hits Drive quota full; `CloudCircuitBreaker` opens (`reason = "quota_full"`, non-self-healing until user clears space/reconnects), displays a non-blocking info banner (`Nuvem indisponível — continuando no computador`), and completes remaining songs on local CPU without incrementing per-item `attempt` counters.
    5.  If any song exhausts `max_attempts`, its card exposes `Tentar novamente` (which mints a fresh `job_id` from the retained upload within the `5 files / 1 GiB` LRU cap); the user can also abort all queued/running items via two-click inline confirmation on `Cancelar fila`.

### CUJ 5: Ephemeral Deletion, Crash Recovery & User-Initiated Cloud Storage Clearing
*   **Given:** A user cancels a running batch mid-upload, closes Electron unexpectedly during a Colab run, or wants to reclaim the `~2.5 GB` of cached checkpoints in Google Drive.
*   **When:** The user cancels in `JobsPopover`, closes Electron, restarts after a crash, or clicks `Limpar espaço na nuvem (~2,5 GB)` in `CloudSettingsCard`.
*   **Then:** Local cancellation resolves the card to `Cancelado` immediately while signaling `cancel_requested = true`, transitioning the slot to `draining` quarantine, and permanently deleting `input_<nonce>.zip` / `stems_<nonce>.zip` via `files.delete()` asynchronously (zero Drive Trash and zero retained binary revisions). On normal Electron window close, `before-quit` calls `POST /api/shutdown` before terminating `engineProc`. On FastAPI startup (`_on_startup`) and Colab startup, the TTL orphan janitor deletes expired disposable data files and resets expired slot leases. Clicking `Limpar espaço na nuvem (~2,5 GB)` works offline from Colab by permanently deleting the 9 MaestroVS-owned `cache/models/` files via `files.delete()` (re-allocating empty placeholders on next provision) and reports reclaimed bytes.

## Technical Plan (Architecture)

### 1. Component & Package Architecture

Separation logic is decomposed from the single-file `engine/maestro_engine/separation_backends.py` into `engine/maestro_engine/separation/`, while internal `maestro_engine` modules (`separator.py`, `pipeline.py`, `job_queue.py`) import directly from `maestro_engine.separation` and `separation_backends.py` stays as a thin external backward-compatibility shim:

```text
MaestroVS Desktop (Electron + React/Vite)
  ├── TopTransportBar.tsx (Cloud Accelerator button in Studio + Show modes)
  ├── CloudSettingsCard.tsx (2-step Google onboarding, 3-state badge, Clear ~2.5 GB cache)
  ├── ImportModal.tsx (Tab 1 multi-file batch, preflight, sequential upload w/ batch_id)
  ├── JobsPopover.tsx & BootScreen.tsx (retry badges, cloud milestones, Cancelar fila, Tentar novamente)
  └── electron/main.js + preload.js (openExternal allowlist, per-launch X-Maestro-Local-Token,
                                     unified before-quit -> POST /api/shutdown)
        │  HTTP (127.0.0.1:8765)
        ▼
FastAPI Engine (engine/maestro_engine/)
  ├── server.py (Phase 1: upload probe, batch-preflight, cancel-all, retry;
  │              Phase 2: /api/cloud/google/*, /api/shutdown, _on_startup janitor, /api/health)
  ├── job_queue.py (JobQueueManager: depth=50, attempt vs terminal cleanup, LRU failed-upload cap,
  │                 atomic running->queued tail-requeue, non-blocking 5s cooldown,
  │                 isolated PlaybackGuardController + unified paused_for_audio)
  └── separation/
        ├── spec.py             (9-artifact MODEL_SHA256, PIPELINE_FINGERPRINT, error hierarchy, dataclasses)
        ├── local_backend.py    (LocalAudioSeparatorBackend, LocalDemucsBackend, LocalFastDspBackend,
        │                        local_neural_semaphore(1), PYTHONPATH=.parent.parent.parent)
        ├── racing_backend.py   (RacingSeparationBackend + PhaseAwareHedgePolicy + CloudRuntimeRegistry)
        ├── colab_protocol.py   (DriveRootMeta, WorkerHeartbeat, SlotJob/Status schemas,
        │                        24-bit FLAC + scale ZIP_STORED codec reusing archive_utils.py)
        ├── drive_transport.py  (Pure httpx Drive v3 REST adapter + LocalFakeDriveTransport)
        ├── google_auth.py      (RFC 8252 PKCE FastAPI loopback OAuth, drive.file, keyring)
        ├── colab_backend.py    (ColabDriveSeparationBackend, CloudCircuitBreaker, TTL janitor)
        └── colab_worker.py     (Colab CLI loop: google.colab.auth + HttpxDriveTransport REST)
        ▲
        │  Google Drive v3 REST API (pure httpx on both Desktop & Colab — zero FUSE)
        ▼
User's Google Drive ("MaestroVS (Nuvem)") — all fileIds owned/created by MaestroVS (drive.file)
  ├── meta.json                   (schema_version=1, protocol_version=1, slots[], heartbeat_file_id, cache_file_ids{})
  ├── worker_heartbeat.json       (static control file; updated every 30s by Colab daemon thread)
  ├── queue/
  │     ├── slot_0/job.json       (static control file; state: idle|pending|draining, client_instance_id, input_file_id, stems_file_id)
  │     ├── slot_0/status.json    (static control file; written last after HTTP 200 stems upload)
  │     ├── input_<nonce>.zip     (disposable per-job file; files.create() -> permanent files.delete())
  │     └── stems_<nonce>.zip     (disposable per-job file; files.create() -> permanent files.delete())
  └── cache/models/<9 artifacts>  (9 pre-allocated MaestroVS fileIds; Colab populates via files.update;
                                   MaestroVS deletes permanently via files.delete() for Limpar espaço)
        ▲
        │  Thin ~30-line bootstrapper (notebooks/maestro_colab_worker.ipynb)
        ▼
User's Google Colab T4 GPU Runtime (google.colab.auth -> maestro_engine.separation.colab_worker)
```

All Google OAuth and Drive REST calls reuse `httpx>=0.27.0` (already in `engine/requirements.txt`), avoiding `google-api-python-client` / `httplib2` / `protobuf` dependency conflicts with PyTorch and `audio-separator`.

### 2. Single-Source Separation Spec, Packaging & Fail-Closed Handshake (`separation/spec.py`, `engine/pyproject.toml`)

*   **Declarative Spec, 9 Pinned Artifacts & Error Hierarchy:** `separation/spec.py` owns:
    *   The 4 new error classes (`RetryableSeparationError`, `PermanentSeparationError`, `ResourceLimitSeparationError`, `SystemicCloudError`) alongside existing `SeparationError` subclasses (preventing circular imports with `job_queue.py`).
    *   Extended backward-compatible dataclasses `SeparationRequest` (adding optional `job_id`, `attempt`, `retry_hint`, `has_queued_peers`) and `SeparationResult` (adding optional `pipeline_fingerprint`, `colab_gpu_name`, `colab_worker_version`, `stage_timings_sec`, `race_log_meta`).
    *   Exact enumeration of all **9** required `BS_ROFORMER_CASCADE` artifacts (`bs_roformer_instrumental_resurrection_unwa.ckpt`, `config_bs_roformer_instrumental_resurrection_unwa.yaml`, `htdemucs_ft.yaml`, 4 `HTDEMUCS_FT_SHARDS`: `f7e0c4bc-ba3fe64a.th`, `d12395a8-e57c48e6.th`, `92cfc3b6-ef3bcb9c.th`, `04573f0d-f3cf25b2.th`, `BS-Roformer-SW.ckpt`, `BS-Roformer-SW.yaml`), alignment thresholds (`MAX_LAG_SAMPLES = 2048`, `LAG_CONFIDENCE_THRESHOLD = 0.7`), 4-stem Butterworth cutoffs (`180–1400 Hz`, `1400–4800 Hz`), `PROTOCOL_VERSION = 1`, and `MODEL_SHA256` populated via `engine/scripts/pin_model_sha256.py` (reusing shared streaming `compute_file_sha256` extracted from `show_backup.py:47-55`) pinned to a specific `audio-separator` release.
    *   `PIPELINE_FINGERPRINT`: SHA-256 truncated to 16 lowercase hex characters over canonical JSON of `(PROTOCOL_VERSION, engine_specs, MODEL_SHA256, worker_code_version)`.
*   **Colab Packaging & Zero-CUDA-Clobber Install:** `engine/pyproject.toml` (`setuptools`, `requires-python = ">=3.10"`, `version = "1.1.0"` synced with `maestro_engine/__init__.py` and `server.py`) defines a minimal `[project.optional-dependencies] colab = ["soundfile>=0.12.1", "httpx>=0.27.0", "pydantic>=2.9.0", "scipy>=1.13.0", "librosa>=0.10.2"]` (intentionally excluding `torch`/`torchaudio` so Colab's preinstalled CUDA PyTorch is never overwritten). `notebooks/maestro_colab_worker.ipynb` (~30 lines, hosted at `https://colab.research.google.com/github/toniette/maestro-vs/blob/v1.1.0/notebooks/maestro_colab_worker.ipynb`, overridable via `MAESTRO_COLAB_NOTEBOOK_URL`) verifies CUDA GPU, runs `google.colab.auth.authenticate_user()`, installs the pinned git tag (`pip install --no-deps git+https://github.com/toniette/maestro-vs.git@v1.1.0#subdirectory=engine` plus pinned `audio-separator[gpu]`, `demucs`, `soundfile`, `httpx`), and invokes `python -m maestro_engine.separation.colab_worker --poll-sec 3`.
*   **Fail-Closed Heartbeat Handshake:** A dedicated daemon thread in `colab_worker.py` updates `worker_heartbeat.json` every **30 seconds** (`TTL = 90s`, purging older revisions periodically) with `{worker_id, protocol_version, worker_version, pipeline_fingerprint, gpu_name, vram_gb, gpu_available: bool, cached_models: list[str], state: "warming_up"|"idle"|"busy", active_job_id, updated_at_utc}`. MaestroVS refuses remote dispatch whenever the heartbeat is missing, stale (`> 90s`), `gpu_available is False`, or `(protocol_version, pipeline_fingerprint)` mismatches (setting `worker_status = "version_mismatch"` on version skew).

### 3. Google OAuth (`drive.file`) & Local Security Boundary (`separation/google_auth.py`)

*   **Scopes & Desktop Credentials:** Request only `https://www.googleapis.com/auth/drive.file` and `https://www.googleapis.com/auth/userinfo.email`. Read Desktop OAuth client coordinates from `MAESTRO_GOOGLE_CLIENT_ID` and `MAESTRO_GOOGLE_CLIENT_SECRET` (with bundled release defaults once Google OAuth Brand Verification is completed for >100 users; if unconfigured, `GET /api/cloud/google/status` reports `configured: false` and `POST /api/cloud/google/auth-url` returns HTTP `503`).
*   **Single FastAPI PKCE Loopback Flow:**
    1.  `POST /api/cloud/google/auth-url` generates a PKCE `code_verifier` (`S256`) and single-use CSRF `state` nonce (5-minute TTL, replacing any prior pending auth flow) targeting `redirect_uri = http://127.0.0.1:<engine_port>/api/cloud/google/callback` (no second ephemeral HTTP server).
    2.  Electron opens the returned `auth_url` in the system browser via `window.maestroDesktop.openExternal(url)` (`shell.openExternal` allowlisting only `https://accounts.google.com/` and `https://colab.research.google.com/`).
    3.  `GET /api/cloud/google/callback` validates `state`, exchanges `code + code_verifier + client_secret` via `httpx`, fetches user email, provisions/verifies `"MaestroVS (Nuvem)"` (`meta.json`, `worker_heartbeat.json`, `slot_0/{job.json,status.json}`, and 9 `cache/models/` placeholders), and returns a plain PT-BR completion page.
*   **Token Storage & Refresh Lock:** Store the refresh token in OS keychain via `keyring>=25.0.0`. On headless Linux where no Secret Service backend exists, fall back to an owner-only (`0600`) file at `~/.maestro_vs/cloud_token.json` with an explicit warning logged and surfaced in `CloudSettingsCard` (no bespoke machine-key `cryptography` wrapper). Store non-secret metadata (`email`, `client_instance_id`, `root_folder_id`, `meta_file_id`, `heartbeat_file_id`, `slots`, `cache_file_ids`) in `~/.maestro_vs/cloud_state.json`. Serialize token refresh under one `threading.Lock`; map `invalid_grant` to `worker_status = "reauth_required"`.
*   **Local CSRF & Control Route Guard:** Electron generates a 32-byte random `MAESTRO_LOCAL_TOKEN` per launch, passes it to FastAPI via environment and to the renderer via `preload.js` (`getLocalToken()`). A FastAPI dependency on `/api/cloud/*` (except the browser redirect `GET /api/cloud/google/callback`, which validates CSRF `state`) and `POST /api/shutdown` enforces: (a) `request.client.host in {"127.0.0.1", "::1", "testclient"}`, (b) valid `X-Maestro-Local-Token` header when `MAESTRO_LOCAL_TOKEN` is set, and (c) `Sec-Fetch-Site` not `"cross-site"` and non-loopback `Origin` rejected with `HTTP 403` (defeating cross-site simple `POST` attacks even if `MAESTRO_CORS_ORIGINS=*`).

### 4. Static Control Plane, Disposable Data Plane & 24-Bit FLAC `ZIP_STORED` Codec (`separation/colab_protocol.py`, `separation/drive_transport.py`)

*   **Control Plane vs. Disposable Data Plane (Zero Trash, Zero 30-Day Binary Revisions):**
    *   **Static Control Files (pre-allocated by MaestroVS, IDs stored in `meta.json`):**
        *   `meta.json`: `{schema_version: 1, protocol_version: 1, root_folder_id, heartbeat_file_id, queue_folder_id, cache_folder_id, slots: [{slot_id: "slot_0", job_file_id, status_file_id}], cache_file_ids: {<filename>: <file_id>, ...}}`. Using a `slots` array defaults to `K = 1` today while scaling to `K > 1` with zero schema migration if lookahead pipelining is added later.
        *   `slot_0/job.json`: `{state: "idle"|"pending"|"draining", protocol_version, pipeline_fingerprint, client_instance_id, job_id, attempt, job_nonce, engine, sample_rate, target_samples, input_file_id, input_size, input_sha256, stems_file_id, lease_expires_at_utc, cancel_requested, retry_hint}`.
        *   `slot_0/status.json`: `{job_id, job_nonce, worker_id, pipeline_fingerprint, state: "claimed"|"separating"|"uploading"|"completed"|"failed"|"cancelled", sub_stage, pct, stems_size, stems_sha256, error_code, error_detail, updated_at_utc}`.
    *   **Disposable Binary Data Files (per job):** Before writing `job.json`, MaestroVS calls `files.create()` inside `queue/` to mint fresh `input_<nonce>.zip` and `stems_<nonce>.zip` files, uploads `input_<nonce>.zip`, and writes both `fileId`s into `job.json`. Colab streams output stems directly into `stems_<nonce>.zip` via resumable `PATCH /upload/drive/v3/files/{stems_file_id}` (`HTTP 200` enforces strict causal ordering before writing `status.json`). On completion, cancellation, or TTL sweep, MaestroVS calls **`files.delete()`** on both `input_<nonce>.zip` and `stems_<nonce>.zip`, permanently freeing Drive bytes immediately without creating Drive Trash or retaining 30-day binary revisions.
    *   **Slot Quarantine & Multi-Instance Fencing:** After cancelling or losing a slot, MaestroVS sets `job.json` to `state = "draining", cancel_requested = true` and does not reuse the slot until Colab's heartbeat reports `active_job_id != cancelled_job_id` or `lease_expires_at_utc` (20 min) expires. On startup, MaestroVS inspects `slot_0/job.json` and skips any non-expired lease owned by a different `client_instance_id`.
*   **Lossless 24-Bit FLAC + Headroom Scaling Inside `ZIP_STORED`:**
    *   Reuse `archive_utils.validate_zip_member_safety()` with `zipfile.ZIP_STORED` (zero extra compression CPU since FLAC is already compressed; eliminates unhardened `tarfile` extraction risks).
    *   Validate `np.isfinite(audio).all()` before encoding on both sides. Scale every array with 1-LSB headroom (`scale = max(1.0, peak / 0.9999)`) so peaks stay strictly inside signed 24-bit PCM range (`[-1.0, 1.0 - 2^-23]`) while preserving `> 0 dBFS` peaks for `compute_linked_gain(ceiling=0.966)`. Encode via `soundfile.write(..., format="FLAC", subtype="PCM_24", compression_level=0.125)` (with graceful fallback omitting `compression_level` on older `libsndfile`).
    *   Archive members: `input_<nonce>.zip` holds `input.flac` + `input_meta.json` (`~35–45 MB` for a 5-min song); `stems_<nonce>.zip` holds `{drums,bass,guitar,piano,vocals,other}.flac` + `scales.json` + `telemetry.json` (including `pipeline_fingerprint`, `models_used`, `residual_policy`, `alignment_lag_samples`, `stage_*`, `harmonic_bed_snr_db`, `warnings`, `colab_gpu_name`, `colab_infer_sec`; `~280–360 MB` for 6 stems, `~315–405 MB` round-trip vs `~741 MB` float32 WAV — `~45–57%` transfer reduction).
*   **Polling, Quota Guard, Cache Clearing & TTL Janitor:**
    *   Active job polling reads `slot_0/status.json` at `4s ± 20%` jitter with exponential backoff on HTTP 429/5xx. Idle heartbeat check runs only when the Cloud Accelerator UI/ImportModal is open (every 15s) or once pre-dispatch (zero background polling when idle).
    *   Pre-flight checks `about.get(fields="storageQuota")`: require `>= 3 GiB` free when Colab reports uncached models, `>= 1 GiB` when models are cached; otherwise trip `CloudCircuitBreaker(reason="quota_full", self_healing=False)`.
    *   `Limpar espaço na nuvem (~2,5 GB)` calls `files.delete()` on all populated `cache_file_ids` (all MaestroVS-owned under `drive.file`, works with Colab closed), recreates empty placeholders on next provision, and returns reclaimed bytes.
    *   `sweep_expired_slots()` runs in a background thread from `server.py:_on_startup()` (never inside pure-filesystem `job_queue.startup_cleanup()`), on Google reconnect, and at Colab worker startup, permanently deleting any orphaned `input_*.zip` / `stems_*.zip` older than TTL (20 min) and resetting expired leases.

### 5. Phase-Aware Adaptive Hedged Racing & `PlaybackGuardController` Isolation (`separation/racing_backend.py`)

```text
separate(request, progress_cb, cancel_event, process_cb, local_sub_stage_cb, job_meta_cb)
   │
   ├── local device == "cuda" OR engine in (FAST_DSP, NONE)
   │     OR MAESTRO_DISABLE_CLOUD_COLAB=1 OR cloud disconnected/tripped
   │     OR heartbeat missing / stale (>90s) / gpu_available=False / fingerprint mismatch
   │     └──► LocalBackend only (zero wasted Drive uploads!)
   │
   └── Warm compatible Colab GPU heartbeat present:
         ├── Start Remote Leg (acquire slot_0 -> files.create data plane -> upload input.zip -> poll status.json)
         │
         ├── PhaseAwareHedgePolicy (Dead-Man's Switch):
         │     • Suppress local CPU while remote shows forward progress (upload/download
         │       byte advancement or status.json updated_at_utc age <= 45s).
         │     • On remote stall (>45s without progress) or remote error:
         │         - If item-specific CUDA_OOM AND request.has_queued_peers() AND breaker closed:
         │             propagate ResourceLimitSeparationError -> JobQueueManager tail-requeues
         │             with retry_hint={"force_local": True} (prevents 15-min CPU head-of-line block!)
         │         - Else if live audio / Show Mode lease active:
         │             wait for playback pause before spawning local fallback subprocess
         │         - Else: collapse Δt -> 0 and start Local Leg immediately.
         │
         ├── Local Leg (if woken):
         │     • Protected by local_neural_semaphore(1), local_cancel, and local_sub_stage_cb
         │       bound strictly to PlaybackGuardController.
         │     • If local ML packages absent -> remote-only (fail deterministically if cloud fails).
         │
         └── Winner Arbitration (winner_lock):
               1. Validate winner (6 canonical stems, np.isfinite, exact target_samples,
                  matching pipeline_fingerprint). Invalid output treats leg as failed.
               2. Set winner_decided = True; cancel loser's child cancel event.
               3. Local loser: _terminate_process_group() + process_cb(None).
               4. Remote loser: mark slot_0 draining + cancel_requested=true + async files.delete().
```

*   **Process-Wide Runtime Singleton (`CloudRuntimeRegistry`):** Holds the single `GoogleAuthService`, `HttpxDriveTransport`, `ColabDriveSeparationBackend`, `CloudCircuitBreaker`, and `PhaseAwareHedgePolicy` per FastAPI process so circuit-breaker state and heartbeat cache persist across jobs.
*   **Fixing `PlaybackGuardController` & `paused_for_audio`:** `PlaybackGuardController.update_worker_sub_stage()` is invoked strictly by `local_sub_stage_cb` (never by remote milestones `uploading_cloud`, `separating_cloud`, `downloading_cloud`). `JobQueueManager` recomputes `job.paused_for_audio = local_paused and not remote_actively_advancing` centrally whenever *either* `local_paused` or `remote_actively_advancing` changes.
*   **Electron Unified Shutdown (`electron/main.js`):** Remove premature `engineProc.kill()` from `window-all-closed`. In `before-quit`, guard with `shutdownCompleted` (independent of `mainWindow` state): run `maestro:flushState` (500 ms timeout if `mainWindow && !mainWindow.isDestroyed()`), then `POST ${ENGINE_URL}/api/shutdown` with `X-Maestro-Local-Token` (1.5s client timeout vs 1.2s server cancel budget), then `engineProc.kill()`, then `app.quit()`.

### 6. Batch Single-Song Import, Atomic Requeue & 3-Class Fault Taxonomy (`job_queue.py`, `server.py`)

*   **Capacity, Disk Preflight & Header Validation:** Raise `DEFAULT_MAX_QUEUE_DEPTH` to `50` (`MAESTRO_MAX_QUEUE_DEPTH`) and `MAX_TERMINAL_HISTORY` to `100`. `POST /api/projects/batch-preflight` evaluates `available_slots = max_queue_depth - active_count` and `required_disk_bytes = total_bytes + (file_count * 700 MiB)` against `shutil.disk_usage(PROJECTS_BASE_DIR).free`, returning `HTTP 200` with `{ok, available_slots, required_disk_bytes, free_disk_bytes, reason}`. `POST /api/projects/upload` validates headers before enqueueing (`soundfile.info` -> `ffprobe` -> `ffmpeg -v error -i <file> -f null -t 0.1 -` -> skip probe only if neither binary exists), returning `HTTP 400` on corrupt/unreadable audio (`duration <= 0` or `channels == 0`).
*   **Attempt vs. Terminal Cleanup & Failed-Upload Retention Cap:**
    *   `attempt_cleanup_cb`: deletes partial `projects/<project_id>` for `kind == "import"` only, and deletes only `projects/<project_id>/staging/resep_*` for `kind == "reseparate"` (never touching saved `project.json` or existing tracks).
    *   `terminal_cleanup_cb` (with `cleanup_cb` preserved as backward-compatible alias in `enqueue()`): deletes `.queue_uploads/<job_id>` immediately on `completed` and `cancelled`. On final `failed` (when `can_retry = True` for `kind == "import"`), retains `.queue_uploads/<job_id>` and stores the `_QueuedTask` in `_retryable_tasks` up to **`MAX_FAILED_UPLOAD_RETAIN_COUNT = 5`** and **`MAX_FAILED_UPLOAD_RETAIN_BYTES = 1 GiB`** (oldest-first LRU eviction running `terminal_cleanup_cb` and flipping `can_retry = False`). All three terminal-removal paths (`delete_job()`, `clear_finished()`, and `_prune_terminal_locked()`) invoke `terminal_cleanup_cb` and pop `_retryable_tasks`.
*   **Atomic Tail-Requeue & Manual Retry:** Under `self._lock`, retryable failures with `attempt < max_attempts` run `attempt_cleanup_cb`, increment `attempt`, record `last_error`, append to the tail of `self._lanes[lane]`, and set `status = "queued"` atomically (never flashing `failed`). Single-item retry cooldown (`5.0s`) uses a `next_eligible_mono` timestamp checked in `_worker_loop` via `Condition.wait(timeout=...)` so `cancel_job()`, `stop()`, and newly enqueued songs wake immediately. Manual `POST /api/jobs/{job_id}/retry` mints a **new `job_id`** (eliminating any `maestro_notified_job_ids_v1` collision), re-enqueues the retained upload, and deletes the superseded failed entry.
*   **Exception Classification Table:**
    1.  *Deterministic (0 retries -> terminal `failed`, `can_retry = False` for corrupt/unsupported):* `SeparationCancelledError`, `PermanentSeparationError`, `LibsndfileError`, `OSError(ENOSPC)`, `BackendUnavailableError` (when no other backend exists).
    2.  *Resource Limit (`ResourceLimitSeparationError`, `SeparationOOMError` / `torch.cuda.OutOfMemoryError`):* tail-requeue with `retry_hint = {"force_local": True}` when local ML is installed; deterministic terminal `failed` if local ML is absent.
    3.  *Transient Retryable (`RetryableSeparationError`, `httpx.TimeoutException`, `ModelDownloadError`, unexpected worker exit):* atomic tail-requeue up to `max_attempts` (default `3`, max `5`).
    4.  *Systemic Cloud (`SystemicCloudError`):* trips `CloudCircuitBreaker` without incrementing item `attempt`. Non-self-healing faults (`quota_full`, `reauth_required`, `version_mismatch`) keep the breaker open until user action (clear cache / reconnect / update notebook); transient 429/5xx faults open for `120s` half-open recovery. If local ML is absent when the breaker trips, fail deterministically instead of looping.

### 7. HTTP API Contracts, Telemetry & Frontend Surfaces

| Route | Method | Auth/Guard | Request | Response (`200`) & Error Codes |
| :--- | :--- | :--- | :--- | :--- |
| `/api/projects/batch-preflight` | `POST` | Loopback | `{file_count, total_bytes, separation_engine}` | `{ok, available_slots, required_disk_bytes, free_disk_bytes, reason?}` |
| `/api/projects/upload` | `POST` | Existing | Multipart (`file`, `title`, `config_json`, optional `batch_id`, `max_attempts=3`) | `{job_id, project_id, job}`; `400` corrupt/unsupported, `413` >500 MB, `429` queue full |
| `/api/jobs/cancel-all` | `POST` | Existing | Optional JSON `{batch_id?}` | `{cancelled_ids: string[], count: number}` |
| `/api/jobs/{job_id}/retry` | `POST` | Existing | None | `{job_id, project_id, job}` (new `job_id`); `404` missing, `409` not failed/busy, `410` upload evicted |
| `/api/cloud/google/auth-url` | `POST` | Local Token | None | `{auth_url}`; `503` OAuth client unconfigured |
| `/api/cloud/google/callback` | `GET` | Loopback + `state` | Query `?code=&state=` | `200` PT-BR HTML confirmation; `400` invalid/expired `state` |
| `/api/cloud/google/status` | `GET` | Local Token | None | `CloudHealthInfo` JSON (`configured`, `connected`, `email`, `worker_status`, `colab_gpu_name`, `cache_size_bytes`, `circuit_open_reason`, `headless_token_warning`) |
| `/api/cloud/google/disconnect` | `POST` | Local Token | None | `{disconnected: true}` |
| `/api/cloud/google/clear-cache` | `POST` | Local Token | None | `{deleted_count, reclaimed_bytes}` |
| `/api/cloud/google/notebook-url` | `GET` | Local Token | None | `{url, pipeline_fingerprint, protocol_version}` |
| `/api/shutdown` | `POST` | Local Token | None | `{cancelled_jobs: number}` (completes within 1.2s budget) |

*   **Schema Preservation:** `ProjectMap.schema_version = 5` and `ProcessingTelemetry` schema stay unchanged (`backend_id = "colab_gpu"`, `device = "colab_<gpu>"`, and `stage_timings_sec` keys `drive_upload`, `colab_queue_wait`, `colab_infer`, `drive_download`; race/loser/retry/cleanup diagnostics go strictly to structured FastAPI logs keyed by `(job_id, attempt, job_nonce)`).
*   **Additive `JobProgress` & `HealthInfo` Fields:** `JobProgress` adds optional `batch_id`, `attempt`, `max_attempts`, `last_error`, `execution_mode` (`"local"|"cloud"|"racing"`), `cloud_notice`, `can_retry`. `HealthInfo` adds optional `cloud: CloudHealthInfo`, `queue_depth`, `max_queue_depth`.
*   **Frontend Surfaces & De-Jargon Rules:**
    *   `TopTransportBar.tsx`: Add a Cloud Accelerator button/status pill accessible in both Studio Mode and Show Mode opening a dedicated Cloud Accelerator modal (`<CloudSettingsCard />`), leaving Show-only `StageSettingsModal.tsx` focused strictly on audio routing and MIDI pedals.
    *   `ImportModal.tsx` (both welcome `canClose={false}` and modal `canClose={true}` mount sites in `App.tsx`) & Reseparate modal (`App.tsx`): Rename Tab 1 to `Música(s) completa(s)`; allow `multiple` file selection/drop; ignore unsupported extensions with an inline count notice; hide single title input when `>= 2` files and display removable list with case-insensitive disambiguated filename-stem titles (`Song`, `Song (2)`) + multitrack disambiguation cue; warn when `VS já dividido` (the existing toggle for stereo files carrying Guide on one channel and Music on the other) applies to all batch files; stay open showing `Enviando X de N...` during sequential upload; unlock neural engines whenever local ML OR ready cloud accelerator is available (both in `ImportModal` and `App.tsx` Reseparate modal); mount `<CloudSettingsCard compact />`.
    *   `JobsPopover.tsx` & `BootScreen.tsx` (`EmptyWaitingWorkspace`): Execution badge (`Nuvem + Computador`, `Nuvem`, `Computador`), cloud sub-stages (`Enviando para a nuvem`, `Separando na nuvem`, `Baixando instrumentos`, `Recebendo resultado da nuvem`), non-blocking info `cloud_notice` banner, retry badge (`Nova tentativa (2 de 3) · aguardando no final da fila`), two-click inline confirmation `Cancelar fila` (never `window.confirm()`), `Tentar novamente` button when `item.can_retry`, and clarifying tooltip on `Limpar concluídas`.
    *   `uiLabels.ts` & `dejargon.test.ts`: Expand `FORBIDDEN_UI_TERMS` with `gpu`, `oauth`, `notebook`, `runtime`, `token`, `heartbeat`, `retry`, `requeue`, `re-enfileirar`; extend `dejargon.test.ts` to scan `return "..."` strings inside `uiLabels.ts` (`getFriendlyErrorMessage()`) and allow `"Google"`, `"Google Drive"`, and `"Google Colab"` strictly inside `CloudSettingsCard.tsx` onboarding/storage disclosure copy.

## Alternatives Considered

### Alternative A: Naïve Google Drive Folder Queue via `drive.mount` FUSE + `drive.file` Scope
*   **Pros:** Reuses POSIX file writes (`open`/`rename`) inside Colab without Drive REST API calls.
*   **Cons:** Under `drive.file`, MaestroVS cannot list, read, or delete files newly created by Colab's first-party FUSE client (`404` / invisible), breaking both stem downloads and `Limpar espaço na nuvem`; FUSE asynchronous write-back also violates causal ordering between large binary outputs and small JSON manifests.
*   **Reason for Rejection:** Technically unworkable under `drive.file`. Replaced by pure Drive REST API in Colab (`google.colab.auth` + `HttpxDriveTransport`), static MaestroVS-owned control/cache `fileId`s, and disposable per-job data files.

### Alternative B: Full `https://www.googleapis.com/auth/drive` Restricted OAuth Scope
*   **Pros:** Grants MaestroVS unrestricted Drive access without pre-allocating control or cache files.
*   **Cons:** Triggers Google OAuth Restricted Scope verification plus an annual paid CASA Tier 2 security audit ($500–$4,500+/year) above 100 users, or limits the app to Testing mode (100 allowlisted users and 7-day refresh token expiry).
*   **Reason for Rejection:** Rejected per ideation decision in [concepts_brief.md](../../concepts_brief.md): ongoing annual CASA Tier 2 compliance cost and 100-user Testing limits are incompatible with a free, distributed multi-user desktop app.

### Alternative C: Zero-OAuth Direct HTTP Quick Tunnel (`cloudflared` + Per-Session Bearer Token)
*   **Pros:** Avoids Google OAuth, Drive API rate limits, and Drive transfers by streaming FLAC directly over `httpx` to a Colab FastAPI worker.
*   **Cons:** Replaces persistent per-user "Conectar com Google" login with manually pasting a new pairing URL/token on every Colab session and depends on third-party tunnel uptime.
*   **Reason for Rejection:** Rejected per ideation decision in [concepts_brief.md](../../concepts_brief.md): persistent per-user Google account connection was prioritized over manual per-session tunnel strings.

### Alternative D: Always-On Strict `t=0` Blind Parallel Race or Pure Primary-Only Fallback
*   **Pros:** Always-on `t=0` avoids any wait if Colab drops mid-song; pure primary-only omits racing logic.
*   **Cons:** Always-on `t=0` consumes 100% local CPU and 4–8 GB RAM, drains battery, and increases fan noise on warm Colab batches where remote separation finishes inside the lease; pure primary-only without progress-lease hedging cannot recover rapidly from silent stalls.
*   **Reason for Rejection:** Rejected per ideation decision in [concepts_brief.md](../../concepts_brief.md): replaced by Phase-Aware Adaptive Hedged Racing.

### Alternative E: Re-implementing Separation Stages Inside Colab Notebook Cells
*   **Pros:** Avoids packaging `maestro_engine` with `pyproject.toml`.
*   **Cons:** `LocalAudioSeparatorBackend` and `LocalDemucsBackend` depend on the `spec_utils.normalize` monkey-patch, 3-stage cross-correlation lag alignment, float64 residual subtraction, and 4th-order Butterworth splits; user-copied `.ipynb` cells diverge whenever `maestro_engine` updates.
*   **Reason for Rejection:** Rejected on technical grounds: recurring parity drift. Replaced by a ~30-line `.ipynb` bootstrapper installing the version-pinned `maestro_engine` package with fail-closed `pipeline_fingerprint` handshake.

### Alternative F: Raw 32-Bit Float WAV Transport or 16-Bit FLAC Transport Over Drive
*   **Pros:** Raw WAV skips FLAC encoding; 16-bit full-scale normalized FLAC cuts `stems_<nonce>.zip` to ~110–150 MB (`>= 96 dB` SNR).
*   **Cons:** Raw WAV (~741 MB round-trip for a 5-min song) adds multi-minute transfer overhead on residential links; 16-bit FLAC raises the transport quantization floor from `-144 dBFS` to `-96 dBFS`.
*   **Reason for Rejection:** Raw WAV rejected on technical grounds (bandwidth bottleneck); 16-bit FLAC rejected during review triage (Issue 10 escalation) in favor of 24-bit FLAC with 1-LSB headroom scaling (`~315–405 MB` round-trip, `-144 dBFS` floor, `>= 120 dB` SNR).

### Alternative G: Pay-Per-Second Serverless GPU API (Modal / RunPod / Replicate)
*   **Pros:** Eliminates manual Colab tabs and idle timeouts.
*   **Cons:** Requires paid GPU billing and multi-tenant abuse/billing infrastructure.
*   **Reason for Rejection:** Rejected per ideation decision in [concepts_brief.md](../../concepts_brief.md): the feature specifically targets free cloud GPU execution using each user's own Google Colab account.

### Alternative H: Frontend-Owned Batch Retry Loop
*   **Pros:** Smaller backend change to `JobQueueManager`.
*   **Cons:** Reloading or closing the renderer drops pending retries and splits queue ownership away from `PlaybackGuardController` and `.queue_uploads` cleanup.
*   **Reason for Rejection:** Rejected on technical grounds: retry-to-back-of-queue must be owned atomically inside `JobQueueManager`.

### Alternative I: Splitting Batch Import + Retry Into a Separate Design Spec
*   **Pros:** Smaller initial review scope for offline batch import alone.
*   **Cons:** Splits shared contracts (`JobProgress`, `ImportModal`, `JobsPopover`, `uiLabels.ts`) across two design cycles.
*   **Reason for Rejection:** Rejected per ideation decision in [concepts_brief.md](../../concepts_brief.md): unified 4-phase design spec chosen with self-contained per-phase merges.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Security & Privacy:**
    *   OAuth2 PKCE (`S256`) + single-use 5-minute CSRF `state` nonce on FastAPI `GET /api/cloud/google/callback`; per-launch `X-Maestro-Local-Token` + `Sec-Fetch-Site` + loopback host guard on `/api/cloud/*` and `/api/shutdown`; `shell.openExternal` allowlist restricted to `accounts.google.com` and `colab.research.google.com`.
    *   Refresh tokens stored in OS keychain (`keyring`), with `0600` file fallback + explicit headless-Linux warning; zero tokens, Google emails, or Drive IDs persisted in `project.json`, `.maestroshow.zip`, or logs.
    *   All 9 cascade checkpoint artifacts verified against pinned `MODEL_SHA256` digests before `load_model()`.
*   **Performance, Latency & Quota:**
    *   24-bit FLAC inside `ZIP_STORED` reduces 5-min round-trip payloads from ~741 MB to ~315–405 MB (~45–57% reduction).
    *   Phase-Aware Hedged Racing avoids local CPU separation inference while remote progress advances and defers local fallback spawn during live audio playback.
    *   Disposable per-job data files destroyed via `files.delete()` leave zero Drive Trash and zero 30-day binary revisions; pre-flight quota check (`>= 3 GiB` uncached / `>= 1 GiB` cached) protects user Gmail/Drive accounts.
    *   Active polling limited to 1 `status.json` `fileId` at `4s ± 20%` jitter with exponential backoff on HTTP 429/5xx.
*   **Rollout, Backward Compatibility & Rollback:**
    *   `ProjectMap.schema_version = 5` and `ProcessingTelemetry` schema preserved unchanged; `separation_backends.py` stays as a compatibility shim; `POST /api/projects/upload` remains backward-compatible with single-file callers.
    *   **Instant Local-Only Rollback:** Disconnecting Google or setting `MAESTRO_DISABLE_CLOUD_COLAB=1` bypasses all cloud routing with no cloud network calls, OAuth checks, or background polling.

## Risks & Mitigations

| Risk | Impact | Mitigation |
| :--- | :--- | :--- |
| **Colab free-tier GPU exhaustion, 90-min idle disconnects, CAPTCHAs, or CPU-only runtime assignment** | Remote jobs stall or run slowly on Colab CPU. | Heartbeat reports `gpu_available: bool`; MaestroVS fails closed to local CPU on `gpu_available=False`, stale heartbeat (`> 90s`), or 45s progress stall. |
| **Multi-instance desktop or multi-tab Colab concurrency on one Google account** | Two desktops or two Colab tabs clobber `slot_0` or `worker_heartbeat.json`. | `job.json` records `client_instance_id` + `job_nonce` + `state: "draining"` quarantine; startup checks active leases before claiming `slot_0`; Colab checks `job_nonce` before commit. |
| **Google OAuth Brand Verification (>100 users) & shared GCP Drive QPS quota** | Unverified apps cap at 100 users; tight polling across many users triggers HTTP 429. | Complete Google Brand Verification (non-CASA) prior to >100-user distribution; allow dev `MAESTRO_GOOGLE_CLIENT_ID`/`SECRET` override; enforce `4s ± 20%` single-file polling + exponential backoff + 120s transient circuit breaker. |
| **User manually deletes/trashes `"MaestroVS (Nuvem)"` folder in Drive** | Cached `fileId`s return `404` or `trashed=true`. | On `404`/trashed control file, automatically re-provision `"MaestroVS (Nuvem)"` (`meta.json`, `slot_0`, 9 `cache/models/` placeholders), update `cloud_state.json`, and log recovery. |
| **Post-separation local CPU load during Show Mode playback** | After Colab returns stems, `librosa`/RubberBand/TTS stages run locally while audio plays. | Lower OS priority (`nice` / below-normal) on post-separation worker thread and document in CUJ 3 that heavy post-processing defers or yields during Show Mode playback. |
| **Headless Linux without Secret Service keyring** | Refresh token falls back to `0600` file on disk. | Surface explicit non-blocking security notice in `CloudSettingsCard` recommending an OS keyring daemon or disconnecting when not in use. |

## Additional Resources

*   Predecessor ideation brief: [concepts_brief.md](../../concepts_brief.md)
*   Prior separation & background queue specs: [sota_stem_separation_pipeline.md](./sota_stem_separation_pipeline.md), [background_processing_and_boot_screen.md](./background_processing_and_boot_screen.md)
*   Existing Colab PoC notebook reference: [colab_stem_reconstruction_poc.ipynb](../../notebooks/colab_stem_reconstruction_poc.ipynb)

## Future Improvements

*   **Lookahead Upload Pipelining:** Expand `meta.json`'s `slots` array from `K = 1` to `K = 3` so song `k+1` uploads while Colab separates song `k` and local post-processing finishes song `k-1`.
*   **Optional Disk-Persisted Batch Queue:** Persist queued batch metadata across backend restarts with explicit resume confirmation on boot.
*   **LAN / Self-Hosted GPU Adapter:** Add a `RemoteHttpSeparationBackend` behind `SeparationBackend` for users running a local CUDA desktop on their rehearsal LAN.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

All changes are organized in a single file inventory grouped across 4 sequential milestones (Phase 0 through Phase 3). Phases 0 and 1 merge with offline unit tests; Phase 2 merges with offline protocol/route tests plus the live `OQ1` REST smoke check; Phase 3 merges with frontend build/tests plus live E2E CPU-vs-Colab parity verification.

### Target Files to Create/Modify

#### Phase 0 — Modular Separation Package, Pinned Spec & Racing Decorator (Offline)

##### 1. `engine/pyproject.toml` (Create) & `engine/maestro_engine/__init__.py` (Modify)
*   **Type / Scope**: Python Package Configuration & Version Source
*   **Proposed Changes**: Create `engine/pyproject.toml` using `setuptools.build_meta`, `requires-python = ">=3.10"`, `version = "1.1.0"` (synced with `maestro_engine/__init__.py` and `server.py`), package discovery for `maestro_engine*`, and `[project.optional-dependencies] colab = ["soundfile>=0.12.1", "httpx>=0.27.0", "pydantic>=2.9.0", "scipy>=1.13.0", "librosa>=0.10.2"]` (excluding `torch` to preserve Colab CUDA). Update `maestro_engine/__init__.py` `__version__` from `"1.0.0"` to `"1.1.0"`.

##### 2. `engine/scripts/pin_model_sha256.py` (Create) & `engine/maestro_engine/show_backup.py` (Modify)
*   **Type / Scope**: Shared Hashing Utility & Digest-Pinning Script
*   **Proposed Changes**: Extract streaming `_sha256_file()` from `show_backup.py:47-55` into `maestro_engine/separation/spec.py` (`compute_file_sha256`) and import it in `show_backup.py`. Add `engine/scripts/pin_model_sha256.py` to compute and verify SHA-256 digests for all 9 `BS_ROFORMER_CASCADE` artifacts from a verified local `models_dir` and print the exact `MODEL_SHA256` mapping pinned to the tested `audio-separator` release.

##### 3. `engine/maestro_engine/separation/__init__.py` (Create)
*   **Type / Scope**: Python Package Entrypoint
*   **Proposed Changes**: Define the package's public import surface re-exporting `SeparationBackend`, `SeparationRequest`, `SeparationResult`, `BackendCapabilities`, all separation error classes (`SeparationError`, `BackendUnavailableError`, `ModelDownloadError`, `SeparationCancelledError`, `SeparationOOMError`, `RetryableSeparationError`, `PermanentSeparationError`, `ResourceLimitSeparationError`, `SystemicCloudError`), `select_backend`, `CloudRuntimeRegistry`, `RacingSeparationBackend`, `PhaseAwareHedgePolicy`, `MODEL_SHA256`, `PIPELINE_FINGERPRINT`, and `compute_file_sha256`.

##### 4. `engine/maestro_engine/separation/spec.py` (Create)
*   **Type / Scope**: Python Module (Single Source of Truth)
*   **Proposed Changes**:
    *   Centralize engine/stage manifests (`BS_ROFORMER_CASCADE`, `BS_ROFORMER_SW`, `HTDEMUCS_6S`, `HTDEMUCS`), all **9** required cascade artifact filenames (2 Resurrection, 5 HTDemucs-FT, 2 BS-Roformer-SW), `LAG_CONFIDENCE_THRESHOLD = 0.7`, `MAX_LAG_SAMPLES = 2048`, 4-stem Butterworth cutoffs (`180–1400 Hz`, `1400–4800 Hz`), `PROTOCOL_VERSION = 1`, `MODEL_SHA256`, `compute_file_sha256()`, `verify_model_sha256()`, and `PIPELINE_FINGERPRINT` (SHA-256 truncated to 16 hex chars).
    *   Own the full separation exception hierarchy (including `RetryableSeparationError`, `PermanentSeparationError`, `ResourceLimitSeparationError`, `SystemicCloudError`) and backward-compatible `SeparationRequest` / `SeparationResult` dataclasses (adding optional `job_id`, `attempt`, `retry_hint`, `has_queued_peers` on `SeparationRequest` and `pipeline_fingerprint`, `colab_gpu_name`, `colab_worker_version`, `stage_timings_sec`, `race_log_meta` on `SeparationResult`).

##### 5. `engine/maestro_engine/separation/local_backend.py` (Create)
*   **Type / Scope**: Python Module (Local Separation Backends)
*   **Proposed Changes**: Move `LocalAudioSeparatorBackend`, `LocalDemucsBackend`, `LocalFastDspBackend`, process-group helpers (`suspend_process_group`, `resume_process_group`, `_terminate_process_group`), `prefetch_model_if_needed`, and capability detection from `separation_backends.py`. Update subprocess `PYTHONPATH` computation in `prefetch_model_if_needed` and `_run_audio_separator_stage` from `Path(__file__).resolve().parent.parent` to `Path(__file__).resolve().parent.parent.parent` (preserving existing `PYTHONPATH` entries). Add `local_neural_semaphore = threading.Semaphore(1)` around local neural execution and wire `verify_model_sha256()` into `is_model_file_valid()` (evicting corrupt files with a structured `model_cache_corrupt` log).

##### 6. `engine/maestro_engine/separation_worker.py` (Modify)
*   **Type / Scope**: Python Subprocess Worker
*   **Proposed Changes**: Update exception handling (`:165-171`) to catch `torch.cuda.OutOfMemoryError` (or `RuntimeError` containing `"out of memory"`) alongside `MemoryError` and emit `{"event": "error", "code": "oom", ...}` so `_run_audio_separator_stage()` raises `SeparationOOMError` on CUDA OOM.

##### 7. `engine/maestro_engine/separation/racing_backend.py` (Create)
*   **Type / Scope**: Python Module (Adaptive Hedged Racing Decorator & Runtime Registry)
*   **Proposed Changes**:
    *   Implement `CloudRuntimeRegistry` (process-wide singleton holding registered optional remote backend, circuit breaker, and hedge policy; defaults to `remote_backend = None` in Phase 0).
    *   Implement `PhaseAwareHedgePolicy` (fail-closed local-only when heartbeat is missing, stale `> 90s`, `gpu_available=False`, or fingerprint-mismatched; suppress local CPU while remote bytes/status advance within `45s` stall window; defer local fallback spawn while live audio/Show Mode playback is active).
    *   Implement `RacingSeparationBackend` conforming to `SeparationBackend` with guarded optional `local_sub_stage_cb` and `job_meta_cb` parameters, child `local_cancel`/`remote_cancel` fan-out, `has_queued_peers` check propagating item-specific remote `CUDA_OOM` (`ResourceLimitSeparationError`) when peers are queued and breaker is closed, structural winner validation (`_validate_separation_result`: 6 canonical stems, `np.isfinite`, exact `target_samples`, matching `pipeline_fingerprint`) under `winner_lock` prior to cancelling the loser, monotonic `progress_cb` arbitration, single-leg fallback when local ML packages are absent, and local CUDA bypass.

##### 8. `engine/maestro_engine/separation_backends.py` (Modify)
*   **Type / Scope**: Python External Backward-Compatibility Shim
*   **Proposed Changes**: Replace the single-file implementation with a thin re-export shim forwarding all public symbols from `maestro_engine.separation.*`. `select_backend(engine)` checks `CloudRuntimeRegistry` and wraps neural engines in `RacingSeparationBackend` only when a remote backend is registered and `MAESTRO_DISABLE_CLOUD_COLAB != "1"`, returning `LocalFastDspBackend` directly for `FAST_DSP`.

##### 9. `engine/tests/test_separation_pipeline.py` (Modify) & `engine/tests/test_racing_backend.py` (Create)
*   **Type / Scope**: Pytest Offline Unit Tests (Fake Clocks & Fake Backends)
*   **Proposed Changes**:
    *   Update `engine/tests/test_separation_pipeline.py` monkeypatches (`:424-751`) to target `maestro_engine.separation.local_backend` (and patch `MODEL_SHA256 = {}` inside `test_multishard_htdemucs_ft_cache_validation` for synthetic `b"x" * 32` fixtures); also update `engine/tests/test_job_queue.py:182-190` patch targets in Phase 0.
    *   Create `engine/tests/test_racing_backend.py` testing: missing/stale/CPU-only/mismatched heartbeat skips remote upload completely; warm progress lease suppresses local CPU until `45s` stall; live playback defers local fallback spawn; `has_queued_peers=True` propagates item-specific `CUDA_OOM` for tail-requeue; winner validation rejects non-finite/wrong-length/wrong-fingerprint outputs without cancelling the surviving leg; remote progress never calls `local_sub_stage_cb`; local `SIGSTOP` loser is terminated and unregistered; local `BackendUnavailableError` falls back to remote-only; local CUDA bypasses remote.

#### Phase 1 — Complete Multi-File Single-Song Batch Import & Backend End-of-Queue Retry (Offline)

##### 10. `engine/maestro_engine/models.py` (Modify)
*   **Type / Scope**: Pydantic Data Contracts (`schema_version = 5` & `ProcessingTelemetry` Schema Unchanged)
*   **Proposed Changes**: Add optional fields to `JobProgress` (`batch_id`, `attempt`, `max_attempts`, `last_error`, `execution_mode`, `cloud_notice`, `can_retry`). Add `BatchPreflightRequest`, `BatchPreflightResponse`, and `CloudHealthInfo` models. Keep `ProjectMap.schema_version = 5` and `ProcessingTelemetry` fields unchanged.

##### 11. `engine/maestro_engine/job_queue.py` (Modify)
*   **Type / Scope**: Python Queue & Playback Guard Service
*   **Proposed Changes**:
    *   Import directly from `maestro_engine.separation`. Raise `DEFAULT_MAX_QUEUE_DEPTH` to `50` (`MAESTRO_MAX_QUEUE_DEPTH`) and `MAX_TERMINAL_HISTORY` to `100`.
    *   Split `_QueuedTask` cleanup into `attempt_cleanup_cb` and `terminal_cleanup_cb` (keeping `cleanup_cb` as a backward-compatible alias in `enqueue()`). Retain failed `import` uploads in `_retryable_tasks` up to `MAX_FAILED_UPLOAD_RETAIN_COUNT = 5` and `MAX_FAILED_UPLOAD_RETAIN_BYTES = 1 GiB` (oldest-first LRU eviction calling `terminal_cleanup_cb` and setting `can_retry = False`); invoke `terminal_cleanup_cb` + pop `_retryable_tasks` inside `delete_job()`, `clear_finished()`, and `_prune_terminal_locked()`.
    *   Support backward-compatible 3-arg and extended runners via `inspect.signature` dispatch passing `local_sub_stage_cb`, `job_meta_cb`, `retry_hint`, and `has_queued_peers`.
    *   Implement atomic `running -> queued` tail-requeue under `self._lock` with non-blocking 5s single-item cooldown (`next_eligible_mono` + `Condition.wait(timeout=...)`) and the 3-class fault classification mapping (`SeparationCancelledError`/`PermanentSeparationError`/`LibsndfileError`/`ENOSPC` -> 0 retries; `ResourceLimitSeparationError`/`SeparationOOMError` -> `retry_hint={"force_local": True}` if local ML available else terminal `failed`; `RetryableSeparationError` -> tail-requeue up to `max_attempts`; `SystemicCloudError` -> circuit breaker without incrementing `attempt`).
    *   Decouple `PlaybackGuardController` sub-stage updates strictly to `local_sub_stage_cb` and recompute `paused_for_audio = local_paused and not remote_actively_advancing` centrally on both transitions.
    *   Add `cancel_all(batch_id: Optional[str] = None)`, `retry_job(job_id: str)` (minting a fresh `job_id` and removing the old failed card), and `get_capacity_snapshot()`.

##### 12. `engine/maestro_engine/separator.py` & `engine/maestro_engine/pipeline.py` (Modify)
*   **Type / Scope**: Python Separation Facade & Pipeline
*   **Proposed Changes**: Import directly from `maestro_engine.separation`. Thread optional `local_sub_stage_cb`, `job_meta_cb`, `job_id`, `attempt`, `retry_hint`, and `has_queued_peers` through `run_full_pipeline()`, `reseparate_project()`, and `separate_stems_with_result()` with guarded forwarding for 3-arg test mocks. Update `_required_free_disk_bytes()` to skip the local 4.0 GiB uncached-model gate when running remote-only without local ML packages. Record `backend_id`, `device`, and remote `stage_timings_sec` keys on `ProcessingTelemetry`, logging `race_log_meta` to structured logs.

##### 13. `engine/maestro_engine/server.py` (Modify — Phase 1 Batch Routes)
*   **Type / Scope**: FastAPI Batch Import & Queue HTTP Routes
*   **Proposed Changes**:
    *   Extend `POST /api/projects/upload` with optional `batch_id` and `max_attempts` (default `3`, max `5`); run header-only validation (`soundfile.info` -> `ffprobe` -> `ffmpeg -v error -i <file> -f null -t 0.1 -` -> skip if neither binary exists), returning `HTTP 400` on corrupt audio; wire `attempt_cleanup_cb` (`projects/<project_id>` for `import`; `staging/resep_*` for `reseparate`) and `terminal_cleanup_cb` (`.queue_uploads/<job_id>`).
    *   Add `POST /api/projects/batch-preflight` (`required_disk_bytes = total_bytes + file_count * 700 MiB`), `POST /api/jobs/cancel-all`, and `POST /api/jobs/{job_id}/retry` (`404`/`409`/`410`).
    *   Add `queue_depth` and `max_queue_depth` to `GET /api/health`.

##### 14. `engine/tests/test_job_queue.py` & `engine/tests/test_pipeline.py` (Modify)
*   **Type / Scope**: Pytest Queue, Route & Pipeline Tests (Offline)
*   **Proposed Changes**: In `test_job_queue.py`, test atomic `running -> queued` tail-requeue, `.queue_uploads` preservation and LRU eviction (`5 / 1 GiB`) + cleanup on `delete_job`/`clear_finished`/`_prune_terminal_locked`, `reseparate` partial-staging cleanup safety, immediate failure without retry on deterministic faults, `CUDA_OOM` `force_local` mutation, non-blocking 5s cooldown, `cancel_all()`, `retry_job()` minting a new `job_id`, `PlaybackGuardController` isolation + dual-trigger `paused_for_audio`, and FastAPI `TestClient` tests for `batch-preflight`, corrupt audio `HTTP 400`, `cancel-all`, and `retry`. In `test_pipeline.py`, test remote-only disk-check bypass and `stage_timings_sec` propagation.

##### 15. `frontend/src/types.ts`, `frontend/src/api.ts`, `frontend/src/utils/jobHelpers.ts`, & `frontend/src/hooks/useBackgroundJobs.ts` (Modify — Phase 1 Batch Contracts)
*   **Type / Scope**: TypeScript Queue Contracts & React Queue Hook
*   **Proposed Changes**: Add optional `JobProgress` batch/retry/cloud fields and `HealthInfo` `queue_depth`/`max_queue_depth` in `types.ts`. Add `preflightBatchImport()`, `cancelAllJobs()`, `retryJob()`, and optional `batchId`/`maxAttempts` on `uploadSongProject()` in `api.ts`. Share `MAX_NOTIFIED_JOB_IDS = 150` across both `jobHelpers.ts` (`pruneNotifiedIds`) and `useBackgroundJobs.ts:25` (`saveNotifiedSet`). Add `cancelAll()` and `retry(jobId)` actions on `useBackgroundJobs`.

##### 16. `frontend/src/components/ImportModal.tsx`, `JobsPopover.tsx`, `BootScreen.tsx`, `App.tsx`, `styles/studio.css`, & `frontend/src/__tests__/{jobHelpers.test.ts,batchImport.test.ts}` (Modify / Create — Phase 1 Batch UI)
*   **Type / Scope**: React Batch Import UI, Queue Controls & Node Vitest Suite
*   **Proposed Changes**:
    *   `ImportModal.tsx`: Rename Tab 1 to `Música(s) completa(s)`; accept `multiple` files + multi-drop (filtering unsupported extensions with an inline ignored count); when `selectedFiles.length >= 2`, hide single title field and render compact removable file list with case-insensitive disambiguated filename-stem titles (`Song`, `Song (2)`) + multitrack disambiguation cue; warn when `VS já dividido` applies to all batch files; call `preflightBatchImport()`, keep modal open showing `Enviando X de N...` during sequential upload (retaining failed/unsubmitted files inline on partial failure), and wire `onSubmitBatch` at both `<ImportModal>` mount sites in `App.tsx` (`:4073` and `:4675`).
    *   `JobsPopover.tsx` & `BootScreen.tsx` (`EmptyWaitingWorkspace`): Display retry badge (`Nova tentativa (2 de 3) · aguardando no final da fila`), two-click inline confirmation `Cancelar fila` (avoiding `window.confirm()`), `Tentar novamente` button when `item.can_retry`, and clarifying tooltip on `Limpar concluídas` (`Limpa apenas a lista de atividades; suas músicas salvas não são apagadas`). Style batch list and retry badges in `studio.css`.
    *   `jobHelpers.test.ts` & `batchImport.test.ts`: Test atomic requeue notification safety, `MAX_NOTIFIED_JOB_IDS = 150`, pure batch filename-stem disambiguation helpers, and static markup via `react-dom/server` `renderToStaticMarkup(React.createElement(...))` (zero new npm dependencies; runs cleanly under existing Node Vitest and `tsc -b`).

#### Phase 2 — Google OAuth (`drive.file`), Live REST Smoke Check, Disposable Data Plane & Electron Shutdown

##### 17. `engine/requirements.txt` (Modify)
*   **Type / Scope**: Python Dependency Manifest
*   **Proposed Changes**: Add `keyring>=25.0.0` (reuse existing `httpx>=0.27.0` and `soundfile>=0.12.1`; no `cryptography` or `google-api-python-client`).

##### 18. `engine/maestro_engine/separation/google_auth.py` (Create)
*   **Type / Scope**: Python OAuth2 PKCE & Keychain Service
*   **Proposed Changes**: Implement `GoogleAuthService` using `httpx`: RFC 8252 PKCE (`S256`) targeting FastAPI `http://127.0.0.1:<port>/api/cloud/google/callback`, single-use 5-minute CSRF `state` registry (single-flight replacement on repeat clicks), `MAESTRO_GOOGLE_CLIENT_ID` / `MAESTRO_GOOGLE_CLIENT_SECRET` resolution, serialized access-token refresh under `threading.Lock`, `invalid_grant -> reauth_required`, OS keychain (`keyring`) with `0600` file fallback + `headless_token_warning: bool`, and `~/.maestro_vs/cloud_state.json` (including persistent `client_instance_id`).

##### 19. `engine/maestro_engine/separation/colab_protocol.py` (Create)
*   **Type / Scope**: Python Pure Protocol & Codec Module (Zero Network Imports)
*   **Proposed Changes**: Define versioned dataclasses/JSON serializers for `DriveRootMeta` (`meta.json`), `WorkerHeartbeat` (`warming_up|idle|busy`, `gpu_available`), `SlotJobManifest` (`state: idle|pending|draining`, `client_instance_id`, `input_file_id`, `stems_file_id`), and `SlotStatusManifest` (`pipeline_fingerprint`). Implement 24-bit FLAC (`subtype="PCM_24"`, `compression_level=0.125` with fallback) + 1-LSB headroom peak scaling (`scale = max(1.0, peak / 0.9999)`) + `np.isfinite` guard bundled in `ZIP_STORED` validated via `archive_utils.validate_zip_member_safety()`, with SHA-256 and `job_nonce` fencing checks.

##### 20. `engine/maestro_engine/separation/drive_transport.py` (Create)
*   **Type / Scope**: Python Drive v3 REST Adapter (`httpx`) & Test Double
*   **Proposed Changes**: Define `DriveTransport` protocol (`ensure_workspace_layout`, `read_json`, `write_json_in_place`, `create_binary_file`, `upload_file_in_place`, `download_file`, `delete_file_permanent`, `purge_old_revisions`, `get_storage_quota`, `list_queue_orphans`, `stat_file`) with `HttpxDriveTransport` (resumable uploads/downloads, HTTP 429/5xx exponential backoff with jitter, auto-reprovision on `404`/trashed root folder, strict `files.delete()` bypass-Trash) and `LocalFakeDriveTransport` (offline test double).

##### 21. `engine/maestro_engine/separation/colab_backend.py` (Create)
*   **Type / Scope**: Python Remote Separation Backend, Circuit Breaker & Janitor
*   **Proposed Changes**: Implement `ColabDriveSeparationBackend`, `CloudCircuitBreaker` (non-self-healing open on `quota_full`, `reauth_required`, `version_mismatch` until user action; 120s half-open on 3 consecutive HTTP 429/5xx), pre-flight Drive quota check (`>= 3 GiB` uncached / `>= 1 GiB` cached), heartbeat reader (`TTL = 90s`, fail-closed `(protocol_version, pipeline_fingerprint, gpu_available)`), `slot_0` lease + `draining` quarantine fencing, `4s ± 20%` `status.json` polling, async `files.delete()` reclamation queue for `input_<nonce>.zip` / `stems_<nonce>.zip`, `clear_model_cache()` calling `files.delete()` on all 9 `cache_file_ids`, and `sweep_expired_slots()` TTL orphan janitor.

##### 22. `engine/maestro_engine/server.py` (Modify — Phase 2 Cloud Routes, Local Token Guard & Startup Janitor)
*   **Type / Scope**: FastAPI Cloud Auth, Shutdown & Startup Wiring
*   **Proposed Changes**: Add the `require_local_token` dependency (`request.client.host in {"127.0.0.1", "::1", "testclient"}`, `X-Maestro-Local-Token`, `Sec-Fetch-Site`/loopback `Origin` check); wire all `/api/cloud/google/*` routes (`auth-url`, `callback`, `status`, `disconnect`, `clear-cache`, `notebook-url`), `POST /api/shutdown` (1.2s cancel + remote `cancel_requested` budget), additive `cloud` field on `GET /api/health`, `CloudRuntimeRegistry` initialization, and background `sweep_expired_slots()` call inside `_on_startup()`.

##### 23. `electron/main.js` & `electron/preload.js` (Modify)
*   **Type / Scope**: Electron Desktop Shell & IPC Bridge
*   **Proposed Changes**: Generate per-launch `MAESTRO_LOCAL_TOKEN` in `main.js`, pass it to `engineProc` env, and expose `getLocalToken()` + `openExternal(url)` (allowlisting only `https://accounts.google.com/` and `https://colab.research.google.com/`) via `preload.js`. Remove premature `engineProc.kill()` from `window-all-closed` (`:333-341`); unify teardown in `before-quit` guarded by `shutdownCompleted` (run 500 ms `maestro:flushState` if `mainWindow` is alive -> `POST ${ENGINE_URL}/api/shutdown` with `X-Maestro-Local-Token` and 1.5s timeout -> `engineProc.kill()` -> `app.quit()`).

##### 24. `engine/tests/test_colab_protocol_and_backend.py` (Create)
*   **Type / Scope**: Pytest Protocol, Codec, Auth & Route Suite (Offline)
*   **Proposed Changes**: Verify 24-bit FLAC + headroom scaling (`>= 120 dB` SNR on fixtures `>= -20 dBFS`, `> 0 dBFS` `compute_linked_gain` parity, `np.isfinite` rejection), `archive_utils` zip-traversal rejection, SHA-256 tamper rejection, `job_nonce` & `client_instance_id` quarantine fencing, fail-closed `pipeline_fingerprint`/`gpu_available=False` rejection, `< 3 GiB` / `< 1 GiB` quota circuit-breaker trip, `files.delete()` disposable cleanup + `clear_model_cache()` under `drive.file`, TTL orphan janitor sweep, OAuth PKCE/CSRF `state` validation, and FastAPI `TestClient` tests for `/api/cloud/google/*`, `/api/shutdown`, and `X-Maestro-Local-Token` / cross-site `403` enforcement.

#### Phase 3 — Thin Colab Worker, Cloud Onboarding UI, De-Jargon & E2E Parity

##### 25. `engine/maestro_engine/separation/colab_worker.py` (Create)
*   **Type / Scope**: Python Worker CLI Run Inside Google Colab
*   **Proposed Changes**: Implement `python -m maestro_engine.separation.colab_worker` (`--poll-sec`, `--models-dir /content/models`): verifies CUDA GPU, authenticates via `google.auth.default()` (after `google.colab.auth.authenticate_user()`), locates `"MaestroVS (Nuvem)"/meta.json` via `HttpxDriveTransport`, runs startup expired-slot sweep, launches a dedicated daemon thread updating `worker_heartbeat.json` every 30s (`warming_up` -> `idle` -> `busy`, purging old revisions), streams missing checkpoints from Drive `cache_file_ids` (or downloads to `/content/models/*.part`, verifies `MODEL_SHA256`, and uploads to the pre-allocated `cache_file_id` via `files.update`), runs `LocalAudioSeparatorBackend` / `LocalDemucsBackend` verbatim (checking `cancel_requested` between cascade stages), packs 24-bit FLAC `stems_<nonce>.zip`, uploads via resumable `files.update(fileId=stems_file_id)` (`HTTP 200` before updating `status.json`), classifies `CUDA_OOM` into structured `error_code`, and handles `KeyboardInterrupt` cleanly.

##### 26. `notebooks/maestro_colab_worker.ipynb` (Create)
*   **Type / Scope**: Thin Google Colab Bootstrapper Notebook (~30 Lines)
*   **Proposed Changes**: Single-cell notebook: verifies CUDA/T4 GPU (PT-BR error if CPU-only), calls `google.colab.auth.authenticate_user()` (no `drive.mount` FUSE), installs pinned `maestro_engine[colab]` tag (`git+https://github.com/toniette/maestro-vs.git@v1.1.0#subdirectory=engine` with `--no-deps` plus pinned `audio-separator[gpu]`, `demucs`, `soundfile`, `httpx`), and executes `python -m maestro_engine.separation.colab_worker`.

##### 27. `frontend/src/types.ts`, `frontend/src/api.ts`, `frontend/src/uiLabels.ts`, & `frontend/src/__tests__/dejargon.test.ts` (Modify — Phase 3 Cloud Contracts & Vocabulary)
*   **Type / Scope**: TypeScript Cloud Contracts, Vocabulary Registry & De-Jargon Test
*   **Proposed Changes**: Add `CloudHealthInfo`, `window.maestroDesktop.openExternal`, and `getLocalToken` in `types.ts`; attach `X-Maestro-Local-Token` on cloud/shutdown calls and add `fetchCloudStatus()`, `startGoogleAuth()`, `disconnectGoogle()`, `clearCloudCache()`, and `fetchColabNotebookUrl()` in `api.ts`. Add musician-facing cloud sub-stages (`uploading_cloud`, `separating_cloud`, `downloading_cloud`, `cloud_handoff`), execution badges, and `getFriendlyErrorMessage()` mappings in `uiLabels.ts`. Expand `FORBIDDEN_UI_TERMS` (`gpu`, `oauth`, `notebook`, `runtime`, `token`, `heartbeat`, `retry`, `requeue`, `re-enfileirar`), update `dejargon.test.ts` to also scan `return "..."` strings inside `uiLabels.ts`, and document explicit allowlist of `"Google"`, `"Google Drive"`, `"Google Colab"` strictly within `CloudSettingsCard.tsx`.

##### 28. `frontend/src/components/CloudSettingsCard.tsx` (Create), `TopTransportBar.tsx`, `ImportModal.tsx`, `JobsPopover.tsx`, `BootScreen.tsx`, `App.tsx`, `styles/studio.css`, & `frontend/src/__tests__/batchImport.test.ts` (Modify — Phase 3 Cloud UI)
*   **Type / Scope**: React Cloud Onboarding UI, Execution Badges & Static Markup Tests
*   **Proposed Changes**: Create `CloudSettingsCard.tsx` (2-step onboarding with upfront `~2,5 GB` Drive disclosure, connected email, 3-state/warming-up badge, inline account-mismatch hint, headless-token warning if present, and `Limpar espaço na nuvem (~2,5 GB)`). Add a Cloud Accelerator button/pill in `TopTransportBar.tsx` opening the Cloud Accelerator modal (reachable in Studio + Show modes) and mount `<CloudSettingsCard compact />` inside `ImportModal.tsx`. Unlock neural separation options when local ML OR ready cloud accelerator is available in BOTH `ImportModal.tsx` and `App.tsx` Reseparate modal (`:1344-1350, :4739-4755`). Display execution badges, cloud milestones, and non-blocking info `cloud_notice` in `JobsPopover.tsx` and `BootScreen.tsx`. Add static markup assertions for `CloudSettingsCard` 3-state rendering in `batchImport.test.ts`.

##### 29. `README.md` (Modify)
*   **Type / Scope**: Project Documentation
*   **Proposed Changes**: Update line 8 from the obsolete 2-stage `model_bs_roformer_ep_317_sdr_12.9755.ckpt` description to the 3-stage `BS_ROFORMER_CASCADE` (`bs_roformer_instrumental_resurrection_unwa.ckpt` + `htdemucs_ft.yaml` + `BS-Roformer-SW.ckpt`), document batch single-song import, and add Google Colab cloud acceleration setup (`MAESTRO_GOOGLE_CLIENT_ID`, `MAESTRO_GOOGLE_CLIENT_SECRET`, Google Brand Verification notes, and musician 2-step guide).

### Verification Plan

*   **Phase 0 Gate (Offline Engine):**
    *   `PYTHONPATH=engine engine/.venv/bin/pytest engine/tests/test_racing_backend.py engine/tests/test_separation_pipeline.py engine/tests/test_job_queue.py` — 100% pass with zero network calls; verifies `local_backend.py` `.parent.parent.parent` `PYTHONPATH`, `separation_worker.py` `torch.cuda.OutOfMemoryError` -> `code="oom"`, `MODEL_SHA256` corruption rejection, `PhaseAwareHedgePolicy`, winner validation before loser cancel, and `PlaybackGuardController` isolation.
*   **Phase 1 Gate (Offline Batch Import & Queue — Backend + Frontend):**
    *   `PYTHONPATH=engine engine/.venv/bin/pytest engine/tests/test_job_queue.py engine/tests/test_pipeline.py engine/tests/test_show_backup.py` — 100% pass covering atomic `running -> queued` tail-requeue, LRU failed-upload cap (`5 / 1 GiB`) & cleanup hooks, `reseparate` staging safety, `batch-preflight`, corrupt audio `HTTP 400`, `cancel-all`, `retry` minting a new `job_id`, and `schema_version = 5` compatibility.
    *   `npm --prefix frontend run build && npm --prefix frontend test` — 0 TypeScript/Vite errors; `jobHelpers.test.ts`, `batchImport.test.ts`, and `dejargon.test.ts` pass.
*   **Phase 2 Live Smoke Check & Offline Protocol Gate:**
    *   **Live Smoke Check (`OQ1`):** 5-minute Colab check confirming `google.colab.auth` `files.update(fileId=...)` on a MaestroVS-created `drive.file` object preserves MaestroVS `files.get` and `files.delete` access.
    *   **Automated Offline Suite:** `PYTHONPATH=engine engine/.venv/bin/pytest engine/tests/test_colab_protocol_and_backend.py` — 100% pass covering 24-bit FLAC + headroom scaling (`SNR >= 120 dB` on fixtures `>= -20 dBFS`), `archive_utils` zip-traversal safety, SHA-256 tamper rejection, `job_nonce` / `client_instance_id` quarantine, `files.delete()` disposable reclamation + `clear_model_cache()`, `< 3 GiB` / `< 1 GiB` quota breaker, TTL orphan janitor, PKCE/CSRF `state`, and `X-Maestro-Local-Token` / cross-site `403` route guards.
*   **Phase 3 Build, Full Suite & Live E2E Parity Gate:**
    *   `npm --prefix frontend run build && npm --prefix frontend test` (0 errors; `dejargon.test.ts` scanning `return "..."` strings in `uiLabels.ts` + `batchImport.test.ts` + `doubleClickControls.test.ts` all green).
    *   `PYTHONPATH=engine engine/.venv/bin/pytest engine/tests/` (0 regressions).
    *   **Live E2E Colab Parity & Zero-Trash Check:** Run one 3-minute stereo song locally on CPU and remotely on Colab T4 via `notebooks/maestro_colab_worker.ipynb`; verify identical `models_used` / `residual_policy`, cross-hardware stem SNR `>= 45 dB`, alignment lag delta `<= 2` samples, Drive v3 query `trashed = true` returning `0` MaestroVS items, `0` orphaned `input_*.zip`/`stems_*.zip` files in `queue/`, `Limpar espaço na nuvem` reclaiming `~2.5 GB` with Colab closed, and automatic local fallback when closing Colab mid-batch.

--------------------------------------------------------------------------------

*Drafted with EGM*
