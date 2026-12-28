# Variable-Topology VS Import, Free Manual Trim, Instant Regência, Precision Controls & Metering

*   **Author:** toniette
*   **Status:** Proposed
*   **Date:** 2026-12-27

--------------------------------------------------------------------------------

## Overview

This design specifies a four-phase expansion of MaestroVS covering studio editing precision, real-time audio feedback, stage metering, and flexible VS audio ingestion:

*   **Phase 1 — Studio Controls, Naming & Real-Time Metering**: Rename `"Synths / Metais / Outros"` to `"Outros"` and `"Regência (Voz Guia)"` to `"Regência"` across new and legacy projects; introduce a shared `<EditableSlider>` enabling double-click numeric entry on all sliders (track volume, pan on the `-100..+100` / `E100..C..D100` scale, master volume, and import sensitivity); add 60 fps `AudioWorkletNode`-backed vertical per-track meters and a stereo `E`/`D` Master meter with a post-meter safety limiter; fix `.cue-drag-hud` viewport positioning and actionable `regionsDirty` guidance.
*   **Phase 2 — Instantaneous Regência Updates**: Replace full-song 50–80 MB `regencia.wav` roundtrips on cue movement with a sparse client-side phrase-clip sampler and in-memory waveform compositor (<16 ms live audio and waveform reflection), backed by deterministic clip-scheduling parity with Python export and a strict export flush barrier.
*   **Phase 3 — Interactive Free Manual Trim**: Add synchronized drag handles on both the main timeline (displaying dimmed non-destructive head/tail overhang so handles drag both inward and outward) and `TrimPanel`, removing the Bar 1 start clamp in manual mode via phase-locked non-destructive grid re-anchoring and live Web Audio auditioning.
*   **Phase 4 — Variable-Topology Track Model, Simple VS & Multitrack VS Import**: Generalize the hardcoded 8-track model (`schema_version = 4`) to support (a) Multitrack VS imports (multi-file, folder, `.zip`, mixed audio formats/rates/lengths) grouped into up to 6 canonical musical stems (omitting empty stems), discarding incoming Click tracks (optionally using them as a beat oracle), and storing any incoming Regência inside the single `"Regência"` track with a 1-click `Original / Gerada` source toggle; and (b) Simple VS imports (normal Stereo/Mono with optional skip-separation into 1 `music` track, plus optional Split-Channel VS where one channel holds Guia/Click and the other holds Mono Music).

## The Problem

Empirical testing and codebase audits identified six interconnected limitations in MaestroVS:

1.  **Rigid single-track neural import workflow**: Musicians frequently already own multitrack VS packs (6–24 WAV/MP3/FLAC stems, folders, or `.zip` archives) or ready-to-play Stereo/Mono/Split-Channel VS files that do not need slow neural stem separation. Today, MaestroVS only accepts one stereo mix, runs separation on every upload, and hardcodes an 8-track schema across `stems_catalog.py`, `pipeline.py`, `audio_trimmer.py`, `exporter.py`, `show_plans.py`, and `ExportInspector.tsx` (which silently strips or drops any track outside those 8 IDs).
2.  **Slow cue-map feedback (1.3–3.0 s latency) and invisible drag HUD**: Moving a cue block triggers server-side synthesis and disk write of a full-song 50–80 MB `regencia.wav` (>95% digital silence), followed by HTTP download and full-song `decodeAudioData()`. Meanwhile, `.cue-drag-hud` applies `position: fixed` to canvas-local coordinates, rendering Row 0 off-screen above the viewport, and `handleExport` ignores failed auto-save flushes.
3.  **Non-intuitive and restricted manual trimming**: Manual head/tail trimming requires typing source-sample seconds inside the `Exportar` tab's `TrimPanel`, cannot be dragged on the main timeline or `TrimPanel` waveform, and is hard-clamped at Bar 1 in both `audio_trimmer.py` and `tempo_quantizer.py`.
4.  **Imprecise slider editing and crowded track naming**: Track faders, pan controls, master volume (which lacks any numeric readout), and sensitivity sliders cannot be edited by double-clicking to type exact values. Long track labels (`"Synths / Metais / Outros"`, `"Regência (Voz Guia)"`) truncate in the compact `TrackHeader`.
5.  **Zero live level visibility and unprotected master summing**: Musicians have no per-track or Master `E`/`D` level meters during soundcheck or live Show Mode, and linear summing of 8–9 tracks in `MultitrackAudioEngine` has no output safety limiter.
6.  **Pre-existing defects blocking variable topologies**: `MultitrackAudioEngine.ts` splits mono buffers to Left-only when routed into `ChannelSplitterNode(2)`, `App.tsx:defaultMixStates` ignores `tr.muted`, `ExportInspector` keeps stale `selectedTracks` across project switches, `App.tsx:handleApplyTrim` performs a double re-render, and `pipeline.py:1331` calls `quantize_stems` with an invalid `use_rubberband` keyword argument.

## Goals

*   Deliver all six capabilities in four ordered, independently verifiable phases within one coherent architecture and schema (`ProjectMap` `schema_version = 4`, additive migration from v1–v3).
*   Normalize track display labels to `"Outros"` and `"Regência"` on both new and legacy persisted projects while preserving `track.id` compatibility in Show Plans.
*   Provide double-click numeric entry on every slider/fader via one reusable `<EditableSlider>` using the `-100..+100` (`E100..C..D100`) pan scale, zero first-click audio jumps, single atomic Undo entries, and Show Mode live-playback protection.
*   Render 60 fps post-fader per-track vertical meters (`6–8px` on the right edge of `TrackHeader`) and a stereo `E`/`D` Master meter in `TopTransportBar` using a dedicated `AudioWorkletNode` (with `AnalyserNode` fallback), 0 React re-renders/s, 0% idle CPU after pause decay, and a post-meter Master safety limiter.
*   Reduce cue-drag audio and waveform update latency from `1.3–3.0 s` to `< 16 ms` via client-side cached phrase-clip scheduling with deterministic Studio/Export timing parity, visible `.cue-drag-hud`, actionable `regionsDirty` controls, and a hard export flush barrier.
*   Support interactive head/tail trim dragging on both `TimelineWorkspace` (with dimmed non-destructive overhang allowing inward and outward drags) and `TrimPanel`, permitting manual head trimming past Bar 1 with phase-locked non-destructive grid re-anchoring and live Web Audio audition.
*   Support Multitrack VS import (multi-file, folder, `.zip`; mixed formats/rates/lengths; pre-import mapping review; streaming 2-pass accumulation; ZIP security hardening; omitted empty stems; Click discard + optional tempo oracle; single `"Regência"` track with `Original / Gerada` toggle defaulting to `Original` when imported).
*   Support Simple VS import for both normal Stereo/Mono audio (with optional skip-separation into 1 `music` track) and Split-Channel VS (`Guia` on one channel, `Música` on the other), preserving Stereo/Mono export intent and upgradeability to 6-instrument separation.
*   Maintain 100% pass rate on `dejargon.test.ts` (`FORBIDDEN_UI_TERMS`), unit tests (`pytest` + `vitest`), production build (`tsc -b && vite build`), and live browser verification.

## Non-Goals

*   Arbitrary user-defined track counts beyond the 6 canonical musical stems, `music`, `click`, and `regencia`.
*   Separate 9th mixer track for incoming Regência (incoming and generated guides share the single `"Regência"` track via a source toggle).
*   Running neural separation on already-multitrack VS projects (`Separar` action is disabled on `multitrack` projects).
*   Per-track EQ, dynamics rack, or real-time audio effects beyond volume, pan, mute/solo, and the Master output safety limiter.
*   Cloud hosting, remote archive sync, or rewriting the BS-RoFormer or RubberBand R3 engines.

## Open Questions

All eight architectural decisions identified in [concepts_brief.md](file:///home/toniette/MaestroVS/concepts_brief.md) were resolved by the author prior to drafting:

*   **Delivery structure**: Single phased specification (4 ordered phases).
*   **Free start trim past Bar 1**: Phase-locked non-destructive re-anchoring (sample-free cut; new Bar 1 anchors on first surviving beat/bar `>= trim_start`; sub-bar fragment enters as faded pickup at end of count-in; earlier regions and cues remain hidden and recoverable).
*   **Main timeline un-trimming UX**: Render dimmed non-destructive head/tail overhang on `TimelineWorkspace` (auto-scrolled to active start) so handles drag both inward and outward.
*   **Canonical pan scale**: Retain `-100..+100` (`E100..C..D100`, where `-50` / `E50` = half-left `-0.5`).
*   **Incoming Regência representation**: Single guide track named `"Regência"` with a 1-click `Original / Gerada` toggle when imported regência exists (defaulting to `Original`), without adding an extra track lane.
*   **Multitrack empty stems**: Omit unassigned empty stems from `project.tracks` (show only instruments with real audio).
*   **Simple VS scope**: Normal Stereo/Mono audio (with optional skip-separation) plus optional Split-Channel VS mode (`Guia` on one side, `Música` on the other).
*   **Per-track meter layout & engine**: Slim vertical bar (`6–8px`) pinned to right edge of `TrackHeader`, backed by a dedicated `AudioWorkletNode` stereo peak/RMS processor (with automatic `AnalyserNode` fallback).

## Critical User Journeys (CUJs)

### CUJ 1: Precision Mix Editing and Live Stage Metering (Phase 1)

*   **Given**: A loaded project in Studio Mode or Show Mode with tracks `"Click / Metrônomo"`, `"Regência"`, `"Bateria"`, `"Baixo"`, `"Guitarra / Violão"`, `"Teclado / Piano"`, `"Voz"`, and `"Outros"`.
*   **When**: The musician double-clicks the `Baixo` volume slider (or readout) and types `92` + `Enter`, double-clicks `Guitarra / Violão` pan and types `E35` + `Enter`, double-clicks Master Volume and types `85` + `Enter`, and presses `Space` to play.
*   **Then**: No audio jump occurs on the first click of any double-click; each commit records one Undo entry; exact values (`92%`, `E35`, `85%`) apply immediately; vertical post-fader meters animate smoothly at 60 fps on every unmuted track (dropping to zero on muted/non-soloed tracks); Master `E`/`D` bars reflect true stereo split levels; any clip triggers a click-to-clear indicator while the post-meter safety limiter prevents DAC clipping; pausing decays meters to zero and halts the meter animation loop.

### CUJ 2: Instantaneous Cue-Map Editing During Playback (Phase 2)

*   **Given**: A project playing in Studio Mode with existing cues on the timeline.
*   **When**: The musician drags the `"Refrão"` cue block 2 bars earlier while playback is running (or paused), then presses `Ctrl+Z` and later clicks `Exportar`.
*   **Then**: `.cue-drag-hud` remains visibly anchored to the dragged chip (including Row 0 and scrolled positions) displaying both event and speak bar/beat; the `"Regência"` waveform and scheduled Web Audio playback update within `< 16 ms` of drop (0 full-song `regencia.wav` roundtrips); `Ctrl+Z` reverts immediately in `< 16 ms`; `project.json` persists asynchronously; clicking `Exportar` waits on a strict flush barrier (aborting with a clear error if persistence failed) and produces `02_Regencia.wav` matching Studio timing.

### CUJ 3: Free Manual Head and Tail Trim on Main Timeline and TrimPanel (Phase 3)

*   **Given**: A processed song whose intro has 4 unwanted bars before the band enters and 8 seconds of tail decay.
*   **When**: The musician drags the left trim handle on the main timeline past Bar 1 to Bar 5 (or to a half-bar pickup before Bar 5), auditions the cut live, clicks `Aplicar corte`, and later drags the left handle back outward across the dimmed overhang to recover 2 bars.
*   **Then**: While dragging, both `TimelineWorkspace` and `TrimPanel` stay synchronized through the bidirectional coordinate mapper and live Web Audio audition plays the exact cut + tail fade-out without clicking or seeking; applying the cut keeps Click 100% phase-locked to the band, splices any sub-bar pickup smoothly into the count-in, and preserves all surviving regions and cues; dragging back outward across the dimmed overhang restores the hidden audio, regions, and cues without re-running separation; handles are hidden and inert in Show Mode.

### CUJ 4: Importing a Multitrack VS Pack with Click and Original Regência (Phase 4)

*   **Given**: A local folder or `.zip` archive containing 14 mixed-format tracks (WAV + MP3, 44.1 kHz and 48 kHz, varying lengths) covering drums, bass, keys, synth pads, a `Click_120.wav`, and a `Guia_Voz.wav` (no vocals or guitar tracks).
*   **When**: The musician selects `VS Multipista` in `ImportModal`, chooses the folder/files/`.zip`, reviews the pre-filled classification table (verifying `Click_120.wav` is marked `Ignorar (Click)` and `Guia_Voz.wav` is marked `Regência Original`), adjusts one generic `Track_04.wav` from `Outros` to `Teclado / Piano`, and clicks `Importar VS`.
*   **Then**: The engine streams files in two passes without exceeding RAM/disk budgets, discards `Click_120.wav` (optionally harvesting its beat grid), sums musical tracks into `Bateria`, `Baixo`, `Teclado / Piano`, and `Outros` (omitting empty `Voz` and `Guitarra / Violão`), and creates a single `"Regência"` track defaulting to `Original` with a 1-click toggle to switch to `Gerada`. Switching `Original` ↔ `Gerada` immediately switches playback, waveform, and export source (`02_Regencia.wav` / `03_Click_e_Regencia.wav`).

### CUJ 5: Importing a Simple VS (Normal Stereo/Mono or Split-Channel) Without Separation (Phase 4)

*   **Given**: Either (a) a stereo/mono backing track MP3/WAV where the musician disables `Separar instrumentos`, or (b) a legacy split-channel VS file with Click/Guia on Left and Mono Music on Right.
*   **When**: The musician selects `Música única` in `ImportModal`, disables instrument separation (and in case (b) enables `VS dividido (Guia em um lado, Música no outro)` choosing `Direita = Música`), and submits.
*   **Then**: Import completes in seconds on the fast queue lane (never blocked by neural separation or `PlaybackGuard`), creating 3 tracks (`Click / Metrônomo`, `Regência`, and `Música`), generating structural/break/tempo cues without unreliable single-instrument guesses, routing Mono playback cleanly to both ears when centered, preserving Stereo/Mono channel intent on WAV export, and keeping the `Separar` action available if the user later chooses to upgrade to 6 instruments.

## Technical Plan (Architecture)

The four phases share one additive schema (`ProjectMap` `schema_version = 4`), one audio graph in `MultitrackAudioEngine`, and dynamic role-based track iteration across the Python engine and React frontend.

```text
+----------------------------------------------------------------------------------+
|                           FRONTEND (React + Web Audio)                           |
|                                                                                  |
|  ImportModal (Musica Unica [Normal | Dividido E/D] / VS Multipista + Mapping)    |
|        |                                                                         |
|  TopTransportBar (EditableSlider Master + E/D Meter + Clip Latch)                |
|  TrackHeader (68px: EditableSlider Vol/Pan + Regencia Orig/Gerada + 7px Meter)   |
|  TimelineWorkspace (Dimmed Trim Overhang + Drag Handles + Fixed Cue Drag HUD)    |
|        |                                                                         |
|  MultitrackAudioEngine                                                           |
|   - Track: source -> fadeGain -> gainNode(explicit 2ch) -> MeterWorklet -> Pan   |
|   - Regencia: Sparse Clip Sampler (Gerada) OR Preloaded Buffer (Original)        |
|   - Master: masterGain -> MasterMeterWorklet(E/D) -> SafetyLimiter -> dest       |
|   - Imperative rAF Meter Registry (0 React re-renders, 0% idle CPU)              |
+------------------------------------+---------------------------------------------+
                                     | HTTP localhost / Electron IPC
+------------------------------------v---------------------------------------------+
|                        BACKEND (FastAPI + Audio Engine)                          |
|                                                                                  |
|  server.py: /import-multitrack(-local), /voice/clips/batch, /voice/clip/{key},   |
|             /projects/{id}/regencia-source, unified /trim (+click)               |
|  multitrack_ingest.py + archive_utils.py + multitrack_classifier.py              |
|   - 2-pass streaming accumulation, ZIP hardening, optional Click beat oracle     |
|  regencia_scheduler.py (shared spec w/ TS: sequential clips, no 0.55s merge)     |
|  audio_trimmer.py + tempo_quantizer.py (phase-locked free trim + orig<->quant)   |
|  stems_catalog.py + models.py (schema v4) + pipeline.py + exporter.py + shows    |
+----------------------------------------------------------------------------------+
```

### Phase 1: Naming, `<EditableSlider>`, `AudioWorklet` Metering & Drag HUD Fixes

1. **Track Naming & Legacy Normalization**
   * Update `engine/maestro_engine/stems_catalog.py`:
     * `STEM_METADATA["other"]["name"] = "Outros"`
     * `GUIDE_METADATA["regencia"]["name"] = "Regência"`
   * Update `engine/maestro_engine/structure_analyzer.py`: set `INSTRUMENT_PT["other"] = "outros instrumentos"` (matching existing `PHRASE_PT["other"] = "Frase de instrumentos"` and `SOLO_PT["other"] = "Solo instrumental"`).
   * Add idempotent legacy normalization in `engine/maestro_engine/models.py:migrate_project_map`: rewrite `track.name == "Synths / Metais / Outros"` (for `id == "other"`) to `"Outros"`, and `track.name == "Regência (Voz Guia)"` (for `id == "regencia"`) to `"Regência"`.

2. **Shared `<EditableSlider>` Control (`frontend/src/components/EditableSlider.tsx`)**
   * Single reusable wrapper replacing raw `<input type="range">` across all four slider sites:
     * Track Volume (`TrackHeader.tsx`): `0..1.3`, `step=0.01`, display `0–130%` (align `types.ts` and `show_plans.py` bounds consistently).
     * Track Pan (`TrackHeader.tsx`): `-1..+1`, `step=0.01`, display `E100..C..D100` (`-100..+100` canonical scale).
     * Master Volume (`TopTransportBar.tsx`): `0..1.2`, `step=0.01`, adding a visible numeric `%` readout next to the slider.
     * Import Sensitivity (`ImportModal.tsx`): `0.1..0.95`, `step=0.01`, display `10–95%`.
   * **Double-Click Without First-Click Audio Jump**: On `pointerdown`, capture `prePointerValue`. If `dblclick` activates on either the slider or its numeric readout, immediately restore `prePointerValue`, cancel any open `onMixGestureStart` without committing a history entry, and swap the readout/slider footprint into an inline `<input type="text">` (`min-width: 56px`, auto-focused and selected).
   * **Parser & Keyboard Contract**: Reuses `parseAndClampNumber` from `NumericInput.tsx` plus a pan parser accepting `C`/`c`/`0` (`0`), `E`/`L` prefix (negative `/ 100`), `D`/`R` prefix (positive `/ 100`), signed numbers `-100..+100` (`/ 100`), optional `%`, and PT-BR decimal comma (`,`). Invalid/empty input reverts to the pre-edit value (never emitting `NaN`). `Enter` and `onBlur` commit one atomic Undo entry (`pushMix` / Show Mode snapshot); `Escape` reverts and calls `stopPropagation()`; `Alt+Click` resets to the control's default (`100%` or `C`).
   * **Show Mode Live Safety**: When `mode === "show" && isPlaying`, inline text editing is disabled so a focused text input cannot hijack global `Space` Play/Pause on stage.

3. **Real-Time 60 fps Metering (`AudioWorkletNode`) & Post-Meter Master Limiter**
   * **Web Audio Graph (`frontend/src/audio/MultitrackAudioEngine.ts`)**:
     * Enforce explicit 2-channel stereo upmix on every track's `gainNode` (`channelCount = 2; channelCountMode = "explicit"; channelInterpretation = "speakers"`) so mono buffers play equally in both ears at center pan.
     * Per track: `source -> fadeGain -> gainNode -> trackMeterNode -> panMatrix -> masterGain`. Tapping post-`gainNode` guarantees muted and non-soloed tracks read zero.
     * Master bus: `masterGain -> masterMeterNode (2-ch E/D) -> masterSafetyLimiter -> ctx.destination`, where `masterSafetyLimiter` is a `DynamicsCompressorNode` configured as a fast safety limiter (`threshold = -0.5 dB`, `knee = 0`, `ratio = 20`, `attack = 0.001 s`, `release = 0.05 s`). Because `masterMeterNode` taps pre-limiter, the Master `E`/`D` meter truthfully displays overs/clipping while the limiter protects stage IEMs and PA outputs from digital hard clipping.
   * **`meterWorklet` Processor (`frontend/src/audio/meterWorklet.ts`)**:
     * Loaded once per `AudioContext` via Vite module URL (`new URL("./meterWorklet.ts", import.meta.url)` or Blob URL fallback) with automatic `AnalyserNode` fallback when `AudioWorklet` is unavailable (e.g., jsdom/Vitest).
     * Processes each 128-sample render quantum on the audio thread, tracking true sample-by-sample `peakL`, `peakR`, `rmsL`, `rmsR` and posting compact numeric snapshots at ~60 Hz (zero per-frame heap allocation on the main thread).
   * **Out-of-React Imperative UI Pipeline**:
     * `MultitrackAudioEngine` exposes `subscribeMeter(id: string | "master", listener)` and drives one shared `requestAnimationFrame` loop that updates DOM refs directly (`style.transform = scaleY(...)` / `scaleX(...)` + clip LED class) — **0 React re-renders/sec**.
     * Ballistics: `-60 dB..0 dB` scale (green `< -12 dB`, amber `-12..-3 dB`, red `> -3 dB`), frame-rate-independent falloff (`24 dB/s`), peak-hold (`1200 ms` hold, `18 dB/s` fall), clip latch at `>= -0.1 dBFS` cleared on click (plain PT-BR tooltip `"Sinal muito alto (clique para limpar)"`, zero `"dBFS"` text).
     * Idle & lifecycle guarantees: when playback pauses, the rAF loop continues only until all meters decay to `-60 dB`, then cancels itself (`0%` idle CPU). All per-track worklet nodes disconnect cleanly inside `disposeActiveTracks()`.
   * **Compact Geometry**:
     * `TrackHeader`: `7px` vertical meter pinned to the right edge of the `68px` card (zero row-height increase; preserves exact lockstep with `TimelineWorkspace` waveform lanes).
     * `TopTransportBar`: `56px` wide dual horizontal `E` / `D` bar + clip dot inside `.master-volume`, fitting cleanly at `1120px` minimum Electron window width.

4. **`.cue-drag-hud` & `regionsDirty` Fixes**
   * Fix `.cue-drag-hud` in `TimelineWorkspace.tsx` and `studio.css`: compute viewport coordinates from `scrollRef.current.getBoundingClientRect()` (with viewport-edge clamping and automatic flip below the chip on Row 0) and display both event and speak coordinates (`Compasso 17 · Tempo 1 (fala 16:3)`).
   * Only mark `regionsDirty = true` when timing fields change (`start_bar`, `end_bar`, `target_bpm`, `time_signature_num`, `time_signature_den`, add/remove region), not on region name edits. Unify `"Regiões"` terminology and add inline `"Aplicar andamento"` and `"Descartar"` buttons to the timeline lock banner.

---

### Phase 2: Instantaneous Regência (Sparse Cue-Clip Sampler Engine)

1. **Shared Deterministic Scheduling Specification**
   * Extract pure placement logic into `engine/maestro_engine/regencia_scheduler.py` and mirror it 1:1 in `frontend/src/audio/regenciaScheduler.ts`, validated by cross-language golden parity fixtures.
   * **Eliminate Composite String Merging**: Remove the `0.55 s` phrase concatenation in `regencia_generator.py` that produced cold composite strings (`"Refrão. Entra bateria"`). Instead, both Python and TypeScript schedule adjacent cues sequentially as individual cached clips (`start_sec = max(t_speak, last_end_sec + 0.06)`), preserving Bar-1 announcement guards, count-in bar protection, `settings.volume` gain, and `total_target_samples` cutoff. Every cue move achieves a 100% clip cache hit with identical timing in Studio and WAV Export.

2. **Lightweight Phrase-Clip Endpoints**
   * `POST /api/voice/clips/manifest`: accepts `{ voice, speech_rate, sample_rate, phrases: string[] }`, ensures every phrase is synthesized and cached in `_POLISHED_CLIP_CACHE` / `.tts_cache/`, and returns `Array<{ key, text, duration_sec, mini_peaks }>` (`mini_peaks` at 30 bins/sec for fast client waveform composition).
   * `GET /api/voice/clip/{key}`: serves the polished mono 16-bit WAV (~30–60 KB) with immutable cache headers.

3. **Client-Side Sparse Playback & Waveform Compositor**
   * On project load (and on voice/rate/text changes), the frontend fetches the clip manifest and decodes only missing phrase `AudioBuffer`s (~0.5–1.5 MB total per song vs. 50–80 MB full-song WAV).
   * When `active_regencia_source === "generated"`, `MultitrackAudioEngine` plays `"regencia"` by scheduling only the active phrase `AudioBufferSourceNode`s into `regencia.gainNode` (handling mid-clip seeks via `src.start(when, offsetInsideClip)` and loop wrap-around).
   * On cue drag/drop, toggle, delete, or `Ctrl+Z`:
     1. Recompute the placement schedule and composite the 900-bin `"regencia"` waveform array in memory (`< 1 ms`) from cached `mini_peaks`.
     2. Reschedule future clips on `MultitrackAudioEngine` immediately (`< 5 ms`), fading out any currently speaking moved clip over `5 ms`.
     3. Debounce `PUT /api/projects/{id}/cues` (`250 ms`) to persist `project.json` asynchronously; backend marks `regencia_wav_dirty = True` and materializes `tracks/regencia.wav` lazily in the background (or synchronously on `export` / Show Mode preload if dirty). Frontend skips re-downloading `regencia.wav` when the client schedule already matches `gen` and lead-in geometry did not change.
   * **Strict Export & Apply Flush Barrier**: Fix `App.tsx` so `handleExport`, `handleApplyQuantization`, `handleApplyClick`, and `handleApplyTrim` check `const ok = await regenciaAutoSaveRef.current.flush()`; if `!ok`, attempt one retry or abort the operation with an explicit error toast so stale `regencia.wav` is never exported silently.
   * Surface a compact sync indicator directly in the timeline toolbar so users see save state regardless of which Inspector tab is open.

---

### Phase 3: Interactive Free Manual Trim (Timeline + TrimPanel)

1. **Bidirectional Coordinate Projection (`origSample <-> quantSec`)**
   * Persist compact piecewise anchor pairs `orig_to_quant_anchors: List[Tuple[int, float]]` (built from `timemap_pairs` / `beat_times_orig` + `regions` + `origin_sample` + `lead_in_samples`) in `ProjectMap` (`schema_version = 4`).
   * Implement pure symmetric functions `origSampleToQuantSec(sample, anchors)` and `quantSecToOrigSample(sec, anchors)` in both Python (`tempo_quantizer.py`) and TypeScript (`frontend/src/utils/trimCoords.ts`).

2. **Phase-Locked Non-Destructive Head Trim Past Bar 1**
   * Keep `TrimSettings.start_sample` and `TrimSettings.end_sample` in immutable untrimmed source-sample coordinates (`[0..source_num_samples]`).
   * Remove the `first_beat_orig_sample` clamp in `audio_trimmer.py`, `tempo_quantizer.py`, and `TrimPanel.tsx` when `trim.mode == "manual"`. Unify minimum surviving span to `1.0 s` across backend and frontend.
   * When `eff_trim_start > first_beat_orig_sample`:
     * Identify `first_active_bar` (`>= 1`) as the first original bar whose `bar_start_orig_sample >= eff_trim_start`. Set `trimmed_leading_bars = first_active_bar - 1`.
     * Any sub-bar audio in `[eff_trim_start, bar_start_orig_sample(first_active_bar))` is spliced as a faded pickup (`15 ms` fade-in) at the tail of `lead_in_samples`, clamped to `<= lead_in_samples - 0.15 * sr`, keeping Click 100% phase-locked to the band's downbeats.
     * Keep all `TempoRegion`s and `CueEvent`s non-destructively in immutable source-bar coordinates (`1..total_source_bars`). During playback/render/display, bars `< first_active_bar` are excluded from active rendering and displayed dimmed in the left overhang; active bar numbers display `bar - trimmed_leading_bars` (starting at Bar 1 after the count-in). Expanding the left handle back outward reduces `trimmed_leading_bars` and restores all hidden regions and cues intact.
   * **Avoid Redundant RubberBand Re-Warps**: Cache warped musical stems (or crop post-warp when regions did not change and only trim bounds changed) so applying a trim update finishes rapidly without re-running full RubberBand R3 time-stretching.

3. **Dimmed Overhang & Synchronized Handles Across Timeline and TrimPanel**
   * Persist `head_overhang_sec` and `tail_overhang_sec` (in quantized-timeline seconds) plus `source_peaks_db` so `TimelineWorkspace` renders dimmed non-destructive overhang regions before the active start and after the active end, auto-scrolling horizontally to the active start on load/apply.
   * Both `TimelineWorkspace` (left/right vertical trim handles with `>= 14px` hit target, `ew-resize` cursor, live time/bar tooltip, hidden in Show Mode and when locked or `regionsDirty`) and `TrimPanel` (draggable green SVG bound lines) edit the exact same `draftTrim` state, calling `stopPropagation()` + `setPointerCapture()` to prevent accidental seeks.
   * **Live Audition & Single-Call Commit**: While dragging handles, `MultitrackAudioEngine` enforces a temporary preview window `[previewStartQuant, previewEndQuant]` with a live `GainNode` tail fade-out ramp. Whenever `draftTrim` differs from committed trim, a toolbar bar on the timeline shows `"Corte alterado"` + `"Aplicar corte"` + `"Cancelar"`. Add `beginTrimGesture` / `commitTrimGesture` to `useStudioHistory`. Extend `PUT /api/projects/{id}/trim` to accept optional `click` settings alongside `trim` so `handleApplyTrim` performs one atomic backend call instead of two sequential re-renders.

---

### Phase 4: Variable-Topology Model (`schema_version = 4`), Simple VS & Multitrack VS Import

1. **Dynamic Track Catalog & Additive Schema v4**
   * `stems_catalog.py`:
     * `MUSICAL_STEM_IDS = ("drums", "bass", "guitar", "piano", "vocals", "other")`
     * `SIMPLE_MUSIC_ID = "music"` (`{"name": "Música", "color": "#38bdf8", "default_volume": 0.90}`, export `"04_Musica.wav"`)
     * `GUIDE_IDS = ("click", "regencia")`
     * `ALL_KNOWN_TRACK_IDS = GUIDE_IDS + (SIMPLE_MUSIC_ID,) + MUSICAL_STEM_IDS`
   * `models.py`:
     * Add `SeparationEngine.NONE = "none"`.
     * Bump `ProjectMap.schema_version = 4` with additive fields (defaulted in `migrate_project_map` for v1–v3 projects):
       * `import_mode: Literal["single_separated", "single_unseparated", "multitrack"] = "single_separated"`
       * `source_channel_mode: Literal["stereo", "mono"] = "stereo"`
       * `split_channel_music_side: Optional[Literal["left", "right"]] = None`
       * `has_original_regencia: bool = False`
       * `active_regencia_source: Literal["generated", "original"] = "generated"`
       * `original_regencia_peaks: List[float] = Field(default_factory=list)`
       * `trimmed_leading_bars: int = 0`, `head_overhang_sec: float = 0.0`, `tail_overhang_sec: float = 0.0`
       * `orig_to_quant_anchors: List[Tuple[int, float]] = Field(default_factory=list)`
       * `regencia_wav_dirty: bool = False`
     * Extend `ProcessingTelemetry` with `import_mode`, `channel_mode`, `has_original_regencia`, `discarded_files`, `imported_file_map`, `trimmed_head_past_bar1`, and `shifted_bars`.
   * **Backend Role-Based Iteration**:
     * `show_plans.py`: update `_strip_solo_fields` whitelist from `ALL_TRACK_IDS` to `ALL_KNOWN_TRACK_IDS` so Show Plan mix defaults/overrides for `"music"` survive save/load.
     * `job_queue.py`: update `is_neural_engine` so `SeparationEngine.NONE` and `SeparationEngine.FAST_DSP` both run on the `"fast"` lane (never paused by `PlaybackGuard`).
     * `pipeline.py`, `audio_trimmer.py`, `exporter.py`: iterate over actual present musical tracks (`[k for k in raw_stems if k in MUSICAL_STEM_IDS or k == SIMPLE_MUSIC_ID]`). Keep `"regencia_original"` in `raw_stems/` when present so it warps and trims in lockstep with musical tracks into `tracks/regencia_original.wav`, while strictly excluding it from `compute_linked_gain`, `detect_tail_click_stop_sample`, `structure_analyzer.py`, and `10_VS_Mix_Sem_Click.wav`. Fix pre-existing crash bug at `pipeline.py:1331` (`quantize_stems(..., return_report=True)` without invalid `use_rubberband` kwarg).
     * `exporter.py`: export `02_Regencia.wav` and `03_Click_e_Regencia.wav` from `tracks/regencia_original.wav` when `active_regencia_source == "original"` (and from materialized `tracks/regencia.wav` when `"generated"`); write true 1-channel Mono WAV for `04_Musica.wav` when `source_channel_mode == "mono"`; skip silent `10_VS_Mix_Sem_Click.wav` or mirror `"music"` cleanly when only 1 musical track exists.

2. **Single `"Regência"` Track with `Original / Gerada` Toggle**
   * No 9th track row is added to `project.tracks`, `TimelineWorkspace`, or `ShowPlan`.
   * When `has_original_regencia === true`, `ProjectMap` initializes `active_regencia_source = "original"`.
   * `TrackHeader` (on the `"Regência"` card) and `CueInspector` display a compact 1-click toggle (`Original` | `Gerada`). Clicking it calls `PUT /api/projects/{id}/regencia-source` (`< 5 ms` JSON update), immediately switches `MultitrackAudioEngine` between the preloaded `regencia_original.wav` buffer and the Phase 2 sparse clip scheduler, and swaps the `"Regência"` lane waveform between `original_regencia_peaks` and generated peaks. When editing cues while `Original` is active, `CueInspector` shows a non-blocking banner with a 1-click `"Ouvir Regência Gerada"` button.

3. **Multitrack VS Ingestion (2-Pass Streaming, ZIP Hardening & Pre-Import Review)**
   * **Discovery & Pre-Import Review**:
     * In Electron, extend `electron/main.js` and `preload.js` with `pickMultitrackFiles()`, `pickMultitrackFolder()`, and `inspectMultitrackPaths(paths)` (reads filenames and `.zip` central directories locally with zero HTTP loopback copy). In browser mode, read selected file lists or `.zip` central directories client-side before upload.
     * Run deterministic PT-BR/EN NFKD filename classification (`multitrack_classifier.py` + mirrored TS preview helper) into `drums | bass | guitar | piano | vocals | other | regencia_original | discard_click`, pre-filling a compact review table in `ImportModal` where each file shows its assigned group and a 1-click dropdown override (unrecognized files default to `other` with a `"Revisar"` badge; Click files default to `Ignorar (Click)`).
   * **ZIP Security (`engine/maestro_engine/archive_utils.py`)**:
     * Reject `..` traversal, absolute paths, symlinks (`(external_attr >> 16) & 0o170000 == 0o120000`), password-protected entries, and nested `.zip` archives with friendly PT-BR HTTP 400 errors. Ignore `__MACOSX/`, `.DS_Store`, `Thumbs.db`, `._*`, and non-audio files (reporting ignored counts). Enforce a streaming uncompressed byte counter (`<= 4 GiB`), max `64` audio files, and `shutil.disk_usage >= MIN_FREE_DISK_BYTES + estimated_bytes`.
   * **2-Pass Streaming Accumulation (`engine/maestro_engine/multitrack_ingest.py`)**:
     * Endpoints: `POST /api/projects/import-multitrack-local` (Electron local path handoff, validated inside existing local files) and `POST /api/projects/import-multitrack` (HTTP multipart fallback, `3 GiB` aggregate batch cap).
     * Pass 1 probes sample rate, channel count, and duration (`sf.info` / `ffprobe`) across all non-discarded files to determine target `max_samples` at `config.sample_rate`.
     * Pass 2 allocates only the assigned target float32 `(2, max_samples)` bus arrays (omitting empty musical stems), decodes/resamples/right-pads one file at a time, sums linearly at unity gain (emitting warnings if mixing lossy + lossless or if any summed stem peaks above `+6 dBFS` pre-attenuation), and deletes temporary decoded files immediately.
     * Synthesizes canonical `source.wav` from the musical stems only (excluding `discard_click` and `regencia_original`), optionally extracts a beat-grid oracle from confirmed `discard_click` (cross-checked against musical onset energy) before discarding it, does not archive the raw 1–2 GB source pack, and runs tempo/trim/structure/render on the `"fast"` lane.
     * On `import_mode == "multitrack"`, the header `"Separar"` button is disabled (`reseparate_project` returns HTTP 409 with a friendly PT-BR message).

4. **Simple VS Ingestion (Normal Stereo/Mono & Split-Channel E/D)**
   * `ImportModal` offers two top-level musician-friendly modes passing `dejargon.test.ts`: **`Música única`** and **`VS Multipista`**.
   * In **`Música única`**:
     * Toggle **`Separar instrumentos automaticamente`** (default on; when off, collapses `Qualidade de Separação` and sets `separation_engine = "none"`, `import_mode = "single_unseparated"`).
     * Optional toggle **`VS já dividido (Guia em um lado, Música no outro)`** with side selector (`Música na Direita` default / `Música na Esquerda`). When enabled, the backend extracts the selected musical channel as `source_channel_mode = "mono"` (stored internally as dual-mono `(2, N)`), discards the guide channel (optionally harvesting clean periodic click beats as a tempo oracle), and either keeps it as 1 `music` track or runs instrument separation per the separation toggle.
   * For `single_unseparated` projects:
     * `structure_analyzer.py` uses in-memory HPSS/RMS/chroma proxies on `music` to generate structural sections, breaks, and tempo-change cues while suppressing single-instrument entrance/solo cues.
     * `source.wav` is preserved so the header `"Separar"` action remains enabled (tooltip `"Separar instrumentos desta música"`) to upgrade to 6 stems at any time while keeping regions, cues, and trim.
     * `ExportInspector.tsx` syncs `selectedTracks` via `useEffect` on `[project.project_id, trackIdsKey]` (plus `key={activeProject.project_id}`), hides `"Remover Voz principal do Mix VS"` when no `vocals` track exists, and writes 1-channel Mono `04_Musica.wav` when `source_channel_mode == "mono"`.
     * `App.tsx:defaultMixStates` honors `tr.muted ?? false`.

## Alternatives Considered

### Alternative A: Keep Monolithic Full-Song `regencia.wav` Hot-Swap and `0.55 s` Composite TTS Merging

*   **Pros**: Zero client-side clip scheduling code in `MultitrackAudioEngine`; single audio path for playback and export.
*   **Cons**: Empirical browser profiling measured `1.26–1.88 s` roundtrip latency on short songs (`2–3+ s` on full songs) to synthesize, write, download, and decode 50–80 MB of 95% digital silence on every cue drop. Concatenating adjacent cues within `0.55 s` into composite strings (`"Refrão. Entra bateria"`) triggers cold TTS synthesis misses (`400–1200 ms`) mid-drag.
*   **Reason for Rejection**: Rejected by author: fails the core requirement that regência audio and waveform update immediately when dragging blocks on the map.

### Alternative B: Add a Separate 9th Track Lane for Imported `Regência Original`

*   **Pros**: Allows both guides to appear simultaneously on separate lanes with independent volume faders and pan sliders.
*   **Cons**: Increases vertical mixer density, introduces live-stage risk of two voices talking over each other, forces extra track allowlist entries across `ShowPlan` and `ExportInspector`, and complicates `03_Click_e_Regencia.wav` export selection.
*   **Reason for Rejection**: Rejected by author: the guide channel should remain a single track named `"Regência"` with a 1-click `Original / Gerada` source toggle when an original guide exists, without adding a 9th track lane.

### Alternative C: Keep Silent Placeholder Tracks for Unassigned Multitrack Instruments

*   **Pros**: Fixed 6-instrument visual order across every song in a Show Plan.
*   **Cons**: Renders dead flat-line tracks, wastes disk space and RAM on silent WAVs, clutters live metering, and exports empty WAV files inside the project ZIP.
*   **Reason for Rejection**: Rejected by author: empty instrument groups in a multitrack pack should be omitted from `project.tracks`.

### Alternative D: Thread True 1-Channel `(1, N)` Arrays Through Every DSP Module for Mono Simple VS

*   **Pros**: Slight memory savings for mono backing tracks.
*   **Cons**: Requires channel-count branching across `audio_io.py`, `audio_trimmer.py`, `tempo_quantizer.py`, `exporter.py`, and Web Audio routing, and triggers the `ChannelSplitterNode(2)` Left-only pan bug.
*   **Reason for Rejection**: Rejected during ideation: keeping internal audio as 2-channel `(2, N)` dual-mono arrays with `source_channel_mode = "mono"` metadata preserves identical sound while allowing true 1-channel Mono WAV output in `exporter.py`.

### Alternative E: Support Only Standard Stereo/Mono in Simple VS (No Split-Channel E/D Mode)

*   **Pros**: Simpler `ImportModal` UI and zero risk of a user mistakenly enabling channel splitting on a normal stereo track.
*   **Cons**: Cannot import legacy live-stage VS files where Click/Guia is baked on Left and Mono Music is baked on Right.
*   **Reason for Rejection**: Rejected by author: Simple VS must support both standard Stereo/Mono audio and optional split-channel (`E/D`) VS extraction.

### Alternative F: Split-Spec Delivery (2 or 4 Separate Design Docs)

*   **Pros**: Ships quick UI/meter wins before finishing heavier trim and import specs.
*   **Cons**: Increases schema and layout churn risk when later specs alter `TrackHeader`, `TimelineWorkspace`, and `ProjectMap` structures introduced in earlier specs.
*   **Reason for Rejection**: Rejected by author: one phased specification (`4` ordered phases) keeps the `schema_version = 4` model and UI layout coherent from the start.

### Alternative G: Whole-Bar-Only Trim Past Bar 1, Re-Analysis on Head Trim, or Inward-Only Timeline Handles

*   **Pros**: Whole-bar snap or re-analysis simplifies `tempo_quantizer.py`; inward-only timeline handles avoid rendering dimmed overhangs.
*   **Cons**: Whole-bar snap blocks sub-bar pickups/anacruses; re-analysis destroys user-edited regions and cues; inward-only handles prevent dragging back outward directly on the main timeline after applying a cut.
*   **Reason for Rejection**: Rejected by author: manual head trim past Bar 1 must allow sample-free cutting with phase-locked non-destructive re-anchoring, and the main timeline must render dimmed overhang regions so handles drag both inward and outward.

### Alternative H: Migrate Pan Scale to `-50..+50` (`E50..C..D50`)

*   **Pros**: Matches Ableton Live / Pro Tools `50L..C..50R` convention.
*   **Cons**: Breaks consistency with MaestroVS's existing `E100..C..D100` labels and risks musicians misinterpreting `E50` as 50% instead of 100% hard-left.
*   **Reason for Rejection**: Rejected by author: retain the `-100..+100` (`E100..C..D100`) scale across display and double-click typing.

### Alternative I: `AnalyserNode`-Only Metering, Horizontal Track Bars, or React `useState` Metering

*   **Pros**: `AnalyserNode` avoids authoring a worklet module; horizontal bars take zero horizontal pixels; `useState` is idiomatic React.
*   **Cons**: React `useState` at 60 fps triggers full-tree reconciliation and audio dropout risk; `AnalyserNode` reads rAF windows rather than every sample (potentially missing 1-sample transient peaks); horizontal bars sacrifice vertical console comparability.
*   **Reason for Rejection**: Rejected by author: per-track meters use a slim vertical right-edge bar driven by a dedicated `AudioWorkletNode` (with automatic `AnalyserNode` fallback for unsupported test environments) updating DOM refs directly outside React.

### Alternative J: Silent Filename Auto-Classification & HTTP-Only Single-Pass Multitrack Upload

*   **Pros**: Fewer import UI steps and no Electron IPC path handlers.
*   **Cons**: Blind regex silently drops misnamed percussion (`Click_Perc.wav`) or misroutes generic names (`Track 04.wav`); single-pass HTTP uploads fail on the 500 MB upload cap (~1.7 GB for 20-track WAV packs) and spike RAM (>2 GB) and disk (>5 GB).
*   **Reason for Rejection**: Rejected during ideation: pre-import mapping review prevents silent misclassification, and Electron local path handoff + 2-pass streaming accumulation keep RAM and disk bounded.

--------------------------------------------------------------------------------

## Non-Functional Requirements

### Security & Archive Hygiene
*   **ZIP Hardening (`archive_utils.py`)**: Reject path traversal (`..`), absolute paths, symlinks, encrypted entries, and nested `.zip` archives before extraction; enforce a streaming uncompressed byte counter (`<= 4 GiB`), a file-count ceiling (`<= 64` audio files), and free-disk checks (`shutil.disk_usage >= MIN_FREE_DISK_BYTES + estimated_bytes`).
*   **Local Path Validation**: `POST /api/projects/import-multitrack-local` validates that submitted local paths exist as regular readable audio/ZIP files and rejects directory traversal or non-file special paths.
*   **UI Jargon Enforcement**: All new user-facing copy must be plain PT-BR passing `frontend/src/__tests__/dejargon.test.ts` (`FORBIDDEN_UI_TERMS`).

### Performance, Latency & Resource Budgets
*   **Regência Update Latency**: Cue drag/drop, toggle, delete, and `Ctrl+Z` must update both the timeline waveform and scheduled Web Audio playback in `< 16 ms` for cached phrases (0 full-song `regencia.wav` downloads).
*   **Metering Overhead**: 60 fps metering across all tracks + Master `E`/`D` must produce `0` React re-renders/sec, `0` per-frame heap allocations on the main thread, and `0%` CPU once playback pauses and meters decay to `-60 dB`.
*   **Multitrack Streaming Footprint**: 2-pass streaming accumulation holds at most the assigned target float32 bus buffers in memory (<= 7 buffers, ~740 MB peak for a 5-minute 44.1 kHz pack) instead of loading all 20+ source files concurrently.

### Rollout, Backward Compatibility & Rollback
*   **Additive Schema v4**: `migrate_project_map` upgrades v1–v3 `project.json` files losslessly on read (setting `import_mode = "single_separated"`, `source_channel_mode = "stereo"`, `has_original_regencia = False`, `active_regencia_source = "generated"`, `trimmed_leading_bars = 0`, and normalizing `"Synths / Metais / Outros"` -> `"Outros"` and `"Regência (Voz Guia)"` -> `"Regência"`).
*   **Immutable Sources**: `source.wav` and `raw_stems/` remain immutable across trim edits, cue edits, and region changes; all trim operations remain reversible via Undo, outward handle drag, or `"Original (sem corte)"`.
*   **Show Plan Safety**: Expanding `_strip_solo_fields` in `show_plans.py` to `ALL_KNOWN_TRACK_IDS` guarantees backward compatibility for existing 8-track Show Plans while preserving `"music"` mix defaults/overrides.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

All files to create or modify are enumerated below in execution order across Phases 1–4. Each phase leaves all unit tests, `dejargon.test.ts`, and `vite build` passing before advancing to the next phase.

### Target Files to Create/Modify

#### Phase 1 — Track Naming, `<EditableSlider>`, `AudioWorklet` Metering & HUD/Lock Fixes

##### 1. `engine/maestro_engine/stems_catalog.py` (Modify)
*   **Type / Scope**: Python Track Catalog
*   **Proposed Changes**: Rename `STEM_METADATA["other"]["name"]` from `"Synths / Metais / Outros"` to `"Outros"` and `GUIDE_METADATA["regencia"]["name"]` from `"Regência (Voz Guia)"` to `"Regência"`. (Phase 4 expands this file with `SIMPLE_MUSIC_ID` and `ALL_KNOWN_TRACK_IDS`.)

##### 2. `engine/maestro_engine/structure_analyzer.py` (Modify)
*   **Type / Scope**: Python Cue Analysis
*   **Proposed Changes**: Update `INSTRUMENT_PT["other"]` to `"outros instrumentos"` so spoken cues match the `"Outros"` track label. (Phase 4 adds the `single_unseparated` HPSS/RMS/chroma guard.)

##### 3. `engine/maestro_engine/models.py` (Modify)
*   **Type / Scope**: Python Data Models & Schema Migration
*   **Proposed Changes**: In `migrate_project_map`, add idempotent normalization rewriting `track.name == "Synths / Metais / Outros"` (`id == "other"`) to `"Outros"` and `track.name == "Regência (Voz Guia)"` (`id == "regencia"`) to `"Regência"`. (Phases 2–4 add the additive `schema_version = 4` fields in the same migration function.)

##### 4. `frontend/src/audio/meterWorklet.ts` (Create)
*   **Type / Scope**: Web Audio `AudioWorkletProcessor` Module
*   **Proposed Changes**: Implement `MaestroMeterProcessor` extending `AudioWorkletProcessor`. For each 128-sample render quantum, compute true sample-by-sample `peakL`, `peakR`, `rmsL`, and `rmsR` across 1 or 2 input channels, throttling `port.postMessage({ peakL, peakR, rmsL, rmsR })` to ~60 Hz (every ~735 samples at 44.1 kHz) and resetting accumulators between posts. Also export a helper returning a Vite module URL / Blob URL safe for Vite dev, static build, and Electron localhost HTTP.

##### 5. `frontend/src/audio/MultitrackAudioEngine.ts` (Modify)
*   **Type / Scope**: Web Audio Engine
*   **Proposed Changes**:
    *   In `createPanMatrix`, set `gainNode.channelCount = 2; gainNode.channelCountMode = "explicit"; gainNode.channelInterpretation = "speakers"` to eliminate Left-only mono playback.
    *   Load `meterWorklet.ts` once per `AudioContext` (falling back automatically to pre-allocated `Float32Array` `AnalyserNode` time-domain reading if `ctx.audioWorklet` is unavailable).
    *   Insert per-track `meterNode` post-`gainNode` (pre-pan, post-mute/solo) and disconnect it cleanly in `disposeActiveTracks()`.
    *   Insert `masterMeterNode` (2-channel `E`/`D`) post-`masterGain`, followed by `masterSafetyLimiter` (`DynamicsCompressorNode`: `threshold=-0.5`, `knee=0`, `ratio=20`, `attack=0.001`, `release=0.05`) connected to `ctx.destination`.
    *   Expose `subscribeMeter(id: string | "master", fn: (reading: MeterReading) => void): () => void` and `clearClip(id: string | "master"): void` driven by a single shared `rAF` loop with frame-rate-independent decay (`24 dB/s`), peak hold (`1200 ms` hold, `18 dB/s` fall), clip latch (`>= -0.1 dBFS`), and automatic `rAF` halt once paused and decayed to `-60 dB` (`0%` idle CPU).

##### 6. `frontend/src/components/LevelMeter.tsx` (Create)
*   **Type / Scope**: Imperative DOM Meter Components (Zero React Re-Renders)
*   **Proposed Changes**: Export `<TrackLevelMeter trackId engine />` (vertical `7px` right-edge bar with segmented green/amber/red gradient, peak-hold tick, click-to-clear clip cap, plain PT-BR tooltip without `"dBFS"`) and `<MasterLevelMeter engine />` (compact `56px` dual horizontal `E` / `D` bars + clip indicator). Subscribe inside `useEffect` and mutate DOM element `style.transform` and clip class via `useRef` directly.

##### 7. `frontend/src/components/EditableSlider.tsx` (Create)
*   **Type / Scope**: Reusable Precision Slider Component
*   **Proposed Changes**: Wrap `<input type="range">` + readout button/span with props `{ value, min, max, step, defaultValue, formatDisplay, parseInput, disabled, disableInlineEdit, className, sliderClassName, labelClassName, title, onChange, onGestureStart, onGestureEnd, onDirectCommit }`. Capture `prePointerValue` on `pointerdown`; if `dblclick` fires on either slider or readout, restore `prePointerValue`, cancel open pointer gesture without Undo pollution, and open an inline text input (`min-width: 56px`, auto-select-all). Export `parsePanInput(raw: string): number | null` supporting `-100..+100`, `E/L`, `D/R`, `C`, `0`, PT-BR comma, and optional `%`. Handle `Enter`/`Blur` atomic commit, `Escape` revert + `stopPropagation()`, and `Alt+Click` default reset.

##### 8. `frontend/src/components/TrackHeader.tsx`, `frontend/src/components/TopTransportBar.tsx`, `frontend/src/components/ImportModal.tsx`, `frontend/src/styles/studio.css` (Modify)
*   **Type / Scope**: Frontend UI & Styling
*   **Proposed Changes**:
    *   Replace track volume (`0..1.3`, `step=0.01`), track pan (`-1..+1`, `step=0.01`), master volume (`0..1.2`, `step=0.01`, adding visible `%` readout), and import sensitivity (`0.1..0.95`, `step=0.01`) sliders with `<EditableSlider>` (passing `disableInlineEdit={isShow && isPlaying}` on mix/master controls).
    *   Mount `<TrackLevelMeter>` pinned to the right edge of `.track-header-card` (preserving `68px` height) and `<MasterLevelMeter>` inside `.master-volume` (verifying no horizontal overflow at `1120px` min width).
    *   Fix `.cue-drag-hud` styling in `studio.css` for viewport-anchored positioning and add styles for `.editable-slider-input`, `.track-meter-v`, `.master-meter-ed`, and actionable `regionsDirty` banner buttons.

##### 9. `frontend/src/components/TimelineWorkspace.tsx`, `frontend/src/components/CueInspector.tsx`, `frontend/src/App.tsx` (Modify)
*   **Type / Scope**: Cue Drag HUD & `regionsDirty` UX
*   **Proposed Changes**:
    *   Compute `.cue-drag-hud` viewport `left`/`top` from `scrollRef.current.getBoundingClientRect()` (clamped to viewport edges, flipping below the chip on Row 0) and display `Compasso X · Tempo Y (fala A:B)`.
    *   Exclude metadata-only region name changes from setting `regionsDirty`; unify `"Regiões"` copy in `CueInspector`; render inline `"Aplicar andamento"` and `"Descartar"` buttons on the timeline lock banner.

---

#### Phase 2 — Instantaneous Regência (Sparse Cue-Clip Sampler)

##### 10. `engine/maestro_engine/regencia_scheduler.py` (Create) & `engine/maestro_engine/regencia_generator.py` (Modify)
*   **Type / Scope**: Python Regência Scheduler & Synthesizer
*   **Proposed Changes**:
    *   Extract pure deterministic `build_regencia_schedule(cues, regions, settings, lead_in_plan, clip_durations, total_target_samples, sr) -> List[ScheduledClip]` into `regencia_scheduler.py`.
    *   Remove `0.55 s` composite string concatenation; schedule adjacent cues sequentially (`start_sec = max(t_speak, last_end_sec + 0.06)`) as individual cached clips while preserving Bar-1 announcement guard, count-in protection, `settings.volume`, and tail cutoff.
    *   Add `get_or_synthesize_phrase_meta(text, voice, speech_rate, sr)` returning `(clip_key, clip_audio, duration_sec, mini_peaks_30hz)` backed by `_POLISHED_CLIP_CACHE` / `.tts_cache/`.
    *   Refactor `generate_regencia_track` to render directly from `build_regencia_schedule`.

##### 11. `engine/maestro_engine/pipeline.py` & `engine/maestro_engine/server.py` (Modify)
*   **Type / Scope**: Python API & Lazy WAV Materialization
*   **Proposed Changes**:
    *   Add `POST /api/voice/clips/manifest` (returns `{ key, text, duration_sec, mini_peaks }` for requested phrases) and `GET /api/voice/clip/{key}` (serves cached mono 16-bit WAV with immutable cache headers).
    *   Add `ensure_regencia_wav_materialized(project_id)` called before `exporter.py` and track WAV download whenever `project.regencia_wav_dirty` is true.
    *   Update `rerender_guides_only` (`PUT /api/projects/{id}/cues`) to persist `project.json` + updated cues/peaks rapidly, mark `regencia_wav_dirty = True`, and schedule debounced background disk write of `tracks/regencia.wav` (unless lead-in geometry changed, in which case render synchronously).

##### 12. `frontend/src/audio/regenciaScheduler.ts` (Create) & `frontend/src/audio/MultitrackAudioEngine.ts` (Modify)
*   **Type / Scope**: TypeScript Shared Scheduler, Clip Sampler & Peak Compositor
*   **Proposed Changes**:
    *   Mirror `build_regencia_schedule` 1:1 in `regenciaScheduler.ts` plus `composeRegenciaPeaks(schedule, miniPeaksByKey, totalDurationSec, numPoints = 900): number[]` (`< 1 ms`).
    *   Add sparse clip-pool playback in `MultitrackAudioEngine` (`setRegenciaClipBuffers`, `updateRegenciaSchedule`, `setRegenciaSourceMode("generated" | "original")`): schedules only active phrase `AudioBufferSourceNode`s into `regencia.gainNode` with mid-clip seek offset support, loop wrap-around, and `5 ms` fade-out cancellation on live cue drag or `Ctrl+Z`.

##### 13. `frontend/src/api.ts`, `frontend/src/hooks/useRegenciaAutoSave.ts`, `frontend/src/App.tsx` (Modify)
*   **Type / Scope**: Client Sync, Flush Barrier & Timeline Indicator
*   **Proposed Changes**:
    *   Add `fetchVoiceClipManifest()` and `voiceClipUrl(key)` in `api.ts`.
    *   On cue drag/drop, toggle, delete, or `Ctrl+Z`: update `MultitrackAudioEngine` schedule + client-composed 900-bin peaks immediately (`< 16 ms`); skip full `regencia.wav` download in `useRegenciaAutoSave` when client schedule matches `gen` and lead-in geometry is unchanged.
    *   Fix `App.tsx` flush barrier: `handleExport`, `handleApplyQuantization`, `handleApplyClick`, and `handleApplyTrim` inspect `const ok = await regenciaAutoSaveRef.current.flush()`; on `!ok`, retry once or abort with a visible error toast.
    *   Render compact sync status pill on `TimelineWorkspace` toolbar.

---

#### Phase 3 — Interactive Free Manual Trim (Timeline + TrimPanel)

##### 14. `engine/maestro_engine/audio_trimmer.py` & `engine/maestro_engine/tempo_quantizer.py` (Modify)
*   **Type / Scope**: Python Trim & Coordinate Mapping DSP
*   **Proposed Changes**:
    *   In `audio_trimmer.py:resolve_effective_trim`, remove the `first_beat_orig_sample` clamp when `settings.mode == "manual"`; unify minimum surviving span to `1.0 s`.
    *   In `tempo_quantizer.py`, add `build_orig_to_quant_anchors`, `project_orig_to_quant_sec`, and `project_quant_to_orig_sample`.
    *   Support `eff_trim_start > origin_sample` in `quantize_stems`: compute `first_active_bar` (`>= 1`) and `trimmed_leading_bars = first_active_bar - 1`, splice any sub-bar fragment `[eff_trim_start, bar_start_orig_sample(first_active_bar))` as a `15 ms` faded pickup at the tail of `lead_in_samples`, and compute `head_overhang_sec` and `tail_overhang_sec`.
    *   Keep all `TempoRegion`s and `CueEvent`s immutable in source-bar coordinates; compute rendered active window `[first_active_bar..last_active_bar]`.

##### 15. `engine/maestro_engine/pipeline.py` & `engine/maestro_engine/server.py` (Modify)
*   **Type / Scope**: Python Trim Persistence & Warped Stem Reuse
*   **Proposed Changes**:
    *   Extend `PUT /api/projects/{id}/trim` payload to accept `{ trim: TrimSettings, click?: ClickSettings }` (backward-compatible with bare `TrimSettings`) so trim + click-stop commit in one call.
    *   Persist `trimmed_leading_bars`, `head_overhang_sec`, `tail_overhang_sec`, and `orig_to_quant_anchors` in `ProjectMap`, and log `trimmed_head_past_bar1` and `shifted_bars` in `ProcessingTelemetry`.
    *   Cache warped musical stems inside `.warped_cache/` keyed by regions hash so trim-only edits crop/pad without re-running full RubberBand R3 time-stretching.

##### 16. `frontend/src/utils/trimCoords.ts` (Create) & `frontend/src/hooks/useStudioHistory.ts` (Modify)
*   **Type / Scope**: Frontend Bidirectional Trim Mapper & Undo Gestures
*   **Proposed Changes**:
    *   Implement pure `origSampleToQuantSec` and `quantSecToOrigSample` mirroring Python anchors.
    *   Add `beginTrimGesture(key, before)` and `commitTrimGesture(key, label, after)` to `useStudioHistory`.

##### 17. `frontend/src/audio/MultitrackAudioEngine.ts`, `frontend/src/components/TimelineWorkspace.tsx`, `frontend/src/components/TrimPanel.tsx`, `frontend/src/App.tsx`, `frontend/src/styles/studio.css` (Modify)
*   **Type / Scope**: Synchronized Dual Trim Handles, Dimmed Overhang & Live Audition
*   **Proposed Changes**:
    *   Add `setPreviewTrimWindow(startSec | null, endSec | null, tailFadeOutMs)` in `MultitrackAudioEngine` enforcing preview start/end playback bounds and a live `GainNode` tail fade-out ramp during handle drag.
    *   In `TimelineWorkspace`, render dimmed non-destructive head/tail overhang regions (`head_overhang_sec`, `tail_overhang_sec`) using `source_peaks_db`, auto-scroll horizontally to active start on load/apply, render draggable left/right trim handles (`>= 14px` hit target, `ew-resize`, `stopPropagation()`, `setPointerCapture()`, hidden in Show Mode or when locked/`regionsDirty`), display dimmed inactive cues in the head overhang, and display an in-context toolbar bar (`"Corte alterado"` + `"Aplicar corte"` + `"Cancelar"`) whenever `draftTrim` is dirty.
    *   In `TrimPanel`, make the green start/end SVG bound lines draggable across the full `[0..source_num_samples]` range (removing the `firstBeatSec` manual cap, unifying `1.0 s` minimum span) and synced bidirectionally with `TimelineWorkspace`.
    *   In `App.tsx`, update `handleApplyTrim` to call the unified single-request `updateTrim(projectId, draftTrim, draftClick)` endpoint.

---

#### Phase 4 — Variable-Topology Model (`schema_version = 4`), Simple VS & Multitrack VS Import

##### 18. `engine/maestro_engine/stems_catalog.py`, `engine/maestro_engine/models.py`, `engine/maestro_engine/show_plans.py`, `engine/maestro_engine/job_queue.py` (Modify)
*   **Type / Scope**: Schema v4, Catalog, Show Plans & Queue Lane
*   **Proposed Changes**:
    *   `stems_catalog.py`: Add `MUSICAL_STEM_IDS`, `SIMPLE_MUSIC_ID = "music"` (`"Música"`, `#38bdf8`, `"04_Musica.wav"`), `ALL_KNOWN_TRACK_IDS`.
    *   `models.py`: Add `SeparationEngine.NONE = "none"`; bump `ProjectMap.schema_version = 4`; add `import_mode`, `source_channel_mode`, `split_channel_music_side`, `has_original_regencia`, `active_regencia_source`, `original_regencia_peaks`, `trimmed_leading_bars`, `head_overhang_sec`, `tail_overhang_sec`, `orig_to_quant_anchors`, `regencia_wav_dirty`; add telemetry fields; migrate v1–v3 losslessly in `migrate_project_map`.
    *   `show_plans.py`: Expand `_strip_solo_fields` whitelist to `ALL_KNOWN_TRACK_IDS`.
    *   `job_queue.py`: Update `is_neural_engine` so `SeparationEngine.NONE` runs on the `"fast"` lane.

##### 19. `engine/maestro_engine/archive_utils.py`, `engine/maestro_engine/multitrack_classifier.py`, `engine/maestro_engine/multitrack_ingest.py` (Create)
*   **Type / Scope**: Multitrack ZIP Security, Classifier & 2-Pass Streaming Ingestion
*   **Proposed Changes**:
    *   `archive_utils.py`: Safe ZIP listing and streaming extraction rejecting `..`, absolute paths, symlinks, encrypted entries, nested `.zip`, `__MACOSX/`/`.DS_Store`/`._*`, enforcing `<= 4 GiB` streaming byte count, `<= 64` audio files, and `shutil.disk_usage` check.
    *   `multitrack_classifier.py`: Deterministic PT-BR/EN NFKD filename classifier (`drums | bass | guitar | piano | vocals | other | regencia_original | discard_click`, returning `(role, confidence, needs_review)`).
    *   `multitrack_ingest.py`: 2-pass streaming accumulator (Pass 1 probes lengths/SR/channels; Pass 2 allocates only assigned bus arrays, omitting unassigned stems, decodes/resamples/right-pads/sums one file at a time at unity float32 gain, warns on lossy+lossless mix or `> +6 dBFS` bus peak, builds canonical `source.wav` excluding Click and `regencia_original`, optionally extracts beat-grid oracle from confirmed `discard_click` cross-checked against musical energy). Also provides `extract_split_channel_audio(src_path, music_side, sr)` for Split-Channel Simple VS.

##### 20. `engine/maestro_engine/pipeline.py`, `engine/maestro_engine/audio_trimmer.py`, `engine/maestro_engine/structure_analyzer.py`, `engine/maestro_engine/exporter.py`, `engine/maestro_engine/server.py` (Modify)
*   **Type / Scope**: Role-Based Pipeline, Single-Lane Regência Toggle & Export Parity
*   **Proposed Changes**:
    *   Replace hardcoded `CANONICAL_STEMS`/`STEM_ORDER` loops across `pipeline.py`, `audio_trimmer.py:detect_tail_click_stop_sample`, and `exporter.py` with dynamic iteration over present musical stem keys (`MUSICAL_STEM_IDS` or `SIMPLE_MUSIC_ID`).
    *   Fix pre-existing crash at `pipeline.py:1331` (`quantize_stems(..., return_report=True)` without invalid `use_rubberband` kwarg).
    *   Keep `regencia_original` in `raw_stems/` so it warps/trims into `tracks/regencia_original.wav` (computing `original_regencia_peaks`), while excluding it from `compute_linked_gain`, `detect_tail_click_stop_sample`, `structure_analyzer.py`, and `10_VS_Mix_Sem_Click.wav`.
    *   In `structure_analyzer.py`, add `single_unseparated` branch using in-memory HPSS/RMS/chroma proxies for sections, breaks, and tempo changes while suppressing single-instrument entrance/solo cues.
    *   In `exporter.py`, route `02_Regencia.wav` and `03_Click_e_Regencia.wav` from `regencia_original.wav` when `active_regencia_source == "original"`, write true 1-channel Mono WAV for `04_Musica.wav` when `source_channel_mode == "mono"`, and handle single-track `10_VS_Mix_Sem_Click.wav` cleanly.
    *   In `server.py`, add `PUT /api/projects/{id}/regencia-source`, `POST /api/projects/import-multitrack-local`, `POST /api/projects/import-multitrack` (`3 GiB` batch cap), `POST /api/projects/upload` params `skip_separation` & `split_channel_music_side`, and guard `reseparate_project` with HTTP 409 on `import_mode == "multitrack"`.

##### 21. `electron/main.js` & `electron/preload.js` (Modify)
*   **Type / Scope**: Electron Native File/Folder/ZIP Inspection IPC
*   **Proposed Changes**: Expose `pickMultitrackFiles()`, `pickMultitrackFolder()`, and `inspectMultitrackPaths(paths)` via `contextBridge` so desktop users inspect filenames and `.zip` central directories locally and pass local paths to `/api/projects/import-multitrack-local` without 2 GB loopback HTTP copies.

##### 22. `frontend/src/types.ts`, `frontend/src/api.ts`, `frontend/src/uiLabels.ts`, `frontend/src/utils/multitrackClassifier.ts` (Create), `frontend/src/utils/zipCentralDir.ts` (Create)
*   **Type / Scope**: Frontend Schema v4 Types, API Client, De-Jargon Labels & Client Pre-Import Inspection
*   **Proposed Changes**:
    *   Mirror `ProjectMap` v4 fields, `SeparationEngine` (`"none"`), and `maestroDesktop` IPC types in `types.ts`.
    *   Add `setRegenciaSource()`, `uploadSimpleProject()`, `importMultitrackLocal()`, and `importMultitrackFiles()` in `api.ts`.
    *   Add PT-BR labels and friendly error mappings in `uiLabels.ts` (zero `FORBIDDEN_UI_TERMS` violations).
    *   Implement `multitrackClassifier.ts` (mirroring Python NFKD rules for instant client preview) and lightweight `zipCentralDir.ts` (reads `.zip` EOCD/central directory headers in browser mode without decompressing gigabytes).

##### 23. `frontend/src/components/ImportModal.tsx`, `frontend/src/components/TrackHeader.tsx`, `frontend/src/components/CueInspector.tsx`, `frontend/src/components/ExportInspector.tsx`, `frontend/src/components/TopTransportBar.tsx`, `frontend/src/App.tsx` (Modify)
*   **Type / Scope**: Import Flows, Single-Lane Regência Toggle & Topology-Aware UI
*   **Proposed Changes**:
    *   `ImportModal`: Two tabs (`Música única` | `VS Multipista`). In `Música única`, toggle `Separar instrumentos automaticamente` + optional `VS já dividido (Guia em um lado, Música no outro)` with side selector (`Direita` / `Esquerda`). In `VS Multipista`, unified drag-and-drop + `Escolher arquivos` / `Escolher pasta` buttons + scannable pre-import classification review table with 1-click reassignment dropdowns and `"Revisar"` badges.
    *   `TrackHeader` & `CueInspector`: Render compact `Original | Gerada` toggle on `"Regência"` whenever `project.has_original_regencia` is true; show non-blocking `"Ouvir Regência Gerada"` hint in `CueInspector` when editing cues while `Original` is active.
    *   `ExportInspector`: Reset `selectedTracks` via `useEffect` on `[project.project_id, trackIdsKey]` (and pass `key={activeProject.project_id}` in `App.tsx`); hide `"Remover Voz principal do Mix VS"` when no `vocals` track exists; adapt `includeVsMix` for single-track Simple VS.
    *   `TopTransportBar` & `App.tsx`: Fix `defaultMixStates` to honor `tr.muted ?? false`; disable `Separar` button when `import_mode === "multitrack"` and update tooltip to `"Separar instrumentos desta música"` when `import_mode === "single_unseparated"`.

##### 24. Automated Test Suites (Create & Modify)
*   **Backend (`engine/tests/`)**:
    *   Modify `test_pipeline.py`, `test_shows.py`, `test_trim_and_lead_in.py`, `test_regencia_instant_and_reset.py`, `test_job_queue.py`.
    *   Create `test_regencia_scheduler.py` (golden parity vectors shared with TS), `test_multitrack_ingest.py` (2-pass streaming, classifier, ZIP slip/symlink/bomb rejection, empty-stem omission, single-lane `Original / Gerada` export, Click oracle), and `test_simple_vs.py` (normal Stereo/Mono + split-channel E/D, fast-lane routing, mono export, upgrade via `reseparate`).
*   **Frontend (`frontend/src/`)**:
    *   Modify `src/__tests__/dejargon.test.ts` (assert zero forbidden jargon across all new components and `uiLabels.ts`), `src/audio/__tests__/MultitrackAudioEngine.hotSwap.test.ts` (mono pan centering, worklet/fallback metering, safety limiter, sparse clip scheduling, preview trim window).
    *   Create `src/components/__tests__/EditableSlider.test.ts` (pan parser `-100..+100` / `E/L/D/R/C`, first-click jump prevention, Show Mode live lock), `src/audio/__tests__/regenciaScheduler.test.ts` (same golden parity vectors as Python), `src/utils/__tests__/trimCoords.test.ts` (bidirectional `origSample <-> quantSec`), and `src/utils/__tests__/multitrackClassifier.test.ts`.

---

### Verification Plan

*   **Backend Unit & Integration Tests**:
    *   `PYTHONPATH=engine engine/.venv/bin/pytest -v engine/tests` — 100% pass across all existing and new test suites (schema v1–v3 -> v4 migration, label normalization, Regência golden parity, free trim past Bar 1 phase-lock, ZIP security hardening, 2-pass multitrack streaming, Simple VS Stereo/Mono/Split-Channel, Show Plan track allowlist, and export parity).
*   **Frontend Unit & De-Jargon Tests**:
    *   `export PATH="/home/toniette/.nvm/versions/node/v20.20.1/bin:$PATH" && npm --prefix frontend run test` — 100% pass including `dejargon.test.ts`, `EditableSlider.test.ts`, `regenciaScheduler.test.ts`, `trimCoords.test.ts`, `multitrackClassifier.test.ts`, and `MultitrackAudioEngine` tests.
*   **TypeScript & Production Bundle Build**:
    *   `export PATH="/home/toniette/.nvm/versions/node/v20.20.1/bin:$PATH" && npm --prefix frontend run build` (`tsc -b && vite build`) — 0 TypeScript or bundler errors (verifying `meterWorklet.ts` bundles cleanly).
*   **Live Browser End-to-End Verification** (on running Vite `127.0.0.1:5173` + Python engine `127.0.0.1:8765`, zero console/network errors):
    1.  **Phase 1**: Verify `"Outros"` and `"Regência"` labels on migrated legacy projects; verify double-click typing on Track Volume (`92`), Track Pan (`E35`, `-50`, `C`), Master Volume (`85`), and Sensitivity with zero first-click jump and 1 Undo entry; verify 60 fps vertical track meters (muted tracks read zero) and Master `E`/`D` meter + clip clear during playback and `0` activity when paused; verify `.cue-drag-hud` visible on Row 0 and scrolled rows; verify no horizontal overflow at `1120px` width.
    2.  **Phase 2**: Drag a cue block during playback and measure waveform + audio update `< 16 ms` with 0 full `regencia.wav` downloads; verify `Ctrl+Z` instant revert; verify export produces `02_Regencia.wav` matching Studio timing and aborts cleanly if auto-save flush fails.
    3.  **Phase 3**: Drag head trim handle on main timeline past Bar 1 and tail handle inward; verify synchronized `TrimPanel` handles, live Web Audio preview + fade-out, phase-locked Click after apply, dimmed overhang visible, and outward drag restoring hidden bars/cues cleanly; verify handles hidden in Show Mode.
    4.  **Phase 4**: Import a multitrack set with Click + Original Regência + 4 instruments -> verify review table, Click discard, omitted empty stems, single `"Regência"` track defaulting to `Original` with instant `Original / Gerada` toggle; import both a normal Simple VS (skip separation) and a Split-Channel E/D VS -> verify fast-lane completion, 3 tracks, centered mono playback, mono WAV export, and `ExportInspector` track reset across project switches.

--------------------------------------------------------------------------------

<!-- Provenance: Indicates initial structural drafting via EGM. -->

*Drafted with EGM*
