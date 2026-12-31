# 6-Stem Separation Cascade, Per-Track Stage Treatment, and Show Musical Mastering

*   **Author:** toniettebusinessgroup
*   **Status:** Proposed (Goldfish Review Resolved)
*   **Date:** 2026-12-30

--------------------------------------------------------------------------------

## Overview

This specification defines a single phased document covering two independently shippable milestones to improve MaestroVS audio quality while keeping all processing local:

1.  **Phase 1 — High-Fidelity 6-Stem Separation Cascade**: Repairs existing alignment, staging, and telemetry defects in `engine/maestro_engine/separation_backends.py`, `engine/maestro_engine/separator.py`, `engine/maestro_engine/job_queue.py`, and `engine/maestro_engine/pipeline.py`, and upgrades `bs_roformer_cascade` to a disk-staged 3-stage residual-conservation cascade (`bs_roformer_instrumental_resurrection_unwa.ckpt` -> `htdemucs_ft.yaml` -> `BS-Roformer-SW.ckpt` on `harmonic_bed`, computing `other = harmonic_bed - guitar - piano`). When `guitar`, `piano`, and `other` play at `0 dB` with matching pan, their sum reproduces the clean `harmonic_bed` (`168.29 dB` measured in-memory `float64` sum conservation on `Panda`), while retaining 6 independent stem faders when live musicians double guitar or keys.
2.  **Phase 2 — Single-Source Stage Treatment, Show Output Routing & Show Musical Mastering**: Introduces one dependency-free **Rust (`cdylib`)** DSP core compiled both to **WebAssembly (WASM)** for real-time `AudioWorklet` playback and to a **native shared library (`ctypes`)** for streaming offline export in `engine/maestro_engine/exporter.py`. The core delivers non-destructive per-track processing saved per song (`Polimento` `0-100%`, `EQ`, bounded downward-expander `Gate`, and `Compressor/Limiter` on `MUSICAL_TRACK_IDS` only) plus a per-show Musical Master Bus (`Multiband Limiter`, mastering EQ/tilt, true-peak ceiling limiter, and unified `ShowPlan.target_lufs` loudness normalization) and a post-mastering `StageOutputRouter` (Split de Palco E/D) persisted on `ShowPlan.stage_output_mode`. Both DSP layers share one canonical parameter contract projected through a single `Simples` / `Avançado` toggle per area, strictly isolated from `click`, `regencia`, and `regencia_original`.

Phase 1 and Phase 2 remain decoupled by immutable canonical WAV stems on disk and can be merged and rolled out sequentially.

## The Problem

Listening tests and codebase audits on `Panda` (`vs_b816d41685`) identified four concrete audio-quality and reliability gaps:

1.  **Separation bleed, alignment, and staging defects in 6-stem processing**:
    *   In `engine/maestro_engine/separation_backends.py:584-592`, Stage 2 re-applies Stage 1's `lag` shift to already-shifted Stage-2 stems instead of measuring Stage 2's own lag, corrupting `other = inst_raw - drums - bass - guitar - piano` whenever `lag != 0`.
    *   `bed_snr` (`separation_backends.py:596-598, 646-647`) compares `backing_bed` against a sum that already includes `other = backing_bed - guitar - piano`, reporting a tautological ~`120 dB`.
    *   `pipeline.py:2040` (`reseparate_project`) passes an undefined `raw_stems` variable into `detect_key_from_stems_dict` (silently caught at line 2042).
    *   `get_cached_roformer_models()` (`separation_backends.py:241-247`) checks only single files with `st_size > 1_000_000`, breaking multi-shard `.yaml` model detection for `htdemucs_ft.yaml`.
    *   `separator.py:33-64, 81` does not accept `work_dir` and writes canonical input WAVs under `/tmp` (often RAM-backed `tmpfs` on Linux), and `job_queue.py:668-671` (`startup_cleanup`) sweeps only `staging/resep_*` dirs.
    *   The current Stage-1 vocal model (`model_bs_roformer_ep_317_sdr_12.9755.ckpt`) prioritizes vocal isolation over instrumental fullness. Local CPU benchmarking on `Panda` (`49 s` padded) confirmed that `bs_roformer_instrumental_resurrection_unwa.ckpt` -> `htdemucs_ft.yaml` -> `BS-Roformer-SW.ckpt` delivers **`16.60 dB`** direct-vs-residual `other` consistency (`+1.97 dB` better than 2-stage `Resurrection -> SW`), negligible out-of-distribution bleed inside `BS-Roformer-SW` (`drums -47.20 dB`, `bass -108.42 dB`, `vocals -121.36 dB`), and `0`-sample lag at `0.9976-0.9987` confidence across every stage.
2.  **Unpolished separated stems on live PA systems**:
    *   Generative reconstruction approaches tested in Google Colab (`Basic Pitch` MIDI resynthesis, `JusperLee/Apollo`, and `ACE-Step 1.5` cover) degraded timbre, phrasing, or rhythmic alignment and were rejected by listening. Conversely, subtle stage polish (`HPF`, `+1.5 dB` shelf above `3.5 kHz`, soft `tanh` exciter, and short stereo room ambience) improved perceived clarity and stereo glue without altering performance or timing.
3.  **Missing per-track shaping, show-wide mastering, and Split de Palco routing isolated from guides**:
    *   Musicians need non-destructive EQ, gentle bleed reduction (`Gate` as a bounded downward expander), dynamics control, and show-level multiband peak protection plus uniform LUFS leveling across setlists without affecting `click`, `regencia`, or `regencia_original`.
    *   MaestroVS currently places `globalTrackTrimLinear * songLoudnessTrimLinear` on each track's `tr.gainNode` (`MultitrackAudioEngine.ts:2046-2062`, `busTrim` at `L2054`), attaches a `DynamicsCompressorNode` safety limiter (~`6 ms` Chromium lookahead) on both buses (`MultitrackAudioEngine.ts:360-380`), and has no engine-level Split de Palco L/R output router (`createPanMatrix` at `MultitrackAudioEngine.ts:833-860` performs standard stereo balance panning only). Adding track dynamics or stereo mastering on top of the current graph would shift thresholds whenever Show LUFS or `-6 dB` global trim changes, introduce uncompensated lookahead drift against `click`/`regencia`, and leave Split de Palco routing unaddressed.
4.  **Export parity gap**:
    *   `engine/maestro_engine/exporter.py` currently performs scalar gain scaling only, and applies `peak_limit=True` on guides `01..03` and `10_VS_Mix_Sem_Click.wav` (`L124, 134, 150-154`). Maintaining separate hand-written JavaScript and Python dynamics processors causes audible drift; compiling one shared Rust DSP core to both WASM and native Python eliminates divergence from a single source of truth.

## Goals

*   **Phase 1 Goals (Separation Cascade & Engine Fixes)**
    *   Fix the Stage-2 double-lag shift bug (`L584-592`) and tautological `bed_snr` (`L596-598, 646-647`) in `engine/maestro_engine/separation_backends.py`, and fix undefined `raw_stems` in `engine/maestro_engine/pipeline.py:2040`.
    *   Implement the 3-stage `bs_roformer_cascade` (`bs_roformer_instrumental_resurrection_unwa.ckpt` -> `htdemucs_ft.yaml` -> `BS-Roformer-SW.ckpt` on `harmonic_bed = inst_aligned - drums - bass`, then `other = harmonic_bed - guitar - piano`), with independent per-stage alignment lag gated by normalized cross-correlation confidence (`r >= 0.7`) over the highest-RMS active window, pre-residual SNR logging, and Stage-3 `direct_sw_low_conf_fallback` when confidence stays below `0.7`.
    *   Eliminate Linux `/tmp` (`tmpfs`) OOM risk by threading `work_dir` through `separator.py` and `pipeline.py` to project disk staging (`staging/sep_*` and `staging/resep_*`), sweeping both prefixes in `job_queue.py:startup_cleanup()`, deleting completed stage intermediates before starting the next stage, enforcing free-disk checks (`>= 4.0 GiB` uncached, `>= 2.0 GiB` cached), and fixing multi-shard `htdemucs_ft.yaml` cache integrity, non-`SIGSTOP`-able prefetch, explicit `sub_stage` forwarding, and inter-stage cancellation checks.
    *   Preserve `ProjectMap.schema_version = 5` and existing `SeparationEngine.BS_ROFORMER_CASCADE` enum compatibility so older binaries and `.maestroshow.zip` backups stay readable.
*   **Phase 2 Goals (Single-Source DSP Core, Per-Track Treatment, Show Output Routing & Show Mastering)**
    *   Author one dependency-free **Rust** (`cdylib`) DSP kernel (compiled to WASM for `AudioWorklet` and native shared library via `ctypes` for streaming `exporter.py`) supporting:
        *   **Per musical track** (`ProjectMap.track_dsp`, strictly allowlisting keys in `MUSICAL_TRACK_IDS`): `Polimento (0-100%)`, 2nd-order Butterworth HPF + 3-band RBJ EQ, RMS bounded downward-expander `Gate` (`2.0 dB` hysteresis), and zero-lookahead `Compressor/Limiter`.
        *   **Per show musical master** (`ShowPlan.master_chain`, referencing the single canonical `ShowPlan.target_lufs`): Master EQ/Tilt, 3-band `Float64` Linkwitz-Riley (LR4) Multiband Limiter (`f_low = 200 Hz`, `f_high = 2500 Hz`) with matched all-pass phase compensation (`<= +/-0.05 dB` flatness across `20 Hz-20 kHz` at unity), true-peak ceiling limiter with fixed constant lookahead `L_master = round(0.003 * sample_rate)` (sidechain-only 4× oversampling), and pre-computed static post-DSP LUFS trim (no live AGC).
        *   **Deterministic shared room IR**: synthesized inside `dsp_core/` (`maestro_room_ir_generate`) for live Web Audio `ConvolverNode` and offline `exporter.py` parity.
    *   Add net-new post-mastering `StageOutputRouter` persisted on `ShowPlan.stage_output_mode` (`"stereo"`, `"split_lr_guides_left"`, `"split_lr_guides_right"`).
    *   Maintain `<= 1` sample relative sync between musical bus and guide bus (`click`, `regencia`, `regencia_original`) via `IntegerDelayWorklet(L_master)` compensation and a zero-lookahead clamp on `guideBus`, zero guide bleed in Split de Palco E/D, and `< 10%` single-core CPU budget for 7 musical channel strips + master + meters.
    *   Expose one canonical parameter schema generated from `engine/maestro_engine/dsp_contract.json` into Rust, Python, and TypeScript, projected through one `Simples` / `Avançado` toggle per area (Estúdio Track Panel and Show Master Panel). Block `PUT /api/projects/{project_id}/dsp` with HTTP `409` during **both** active playback (`reason == "playing"`) and paused/stopped Show Mode (`reason == "show_mode"`), lock UI editing while `isPlaying || stageLocked`, and keep all visible UI strings compliant with `frontend/src/__tests__/dejargon.test.ts`.
    *   Achieve real-time vs. offline export parity (same kernel, `<= 0.3 LU` / `<= 0.5 dB` 1/3-octave RMS tolerance, `0`-sample offset vs. `01_Click.wav` and `02_Regencia.wav`), applying Show Master + LUFS exclusively to `10_VS_Mix_Sem_Click.wav` and keeping guide exports untouched.
    *   Preserve `ProjectMap.schema_version = 5`, `ShowPlan.schema_version = 1`, and `BACKUP_FORMAT_VERSION = 1` additively; refactor `duplicate_show_plan()` to `model_copy(deep=True, update={...})` while regenerating fresh `item_{uuid}` IDs; and add a dedicated `"track_dsp"` undo domain with gesture coalescing.

## Non-Goals

*   **Cloud GPU remote worker** (e.g., Modal Starter / Cloud Run L4): deferred to a separate spec after local behavior is finalized.
*   **Generative AI stem resynthesis** (`Basic Pitch` MIDI resynth, `Apollo`, `ACE-Step 1.5`): rejected after Colab listening tests.
*   **Replacing 6-stem mode with a 4-stem-only mode**: rejected by author; individual `Guitarra` and `Teclado` faders remain mandatory.
*   **Real-time live AGC loudness riding** during stage playback (causes pumping on quiet intros and breaks).
*   **Third-party VST / AU / CLAP plugin hosting**.
*   **Per-song Show overrides for nested per-track DSP chains**: Show overrides remain limited to `mix_overrides` (`volume`, `pan`, `muted`), `manual_trim_db`, and `transpose_semitones`.
*   **Independent `Easy`/`Pro` toggles per individual processor** (replaced by one `Simples` / `Avançado` toggle per area).

## Open Questions

None — all open questions and review escalations were resolved prior to locking this spec:

*   **Resolved — Toolchain for `dsp_core/`**: **Rust (`cdylib`)** compiled via installed `cargo`/`rustc` to `wasm32-unknown-unknown` (loaded by `AudioWorklet`) and host native `.so`/`.dll`/`.dylib` (loaded via `ctypes` in Python `exporter.py`). No `emscripten` or `maturin` dependency required.
*   **Resolved — `DemucsSeparator` normalization**: Inspected `audio-separator 0.49.2`'s `DemucsSeparator` source directly. It applies only reversible input standardization (`mix.sub_(ref_mean).div_(normalization_std)`), not independent per-stem peak normalization — confirmed by `168.29 dB` in-memory `float64` sum conservation in the local `Panda` benchmark.
*   **Resolved — Export default for individual musical stems**: `ExportRequest.apply_track_dsp` defaults to **`True`** (individual musical stems `04..09` export with per-track treatment applied, toggleable to dry). `10_VS_Mix_Sem_Click.wav` applies per-track treatment + Show Master + LUFS; guide tracks `01..02` are raw byte-copied when format/gain match, and `03_Click_e_Regencia.wav` skips `peak_limit=True` unless clipping.
*   **Resolved — Document structure (`E1`)**: Kept as one phased specification with independently mergeable Phase 1 and Phase 2 milestones.
*   **Resolved — Split de Palco E/D ownership (`E2`)**: Included in Phase 2 as net-new `StageOutputRouter`, persisted on `ShowPlan.stage_output_mode` (default `"stereo"`).
*   **Resolved — HTTP `409` lease policy for `PUT /api/projects/{project_id}/dsp` (`E3`)**: Rejects edits during both active playback (`reason == "playing"`) and paused/stopped Show Mode (`reason == "show_mode"`).

## Critical User Journeys (CUJs)

### CUJ 1: High-Fidelity Local 6-Stem Import / Re-Separation (Phase 1)

*   **Given**: A user imports a stereo backing track (or re-separates an existing song such as `Panda`) with `"Qualidade de Estúdio"` (`bs_roformer_cascade`) selected on a local CPU host with `>= 4.0 GiB` free disk.
*   **When**: The background heavy job runs the non-`SIGSTOP`-able model prefetch, then executes Stage 1 (`Resurrection`), Stage 2 (`htdemucs_ft`), and Stage 3 (`BS-Roformer-SW` on `harmonic_bed`), and the user optionally plays another song during separation or cancels mid-run.
*   **Then**:
    *   Progress advances monotonically in plain PT-BR across all 3 stages (`"Separando instrumentos (etapa 1 de 3)"` .. `3 de 3`) including all 4 `htdemucs_ft` shards/bags without stalling at `100%`.
    *   `PlaybackGuardController` receives explicit `sub_stage` transitions and suspends/resumes worker subprocesses cleanly during playback without pausing HTTP downloads (with graceful non-POSIX fallback on Windows).
    *   Intermediate WAVs live under project disk staging (`staging/sep_*` or `staging/resep_*`, never `/tmp`), each completed stage is cleaned before the next starts, and cancelling exits workers within `<= 5 s` with zero orphan processes or leftover temp files.
    *   All 6 musical stems (`drums`, `bass`, `guitar`, `piano`, `vocals`, `other`) remain sample-aligned with `guitar + piano + other` conserving `harmonic_bed` (or falling back to `sw_other_aligned` with a telemetry warning if Stage-3 lag confidence stays `< 0.7`), while existing regions, cues, mix, and `track_dsp` are preserved on re-separation.

### CUJ 2: Shaping Per-Track Stage Treatment in Estúdio (`Simples` / `Avançado`) (Phase 2)

*   **Given**: A loaded song in Estúdio with all `track_dsp` processors initially inactive/neutral (`0%` / off).
*   **When**: The user opens the track treatment drawer on `Guitarra` or `Outros`, raises `Polimento` to `65%` and softens bleed with `Limpeza de Vazamento` (`Gate`) in `Simples` mode, toggles `Avançado` to inspect/fine-tune threshold/EQ/comp parameters, toggles A/B (`Comparar original`), and presses `Ctrl+Z` / `Ctrl+Shift+Z`.
*   **Then**:
    *   Audio transitions cleanly without clicks (`5-15 ms` crossfade), staying sample-locked (`<= 1` sample) with unprocessed stems and `click`/`regencia`.
    *   Switching `Avançado -> Simples` preserves custom `Avançado` values (`customized = true`, shown with a `"Personalizado"` badge) until a `Simples` macro is explicitly dragged (undoable via `Ctrl+Z`).
    *   Settings persist to `ProjectMap.track_dsp` via `PUT /api/projects/{id}/dsp` without re-rendering WAVs, and background post-DSP loudness analysis updates `processed_loudness_lufs`, `processed_true_peak_db`, and `processed_loudness_hash` (using raw loudness with a subtle badge while recomputing).

### CUJ 3: Show-Level Musical Mastering, Split de Palco E/D & Uniform Setlist Loudness (Phase 2)

*   **Given**: A Show Plan with multiple songs of varying loudness and per-song `track_dsp`, configured with `target_lufs = -14.0`, `Multiband Limiter` enabled, and `stage_output_mode = "split_lr_guides_left"`.
*   **When**: The user transitions between songs in Show Mode via `PreloadedSlot` while `Click`, `Regência`, and `Regência Original` play on the Left channel and the VS plays on the Right channel.
*   **Then**:
    *   Per-track DSP nodes remain inside a persistent 7-strip WASM pool (zero `AudioWorklet` churn or startup click on song swap), and `ConvolverNode` resets cleanly so prior song reverb tails never carry over.
    *   Each song enters `MasterBusWorklet` at uniform perceived loudness derived from its static post-DSP LUFS trim (with `globalTrackTrimDb` applied **post-`MasterBusWorklet`** so pre-limiter drive matches export).
    *   `Click`, `Regência`, and `Regência Original` show `<= -90 dBFS` modulation/bleed residual even when the Master Limiter compresses `>= 12 dB`, and `StageOutputRouter` keeps stereo reverb and multiband limiting strictly on the Right musical channel regardless of per-track stereo `pan`.
    *   Editing Master, `stage_output_mode`, or track DSP controls is locked while `isPlaying || stageLocked` (and `PUT /api/projects/{id}/dsp` returns HTTP `409` under both `"playing"` and `"show_mode"` leases); duplicating the Show Plan preserves `master_chain` and `stage_output_mode` with fresh `item_{uuid}` IDs.

### CUJ 4: Sample-Accurate Offline WAV Export with Single-Source Parity (Phase 2)

*   **Given**: A song with saved `ProjectMap.track_dsp` and an active `ShowPlan.master_chain` exported to multitrack WAVs.
*   **When**: The user triggers export via `exporter.py`.
*   **Then**:
    *   `exporter.py` processes audio in streaming `4096`-sample blocks through the exact same native Rust library and deterministic room IR used by the WASM `AudioWorklet`.
    *   `01_Click.wav` and `02_Regencia.wav` are untouched raw copies when format/gain match (or `peak_limit=False` otherwise), `03_Click_e_Regencia.wav` skips `peak_limit=True` unless the unity sum clips, and all exported WAVs share identical sample count with `0`-sample alignment lag.
    *   `10_VS_Mix_Sem_Click.wav` matches live Show playback within `<= 0.3 LU` integrated loudness and `<= 0.5 dB` 1/3-octave RMS delta (with `peak_limit=False` after `MasterBusCore`), individual musical stems apply per-track treatment only (`track_gains` post-`ChannelStripCore`, `linked_gain` recomputed post-strip), and exported `mapa_vs.json` (when emitted) includes `track_dsp`.

--------------------------------------------------------------------------------

## Technical Plan (Architecture)

### High-Level Decomposition

Offline neural separation (Phase 1) and non-destructive stage DSP / mastering (Phase 2) remain decoupled by immutable canonical WAV stems on disk. Separation never applies `Polimento`, EQ, gating, or limiting to `tracks/*.wav`.

### Phase 1: 3-Stage 6-Stem Separation Cascade & Engine Fixes

```text
canonical_44k1_f32.wav (project disk staging dir: staging/sep_* or staging/resep_*)
  │
  ├─► [Prefetch] Non-SIGSTOP-able download & size/SHA-256 verification vs download_checks.json
  │
  ├─► [Stage 1] bs_roformer_instrumental_resurrection_unwa.ckpt
  │      ├─► vocals_raw, inst_raw
  │      ├─► lag1, conf1 = measure_alignment_lag_with_confidence(full_audio, vocals_raw + inst_raw, r >= 0.7)
  │      ├─► pre_snr["stage1"] = snr_db(full_audio, vocals_aligned + inst_aligned)
  │      └─► delete Stage 1 temp dir; write neutral _stage2_in_inst.wav (float32)
  │
  ├─► [Stage 2] htdemucs_ft.yaml (4-model bag, 4 .th shards)
  │      ├─► drums_raw, bass_raw, other_raw, s2_vocals_raw
  │      ├─► lag2, conf2 = measure_alignment_lag_with_confidence(inst_aligned, drums+bass+other+s2_vocals, r >= 0.7)
  │      ├─► pre_snr["stage2"] = snr_db(inst_aligned, sum_s2_aligned)
  │      ├─► harmonic_bed = inst_aligned - drums_aligned - bass_aligned  (absorbs s2_vocals)
  │      └─► delete Stage 2 temp dir; write neutral _stage3_in_bed.wav (float32)
  │
  └─► [Stage 3] BS-Roformer-SW.ckpt on harmonic_bed
         ├─► sw_{drums,bass,guitar,piano,vocals,other}
         ├─► lag3, conf3 = measure_alignment_lag_with_confidence(harmonic_bed, sum(all 6 sw outputs), r >= 0.7)
         ├─► pre_snr["stage3"] = snr_db(harmonic_bed, sum_s3_aligned)
         ├─► if conf3 >= 0.7: other = harmonic_bed - guitar_aligned - piano_aligned  (exact sum conservation)
         │   else (direct_sw_low_conf_fallback): other = sw_other_aligned + telemetry warning
         └─► delete Stage 3 temp dir -> emit canonical 6 stems (drums, bass, guitar, piano, vocals, other)
```

Key Phase 1 design rules:

1.  **Disk-backed staging (`work_dir`)**: Add `work_dir: Optional[Path] = None` to `SeparationRequest` and `separate_stems_with_result()` in `separator.py`. Replace `tempfile.TemporaryDirectory()` (`/tmp`, often RAM-backed `tmpfs` on Linux) in `separator.py:81`, `pipeline.py:948`, and `separation_backends.py` with project-local staging dirs (`staging/sep_*` for imports, `staging/resep_*` for re-separation), both swept on startup by `job_queue.py:startup_cleanup()`. Each stage deletes the previous stage's raw outputs before launching the next worker subprocess. Pre-import free-disk check requires `>= 4.0 GiB` when any required checkpoint/shard is uncached (`>= 2.0 GiB` when all are cached).
2.  **Independent per-stage lag, pre-residual SNR & Stage-3 fallback**:
    *   `measure_alignment_lag_with_confidence(ref, est, max_lag_samples=2048)` scans the highest-RMS active `20-30 s` window (rather than blindly taking the midpoint) and returns `(lag_samples, norm_corr_peak)`. Existing `measure_alignment_lag` stays untouched for callers expecting an `int`. Shifts apply only when `norm_corr_peak >= 0.7`; otherwise `lag = 0` and a telemetry warning is appended.
    *   If Stage-3 lag confidence stays `r < 0.7` even on the highest-RMS window, activate `direct_sw_low_conf_fallback` (`other = sw_other_aligned` instead of `harmonic_bed - guitar - piano`) and record a warning in telemetry.
    *   `ProcessingTelemetry` keeps `alignment_lag_samples: int` (always set to **Stage-1 lag**) and adds additive fields `stage_alignment_lags_samples: Dict[str, int]`, `stage_lag_confidences: Dict[str, float]`, and `stage_pre_residual_snr_db: Dict[str, float]`.
    *   Fixes the Stage-2 double-shift bug (`separation_backends.py:584-592`), tautological `bed_snr` (`L596-598, 646-647`), and undefined `raw_stems` in `reseparate_project` (`pipeline.py:2040`, passing `sep_res.stems`).
3.  **Multi-shard `htdemucs_ft.yaml` integrity, prefetch & progress**:
    *   `resolve_required_model_files(model_filename: str) -> List[str]` returns the exact checkpoint, companion `.yaml` config, and shard filenames (plus `resolve_required_model_files_for_engine(engine: SeparationEngine)` for engine-level readiness):
        *   `bs_roformer_instrumental_resurrection_unwa.ckpt` + `config_bs_roformer_instrumental_resurrection_unwa.yaml`
        *   `htdemucs_ft.yaml` + `("f7e0c4bc-ba3fe64a.th", "d12395a8-e57c48e6.th", "92cfc3b6-ef3bcb9c.th", "04573f0d-f3cf25b2.th")`
        *   `BS-Roformer-SW.ckpt` + `BS-Roformer-SW.yaml`
    *   Cache readiness verifies file existence plus expected byte size / SHA-256 digest against `download_checks.json` (instead of `st_size > 1_000_000`).
    *   Run an explicit non-`SIGSTOP`-able model prefetch step before launching compute separation stages so HTTP downloads never time out.
    *   In `_run_audio_separator_stage()`, handle repeated `0% -> 100%` tqdm bars across downloads and 4 Demucs bag passes via explicit rollover detection (`prev_pct > curr_pct + 20` increments `bar_idx`, clamped to `total_bars - 1`) so UI progress advances monotonically without locking at `100%`.
    *   Forward explicit `sub_stage` (`downloading_model`, `loading_model`, `separating`) through `pipeline.py` `sep_cb` (`L944, L1940`) and `job_queue.py` instead of discarding `_sub` and relying only on `infer_sub_stage()`. `PlaybackGuardController` suspends workers only during `separating`; on non-POSIX hosts (Windows without `SIGSTOP`/`SIGCONT`), use `psutil.Process.suspend()/resume()` when available or skip suspend cleanly with a warning.
    *   `_check_cancelled(cancel_event)` runs before and after every stage handoff (in addition to inside active worker loops).
4.  **Backward-compatible enum**: Keep `SeparationEngine.BS_ROFORMER_CASCADE = "bs_roformer_cascade"` in `models.py` and record the 3 model filenames in `processing_telemetry.models_used` plus `residual_policy = "harmonic_bed_3stage_ft"`.
5.  **Neutral intermediate filenames**: Copy each stage's handoff WAV to a neutral filename (`_stage2_in_inst.wav`, `_stage3_in_bed.wav`) with zero parenthesized tokens before invoking `audio-separator`, and parse output tokens strictly via `r"\(([^)]+)\)"`.

---

### Phase 2: Single-Source DSP Core, Audio Graph, Routing & Mastering Architecture

#### 1. Shared DSP Core, C-ABI & Build-Time Contract

A single declarative contract (`engine/maestro_engine/dsp_contract.json`) defines parameter indices, bounds, defaults, units, stem-specific `Polimento` curves, and `Simples -> Avançado` macro projections. A build-time script (`scripts/generate_dsp_contract.py`) generates typed index enums and constants for all three languages from this single source:

*   Rust: `dsp_core/src/contract.rs`
*   Python: `engine/maestro_engine/dsp_contract_gen.py`
*   TypeScript: `frontend/src/generated/dspContract.ts`

(Build-time codegen is the sole contract source; no runtime contract HTTP endpoint is added.)

The DSP math lives in one dependency-free **Rust (`cdylib` + `rlib`)** crate (`dsp_core/`) configured with `[profile.release] panic = "abort"` and `std::panic::catch_unwind` guards around native FFI entry points:

*   **Flat C-ABI**:
    *   `maestro_dsp_abi_version() -> u32` (validated at load by both `dsp_native.py` and `dspWorklets.ts`).
    *   Linear-memory helpers for `wasm32`: `maestro_alloc(bytes: usize) -> *mut u8`, `maestro_free(ptr: *mut u8, bytes: usize)`.
    *   Flat `f64` parameter slice (`*const f64, len: usize`) indexed by generated `contract.rs` enums.
    *   Planar stereo buffers (`in_l, in_r, out_l, out_r: *mut f32, frames: usize`) avoiding per-block interleave copies.
    *   Deterministic room IR export: `maestro_room_ir_generate(sample_rate: u32, out_l: *mut f32, out_r: *mut f32, max_frames: usize) -> usize`.
    *   Software flush-to-zero in `wasm32` (`if x.abs() < 1e-20 { 0.0 } else { x }`) since WebAssembly lacks hardware MXCSR FTZ/DAZ.
*   **`ChannelStripCore` (0-sample latency, stereo float32)**:
    *   `Polimento (0-100%)`: continuous parameter-interpolated tonal/presence tilt, stem-aware low-end HPF scaling (`bass`: `25 Hz`, `drums`: `30 Hz`, `music`: `35 Hz`, `guitar`/`piano`/`vocals`/`other`: `90 Hz`), soft `tanh` harmonic exciter (max drive capped `<= 1.8x` with `2×` oversampling or gentle-drive ceiling keeping aliasing `< -60 dBFS`), and a scalar `reverb_send` output feeding `SharedStereoRoomBus`. When disabled / `0%`, skips filter/exciter math with `< 0.1%` passthrough check overhead and bit-exact `0.0` change.
    *   `EQ`: **2nd-order Butterworth HPF (`12 dB/oct`, `20-300 Hz`)** + 3-band RBJ parametric/shelf EQ (Low Shelf, Mid Peak with `Q`, High Shelf).
    *   `Gate` (bounded downward expander): **RMS envelope follower** with **`2.0 dB` hysteresis** (`open_thresh = threshold_db`, `close_thresh = threshold_db - 2.0`), `range_db` (`0` to `-36 dB`), `attack_ms`, `hold_ms`, and `release_ms`. Outputs live open/gain-reduction telemetry.
    *   `Compressor/Limiter`: zero-lookahead feed-forward stereo-linked compressor with soft knee, `threshold_db`, `ratio`, `attack_ms`, `release_ms`, `makeup_db`, and optional peak clamp.
*   **`SharedStereoRoomBus` Deterministic IR**:
    *   Synthesized at runtime `sample_rate` inside `dsp_core/` (`maestro_room_ir_generate`): `duration = 0.28 s`, `pre_delay = 0.008 s`, exponential decay `tau = 0.065 s`, `HPF 350 Hz`, fixed PRNG seed, `normalize = false`. Shared identically between Web Audio `ConvolverNode` and Python `exporter.py`.
*   **`MasterBusCore` (fixed constant lookahead `L_master`, `Float64` internal filters)**:
    *   Master `EQ / Tilt` (gentle broad tonal shaping + optional low-cut).
    *   3-band `Float64` **Linkwitz-Riley 4th-order (LR4)** crossover (defaults: `f_low = 200 Hz`, `f_high = 2500 Hz`; ranges: `60-800 Hz` / `1000-12000 Hz`; invariant `f_high >= 2.0 * f_low`) with matched 2nd-order all-pass phase compensation on the Low band (`<= +/-0.05 dB` magnitude flatness across `20 Hz-20 kHz` when GR is `0 dB`).
    *   **Bypass without phase cancellation**: Keep the LR4 filterbank running during bypass transitions and crossfade gain-reduction (`GR -> 0 dB`) over `10 ms` rather than dry/wet summing across a 360° phase-rotated crossover.
    *   Per-band stereo-linked limiter/compressor (independent `threshold_db`, `ratio`, `attack_ms`, `release_ms`, `makeup_db`).
    *   Final true-peak brickwall limiter with fixed constant lookahead **`L_master = round(0.003 * sample_rate)`** (`132` @ `44.1 kHz`, `144` @ `48 kHz`, `288` @ `96 kHz`) and **sidechain-only 4× oversampling** (zero extra main-path FIR delay).
*   **Build, Loading & Electron Packaging**:
    *   **WASM**: built to `frontend/public/wasm/dsp_core.wasm` (copied to `frontend/dist/wasm/dsp_core.wasm` by Vite, covered by `electron-builder.yml` `files: ["frontend/dist/**/*"]`). The main thread executes `fetch("/wasm/dsp_core.wasm")`, validates bytes, and transfers the `ArrayBuffer` via `MessagePort.postMessage` into `ChannelStripWorklet` and `MasterBusWorklet` (never calling `fetch()` inside `AudioWorkletGlobalScope`).
    *   **Native Python**: compiled to `engine/maestro_engine/_native/<os>-<arch>/` (`libdsp_core.so`, `dsp_core.dll`, `libdsp_core.dylib`), packaged automatically by `electron-builder.yml` `extraResources` (`engine/maestro_engine`), resolved relative to `Path(__file__).resolve().parent / "_native" / ...` inside `dsp_native.py`.
    *   Root `package.json` adds a `build:dsp` script chained before `build:frontend` and `dist:*`.

#### 2. Web Audio Dual-Bus Graph (`MultitrackAudioEngine.ts`)

```text
[Musical Tracks: drums, bass, guitar, piano, vocals, other, music]
  AudioBufferSource ─► fadeGain ─► ChannelStripWorklet (0-sample latency)
                                      └─► tr.gainNode (vol/mute/solo)
                                            ├─► pan ───────────────────────────────────────┐
                                            └─► room send GainNode (Polimento send) ──┐    │
                                                                                      ▼    │
                                                   SharedStereoRoomBus (1x ConvolverNode,  │
                                                   normalize=false, IR from dsp_core) ─────┤
                                                                                           ▼
                                                                                     musicBusGain
                                                                              (songLoudnessTrimLinear)
                                                                                           │
                                                                                           ▼
                                                                               MasterBusWorklet (L_master)
                                                                         [EQ/Tilt -> LR4 3-band -> TP Limiter]
                                                                                           │
                                                                                           ▼
                                                                                 musicGlobalTrimGain
                                                                                (globalTrackTrimLinear)
                                                                                           │
                                                                                           ▼
                                                                                     musicPanicGain
                                                                                           │
                                                                                           ▼
                                                                                      masterGain
                                                                                           │
                                                                                           ▼
                                                                                    previewFadeGain
                                                                                           │
                                                                                           ▼
[Guide Tracks: click, regencia, regencia_original]                              ┌──────────────────────┐
  AudioBufferSource ─► fadeGain ─► tr.gainNode (vol/mute/solo) ─► pan           │  StageOutputRouter   │
                                                                   │            │  (stereo OR          │
                                                                   ▼            │   split_lr_guides_*  │
                                                             guideBusGain       │   Guides->L, VS->R   │
                                                                   │            │   or VS->L, Guides->R)
                                                                   ▼            └──────────┬───────────┘
                                                      IntegerDelayWorklet(L_master)        │
                                                                   │                       │
                                                                   ▼                       │
                                                            guidePanicGain                 │
                                                                   │                       │
                                                                   ▼                       ▼
                                                       zero-lookahead clamp ──► StageOutputRouter ──► ctx.destination
```

Key graph invariants:

*   **Persistent 7-strip WASM pool (no guide WASM strips)**: Pre-allocate 7 `ChannelStripWorklet` instances (`6` musical stems + `1` `music` track) once inside `ensureContext()`. Guides (`click`, `regencia`, `regencia_original`) use plain `GainNode + PanMatrix` slots (`regencia_original` shares `regencia`'s slot). On `installBuffers()` / `activatePreloaded()`, ramp strip gains down over `10 ms`, reset DSP states, recreate/swap the `ConvolverNode` to flush prior reverb tails cleanly, apply the incoming song's `track_dsp` via `setTargetAtTime`, and swap only `AudioBuffer` references.
*   **Post-fader room send**: Tapping `room send GainNode` **post-`tr.gainNode`** (before `pan`) ensures muted or non-soloed stems send `0.0` to `SharedStereoRoomBus`.
*   **Exact integer guide sync**: Replace `DelayNode` (float32 interpolation at `44.1 kHz`) with a ~25-line ring-buffer `AudioWorkletProcessor` (`IntegerDelayWorklet`) holding exact integer delay `L_master = round(0.003 * ctx.sampleRate)`. Replace `guideSafetyLimiter` (`DynamicsCompressorNode`, ~`6 ms` lookahead at `MultitrackAudioEngine.ts:360-380`) with a zero-lookahead clamp (removing `masterSafetyLimiter` symmetrically since `MasterBusWorklet` handles musical true-peak limiting). Keeps `|lag(music, guide)| <= 1` sample at `44.1 / 48 / 96 kHz`.
*   **Post-mastering `StageOutputRouter` (`ShowPlan.stage_output_mode`)**:
    *   `"stereo"` (default): `musicBus` `(L->L, R->R)` + `guideBus` `(L->L, R->R)`.
    *   `"split_lr_guides_left"`: `guideBus` mono `(L+R)*0.5 -> L`, `musicBus` mono `(L+R)*0.5 -> R`.
    *   `"split_lr_guides_right"`: `musicBus` mono `(L+R)*0.5 -> L`, `guideBus` mono `(L+R)*0.5 -> R`.
    *   In Split modes, stereo reverb and multiband limiting stay strictly on the musical channel, and per-track stereo `pan` cannot leak music into the guide channel. In Estúdio Mode, `StageOutputRouter` stays `"stereo"` unless `"Preview Master do Show"` is enabled.
*   **Gain-staging parity**: `songLoudnessTrimLinear` sits on `musicBusGain` (pre-`MasterBusWorklet`), while `globalTrackTrimLinear` (`-6 dB` default, previously at `MultitrackAudioEngine.ts:2054`) moves to `musicGlobalTrimGain` (**post-`MasterBusWorklet`**). Both `MasterBusWorklet` and `exporter.py` therefore see identical `0 dB`-referenced pre-limiter levels, and changing Show `target_lufs` or `globalTrackTrimDb` never shifts per-track `Gate` or `Compressor` thresholds.
*   **Strict Studio vs. Show Master authority**: Show Mode applies `ShowPlan.master_chain` and `ShowPlan.stage_output_mode`. Studio Mode runs `MasterBusWorklet` in transparent passthrough with an optional non-persisted `"Preview Master do Show"` toggle (default `OFF`).

#### 3. Loudness Normalization Reconciliation

*   Keep **one** canonical loudness target on `ShowPlan.target_lufs` (reusing `engine/maestro_engine/loudness.py` and `frontend/src/utils/loudness.ts`).
*   When a song's `ProjectMap.track_dsp` changes and is saved, mark `processed_loudness_dirty = True` and trigger a single-flight coalesced background recomputation (`measure_project_processed_loudness()`, cancelling any obsolete in-flight run) using `dsp_native` `ChannelStripCore` + room IR + `ffmpeg ebur128` over musical stems only. Store `processed_loudness_lufs`, `processed_true_peak_db`, and `processed_loudness_hash` (SHA-256 of canonical `track_dsp` JSON) on `ProjectMap`. While dirty/recomputing, Show Mode falls back to raw `loudness_lufs` with a subtle UI badge.
*   `TranspositionCacheEntry` stays untouched because transposition renders pre-DSP stems.
*   Update `compute_show_trim_db()` / `computeShowTrimDb()` to accept `limiter_active: bool`:
    *   When `limiter_active == False`: retain current hard ceiling clamp `ceiling_dbtp - true_peak_db`.
    *   When `limiter_active == True`: relax raw peak clamping to a bounded boost guardrail (default `+6.0 dB` in `Simples`, configurable up to `+9.0 dB` in `Avançado`) so dynamic tracks reach `target_lufs` cleanly into the Show Master Limiter.
*   Never run live real-time AGC during playback.

#### 4. Data Models, Persistence & Undo/Redo

*   **`ProjectMap` (stays `schema_version = 5`, additive)**:
    *   `track_dsp: Dict[str, TrackDspSettings] = Field(default_factory=dict)` — top-level (never inside `StemTrackInfo`, so re-separation preserves it). Because `stems_catalog.py:10` defines `GUIDE_IDS = ("click", "regencia")` without `"regencia_original"`, validation in Pydantic and `migrate_project_map()` strictly allowlists keys **`in MUSICAL_TRACK_IDS`**, automatically rejecting `"click"`, `"regencia"`, `"regencia_original"`, and unknown IDs.
    *   All DSP numeric fields enforce Pydantic `allow_inf_nan=False`.
    *   `TrackDspSettings` persists `customized: bool = False`.
    *   `processed_loudness_lufs: Optional[float] = None`, `processed_true_peak_db: Optional[float] = None`, `processed_loudness_dirty: bool = False`, `processed_loudness_hash: Optional[str] = None`.
*   **`ShowPlan` (stays `schema_version = 1`, additive)**:
    *   `master_chain: Optional[MasterChainSettings] = None` (including `customized: bool = False`) — top-level (never inside `default_mix`/`mix_overrides`, avoiding `_strip_solo_fields()` at `show_plans.py:85-111`). References existing `ShowPlan.target_lufs`.
    *   `stage_output_mode: Literal["stereo", "split_lr_guides_left", "split_lr_guides_right"] = "stereo"` — top-level.
    *   `migrate_show_plan()` (`show_plans.py:114-135`) adds `data.setdefault("master_chain", None)` and `data.setdefault("stage_output_mode", "stereo")`.
    *   Refactor `duplicate_show_plan()` (`show_plans.py:180-210`) to use `orig.model_copy(deep=True, update={...})` while still regenerating fresh `item_{uuid}` IDs for every copied `ShowItem` (required by `test_shows.py`).
*   **API Endpoints & Lease Guard**:
    *   `PlaybackGuardController` (`job_queue.py:102-108`) keeps `has_active_show_lease()` (`reason == "playing"`) for existing callers (`api_transpose_project`) and adds `has_active_stage_or_playback_lease()` returning `True` when `reason in ("playing", "show_mode")`.
    *   `PUT /api/projects/{project_id}/dsp`: lock-guarded update of `ProjectMap.track_dsp` (returns updated `ProjectMap`, zero WAV re-render, schedules background post-DSP loudness refresh). Rejects non-`MUSICAL_TRACK_IDS` keys with HTTP `400` and rejects while `has_active_stage_or_playback_lease()` with HTTP `409` (blocking edits during both active playback and paused/stopped Show Mode).
    *   Existing `PUT /api/shows/{show_id}` persists `ShowPlan.master_chain` and `ShowPlan.stage_output_mode` through the existing single-flight latest-wins queue.
*   **Undo/Redo**:
    *   Add `{ domain: "track_dsp"; trackDsp: Record<string, TrackDspSettings> }` to `StudioHistoryState` (`useStudioHistory.ts`) with gesture coalescing (`beginDspGesture` / `commitDspGesture`), separate from the ephemeral `mix` domain.
    *   Extend `useShowMode.ts` `updateShowSettings` (`L622-637`) to accept `"master_chain"`, `"stage_output_mode"`, and optional `coalesceKey` for slider gesture coalescing via `ShowHistorySnapshot`.
*   **Backup Compatibility**: `show_backup.py` keeps `BACKUP_FORMAT_VERSION = 1`, `MAX_PROJECT_SCHEMA_VERSION = 5`, `MAX_SHOW_SCHEMA_VERSION = 1`; round-trip tests verify `track_dsp`, `master_chain`, and `stage_output_mode` survive export/import intact.

#### 5. `Simples` / `Avançado` UI & `dejargon.test.ts` Vocabulary Contract

*   **One toggle per area**: One `Simples` / `Avançado` toggle in the Estúdio Track Treatment drawer (covering `Polimento`, `Timbre/EQ`, `Limpeza de Vazamento/Gate`, `Controle de Dinâmica/Comp`) and one in the Show Master Panel (covering `Nivelar Volume/LUFS`, `Timbre Master`, `Proteção Multibanda/Limiter`, and `Saída de Palco`).
*   **Non-destructive switching**: Both modes read/write the same canonical `TrackDspSettings` / `MasterChainSettings`. Moving a `Simples` macro projects curated stem-aware curves onto canonical parameters (undoable via `Ctrl+Z`). Editing in `Avançado` persists `customized = true` (shown as `"Personalizado"` when returning to `Simples`) without overwriting values until a `Simples` macro is moved.
*   **Stage safety**: Edit per-track treatment in Estúdio only. Show Mode shows compact active badges on track headers and locks all DSP/master/`stage_output_mode` editing while `isPlaying || stageLocked`.
*   **Forbidden terms compliance (`frontend/src/uiLabels.ts`)**: Never render `"bypass"`, `"dsp"`, `"stems"`, `"engine"`, `"buffer"`, `"pipeline"`, `"cpu"`, `"cache"`, `"modelo"`, or ML model names in visible UI strings.

| Concept | `Simples` UI Label (PT-BR) | `Avançado` UI Label (PT-BR) |
| :--- | :--- | :--- |
| Bypass / Active | `Original` / `Ativo` | `Desligado` / `Ativo` (`A/B`) |
| Track Panel | `Tratamento da Faixa` | `Tratamento da Faixa` |
| Polish Macro | `Polimento (0-100%)` | `Polimento (Filtro, Brilho, Saturação, Sala)` |
| EQ | `Timbre` (`Graves`, `Médios`, `Agudos`) | `EQ` (`HPF`, `Low`, `Mid + Q`, `High`) |
| Noise Gate | `Limpeza de Vazamento` | `Gate` (`Threshold`, `Range`, `Attack`, `Hold`, `Release`) |
| Compressor/Limiter | `Controle de Dinâmica` | `Compressor / Limiter` (`Threshold`, `Ratio`, `Attack`, `Release`, `Makeup`) |
| Show Master | `Master do Show` | `Master do Show` |
| Multiband Limiter | `Proteção do Show` | `Limiter Multibanda` (`LR4 f1/f2`, `Bandas`, `Ceiling dBTP`) |
| Auto Loudness | `Nivelar Volume do Show` | `Normalização LUFS` (`Alvo LUFS`, `Boost Máx dB`) |
| Stage Output Routing | `Saída de Palco` (`Estéreo`, `Palco E/D (Guias E · VS D)`, `Palco E/D (VS E · Guias D)`) | `Saída de Palco` (`Estéreo`, `Palco E/D (Guias E · VS D)`, `Palco E/D (VS E · Guias D)`) |

#### 6. Offline Export Scope (`exporter.py`)

*   `01_Click.wav` and `02_Regencia.wav`: raw untouched file copy when `sample_rate`/`bit_depth` match and `gain == 1.0`, otherwise written with `peak_limit=False` (zero DSP, zero `L_master` offset).
*   `03_Click_e_Regencia.wav`: unity sum written with `peak_limit=False` unless the sum exceeds `1.0` (peak protection only on clipping).
*   Individual musical stems (`04_Bateria.wav` .. `09_Outros.wav`): when `apply_track_dsp=True`, process through `ChannelStripCore` + deterministic room IR convolution -> apply per-track volume (`track_gains`) post-`ChannelStripCore` -> recompute `linked_gain` post-strip -> apply `global_trim_db`. Never apply `MasterBusCore` to `04..09`.
*   `10_VS_Mix_Sem_Click.wav`: sum processed musical stems (post-`track_gains`, respecting `exclude_vocals_from_vs_mix`) plus offline shared room IR bus -> apply existing `ExportRequest.vs_trim_db` (`models.py:534`) -> stream through `MasterBusCore` when `show_master_chain` is provided -> **feed `L_master` zero samples after EOF and discard the first `L_master` output samples** for exact group-delay alignment -> apply `global_trim_db` post-`MasterBusCore` -> write with **`peak_limit=False`** (no double limiting).
*   Exported `mapa_vs.json` (when emitted) includes `track_dsp`.

--------------------------------------------------------------------------------

## Alternatives Considered

### Alternative A: Audio-to-MIDI Transcription & SoundFont Resynthesis (`Basic Pitch` + `FluidSynth`)

*   **Pros**: Zero stem bleed, sample-exact timing lock, artifact-free key transposition prior to synthesis, runs on CPU.
*   **Cons**: Loses strumming, expressive articulation, and timbre realism on organic instruments (acoustic guitar, accordion); GM SoundFonts sound artificial on live PA systems.
*   **Reason for Rejection**: Rejected by author after listening in Google Colab on `Panda` (`guitar`: `883` notes; `other`: `304` notes) — mechanical timbre and transcription artifacts on strummed guitar and accordion stems.

### Alternative B: Neural Codec Audio Restoration (`JusperLee/Apollo` 100% and 50% blend)

*   **Pros**: Preserves exact rhythmic phrasing and note accuracy without inventing content; fast on GPU (`~31 s` per `45 s` slice on T4).
*   **Cons**: Pretrained checkpoint targets lossy MP3/codec compression rather than source-separation masking artifacts.
*   **Reason for Rejection**: Rejected by author after Google Colab A/B listening on `Panda` (`guitar` and `other`) — retained the washed/metallic character of separated stems.

### Alternative C: Generative Audio-to-Audio Regeneration (`ACE-Step 1.5` `cover`)

*   **Pros**: Can synthesize clean studio-like audio textures conditioned on harmonic/rhythmic guidance.
*   **Cons**: Requires Python `3.11` isolated environment and heavy GPU VRAM; introduces timbre distortion, harmonic drift, and micro-timing errors unacceptable for live click-locked backing tracks.
*   **Reason for Rejection**: Rejected by author after Google Colab A/B listening on `Panda` (`guitar` and `other` at `cover_strength = 0.75` and `0.80`) — degraded timbre and lacked reliable stage timing/chord fidelity.

### Alternative D: Replacing 6-Stem Mode with a 4-Stem-Only Mode (`Voz`, `Bateria`, `Baixo`, `Base`)

*   **Pros**: Eliminates splitting `250 Hz-5 kHz` instruments altogether, cuts disk/RAM stem count by ~`33%`, avoids empty channels (such as `-109 dB` `piano` on `Panda`), and simplifies RubberBand transposition.
*   **Cons**: Removes independent `Guitarra` and `Teclado` mute/level control required when live guitarists or keyboardists double a song.
*   **Reason for Rejection**: Rejected by author — individual `Guitarra` and `Teclado` faders remain required; the 3-stage residual-conservation cascade reproduces the exact 4-stem `harmonic_bed` when summed at `0 dB` (`168.29 dB` in-memory `float64` conservation on `Panda`) while keeping 6 faders.

### Alternative E: Single-Model `htdemucs.yaml` as Stage-2 Default

*   **Pros**: `4.0x` faster Stage 2 on local CPU (`89.3 s` vs `361.2 s` for `49 s` padded audio), smaller download, lower RAM footprint.
*   **Cons**: `1.03 dB` lower residual `other_direct` vs `other_cons` consistency (`15.57 dB` vs `16.60 dB`) and `1.2 dB` higher OOD drum leak inside `BS-Roformer-SW` (`-45.98 dB` vs `-47.20 dB`) on `Panda`.
*   **Reason for Rejection**: Rejected by author during drafting — chose `htdemucs_ft.yaml` (4-model ensemble) as the Stage-2 default to prioritize maximum separation quality.

### Alternative F: Live-Only DSP V1 or Dual Hand-Written TS/Python Dynamics

*   **Pros**: Live-only skips export DSP work; dual TS/Python avoids native compiler setup.
*   **Cons**: Live-only breaks WYSIWYG parity when exporting WAVs to external DAWs/consoles. Dual hand-written dynamics diverge audibly over time (especially against Chromium's black-box `DynamicsCompressorNode`) and double maintenance.
*   **Reason for Rejection**: Rejected by author during drafting — chose a single-source Rust DSP core compiled to both WASM (`AudioWorklet`) and native Python (`exporter.py`).

### Alternative G: Immediate Cloud GPU Backend (`Modal Starter` / `Cloud Run L4`)

*   **Pros**: Cuts 3-stage separation of a `3m30s` song from `~95-105 min` (CPU) down to `~3-4 min` (GPU).
*   **Cons**: Introduces remote authentication, upload/download staging, quota/billing guardrails, and network failure modes before local behavior is finished.
*   **Reason for Rejection**: Deferred by author to keep this delivery 100% local.

### Alternative H: Native Per-Track `DynamicsCompressorNode`, 6 Separate `ConvolverNode`s, and 24+ Independent Mode Toggles

*   **Pros**: Zero custom worklet code for compression/reverb; granular per-tool view switching.
*   **Cons**: Chromium `DynamicsCompressorNode` injects ~`6 ms` uncompensated lookahead per node, desynchronizing processed stems from unprocessed stems and `click`/`regencia`; 6 parallel `ConvolverNode`s increase stage-laptop CPU spikes; 24+ independent `Easy`/`Pro` switches overload live operation.
*   **Reason for Rejection**: Rejected on technical and UX grounds during design review — replaced with consolidated `ChannelStripWorklet` (zero lookahead), one shared stereo room send bus (`ConvolverNode`, `normalize=false`), `IntegerDelayWorklet(L_master)` on `guideBus`, and one `Simples`/`Avançado` toggle per area.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Performance & Latency**:
    *   *Phase 1 (Local CPU)*: `Resurrection + htdemucs_ft + BS-Roformer-SW` projects `~95-105 min` per `3m30s` song on a 16-core CPU host (`compute_bg_thread_cap()` caps worker threads to protect live audio). UI displays clear stage-by-stage progress (`etapa 1..3 de 3`) and a plain PT-BR local duration notice free of banned terms.
    *   *Phase 1 (Disk & RAM)*: Free-disk preflight requires `>= 4.0 GiB` when any required checkpoint/shard is uncached (`>= 2.0 GiB` when cached). Intermediate staging lives on project disk (`work_dir` under `staging/sep_*` or `staging/resep_*`), never `/tmp` (`tmpfs`), deleting prior stage raw WAVs before starting the next stage.
    *   *Phase 2 (Real-Time Audio Budget)*: 7 active `ChannelStripWorklet`s (6 stems + `music` slot) + 1 `MasterBusWorklet` + `IntegerDelayWorklet` + active meters must render `60 s` stereo in `< 6.0 s` wall clock (`< 10%` single-core CPU budget against `2.67 ms` quantum at `48 kHz`), with `0` NaN/Inf outputs, passthrough overhead `< 0.1%`, and `30 s` digital silence render time `<= 1.1x` active render time (software FTZ on `wasm32`).
    *   *Phase 2 (Sync & Transitions)*: `|lag(musicBus, guideBus)| <= 1` sample across `44.1 / 48 / 96 kHz` hardware rates. Live bypass, `Simples`/`Avançado` toggle, seek, and loop splice transients must stay `< -50 dBFS`.
*   **Security & Privacy**:
    *   100% local audio processing; zero audio leaves the user's machine during separation, playback, or export. Only model checkpoints download from public upstream registries when uncached, verified against `download_checks.json`.
*   **Rollout & Backward Compatibility**:
    *   `ProjectMap.schema_version` stays `5`, `ShowPlan.schema_version` stays `1`, and `BACKUP_FORMAT_VERSION` stays `1`. All new fields (`track_dsp`, `master_chain`, `stage_output_mode`, `processed_loudness_*`, `stage_alignment_lags_samples`, `stage_lag_confidences`, `stage_pre_residual_snr_db`) are additive optional defaults so existing projects and `.maestroshow.zip` archives load untouched with all new DSP disabled/transparent and `stage_output_mode = "stereo"`.
    *   Reusing `SeparationEngine.BS_ROFORMER_CASCADE` prevents Pydantic `ValidationError` on rollback to older binaries.

--------------------------------------------------------------------------------

## Additional Resources

*   Synthesized Brainstorm Brief: `concepts_brief.md` (local workspace)
*   Existing Separation Pipeline: `engine/maestro_engine/separation_backends.py`, `engine/maestro_engine/separation_worker.py`, `engine/maestro_engine/separator.py`, `engine/maestro_engine/job_queue.py`
*   Existing Audio Engine: `frontend/src/audio/MultitrackAudioEngine.ts`
*   Existing Loudness, Export & Show Plans: `engine/maestro_engine/loudness.py`, `engine/maestro_engine/exporter.py`, `engine/maestro_engine/show_plans.py`, `engine/maestro_engine/show_backup.py`
*   De-Jargon UI Contract: `frontend/src/uiLabels.ts`, `frontend/src/__tests__/dejargon.test.ts`

## Future Improvements

*   **Remote GPU Separation Worker**: Add a pluggable `RemoteHttpSeparationBackend` (e.g., Modal Starter / Cloud Run L4) with automatic local CPU fallback to reduce 3-stage `3m30s` turnaround from `~95-105 min` to `~3-4 min`.
*   **Analytical Stem-Mute LUFS Offset**: Estimate `< 1 ms` post-mute loudness offsets when live musicians mute `vocals` or `drums` using per-stem integrated energy metadata stored on `ProjectMap`.
*   **Optional Export-Time Fast Profile**: Expose an optional `htdemucs.yaml` (single-model) selector if users later request faster CPU-only imports.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Files to Create/Modify

#### Phase 1 — 3-Stage 6-Stem Separation Cascade & Engine Fixes

##### 1. `engine/maestro_engine/audio_io.py` (`Modify`)
*   **Type / Scope**: Python Audio Utility
*   **Proposed Changes**: Add `measure_alignment_lag_with_confidence(ref, est, max_lag_samples=2048) -> Tuple[int, float]` scanning the highest-RMS active `20-30 s` window instead of blindly taking the midpoint. Keep existing `measure_alignment_lag(...) -> int` intact for backward compatibility.

##### 2. `engine/maestro_engine/models.py` (`Modify`)
*   **Type / Scope**: Python Pydantic Data Schema
*   **Proposed Changes**: Add optional additive fields to `ProcessingTelemetry`: `stage_alignment_lags_samples: Dict[str, int]`, `stage_lag_confidences: Dict[str, float]`, and `stage_pre_residual_snr_db: Dict[str, float]`. Retain `alignment_lag_samples: int` populated strictly with **Stage-1 lag**. Keep `ProjectMap.schema_version = 5` and reuse `SeparationEngine.BS_ROFORMER_CASCADE`.

##### 3. `engine/maestro_engine/separator.py` (`Modify`)
*   **Type / Scope**: Python Separation Facade
*   **Proposed Changes**: Add `work_dir: Optional[Path] = None` to `separate_stems_with_result()` (forwarded to `SeparationRequest`). When `work_dir` is provided, write `canon_wav` inside `work_dir` (`separator.py:81`) instead of `tempfile.TemporaryDirectory()` (`/tmp`). Forward `sub_stage` cleanly rather than discarding it when callers supply a 3-arg callback.

##### 4. `engine/maestro_engine/separation_backends.py` (`Modify`)
*   **Type / Scope**: Python Separation Orchestrator
*   **Proposed Changes**:
    *   Add model constants:
        *   `BS_ROFORMER_RESURRECTION_MODEL = "bs_roformer_instrumental_resurrection_unwa.ckpt"` + `"config_bs_roformer_instrumental_resurrection_unwa.yaml"`
        *   `HTDEMUCS_FT_MODEL = "htdemucs_ft.yaml"`
        *   `HTDEMUCS_FT_SHARDS = ("f7e0c4bc-ba3fe64a.th", "d12395a8-e57c48e6.th", "92cfc3b6-ef3bcb9c.th", "04573f0d-f3cf25b2.th")`
        *   `BS_ROFORMER_6S_MODEL = "BS-Roformer-SW.ckpt"` + `"BS-Roformer-SW.yaml"`
    *   Add `resolve_required_model_files(model_filename: str) -> List[str]` and `resolve_required_model_files_for_engine(engine: SeparationEngine) -> List[str]`. Update `get_cached_roformer_models()` (`L241-247`) to check companion weight shards/configs with byte-size and SHA-256 integrity verification against `download_checks.json` instead of `st_size > 1_000_000`.
    *   Add `work_dir: Optional[Path] = None` to `SeparationRequest`; replace `tempfile.TemporaryDirectory()` with project disk staging derived from `request.work_dir`, deleting Stage-1 temp files before launching Stage 2 and Stage-2 temp files before launching Stage 3.
    *   Run an explicit non-`SIGSTOP`-able model prefetch step before launching compute separation stages.
    *   Fix Stage-2 double-lag shift bug (`L584-592`) and tautological `bed_snr` (`L596-598, 646-647`).
    *   Upgrade `BS_ROFORMER_CASCADE` to the 3-stage cascade (`Resurrection` -> neutral `_stage2_in_inst.wav` -> `htdemucs_ft.yaml`, `harmonic_bed = inst_aligned - drums - bass` -> neutral `_stage3_in_bed.wav` -> `BS-Roformer-SW.ckpt`, `other = harmonic_bed - guitar - piano`). Parse output tokens strictly via `r"\(([^)]+)\)"`. Measure lag independently per stage via `measure_alignment_lag_with_confidence` (`r >= 0.7` gate; clamp to `0` + warning otherwise). If Stage-3 lag confidence stays `< 0.7`, use `direct_sw_low_conf_fallback` (`other = sw_other_aligned` + telemetry warning). Record pre-residual SNR per stage before computing `other`.
    *   In `_run_audio_separator_stage()`, handle repeated `0% -> 100%` tqdm bars using rollover detection (`prev_pct > curr_pct + 20` increments `bar_idx` clamped to `total_bars - 1`), check `_check_cancelled(cancel_event)` between every stage handoff, and emit explicit `downloading_model`, `loading_model`, and `separating` sub-stages.

##### 5. `engine/maestro_engine/separation_worker.py` (`Modify`)
*   **Type / Scope**: Python Worker Subprocess
*   **Proposed Changes**: Replace single-file `(models_dir / args.model).exists()` check (`L114`) with `resolve_required_model_files(args.model)` (plus size/SHA-256 check against `download_checks.json`) so multi-shard `htdemucs_ft.yaml` reports `loading_model` vs `downloading_model` accurately. Emit explicit JSON `sub_stage` transitions before and after downloads and compute passes.

##### 6. `engine/maestro_engine/job_queue.py` (`Modify`)
*   **Type / Scope**: Python Background Job Queue & Playback Guard
*   **Proposed Changes**:
    *   Update `startup_cleanup()` (`L668-671`) to sweep both `staging/resep_*` and `staging/sep_*` dirs.
    *   Forward explicit `sub_stage` from worker progress callbacks instead of relying solely on `infer_sub_stage()`.
    *   Keep `PlaybackGuardController.has_active_show_lease()` (`L102-108`, `reason == "playing"`) intact for existing callers (`api_transpose_project`), and add `has_active_stage_or_playback_lease() -> bool` returning `True` when `reason in ("playing", "show_mode")`.
    *   Document and implement non-POSIX suspend fallback for Windows hosts without `SIGSTOP`/`SIGCONT` (use `psutil.Process.suspend()/resume()` when available or skip suspend cleanly with a warning).

##### 7. `engine/maestro_engine/pipeline.py` (`Modify`)
*   **Type / Scope**: Python Pipeline Orchestrator
*   **Proposed Changes**: Fix undefined `raw_stems` in `reseparate_project` (`L2040`: pass `sep_res.stems`). Pass project disk staging `work_dir` (`staging/sep_*` / `staging/resep_*`) into `separate_stems_with_result()` (removing `/tmp` `canon_wav` at `L948`). Forward explicit `sub_stage` through `sep_cb` (`L944, L1940`) instead of discarding `_sub`. Raise pre-import free-disk check to `>= 4.0 GiB` when any required file/shard is uncached (`>= 2.0 GiB` when all are cached). Ensure re-separation preserves `regions`, `cues`, mix, and `track_dsp`.

##### 8. `frontend/src/components/ImportModal.tsx` & `frontend/src/uiLabels.ts` (`Modify`)
*   **Type / Scope**: React UI & Labels
*   **Proposed Changes**: Update `"Qualidade de Estúdio"` stage descriptions to plain PT-BR (`"etapa 1..3 de 3"`). Replace hardcoded `cachedCount >= 2` / `? 2 : 1` checks (`ImportModal.tsx:308, 378-381, 685`) with engine-keyed readiness from `/api/health` (`cached_ready_engines` or required shard readiness). Show a plain PT-BR local duration notice free of `FORBIDDEN_UI_TERMS` (no `"cpu"` or `"modelo"`, e.g., `"Modo local: a separação em qualidade de estúdio pode levar vários minutos."`). Expand `getFriendlyErrorMessage()` with actionable low-disk/OOM guidance.

##### 9. `engine/tests/test_separation_pipeline.py` (`Modify`)
*   **Type / Scope**: Python Backend Test Suite
*   **Proposed Changes**: Add unit/integration tests covering Stage-2 independent lag alignment, low-confidence lag rejection (`r < 0.7` clamps to `0` + warning), Stage-3 `direct_sw_low_conf_fallback`, 3-stage residual sum conservation, `htdemucs_ft.yaml` 4-shard integrity detection, monotonic multi-bar tqdm rollover progress, explicit `sub_stage` forwarding, inter-stage cancellation (`<= 5 s`, 0 orphan processes, 0 leaked `staging/sep_*` / `resep_*` files), and `reseparate_project` calling `detect_key_from_stems_dict` with `sep_res.stems`. Reconcile pre-existing `test_schema_v1_migration_in_list_and_load` (`L188`) to assert `schema_version == 5` (matching `models.py`).

#### Phase 2 — Single-Source Rust DSP Core, Real-Time Engine, Routing, Persistence, Export & UI

##### 10. `dsp_core/Cargo.toml`, `dsp_core/src/contract.rs` (generated), `dsp_core/src/lib.rs`, `dsp_core/src/filters.rs`, `dsp_core/src/room_ir.rs`, `dsp_core/src/channel_strip.rs`, `dsp_core/src/master_bus.rs` (`Create`)
*   **Type / Scope**: Rust DSP Library (`cdylib` + `rlib`, zero external runtime dependencies)
*   **Proposed Changes**:
    *   Configure `crate-type = ["cdylib", "rlib"]` and `[profile.release] panic = "abort"`; wrap native C-ABI entry points in `std::panic::catch_unwind`.
    *   Implement software FTZ for `wasm32` (`if x.abs() < 1e-20 { 0.0 } else { x }`) and NaN/Inf guards.
    *   Implement `filters.rs`: `Float64` RBJ biquads (2nd-order Butterworth HPF `12 dB/oct`, Low Shelf, Mid Peak, High Shelf, Tilt), `Float64` LR4 3-band crossover (`f_low = 200 Hz`, `f_high = 2500 Hz`, invariant `f_high >= 2.0 * f_low`) with matched 2nd-order all-pass phase compensation on the Low band (`<= +/-0.05 dB` flatness across `20 Hz-20 kHz` at unity), and `5-15 ms` parameter smoothing.
    *   Implement `room_ir.rs`: deterministic stereo room IR generator (`duration = 0.28 s`, `pre_delay = 0.008 s`, `tau = 0.065 s`, `HPF 350 Hz`, fixed PRNG seed, `normalize = false`, runtime `sample_rate`).
    *   Implement `channel_strip.rs`: zero-lookahead `ChannelStripCore` (`Polimento 0-100%` stem-aware HPF `25/30/35/90 Hz` + tonal/presence tilt + soft-`tanh` exciter capped `<= 1.8x` with `< -60 dBFS` aliasing + scalar `reverb_send`, 2nd-order HPF + 3-band EQ, RMS downward-expander `Gate` with `2.0 dB` hysteresis/hold/range cap + open/GR telemetry, zero-lookahead stereo-linked soft-knee `Compressor/Limiter`). Bit-exact `0.0` passthrough (`< 0.1%` check overhead) when disabled.
    *   Implement `master_bus.rs`: `MasterBusCore` (Master EQ/Tilt, LR4 3-band stereo-linked limiter/compressor with bypass crossfading GR only rather than dry/wet summing across crossover phase rotation, and true-peak brickwall limiter with fixed constant lookahead `L_master = round(0.003 * sample_rate)` using sidechain-only 4× oversampling).
    *   Expose flat C-ABI in `lib.rs`: `maestro_dsp_abi_version`, `maestro_alloc`, `maestro_free`, `maestro_room_ir_generate`, `maestro_strip_{new,free,set_params,process,reset,get_meters}`, `maestro_master_{new,free,set_params,process,reset,latency_samples,get_meters}` using flat `*const f64` param slices and planar `*mut f32` stereo buffers.

##### 11. `engine/maestro_engine/dsp_contract.json` & `scripts/generate_dsp_contract.py` (`Create`)
*   **Type / Scope**: Shared Contract & Code Generator
*   **Proposed Changes**: Define canonical parameter indices, bounds, defaults, units, stem-specific `Polimento` curves (`drums`, `bass`, `guitar`, `piano`, `vocals`, `other`, `music`), and pure `Simples -> Avançado` macro projection tables in one JSON file. Generator script emits `dsp_core/src/contract.rs`, `engine/maestro_engine/dsp_contract_gen.py`, and `frontend/src/generated/dspContract.ts` (drift-checked via `--check`).

##### 12. `engine/maestro_engine/dsp_models.py` & `engine/maestro_engine/dsp_native.py` (`Create`)
*   **Type / Scope**: Python DSP Schema & `ctypes` Wrapper
*   **Proposed Changes**: Define Pydantic schemas (`PolimentoParams`, `EqParams`, `GateParams`, `CompParams`, `TrackDspSettings` with `customized: bool = False`, `MasterBandParams`, `MasterChainSettings` with `customized: bool = False`) validated against `dsp_contract_gen.py` with `allow_inf_nan=False`. Implement `dsp_native.py` resolving `_native/<os>-<arch>/` relative to `__file__`, verifying `maestro_dsp_abi_version()`, streaming `4096`-sample planar blocks, and exposing `generate_room_ir(sample_rate)` calling `maestro_room_ir_generate`.

##### 13. `engine/maestro_engine/models.py`, `engine/maestro_engine/show_plans.py`, `engine/maestro_engine/show_backup.py` (`Modify`)
*   **Type / Scope**: Python Persistence & Backup Contracts
*   **Proposed Changes**:
    *   `models.py`: Add additive top-level `ProjectMap.track_dsp: Dict[str, TrackDspSettings]` (Pydantic validator and `migrate_project_map()` strictly allowlist keys **`in MUSICAL_TRACK_IDS`**, rejecting `"click"`, `"regencia"`, `"regencia_original"`, and unknown keys), plus `processed_loudness_lufs: Optional[float] = None`, `processed_true_peak_db: Optional[float] = None`, `processed_loudness_dirty: bool = False`, and `processed_loudness_hash: Optional[str] = None`. Extend `ExportRequest` (`L534`) with `apply_track_dsp: bool = True`, `show_master_chain: Optional[MasterChainSettings] = None`, and `global_trim_db: float = 0.0` (reusing existing `vs_trim_db: float = 0.0`).
    *   `show_plans.py`: Add additive top-level `ShowPlan.master_chain: Optional[MasterChainSettings] = None` and `ShowPlan.stage_output_mode: Literal["stereo", "split_lr_guides_left", "split_lr_guides_right"] = "stereo"`. Add `data.setdefault("master_chain", None)` and `data.setdefault("stage_output_mode", "stereo")` in `migrate_show_plan()` (`L114-135`). Refactor `duplicate_show_plan()` (`L180-210`) to use `orig.model_copy(deep=True, update={...})` while still regenerating fresh `item_{uuid}` IDs for every copied `ShowItem`. Keep `_strip_solo_fields()` (`L85-111`) scoped to `default_mix`/`mix_overrides`.
    *   `show_backup.py`: Retain `BACKUP_FORMAT_VERSION = 1`, `MAX_PROJECT_SCHEMA_VERSION = 5`, `MAX_SHOW_SCHEMA_VERSION = 1`; confirm `track_dsp`, `master_chain`, and `stage_output_mode` round-trip through `.maestroshow.zip`.

##### 14. `engine/maestro_engine/loudness.py`, `engine/maestro_engine/exporter.py`, `engine/maestro_engine/server.py` (`Modify`)
*   **Type / Scope**: Python Loudness, Export & FastAPI Server
*   **Proposed Changes**:
    *   `loudness.py`: Extend `compute_show_trim_db(..., limiter_active: bool = False, max_boost_db: float = 6.0)` so active Show Master limiting relaxes raw `true_peak_db` clamping behind a bounded boost guardrail. Add `measure_project_processed_loudness()` running `dsp_native` `ChannelStripCore` + deterministic room IR + `ffmpeg ebur128` over musical stems only (with single-flight cancel/coalesce and `processed_loudness_hash`).
    *   `exporter.py`: Process musical stems through `dsp_native` `ChannelStripCore` + deterministic room IR convolution when `apply_track_dsp=True`. Apply per-track `track_gains` **post-`ChannelStripCore`**, recompute `linked_gain` post-strip for `04..09`, and apply `global_trim_db` post-strip on `04..09` and **post-`MasterBusCore`** on `10_VS_Mix_Sem_Click.wav`. On `10_VS_Mix_Sem_Click.wav`, sum processed musical stems (respecting `exclude_vocals_from_vs_mix`) + shared room IR bus -> apply existing `ExportRequest.vs_trim_db` -> stream through `MasterBusCore` -> feed `L_master` zero samples after EOF and discard the first `L_master` output samples -> write with `peak_limit=False` (no double limiting). Copy raw untouched WAV bytes for `01_Click.wav` and `02_Regencia.wav` when format/gain match (otherwise `peak_limit=False`), skip `peak_limit=True` on `03_Click_e_Regencia.wav` unless clipping, and include `track_dsp` in exported `mapa_vs.json` (when emitted).
    *   `server.py`: Add `PUT /api/projects/{project_id}/dsp` (`400` on keys not in `MUSICAL_TRACK_IDS`, `409` on `has_active_stage_or_playback_lease()` covering both `"playing"` and `"show_mode"`, no WAV re-render, triggers single-flight background post-DSP loudness refresh). Update `POST /api/projects/{project_id}/export` to forward `apply_track_dsp`, `show_master_chain`, and `global_trim_db`.

##### 15. `frontend/src/audio/channelStripWorklet.ts`, `frontend/src/audio/masterBusWorklet.ts`, `frontend/src/audio/integerDelayWorklet.ts`, `frontend/src/audio/dspWorklets.ts` (`Create`), `frontend/vite.config.ts`, `package.json`, `electron-builder.yml` (`Modify`)
*   **Type / Scope**: AudioWorklet Modules, Build & Electron Packaging
*   **Proposed Changes**:
    *   Author bundled `AudioWorkletProcessor` wrappers around `dsp_core.wasm` (`ChannelStripWorklet`, `MasterBusWorklet`) with zero heap allocations inside `process()`, pre-allocated planar WASM scratch views, ABI version check, and `30 Hz` meter throttling.
    *   Author `integerDelayWorklet.ts` (~25-line ring-buffer `AudioWorkletProcessor` applying exact integer sample delay `L_master`).
    *   Expose `loadDspWorklets(ctx)` returning a cached `workletsReadyPromise`: main thread runs `fetch("/wasm/dsp_core.wasm")` and transfers the `ArrayBuffer` via `MessagePort.postMessage` into the worklets (never calling `fetch()` inside `AudioWorkletGlobalScope`).
    *   Stage WASM to `frontend/public/wasm/dsp_core.wasm` and native libs to `engine/maestro_engine/_native/<os>-<arch>/`. Add root `package.json` `build:dsp` script chained before `build:frontend` and `dist:*`. Confirm `electron-builder.yml` includes `frontend/dist/**/*` and `engine/maestro_engine` (`_native/`).

##### 16. `frontend/src/audio/MultitrackAudioEngine.ts` (`Modify`)
*   **Type / Scope**: Web Audio Engine
*   **Proposed Changes**:
    *   Await `workletsReadyPromise` before wiring/playing.
    *   Pre-allocate persistent **7 WASM `ChannelStripWorklet` instances** (`6` musical stems + `1` `music` track) once inside `ensureContext()`; guides (`click`, `regencia`, `regencia_original`) use plain `GainNode + PanMatrix` slots (`regencia_original` shares `regencia`'s slot). On `installBuffers()` / `activatePreloaded()`, ramp strip gains down over `10 ms`, reset DSP states, recreate/swap the `ConvolverNode` to flush prior reverb tails, update parameters via `setTargetAtTime`, and swap only `AudioBuffer` references.
    *   Place `ChannelStripWorklet` before `tr.gainNode`; tap `room send GainNode` **post-`tr.gainNode`** (pre-`pan`) into `SharedStereoRoomBus` (`ConvolverNode`, `normalize = false`, IR from `dsp_core` at `ctx.sampleRate`).
    *   Place `songLoudnessTrimLinear` on `musicBusGain` (pre-`MasterBusWorklet`) and move `globalTrackTrimLinear` (`-6 dB` default, `L2054`) onto `musicGlobalTrimGain` (**post-`MasterBusWorklet`**).
    *   Insert `MasterBusWorklet` (`L_master`) on `musicBus`, replace `DelayNode` with `IntegerDelayWorklet(L_master)` on `guideBus`, replace `guideSafetyLimiter` (`DynamicsCompressorNode`, `L360-380`) with a zero-lookahead clamp (removing `masterSafetyLimiter` symmetrically), and route both buses into `StageOutputRouter` (`"stereo"`, `"split_lr_guides_left"`, `"split_lr_guides_right"`) before `ctx.destination`.
    *   Update all **11** source attachment and teardown sites: `play`, `performQuantizedSplice`, `hotSwapTrack`, `swapMusicalStemsBatch`, `disposeActiveTracks`, `dispose`, `ensureRegenciaTrackNode` (`L933`), `applyActiveRegenciaSourceLive` (`L952-1014`), `scheduleSparseRegenciaFrom` (`L1105-1162`), `playVoicePreview` (`L1729-1750`), and `playCountInSequencePreview` (`L1755-1795`).

##### 17. `frontend/src/types.ts`, `frontend/src/api.ts`, `frontend/src/utils/loudness.ts`, `frontend/src/hooks/useStudioHistory.ts`, `frontend/src/hooks/useShowMode.ts`, `frontend/src/App.tsx` (`Modify`)
*   **Type / Scope**: Frontend State, API & History
*   **Proposed Changes**: Mirror `TrackDspSettings`, `MasterChainSettings`, `StageOutputMode`, and `processed_loudness_*` in `types.ts`; add `updateProjectDsp()` in `api.ts`; mirror `limiterActive` / `maxBoostDb` parameters in `computeShowTrimDb()`. Add `{ domain: "track_dsp"; trackDsp: Record<string, TrackDspSettings> }` to `StudioHistoryState` with `beginDspGesture` / `commitDspGesture` and a single-flight latest-wins save queue. Extend `useShowMode.ts` `updateShowSettings` (`L622-637`) type signature with `"master_chain"`, `"stage_output_mode"`, and optional `coalesceKey` for slider gesture coalescing. Keep Estúdio master bus neutral/transparent and `StageOutputRouter` in `"stereo"` unless `"Preview Master do Show"` (default `OFF`, non-persisted) is enabled.

##### 18. `frontend/src/components/TrackTreatmentDrawer.tsx`, `frontend/src/components/ShowMasterPanel.tsx` (`Create`) & `frontend/src/components/TrackHeader.tsx`, `frontend/src/components/ShowSetlistPanel.tsx`, `frontend/src/components/ExportInspector.tsx`, `frontend/src/uiLabels.ts` (`Modify`)
*   **Type / Scope**: React UI Components & Labels
*   **Proposed Changes**:
    *   `TrackTreatmentDrawer.tsx`: Estúdio-only drawer for musical tracks with one `Simples` / `Avançado` toggle, `Polimento (0-100%)`, `Timbre / EQ`, `Limpeza de Vazamento / Gate` (with open/GR meter), `Controle de Dinâmica / Comp`, `"Personalizado"` badge when returning to `Simples` after `Avançado` edits, and `Comparar original` A/B button.
    *   `ShowMasterPanel.tsx`: Show Mode panel for `Master do Show` with one `Simples` / `Avançado` toggle, unified `Alvo LUFS` control (`Nivelar Volume do Show` / `Normalização LUFS`), `EQ/Tilt`, `Limiter Multibanda` + `Ceiling dBTP` + live GR meters, `Saída de Palco` selector (`Estéreo`, `Palco E/D (Guias E · VS D)`, `Palco E/D (VS E · Guias D)`), and explicit notice that `Click` and `Regência` are excluded.
    *   `TrackHeader.tsx`, `ShowSetlistPanel.tsx`: Omit treatment controls from all `GUIA` tracks; show compact read-only active badges in Show Mode and lock all DSP/master/`stage_output_mode` editing while `isPlaying || stageLocked`.
    *   `ExportInspector.tsx`: Separate per-track fader `track_gains` (post-`ChannelStripCore`) from `global_trim_db` (`L49, L96-100`), add toggle for treated vs. dry individual musical stems (default treated, `apply_track_dsp = True`), and note that `Master do Show` applies exclusively to `10_VS_Mix_Sem_Click.wav`.
    *   `uiLabels.ts`: Enforce zero `"bypass"`, `"dsp"`, `"cpu"`, `"modelo"`, or ML/infra terms across all visible strings.

##### 19. Test Suites (`Create` / `Modify`)
*   `dsp_core/tests/parity_tests.rs` (`Create`): LR4 unity flatness (`<= +/-0.05 dB`), LR4 bypass phase safety, zero-latency strip check, deterministic room IR check, denormal/NaN safety (`<= 1.1x` render time over `30 s` silence), `Polimento 0%` bit-exact null test.
*   `engine/tests/test_dsp_export_parity.py` (`Create`): invokes compiled `frontend/public/wasm/dsp_core.wasm` via Node.js (`WebAssembly.instantiate` through `subprocess`) against native Python `ctypes` (`<= 0.3 LU`, `<= 0.5 dB` 1/3-octave RMS), `0`-sample alignment vs `01_Click.wav`, `vs_trim_db` + `global_trim_db` gain-staging parity, dry vs treated export toggle, guide bit-exact integrity, and `mapa_vs.json` `track_dsp` inclusion.
*   `engine/tests/test_loudness.py`, `engine/tests/test_shows.py`, `engine/tests/test_show_backup.py` (`Modify`): `limiter_active` trim clamping, `processed_loudness_hash` single-flight behavior, `duplicate_show_plan` preserving `master_chain` + `stage_output_mode` with fresh `item_{uuid}` IDs, `PUT /api/projects/{id}/dsp` (`400` on `"click"`, `"regencia"`, `"regencia_original"`, `409` under both `"playing"` and `"show_mode"` leases), and `.maestroshow.zip` round-trip preserving `track_dsp`, `master_chain`, and `stage_output_mode`.
*   `frontend/src/audio/__tests__/MultitrackAudioEngine.dsp.test.ts` (`Create`) & `frontend/src/__tests__/dejargon.test.ts` (`Modify`): Vitest harness executing compiled WASM in Node alongside mocked `AudioContext` graph wiring assertions (sync impulse lag, post-fader room send mute/solo check, zero Click/Regência bleed null test, `StageOutputRouter` Split E/D isolation, `60 s` CPU budget, transition transient `< -50 dBFS`), and `dejargon` compliance for all new UI components.

### Verification Plan

*   **Compilation / Build**:
    *   `cargo test --manifest-path dsp_core/Cargo.toml`
    *   `cargo build --manifest-path dsp_core/Cargo.toml --release --target wasm32-unknown-unknown`
    *   `cargo build --manifest-path dsp_core/Cargo.toml --release`
    *   `python3 scripts/generate_dsp_contract.py --check`
    *   `npm --prefix frontend run build`
*   **Unit & Integration Tests**:
    *   `PYTHONPATH=engine engine/.venv/bin/pytest -q engine/tests/test_separation_pipeline.py engine/tests/test_dsp_export_parity.py engine/tests/test_loudness.py engine/tests/test_shows.py engine/tests/test_show_backup.py engine/tests/test_exporter.py` (includes reconciled `test_schema_v1_migration_in_list_and_load` asserting `schema_version == 5` and Node.js WASM parity runner)
    *   `npm --prefix frontend run test -- --run` (including `dejargon.test.ts` and `MultitrackAudioEngine.dsp.test.ts`)
*   **Mandatory Objective Audio Acceptance Gates**:
    1.  **Zero Audio Drift**: `|lag(musicBus, guideBus)| <= 1` sample across `{44.1 kHz, 48 kHz, 96 kHz}` × `{DSP OFF / mixed / all ON}` × `{Polimento 0/50/100%}` × `{Master Limiter OFF/ON}`; `0`-sample export alignment vs `01_Click.wav`.
    2.  **Zero Click / Regência Bleed & Split E/D Isolation**: Isolation null test (`0 dBFS` guides, silent music, maxed DSP/limiter, `guideBusGain = 0`) yields `max(|output|) == 0.0`. Non-modulation null test (`>= 12 dB` Master Limiter GR on music + `-6 dBFS` click/regência) yields `(extracted_guide - dry_guide)` residual peak `<= -90 dBFS`. Split de Palco E/D (`split_lr_guides_left` and `split_lr_guides_right`) confirms zero musical bleed (including stereo reverb and hard-panned stems) into the guide channel.
    3.  **Multiband LR4 Flatness**: Unity sweep/impulse with `0 dB` GR stays within `+/-0.05 dB` across `20 Hz-20 kHz`.
    4.  **Real-Time CPU & Stability**: `60 s` stereo render with 7 active `ChannelStripWorklet`s + `MasterBusWorklet` + `IntegerDelayWorklet` + meters finishes in `< 6.0 s` wall clock (`< 10%` single-core budget), `0` NaN/Inf outputs, `30 s` digital silence render time `<= 1.1x` active render time, live transition transients `< -50 dBFS`.
    5.  **Cross-Engine Export Parity**: WASM (via Node.js) vs native Python `ctypes` render agrees within `<= 0.3 LU` integrated loudness and `<= 0.5 dB` 1/3-octave band RMS.
    6.  **3-Stage Cancellation & Progress**: Cancel at shard download, Stage 1, inter-stage handoff, `SIGSTOP`-paused Stage 2, and Stage 3 -> worker group exits `<= 5 s`, `0` orphan processes, `0` leaked `staging/sep_*` or `resep_*` files, strictly non-decreasing progress across all 4 `htdemucs_ft` shards/bags.
