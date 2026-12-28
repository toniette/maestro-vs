# MaestroVS Competitive Evolution Spec (Waves 2–4)

* **Author:** Elephant Council Adjudicator
* **Status:** Approved by EGM Council
* **Date:** 2026-12-28
* **Depends On:** Wave 1 (`docs/designs/draggable_count_in_and_regencia_variations.md`, `ProjectMap.schema_version = 5`)

--------------------------------------------------------------------------------

## Overview

Wave 1 makes MaestroVS's `Regência` authoring and count-in workflow exact and expressive. This unified spec defines **Waves 2–4**—three incremental delivery waves requiring no native C++ Electron rebuilds and no paid external APIs—turning MaestroVS into a stage-ready live multitrack player tailored for worship, sertanejo, baile, pagode, and touring bands.

### Environment Split (Manifest Ranges vs. Verified Local Snapshot — `2026-12-28`)
* **Manifest semver declarations**: `package.json:20` `"electron": "^33.2.0"`, React `18.3.1`, TypeScript `5.7.2`, Vite `6.0.3`, Python FastAPI (`engine/maestro_engine/server.py`).
* **Verified local machine snapshot** (`2026-12-28`): Electron lock `33.4.11` (Chromium 130), `rubberband --version` → `3.3.0`, `ffmpeg -version` → `n8.0.1-48-g0592be14ff-20260116` (includes `ebur128`), `numpy 2.5.5`, `scipy 1.18.1`, `soundfile 0.14.0`. (`pyloudnorm` is not installed and is not added.)
* **Reused engine infrastructure**: `MultitrackAudioEngine` (`PanMatrixNodes`, `PreloadedSlot`, `estimateBufferBytes`, `computePanMatrix`, `hotSwapTrack`), `JobQueueManager`, `archive_utils.py` (`validate_zip_member_safety`), `show_plans.py` (`SAFE_ID_RE`), `tempo_quantizer.py` (`run_rubberband_cli`), and `dejargon.test.ts` (extended in Wave 1).

--------------------------------------------------------------------------------

## Goals

* **Wave 2 (Security Baseline, Live Stage Safety, Loudness, Show HUD & Memory Hygiene)**:
  * Close the P0 `project_id` / `track_id` path traversal across all `/api/projects/{project_id}/*` endpoints via a single `validate_project_id()` choke point before adding Wave 2/3 routes.
  * Deliver a two-stage clickless **Panic Fade-Out** (`Shift+Esc` + button; optional Click/Regência preservation) plus `10 ms` anti-pop linear retirement ramps on `stop()`, `pause()`, and `seek()`.
  * Separate the **Guide Bus** (`click`, `regencia`, `regencia_original`) from the **Music Bus** with independent safety limiting so PA master volume, LUFS trim, `globalTrackTrimDb`, and panic fades never attenuate or duck Click/Regência.
  * Measure integrated **LUFS** and **True Peak (`dBTP`)** per song via `ffmpeg ebur128` (`:framelog=quiet`) and apply non-destructive Show-level loudness normalization (`-14`, `-12`, `-10` LUFS) bounded to `ceiling_dbtp = -1.0`.
  * Support configurable **Auto-Advance with inter-song countdown** (manual-play default, stops at `break` dividers, skips `section` dividers) plus conditional HTTP caching (`?v=<versionKey>`).
  * Add **Stage Safe Lock (`Travar Palco`)** and guard live-playback hazards (mode switch, show switcher/delete, `C`/`R`/`V`/`P`/`Ctrl+Z`/`Ctrl+O`/`Enter`/`Home`, `Space` button focus, unpersisted `master_volume`, `mixScope="show"` override shadowing across both `applyShowMixChange` and `applyShowPresetAllTracks`).
  * Provide a 2-tier, high-contrast **Show Stage HUD (`Modo Palco`)** with Screen Wake Lock, Fullscreen toggle, and quick Mute controls.
  * Eliminate verified `AudioBuffer`/clip leaks and reduce per-song PCM footprint via mono `click` decoding and skipping full `regencia.wav` decode in sparse mode under a hardened `PreloadedSlot | null` (`1.4 GiB` cap).
* **Wave 3 (Live Quantized Section Loop/Vamp, Jump-to-Section & Key Transposition)**:
  * Enable `backgroundThrottling: false` in `electron/main.js` and replace `rAF` loop polling with a `25 ms` `setInterval` / `120 ms` Web Audio lookahead scheduler driving bar-quantized **Section Loop/Vamp** (`∞` repeat + clean bar/section-end exit) and lookahead-windowed **dynamic Regência filtering** in Studio and Show Mode.
  * Expose clickable **Quantized Jump-to-Section Pills** in `StageHud` (and compact timeline view).
  * Add song musical key metadata and offline per-project **semitone transposition (`-6..+6`)** via parallel `rubberband -3 -p` subprocesses in the `heavy` job lane (`-F` strictly on `vocals`, `drums` opt-in keyed in cache path, `click`/`regencia`/`regencia_original` untouched, per-variant peak limiting + LUFS measurement, atomic batch swap).
* **Wave 4 (Hardware Control, Audio Output Routing & Show Portability)**:
  * Add **Web MIDI API** foot-controller/pad mapping with Learn mode, Realtime filtering, `PC`/`CC`/`Note On`/`Note Off` semantics, rising-edge `100 ms` debounce, hotplug support, and `localStorage` persistence.
  * Add an **Audio Output Device selector** (`AudioContext.setSinkId` with `SinkableAudioContext` type guard), origin-scoped audio-only Electron permissions, and hot-unplug fallback to system default.
  * Add portable **Show Plan Backup/Export ZIP (`.maestroshow.zip`)** in `metadata` and `full` modes using a backup-specific `inspect_show_backup_archive()` validator, `regencia_wav_dirty` materialization flush, `transpositions/` exclusion with `cached_transpositions = []` reset, SHA-256 verification, schema migration on import, and conflict-free `"create_new"` restore.

## Non-Goals

* Native C++ audio addons (`ASIO`, `CoreAudio` discrete `>2ch` output routing, `PortAudio` bindings).
* Real-time uncached mid-song pitch-shifting or live stem time-stretching (`AudioWorklet`/WASM DSP).
* Ambient 12-key pad/drone player, chord detection lane, or synced lyrics/teleprompter.
* LAN companion WebSocket remote control or dual-laptop redundancy (`AbleNet` / `PlayAudio12` pilot tone).
* MIDI Out timeline automation or SMPTE/LTC timecode emission.
* Streaming multitrack stems via `<audio>` tags (breaks sample-accurate phase alignment in Chromium).
* Paid external cloud APIs or cloud sync/accounts.
* Packaging overhaul (`electron-builder.yml` Python/binary bundling) and `LocalDemucsBackend` stderr pipe-drain fix (`separation_backends.py:702–719`), tracked in a **parallel release-engineering track**.

--------------------------------------------------------------------------------

## Critical User Journeys (Waves 2–4)

* **CUJ-W2-1 (Emergency Panic & Bus Isolation)**: While playing a Show song in `Palco E/D`, triggering `Pânico` (`Shift+Esc` or button) fades musical tracks smoothly to silence over `2.5s` while Click/Regência stay audible in Left ear (with `keep_guides_on_panic = true`). Pressing `Pânico` a second time mid-fade hard-cuts immediately with a `10 ms` linear anti-pop ramp.
* **CUJ-W2-2 (Stage Lock & Auto-Advance)**: With `Travar Palco` enabled during playback, `#btn-mode-studio`, Show `<select>`, `Palco E/D`, `Enter`/`Home`, `C`/`R`/`V`, and delete buttons are inert, and `Space` toggles Play/Pause regardless of last-clicked button. With `Avanço automático` (`4s`), ending Song 1 starts the interactive countdown (`Cancelar` / `Começar agora`), skips `section` dividers, and stops cleanly at `break` dividers.
* **CUJ-W3-1 (Live Chorus Vamp & Quantized Jump)**: In `Modo Palco` (even with window unfocused), toggling `Repetir parte` (`L`) loops `Refrão` seamlessly on exact bar boundaries while silencing forward cues targeting `>= loopEndSec - 0.05`. Clicking `Ponte` queues a bar-quantized jump executing at the next downbeat with a `5–8 ms` equal-power crossfade.
* **CUJ-W3-2 (Pre-Show Key Shift)**: Stepping a song `-2 st` runs a background `Ajustando tom` job producing `transpositions/m2/` (`vocals` with `-F`, `drums` bypassed unless toggled, `click`/`regencia` shared). On completion while stopped, musical stems swap atomically with zero bitonal overlap.
* **CUJ-W4-1 (Foot Control, Output Unplug & Backup Restore)**: Musician maps a MIDI footswitch via `Aprender botão`, unplugs a USB audio interface mid-rehearsal (receiving fallback toast returning to `Saída padrão do sistema`), exports `Completo (com áudios)` `.maestroshow.zip` (containing >64 WAVs across 10+ songs), and imports it on a second machine via `"create_new"` without overwriting existing library projects.

--------------------------------------------------------------------------------

## Resolved Architecture Choices & Schema Strategy

### 1. Schema Versioning (`ProjectMap = v5`, `ShowPlan = v1`, Backup `format_version = 1`)

* **Wave 1** bumps `ProjectMap.schema_version` **`4 → 5`** (one-shot migration retiring runtime `include_count_in`).
* **Waves 2–4 keep `ProjectMap.schema_version = 5` and `ShowPlan.schema_version = 1`** using strictly additive optional fields with backwards-compatible defaults (default Pydantic `BaseModel` behavior uses `extra="ignore"`, so older `v5` binaries safely ignore added keys):
  * **`ProjectMap` (`schema_version = 5`, additive)**:
    * Wave 2: `loudness_lufs: Optional[float] = None`, `true_peak_db: Optional[float] = None`, `musical_key: Optional[str] = Field(default=None, max_length=16)`.
    * Wave 3: `transpose_semitones: int = Field(default=0, ge=-6, le=6)`, `transpose_drums: bool = False`, `cached_transpositions: List[TranspositionCacheEntry] = Field(default_factory=list)` (where `TranspositionCacheEntry` = `{ semitones: int, transpose_drums: bool, dir_key: str, loudness_lufs: Optional[float], true_peak_db: Optional[float] }`).
  * **`ShowPlan` (`schema_version = 1`, additive)**:
    * Wave 2: `target_lufs: Optional[float] = Field(default=None, ge=-24.0, le=-6.0)`, `auto_advance: bool = False`, `auto_advance_countdown_sec: int = Field(default=4, ge=0, le=30)`, `keep_guides_on_panic: bool = True`.
    * Wave 3 (`ShowSongItem`): `transpose_semitones: Optional[int] = Field(default=None, ge=-6, le=6)`.
    * Wave 2 (`ShowSongItem`): `manual_trim_db: float = Field(default=0.0, ge=-18.0, le=12.0)`.
    * *Explicitly deferred (YAGNI)*: `stage_lock_default`, `auto_advance_override`, `countdown_sec_override` (`break` dividers already halt `auto_advance`).
    * *Strictly `localStorage`-only (not persisted in `ShowPlan`)*: `maestro_midi_mappings_v1`, `maestro_audio_output_id`, `maestro_guide_volume_v1`.
  * **Backup Archive (`manifest.json`)**: `"format_version": 1`, `"project_schema_version": 5`, `"show_schema_version": 1`.

### 2. Audio Bus Graph (`PanMatrixNodes` Preserved + Independent Safety Limiters)

MaestroVS uses **custom 4-gain `PanMatrixNodes`** (`ChannelSplitterNode → gainLL/gainRL/gainLR/gainRR → ChannelMergerNode`, `MultitrackAudioEngine.ts:137,590–615`) for unity-preserving dual-mono folding—**not** `StereoPannerNode`. Exact graph:

```text
Musical tracks (MUSICAL_TRACK_IDS; excludes click, regencia, regencia_original):
  source → fadeGain → gainNode (× globalTrackTrimLinear × songLoudnessTrimLinear)
         → PanMatrixNodes → musicBusGain → musicPanicGain
         → masterGain → [masterMeterTap] → previewFadeGain
         → masterSafetyLimiter (DynamicsCompressorNode -0.5 dB / 20:1)
         → ctx.destination

Guide tracks (click, regencia, regencia_original) + voice/count-in previews:
  source → fadeGain → gainNode → PanMatrixNodes
         → guideBusGain (× guideVolume, default 0.501 = -6.0 dB)
         → guidePanicGain
         → guideSafetyLimiter (independent DynamicsCompressorNode -0.5 dB / 20:1)
         → ctx.destination
```

* **Zero cross-channel ducking**: Music kick peaks on R never pass through `guideSafetyLimiter` and therefore never duck Click/Regência on L in `Palco E/D`.
* **Zero silent `+6 dB` shift on upgrade**: `MultitrackAudioEngine.globalTrackTrimDb` defaults to `-6` (`L227`). Initializing `guideVolume` (`localStorage` `maestro_guide_volume_v1`, range `0..1.5`, adjustable via `Volume Click/Regência` in `StageSettingsModal`) to **`0.501` (`-6.0 dB`)** preserves the exact legacy relative balance between Click/Regência and music while fully decoupling guides from PA `masterVolume`, `globalTrackTrimDb`, LUFS auto-trim, and panic fade.
* **No `exponentialRampToValueAtTime(0)`**: All ramps to silence use `linearRampToValueAtTime(0.0, ...)` anchored from `param.value`.

### 3. Memory Strategy (`PreloadedSlot | null`, `1.4 GiB`, Decode-Before-Dispose)

Float32 stereo PCM RAM formula (`duration_sec * sample_rate * 2 * 4 * track_count`):
* `44.1 kHz` (`models.py:177` default): 4-min 7-track song ≈ `565.3 MiB`; 8 tracks ≈ `646.0 MiB`.
* `48 kHz`: 4-min 7-track song ≈ `615.2 MiB`; 8 tracks ≈ `703.1 MiB` (plus optional `regencia_original`: `80.6–87.9 MiB`).

To avoid YAGNI multi-slot LRU complexity while supporting seamless 2-song lookahead preload:
1. Keep **`PreloadedSlot | null`** (active + next, 2 slots max; drop `cacheSlots: Map`).
2. Decode `click` as **1-channel mono** (already upmixed cleanly by `createPanMatrix` `L591–594`) and **skip decoding full `regencia.wav` when `regenciaSparseEnabled` is active**, saving `~121–176 MiB` per 4-min song.
3. Set `MAX_PRELOAD_TOTAL_BYTES = 1.4 * 1024 * 1024 * 1024` (`1.4 GiB`); any single song exceeding `1.4 GiB` still loads and plays directly with preload disabled.
4. **Atomic decode-before-dispose**: decode all incoming tracks first (aborting the load if any non-optional track fails; optional `regencia_original` degrades safely); dispose previous active buffers strictly inside `installBuffers()` after decode succeeds, preserving rollback on network/404 failure.
5. Fix the 6 real leaks: count `regenciaOriginalBuffer` in `activeBytes`, discard decoded buffers on abort before `installBuffers()`, cap `regenciaClipBuffers` at 256 LRU entries (pinning active preview keys), call `invalidateCache()` on Show→Studio, reset `meterStates` on song swap, null `tr.source.buffer = null` in `stopSourcesOnly()`, and disconnect bus nodes + clear `ctx.onstatechange = null` in `dispose()`.

### 4. LUFS Measurement (`ffmpeg ebur128` Directly From Disk Files)

* Pass `tracks/*.wav` directly (excluding `click`, `regencia`, `regencia_original`):
  `ffmpeg -nostats -i stem1.wav -i stem2.wav ... -filter_complex amix=inputs=N:normalize=0,ebur128=peak=true:framelog=quiet -f null -` (`timeout=60s`).
* Eliminates raw PCM pipe RAM doubling (`2×` WAV size) and parses `I:` and `Peak:` strictly **after** the `Summary:` header.
* Missing `ffmpeg` or silent audio (`-inf`) returns `(None, None)` and surfaces `"Análise de volume indisponível neste computador"`.

### 5. Key & Transposition Precedence & Cache Key

* Canonical original key: `ProjectMap.musical_key` (`ShowSongItem.key` acts as read-only display fallback when `musical_key` is null).
* Effective transposition: `effectiveSemitones = item.transpose_semitones ?? project.transpose_semitones ?? 0` (**never summed**).
* Directory & cache key: `transpositions/<m|p><abs>[_d]` (e.g., `m2`, `m2_d`, `p1`) so toggling `transpose_drums` never serves stale drum-exempt WAVs.
* Formant flag (`-F`): passed **strictly for `vocals`** (`music` unseparated Simple VS omits `-F` to avoid robotic artifacts on drums+harmony).
* Live Show cache-miss fallback: immediately load and play `0 st` with non-blocking toast `"Tom desejado ainda não preparado — tocando no tom original"`. Never run `rubberband` synchronously during Show playback.

### 6. Show HUD Component Placement Matrix

| Element | `Modo Palco` (`StageHud.tsx`, default in Show) | Compact Timeline View (Show, stopped toggle) | Studio Mode |
| :--- | :--- | :--- | :--- |
| Transport (`Play`/`Pause`/`Stop`/`Pânico`/`Travar Palco`) | `TopTransportBar` | `TopTransportBar` | `TopTransportBar` (no lock) |
| Oversized Timer, Active/Next Section, Upcoming Regência | `StageHud` (Band 1) | `TopTransportBar` compact readout | `TopTransportBar` + Timeline |
| Quantized Section Pills + `∞` Vamp | `StageHud` (Band 1) | `TopTransportBar` compact strip | `TimelineWorkspace` header |
| Quick Mutes (`Click`, `Regência`, `Voz`, `VS`) | `StageHud` (Footer) | Track Headers | Track Headers |
| WakeLock, Fullscreen, `Tom` badge | `StageHud` (Footer; notes/edits hidden when `stageLocked`) | `ShowSetlistPanel` | `RegionInspector` (`KeyTransposeControl`) |
| Raw LUFS readout (`-14,2 LUFS · +0,2 dB`) | Hidden (clean stage rows) | `ShowSetlistPanel` Edit/Settings only | `ExportInspector` |

### 7. Alternatives Considered

* **Multi-slot `cacheSlots: Map` LRU**: Rejected (YAGNI under `1.4 GiB` cap where only active + next song fit; `PreloadedSlot | null` + mono `click` + leak fixes solve the real memory issue).
* **Bare `Esc` for Panic Fade**: Rejected (conflicts with `shortcuts.ts:48–50` `"escape"`, exits Fullscreen, cancels modals/Wave 1 drags). `Shift+Esc` is conflict-free.
* **`pyloudnorm` pip package or float32 stdin pipe to `ffmpeg`**: Rejected (`pyloudnorm` not installed; disk-input `amix` + `ebur128:framelog=quiet` uses zero extra RAM/deps).
* **Packing `transpositions/` inside `.maestroshow.zip`**: Rejected (bloats backups by GBs and breaks cross-machine cleanliness; reset `cached_transpositions = []` on archive copy and regenerate on demand).
* **Per-track `hotSwapTrack` loop for transposition**: Rejected (causes transient bitonal stems mid-swap; use atomic `swapMusicalStemsBatch`).
* **Reusing `archive_utils.inspect_zip_archive()` for Show Backups**: Rejected (caps at 64 audio files / 4 GiB, rejects `.json` and 0-audio archives); instead promote `validate_zip_member_safety()` to public and add `inspect_show_backup_archive()`.

--------------------------------------------------------------------------------

## Dependency Graph

```text
Wave 1 (1a + 1b · ProjectMap v4 → v5 · dejargon.test.ts scanner upgraded)
  Draggable Count-In, Dual-Frame Math, Two-Pass Scheduler, Catalog & TTS Breaker
          │
          ▼
Wave 2 (P0 Security + ProjectMap v5 additive + ShowPlan v1 additive)
  validate_project_id (SAFE_ID_RE) & track_id allowlist  [prerequisite for Wave 2/3 routes]
  Guide/Music Bus Split (`PanMatrixNodes`) → Panic (`Shift+Esc`) & Linear Anti-Pop Ramps
  `ffmpeg ebur128` LUFS + unified `compute_show_trim_db` + `03_Click_e_Regencia.wav` fix
  Auto-Advance (`crossedBreak`) + Conditional HTTP Caching (`?v=`) + `PreloadedSlot` `1.4 GiB`
  Stage Safe Lock (`Travar Palco`) + Live Guards + 2-Tier `StageHud` (`Modo Palco`)
          │
          ▼
Wave 3 (`backgroundThrottling: false` + `heavy` job lane)
  25ms/120ms Lookahead Quantized Loop/Vamp + Lookahead Sparse Regência Filter
  Quantized Jump-to-Section Pills (`StageHud` + Timeline)
  `musical_key` + Parallel `rubberband -3 -p` (`run_rubberband_cli`, `transpose_drums` key, batch swap)
          │
          ▼
Wave 4 (binds Wave 2–3 actions + hardened ZIP backups)
  Web MIDI API Learn & Foot Controller (`midiController.ts`, origin-scoped `'midi'`)
  Audio Output Device Selector (`setSinkId`, `SinkableAudioContext`, hot-unplug fallback)
  Portable `.maestroshow.zip` (`inspect_show_backup_archive`, `regencia_wav_dirty` flush, migrations)
```

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Wave 2 — Security Baseline, Live Stage Safety, Loudness, Show HUD & Memory Hygiene

#### Backend (`engine/maestro_engine/`)
| Action | File | Exact Changes & Contracts |
| :--- | :--- | :--- |
| **Modify** | `pipeline.py` | **Security choke point**: add `validate_project_id(project_id: str) -> str` (`SAFE_ID_RE` + `resolve().is_relative_to(base_dir.resolve())`, raising `ValueError` → HTTP `400` in routes) and call it inside `get_project_dir()` (`L100`). **Loudness**: after `_render_tracks_to_dir` in `run_full_pipeline`, `run_multitrack_pipeline`, `rerender_regions_and_quantization`, `reseparate_project`, and `reanalyze_project_from_raw_stems`, measure `loudness_lufs` / `true_peak_db` (skip on `rerender_guides_only`). Add `analyze_project_loudness(project_id, base_dir)`. |
| **Create** | `loudness.py` | `measure_loudness_ebur128_files(wav_paths: Sequence[Path], timeout_sec: float = 60.0) -> Tuple[Optional[float], Optional[float]]` — invokes `ffmpeg -nostats -i ... -filter_complex amix=inputs=N:normalize=0,ebur128=peak=true:framelog=quiet -f null -`, parses `I:` and `Peak:` strictly after `Summary:`, returns `(None, None)` on silent/`-inf`/missing `ffmpeg`. `measure_project_vs_loudness(pdir, project)` collects present `MUSICAL_TRACK_IDS` WAVs (excluding `click`, `regencia`, `regencia_original`). `compute_show_trim_db(loudness_lufs, true_peak_db, target_lufs, manual_trim_db=0.0, ceiling_dbtp=-1.0) -> float` — exact 5-arg signature mirrored in TS: if `target_lufs is None`, starts from `manual_trim_db`; else `(target_lufs - loudness_lufs) + manual_trim_db` (when `loudness_lufs` is present); clamps to `[-18.0, 12.0]` and `ceiling_dbtp - true_peak_db` when `true_peak_db` is present. |
| **Modify** | `models.py` | Keep `schema_version = 5`. Add additive optional fields on `ProjectMap`: `loudness_lufs: Optional[float] = None`, `true_peak_db: Optional[float] = None`, `musical_key: Optional[str] = Field(default=None, max_length=16)`. Add `vs_trim_db: float = 0.0` on `ExportRequest`. |
| **Modify** | `show_plans.py` | Keep `schema_version = 1`. Add on `ShowPlan`: `target_lufs: Optional[float] = Field(default=None, ge=-24.0, le=-6.0)`, `auto_advance: bool = False`, `auto_advance_countdown_sec: int = Field(default=4, ge=0, le=30)`, `keep_guides_on_panic: bool = True`. Add on `ShowSongItem`: `manual_trim_db: float = Field(default=0.0, ge=-18.0, le=12.0)`. Update `migrate_show_plan()` (`setdefault`) and `duplicate_show_plan()` (`L163–191`) to copy every new field verbatim. |
| **Modify** | `exporter.py` | Remove hardcoded `0.85`/`0.95` scaling on `03_Click_e_Regencia.wav` (`L95–97`; both `click_generator.py:140` and `regencia_generator.py:550` already bake `settings.volume`) so `03_Click_e_Regencia.wav` is an exact unity sum protected by `peak_limit=True`. Apply unified `export_gain_scale = min(10 ** (request.vs_trim_db / 20.0), safe_sum_headroom_scale)` across both individual musical stems and `10_VS_Mix_Sem_Click.wav` (leaving `01_Click.wav`/`02_Regencia.wav` unscaled; `peak_limit=True` as safety guard on the VS mix, honoring `exclude_vocals_from_vs_mix`). Explicitly canonicalize `request.output_dir` for desktop dialogs only (`MAESTRO_ALLOW_LOCAL_EXPORT_DIR=1` in Electron; ignored in non-desktop HTTP mode where `as_zip=True` writes under `pdir / "exports"`). |
| **Modify** | `server.py` | Enforce `validate_project_id()` (HTTP `400`) across all `/api/projects/{project_id}/*` endpoints (`api_get_project`, `api_delete_project`, `api_reseparate_project`, `api_set_regencia_source`, `api_get_track_wav`, `api_update_regions/cues/click/trim`, `api_reset_cues`, `api_reanalyze_project`, `api_export_project`, `api_download_export`). Allowlist `track_id` in `api_get_track_wav` against `ALL_KNOWN_TRACK_IDS \| {"regencia_original"}` (HTTP `400` otherwise). Emit `Cache-Control: private, max-age=31536000, immutable` on `api_get_track_wav` when `?v=<versionKey>` query param is passed (keeping `no-store` for unversioned calls). Add `POST /api/projects/{project_id}/analyze-loudness` (`response_model=ProjectMap`). |

#### Frontend & Electron (`frontend/src/`, `electron/`)
| Action | File | Exact Changes & Contracts |
| :--- | :--- | :--- |
| **Modify** | `electron/main.js` & `electron/preload.js` | Add `maestro:flushState` IPC coordination in `before-quit` (waits up to `500 ms` for renderer save flush before `engineProc.kill()`). |
| **Modify** | `frontend/src/types.ts` | Mirror additive optional fields on `ProjectMap`, `ShowPlan`, `ShowSongItem`, `ExportRequest`. |
| **Create** | `frontend/src/utils/loudness.ts` | Pure TS mirror of `computeShowTrimDb(loudnessLufs, truePeakDb, targetLufs, manualTrimDb = 0, ceilingDbtp = -1.0)` + `formatLufsBadge()` / `formatTrimDb()` PT-BR helpers. |
| **Modify** | `frontend/src/utils/showMix.ts` | Extend `NextPlayableResult` with `crossedBreak: boolean` (`true` if any `"break"` divider was crossed between `fromIdx` and `index`; `"section"` dividers set `crossedBreak: false`). |
| **Modify** | `frontend/src/audio/MultitrackAudioEngine.ts` | **Bus graph**: preserve `PanMatrixNodes`, split into `musicBusGain → musicPanicGain → masterGain → [masterMeterTap] → previewFadeGain → masterSafetyLimiter → ctx.destination` and `guideBusGain → guidePanicGain → guideSafetyLimiter → ctx.destination`. Add `setGuideVolume(v)` (`localStorage` `maestro_guide_volume_v1`, default `0.501` = `-6.0 dB`, `0..1.5`). Exclude `click`, `regencia`, and `regencia_original` from `globalTrackTrimLinear` and `setSongLoudnessTrimDb(db)`. Route both `playVoicePreview()` and Wave 1's `playCountInSequencePreview()` through `guideBusGain` sharing `activePreviewNodes` + `stopPreviews()`. **Anti-pop & Panic**: add `retireSourceWithFade(src, fadeGain, atTime, fadeSec = 0.010)` using `cancelScheduledValues` → `setValueAtTime(param.value, now)` → `linearRampToValueAtTime(0.0, now + fadeSec)` → `src.stop(now + fadeSec + 0.002)` (fixes `hotSwapTrack:1178` anchor bug too). Implement `triggerPanicFade(durationSec = 2.5, keepGuides = true)` with `panicGen` token (2nd press mid-fade executes `10 ms` hard cut; always resets panic gains inside `play()`, `stop()`, `installBuffers()`, `dispose()`). **Memory**: keep `PreloadedSlot | null`, cap `MAX_PRELOAD_TOTAL_BYTES = 1.4 GiB`, decode `click` as 1-channel mono, skip full `regencia.wav` decode when `regenciaSparseEnabled`, decode-before-dispose atomically, account `regenciaOriginalBuffer` in `activeBytes`, abort cleanup before `installBuffers()`, 256-entry LRU on `regenciaClipBuffers` (pinning active previews), `meterStates` reset, `tr.source.buffer = null` in `stopSourcesOnly()`, disconnect bus nodes + `ctx.onstatechange = null` in `dispose()`. Update `cacheBust: string \| number` on `preloadNextTrackSet`, `loadProjectTracks`, `hotSwapTrack`, `reloadSingleTrack`, and add `preloadRegenciaOriginal`. |
| **Modify** | `frontend/src/hooks/useShowMode.ts` | Persist & load `master_volume`. Extract shared `clearShowOverrideKeys()` used by both `applyShowMixChange` (`L645–715`) and `applyShowPresetAllTracks` (`L730–780`): when `mixScope === "show"`, clear updated keys from **all** song items' `mix_overrides` so show defaults take effect globally. Clear `saveTimerRef` on unmount; resolve `idleWaitersRef` inside `deleteActiveShow`; in `beforeunload`, call `updateShowKeepalive()` only when serialized JSON `<= 60 * 1024` bytes (respecting Chromium's `64 KiB` cap). |
| **Modify** | `frontend/src/api.ts` | Update `trackWavUrl(projectId, trackId, cacheBust: string \| number, transpose?: number)`. Add `analyzeProjectLoudness(projectId)` and `updateShowKeepalive(plan)`. |
| **Modify** | `frontend/src/utils/shortcuts.ts` | Add `{ id: "panic_fade", keys: "Shift + Esc", comboIds: ["shift+escape"], scope: "global", label: "Pânico (fade de emergência)" }` (conflict-free!). Keep existing `"escape"` entry with updated label `"Cancelar arraste, fechar janela ou sair de tela cheia"`. Verify `findShortcutConflicts()` returns `[]`. |
| **Modify** | `frontend/src/components/TopTransportBar.tsx` | Add `#btn-transport-panic` (`Pânico` / `Parar agora` pulsing during active fade), `#btn-stage-lock` (`Travar Palco` / `Palco Travado`), `modeSwitchDisabled={isTransitionBusy \|\| (isShow && isPlaying)}`, `#btn-transport-stop` double-tap/`0.4s` hold guard while playing in Show Mode or locked. Add `e.currentTarget.blur()` on any newly added or secondary/edit-mode buttons lacking it. |
| **Modify** | `frontend/src/components/ShowSetlistPanel.tsx` | Fix `.show-song-num` (count `song` items only), reconcile `songToAddId` when `projects` changes, `scrollIntoView({ block: "nearest" })` on current row, show per-song duration + remaining setlist runtime. Keep raw LUFS readouts (`"-14,2 LUFS · +0,2 dB"` + tooltip) **strictly in Edit/Show Settings**, not live rows. Add Show Settings block: `Nivelar volume do show` (`Desligado`, `-14`, `-12`, `-10`), `Avanço automático` + `Contagem entre músicas (s)`, `Manter Click e Regência no pânico`, and per-song `manual_trim_db`. Disable show `<select>`, create/duplicate/delete, and `removeItem` when `isPlaying \|\| stageLocked`. Add `e.currentTarget.blur()` on secondary/edit buttons lacking it. |
| **Create** | `frontend/src/components/StageHud.tsx` | 2-tier `Modo Palco` cockpit (sized for `minWidth: 1120, minHeight: 720`, WCAG `>= 7:1` contrast): **Band 1 (performance, 6-ft legible)** = Song Title (`>= 28px`/`1.75rem`), Key, BPM+Meter, pulsing beat/bar block, Elapsed / **Remaining Song Time** (`>= 44px`/`2.75rem`) / Setlist Remaining, Active→Next Section, enlarged Regência Banner (no `220px` cap), Next Song Preview, and Wave 3 Section Pills slot. **Footer** = WakeLock (`Manter tela acesa`), Fullscreen (`Tela cheia`), Quick Mutes (`Click`, `Regência`, `Voz`, `VS`), hiding notes/edit chrome when `stageLocked`. Default view in Show Mode (toggleable to `Linha do tempo` while stopped). Includes Inter-Song Countdown Overlay (`Próxima música em Xs: <Título>` + `Cancelar` / `Começar agora`; `0s` uses `250 ms` micro-gap; pending preload shows `"Preparando próxima música..."`; `Cancelar` stops current transition only). |
| **Modify** | `frontend/src/components/ExportInspector.tsx` | Add optional checkbox/control to apply Show target `vs_trim_db` on export. |
| **Modify** | `frontend/src/App.tsx` & `frontend/src/styles/studio.css` | Wire `stageLocked`, `panicState`, `autoAdvanceCountdown`, `StageHud` toggle, `setSongLoudnessTrimDb`, and `guideVolume`. Guard `C`, `R`, `V`, `P`, `Shift+P`, `Ctrl+Z`, `Ctrl+Shift+Z`, `Ctrl+O`, **`Enter`/`Home` (`L1592`)**, and `Palco E/D`/pan/gain controls while `(isShow && isPlaying) \|\| stageLocked`. Bind `Shift+Esc` (and `F12` only when packaged DevTools disabled) to `triggerPanicFade`. Pass `versionKey` (not `Date.now()`) as `cacheBust` in Show Mode; `invalidateCache()` on Show→Studio; `AbortController` on `regencia_original` fetch; cap `projectCacheRef` to 30 LRU entries; clear `toastTimerRef` on unmount. Add Stage HUD high-contrast CSS tokens (`>= 7:1`). |

---

### Wave 3 — Live Quantized Section Loop/Vamp, Jump-to-Section & Key Transposition

#### Backend (`engine/maestro_engine/`)
| Action | File | Exact Changes & Contracts |
| :--- | :--- | :--- |
| **Modify** | `tempo_quantizer.py` | Extract shared `run_rubberband_cli(audio, sr, extra_args, target_samples, cancel_event=None, process_cb=None) -> np.ndarray` reused by `_warp_audio_rubberband` (`L1179`) and `pitch_transposer.py`. |
| **Create** | `pitch_transposer.py` | `SUPPORTED_SEMITONES = range(-6, 7)`; `transpose_key_label(musical_key, semitones) -> str`; `get_transposition_dir(pdir, semitones, transpose_drums) -> Path` (`pdir / "transpositions" / f"{'m' if s < 0 else 'p'}{abs(s)}{'_d' if transpose_drums else ''}"`). Verifies `shutil.which("rubberband")` upfront. Runs `rubberband -3 -p <semitones>` (`-F` added **strictly for `vocals`**; `music` Simple VS omits `-F`; `drums` skipped unless `transpose_drums=True`; `click`, `regencia`, `regencia_original` untouched) across stems in parallel (`ThreadPoolExecutor(max_workers=min(4, os.cpu_count() or 2))`), tracking active `Popen` handles so `cancel_event` terminates/kills every child cleanly. Applies `compute_linked_gain(..., ceiling=0.966)` across the transposed musical stem set before `PCM_24` write, enforces `pad_or_trim(..., project.total_num_samples)`, measures `(loudness_lufs, true_peak_db)` via `loudness.py`, writes sidecar `meta.json`, atomically swaps directory, appends `TranspositionCacheEntry` to `project.cached_transpositions`, and saves `project.json`. |
| **Modify** | `models.py` | Keep `schema_version = 5`. Add `TranspositionCacheEntry`, `ProjectMap.transpose_semitones: int = 0`, `ProjectMap.transpose_drums: bool = False`, `ProjectMap.cached_transpositions: List[TranspositionCacheEntry] = []`. Extend `JobProgress.kind` literal to include `"transpose"`. |
| **Modify** | `job_queue.py` | Extend `JobKind` (`L25`) with `"transpose"`. Add `"transposing"` branch to `infer_sub_stage()` (`L40–55`). Allow optional `separation_engine` (default `SeparationEngine.NONE`), route `kind == "transpose"` to **`heavy` lane** (avoiding neural/R3 CPU pile-ups), and terminate active worker groups via `cancel_event` on cancellation. Document existing `_project_active_jobs` HTTP `409` lock while transposing. |
| **Modify** | `show_plans.py` | Keep `schema_version = 1`. Add `ShowSongItem.transpose_semitones: Optional[int] = Field(default=None, ge=-6, le=6)`. Update `migrate_show_plan()` (`setdefault`). |
| **Modify** | `pipeline.py` & `exporter.py` | Delete `pdir / "transpositions"` and reset `cached_transpositions = []` when base stems re-render (`rerender_regions_and_quantization`, `reseparate_project`, `reanalyze_project_from_raw_stems`). Support `ExportRequest.transpose_semitones` in `exporter.py` (reads cached dir + recomputes `linked_gain`, errors cleanly if uncached). |
| **Modify** | `server.py` | `POST /api/projects/{project_id}/transpose` (`{ semitones: -6..6, transpose_drums?: bool }`): checks `shutil.which("rubberband")` (`503` PT-BR if missing), refuses/warns if Show playback lease is active (HTTP `409` `"Aguarde o fim da reprodução para ajustar o tom"`), returns `200 OK` if `semitones == 0` or cached matching `(semitones, transpose_drums)`, else enqueues `heavy`-lane job returning `202 Accepted`. Add `PUT /api/projects/{project_id}/key` (`{ musical_key: Optional[str] }`). Extend `GET /api/projects/{project_id}/tracks/{track_id}.wav?transpose=<st>&drums=<0|1>` (still enforcing `validate_project_id` + `track_id` allowlist + `st in -6..6`, returning base WAV for `click`, `regencia`, `regencia_original`, and exempt `drums`). |

#### Frontend & Electron (`frontend/src/`, `electron/`)
| Action | File | Exact Changes & Contracts |
| :--- | :--- | :--- |
| **Modify** | `electron/main.js` | Set `webPreferences.backgroundThrottling: false` (`L85–90`) so Chromium never throttles the `25 ms` lookahead timer on backgrounded tabs. |
| **Create** | `frontend/src/utils/musicalKey.ts` | `transposeKeyLabel(key, semitones)` (supports major/minor, `#`/`b`) + `MUSICAL_KEY_OPTIONS`. |
| **Modify** | `frontend/src/types.ts`, `frontend/src/uiLabels.ts`, `frontend/src/utils/jobHelpers.ts`, `frontend/src/hooks/useBackgroundJobs.ts`, `frontend/src/api.ts` | Add `"transpose"` to `JobKind`, `TranspositionCacheEntry`, `SUB_STAGE_LABELS.transposing = "Ajustando tom"`, `getJobKindLabel`/`getJobCompletionCta` branches for `"transpose"`, `transposeProject()`, `updateProjectKey()`, and `transpose`/`transposeDrums` params on `trackWavUrl`. |
| **Modify** | `frontend/src/audio/regenciaScheduler.ts` | Add optional `loopContext?: { active: boolean; loopStartSec: number; loopEndSec: number; exiting: boolean }` (default `undefined` for Wave 1 linear WAV parity). When `active && !exiting`, drop regular cues whose `time_quant >= loopEndSec - 0.05`; keep mid-song `count_in` blocks strictly inside `[loopStartSec, loopEndSec)`; when `exiting`, re-enable transition cue targeting the next section. |
| **Modify** | `frontend/src/audio/MultitrackAudioEngine.ts` | Replace `rAF` `startLoopTicker` with `setInterval(..., 25)` + `120 ms` Web Audio lookahead (`ctx.currentTime`). Move **sparse Regência scheduling** into the lookahead tick (scheduling only `[cursor, cursor + 0.12]`, checking `block_end_sec` and `loopEndSec`). Add `outgoingSources: Set<AudioBufferSourceNode>` for clean crossfade disposal; null `oldSrc.onended = null` on every planned wrap/jump splice (preventing `authKey.onended` from stopping playback on jump). Wrap bookkeeping: reset `startCtxTime = boundaryCtxTime`, `startOffsetSec = targetOffsetSec`; late-arm cutoff: if `boundaryCtxTime - ctx.currentTime < 0.015`, target the following boundary. Add `setSectionLoop()`, `exitSectionLoopAtBoundary()`, `queueSectionJump(targetSec, mode, boundaries)` (`5–8 ms` equal-power crossfade), and atomic **`swapMusicalStemsBatch(buffers, versionKey, semitones)`**. |
| **Modify** | `frontend/src/utils/shortcuts.ts` | Re-scope existing `loop` (`L`) entry in place from `"studio"` to `"global"` (`Repetir parte atual`; in Show Mode toggles vamp / arms `Sair no fim do compasso`). |
| **Create** | `frontend/src/components/KeyTransposeControl.tsx` | Semitone stepper (`-6..+6`), `Tom original` selector, target key preview (`G → F# (-1 st)`), `Incluir bateria` toggle, inline `"Preparando novo tom..."` progress indicator, PT-BR unavailable banner if `rubberband` missing. |
| **Modify** | `frontend/src/components/RegionInspector.tsx`, `StageHud.tsx`, `TimelineWorkspace.tsx`, `TopTransportBar.tsx`, `ShowSetlistPanel.tsx`, `App.tsx` | Embed `KeyTransposeControl` in `RegionInspector`; show per-song `transpose_semitones` override badge in `ShowSetlistPanel`. Render Quantized Section Pills in `StageHud` (and compact strip in Timeline/TopTransportBar) with pulsing `→ <Próxima>` queued badge and `∞` vamp badge; surface Wave 1 Pass-2 conflict badges inside `StageHud`. Update `App.tsx:handleJobTerminal` for `finished.kind === "transpose"` (trigger atomic `swapMusicalStemsBatch` when stopped; defer + toast if playing). Live Show cache-miss plays `0 st` with PT-BR warning toast. |

---

### Wave 4 — Hardware Control, Audio Output Routing & Show Portability

#### Electron & Packaging (`electron/`, `electron-builder.yml`)
| Action | File | Exact Changes & Contracts |
| :--- | :--- | :--- |
| **Modify** | `electron/main.js` | Register `session.defaultSession.setPermissionCheckHandler` and `setPermissionRequestHandler` scoped strictly to app origin (`http://127.0.0.1` / `DEV_URL` origin): allow `'midi'` (deny `'midiSysex'`) and allow `'media'`/`'audioCapture'` **only when `mediaTypes` contains no `'video'`**. Add IPC handlers `maestro:saveBackupZip` and `maestro:pickBackupZip`. |
| **Modify** | `electron/preload.js` & `frontend/src/types.ts` | Expose `saveBackupZip` and `pickBackupZip` on `window.maestroDesktop` and declare them in `types.ts:364–381`. |
| **Modify** | `electron-builder.yml` | Add `mac.extendInfo.NSMicrophoneUsageDescription` explaining audio output device name enumeration only (no recording). |

#### Backend (`engine/maestro_engine/`)
| Action | File | Exact Changes & Contracts |
| :--- | :--- | :--- |
| **Modify** | `archive_utils.py` | Promote `_validate_member_safety` → public `validate_zip_member_safety(info, allow_nested_zip=False)`. Keep `inspect_zip_archive()` strictly audio-only (no regression for multitrack import). Add `inspect_show_backup_archive(zip_path, max_files=2000, max_uncompressed_bytes=16 * 1024**3, max_compression_ratio=100.0)` permitting `.json` + `.wav`, `allow_empty_audio=True` (supports `mode="metadata"`), `shutil.disk_usage()` check, and streaming zip-bomb ratio enforcement. |
| **Create** | `show_backup.py` | `export_show_backup(show_id, mode: Literal["metadata", "full"], include_raw_stems, out_path, shows_dir, projects_dir)`: calls `ensure_regencia_wav_materialized()` before packing each song in `mode="full"`, **excludes `transpositions/`** and resets `cached_transpositions = []` in the archived `project.json` copy (and omits `source.*`/`raw_stems/` unless `include_raw_stems=True`), writes `manifest.json` (`format_version: 1`, `project_schema_version: 5`, `show_schema_version: 1`, `mode`, `exported_at`, `missing_project_ids`, per-file streaming SHA-256), streams to temp ZIP, atomic `os.replace`. `import_show_backup(zip_path, conflict_policy: Literal["create_new", "skip_existing"], shows_dir, projects_dir)`: validates via `inspect_show_backup_archive()`, checks `project_schema_version <= 5` and `show_schema_version <= 1`, verifies every SHA-256 before committing, runs `migrate_project_map()` + `migrate_show_plan()`, remaps IDs under default `"create_new"` so existing library projects are never overwritten. |
| **Modify** | `server.py` | `POST /api/shows/{show_id}/export-backup`: validates `show_id`; in Electron uses IPC-selected destination path (no temp leak), in browser writes to `shows_dir / ".backups" / f"{backup_id}.maestroshow.zip"` returning `{ filename, download_url, size_bytes, missing_project_ids, warnings }` (no arbitrary HTTP `output_path`), served by `GET /api/shows/{show_id}/backups/{filename}` with 1-hour TTL cleanup on startup/export. `POST /api/shows/import-backup`: streams multipart upload to temp file with separate `MAX_SHOW_BACKUP_UPLOAD_BYTES = 16 * 1024**3` cap (leaving `MAX_UPLOAD_BYTES = 500 MB` unchanged for regular uploads). |

#### Frontend (`frontend/src/`)
| Action | File | Exact Changes & Contracts |
| :--- | :--- | :--- |
| **Create** | `frontend/src/audio/midiController.ts` | Wraps `navigator.requestMIDIAccess({ sysex: false })`, `onstatechange` hotplug without duplicate listeners, ignores Realtime (`data[0] >= 0xF8`). Parses `CC` (`0xB`, rising edge `prev <= 63 && val >= 64`), `Note On` (`0x9`, `vel > 0`; `vel === 0` = Note Off), `Note Off` (`0x8`), `PC` (`0xC`, 2-byte program trigger on receipt). `100 ms` per-binding bounce guard; `triggerMode: "momentary"` applies only to `toggle_section_loop` (`Note Off` / CC fall arms exit); one-shot actions (`play_pause`, `panic_fade`, `next_song`, `prev_song`, `jump_next_section`, `jump_prev_section`) fire on rising edge. Binding an already-assigned control replaces the old mapping with a toast; `Esc` cancels Learn mode. Persists in `localStorage` (`maestro_midi_mappings_v1`). |
| **Modify** | `frontend/src/audio/MultitrackAudioEngine.ts` | Declare `interface SinkableAudioContext extends AudioContext { setSinkId?(id: string): Promise<void>; addEventListener(type: "sinkchange", ...): void }`. Wrap `getUserMedia({ audio: true })` in `try/catch` + `finally` stopping tracks immediately so output-only stage rigs still call `enumerateDevices()`. Fall back to numbered labels (`"Saída 1"`, `"Saída 2"`) on permission denial. Persist `maestro_audio_output_id` in `localStorage`; listen to `devicechange` + `sinkchange` falling back to `""` (`Saída padrão do sistema`) with warning callback on hot-unplug. |
| **Create** | `frontend/src/components/StageSettingsModal.tsx` | Two dejargon-clean tabs: **Áudio** (`Dispositivo de áudio`, `Volume Click/Regência` slider, note `"Para separar Click e VS em 2 canais, use Palco E/D."` and `"Permissão usada apenas para exibir os nomes das saídas. Nenhum áudio é gravado."`, hot-unplug banner) and **Pedal e Controle MIDI** (7 actions, `Aprender botão` / `Aguardando toque...` / `Limpar` / `Qualquer dispositivo`, empty/unsupported states). |
| **Modify** | `frontend/src/components/ShowSetlistPanel.tsx`, `frontend/src/api.ts`, `frontend/src/App.tsx` | Add `Exportar pacote do show` (`Somente ajustes` vs `Completo (com áudios)`, optional `Incluir arquivos originais de preparo`, disclosure note that alternate keys regenerate on demand) and `Importar pacote do show`, refreshing lists post-restore. Wire `midiController` callbacks directly to live Wave 2/3 actions. |

--------------------------------------------------------------------------------

## De-Jargonized PT-BR UI Terminology Check

All strings are checked against all 52 `FORBIDDEN_UI_TERMS` in `frontend/src/uiLabels.ts` via the upgraded Wave 1 `dejargon.test.ts` scanner:

| Feature | Approved PT-BR UI Copy | Avoided Forbidden Terms |
| :--- | :--- | :--- |
| Panic Fade-Out | `Pânico`, `Fade de emergência`, `Parar agora`, `Manter Click e Regência no pânico` | `bypass`, `buffer`, `engine` |
| Loudness Normalization | `Nivelar volume do show`, `Alvo de volume`, `Ajuste de volume (dB)`, `Análise de volume indisponível neste computador` | `dsp`, `pipeline`, `backend` |
| Auto-Advance | `Avanço automático`, `Contagem entre músicas`, `Próxima música em 4s`, `Preparando próxima música...` | `queue`, `pre-roll`, `pré-roll` |
| Stage Lock & HUD | `Travar Palco`, `Palco Travado`, `Modo Palco`, `Linha do tempo`, `Tela cheia`, `Manter tela acesa`, `Tempo restante` | `lock`, `boot`, `reload`, `cache` |
| Guide Volume | `Volume Click/Regência` | `buffer`, `bypass` |
| Section Loop & Jump | `Repetir parte`, `Sair no fim do compasso`, `Sair no fim da parte`, `Ir para` | `drift`, `timemap` |
| Transposition | `Tom original`, `Tom do show`, `Transposição`, `Preparando novo tom...`, `Ajustando tom`, `Incluir bateria`, `Tom desejado ainda não preparado — tocando no tom original` | `rubberband`, `stems`, `job`, `worker`, `background`, `modelo` |
| Web MIDI | `Pedal e Controle MIDI`, `Aprender botão`, `Aguardando toque...`, `Qualquer dispositivo` | `api`, `localhost`, `engine` |
| Audio Output Device | `Dispositivo de áudio`, `Saída padrão do sistema`, `Saída 1`, `Dispositivo desconectado — voltando para a saída padrão`, `Para separar Click e VS em 2 canais, use Palco E/D.`, `Permissão usada apenas para exibir os nomes das saídas. Nenhum áudio é gravado.` | `api`, `buffer`, `servidor` |
| Show Backup ZIP | `Exportar pacote do show`, `Somente ajustes`, `Completo (com áudios)`, `Incluir arquivos originais de preparo`, `Importar pacote do show` | `backend`, `cache`, `raw_stems` |

--------------------------------------------------------------------------------

## Non-Functional Requirements

* **Transposition disk & time budget**: One 4-min 44.1 kHz 6-stem transposed variant (`PCM_24`) ≈ `381 MB` (`5` melodic stems ≈ `318 MB` when `drums` bypassed). Target `<= 25 s` wall time on 4 cores; delete `transpositions/` automatically on base stem re-render to prevent orphan bloat.
* **Backup archive budget**: Max `2000` files, `16 GiB` uncompressed (`100×` compression-ratio cap), `1 h` browser temp ZIP TTL. Metadata-only backups stay `< 2 MB` for typical 50-song shows.
* **Audio continuity**: Anti-pop linear fade `10 ms`, loop/jump equal-power crossfade `5–8 ms`, `backgroundThrottling: false`, `25 ms` / `120 ms` lookahead timer.
* **Memory budget**: `PreloadedSlot | null` capped at `1.4 GiB` (`click` mono + sparse `regencia.wav` skipped), `regenciaClipBuffers` LRU `256` entries, `projectCacheRef` LRU `30` entries, `keepalive` guard `<= 60 KiB`.
* **Security**: `SAFE_ID_RE` + `is_relative_to()` on every `/api/projects/{project_id}/*` route; `track_id` allowlist; origin-scoped audio-only Electron permissions; SHA-256 + `validate_zip_member_safety()` before extracting any backup member.

--------------------------------------------------------------------------------

## Risk Matrix

| Risk | Likelihood | Impact | Mitigation |
| :--- | :--- | :--- | :--- |
| **USB audio interface hot-unplug silently kills sound (`setSinkId`)** | Medium | High | Listen to `devicechange` + `sinkchange`; auto-fallback to `""` (`Saída padrão do sistema`) with high-contrast banner. |
| **8 GB laptop OOM during 20+ song setlist** | Medium | High | Mono `click` decode, skip `regencia.wav` in sparse mode, `1.4 GiB` `PreloadedSlot` cap, 256-entry `regenciaClipBuffers` cap, decode-before-dispose. |
| **Packaged Electron build missing Python/CLI binaries or `frontend/dist` (`404`)** | High (Pre-existing) | Critical | Tracked in parallel release-engineering track (`electron-builder.yml` + `electron/main.js` spawn UX); Wave 2/3 degrade gracefully when `ffmpeg`/`rubberband` absent. |
| **`LocalDemucsBackend` stderr pipe deadlock (`separation_backends.py:702–719`)** | Medium (Pre-existing) | High | Mitigated operationally by `PlaybackGuard` during Show playback; pipe-drain thread tracked in parallel hardening PR. |
| **Quantized loop/jump cut off or drifting on unfocused tab** | Low | Medium | `backgroundThrottling: false` + `25 ms`/`120 ms` lookahead + `outgoingSources` + null `oldSrc.onended`. |
| **MIDI clock/active-sensing bytes hijacking Learn** | High | Medium | Filter `data[0] >= 0xF8` before Learn; `100 ms` bounce guard; `PC`/`Note Off` semantics. |
| **Transposition overshoot clipping or onset misalignment** | Low | High | `compute_linked_gain(..., ceiling=0.966)` post-R3 + per-variant LUFS + automated `<= 2 ms` impulse test (`vocals -3 -F` vs `piano -3` vs `drums`). |
| **`.maestroshow.zip` zip-slip / bomb / stale Regência / overwrite** | Low | Critical | `inspect_show_backup_archive()`, SHA-256 verification, `ensure_regencia_wav_materialized()`, `transpositions/` excluded, `"create_new"` remapping. |
| **De-jargon regression in new modules** | Medium | Low | Extended Wave 1 `dejargon.test.ts` recursively scans `src/data`, `src/utils`, `src/hooks`, `src/audio`, `src/components`, `App.tsx`, `uiLabels.ts`. |

--------------------------------------------------------------------------------

## Verification Plan

### Automated Backend (`pytest`)
Run from `/home/toniette/MaestroVS/engine`:
```bash
.venv/bin/pytest -q \
  tests/test_loudness.py \
  tests/test_exporter.py \
  tests/test_pitch_transposer.py \
  tests/test_show_backup.py \
  tests/test_shows.py \
  tests/test_pipeline.py \
  tests/test_job_queue.py \
  tests/test_regencia_scheduler.py
```
Key assertions:
* **`test_loudness.py`**: `measure_loudness_ebur128_files` parses post-`Summary:` values (`±0.5 LU` on `-14 LUFS` fixture); silent audio returns `(None, None)`; `click`/`regencia`/`regencia_original` excluded; unified 5-arg `compute_show_trim_db` respects `target_lufs=None` + `ceiling_dbtp=-1.0`.
* **`test_exporter.py`**: `03_Click_e_Regencia.wav` has zero `0.85`/`0.95` scaling (unity sum with `peak_limit=True`); `vs_trim_db` + `safe_sum_headroom_scale` applied consistently across stems and `10_VS_Mix_Sem_Click.wav` (honoring `exclude_vocals_from_vs_mix`).
* **`test_pitch_transposer.py`**: `transpose_key_label`, `rubberband -3 -p` flags (`-F` strictly on `vocals`, omitted on `music`), `transpose_drums` cache key isolation (`m2` vs `m2_d`), post-R3 `compute_linked_gain` + `meta.json` LUFS, **`<= 2 ms` impulse-alignment** between `vocals -3 -F`, `piano -3`, and untouched `drums`/`click`, `?transpose=<st>` route allowlist/`400`/exempt tracks, `cancel_event` terminates subprocesses, stem re-render deletes `transpositions/`.
* **`test_job_queue.py`**: `kind == "transpose"` routes to `heavy` lane, `infer_sub_stage` matches `"transposing"`, project busy `409`.
* **`test_show_backup.py`**: round-trip `mode="full"` with **>64 WAVs**, `mode="metadata"` with **0 audio files**, `regencia_wav_dirty` materialized before pack, `transpositions/` excluded + `cached_transpositions == []`, `project_schema_version > 5` rejected, migrations invoked on import, zip-slip / symlink / password / compression-ratio bomb / bad SHA-256 rejected, `"create_new"` preserves existing projects; `DELETE /api/projects/..`, `GET /api/projects/..`, `GET .../tracks/..wav`, and `exports/..` return HTTP `400`.

### Automated Frontend (`vitest` & Build)
Run from `/home/toniette/MaestroVS/frontend`:
```bash
npm test && npm run build
```
Key tests (including **Create `frontend/src/__tests__/shortcuts.test.ts`**):
* **`loudness.test.ts`**: exact parity with Python 5-arg `compute_show_trim_db`.
* **`musicalKey.test.ts`**: parity with Python `transpose_key_label`.
* **`shortcuts.test.ts`** (**Create**): `findShortcutConflicts()` returns `[]` with `Shift+Esc` panic and global `L` loop.
* **`midiController.test.ts`**: ignores `0xF8`/`0xFE`, `NoteOn vel=0`, `PC` trigger, `Note Off` momentary-only release, `100 ms` CC debounce, duplicate overwrite, `Esc` Learn cancel.
* **`MultitrackAudioEngine.live.test.ts`** (using stubbed `MockAudioContext` with `createDynamicsCompressor`, `createChannelSplitter`, `createChannelMerger`, `setSinkId`, `sinkchange`, fake timers): bus isolation (`guideSafetyLimiter` separate from `masterSafetyLimiter`, `guideVolume` default `0.501`), 2-tap panic + `panicGen`, `retireSourceWithFade` linear ramp, `1.4 GiB` `PreloadedSlot` + mono `click` + decode-before-dispose, `256` LRU cap, `setSinkId` fallback, lookahead sparse Regência + `outgoingSources` + `oldSrc.onended = null`, atomic `swapMusicalStemsBatch`, `hotSwapTrack` deferred while playing.
* **`showMix.test.ts`**: `clearShowOverrideKeys` across `applyShowMixChange` & `applyShowPresetAllTracks`, `crossedBreak`, `auto_advance` `0s`/cancel/pending-preload.
* **`StageHud.test.tsx`, `TopTransportBar.test.tsx`, `ShowSetlistPanel.test.tsx`, `useShowMode.test.ts`**: `master_volume` persistence, `deleteActiveShow` `idleWaitersRef`, `beforeunload` `60 KiB` guard, `.show-song-num`, live-lock guards (`Enter`/`Home`/`Space`), `StageHud` 2-tier layout & quick mutes.
* **Electron permission unit check**: `'midi'` allowed, `'midiSysex'` denied, `'media'` with `'video'` denied, off-origin denied.
* **`dejargon.test.ts`**: `violations` equals `[]`.
* **`npm run build`**: `tsc -b && vite build` exits `0`.

### Manual & Browser E2E Checks
1. **Wave 2**: Panic (`Shift+Esc` / button) in `Palco E/D` (2-tap hard cut); `Travar Palco` blocking all edits + `Enter`/`Home`; `Avanço automático` stopping at `break`; 20-song switch RAM plateau `< 1.4 GiB`.
2. **Wave 3**: Loop `Refrão` unfocused tab; queue `Ponte` quantized jump; transpose `-2 st` and verify drums/click/regência unchanged and vocals natural.
3. **Wave 4**: Bind MIDI footswitch + hotplug; simulate USB audio unplug fallback; export/import `.maestroshow.zip` (`>64` WAVs) verifying setlist, mixes, and audio parity.

--------------------------------------------------------------------------------

## EGM Council Resolution Log

| ID | Severity | Adjudication | Verified Evidence & Applied Resolution |
| :--- | :--- | :--- | :--- |
| **F-01** | CRITICAL | **ACCEPT/FIX** | `archive_utils.py:11–13,43,75–120` rejects `.json`, caps 64 files/4 GiB, fails empty; `server.py:108` caps 500 MB. Promoted `validate_zip_member_safety()`, added `inspect_show_backup_archive()` (2000 files / 16 GiB / ratio / disk / SHA-256), locked Electron IPC vs browser TTL download, documented `source.*`/`raw_stems/` omission. |
| **F-02** | CRITICAL | **ACCEPT/FIX** | `pipeline.py:100` (`get_project_dir`) and `server.py:294–304,752–769` lack `SAFE_ID_RE` and `track_id` allowlist. Moved `validate_project_id()` + `track_id` allowlist into **Wave 2**; scoped `ExportRequest.output_dir` to Electron local dialogs. |
| **F-03** | CRITICAL | **ACCEPT/FIX** | `pipeline.py:919,1198,1342` hardcode `schema_version=4`. Updated all 3 to `5`, fixed docstrings (`pipeline.py:640`, `models.py:242`), dropped nonexistent `server.py` note, added `pytest` assertions. |
| **F-04** | CRITICAL | **ACCEPT/FIX** | `job_queue.py:25–61` lacks `"transpose"`, `"transposing"`, and multi-Popen guard; `jobHelpers.ts:17–26` misses `"transpose"`. Updated Wave 3 with `job_queue.py`, `types.ts`, `jobHelpers.ts`, `uiLabels.ts`, `App.tsx:handleJobTerminal`, `heavy` lane, and `cancel_event` termination. |
| **F-05** | CRITICAL | **ACCEPT/FIX** | `48 kHz` 2-song PCM = `1.20–1.49 GiB`. Replaced `cacheSlots: Map` with hardened `PreloadedSlot \| null` (`1.4 GiB`), mono `click` decode, skip `regencia.wav` in sparse mode, decode-before-dispose, and fixed all 6 leaks. |
| **F-06** | CRITICAL | **ACCEPT/FIX** | `MultitrackAudioEngine.ts:137,590–615` uses `PanMatrixNodes` (not `StereoPannerNode`); `globalTrackTrimDb = -6` (`L227`). Specified exact dual-bus graph with independent `guideSafetyLimiter`, `guideVolume` default `0.501` (`-6 dB`), `masterMeterTap`, preview routing, and `regencia_original` exclusion. |
| **F-07** | CRITICAL | **ACCEPT/FIX** | `server.py:768` emits `no-store`; `api.ts:361` types `cacheBust: number`. Added conditional `immutable` caching on `?v=<versionKey>` and widened TS signatures to `string \| number`. |
| **F-08** | CRITICAL | **ACCEPT/FIX** | `show_plans.py:44` already has `key`. Defined precedence (`musical_key` canonical; `item ?? project ?? 0` never summed), `transpose_drums` suffix `_d`, `music` omits `-F`, live Show `0 st` miss fallback, atomic `swapMusicalStemsBatch`. |
| **F-09** | CRITICAL | **ACCEPT/FIX** | `MultitrackAudioEngine.ts:1178` anchors `1.0`; `exponentialRampToValueAtTime(0)` throws `RangeError`. Added `retireSourceWithFade` (`linearRampToValueAtTime(0.0)`), fixed `L1178` anchor, added `panicGen`, and reset panic gains in lifecycle hooks. |
| **F-10** | CRITICAL | **ACCEPT/FIX** | Post-R3 overshoots can clip `PCM_24` and shift `true_peak_db`. Added `compute_linked_gain(0.966)` post-R3, sidecar `meta.json` LUFS, `<= 2 ms` impulse test, and upfront `shutil.which("rubberband")` check. |
| **F-11** | CRITICAL | **ACCEPT/FIX** | `rerender_guides_only` (`pipeline.py:2027`) computes `active_regs_g` after cue recompute; `CueInspector` sorted raw bars. Centralized `projectCuesForActiveView` / Python mirror, reordered `rerender_guides_only`, added mixed BPM/meter fixture and trim-restore warning. |
| **F-12** | CRITICAL | **ACCEPT/FIX** | Signature mismatch & `ffmpeg` pipe RAM risk. Unified 5-arg `compute_show_trim_db`, switched to disk-input `amix` + `ebur128:framelog=quiet` (`timeout=60s`, post-`Summary:`). Note: verified `click_generator.py:140` and `regencia_generator.py:550` **do** bake `settings.volume` (only `regencia_original.wav` does not); committed to unity sum (`peak_limit=True`) on `03_Click_e_Regencia.wav` and unified `export_gain_scale`. |
| **F-13** | CRITICAL | **ACCEPT/FIX** | Defined exact `CountInStep`/`BlockSpan`/`SkippedOverlapSlot`/`RegenciaScheduleResult` (incl. `announcement_suppressed`), zero-less fractional `advance_click_beats` + final `slot_gap`, `generate_regencia_track_with_result`, locked `response_model=ProjectMap` with `processing_telemetry.warnings`. |
| **F-14** | CRITICAL | **ACCEPT/FIX** | Published complete 4-pattern × 5-meter matrix (pruned per `F-28`), half-open 2-tier BPM rule (`< 115 → "+0%"`, `>= 115 → "+22%"`), `espeak-ng` WPM formula `round(172 * (1 + rate_pct / 100))`, strict Pydantic validator, inline `6/8` note. |
| **F-15** | MAJOR | **ACCEPT/FIX** | `lead_in_planner.py:126–160` would shift `lead_in_bars` on cue drag. Fully decoupled `plan_lead_in()` from live `project.cues[]` (superseding earlier `has_bar_minus1_count_in` cue read); explicitly allowed cross-Bar-1 multi-bar count-in overflow with HUD label. |
| **F-16** | MAJOR | **ACCEPT/FIX** | Returned actual `eff_voice`, salted disk key (`offline-espeak-pt-br-v2`), `.copy()` before truncation fade, added `skip_edge_tts`, `5.0 s` timeout, 1st-network-error trip + `60 s` process cooldown. (`"E"` removed via `F-28`.) |
| **F-17** | MAJOR | **ACCEPT/FIX** | Computed `eff_lead_in_beats` falling back to `max(lead_in_bars, count_in_bars) * n_beats_first` in `if version < 5:`; covered `generate_demo_song` verification and `include_structure=False` independence. |
| **F-18** | MAJOR | **ACCEPT/FIX** | Listed all omitted sites: `server.py:806` `regions`, 9 `_plan_project_lead_in` sites (decoupled per `F-15`), `generate_regencia_track` `"+18%"` removal, `buildScheduleForCues`, **`App.tsx:3059` & `3095`** (`Math.max(1, ...)`), `upcomingCue`, `CATEGORY_LABELS.contagem`, `NumericInput.skipZero`. |
| **F-19** | MAJOR | **ACCEPT/FIX** | `TimelineWorkspace.tsx:679,737` hardcode `76px`/`130px`. Parameterized `cuesLaneHeight = Math.max(76, rowCount * 23 + 7)` across header, row, handles, canvas, and drag HUD; removed legacy `include_count_in` fallbacks (`App.tsx:2484–2553`). |
| **F-20** | MAJOR | **ACCEPT/FIX** | Upgraded `dejargon.test.ts` once in Wave 1 (recursive dirs + properties/templates/`return "..."`); replaced `"pré-roll"` with `"entrada"` in `lead_in_planner.py:114`. |
| **F-21** | MAJOR | **ACCEPT/FIX** | `shortcuts.ts:48–50` owns global `escape`. Bound Panic to `Shift+Esc`, re-scoped existing `loop` (`L`), guarded `Enter`/`Home` (`App.tsx:1592`), deferred `stage_lock_default` / `auto_advance_override` / `countdown_sec_override` (kept global `keep_guides_on_panic: bool = True`). |
| **F-22** | MAJOR | **ACCEPT/FIX** | Set `backgroundThrottling: false` in `electron/main.js`, moved sparse Regência into `25 ms`/`120 ms` lookahead, added `outgoingSources`, nulled `oldSrc.onended`, specified wrap/late-arm/mid-song count-in/`StageHud` Pass-2 badge rules. |
| **F-23** | MAJOR | **ACCEPT/FIX** | Unified `activePreviewNodes` + `stopPreviews()` across `playVoicePreview()` and `playCountInSequencePreview()`, routed through `guideBusGain`, pinned LRU preview keys, added manifest-error toast. |
| **F-24** | MAJOR | **ACCEPT/FIX** | Flushed `ensure_regencia_wav_materialized()` before `mode="full"` pack, excluded `transpositions/` + reset `cached_transpositions = []`, checked `project_schema_version <= 5` / `show_schema_version <= 1`, ran migrations on import. |
| **F-25** | MAJOR | **ACCEPT/FIX** | Copied new fields in `duplicate_show_plan()`, shared `clearShowOverrideKeys()` (`applyShowMixChange` + `applyShowPresetAllTracks` across all items when `mixScope === "show"`), added `crossedBreak` in `showMix.ts`, specified `0s`/cancel/pending-preload & `StageHud` quick mutes. |
| **F-26** | MAJOR | **ACCEPT/FIX** | Added explicit modify rows for `Window.maestroDesktop`, `electron/preload.js`, `electron-builder.yml` `mac.extendInfo`, `api.ts`, `RegionInspector.tsx`, `ExportInspector.tsx`, `useBackgroundJobs.ts`, `uiLabels.ts`, `studio.css`. |
| **F-27** | MAJOR | **ACCEPT/FIX** | Origin-scoped audio-only Electron permission handlers, `getUserMedia` `try/catch/finally`, `SinkableAudioContext` type guard, `PC`/`Note Off`/`momentary`/duplicate/`Esc` MIDI semantics. |
| **F-28** | MAJOR | **ACCEPT/FIX** | Phased Wave 1 internally as `1a` + `1b` (staying `<= 4` waves total); trimmed to 4 patterns & 2 BPM rate tiers; centralized `COUNT_WORDS_PT` (re-exported); parameterized `clamp_zero`/`clampZero` on existing `bar_beat_to_quant_time`/`barBeatToQuantTime`; extracted `run_rubberband_cli()`. |
| **F-29** | MAJOR | **ACCEPT/FIX** | Added all omitted `pytest`/`vitest`/mock assertions, marked `shortcuts.test.ts` as **Create**, specified `MockAudioContext` / `setSinkId` stubs. |
| **F-30** | MAJOR | **ACCEPT/FIX** | Reconciled exact field lists across §1, §6, `show_plans.py`, and `models.py` (`output_device_id` `localStorage`-only; `keep_guides_on_panic`, `transpose_drums`, `cached_transpositions` synced). |
| **F-31** | MAJOR | **ACCEPT/FIX** | Replaced absolutes with falsifiable bounds (`<= 1e-6s`, `<= 1 sample`, `>= 28px`/`44px`, WCAG `>= 7:1`), split `package.json` `"^33.2.0"` from locked `33.4.11`, added `44.1`/`48 kHz` RAM formula, stripped promotional tone. |
| **F-32** | MAJOR | **ACCEPT/FIX** | Verified `structure_analyzer.py:353` `add_cue` is nested closure → construct `-1:1` directly in `reset_cues_from_current_regions()`; dropped `server.py` docstring & `display_label` claims; updated `CueCategory.TEMPO` comment (`models.py:97`); cited `preRollMarkers`/`isCount`. |
| **F-33** | MINOR | **ACCEPT/FIX** | Guarded `keepalive` to `<= 60 * 1024` bytes; added `maestro:flushState` (`500 ms` timeout) before `engineProc.kill()` in `electron/main.js`. |
| **F-34** | MINOR | **ACCEPT/FIX** | Split `StageHud` into 2-tier `1120×720` layout, moved raw LUFS readouts to Edit/Show Settings, added single placement matrix. |
| **F-35** | MINOR | **ACCEPT/FIX** | Verified existing `blur()` calls (`TopTransportBar.tsx`: 7, `ShowSetlistPanel.tsx`: 8); narrowed edits to new/secondary buttons lacking it. |
| **F-36** | MINOR | **ACCEPT/FIX** | Inflected `"1 contagem"` / `"N contagens"`, added `initial_count_in: bool = True` import DTO (marking `include_count_in` deprecated/migration-only), re-exported `COUNT_WORDS_PT`. |
| **F-37** | MINOR | **ACCEPT/FIX** | Added `"Saída 1"`/`"Saída 2"` permission-denial fallbacks and PT-BR no-recording notice inside `StageSettingsModal`. |
| **F-38** | MINOR | **ACCEPT/FIX (1 ref corrected)** | Added Wave 1 `Risk Matrix` & Wave 2–4 `CUJs`/`Alternatives`/`NFRs`, deduplicated constants, calibrated `extra="ignore"` note, relocated `Palco E/D` hint to `StageSettingsModal`, standardized paths/`rubberband -3 -p`/PT-BR LUFS string, flagged indicative pricing. **Ref correction (verified read-only):** `server.py` `FRONTEND_DIST`/`StaticFiles` is at `L987–989` (not `L993–995` cited in `F-38`); `api_delete_project` is `L294–304`, `api_get_track_wav` is `L752–769`. |