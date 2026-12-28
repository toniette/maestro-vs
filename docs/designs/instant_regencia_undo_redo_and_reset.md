# Instant Regência Auto-Save, Full Undo/Redo, and Regência Map Reset

*   **Author:** toniette
*   **Status:** Proposed
*   **Date:** 2026-12-27

--------------------------------------------------------------------------------

## Overview

MaestroVS is a live multitrack VS studio and stage controller with two operating views: Studio Mode (track preparation, tempo regions, click, regência cues, trim, and export) and Show Mode (live setlist ordering, per-show mix defaults, and per-song overrides).

This design removes the manual save step for regência cues, updates regência audio during playback without pausing the rest of the band, adds complete `Ctrl+Z` / `Ctrl+Shift+Z` (and `Cmd` / `Ctrl+Y`) undo/redo across both Studio Mode and Show Mode, and adds a confirmed button to restore a song's automatically detected cue map.

## The Problem

Three workflow defects slow down rehearsal prep and live adjustments:

1. **Delayed regência edits with full-band pauses**: Editing or dragging a cue on the timeline does not change what the musician hears until the user clicks `#btn-apply-regencia` ("Salvar e Atualizar Regência"). When applied, `MultitrackAudioEngine.reloadSingleTrack()` pauses all 8 playback tracks before fetching and decoding `regencia.wav`, and `rerender_guides_only()` rewrites `click.wav` and recomputes its peaks on every cue update.
2. **No undo or redo anywhere**: A misplaced cue drag, deleted cue, accidental mixer fader move, or Show Mode reorder cannot be reverted with `Ctrl+Z` / `Ctrl+Shift+Z`.
3. **No way to restore auto-detected cues**: After manual cue edits, there is no command to revert the song's cue map to the automatically detected structure and instrument entries while keeping the user's voice and regência settings.

Investigation during brainstorming also surfaced ten pre-existing bugs and concurrency hazards that directly affect these workflows:

1. **Voice cache collision** (`engine/maestro_engine/regencia_generator.py`, `synthesize_cue_phrase_with_meta`): scans `.tts_cache` across all fallback voices (`[pt-BR-AntonioNeural, pt-BR-FranciscaNeural]`) before synthesizing, returning Antonio's cached clip when Francisca is selected.
2. **Redundant `click.wav` re-render** (`engine/maestro_engine/pipeline.py`, `rerender_guides_only`): regenerates, writes, and computes 900-bin peaks for both `click.wav` and `regencia.wav` even when `click_settings is None`.
3. **Rounding escalation to RubberBand** (`engine/maestro_engine/pipeline.py`, `rerender_guides_only`): `prev_lead_in_samples = int(round(project.count_in_duration_sec * sr))` introduces up to ±2.2 samples of rounding error from 4-decimal `count_in_duration_sec`, which can trip `abs(new_plan.lead_in_samples - prev_lead_in_samples) > 1` and trigger a full 8-stem re-quantization on a routine cue edit.
4. **Project lock held during TTS network I/O** (`engine/maestro_engine/server.py`, `api_update_cues`): holds `_get_project_lock(project_id)` across `edge-tts` network requests and retries, blocking concurrent `GET /api/projects/{id}/tracks/{track_id}.wav` reads.
5. **Full-band pause and missing race guards** (`frontend/src/audio/MultitrackAudioEngine.ts`, `reloadSingleTrack` and `play`): pauses all 8 tracks before fetch/decode, lacks `AbortController`, generation guards, and `activeProjectId` validation after `await`, and allows `play()` to attach the authoritative end-of-song `onended` handler (`authKey`) to `"regencia"`.
6. **In-place `regions` mutation and gain-scaled detection mismatch** (`engine/maestro_engine/structure_analyzer.py`, `pipeline.py`): `analyze_structure_and_cues()` mutates `reg.name` in place on the passed list, and `tracks/*.wav` on disk are already multiplied by `linked_gain_scale`, altering dB thresholds (such as `-26 dB`) unless divided back out before analysis.
7. **Draft wipe on lead-in geometry change** (`frontend/src/App.tsx`, `openProjectIntoStudio`): toggling `announce_track_name` or changing count-in bars calls `openProjectIntoStudio`, discarding unsaved `draftRegions`, `draftClick`, and `draftTrim`, resetting selection, stopping playback, and jumping playhead to `0.0s`.
8. **Stale closure and out-of-order response clobbering in Show Mode** (`frontend/src/hooks/useShowMode.ts`): `mutateActiveShow` closes over stale `activeShow`, `flushSave` lacks a generation counter and single-flight queue (allowing an older `PUT /api/shows/{id}` response to overwrite a newer `Ctrl+Z`), and `removeItem` / `moveItem` track raw numeric `activeItemIndex` instead of item UUID (`activeItemId`).
9. **`CueInspector` editable while `regionsDirty === true`** (`frontend/src/components/TimelineWorkspace.tsx`, `CueInspector.tsx`): timeline cue dragging is locked when `regionsDirty === true`, but `CueInspector` stays editable against unapplied `draftRegions` while backend `PUT /cues` computes timestamps against committed `project.regions`.
10. **Keyboard filter blocks `Ctrl+Z` on sliders and checkboxes** (`frontend/src/App.tsx`): the current `isEditable` check treats every `<input>` and `<select>` as editable, including `<input type="range">` (volume, pan, master) and checkboxes, suppressing `Ctrl+Z` after fader adjustments.

## Goals

*   Remove the manual Apply button (`#btn-apply-regencia`) and `cuesDirty` flag; replace them with automatic saving and a quiet status indicator (`"Atualizando regência..."`, `"Realinhando pré-contagem..."`, `"Regência salva"`, `"Erro ao atualizar regência · Tentar novamente"`).
*   Update `regencia.wav` in place during playback with zero pause or audible dropout on the other 7 tracks.
*   Provide complete `Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y` (and `Cmd` equivalents) across Studio Mode (regência cues and settings, regions/BPM, click, trim, mixer volume/pan/mute/solo, master volume) and Show Mode (setlist order, add/remove songs and dividers, notes/key, show mix defaults, per-song overrides, master volume), paired with visible `Desfazer` / `Refazer` buttons, action-specific tooltips, and non-stacking confirmation toasts.
*   Add a confirmed `"Restaurar avisos automáticos"` action in `CueInspector` backed by `POST /api/projects/{id}/cues/reset` that preserves voice and regência settings, hot-swaps `regencia.wav`, and can be undone with one `Ctrl+Z`.
*   Fix all ten pre-existing bugs and race conditions listed in The Problem.

## Non-Goals

*   Persisting Undo/Redo history across browser reloads (`localStorage` or backend event logs).
*   Undoing destructive project upload, project deletion, re-separation, or Show deletion (`DELETE /api/shows/{id}`).
*   Multi-client collaborative editing or conflict resolution.
*   Auto-saving heavy `regions` or `trim` RubberBand re-quantizations without an explicit Apply click.

## Open Questions

None. The three architectural trade-offs raised during brainstorming were resolved by the author before drafting:

*   **T1 = Option A**: Fast backend re-render (skip `click.wav`, bounded in-memory polished TTS clip cache, voice cache fix, prewarm outside `_get_project_lock`) paired with surgical single-track hot-swap of `regencia.wav` in `MultitrackAudioEngine` using a 5 ms linear crossfade.
*   **T2 = Option A**: Recompute auto-detected cues on demand via `POST /api/projects/{id}/cues/reset` from existing quantized `tracks/*.wav` (dividing out `linked_gain_scale`) and deep-copied `project.regions`.
*   **T3 = Option A**: Stage-on-Undo across already-applied `regions`, `click`, and `trim` edits. Undoing past an Apply restores the previous values as a dirty draft (`dirty = !deepEqual(draft, committed)`) without automatically running RubberBand; `Ctrl+Shift+Z` restores the clean committed state.

## Critical User Journeys (CUJs)

### CUJ 1: Instant Auto-Saving Regência During Playback

*   **Given**: A project is open in Studio Mode, playback is running, and `regionsDirty` is `false`.
*   **When**: The user drags a cue on the timeline, adds or deletes a cue, toggles `enabled`, changes voice, or edits cue text in `CueInspector`.
*   **Then**: Discrete actions dispatch immediately (0 ms) and text/numeric edits dispatch after a 450 ms trailing debounce (flushed on blur or `Enter`). The backend regenerates only `regencia.wav` without rewriting `click.wav`. `MultitrackAudioEngine.hotSwapTrack()` crossfades only the `regencia` source over 5 ms while the other 7 tracks continue playing without interruption. No manual Apply button exists.

### CUJ 2: Lead-In Geometry Change Preserving Unsaved Drafts

*   **Given**: A project is open in Studio Mode with unsaved edits in `draftRegions`, `draftClick`, or `draftTrim`, and playback is running at `t = 12.0s`.
*   **When**: The user toggles `announce_track_name` or updates `track_name_text` so that `lead_in_bars` changes by `+1` bar (`+2.4s`).
*   **Then**: The backend performs an atomic 8-track realignment. The frontend calls `applyGeometryReload` instead of `openProjectIntoStudio`, keeping dirty drafts, selection, and mix states intact, shifting the playhead to `t = 14.4s` (`prevPos + deltaLeadInSec`), and resuming playback after track reload with status `"Realinhando pré-contagem..."`.

### CUJ 3: Complete Studio Mode Undo/Redo With Gesture Coalescing and Stage-on-Undo

*   **Given**: A project is open in Studio Mode. The user drags a track volume fader, moves a cue, edits `regions` and clicks Apply, then presses `Ctrl+Z` repeatedly.
*   **When**: `Ctrl+Z` and `Ctrl+Shift+Z` (or the toolbar `Desfazer` / `Refazer` buttons) are triggered—even while focus remains on a `<input type="range">` slider or checkbox.
*   **Then**: The fader drag reverts in one step (pointer gesture coalescing). The cue move reverts and auto-saves/hot-swaps `regencia.wav` immediately. Crossing back past the applied `regions` change restores the prior regions as a dirty draft (`regionsDirty = true`) with a toast prompting the user to click Apply, without stalling playback with RubberBand. `Ctrl+Shift+Z` restores the clean committed state.

### CUJ 4: Show Mode Undo/Redo Under Live-Guard

*   **Given**: Show Mode is active with playback running on song B. An earlier `PUT /api/shows/{id}` save is still in flight.
*   **When**: The user reorders songs, changes a song's note or key, adjusts mix faders, and presses `Ctrl+Z` (or clicks `Desfazer` in `ShowSetlistPanel`).
*   **Then**: Playback on song B continues uninterrupted (Live-Guard never calls `engine.stop()`). Active song tracking stays pinned to song B via `activeItemId` even if its list index shifts. The single-flight `saveGenRef` queue discards stale HTTP responses so the older `PUT /api/shows/{id}` never overwrites the undone state.

### CUJ 5: Confirmed Reset of Regência Cue Map

*   **Given**: A project is open in Studio Mode with user-renamed `regions`, custom voice settings, and modified cues, and `regionsDirty` is `false`.
*   **When**: The user clicks `"Restaurar avisos automáticos"` in `CueInspector` and confirms in the modal (`Cancelar` has default focus).
*   **Then**: Pending regência saves flush first. `POST /api/projects/{id}/cues/reset` loads quantized `tracks/*.wav`, divides out `linked_gain_scale`, deep-copies `project.regions`, runs `analyze_structure_and_cues()`, atomically replaces only `regencia.wav`, preserves region names and voice settings, hot-swaps playback without pausing the band, and pushes one Undo entry so pressing `Ctrl+Z` restores the user's pre-reset cues.

--------------------------------------------------------------------------------

## Technical Plan (Architecture)

### 1. End-to-End Data Flow

```text
Studio UI (TimelineWorkspace, CueInspector, TrackHeader, TopTransportBar, RegionInspector, ExportInspector)
   |
   +--> useStudioHistory (useUndoStack<StudioHistoryEntry>, scope = project_id, max = 100)
   |       |-- domain "mix"               -> MultitrackAudioEngine + studioMixByProjectRef (immediate)
   |       |-- domain "regions|click|trim"-> Stage-on-Undo draft + dirty = !deepEqual(draft, committed)
   |       |-- domain "regencia"          -> cancels debounce, dispatches 0ms save via useRegenciaAutoSave
   |
   +--> useRegenciaAutoSave (per-project single-flight latest-wins serializer)
           |-- 0ms dispatch: drag drop, add/delete/toggle/category/voice/checkbox/undo/redo/reset
           |-- 450ms trailing (+ blur/Enter flush): cue text, track_name_text, lead_beats/event_bar/event_beat
           |-- flush(): awaited before Apply Regions/Click/Trim, Export, Reseparate, Project Switch, Show Mode
           |
           v  PUT /api/projects/{id}/cues   OR   POST /api/projects/{id}/cues/reset
     FastAPI (engine/maestro_engine/server.py)
           |-- api_update_cues: read-only snapshot -> prewarm_regencia_phrases() OUTSIDE _get_project_lock
           |-- acquire _get_project_lock(project_id) + double-check _ensure_project_not_busy (409 if busy)
           |-- rerender_guides_only() (skips click.wav unless click settings changed; tolerant lead-in check)
           |-- reset_cues_from_current_regions() (loads tracks/*.wav, undoes linked_gain_scale, deep-copies regions)
           |-- atomic os.replace() of regencia.wav only (+ peaks update) unless lead-in geometry changed
           |
           v  ProjectMap response
     Response Router (stale-gen & activeProjectId fence)
           |-- geometryChanged == false -> MultitrackAudioEngine.hotSwapTrack("regencia") (5ms crossfade)
           |-- geometryChanged == true  -> applyGeometryReload() (keeps dirty drafts, shifts playhead by deltaLeadInSec)

Show Mode UI (ShowSetlistPanel, TrackHeader, TopTransportBar)
   |
   +--> useShowMode (showsRef + activeItemId UUID + useUndoStack<ShowSnapshot>, scope = show_id, max = 100)
           |-- single-flight saveGenRef queue on PUT /api/shows/{id} (stale responses discarded)
           |-- Live-Guard: never calls engine.stop() on Undo/Redo while isPlaying == true
```

### 2. Backend Changes

#### A. Voice Cache Fix, Bounded LRU Clip Cache & Lock-Free Prewarm (`engine/maestro_engine/regencia_generator.py`)

*   **Fix voice cache collision in `synthesize_cue_phrase_with_meta`**: Replace the two separate loops over `neural_candidates` (first scanning all candidates on disk, then synthesizing) with a **single loop per candidate** in priority order:
    1. Check in-memory LRU cache for `(cand, rate, sr, normalized_text)`.
    2. Check disk cache `cue_<sha1>.wav` for `cand`; if present and valid, polish and store in memory LRU, then return.
    3. Attempt `_synth_edge_tts_to_wav` for `cand`; if successful, polish and store in memory LRU, then return.
    4. Only if `cand` fails both cache and synthesis, advance to the next fallback candidate (then `espeak-ng`, then beep fallback).
*   **Bounded thread-safe LRU cache**: Add module-level `_POLISHED_CLIP_CACHE: OrderedDict[Tuple[str, str, int, str], Tuple[np.ndarray, str, float]]` capped at 256 entries, guarded by `_CLIP_CACHE_LOCK = threading.Lock()`. Polished clips are small mono `float32` arrays (typically 50–150 KB each), keeping peak memory well under 40 MB.
*   **`prewarm_regencia_phrases(cues, regencia_settings, sr, cache_dir)`**: Collects unique active spoken phrases (enabled cues with non-empty text, `track_name_text` when `announce_track_name` is true, and count-in words `"Um"`, `"Dois"`, `"Três"`, `"Quatro"` when `include_count_in` is true) and calls `synthesize_cue_phrase_with_meta()` for each before `_get_project_lock` is acquired. If `edge-tts` retries over the network, track WAV downloads on the same project stay unblocked.

#### B. Surgical Guide Re-render & Rounding Fix (`engine/maestro_engine/pipeline.py`)

*   **Lead-in sample rounding tolerance in `rerender_guides_only`**:
    Change the escalation check from `abs(new_plan.lead_in_samples - prev_lead_in_samples) > 1` to `abs(new_plan.lead_in_samples - prev_lead_in_samples) > max(2, int(0.001 * sr))` (44 samples at 44.1 kHz, preventing ±2.2-sample rounding noise from 4-decimal `count_in_duration_sec` from triggering a full 8-stem RubberBand re-quantization).
*   **Selective guide generation in `rerender_guides_only`**:
    *   `update_click = click_settings is not None`
    *   `update_regencia = (cues is not None) or (regencia_settings is not None) or (click_settings is not None and click_settings.count_in_bars != project.config.click.count_in_bars)`
    *   Only generate audio, run `pad_or_trim` / `_assert_sample_parity`, write via sibling temp file + `os.replace`, and recompute 900-bin peaks for the track(s) where `update_*` is `True`.
    *   On a routine cue edit (`click_settings is None`), `click.wav` is never regenerated, written, or peak-scanned.

#### C. On-Demand Reset (`engine/maestro_engine/pipeline.py` & `server.py`)

*   **`reset_cues_from_current_regions(project_id, regencia_settings=None, base_dir=WORKSPACE_PROJECTS_DIR) -> ProjectMap`**:
    1. Load `project` via `load_project_map` (handles `schema_version` 1/2/3 migration automatically).
    2. Normalize any retired edge voice in `eff_reg = regencia_settings if regencia_settings is not None else project.config.regencia`.
    3. Preserve untouched: `project.regions`, `project.bpm_curve`, `project.beat_times_orig`, `project.beat_times_quant`, `project.bar_start_times_quant`, `project.config.click`, `project.config.trim`, `project.trim_analysis`, `click.wav`, and all 6 stem WAVs.
    4. Load quantized stems from `tracks/{key}.wav` for `key in STEM_ORDER`. When `project.processing_telemetry` exists and `0.05 < linked_gain_scale <= 10.0`, divide each loaded array by `linked_gain_scale` so `analyze_structure_and_cues` sees the exact original dB scale (such as the `-26 dB` phrase gate). Fall back to re-quantizing from `raw_stems/` only if required `tracks/{key}.wav` files are missing.
    5. Pass a deep copy `regions_copy = [r.model_copy(deep=True) for r in project.regions]` into `analyze_structure_and_cues(...)` so user-renamed region names in `project.regions` are never mutated.
    6. Compute `new_plan = plan_lead_in(...)`. If lead-in geometry is unchanged (standard case), render only `regencia.wav` atomically, update peaks only on the `"regencia"` `StemTrackInfo`, assign `project.cues = new_cues`, save `project.json`, and return `project`. If optional `regencia` altered lead-in geometry, delegate to `rerender_guides_only` for atomic 8-track realignment.
*   **Endpoint updates (`engine/maestro_engine/server.py`)**:
    *   `api_update_cues`: Before acquiring `_get_project_lock(project_id)`, check `_ensure_project_not_busy(project_id)`, read `project` metadata read-only, and call `prewarm_regencia_phrases(...)` outside the lock. Then acquire `_get_project_lock(project_id)`, re-check `_ensure_project_not_busy(project_id)`, and execute `rerender_guides_only`.
    *   Add `POST /api/projects/{project_id}/cues/reset` accepting optional body `ResetCuesPayload(regencia: Optional[RegenciaSettings] = None)` and returning `ProjectMap` (HTTP `200`). Enforce `_ensure_project_not_busy` double-check inside `_get_project_lock` (HTTP `409` if busy, `404` if missing, `500` on unexpected synthesis/IO error).

### 3. Zero-Interrupt Audio Hot-Swap (`frontend/src/audio/MultitrackAudioEngine.ts`)

*   Add per-track `hotSwapAborts: Map<string, AbortController>`, `hotSwapGens: Map<string, number>`, and track `fadeGain?: GainNode` on `LoadedTrack`.
*   **`hotSwapTrack(projectId: string, trackId: string, cacheBust: number, versionKey?: string): Promise<void>`**:
    1. Never call `this.pause()`. Abort any existing `hotSwapAborts.get(trackId)`, create a new `AbortController`, increment `myHotSwapGen`, and capture `expectedLoadGen = this.loadGen`.
    2. Fetch `trackWavUrl(projectId, trackId, cacheBust)` with `signal`, then call `ctx.decodeAudioData(arrBuf)`.
    3. Guard before applying: return silently if `abort.signal.aborted`, `myHotSwapGen !== this.hotSwapGens.get(trackId)`, `expectedLoadGen !== this.loadGen`, or `this.activeProjectId !== projectId`.
    4. Replace `existing.buffer = audioBuf` (or create a new `LoadedTrack` node chain if absent), update `this.activeBytes`, `this.durationSec`, and `this.activeVersionKey` (when provided), and invalidate preload cache for `projectId`.
    5. If `!this.isPlaying`, return.
    6. If `this.isPlaying`:
       *   `swapAt = Math.max(ctx.currentTime + 0.02, this.startCtxTime)`
       *   `offsetAtSwap = this.startOffsetSec + Math.max(0, swapAt - this.startCtxTime)`
       *   If `existing.source` exists: null `oldSrc.onended`, ramp `oldFade.gain` linearly from `1.0` at `swapAt` to `0.0` at `swapAt + 0.005`, call `oldSrc.stop(swapAt + 0.006)`, and disconnect `oldSrc` and `oldFade` in `oldSrc.onended` (or timeout cleanup).
       *   If `offsetAtSwap < audioBuf.duration - 0.01`: create `newSrc` + `newFade` (`GainNode` connected into `existing.gainNode`), set `newFade.gain` to `0.0` at `swapAt` and linear ramp to `1.0` at `swapAt + 0.005`, call `newSrc.start(swapAt, offsetAtSwap)`, and store `existing.source = newSrc`, `existing.fadeGain = newFade`.
       *   Do not modify `startCtxTime`, `startOffsetSec`, `playbackGen`, or any other track's source or `gainNode` (preventing fights with `applyAllMixStates()` automation).
*   **Authoritative end-of-song guard (`play()`)**: Choose the longest loaded track whose ID is not `"regencia"` as `authKey` whenever at least one other track exists; only use `"regencia"` as `authKey` if it is the sole track.

### 4. Auto-Save Serializer & Geometry Reload (`useRegenciaAutoSave.ts` + `App.tsx`)

*   **Debounce policy**:
    *   `0 ms`: timeline cue drag drop, add cue (preset or free), delete cue, `enabled` toggle, `category` select, `voice` select, `include_count_in` checkbox, `announce_track_name` checkbox, Undo/Redo restoring regência, and confirmed Reset.
    *   `450 ms` trailing (+ immediate flush on `onBlur` or `Enter`): cue spoken `text` / `display_label`, `track_name_text`, and numeric `lead_beats`, `event_bar`, `event_beat`.
    *   **Blank cue text guard**: if a cue's `text.trim() === ""` when debounce fires, hold dispatch (do not synthesize empty TTS); on `onBlur`, restore the previous non-empty text.
*   **Single-flight latest-wins serializer**:
    *   Per-project state: `{ clientGen, inFlight, queued, debounceTimer }`.
    *   `scheduleSave(projectId, cues, regencia, delayMs)` increments `clientGen`, updates optimistic UI state immediately, and either starts/resets the debounce timer or queues into the single-flight runner.
    *   At most one HTTP mutation (`PUT /cues` or `POST /cues/reset`) is in flight at any moment. While `inFlight === true`, subsequent edits overwrite `queued` (tail coalescing).
    *   On completion of request `req`:
        1. Always update `projectCacheRef` / `projects` list and invalidate preload cache for `req.projectId`.
        2. If `activeProjectRef.current?.project_id !== req.projectId`, skip active UI and audio mutations.
        3. If `req.gen < clientGen || queued !== null`, do not overwrite optimistic `draftCues` / `draftRegencia` and do not fetch audio; immediately pop and dispatch `queued` in `finally`.
        4. Only when `req.gen === clientGen && queued === null`, commit returned metadata/peaks, check `geometryChanged`, and run either `hotSwapTrack("regencia")` or `applyGeometryReload`.
    *   On error/409: preserve optimistic `draftCues` / `draftRegencia`, set `status = "error"`, expose `retry()`, and return `false` from `flush()`.
    *   `resetCues(projectId, regencia?)` flushes any pending debounce and executes `POST /api/projects/{id}/cues/reset` through the same single-flight lane.
*   **Mandatory `flush()` barriers**:
    *   `handleApplyQuantization`, `handleApplyTrim`, `handleApplyClick`, `handleExport`, `handleStartReseparate`, `handleSelectProject`, and `handleRequestModeChange("show")` must call `await regenciaAutoSave.flush()` first (because `rerender_regions_and_quantization` reads `project.cues` from disk).
    *   Remove `cuesDirty` from `hasDirtyDrafts`. Switching project or entering Show Mode flushes regência automatically and only shows the guard modal when `regenciaAutoSave.status === "error"` or `regionsDirty || clickDirty || trimDirty`.
*   **Geometry-changed predicate & `applyGeometryReload`**:
    *   Predicate:
        `updated.total_num_samples !== prev.total_num_samples || (updated.lead_in_bars ?? updated.count_in_bars) !== (prev.lead_in_bars ?? prev.count_in_bars) || Math.abs(updated.count_in_duration_sec - prev.count_in_duration_sec) > 0.001 || Math.abs(updated.total_duration_sec - prev.total_duration_sec) > 0.001`
    *   `applyGeometryReload(updated, prevProject)` preserves `draftRegions` (when `regionsDirty`), `draftClick` (when `clickDirty`), `draftTrim` (when `trimDirty`), `selectedRegionId`, `selectedCueId`, and `mixStates`. It computes `deltaLeadInSec = updated.count_in_duration_sec - prevProject.count_in_duration_sec`, captures `wasPlaying` and `prevPos`, reloads all 8 tracks via `engine.loadProjectTracks` (guarded by `audioLoadTokenRef` + `engine.loadGen`), maps `nextPos = clamp(prevPos + deltaLeadInSec, 0, updated.total_duration_sec)`, seeks there, and resumes playback if `wasPlaying`.
*   **Unified `regionsDirty` lock**:
    *   While `regionsDirty === true`, disable both cue dragging in `TimelineWorkspace` and all cue editing + Reset controls in `CueInspector`, displaying one banner: `"Você alterou as partes da música. Aplique as partes antes de editar ou arrastar os avisos."`

### 5. Complete Undo/Redo Architecture (`useUndoStack.ts`, `useStudioHistory.ts`, `useShowMode.ts`)

*   **Generic `useUndoStack<T>`**:
    *   Stores `Map<string, { past: HistoryEntry<T>[]; future: HistoryEntry<T>[] }>` keyed by `scopeKey` (`project_id` for Studio, `show_id` for Show Mode), capped at `100` entries per scope.
    *   Each `HistoryEntry<T>` contains `{ label: string; before: T; after: T }`.
    *   Supports `push`, `beginGesture(key, before)`, `commitGesture(key, after, label)` (skips push if deep-equal), `cancelGesture(key)`, `recordCoalesced(bucketKey, before, after, label)` (400 ms idle window), `flushBucket()`, `undo()`, `redo()`, `clearScope(scopeKey)`, plus derived `canUndo`, `canRedo`, `undoLabel`, `redoLabel`.
*   **Studio history (`useStudioHistory.ts`)**:
    *   Discriminated union `StudioHistoryEntry`:
        *   `{ domain: "regencia"; cues: CueEvent[]; regencia: RegenciaSettings }` — stores musical coordinates (`event_bar`, `event_beat`, `lead_beats`); on Undo/Redo, recomputes display timestamps via `computeCueTimes` against committed `activeProject.regions`, cancels pending debounce, and dispatches a `0 ms` save through `useRegenciaAutoSave`.
        *   `{ domain: "regions"; regions: TempoRegion[] }`, `{ domain: "click"; click: ClickSettings }`, `{ domain: "trim"; trim: TrimSettings }` — **Stage-on-Undo (T3 = Option A)**: on Undo/Redo, restores the draft state and sets `dirty = !deepEqual(restored, committedProjectValue)`. If undoing past an Apply turns `dirty` to `true`, shows toast `"Desfeito no rascunho — clique em Aplicar para atualizar o áudio"`. Clicking Apply does not clear the Studio undo stack.
        *   `{ domain: "mix"; mixStates: Record<string, TrackMixState>; masterVolume: number }` — restores immediately to `MultitrackAudioEngine` and `studioMixByProjectRef`.
    *   Studio stack lifecycle: preserved across `Studio → Show → Studio` for the same `project_id`; cleared on switching to a different project, completing re-separation reload, or completing `reanalyze`.
*   **Show Mode hardening & Undo/Redo (`useShowMode.ts`)**:
    *   Store `showsRef` synchronized with `shows` so `mutateActiveShow` always applies updaters to the latest state (fixing the stale `activeShow` closure).
    *   Add monotonic `saveGenRef` and single-flight tail queue (`inFlightSaveRef`, `queuedSaveRef`) to `flushSave`. When `PUT /api/shows/{id}` returns, only overwrite React state if `reqGen === saveGenRef.current && !queuedSaveRef.current`.
    *   Replace numeric `activeItemIndex` state with `activeItemId: string | null`, deriving `activeItemIndex` via `useMemo`. Reordering, inserting, or undoing items keeps the active song pinned to the correct UUID.
    *   Add per-show `useUndoStack<ShowSnapshot>` (`{ plan: ShowPlan; soloMap: Record<string, boolean>; masterVolume: number }`), cleared on show switch, create, duplicate, or delete.
    *   On Show Undo/Redo: restore snapshot, reconcile `activeItemId` (if the playing item was removed, keep playback running and set `activeItemId = null` without calling `engine.stop()`), re-resolve active track mix via `resolveShowTrackMix`, apply to `MultitrackAudioEngine`, and enqueue single-flight `PUT /api/shows/{id}`.
*   **Keyboard handler, focus & guards (`App.tsx`)**:
    *   Fix `isEditable(el)`: return `true` only for `TEXTAREA`, `el.isContentEditable`, or `INPUT` with `type` in `{"text", "search", "number", "email", "url", "tel", "password"}`. Never treat `range`, `checkbox`, or `select` as text-editable.
    *   Bind `(Ctrl|Cmd)+Z` → Undo, `(Ctrl|Cmd)+Shift+Z` and `Ctrl+Y` → Redo; ignore `e.repeat`.
    *   Before running Undo/Redo: flush any open 400 ms idle bucket (or cancel an active pointer drag and restore its `before` snapshot).
    *   Block Undo/Redo when any modal is open (`showImportModal`, `pendingGuardAction`, `showReseparateModal`, `showResetCuesConfirmModal`).
    *   When `isActiveProjectLocked` (409 during re-separation) or `isTransitionBusy` (`isSavingRegions || isSavingClick || isSavingTrim || isSavingGuardAll || isExporting || isLoadingAudio`), block project-mutating Studio Undo/Redo with a toast while allowing pure local `mix` and Show Mode Undo/Redo. Never block while only `isSavingCues === true`.
    *   Display a single non-stacking Undo/Redo toast (`"Desfeito: Mover aviso"` / `"Refeito: Mover aviso"`).

### 6. UI Surface Updates

*   **`CueInspector.tsx`**:
    *   Remove `#btn-apply-regencia`.
    *   Add a compact auto-save status bar showing `"Atualizando regência..."`, `"Realinhando pré-contagem..."`, `"Regência salva"`, or `"Erro ao atualizar regência"` with a `"Tentar novamente"` button.
    *   Add a `"Restaurar avisos automáticos"` button in the `"Todos os Avisos"` section header (disabled when `readOnly || regionsDirty || isResettingCues`). Clicking it opens the confirmation modal (`Cancelar` default focus, `"Restaurar avisos"` confirm button).
    *   Render the unified `regionsDirty` lock banner and wrap editable cue controls in `<fieldset disabled={readOnly || regionsDirty}>`.
*   **`TimelineWorkspace.tsx` & `ShowSetlistPanel.tsx`**:
    *   Add compact `Desfazer` (`Undo2`) and `Refazer` (`Redo2`) icon buttons with disabled state and action-specific tooltips (e.g., `"Desfazer: Mover aviso (Ctrl+Z)"`).
*   **`TrackHeader.tsx` & `TopTransportBar.tsx`**:
    *   Wire `onPointerDown` / `onPointerUp` / `onPointerCancel` gesture callbacks on track volume, track pan, and master volume `<input type="range">` controls so pointer drags produce exactly one Undo entry (with the 400 ms idle bucket handling keyboard arrow steps).

--------------------------------------------------------------------------------

## Alternatives Considered

### Alternative A: Keep manual "Salvar e Atualizar Regência" button with a faster backend

*   **Pros**: Fewer concurrency invariants in the frontend (no single-flight auto-save queue or `flush()` barriers before Apply/Export/project switch).
*   **Cons**: Forces an extra click after every cue drag or edit, leaving timeline visuals and audible regência out of sync until manually applied.
*   **Reason for Rejection**: Rejected by author: author specified automatic saving with no manual Apply button so cue edits update regência immediately.

### Alternative B: Partial Undo/Redo limited to regência cues (excluding mixer and Show Mode)

*   **Pros**: Smaller frontend state surface; no slider gesture coalescing or `useShowMode` single-flight refactor required.
*   **Cons**: Leaves accidental fader moves, region edits, and Show Mode setlist changes non-undoable with `Ctrl+Z`.
*   **Reason for Rejection**: Rejected by author: author requested complete `Ctrl+Z` / `Ctrl+Shift+Z` coverage across both Studio Mode and Show Mode.

### Alternative C: Reset Regência Map clears all cues to an empty list

*   **Pros**: Trivial implementation requiring no backend recomputation or audio analysis.
*   **Cons**: Discards the automatically detected section and instrument cues that MaestroVS already derived, forcing users to rebuild the map from scratch.
*   **Reason for Rejection**: Rejected by author: author specified restoring the song's automatically detected cues while preserving voice and regência settings.

### Alternative D: Unconfirmed one-click Reset relying solely on `Ctrl+Z`

*   **Pros**: One fewer modal component and faster click path.
*   **Cons**: A stray click overwrites substantial manual cue editing immediately, disrupting focus during prep even when undoable.
*   **Reason for Rejection**: Rejected by author: author requested an explicit confirmation dialog before executing Reset (while keeping Reset undoable via `Ctrl+Z`).

### Alternative E: Auto-execute heavy `PUT /regions` or `PUT /trim` re-quantization on every `Ctrl+Z`

*   **Pros**: Keeps disk audio and draft state strictly identical at every undo step.
*   **Cons**: Repeated `Ctrl+Z` taps trigger multi-second RubberBand re-quantization passes, stalling playback and blocking the backend project lock.
*   **Reason for Rejection**: Rejected during ideation in favor of Stage-on-Undo (T3 = Option A), which restores prior applied drafts immediately and leaves RubberBand execution to explicit Apply clicks.

### Alternative F (T1 — Option B): Frontend `RegenciaCueScheduler` with lazy backend materialization

*   **Pros**: Near-zero perceived audio latency (~0 ms) on cue drag and minimal network transfer (fetching ~50 KB phrase clips instead of ~30–50 MB `regencia.wav` during editing).
*   **Cons**: Duplicates cue timing, count-in, and overlap rules across TypeScript and Python, creating risk of subtle divergence between Studio playback and exported `regencia.wav`.
*   **Reason for Rejection**: Rejected by author: selected T1 Option A (fast backend re-render + surgical single-track hot-swap) to preserve a single source of truth between playback and export with lower frontend complexity.

### Alternative G (T2 — Option B): Persist `auto_detected_cues` snapshot in `ProjectMap`

*   **Pros**: Sub-200 ms Reset with no librosa CPU burst during playback on newly imported projects (+5–15 KB per `project.json`).
*   **Cons**: Adds persistent schema state and invalidation rules; stale snapshots risk restoring cues at bar indices that no longer match edited regions or trim.
*   **Reason for Rejection**: Rejected by author: selected T2 Option A (on-demand recomputation from quantized `tracks/*.wav` and deep-copied current `project.regions`) to avoid schema overhead and keep Reset aligned with current regions for both new and legacy projects.

### Alternative H (T3 — Option B): Geometry Epoch Barrier clearing pre-Apply Studio history

*   **Pros**: Guarantees every `Ctrl+Z` matches the currently rendered audio timeline with no dirty-draft bridge state.
*   **Cons**: Erases the ability to undo a mistaken Apply click on `regions` or `trim`.
*   **Reason for Rejection**: Rejected by author: selected T3 Option A (Stage-on-Undo) so users can revert applied `regions`, `click`, or `trim` changes without losing history or triggering automatic RubberBand runs.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Performance & Latency**:
    *   With warm in-memory phrase cache and skipped `click.wav` regeneration, non-geometry `PUT /cues` + `hotSwapTrack("regencia")` targets ~150–350 ms end-to-end on localhost with zero pause or dropout on the other 7 tracks (5 ms linear crossfade).
    *   `POST /api/projects/{id}/cues/reset` recomputes cues directly from quantized `tracks/*.wav` (skipping RubberBand), targeting ~0.5–1.5 s locally.
    *   Known limitation accepted with T1 = Option A: on long songs (>6 min) or remote cloud deployments over slow links, re-fetching `regencia.wav` (~30–50 MB) per settled edit increases latency and bandwidth compared to a clip-level scheduler.
*   **Concurrency & Memory**:
    *   `_POLISHED_CLIP_CACHE` is strictly bounded to 256 mono `float32` entries (LRU eviction under `_CLIP_CACHE_LOCK`), typically staying under 40 MB.
    *   `useUndoStack<T>` caps history at 100 entries per scope (`project_id` / `show_id`).
    *   Single-flight latest-wins serializers prevent out-of-order HTTP overwrites in both `useRegenciaAutoSave` (`PUT /cues`, `POST /cues/reset`) and `useShowMode` (`PUT /api/shows/{id}`).
    *   `_get_project_lock(project_id)` is never held during `edge-tts` network requests in `api_update_cues`.
*   **Rollout & Backward Compatibility**:
    *   `POST /api/projects/{id}/cues/reset` is purely additive; no existing REST endpoint signatures change.
    *   `ProjectMap` (`schema_version` 1/2/3) and `ShowPlan` (`schema_version` 1) schemas remain unchanged, allowing rollback without data migration.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Files to Create/Modify

#### 1. `engine/maestro_engine/regencia_generator.py` (Modify)

*   **Type / Scope**: Python TTS & clip-cache module.
*   **Proposed Changes**:
    *   Add `_CLIP_CACHE_LOCK = threading.Lock()` and bounded `_POLISHED_CLIP_CACHE: OrderedDict[Tuple[str, str, int, str], Tuple[np.ndarray, str, float]]` (max 256 entries, LRU eviction).
    *   Update `synthesize_cue_phrase_with_meta()` to iterate **one candidate at a time** through `neural_candidates`: check `_POLISHED_CLIP_CACHE`, then disk cache `cue_<sha1>.wav`, then `_synth_edge_tts_to_wav()`; only fall back to the next voice if the requested candidate fails all three steps (fixes Antonio/Francisca cache collision).
    *   Return read-only/copied `np.ndarray` views safely from `_POLISHED_CLIP_CACHE` so callers cannot mutate cached audio.
    *   Add `prewarm_regencia_phrases(cues: List[CueEvent], regencia_settings: RegenciaSettings, sr: int, cache_dir: Path = DEFAULT_CACHE_DIR) -> None` to synthesize/cache unique active cue phrases, `track_name_text` (when `announce_track_name` is true), and count-in words (`"Um"`, `"Dois"`, `"Três"`, `"Quatro"` when `include_count_in` is true).

#### 2. `engine/maestro_engine/pipeline.py` (Modify)

*   **Type / Scope**: Python audio pipeline orchestration.
*   **Proposed Changes**:
    *   In `rerender_guides_only()`:
        *   Change lead-in sample rounding check from `> 1` to `> max(2, int(0.001 * sr))`.
        *   Compute `update_click = click_settings is not None` and `update_regencia = (cues is not None) or (regencia_settings is not None) or (click_settings is not None and click_settings.count_in_bars != project.config.click.count_in_bars)`.
        *   Skip generating, writing, validating, and peak-computing `click.wav` when `update_click` is `False`; skip `regencia.wav` when `update_regencia` is `False`.
    *   Add `reset_cues_from_current_regions(project_id: str, regencia_settings: Optional[RegenciaSettings] = None, base_dir: Path = WORKSPACE_PROJECTS_DIR) -> ProjectMap`:
        *   Load `project`, normalize retired edge voices if needed, and preserve `regions`, `bpm_curve`, `beat_times_orig`, `beat_times_quant`, `bar_start_times_quant`, `click`, `trim`, `trim_analysis`, `click.wav`, and all 6 stem WAVs.
        *   Load quantized stems from `tracks/{key}.wav`; divide by `project.processing_telemetry.linked_gain_scale` when `0.05 < g <= 10.0` (fall back to quantizing `raw_stems/` only if required WAVs are missing).
        *   Deep-copy `project.regions` (`[r.model_copy(deep=True) for r in project.regions]`) before calling `analyze_structure_and_cues()` so user-renamed regions are never mutated.
        *   Re-render only `regencia.wav` atomically and update its peaks when lead-in geometry is unchanged; delegate to `rerender_guides_only()` if optional `regencia_settings` changes lead-in geometry.

#### 3. `engine/maestro_engine/server.py` (Modify)

*   **Type / Scope**: FastAPI route handlers.
*   **Proposed Changes**:
    *   Add `class ResetCuesPayload(BaseModel): regencia: Optional[RegenciaSettings] = None`.
    *   Update `api_update_cues`: run `_ensure_project_not_busy(project_id)`, read `project` metadata read-only, and call `prewarm_regencia_phrases(...)` **outside** `_get_project_lock(project_id)`; then acquire `_get_project_lock(project_id)`, re-check `_ensure_project_not_busy(project_id)`, and execute `rerender_guides_only()`.
    *   Add `POST /api/projects/{project_id}/cues/reset` accepting optional `ResetCuesPayload` and returning `ProjectMap` (HTTP `200`). Enforce double-checked `_ensure_project_not_busy(project_id)` inside `_get_project_lock(project_id)` (`409` busy, `404` missing, `500` unexpected failure).

#### 4. `engine/tests/test_regencia_instant_and_reset.py` (Create)

*   **Type / Scope**: Backend pytest suite.
*   **Proposed Changes**:
    *   Test voice cache isolation (cached `pt-BR-AntonioNeural` phrase does not satisfy a `pt-BR-FranciscaNeural` request; LRU cache hits on repeat).
    *   Test `rerender_guides_only` with `click_settings=None` does not touch `click.wav` mtime/contents or fail on ±2-sample `count_in_duration_sec` rounding.
    *   Test `reset_cues_from_current_regions` preserves `regions` names (no in-place mutation), divides out `linked_gain_scale`, preserves `click.wav` and `regencia` settings, and regenerates only `regencia.wav`.
    *   Test `POST /api/projects/{id}/cues/reset` returns `200` on success, `404` on unknown project, and `409` when `_ensure_project_not_busy` fails.

#### 5. `frontend/src/api.ts` (Modify)

*   **Type / Scope**: Frontend REST client.
*   **Proposed Changes**:
    *   Add `resetProjectCues(projectId: string, regencia?: RegenciaSettings): Promise<ProjectMap>` calling `POST /api/projects/${projectId}/cues/reset`.

#### 6. `frontend/src/audio/MultitrackAudioEngine.ts` (Modify)

*   **Type / Scope**: Web Audio API multitrack engine.
*   **Proposed Changes**:
    *   Extend `LoadedTrack` with `fadeGain?: GainNode`.
    *   Add `hotSwapAborts: Map<string, AbortController>` and `hotSwapGens: Map<string, number>`.
    *   Implement `hotSwapTrack(projectId: string, trackId: string, cacheBust: number, versionKey?: string): Promise<void>`: abort prior swap for `trackId`, fetch/decode without calling `this.pause()`, verify `hotSwapGen`, `loadGen`, and `activeProjectId`, swap buffer + update `activeBytes`/`durationSec`/`activeVersionKey`, invalidate preload cache for `projectId`, and when playing crossfade old→new source over 5 ms via dedicated per-source `fadeGain` nodes at `swapAt = Math.max(ctx.currentTime + 0.02, this.startCtxTime)` without altering `startCtxTime`, `startOffsetSec`, `playbackGen`, or other tracks.
    *   Update `stopSourcesOnly()` to disconnect `fadeGain` nodes cleanly.
    *   Update `play()` `authKey` selection to prefer the longest non-`"regencia"` track whenever any other track exists.
    *   Route `reloadSingleTrack()` to `hotSwapTrack()` (preserving compatibility).

#### 7. `frontend/src/hooks/useUndoStack.ts` (Create)

*   **Type / Scope**: Reusable scoped undo/redo React hook.
*   **Proposed Changes**:
    *   Implement `useUndoStack<T>(scopeKey: string | null, maxDepth = 100)` storing `Map<string, { past: HistoryEntry<T>[]; future: HistoryEntry<T>[] }>` in a ref with version state counter for renders.
    *   Expose `push(entry)`, `beginGesture(key, before)`, `commitGesture(key, after, label)`, `cancelGesture(key)`, `recordCoalesced(bucketKey, before, after, label)` (400 ms idle window), `flushBucket()`, `undo()`, `redo()`, `clearScope(scopeKey)`, `canUndo`, `canRedo`, `undoLabel`, `redoLabel`, and `activeGestureKey`.

#### 8. `frontend/src/hooks/useRegenciaAutoSave.ts` (Create)

*   **Type / Scope**: Single-flight regência auto-save serializer hook.
*   **Proposed Changes**:
    *   Implement per-project `{ clientGen, inFlight, queued, debounceTimer }` state machine.
    *   Expose `status: "idle" | "saving" | "realigning" | "saved" | "error"`, `errorMessage`, `isSaving`, `scheduleSave(projectId, cues, regencia, delayMs)`, `resetCues(projectId, regencia?)`, `flush(): Promise<boolean>`, `retry()`, and `cancelPending(projectId?)`.
    *   Enforce stale-gen check, `activeProjectId` fence, tail-coalescing of `queued` payloads, and `geometryChanged` callback routing (`onCommitNonGeometry` → `hotSwapTrack`, `onCommitGeometry` → `applyGeometryReload`).
    *   Hold save when a cue's `text.trim() === ""` so empty TTS is never dispatched.

#### 9. `frontend/src/hooks/useStudioHistory.ts` (Create)

*   **Type / Scope**: Studio Mode domain-level history coordinator.
*   **Proposed Changes**:
    *   Define discriminated union `StudioHistoryEntry` for `"regencia"`, `"regions"`, `"click"`, `"trim"`, and `"mix"`.
    *   Wrap `useUndoStack<StudioHistoryEntry>` scoped to `activeProjectId` (max 100).
    *   Expose typed helpers (`recordRegenciaChange`, `recordRegionsChange`, `recordClickChange`, `recordTrimChange`, `recordMixChange`, gesture start/end/cancel, coalesced input recorder, `undoStudio()`, `redoStudio()`, `clearProjectHistory(projectId)`).
    *   On `"regencia"` restore: recompute timestamps against committed `activeProject.regions` using `computeCueTimes`.
    *   On `"regions" | "click" | "trim"` restore (T3 = Option A): return draft + `dirty = !deepEqual(restored, committed)` and flag when undoing past an Apply makes a previously clean domain dirty.

#### 10. `frontend/src/hooks/useShowMode.ts` (Modify)

*   **Type / Scope**: Show Mode state, autosave, and undo/redo hook.
*   **Proposed Changes**:
    *   Sync `showsRef` with `shows` so `mutateActiveShow` never closes over stale `activeShow`.
    *   Add monotonic `saveGenRef`, `inFlightSaveRef`, and `queuedSaveRef` to `flushSave` so older `PUT /api/shows/{id}` responses never clobber a newer state or `Ctrl+Z`.
    *   Replace raw `activeItemIndex` state with `activeItemId: string | null`, deriving `activeItemIndex` via `useMemo`.
    *   Integrate per-show `useUndoStack<ShowSnapshot>` (`{ plan, soloMap, masterVolume }`), cleared on show switch, create, duplicate, or delete.
    *   Expose `canUndo`, `canRedo`, `undoLabel`, `redoLabel`, `undoShow(onRestore)`, `redoShow(onRestore)`, `recordShowMixGestureStart/End`, and `recordShowInputCoalesced`.
    *   Under Live-Guard (`isPlaying === true`), never invoke `engine.stop()` when Undo/Redo alters or removes the active item.

#### 11. `frontend/src/components/CueInspector.tsx` (Modify)

*   **Type / Scope**: Studio regência inspector panel.
*   **Proposed Changes**:
    *   Remove `#btn-apply-regencia` and `dirty`/`onApplyRegencia` props.
    *   Add `autoSaveStatus`, `autoSaveError`, `onRetryAutoSave`, `regionsDirty`, `isResettingCues`, and `onRequestResetCues` props.
    *   Add quiet status bar (`"Atualizando regência..."`, `"Realinhando pré-contagem..."`, `"Regência salva"`, `"Erro ao atualizar regência"` + `"Tentar novamente"`).
    *   Add `"Restaurar avisos automáticos"` button in `"Todos os Avisos"` header (disabled when `readOnly || regionsDirty || isResettingCues`).
    *   Show unified `regionsDirty` lock banner and wrap editable controls in `<fieldset disabled={readOnly || regionsDirty}>`.
    *   Apply `450 ms` trailing debounce (with `onBlur`/`Enter` flush) for cue text, `track_name_text`, `lead_beats`, `event_bar`, and `event_beat`; restore previous non-empty text on blur if blank; dispatch `0 ms` for discrete controls.

#### 12. `frontend/src/components/TrackHeader.tsx` (Modify)

*   **Type / Scope**: Per-track mixer header component.
*   **Proposed Changes**:
    *   Add optional `onMixGestureStart?: (key: string) => void` and `onMixGestureEnd?: (key: string) => void` props wired to `onPointerDown`, `onPointerUp`, and `onPointerCancel` on volume and pan `<input type="range">` controls.

#### 13. `frontend/src/components/TopTransportBar.tsx` (Modify)

*   **Type / Scope**: Top transport control strip.
*   **Proposed Changes**:
    *   Add optional `onMasterGestureStart?: () => void` and `onMasterGestureEnd?: () => void` props wired to `onPointerDown`, `onPointerUp`, and `onPointerCancel` on the master volume `<input type="range">` control.

#### 14. `frontend/src/components/TimelineWorkspace.tsx` (Modify)

*   **Type / Scope**: Multitrack timeline and cue lane component.
*   **Proposed Changes**:
    *   Add compact `Desfazer` (`Undo2`) and `Refazer` (`Redo2`) icon buttons to the timeline toolbar with action-specific tooltips and disabled states.
    *   Forward `onMixGestureStart` / `onMixGestureEnd` to `TrackHeader`.

#### 15. `frontend/src/components/ShowSetlistPanel.tsx` (Modify)

*   **Type / Scope**: Show Mode setlist control panel.
*   **Proposed Changes**:
    *   Add compact `Desfazer` (`Undo2`) and `Refazer` (`Redo2`) icon buttons to the header with action-specific tooltips, wired to `showMode.undoShow` / `showMode.redoShow`.

#### 16. `frontend/src/App.tsx` (Modify)

*   **Type / Scope**: Application orchestration, modals, and keyboard shortcuts.
*   **Proposed Changes**:
    *   Replace `cuesDirty` and `handleApplyCues` with `useRegenciaAutoSave`; remove `cuesDirty` from `hasDirtyDrafts` (warn on switch only if `regenciaAutoSave.status === "error"` or `regionsDirty || clickDirty || trimDirty`).
    *   Add `await regenciaAutoSave.flush()` barriers before `handleApplyQuantization`, `handleApplyTrim`, `handleApplyClick`, `handleExport`, `handleStartReseparate`, `handleSelectProject`, and `handleRequestModeChange("show")`.
    *   Add `applyGeometryReload(updated, prevProject)` to handle lead-in bar changes without calling `openProjectIntoStudio`, preserving dirty drafts/selection/mix and mapping playhead by `deltaLeadInSec`.
    *   Wire `useStudioHistory` across regência, regions, click, trim, mixer faders/pan/mute/solo, and master volume; clear Studio stack only on project switch to a different song, re-separation reload, or `reanalyze` (never on Apply).
    *   Add confirmed Reset Regência Map modal (`showResetCuesConfirmModal`, `Cancelar` default focus, `"Restaurar avisos"` confirm action) that flushes pending saves, snapshots `before`, calls `regenciaAutoSave.resetCues()`, pushes one Undo entry on success, and hot-swaps `regencia.wav`.
    *   Fix `isEditable` to match only `TEXTAREA`, `isContentEditable`, and `INPUT` with `type` in `text|search|number|email|url|tel|password`.
    *   Register global `(Ctrl|Cmd)+Z`, `(Ctrl|Cmd)+Shift+Z`, and `Ctrl+Y` handler ignoring `e.repeat`, flushing open 400 ms buckets or canceling active drags, respecting modal guards, blocking project-mutating Studio undo when `isActiveProjectLocked || isTransitionBusy` (never blocking solely for `isSavingCues === true`), and displaying one non-stacking Undo/Redo toast.

#### 17. `frontend/src/styles/studio.css` (Modify)

*   **Type / Scope**: Studio and Show Mode stylesheets.
*   **Proposed Changes**:
    *   Add compact styles for `.regencia-autosave-bar` (idle/saving/realigning/saved/error + retry button), `.history-btn-group` (`Undo2`/`Redo2` toolbar buttons), `.regions-lock-banner`, and `#btn-reset-cues`.

#### 18. `frontend/src/hooks/__tests__/useUndoStack.test.ts` (Create)

*   **Type / Scope**: Vitest unit tests.
*   **Proposed Changes**:
    *   Cover push/undo/redo, future truncation on new push, 100-entry cap, scope isolation (`project_id` vs `show_id`), pointer gesture coalescing + cancel, and 400 ms idle bucket + `flushBucket()`.

#### 19. `frontend/src/hooks/__tests__/useRegenciaAutoSave.test.ts` (Create)

*   **Type / Scope**: Vitest unit tests.
*   **Proposed Changes**:
    *   Cover 0 ms vs 450 ms debounce, blank-text hold guard, single-flight latest-wins tail coalescing under delayed responses, stale-gen discard, `activeProjectId` switch fence, `flush()` barrier resolution/error behavior, and `resetCues()` serialization.

#### 20. `frontend/src/audio/__tests__/MultitrackAudioEngine.hotSwap.test.ts` (Create)

*   **Type / Scope**: Vitest unit tests (mocked Web Audio `AudioContext`).
*   **Proposed Changes**:
    *   Verify `hotSwapTrack()` does not pause other tracks, schedules 5 ms crossfade on dedicated `fadeGain` nodes, ignores stale swaps after `loadGen` or `activeProjectId` change, and `play()` selects a non-`"regencia"` track as `authKey` whenever stems/click exist.

### Verification Plan

*   **Backend Tests**: `/home/toniette/MaestroVS/engine/.venv/bin/pytest -q` (existing 36 tests plus `test_regencia_instant_and_reset.py`).
*   **Frontend Tests & Production Build**: `export PATH="/home/toniette/.nvm/versions/node/v20.20.1/bin:$PATH" && npm --prefix frontend test && npm --prefix frontend run build` (existing 13 tests plus 3 new test suites, zero TypeScript/Vite errors).
*   **Live Browser E2E Verification** (`http://127.0.0.1:5173`):
    1. Start playback in Studio Mode, drag a cue on the timeline, verify no Apply button exists, status updates (`"Atualizando regência..."` → `"Regência salva"`), and playback continues without interruption.
    2. Drag a track volume fader, press `Ctrl+Z` while focus remains on the slider, verify 1-step revert and toast `"Desfeito: ..."`; repeat for cue drag + `Ctrl+Shift+Z`.
    3. Edit `regions`, apply, press `Ctrl+Z`, verify Stage-on-Undo restores previous regions with `regionsDirty === true` and locks `CueInspector` under the unified banner without triggering RubberBand.
    4. Switch to Show Mode, start playback, reorder/edit items, press `Ctrl+Z`, verify playback continues uninterrupted and active song stays pinned via `activeItemId`.
    5. Click `"Restaurar avisos automáticos"`, confirm modal, verify cues reset while voice settings and region names remain intact, then press `Ctrl+Z` to restore prior manual cues.

--------------------------------------------------------------------------------

*Drafted with EGM*
