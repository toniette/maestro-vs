# Negative-Bar Head Margin & `INÍCIO` Trim Alignment

*   **Author:** toniette
*   **Status:** Proposed
*   **Date:** 2026-12-28

--------------------------------------------------------------------------------

## Overview

This design extends MaestroVS's head trim controls (`INÍCIO` drag handle on `TimelineWorkspace` and start controls in `TrimPanel`) so musicians can pull a song's start point into **negative bars** — up to **2 extra negative bars** beyond the configured lead-in (`count_in_bars` plus any track-name announcement), snapped strictly to **beats** — to add initial Click runway whenever needed. In the same pass, it resolves two confirmed codebase defects:

1.  The `INÍCIO` handle currently gets trapped at Bar 1 and darkens `-1 Cont.` under `.trim-curtain.head` because raw source sample `0` projects to `lead_in_sec`.
2.  A Phase 4 guard regression in `engine/maestro_engine/pipeline.py` erroneously raises `ValueError` for `import_mode == "multitrack"` inside `rerender_regions_and_quantization`, `reanalyze_project_from_raw_stems`, `ensure_regencia_wav_materialized`, `rerender_guides_only`, and `reset_cues_from_current_regions`.

All design decisions from [concepts_brief.md](file:///home/toniette/MaestroVS/concepts_brief.md) are locked and reflected below without divergence.

## The Problem

Musicians preparing live VS tracks often need extra beat-aligned Click breathing room before a song begins (for example, 2 beats or 1–2 extra bars before the count-in on tight intros or quick stage transitions), while keeping Bar 1 aligned with the musical downbeat and exported stems phase-locked.

Today, four structural constraints prevent this:

1.  **Conflated source-sample and pre-roll coordinates**: `TrimSettings.start_sample` is constrained to `>= 0` in raw source samples, while `orig_to_quant_anchors` and `buildFallbackAnchors` map `orig_sample = 0` to `lead_in_sec` (Bar 1). `TimelineWorkspace.tsx` renders `.trim-curtain.head` across `[0 .. draftStartCanvasX]`, visually darkening `-1 Cont.` even when trim is disabled, and `quantSecToOrigSample` clamps drags left of Bar 1 back to `0`.
2.  **Whole-bar pre-roll coupling across seven modules**: `lead_in_planner.py`, `click_generator.py`, `tempo_quantizer.py:build_quantized_grid_from_regions`, `regencia_scheduler.py`, `frontend/src/audio/regenciaScheduler.ts`, `TimelineWorkspace.tsx`, and `App.tsx` assume pre-roll is always an integer multiple of bars starting on Beat 1 at `t = 0`. A beat-snapped partial bar (e.g., +2 extra beats in 4/4 before `-1 Cont.`) breaks downbeat Click accents, misaligns spoken count-in (`regencia_scheduler.py` and `regenciaScheduler.ts` both ignore `count_in_start_sec` and recompute `(lead_in_bars - 1) * n_beats * beat_dur`), corrupts ruler ticks, and breaks the transport LCD.
3.  **Zero left drag space and unusable linear `TrimPanel` scale**: When `head_overhang_sec == 0`, `t = 0` sits flush at `scrollLeft == 0`, leaving zero canvas pixels to drag `INÍCIO` left. In `TrimPanel.tsx`, mapping a 4-minute song linearly across `280px` leaves `< 0.6px` per beat for 2 extra bars, making beat-accurate dragging impossible.
4.  **Fragmented `plan_lead_in` call sites and misplaced multitrack guard**: `pipeline.py` calls `plan_lead_in` in nine separate places without passing `trim_settings`, risking silent erasure of negative margin on cue/click edits or lazy `regencia.wav` materialization. Additionally, five non-separation functions in `pipeline.py` mistakenly reject `import_mode == "multitrack"`.

## Goals

*   Allow adding up to **2 extra negative bars** beyond configured lead-in (`count_in_bars` + optional track-name announcement), snapped to **beats** (`0 .. 2 * first_reg.time_signature_num`), via both `TimelineWorkspace` and `TrimPanel`.
*   Eliminate the Bar 1 `INÍCIO` handle trap and ensure `.trim-curtain.head` never darkens active lead-in bars (`-1 Cont.`, `Anúncio`, or active negative margin).
*   Play Click continuously from sample `0` (the first negative beat), with downbeat accents (`hi_hit`) anchored backwards from Bar 1 Beat 1 so `-1:1` and `1:1` always carry the downbeat accent even on partial leading bars.
*   Keep spoken count-in (`"Um, dois, três, quatro"`) strictly on Beat 1 of Bar `-1` (`count_in_start_sec = lead_in_sec - bar_dur`), activating automatically when `include_count_in == True` and `total_lead_in_beats >= time_signature_num` (even if `count_in_bars == 0`), staying silent on `< 1` full bar so voice is never clipped.
*   Keep track-name announcement fixed at `t = 0.05s` (`[Anúncio em 0,05s] → [Click extra] → [-1 Cont.] → [Compasso 1]`) and keep pre-Bar-1 pickup/anacrusis count-in anchored at `-1:1`.
*   Guarantee exact 0-sample WAV length parity across all studio tracks (`tracks/*.wav`, including `regencia_original.wav`) and all exported WAVs (`exporter.py`), keeping Bar 1 numbered as Bar 1 and keeping `ProjectMap` on `schema_version = 4` with lossless migration.
*   Fix the misplaced `import_mode == "multitrack"` rejection in `pipeline.py` so trim, regions, cues, click, and export succeed on multitrack projects.
*   Maintain 100% pass rate on `dejargon.test.ts` (zero forbidden UI strings such as `"pré-roll"`), `pytest`, `vitest`, and `tsc -b && vite build`.

## Non-Goals

*   Encoding negative margin as negative `TrimSettings.start_sample` or bumping `ProjectMap` to `schema_version = 5`.
*   Synthesizing temporary Web Audio Click hits in the browser for uncommitted negative draft beats prior to clicking `Aplicar`.
*   Extending negative trim margin beyond 2 extra bars (longer whole-bar lead-ins remain configurable via `Pré-Contagem` `0..4` bars).
*   Allowing `TempoRegion.start_bar`, `CueEvent.event_bar`, or `ClickSettings.manual_stop_bar` to store negative bar numbers.

## Open Questions

None. All design trade-offs were resolved by the author during `egm-brainstorm`:

*   **Click in negative margin**: Sounds continuously from the first negative beat (phase-locked backwards from Bar 1).
*   **Count-in alignment**: Always starts on Beat 1 of Bar `-1` immediately preceding Bar 1.
*   **Granularity & cap**: Snapped to beats, maximum `2` extra negative bars beyond configured lead-in.
*   **Export inclusion**: Included in all studio and exported WAVs with 0-sample parity.
*   **When `count_in_bars == 0` and negative margin is added**: Spoken count-in activates automatically on `-1:1` once `total_lead_in_beats >= time_signature_num` (when `include_count_in == True`); Click-only below 1 full bar.
*   **Track-name announcement placement**: Fixed at `t = 0.05s`.
*   **Pre-Bar-1 pickup/anacrusis (`origin_sample > 0`)**: Count-in remains at `-1:1` without auto-shifting to `-2:1`.

## Critical User Journeys (CUJs)

### CUJ 1: Adding Partial-Bar Negative Click Margin on Main Timeline
*   **Given**: A `4/4` song at `120 BPM` with `count_in_bars = 1` (`-1 Cont.`) and `trim.enabled = false` loaded in Studio Mode.
*   **When**: The musician inspects the timeline, grabs `INÍCIO` at the left edge of `-1 Cont.`, drags left by 2 beats (`-2:3`), and clicks `Aplicar`.
*   **Then**: At rest, `-1 Cont.` is not darkened by `.trim-curtain.head`; dragging left smoothly enters the pre-allocated negative runway snapped to beats with a visible HUD (`Início: -2:3 (-1,00s · +2 tempos)`); after applying, the rendered timeline has 6 pre-roll beats (`3.0s`), Click starts at `t = 0.0s` with `lo_hit` on `-2:3`, `lo_hit` on `-2:4`, `hi_hit` + `"Um"` on `-1:1` (`1.0s`), and `hi_hit` + music on Bar `1:1` (`3.0s`); all studio WAVs and exported WAVs share exact identical sample length.

### CUJ 2: Auto-Activating Spoken Count-In from `Pré-Contagem = 0` via `TrimPanel`
*   **Given**: A `4/4` song with `count_in_bars = 0` and `include_count_in = true`.
*   **When**: The musician opens `TrimPanel` (`Saída` tab), increments `Margem inicial (tempos)` to `2` beats and applies, then later increments to `4` beats (1 full bar) and applies.
*   **Then**: At `2` beats, Click sounds on `-1:3` and `-1:4` before Bar 1 with no clipped spoken voice; at `4` beats, spoken count-in (`"Um, dois, três, quatro"`) activates automatically at `-1:1` (`t = 0.0s`) without altering `count_in_bars = 0`, and clicking `Original (sem corte)` resets `extra_head_beats` back to `0` (reversible via `Ctrl+Z`).

### CUJ 3: Editing Cues, Click, and Exporting on a Multitrack Project with Negative Margin
*   **Given**: A `multitrack` VS project (with `regencia_original.wav`) configured with `extra_head_beats = 4` (1 extra negative bar) and `announce_track_name = true`.
*   **When**: The musician drags a cue block (triggering deferred auto-save), changes the Click timbre, and exports a ZIP bundle.
*   **Then**: All operations succeed without HTTP 500 errors; the announcement remains fixed at `t = 0.05s`; spoken count-in stays aligned to `-1:1` in both Studio sparse playback and exported `02_Regencia.wav`; `regencia_original.wav` and all exported WAVs preserve exact 0-sample parity and the extra negative bar.

## Technical Plan (Architecture)

```text
+------------------------------------------------------------------------------+
|                        SINGLE BEAT-NATIVE GEOMETRY                           |
|                                                                              |
|  TrimSettings.extra_head_beats (0 .. 2 * ts_num)   [Tempo/Meter Domain]      |
|  TrimSettings.start_sample     (>= 0)              [Immutable Source Domain] |
|                                      |                                       |
|                                      v                                       |
|  lead_in_planner.plan_lead_in(click, regencia, trim, first_reg, sr)          |
|   -> total_lead_in_beats = base_bars * ts_num + extra_head_beats             |
|   -> lead_in_samples     = round(total_lead_in_beats * beat_dur * sr)        |
|   -> spoken_count_in_on  = include_count_in && total_lead_in_beats >= ts_num |
|   -> count_in_start_sec  = lead_in_sec - bar_dur  (always Beat 1 of Bar -1)  |
|   -> announcement_start  = 0.05s (fixed, guarded < count_in_start_sec - 0.08)|
+-------------------+-----------------------------+----------------------------+
                    |                             |
        +-----------v-----------+     +-----------v-----------+
        |   BACKEND RENDERING   |     |   FRONTEND STUDIO UI  |
        | click_generator.py    |     | TimelineWorkspace.tsx |
        |  accent iff           |     |  left runway <= 2 bar |
        |  (N_tot - k) % ts == 0|     |  curtain only on cut  |
        | tempo_quantizer.py    |     | TrimPanel.tsx         |
        |  grid uses lead_beats |     |  0..48px neg SVG strip|
        | regencia_scheduler.py |     |  + beat stepper       |
        |  uses count_in_start  |     | regenciaScheduler.ts  |
        | pipeline.py (9 sites) |     |  1:1 count_in_start   |
        |  single wrapper +     |     | App.tsx LCD & preview |
        |  multitrack guard fix |     |  zero-less -N:beat    |
        +-----------------------+     +-----------------------+
```

### 1. Additive Schema (`schema_version = 4`)
*   `TrimSettings` ([models.py](file:///home/toniette/MaestroVS/engine/maestro_engine/models.py), [types.ts](file:///home/toniette/MaestroVS/frontend/src/types.ts)):
    *   Keep `start_sample: int = Field(default=0, ge=0)` strictly in immutable raw source-sample coordinates.
    *   Add `extra_head_beats: int = Field(default=0, ge=0, le=12)` (runtime-clamped to `<= 2 * first_reg.time_signature_num` when meter changes, e.g. `4/4 -> 3/4`).
    *   Mutual exclusion rule: when `extra_head_beats > 0`, `start_sample` is resolved as `0`; when `start_sample > 0`, `extra_head_beats` is `0`.
*   `ProjectMap`:
    *   Add `lead_in_beats: int = 0`, `extra_head_beats: int = 0`, and `count_in_start_sec: float = 0.0`.
    *   Update `migrate_project_map` to backfill defaults idempotently (inferring `lead_in_beats = lead_in_bars * first_reg.time_signature_num` and `count_in_start_sec` on legacy v1–v4 projects when absent).
*   `ProcessingTelemetry`:
    *   Add `extra_head_beats: int = 0`, `total_lead_in_beats: int = 0`, and `count_in_start_sec: float = 0.0`.

### 2. Backward-Anchored Pre-Roll Geometry & Zero-Less Bar Math
*   Single shared zero-less bar mapping (`..., -3, -2, -1, 1, 2, ...`, never Bar `0`) in both Python (`tempo_quantizer.py`) and TypeScript (`timelineGrid.ts`):
    *   For `beats_before_bar1 >= 1` and `n_beats = first_reg.time_signature_num`:
        *   `bar = -ceil(beats_before_bar1 / n_beats)`
        *   `beat = ((n_beats - (beats_before_bar1 % n_beats)) % n_beats) + 1` (1-indexed)
        *   Downbeat accent condition: `beat == 1` (`beats_before_bar1 % n_beats == 0`).
    *   Inverse in `bar_beat_to_quant_time` / `barBeatToQuantTime`: for `bar < 0`, `beats_before_bar1 = (-bar) * n_beats - (beat - 1)`, returning `first.start_time_quant - beats_before_bar1 * beat_dur`.
*   `lead_in_planner.py`:
    *   `LeadInPlan` adds `extra_head_beats: int`, `total_lead_in_beats: int`, and `spoken_count_in_active: bool`.
    *   `plan_lead_in(..., extra_head_beats: int = 0)` clamps `extra = min(2 * n_beats, max(0, extra_head_beats))`.
    *   Computes `base_bars = base_count_in + extra_announcement_bars` (if `base_count_in == 0`, `include_count_in == True`, `extra >= n_beats`, and `wants_announce`, ensures announcement reserves space ahead of the auto-activated `-1` count-in bar).
    *   `total_lead_in_beats = base_bars * n_beats + extra`.
    *   `lead_in_sec = total_lead_in_beats * beat_dur`; `lead_in_samples = round(lead_in_sec * sr)`.
    *   `spoken_count_in_active = bool(regencia_settings.include_count_in) and total_lead_in_beats >= n_beats`.
    *   `count_in_start_sec = max(0.0, lead_in_sec - bar_dur)` when `spoken_count_in_active` else `lead_in_sec`.
    *   `total_lead_in_bars = ceil(total_lead_in_beats / n_beats)` (keeping legacy display integer accurate).
*   `click_generator.py`:
    *   Accept `lead_in_beats: Optional[int] = None` (defaulting to `count_in_bars * first_reg.time_signature_num`).
    *   Iterate `k = 0 .. lead_in_beats - 1` at `t = k * first_beat_dur`, placing `hi_hit` iff `(lead_in_beats - k) % first_reg.time_signature_num == 0`, with subdivisions (`1/8`, `1/16`) continuous from `t = 0`.
*   `regencia_scheduler.py` & `frontend/src/audio/regenciaScheduler.ts`:
    *   Accept `total_lead_in_beats` (optional fallback `lead_in_bars * n_beats`).
    *   Replace `count_in_bars_config >= 1 and lead_in_bars >= 1` with `total_lead_in_beats >= n_beats`.
    *   Replace `(lead_in_bars - 1) * n_beats * beat_dur` with `count_in_start_sec` directly.
    *   Keep announcement anchored at `0.05s` (`safe_max_end = count_in_start_sec - 0.08`).
    *   Update Bar 1 cue anti-overlap check to use `count_in_start_sec` free window (`count_in_start_sec >= 0.45` and `not announcement_active`) rather than integer `lead_in_bars == 1 / >= 2`.

### 3. Unified Pipeline Wiring & Multitrack Guard Fix (`pipeline.py`)
*   Add one helper `_plan_project_lead_in(click, regencia, trim, first_reg, sr)` passing `extra_head_beats = trim.extra_head_beats if (trim and trim.enabled and trim.mode == "manual") else 0`, and call it at all 9 `plan_lead_in` call sites (`_render_tracks_to_dir`, `run_full_pipeline`, `run_multitrack_pipeline`, `rerender_regions_and_quantization`, `reseparate_project`, `reanalyze_project_from_raw_stems`, `ensure_regencia_wav_materialized`, `rerender_guides_only`, `reset_cues_from_current_regions`).
*   Update `tempo_quantizer.py:build_quantized_grid_from_regions` to accept optional `lead_in_beats: Optional[int] = None`.
*   Remove the misplaced `if project.import_mode == "multitrack": raise ValueError(...)` check from `rerender_regions_and_quantization`, `reanalyze_project_from_raw_stems`, `ensure_regencia_wav_materialized`, `rerender_guides_only`, and `reset_cues_from_current_regions` (keeping it strictly inside `reseparate_project`).
*   Keep `exporter.py` unchanged in structure: because `_render_tracks_to_dir` prepends identical `lead_in_samples` across all stems, `click`, `regencia`, and `regencia_original`, and enforces `_assert_sample_parity`, all exported WAVs inherit exact 0-sample parity automatically.

### 4. Frontend Timeline, `TrimPanel`, LCD & Preview Synchronization
*   **`TimelineWorkspace.tsx`**:
    *   Reserve `leftRunwayPx = isShow ? 0 : Math.max(headOverhangPx, remainingNegBeats * firstBeatDur * zoomPps)` where `remainingNegBeats = Math.max(0, 2 * nBeats - committedExtraBeats)`. Initialize `scrollLeft = leftRunwayPx` so active `t = 0` opens flush on the left.
    *   Fix `.trim-curtain.head`: never darken active lead-in `[0 .. lead_in_sec]`. Only shade (a) inactive left runway left of the drafted `INÍCIO` handle, and (b) cut source audio when `start_sample > origin_sample` (`[lead_in_sec .. draftStartQuantSec]`).
    *   Fix `INÍCIO` handle position and drag mapping:
        *   At rest with `extra_head_beats == committedExtraBeats` and `start_sample == 0`: sits at `leftRunwayPx` (`t = 0`, left edge of active lead-in).
        *   Dragging left of `leftRunwayPx` snaps to beats (`extra_head_beats` up to `2 * nBeats`, `start_sample = 0`), with smooth edge auto-scroll when the pointer approaches `rect.left + 32px`.
        *   Dragging right from negative beats reduces `extra_head_beats` down to `0` across `[0 .. committedExtraBeats * beatDur]`; dragging further right into positive audio sets `extra_head_beats = 0` and maps to `start_sample` via `quantSecToOrigSample`.
    *   Fix `.trim-handle-hud` clipping near `x = 0` (flip right-aligned or clamp within viewport bounds) and format negative drags as `Início: -2:3 (-1,00s · +2 tempos)` (with `· Limite máx.` at cap).
    *   Render pre-roll bar and beat lines backwards from Bar 1 (`project.count_in_duration_sec`), abbreviating negative bar labels cleanly at low zoom (`-2 An.`, `-1 Ct.`), and add subtle hatched styling for unapplied drafted negative margin.
    *   Fix playhead auto-follow (`playheadX = leftRunwayPx + px(currentTime)`) and cancel open Undo gesture on `Escape`.
*   **`TrimPanel.tsx`**:
    *   Piecewise `280px` SVG: `0..48px` dedicated negative-margin zone (subtle tint, beat tick lines, `0s` divider) + `48..280px` source waveform `[0..sourceSamples]`. Dragging the green start handle across `0..48px` snaps to `extra_head_beats` (`0 .. 2 * nBeats`); right of `48px` edits `start_sample` freely.
    *   Add compact `Margem extra (tempos)` stepper (`-` / `+` buttons + musical/seconds readout, e.g., `0` or `+2 tempos (-1,00s)`) mutually exclusive with `Corte inicial (s)`.
    *   Align `Auto` start position with `TimelineWorkspace` (`Math.min(firstBeatSample, autoStartSample)`), reset `extra_head_beats = 0` on `Auto` and `Original (sem corte)`, and update panel/button copy to inclusive jargon-free PT-BR (`Início e Fim (Corte e Margem)`, `Aplicar Início e Fim`).
*   **`App.tsx`, `ExportInspector.tsx`, `CueInspector.tsx`**:
    *   Update `currentBarBeat` LCD to compute negative `bar:beat` backwards from `count_in_duration_sec` using `firstReg.target_bpm` and `time_signature_num`.
    *   Update `buildScheduleForCues` and sparse clip loader dependencies to consume `count_in_duration_sec` / `count_in_start_sec` / `lead_in_beats`.
    *   Fix `setPreviewTrimWindow`: pass `pStart = 0` whenever `startS === 0` or `extra_head_beats > 0` (never clipping `-1 Cont.`), and show a concise hint in the dirty toolbar when negative margin is drafted (`Aplique para ouvir a margem extra de click`).
    *   Update lead-in summaries in `ExportInspector`, `CueInspector`, and `TimelineWorkspace` ruler header to show `+Nt` extra beats when `extra_head_beats > 0`.

## Alternatives Considered

### Alternative A: Overload `TrimSettings.start_sample` with Negative Integers
*   **Pros**: Avoids adding `extra_head_beats` to `TrimSettings`.
*   **Cons**: Conflates BPM-invariant raw source samples with tempo/meter-dependent musical beats; changing Region 1 BPM unsnaps the negative start from beats and can exceed 2 bars; breaks Pydantic `ge=0` schema v4 backward compatibility and `TrimPanel` `[0..sourceSamples]` math.
*   **Reason for Rejection**: Rejected during ideation: an orthogonal beat-domain field (`extra_head_beats`) is tempo-invariant and keeps `schema_version = 4` backward-compatible.

### Alternative B: Whole-Bar-Only Negative Extension (`extra_head_bars: 0..2`)
*   **Pros**: Avoids fractional-bar updates in `click_generator.py`, `regencia_scheduler.py`, `TimelineWorkspace`, and `App.tsx` LCD.
*   **Cons**: Cannot satisfy beat-level snapping (`encaixado no tempo`) for fractional negative margins such as 2 beats before `-1 Cont.`.
*   **Reason for Rejection**: Rejected by author: negative margin must snap to individual beats up to 2 extra bars.

### Alternative C: Synthesize Live Web Audio Preview Click for Uncommitted Negative Draft Beats
*   **Pros**: Lets users audition uncommitted negative Click hits before clicking `Aplicar`.
*   **Cons**: Duplicates `click_generator.py` timbre/subdivision synthesis in TypeScript, complicates transport offset/seek/loop math in `MultitrackAudioEngine`, and adds significant maintenance surface purely for transient uncommitted state.
*   **Reason for Rejection**: Rejected during ideation: visual negative beat runway + HUD + fast `.warped_cache`-backed apply path delivers clear feedback with minimal complexity.

### Alternative D: Forward-Anchored Click Accent (`hi_hit` at `t = 0`) on Partial Leading Bars
*   **Pros**: Leaves existing `click_generator.py` loop structure unchanged.
*   **Cons**: Shifts downbeat accents out of phase with `-1:1` spoken count-in and Bar `1:1` whenever `extra_head_beats % time_signature_num != 0`.
*   **Reason for Rejection**: Rejected during ideation: breaks musical phase-lock with Bar 1 and spoken count-in.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Backward Compatibility & Rollback**: Strictly additive fields on `schema_version = 4` (`extra_head_beats = 0`, `lead_in_beats = 0`, `count_in_start_sec = 0.0`). Existing v1–v4 projects load with 0-sample diff via `migrate_project_map`.
*   **Performance & Memory**: `.warped_cache` caches post-origin warped stems independently of `lead_in_samples`, so applying negative-margin changes skips RubberBand R3 completely. Worst-case 2 extra bars at 30 BPM in 6/4 (~24 s across 8 stereo tracks) uses ~67 MB RAM (well within the 1.6 GiB audio engine preload budget).
*   **UI Jargon Enforcement**: Zero forbidden strings from `FORBIDDEN_UI_TERMS` in `frontend/src/uiLabels.ts` (specifically never using `"pré-roll"` / `"pre-roll"` in any visible text, label, or tooltip).
*   **Observability**: Persist `extra_head_beats`, `total_lead_in_beats`, and `count_in_start_sec` in `ProcessingTelemetry` and structured pipeline logs, plus assert `abs(active_regions[0].start_time_quant - lead_in_samples / sr) <= 0.002` in `_render_tracks_to_dir`.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Files to Create/Modify

#### 1. `engine/maestro_engine/models.py` (Modify)
*   **Type / Scope**: Python Data Models & Schema v4 Migration
*   **Proposed Changes**: Add `extra_head_beats: int = Field(default=0, ge=0, le=12)` to `TrimSettings`; add `lead_in_beats: int = 0`, `extra_head_beats: int = 0`, `count_in_start_sec: float = 0.0` to `ProjectMap`; add `extra_head_beats`, `total_lead_in_beats`, `count_in_start_sec` to `ProcessingTelemetry`; backfill defaults idempotently in `migrate_project_map`.

#### 2. `engine/maestro_engine/lead_in_planner.py` (Modify)
*   **Type / Scope**: Python Beat-Native Lead-In Authority
*   **Proposed Changes**: Add `extra_head_beats: int`, `total_lead_in_beats: int`, and `spoken_count_in_active: bool` to `LeadInPlan`. Extend `plan_lead_in(..., extra_head_beats: int = 0)` to clamp `0 .. 2 * n_beats`, auto-activate spoken count-in when `include_count_in` and `total_lead_in_beats >= n_beats` (even if `count_in_bars == 0`), keep announcement fixed at `0.05s`, and compute exact `lead_in_samples` and `count_in_start_sec = lead_in_sec - bar_dur`.

#### 3. `engine/maestro_engine/audio_trimmer.py` (Modify)
*   **Type / Scope**: Python Trim Resolver
*   **Proposed Changes**: Add `resolve_extra_head_beats(settings: TrimSettings, time_signature_num: int) -> int` returning `0` unless `settings.enabled and settings.mode == "manual"`, clamped to `0 .. 2 * time_signature_num`; enforce `start_sample = 0` in `resolve_effective_trim` when `extra_head_beats > 0`.

#### 4. `engine/maestro_engine/tempo_quantizer.py` (Modify)
*   **Type / Scope**: Python Grid & Coordinate Math
*   **Proposed Changes**: Accept optional `lead_in_beats: Optional[int] = None` in `build_quantized_grid_from_regions`; add zero-less negative bar/beat helper `beats_before_bar1_to_bar_beat(beats_before, n_beats)`; fix `bar_beat_to_quant_time` for `bar < 0` to use zero-less numbering (`-1` = 1 bar before Bar 1).

#### 5. `engine/maestro_engine/click_generator.py` (Modify)
*   **Type / Scope**: Python Click Synthesizer
*   **Proposed Changes**: Accept optional `lead_in_beats: Optional[int] = None` in `generate_click_track`; iterate `k in range(total_beats)` from `t = 0.0`, placing `hi_hit` iff `(total_beats - k) % n_beats == 0` with continuous subdivisions (`1/8`, `1/16`) so Click sounds from sample `0` and stays phase-locked to `-1:1` and `1:1`.

#### 6. `engine/maestro_engine/regencia_scheduler.py` & `engine/maestro_engine/regencia_generator.py` (Modify)
*   **Type / Scope**: Python Regência Scheduler & Renderer
*   **Proposed Changes**: Add optional `total_lead_in_beats: Optional[int] = None` to `build_regencia_schedule`; activate spoken count-in on `settings.include_count_in and total_lead_in_beats >= n_beats`; place count-in words directly at `count_in_start_sec` instead of `(lead_in_bars - 1) * n_beats * beat_dur`; update Bar 1 cue guard to check actual free time before `count_in_start_sec`; wire `total_lead_in_beats` in `generate_regencia_track`.

#### 7. `engine/maestro_engine/pipeline.py` (Modify)
*   **Type / Scope**: Python Pipeline Orchestration & Multitrack Bug Fix
*   **Proposed Changes**: Introduce `_plan_project_lead_in(click, regencia, trim, first_reg, sr)` and replace all 9 `plan_lead_in` call sites; thread `lead_in_beats` into `build_quantized_grid_from_regions`, `generate_click_track`, and `generate_regencia_track`; persist `lead_in_beats`, `extra_head_beats`, `count_in_start_sec`, and telemetry fields in `ProjectMap` / `_apply_render_metadata`; assert Bar 1 phase alignment in `_render_tracks_to_dir`; remove the misplaced `if project.import_mode == "multitrack": raise ValueError(...)` check from the 5 non-separation functions (`rerender_regions_and_quantization`, `reanalyze_project_from_raw_stems`, `ensure_regencia_wav_materialized`, `rerender_guides_only`, `reset_cues_from_current_regions`).

#### 8. `frontend/src/types.ts`, `frontend/src/utils/timelineGrid.ts`, `frontend/src/utils/trimCoords.ts` (Modify)
*   **Type / Scope**: Frontend Schema Types & Shared Grid/Trim Math
*   **Proposed Changes**: Mirror `extra_head_beats`, `lead_in_beats`, `count_in_start_sec` in `types.ts`; fix `barBeatToQuantTime` in `timelineGrid.ts` for zero-less `bar < 0` and export `beatsBeforeBar1ToBarBeat(beatsBefore, nBeats)` + `formatNegativeBarBeat`; fix `buildFallbackAnchors` in `trimCoords.ts` to account for `firstBeatSec` and add helper mapping between negative beats and timeline seconds.

#### 9. `frontend/src/audio/regenciaScheduler.ts` (Modify)
*   **Type / Scope**: Frontend 1:1 Regência Scheduler Parity
*   **Proposed Changes**: Mirror `regencia_scheduler.py` changes identically (`total_lead_in_beats`, auto-activation when `>= nBeats`, count-in at `count_in_start_sec`, free-window Bar 1 cue guard).

#### 10. `frontend/src/components/TimelineWorkspace.tsx`, `frontend/src/components/TrimPanel.tsx`, `frontend/src/components/ExportInspector.tsx`, `frontend/src/components/CueInspector.tsx`, `frontend/src/App.tsx`, `frontend/src/styles/studio.css` (Modify)
*   **Type / Scope**: Frontend Interactive Trim, Ruler, LCD & Styling
*   **Proposed Changes**:
    *   `TimelineWorkspace.tsx`: Pre-allocated Studio Mode left negative runway (`<= 2` bars, collapsed in Show Mode), edge auto-scroll during drag, beat-snapped negative drag for `INÍCIO`, fix `.trim-curtain.head` so active lead-in is never darkened, fix viewport-clamped `.trim-handle-hud` with `-2:3 (-1,00s · +2 tempos)` readout, backward-anchored pre-roll bar/beat lines & abbreviated labels, fix `playheadX` auto-follow with `leftRunwayPx`, and Escape gesture cancel.
    *   `TrimPanel.tsx`: Piecewise `0..48px` negative runway + `48..280px` source waveform SVG, beat-snapped `Margem extra (tempos)` stepper mutually exclusive with `Corte inicial (s)`, aligned `Auto` start calculation, `Auto`/`Original` resetting `extra_head_beats = 0`, jargon-free PT-BR copy.
    *   `App.tsx`: Include `extra_head_beats: 0` in `DEFAULT_TRIM_OFF` + normalization helper, fix `currentBarBeat` LCD for partial negative bars, update `buildScheduleForCues` & clip loader deps for `count_in_duration_sec` / `lead_in_beats`, fix `setPreviewTrimWindow` (`pStart = 0` when untrimmed/negative), accurate Undo labels.
    *   `ExportInspector.tsx` & `CueInspector.tsx`: Display `+Nt` extra beats in lead-in summaries when non-zero.
    *   `studio.css`: Styles for negative beat runway, drafted negative margin highlight, and `TrimPanel` negative stepper.

#### 11. Automated Test Suites (Modify)
*   **Type / Scope**: Backend & Frontend Unit/Integration Tests
*   **Proposed Changes**:
    *   `engine/tests/test_trim_and_lead_in.py`: `extra_head_beats` across `4/4`, `3/4`, `6/8`; clamp at `2 * ts_num` (including meter change); `count_in_bars == 0` auto-activating spoken count-in at `>= 1` full bar vs Click-only below 1 bar; fixed announcement at `0.05s`; partial-bar backward-anchored Click `hi_hit` accents; 0-sample parity across studio + exported WAVs + secondary cue/click re-renders; v1–v4 migration.
    *   `engine/tests/test_regencia_scheduler.py` & `frontend/src/audio/__tests__/regenciaScheduler.test.ts`: Cross-language golden parity fixtures for partial and full extra negative bars (`extra_head_beats = 2, 4, 8`) with and without announcement and `count_in_bars = 0`.
    *   `engine/tests/test_multitrack_ingest.py`: Verify trim (including negative head margin), cue edit, and export succeed on `import_mode == "multitrack"` projects with 0-sample parity including `regencia_original.wav`.
    *   `frontend/src/utils/__tests__/trimCoords.test.ts` & `frontend/src/__tests__/timelineGrid.test.ts`: Zero-less negative bar/beat formatting, inverse math, and fallback anchor tests.
    *   `frontend/src/__tests__/dejargon.test.ts`: Assert zero forbidden terms across all updated UI files.

### Verification Plan

*   **Backend Tests**: `PYTHONPATH=engine engine/.venv/bin/pytest -v engine/tests/test_trim_and_lead_in.py engine/tests/test_regencia_scheduler.py engine/tests/test_multitrack_ingest.py engine/tests/test_simple_vs.py` — 100% pass, including 0-sample WAV parity and multitrack trim regression.
*   **Frontend Tests & Build**: `export PATH="/home/toniette/.nvm/versions/node/v20.20.1/bin:$PATH" && npm --prefix frontend run test && npm --prefix frontend run build` — 100% `vitest` pass (including `dejargon.test.ts` and golden scheduler parity) and 0 `tsc`/Vite errors.
*   **Live Browser E2E Verification** (`http://127.0.0.1:5173`): Confirm `-1 Cont.` is not darkened at rest, dragging `INÍCIO` left snaps to negative beats up to `-2` extra bars with unclipped HUD (`-2:3`), `TrimPanel` negative stepper + SVG stay bidirectionally synced, `Cancelar` reverts cleanly, Show Mode hides runway/handles, and 0 console errors occur.

--------------------------------------------------------------------------------

<!-- Provenance: Indicates initial structural drafting via EGM. -->

*Drafted with EGM*
