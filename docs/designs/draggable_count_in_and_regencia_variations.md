# Draggable Count-In Blocks in the Regência Map & Manual Regência Variations

* **Author:** toniette (adjudicated by Elephant Council)
* **Status:** Approved by EGM Council
* **Date:** 2026-12-28
* **Canonical Target Path:** `docs/designs/draggable_count_in_and_regencia_variations.md`

--------------------------------------------------------------------------------

## Overview

Wave 1 converts spoken count-in (`"Um, Dois, Três, Quatro"`) from an implicit, fixed pre-Bar-1 sequence controlled by `RegenciaSettings.include_count_in` into explicit, draggable `CueEvent` blocks inside `project.cues[]`. Musicians can move each count-in as one block inside active negative lead-in bars (`-2`, `-1`, intermediate beats) and inside the song body (`bar >= 1`), and place multiple count-ins per song.

To keep scope disciplined inside Wave 1 without adding extra waves, delivery is phased internally:
* **Phase 1a (Core Contract & Bugfixes)**: `schema_version = 5` (incl. `pipeline.py:919,1198,1342`), one-shot idempotent `v4 → v5` migration, decoupled `lead_in_planner.py`, dual-frame zero-less math (`clamp_zero` / `clampZero`), two-pass scheduler + golden fixtures, `reset_cues_from_current_regions` active-view fix, `dejargon.test.ts` scanner upgrade, and `"pré-roll"` fix in `lead_in_planner.py:114`.
* **Phase 1b (Patterns, Catalog & TTS Hardening)**: 4 declarative count-in patterns (`bar_1`, `bars_2_half`, `half_bar_last`, `spaced_2`), 2-tier BPM rate bucketing, WPM-scaled `espeak-ng`, clamped truncation fades, `edge-tts` cooldown circuit-breaker, categorized static PT-BR catalog (`regenciaCatalog.ts`), and `TimelineWorkspace`/`CueInspector` UX.

Every spoken beat stays aligned to Click beat timestamps (`<= 1e-6s` schedule parity across Python/TS golden fixtures; `<= 1 sample` onset alignment in rendered WAVs). This design supersedes the `CueEvent.event_bar >= 1` non-goal recorded in `docs/designs/negative_bar_head_margin.md`.

--------------------------------------------------------------------------------

## Shared Policy Constants (Single Reference)

| Constant / Policy | Value | Where Used |
| :--- | :--- | :--- |
| Out-of-window threshold | `block_start_sec < -0.005` | Pass 1 / Pass 2 dormancy (`Fora do trecho ativo`) |
| Contiguous reservation pad | `0.06 s` before/after count-in block (`+0.06 s` between Pass-2 cues) | Two-pass scheduler |
| Pass-2 minimum audible fit | `>= 0.25 s` | Trimming/pulling regular cues before suppressing |
| Announcement gap / offset | start `0.05 s`, guard `0.08 s` before earliest active count-in / first cue | Pass 1 bounded announcement |
| Truncation fade-out | `min(0.010, clip_dur * 0.4)` linear (on a `.copy()` slice in Python) | `regencia_generator.py`, `MultitrackAudioEngine.ts` |
| BPM-to-rate buckets (2 tiers) | `< 115 → "+0%"` · `>= 115 → "+22%"` (half-open, handles fractional BPMs) | `count_in_patterns.py`, `countInPatterns.ts` |
| `espeak-ng` WPM formula | `round(172 * (1 + rate_pct / 100))` (`172` / `210` WPM) | `_synth_espeak_to_wav` (`offline-espeak-pt-br-v2`) |
| Offline `edge-tts` breaker | `5.0 s` attempt timeout; trip on 1st DNS/conn error (or 2 consecutive errors); `60 s` cooldown | `regencia_generator.py`, `server.py` |

--------------------------------------------------------------------------------

## The Problem

1. **Implicit count-in outside `project.cues[]`**: Spoken count-in is injected implicitly when `RegenciaSettings.include_count_in` is `True`, preventing dragging, duplicating, varying patterns, or mid-song count-ins.
2. **Hardcoded `schema_version=4` & positive-only bar clamping**: `pipeline.py` hardcodes `schema_version=4` (`L919, L1198, L1342`), while `models.py:128` enforces `event_bar >= 1`. `_build_active_cues_for_trim`, `projectActiveViewForTrim`, `handleMoveCue`, `quantTimeToSnappedBarBeat`, `bar_beat_to_quant_time`/`barBeatToQuantTime`, `structure_analyzer.py:_compute_cue_times`, `recomputeCuesForRegions`, and `computeCueTimes` (last-region fallback) break or desync negative-bar cues.
3. **Single-pass Bar-1 collision model**: Single `occupied_until_sec` cursor cannot guarantee Click-beat lock across multiple count-ins, cannot guard silent gaps inside spaced patterns (`"Um — Dois —"`), and can push regular cues past their own `time_quant`.
4. **Fragmented synthesis & incomplete prewarm**: `COUNT_WORDS_PT` is duplicated across files (`regencia_generator.py:322,467`, `pipeline.py:2169`); `prewarm_regencia_phrases` omits `"Cinco"`/`"Seis"`; playback rate is hardcoded to `"+18%"`; `espeak-ng` ignores rate (`-s 172`); truncated clips lack fade-outs; offline `edge-tts` retries stall ~48 s per phrase; `reset_cues_from_current_regions` passes unshifted views when `trimmed_leading_bars > 0`; `lead_in_planner.py:114` emits forbidden term `"pré-roll"`.
5. **UI/pointer friction & blind dejargon test**: `CueInspector` has 16 flat presets, `min={1}`, `Math.max(1, currentBar)` (`App.tsx:3059, 3095`), hardcoded `beat = 3` (`virada`), `max={6}` negative-bar fallback, and missing `NumericInput.skipZero`. `TimelineWorkspace` hardcodes `totalCanvasHeight` (`L737`) / `cuesRowTop` (`L679`) / `76px` lane height, lets `.timeline-trim-handle.start` intercept `.cues-row`, lacks edge auto-scroll and `Escape` `onDragCuePreview(null)`, and ties `preRollMarkers.isCount` to `include_count_in`. `dejargon.test.ts` skips `src/data`, `src/audio`, `src/utils`, `src/hooks`, object fields, template strings, and display-helper `return "..."` lines.

--------------------------------------------------------------------------------

## Goals & Non-Goals

### Goals
* Store every spoken count-in as one draggable `CueEvent` block inside `project.cues[]`, allowing multiple blocks across active negative bars (`-2`, `-1`, intermediate beats) and music bars (`bar >= 1`).
* Guarantee Click-beat lock across BPM/meter changes via shared `advance_click_beats` and strict Pass-1 priority over Pass-2 regular cues.
* Preserve user placement across head-trim/margin edits using dual anchor frames (`event_bar < 0` relative to active Bar 1; `event_bar >= 1` relative to unshifted score bars) and non-destructive dormancy.
* Keep count-in edits strictly on the deferred-WAV fast path (`plan_lead_in()` decoupled from live `project.cues[]`, never triggering full 3-track Simple VS or 8-track multitrack realignments).
* Provide 4 declarative count-in patterns (`bar_1`, `bars_2_half`, `half_bar_last`, `spaced_2` covering `6/8` two-pulse feel) + 2 BPM tiers + categorized lazy-only PT-BR preset catalog passing the upgraded `dejargon.test.ts`.
* Perform a strictly one-shot idempotent `v4 → v5` migration (updating `models.py` and `pipeline.py:919,1198,1342`) retiring `include_count_in` from runtime scheduling/UI.

### Non-Goals
* Dragging/editing individual count-in digits (`"Um"`, `"Dois"`).
* Free-form step-sequencer DSL, subdivided `"E"` syllable tokens (pruned for TTS duration safety), or custom backend preset libraries.
* Auto-expanding `lead_in_bars` when dragging/adding/deleting count-in blocks.
* Eagerly prewarming the entire manual preset catalog on project load.

--------------------------------------------------------------------------------

## Resolved Author Decisions

* **Q1 (Out-of-window negative count-in):** Mute whole block when `block_start_sec < -0.005`, keep persisted with amber `Fora do trecho ativo` badge and one-click `Mover para o trecho ativo`.
* **Q2 (`Restaurar avisos automáticos`):** Regenerate only `cue_kind == "spoken"` cues; preserve all `count_in` blocks untouched (seeding one default `-1:1` `bar_1` block directly in `reset_cues_from_current_regions()` only when zero count-in blocks exist and `lead_in_beats >= n_beats_first`).
* **Q3 (Negative-bar drag scope):** Allow both `count_in` and `spoken` cues in negative bars (`event_bar != 0`), anchored backward from active Bar 1 under two-pass priority.

--------------------------------------------------------------------------------

## Critical User Journeys (CUJs)

1. **Drag & Variation (`CUJ 1`)**: In a `4/4 120 BPM` song with 2 lead-in bars (`-2:1` to `1:1`), drag count-in from `-1:1` to `-2:1` without grabbing `INÍCIO`, switch to `bars_2_half` (spans 2 bars with beat ticks, HUD `Contagem: -2:1 → 1:1 (8 tempos)`), click `Ouvir` (plays via local Web Audio without track reload). Dragging `bars_2_half` onto `-1:1` is permitted and displays `Contagem: -1:1 → 2:1 (8 tempos · cruza compasso 1)`.
2. **Mid-Song Collision (`CUJ 2`)**: Insert count-in at `16:1` colliding with `"Refrão"` (`17:1`, `lead_beats = 2`). Pass 1 locks `16:1–16:4` to Click; Pass 2 pulls/trims `"Refrão"` only if `>= 0.25 s` fits, otherwise suppresses it with a visible conflict badge and `processing_telemetry.warnings` entry.
3. **Head Trim & Dormancy (`CUJ 3`)**: Trim 4 bars (`trimmed_leading_bars = 4`). `-1:1` stays before new Bar 1 (resolved against active `regions[0]`, even if meter/BPM differ from trimmed bars `1–4`); `17:1` renders as active Bar `13:1`. Shrinking margin past `-2:1` keeps it dormant (`Fora do trecho ativo`); restoring margin reactivates it. Decreasing trim over active negative-bar cues warns the user before shifting Bar 1 back.
4. **One-Shot `v4 → v5` Migration (`CUJ 4`)**: Open v4 project with `include_count_in = true` and `lead_in_bars = 1` (even when `lead_in_beats == 0`). Migrates to one `-1:1` `bar_1` count-in and `schema_version = 5`. Deleting the block, saving, re-rendering regions/trim, and reloading keeps it deleted permanently.
5. **Lazy Categorized Catalog & Negative Regular Cue (`CUJ 5`)**: Select `"Cresce"` from *Dinâmica* — only `"Cresce"` fires TTS. Insert/drag a spoken cue into `-1:1` using zero-skipping `-1 ↔ 1` stepper and shortcut `N`.

--------------------------------------------------------------------------------

## Technical Plan

### 1. Schema v5 Data Model, One-Shot Migration & Decoupled Lead-In Planner

* **`ProjectMap.schema_version = 5`**: Update `models.py:193` AND all 3 hardcoded assignments in `pipeline.py` (`L919`, `L1198`, `L1342`). Update stale docstrings at `pipeline.py:640` and `models.py:242` (`server.py` has no `schema_version` occurrences).
* **`CueCategory` & `CueEvent` (`models.py`)**:
  * Add `CueCategory.COUNT_IN = "contagem"` (sole new enum variant; clean `CueCategory.TEMPO` comment at `L97` removing `Contagem`).
  * Add `cue_kind: Literal["spoken", "count_in"] = "spoken"` and `count_in_pattern: Optional[str] = None`.
  * Replace `event_bar: Field(ge=1)` with `@field_validator("event_bar")` requiring `v != 0`.
  * Model validator: when `cue_kind == "count_in"`, default `count_in_pattern = None` → `"bar_1"`, reject unknown pattern IDs with `ValidationError`, force `lead_beats = 0.0`, and set canonical non-empty `text = f"Contagem {pattern_label}"` / `display_label = f"Contagem {n_beats}/{den}"` (or keep supplied non-empty). When `cue_kind == "spoken"`, reject non-null `count_in_pattern` (or normalize `None`? Reject with `ValidationError` so API mismatches fail loudly).
* **One-shot `v4 → v5` migration (`migrate_project_map`)**:
  * Inside `if version < 5:`: compute `n_beats_first = int(regions[0]["time_signature_num"])` (skip seeding if `regions` is empty) and `eff_lead_in_beats = int(data.get("lead_in_beats") or 0) or (max(int(data.get("lead_in_bars") or 0), int(data.get("count_in_bars") or 0)) * n_beats_first)`.
  * If `config.regencia.include_count_in` is `True`, `eff_lead_in_beats >= n_beats_first`, and no `count_in` cue exists, append one explicit `-1:1` `bar_1` `count_in` `CueEvent` (independent of `include_structure`).
  * Set `schema_version = 5` and log one structured `logger.info` (`project_id`, `migrated_count_in`, `eff_lead_in_beats`).
* **New-project creation DTO**: Add explicit `initial_count_in: bool = True` on import/creation DTO (`ImportModal.tsx`), marking `RegenciaSettings.include_count_in` deprecated/migration-only and ignoring it across all runtime scheduling, prewarming, and UI. Verify `generate_demo_song` inherits seeding via `run_full_pipeline` (or seed directly if bypassed).
* **Decoupled `lead_in_planner.py`**: Keep `plan_lead_in()` completely independent of live `project.cues[]`: reserve lead-in length strictly from user-owned `click_settings.count_in_bars` (reserving 1 bar for `spoken_count_in_reserved` whenever `base_count_in >= 1`), `extra_head_beats`, and `announce_track_name` duration. Pass 1 bounds the announcement against `earliest_active_count_in_start` without altering `total_lead_in_bars`. Replace `"pré-roll"` with `"entrada"` in `lead_in_planner.py:114`.

### 2. Shared Count-In Pattern Matrix (4 Patterns × 5 Meters) & TTS Hardening

Define `COUNT_WORDS_PT = ("Um", "Dois", "Três", "Quatro", "Cinco", "Seis")` once in `engine/maestro_engine/count_in_patterns.py` (mirrored 1:1 in `frontend/src/audio/countInPatterns.ts`, re-exported by `regencia_scheduler.py` / `regenciaScheduler.ts` for existing `App.tsx:31` imports).

| Pattern ID | Label (PT-BR) | `2/4` | `3/4` | `4/4` | `5/4` | `6/8` (8th-note steps; offset 0..11 for 2 bars) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `bar_1` | `1 compasso` | `0:Um, 1:Dois` | `0:Um, 1:Dois, 2:Três` | `0:Um, 1:Dois, 2:Três, 3:Quatro` | `0:Um, 1:Dois, 2:Três, 3:Quatro, 4:Cinco` | `0:Um, 1:Dois, 2:Três, 3:Quatro, 4:Cinco, 5:Seis` |
| `bars_2_half` | `2 compassos` | `0:Um, 2:Um, 3:Dois` | `0:Um, 3:Um, 4:Dois, 5:Três` | `0:Um, 2:Dois, 4:Um, 5:Dois, 6:Três, 7:Quatro` | `0:Um, 3:Dois, 5:Um, 6:Dois, 7:Três, 8:Quatro, 9:Cinco` | `0:Um, 3:Quatro, 6:Um, 7:Dois, 8:Três, 9:Quatro, 10:Cinco, 11:Seis` *(bar 1 accents pulses 1 & 4)* |
| `half_bar_last` | `Meio compasso (final)` | `0:Um, 1:Dois` | `0:Dois, 1:Três` | `0:Três, 1:Quatro` | `0:Três, 1:Quatro, 2:Cinco` | `0:Quatro, 1:Cinco, 2:Seis` |
| `spaced_2` | `Espaçado (2 pulsos)` | `0:Um, 1:Dois` | `0:Um, 1.5:Dois` *(half-bar)* | `0:Um, 2:Dois` | `0:Um, 3:Dois` | `0:Um, 3:Dois` *(two dotted-quarter pulses)* |

* **Unified extractor across all 4 paths**: `extract_required_count_in_tokens(cues, regions)` drives `App.tsx` manifest preloading (across all project region BPM tiers), `prewarm_regencia_phrases` (fixing `"Cinco"`/`"Seis"` omission; `server.py:806` passes active-view `regions`), `generate_regencia_track_with_result`, and `rerender_guides_only` deferred peak composition.
* **TTS fixes (`regencia_generator.py`)**:
  * Return actual `eff_voice` from `synthesize_cue_phrase_with_meta()` so `_CLIP_KEY_TO_AUDIO` matches fallback voice (`Francisca`).
  * Scale `espeak-ng -s` via `round(172 * (1 + rate_pct / 100))` and salt disk cache key as `"offline-espeak-pt-br-v2"`.
  * Slice a copy (`seg = clip[:end - s0].copy()`) before applying clamped linear fade-out (`min(0.010, clip_dur * 0.4)`).
  * Add `skip_edge_tts: bool = False`, `5.0 s` attempt timeout, trip on 1st DNS/connectivity error (or 2 consecutive generic errors), and retain process-wide `_edge_tts_unavailable_until = time.monotonic() + 60.0` cooldown inside `prewarm_regencia_phrases` and `api_voice_clips_manifest`.

### 3. Dual-Frame Zero-Less Math & Cross-Region Beat Walking

* **Extend existing function instead of duplicating**: add `clamp_zero: bool = True` to `tempo_quantizer.py:bar_beat_to_quant_time` and `clampZero = true` to `timelineGrid.ts:barBeatToQuantTime` (no parallel `Signed` twin).
* **Centralized helper**: `project_cues_for_active_view(cues, active_regions, trimmed_leading_bars, lead_in_sec)` / TS `projectCuesForActiveView(...)`:
  * `event_bar < 0`: anchored backward from active Bar 1 (`lead_in_sec`), invariant to `trimmed_leading_bars`, resolved against **active `regions[0]`**.
  * `event_bar >= 1`: anchored to unshifted musical score bars (shifted by `±trimmed_leading_bars` between project and active views).
  * Fix `computeCueTimes` (`timelineGrid.ts`) fallback when `bar < regions[0].start_bar` to use `regions[0]` (not `regions[regions.length - 1]`). Remove `max(0.0, ...)` clamping on `speak_time_quant` inside `structure_analyzer.py:_compute_cue_times`.
  * **Reorder `pipeline.py:rerender_guides_only`** so `active_regs_g` is computed *before* `recompute_all_cue_times`, and pass `active_regions` + `trimmed_leading_bars` into `recompute_all_cue_times` and `useStudioHistory.ts:recomputeCuesForRegions`.
  * Fix `CueInspector.sortedCues` to sort on active-view `(bar, beat)` rather than raw `event_bar`. Warn before decreasing `trimmed_leading_bars` when active negative-bar cues exist.
* **`advance_click_beats(start_bar, start_beat, beat_offset, regions) -> Tuple[int, float]`**:
  * Zero-less crossing: advancing past `-1:N` lands directly on `1:1` (never Bar `0`).
  * Extrapolation: before `regions[0].start_bar`, uses `regions[0]` meter/BPM; past `regions[-1].end_bar`, uses `regions[-1]`.
  * Fractional `beat_offset` (e.g., `1.5` in `3/4` `spaced_2`): steps across region boundaries preserving remaining fraction in local meter units.
  * Final step duration cap: `slot_gap = local_beat_dur` (preventing trailing-digit over-bleed).

### 4. Exact Scheduler Contracts (`RegenciaScheduleResult`) & Reset Semantics

```python
@dataclass(frozen=True)
class CountInStep:
    beat_offset: float
    word: str

@dataclass(frozen=True)
class BlockSpan:
    start_sec: float
    end_sec: float

@dataclass(frozen=True)
class SkippedOverlapSlot:
    cue_id: str
    bar: int
    beat: float
    text: str

@dataclass(frozen=True)
class RegenciaScheduleResult:
    clips: List[ScheduledRegenciaClip]
    out_of_window_ids: List[str]
    suppressed_cue_ids: List[str]
    skipped_overlap_slots: List[SkippedOverlapSlot]
    block_spans_by_cue_id: Dict[str, BlockSpan]
    announcement_suppressed: bool
```
*(Mirrored 1:1 in `frontend/src/types.ts`.)*

* **Pass 1 (Hard-Locked Count-Ins & Bounded Announcement)**: sort enabled in-window count-ins (`block_start_sec >= -0.005`) by `(block_start_sec, cue.id)`; expand via `advance_click_beats`; overlapping later block slots skip & record `SkippedOverlapSlot`; reserve contiguous `[block_start - 0.06, block_end + 0.06]`. Place Track Name Announcement at `0.05 s` bounded by `min(earliest_active_count_in_start, first_reg_start) - 0.08`; if `<= 0` (e.g., count-in at `0.0 s`), suppress and set `announcement_suppressed = True`.
* **Pass 2 (Elastic Regular Cues)**: sort enabled regular cues by `(speak_time_quant, event_bar, event_beat, id)`; fit outside Pass-1 reservations and prior scheduled cues (`+0.06 s`); pull earlier / trim only if `>= 0.25 s` fits before reservation; never push past own `time_quant` (suppress & record in `suppressed_cue_ids`).
* **`generate_regencia_track_with_result(...) -> Tuple[np.ndarray, RegenciaScheduleResult]`** (keeping `generate_regencia_track(...)` as thin wrapper returning `np.ndarray`).
* **Locked API contract**: `PUT /api/projects/{project_id}/cues` and `POST .../cues/reset` keep **`response_model=ProjectMap`**; all diagnostics surface strictly via `processing_telemetry.warnings`.
* **Reset (`pipeline.py:reset_cues_from_current_regions`, `L2219`)**: preserve all `count_in` cues untouched; regenerate only `cue_kind == "spoken"`; if zero count-in blocks exist and `lead_in_beats >= n_beats_first`, construct the default `-1:1` `bar_1` `CueEvent` **directly** (do not attempt to call nested closure `structure_analyzer.py:353:add_cue`); pass `_active_view_for_project(...)` into `generate_regencia_track_with_result`.

### 5. Timeline, Inspector, Preview Sharing & Upgraded De-Jargon Gate

* **Shared preview playback (`MultitrackAudioEngine.ts`)**: add `activePreviewNodes` + `stopPreviews()` shared by `playVoicePreview()` and `playCountInSequencePreview(steps)` (routing through `guideBusGain` after Wave 2 bus split, applying `regenciaVolumeScale`, pinning active `regenciaClipBuffers` keys, cancelling on transport `play()`, and showing a PT-BR toast if `/api/voice/clips/manifest` fails).
* **`TimelineWorkspace.tsx` + `studio.css`**: compute single `cuesLaneHeight = Math.max(76, rowCount * 23 + 7)` driving `.lane-header.cues-h`, `.cues-row`, `totalCanvasHeight` (`30 + 46 + 54 + cuesLaneHeight + project.tracks.length * 68`), trim/click-stop heights, and `cuesRowTop` (`L679`). Isolate `.timeline-trim-handle.start` pointer events inside `.cues-row`; edge auto-scroll; call `onDragCuePreview?.(null)` on `Escape`. Capsules sized `spanSec * zoomPps` with beat ticks and progressive labels (`1·2·3·4` → `4t`). Update `preRollMarkers.isCount` (`L749`) from actual count-in blocks (remove `include_count_in` read). Dormant chip uses inflected copy: `count === 1 ? "← 1 contagem fora do início" : "← ${count} contagens fora do início"`.
* **`CueInspector.tsx` & `NumericInput.tsx`**: add `skipZero?: boolean` prop to `NumericInputProps` (`-1 ↔ 1` bar stepper); add `contagem: "Contagem"` to `CATEGORY_LABELS`; remove runtime `include_count_in` checkbox; clamp `virada` beat to `min(3, nBeats)`; fix negative-bar `max` fallback using `regions[0].time_signature_num`; insert both count-ins and regular cues at negative bars (`App.tsx:3059, 3095` → `currentBar={currentBarBeat.bar}`, shortcut `N`). Compact `+ Contagem` button + categorized tabs from `frontend/src/data/regenciaCatalog.ts` (lazy TTS only).
* **`App.tsx`**: update `handleMoveCue` (dual-frame), `buildScheduleForCues` (drop `count_in_bars_config`), `liveRegenciaPeaks` (remove `L2484–2553` `include_count_in` fallback), and `upcomingCue` (use `activeView.cues`, fallback to rendered schedule, end time from `block_spans_by_cue_id[cue.id].end_sec`); `console.warn` on sparse manifest failure.
* **`dejargon.test.ts` (upgraded once for Waves 1–4)**: recursively scan `src/App.tsx`, `src/uiLabels.ts`, `src/components`, `src/data`, `src/utils`, `src/hooks`, and `src/audio` (excluding `__tests__`/fixtures). Expand `extractVisibleTextFragments()` to cover object properties (`text`, `display_label`, `description`, `hint`, `subtitle`, `tooltip`, `message`, `warning`, `name`, `group`, `label`, `stage`, `error`), template literals, JSX `{"..."}`, and display-helper `return "..."` lines while keeping known internal enum IDs ignored.

--------------------------------------------------------------------------------

## Files to Create / Modify (Summary)

* **Create**: `engine/maestro_engine/count_in_patterns.py`, `frontend/src/audio/countInPatterns.ts`, `frontend/src/data/regenciaCatalog.ts`, `engine/tests/fixtures/regencia_count_in_golden.json`.
* **Modify (Backend)**: `models.py` (`v5`, `COUNT_IN`, validator, `migrate_project_map`, `TEMPO` comment), `tempo_quantizer.py` (`clamp_zero`), `lead_in_planner.py` (decoupled, `"entrada"` at `L114`), `regencia_scheduler.py` (`RegenciaScheduleResult`, two-pass, re-export `COUNT_WORDS_PT`), `regencia_generator.py` (`eff_voice`, `espeak_v2`, `.copy()` fade, `skip_edge_tts`, cooldown, `generate_regencia_track_with_result`, `regions` param on `prewarm_regencia_phrases`), `structure_analyzer.py` (unclamped `speak_time_quant`, `active_regions`), `pipeline.py` (`L919,1198,1342` → `5`, `L640` docstring, all 9 `_plan_project_lead_in` sites unchanged from cues, reorder `L2027` in `rerender_guides_only`, dual-frame `_build_active_cues_for_trim`, direct `-1:1` seed in `reset_cues_from_current_regions`, `processing_telemetry.warnings`), `server.py` (`L806` pass `regions`, circuit-breaker in `api_voice_clips_manifest`, keep `response_model=ProjectMap`).
* **Modify (Frontend)**: `types.ts`, `utils/timelineGrid.ts`, `audio/regenciaScheduler.ts`, `audio/MultitrackAudioEngine.ts`, `hooks/useStudioHistory.ts`, `hooks/useRegenciaAutoSave.ts` (verify `c.text.trim() === ""` accepts canonical count-in text), `components/NumericInput.tsx`, `components/ImportModal.tsx` (`initial_count_in`), `components/CueInspector.tsx`, `components/TimelineWorkspace.tsx`, `App.tsx`, `styles/studio.css`, `__tests__/dejargon.test.ts`.

--------------------------------------------------------------------------------

## Alternatives Considered

* **Reusing `schema_version = 4`**: Rejected — cannot distinguish unmigrated projects from projects where the user deliberately deleted migrated count-in blocks.
* **Separate `count_ins[]` array or N per-digit `CueEvent`s**: Rejected — duplicates undo/redo, selection, drag, and auto-save paths or allows orphaned digits.
* **Keeping `include_count_in` active at runtime**: Rejected — creates split-brain scheduling and UI state.
* **Single-pass `occupied_until_sec` cursor**: Rejected — cannot preserve Click-beat lock across multiple count-ins or block spaced-pattern gaps.
* **Partial clipping of out-of-window negative count-ins (Q1)**: Rejected — incomplete pickup misleads performers.
* **Wiping count-in blocks on `Restaurar avisos automáticos` (Q2)**: Rejected — destroys custom mid-song count-ins.
* **Restricting negative bars strictly to count-in blocks (Q3)**: Rejected — blocks spoken warnings inside lead-in bars.
* **Coupling `plan_lead_in()` to live `project.cues[]`**: Rejected (`F-15`) — moving a count-in block would alter `lead_in_bars` and trigger full multitrack realignments.
* **7 patterns + 4 BPM tiers + `"E"` token**: Rejected (`F-14`/`F-28`) — quadruples TTS cache churn and risks syllable overrun; 4 patterns + 2 BPM tiers cover live needs cleanly.
* **Eagerly prewarming manual catalog**: Rejected — adds unnecessary startup latency and offline churn.

--------------------------------------------------------------------------------

## Risk Matrix

| Risk | Likelihood | Impact | Mitigation |
| :--- | :--- | :--- | :--- |
| **`pipeline.py` reverting `schema_version` to `4` on re-render** | High (fixed in 1a) | Critical | Updated `L919,1198,1342` to `5` + pytest assertions after every pipeline entry point. |
| **Lead-in jump triggering full realignment on cue drag** | Medium | High | `plan_lead_in()` fully decoupled from `project.cues[]`; HUD warns on cross-Bar-1 overflow. |
| **Dual-frame drift on trimmed songs with changing meter/BPM** | Medium | High | Single `project_cues_for_active_view` helper + mixed-meter golden fixture + trim-restore warning. |
| **Offline `edge-tts` stalling project save/load** | High | Medium | `5.0 s` timeout, 1st-network-error trip, `60 s` process cooldown, `espeak-ng` WPM parity (`offline-espeak-pt-br-v2`). |
| **`_POLISHED_CLIP_CACHE` thrashing (max 256)** | Low | Medium | 2 BPM rate tiers (`< 115`, `>= 115`) + lazy catalog TTS. |
| **Rollback to pre-v5 binary** | Low | Medium | Pre-v5 binaries skip `v5` projects in `list_projects`; keep pre-upgrade `project.json` backup before migrating critical shows. |

--------------------------------------------------------------------------------

## Non-Functional Requirements

* **Interactive latency**: Count-in drag, pattern change, and undo/redo stay on browser sparse preview + deferred WAV rebuild (zero multitrack RubberBand realignment).
* **Cross-runtime parity**: `<= 1e-6 s` schedule parity on `regencia_count_in_golden.json`; `<= 1 sample` onset alignment in exported `02_Regencia.wav`.
* **Audio cleanliness**: Clamped linear truncation fade (`min(0.010, clip_dur * 0.4)`) on a copied slice eliminates digital pops with zero cache corruption.
* **De-jargon & observability**: `dejargon.test.ts` reports `[]`; `processing_telemetry.warnings` surfaces `out_of_window_ids`, `suppressed_cue_ids`, `skipped_overlap_slots`, and `announcement_suppressed`; `console.warn` logs sparse manifest fallbacks.

--------------------------------------------------------------------------------

## Verification Plan

### Backend (`pytest` from `/home/toniette/MaestroVS/engine`)
```bash
.venv/bin/pytest -q \
  tests/test_regencia_scheduler.py \
  tests/test_regencia_instant_and_reset.py \
  tests/test_pipeline.py \
  tests/test_trim_and_lead_in.py \
  tests/test_multitrack_ingest.py
```
Must cover:
* Golden fixture parity across 4 patterns × 5 meters, fractional BPM buckets (`114.9` vs `115.0`), cross-region `advance_click_beats` (incl. `-1:N → 1:1`, fractional `1.5`, final `slot_gap`), Pass-1/Pass-2 conflicts, `announcement_suppressed`, and mixed BPM/meter trim (`1–4` `3/4 @ 90` trimmed, `5+` `4/4 @ 140` active).
* One-shot `v4 → v5` migration (incl. `lead_in_beats == 0` with `lead_in_bars >= 1`, `include_structure == False`, `event_bar == 0` `ValidationError`, unknown pattern rejection, `schema_version == 5` after `run_full_pipeline`, `run_multitrack_pipeline`, and `rerender_regions_and_quantization`, delete permanence).
* Q3 spoken cues in negative bars; decoupled `lead_in_planner.py` invariance across `-2:1` / `-1:1` / 2-bar overlap; `reset_cues_from_current_regions` preserving custom count-ins and matching active trimmed view.
* `"Cinco"`/`"Seis"` prewarm, `eff_voice` key match, `offline-espeak-pt-br-v2` WPM scaling, `.copy()` truncation fade (`clip_dur = 0.005s`), `skip_edge_tts` + `60 s` cooldown circuit-breaker.

### Frontend (`vitest` & build from `/home/toniette/MaestroVS/frontend`)
```bash
npm test && npm run build
```
Must cover:
* `regenciaScheduler.test.ts`: golden fixture parity (`<= 1e-6 s`, `loopContext = undefined`) + `countInPatterns.ts` helpers (`bpmToCountInRate`, `getPatternBlockSpanSec`, `formatCountInCompactLabel`).
* `timelineGrid.test.ts`: `barBeatToQuantTime(..., clampZero=false)`, `regions[0]` fallback, `quantTimeToSnappedBarBeat` with `leadInBeats`, `projectCuesForActiveView` dual-anchor math.
* `useRegenciaAutoSave` canonical count-in `c.text.trim() !== ""` acceptance; `useStudioHistory` `recomputeCuesForRegions` dual-anchor undo/redo; `playCountInSequencePreview` cancellation & error toast.
* `dejargon.test.ts`: `[]` violations across recursive `src/` scan (incl. `lead_in_planner.py:114` verified free of `"pré-roll"`).
* `npm run build`: `tsc -b && vite build` exits `0`.

### Browser / Electron E2E Checklist
1. **CUJ 1**: Drag `-1:1 → -2:1` (trim handle isolated), switch `bars_2_half`, verify ticks & HUD, test cross-Bar-1 overflow at `-1:1`, click `Ouvir`, press `Escape` mid-drag verifying peak restore.
2. **CUJ 2**: Mid-song `16:1` colliding with `"Refrão"` (`17:1`); verify Pass-2 conflict badge and `02_Regencia.wav` parity.
3. **CUJ 3**: Trim 4 bars (`-1:1` stays, `17:1 → 13:1`); shrink margin past `-2:1` (`← 1 contagem fora do início` / `Fora do trecho ativo`); restore margin.
4. **CUJ 4**: Migrate v4 fixture, delete count-in, save, re-render regions, reload → stays deleted.
5. **CUJ 5**: Insert `"Cresce"` lazily (single TTS request); drag/insert regular cue at `-1:1` via `CueInspector` and shortcut `N`.