# Per-Region Click Pulse Multiplier (÷2 / ×2) & Automatic Musical Key Detection

*   **Author:** toniettebusinessgroup
*   **Status:** Approved
*   **Date:** 2026-12-28

--------------------------------------------------------------------------------

## Overview

This design adds two additive features to MaestroVS under `ProjectMap.schema_version = 5` (preserving `.maestroshow.zip` backup compatibility with `MAX_PROJECT_SCHEMA_VERSION = 5` and zero native C++ or paid external API dependencies):

1. **Per-Region Click Pulse Multiplier (`÷2` / `1×` / `×2`)**: Lets musicians halve or double the metronome pulse rate per `TempoRegion` while leaving the bar grid, displayed song BPM, spoken count-in, lead-in duration, Regência timing, audio stems, and cached transpositions untouched.
2. **Automatic Musical Key Detection (First Stable Key on Modulation)**: Analyzes the full song locally using `librosa`, `scipy`, and `numpy`, checks whether the song modulates, and adopts the first stable key identified. It populates `ProjectMap.musical_key` even on low confidence, strictly preserves manual overrides (including intentional clearing to `"Não definido"`), supports lazy detection on Studio open for unanalyzed library songs plus an explicit `"Detectar tom"` button, surfaces subtle PT-BR confidence/modulation cues, and propagates original and transposed keys consistently across Studio and Show Mode.

## The Problem

1. **Click pulse feel mismatch during rehearsal and live play**: On fast tracks (for example, `173 BPM` in `6/8` or `160 BPM` in `4/4`) or half-time bridges, drummers often want to hear half the main click pulses (`÷2`) or double the main pulses (`×2`) without re-warping audio stems, shifting Regência cues, or altering bar numbers. Today, `ClickSettings.subdivision` (`1/4`, `1/8`, `1/16`) only adds softer `sub_hit` subdivisions faster than the beat—it cannot halve the main pulse, cannot emit full-weight doubled main pulses, and is global rather than per region.
2. **Missing original keys across imported and legacy songs**: `ProjectMap.musical_key` defaults to `None` until typed manually. As a result, `KeyTransposeControl` shows `"Não definido"`, transposition displays relative offsets (`-2 st`) instead of real sounding keys (`G → F`), and `StageHud` lacks a key badge. Meanwhile, `ShowSetlistPanel` ignores `project.musical_key`, and `StageHud` does not reflect active `transpose_semitones`. Local songs that modulate mid-track need the initial stable key rather than a whole-song average.

## Goals

*   Allow each `TempoRegion` to select `click_multiplier` from `{0.5, 1.0, 2.0}` via `÷2` / `1×` / `×2` controls next to the BPM field in `RegionInspector.tsx`, displaying the effective click pulse rate alongside the unchanged song BPM.
*   Apply `click_multiplier` changes strictly through a fast click-only synthesis path (`rerender_guides_only` → `hotSwapTrack("click")`) with zero stem re-quantization, zero `regionsTimingDirty` lock on `CueInspector`, and zero deletion of `cached_transpositions`.
*   Follow meter-aware musical pulse rules on `÷2` (`4/4` → beats `1, 3`; `2/4` → beat `1`; `6/8` → dotted-quarter beats `1, 4`; `3/4` and `5/4` → beat `1`), keep lead-in click pulses at `1×` (aligned with spoken count-in), and keep `ClickSettings.subdivision` (`1/8`, `1/16`) anchored to the base `1×` beat.
*   Detect `musical_key` locally across the full active song (preferring harmonic stems `bass`, `piano`, `guitar`, `other`; falling back to `music` with lightweight harmonic filtering on Simple VS), downsampled to mono (`11025–22050 Hz`, `< 80 MB` peak RAM, `< 2 s` typical 4-minute song).
*   Detect key modulations and adopt the first stable key identified; always emit a canonical key from the 24-key subset of `MUSICAL_KEY_OPTIONS` even on low confidence (with a deterministic `NaN`-safe guard on silent/zero-energy tracks).
*   Protect manual overrides (including clearing to `"Não definido"`) via additive `musical_key_source: Optional[Literal["auto", "manual"]] = None`, treating legacy non-null `musical_key` entries as `"manual"`.
*   Automatically detect keys during all 4 pipeline entry points (respecting manual overrides), lazily on Studio open for never-analyzed library songs (`musical_key === null && musical_key_source === null`, never in Show Mode or during playback), and on demand via `"Detectar tom"`.
*   Display subtle PT-BR indicators for low confidence and detected modulation, and unify key display (inheriting `project.musical_key` and applying `transposeKeyLabel` for `transpose_semitones`) in `ShowSetlistPanel` and `StageHud`.
*   Maintain `0` `FORBIDDEN_UI_TERMS` violations in `frontend/src/__tests__/dejargon.test.ts` and keep `ProjectMap.schema_version = 5` compatible with `.maestroshow.zip` backup/restore.

## Non-Goals

*   Changing displayed song BPM, bar grid timing, spoken count-in timing, or Regência cue positions when toggling `÷2` / `×2`.
*   Unbounded recursive halving/doubling (`0.25×`, `4×`, `8×`) beyond `{0.5, 1.0, 2.0}`.
*   Multi-key chord/modulation timelines or mid-song key display switching in Show Mode.
*   Paid cloud APIs or native ML audio dependencies (`essentia`, `madmom`).
*   Startup batch scanning of the entire user library during app boot.

## Critical User Journeys (CUJs)

### CUJ 1: Half-Time Bridge Click Without Re-Warping Audio
*   **Given**: A multi-region song in `4/4` at `140 BPM` with cached `-2 st` transposition and regions `Verso`, `Ponte`, and `Refrão`.
*   **When**: The musician selects `Ponte` in `Partes` and clicks `÷2` beside the BPM input.
*   **Then**: `Ponte` displays `140 BPM` unchanged plus `Pulso do Click: 70 BPM (÷2)`. Only `click.wav` regenerates and hot-swaps; `Ponte` clicks on beats `1` and `3`, `Verso` and `Refrão` remain on `1, 2, 3, 4`, lead-in stays `1×`, `1/8` or `1/16` subdivisions remain anchored to `1×`, `CueInspector` stays unlocked, and the cached `-2 st` transposition remains intact.

### CUJ 2: Compound-Meter (`6/8`) Half-Feel Entry
*   **Given**: A song in `6/8` at `173 BPM` with a `1×` spoken count-in in bar `-1`.
*   **When**: The musician selects `÷2` on the region and presses Play.
*   **Then**: Bar `-1` clicks in `1×` (`1, 2, 3, 4, 5, 6`) matching the spoken count-in; starting at Bar `1`, main click pulses fall on beats `1` and `4` (dotted-quarter feel) with downbeat accent on beat `1`.

### CUJ 3: Automatic Key Detection on Modulating Song Import
*   **Given**: A user imports a song that opens with a 4-bar drum intro, plays Verse and Chorus in `G`, and modulates up to `A` for the final Chorus.
*   **When**: The import pipeline completes.
*   **Then**: The engine ignores the percussive intro, detects the modulation, sets `musical_key = "G"` and `musical_key_source = "auto"`, records modulation metadata in `ProcessingTelemetry`, and `KeyTransposeControl` displays `"G"` with the subtle cue `"Tom inicial · música muda de tom"`. `ShowSetlistPanel` and `StageHud` show `Tom G` (or `Tom F` when transposed `-2 st`).

### CUJ 4: Legacy Library Song Lazy Detection & Manual Override Preservation
*   **Given**: Existing library song A has `musical_key = null, musical_key_source = null`; song B has `musical_key = "E"` (pre-existing manual key migrated as `"manual"`); song C had its key manually cleared to `"Não definido"` (`musical_key = null, musical_key_source = "manual"`).
*   **When**: The user opens each song in Studio (while stopped) and later runs `reanalyze_project_from_raw_stems`.
*   **Then**: Song A triggers `POST /api/projects/{id}/analyze-key` once in the background and populates its key automatically; song B stays `"E"`; song C stays `"Não definido"`. Reanalysis never overwrites B or C. Clicking `"Detectar tom"` explicitly on B or C re-detects and updates the key as `"auto"`.

--------------------------------------------------------------------------------

## Technical Plan (Architecture)

### 1. Data Model & Additive Schema (`schema_version = 5`)

All new fields are strictly additive with backwards-compatible defaults so `ProjectMap.schema_version` remains `5` and `show_backup.py` (`MAX_PROJECT_SCHEMA_VERSION = 5`) continues restoring archives without migration breakage.

*   **`TempoRegion`** (`engine/maestro_engine/models.py`, `frontend/src/types.ts`):
    *   `click_multiplier: Literal[0.5, 1.0, 2.0] = 1.0` (validated by Pydantic `@field_validator` rejecting values outside `{0.5, 1.0, 2.0}`).
*   **`ProjectMap`** (`engine/maestro_engine/models.py`, `frontend/src/types.ts`):
    *   `musical_key_source: Optional[Literal["auto", "manual"]] = None`
*   **`ProcessingTelemetry`** (`engine/maestro_engine/models.py`, `frontend/src/types.ts`, serialized automatically into `mapa_vs.json`):
    *   `detected_key: Optional[str] = None`
    *   `key_confidence: Optional[float] = None`
    *   `key_low_confidence: bool = False`
    *   `key_modulation_detected: bool = False`
    *   `key_second_candidate: Optional[str] = None`
    *   `key_tuning_cents: Optional[float] = None`
    *   `key_stems_used: List[str] = Field(default_factory=list)`
    *   `stage_timings_sec["key_detection_sec"]` (reuses existing dict)
*   **Idempotent migration in `migrate_project_map()`** (strictly pure JSON, zero DSP):
    *   For each region dict in `data["regions"]`, `setdefault("click_multiplier", 1.0)`.
    *   If `data.get("musical_key")` is non-empty and `data.get("musical_key_source")` is absent/`None`, set `data["musical_key_source"] = "manual"` so existing manually entered keys are never overwritten by automatic backfill or reanalysis.
    *   If `data.get("musical_key")` is `None`/empty and `musical_key_source` is absent, leave `musical_key_source = None` (eligible for lazy detection on Studio open).

### 2. Feature A — Per-Region Click Pulse Multiplier (`click_generator.py`, Fast Path & UI)

```text
RegionInspector (÷2 / 1× / ×2 beside BPM)
        │  immediate fast click-only call
        ▼
PUT /api/projects/{id}/click-multipliers   { region_multipliers: { [region_id]: 0.5|1.0|2.0 } }
        │
        ├─ updates TempoRegion.click_multiplier in project.json (atomic write under _get_project_lock)
        ├─ calls rerender_guides_only() → regenerate ONLY tracks/click.wav (skip RubberBand, skip LUFS, keep transpositions/)
        └─ returns updated ProjectMap
        │
        ▼
App.tsx: hotSwapTrack("click") + undo entry (domain: "click", restores previous multipliers)
```

*   **Pulse generation rules in `generate_click_track()`** (`engine/maestro_engine/click_generator.py`):
    *   **Lead-in (`total_pre_beats`)**: unchanged at `1×` anchored backwards from Bar `1` Beat `1`, preserving alignment with spoken count-in words.
    *   **Main pulse placement inside each region bar** (`b` in `0 .. n_beats - 1`, `beat_dur = 60.0 / max(30.0, reg.target_bpm)`):
        *   `click_multiplier == 1.0`: `hi_hit` on `b == 0` (when `accent_downbeat`), `lo_hit` on `b >= 1`.
        *   `click_multiplier == 0.5` (**meter-aware musical pulse**):
            *   `4/4` (`n == 4, d == 4`): main hits on `b in {0, 2}` (beats `1, 3`).
            *   `6/8` (`n == 6, d == 8`): main hits on `b in {0, 3}` (dotted-quarter beats `1, 4`).
            *   `2/4` (`n == 2, d == 4`): main hit on `b in {0}` (beat `1`).
            *   `3/4`, `5/4`, or other odd meters: main hit on `b in {0}` (beat `1`).
            *   General fallback for other even meters (`n % 2 == 0`): `b % 2 == 0`.
            *   Beat `b == 0` receives `hi_hit` (when `accent_downbeat`); other active main beats receive `lo_hit`.
        *   `click_multiplier == 2.0`:
            *   For every beat `b`, emit main hit at `b_time` (`hi_hit` when `b == 0` and `accent_downbeat`, else `lo_hit`) **and** an extra full-weight `lo_hit` halfway through the beat (`b_time + 0.5 * beat_dur`).
    *   **Subdivision (`ClickSettings.subdivision`)**: Always anchored to the base `1×` beat (`beat_dur / sub_div`), skipping any offset that already coincides with an emitted main hit (`0.0` always; `0.5` when `click_multiplier == 2.0` and `sub_div in {2, 4}`). This guarantees `×2` + `1/8` does not double-trigger identical samples on half-beats and prevents `sub_hit` from accelerating past base `1/16`.
    *   **Envelope safety**: Scale `sub_hit` / `lo_hit` overlap naturally against the existing `[-0.96, 0.96]` soft limit; tighten `click_stop_sample` tolerance in `pipeline.py` to `min(0.06, 0.25 * first_eff_pulse_sec)` so `×2` fast tempos do not leak an extra click past `manual_stop_bar/beat`.
    *   **Split / Merge inheritance** (`RegionInspector.tsx`): Splitting a region copies `click_multiplier` to both halves; merging two regions retains the first region's `click_multiplier`.
    *   **`regionsTimingEqual()`** (`frontend/src/utils/timelineGrid.ts`): Unchanged — ignores `click_multiplier`, so changing click pulse never trips `regionsTimingDirty` or locks `CueInspector`.
    *   **Fast API & Backup**:
        *   New route `PUT /api/projects/{project_id}/click-multipliers` updates only `click_multiplier` on matching region IDs, calls `rerender_guides_only()` with `skip_regencia=True` (regenerating only `click.wav` atomically), logs `project_id` and effective multipliers, and returns `ProjectMap`.
        *   `PUT /api/projects/{project_id}/regions` also detects when *only* `click_multiplier` changed compared to persisted regions and routes to the same click-only fast path (never calling `clear_project_transpositions()`).
        *   Undo/redo uses `domain: "click"` (or a minimal `click_multipliers` snapshot restoring via the same fast endpoint).
    *   **UI placement & PT-BR dejargon copy**:
        *   Directly below/beside `#input-region-bpm` in `RegionInspector.tsx`: segmented 3-state control **`Pulso do Click`** (`÷2`, `1×`, `×2`) with effective readout (e.g., `Click: 70 BPM` in `4/4`, `Click: 58 BPM (1, 4)` in `6/8`, `Click: 1×` default) and tooltip explaining it affects only the Click track (keeping song BPM, grid, lead-in, and Regência intact). Avoid the word "Cadência" and all `FORBIDDEN_UI_TERMS`.

### 3. Feature B — Automatic Musical Key Detection (`key_detector.py`, Lifecycle & UI)

```text
Audio Source Priority:
  Import (in-memory)  : raw_stems[eff_trim_start:eff_trim_end] (exclude drums, click, regencia, regencia_original)
  On-demand (on disk) : base tracks/*.wav (skip leading count_in_duration_sec; NEVER transpositions/)
    1. harmonic stems: bass + piano + guitar + other (if any exist)
    2. fallback: music.wav (Simple VS) with lightweight STFT median harmonic filtering
    3. last fallback: vocals.wav
    4. zero-energy / missing audio guard → deterministic return (no crash/NaN)
          │
          ▼
Stream one stem at a time → sum mono → anti-aliased downsample to 11025 Hz (< 80 MB RAM)
          │
          ▼
Estimate tuning (librosa.estimate_tuning) → chroma_cqt (12 bins, tuning-compensated)
+ low-register bass chroma weighting (bass stem if present, else < 250 Hz band)
          │
          ▼
Frame energy / harmonicity gate (skips silent, applause, or drum-only intros)
          │
          ▼
Windowed Krumhansl-Schmuckler / Temperley 24-key correlation (12 s windows, 6 s hop)
+ minimum-stability plateau / lightweight 24-state Viterbi smoothing (self-transition bias)
          │
          ├─ Detects whether stable key changes later in song (modulation_detected: bool)
          ├─ Picks FIRST stable key plateau (>= 2 consecutive windows ≈ 18 s active harmonic audio)
          └─ Maps output strictly to canonical 24-key subset of MUSICAL_KEY_OPTIONS
```

*   **Canonical 24-key output set** (shared contract verified against `frontend/src/utils/musicalKey.ts:MUSICAL_KEY_OPTIONS`):
    *   Major (12): `C`, `Db`, `D`, `Eb`, `E`, `F`, `F#`, `G`, `Ab`, `A`, `Bb`, `B`
    *   Minor (12): `Cm`, `C#m`, `Dm`, `Ebm`, `Em`, `Fm`, `F#m`, `Gm`, `G#m`, `Am`, `Bbm`, `Bm`
    *   (Exact subset of the 26-option `MUSICAL_KEY_OPTIONS` dropdown; never emits `D#`, `G#`, `A#`, `Dbm`, `D#m`, `Gbm`, `Abm`, or `A#m`.)
*   **Modulation & first-stable-key algorithm** (`engine/maestro_engine/key_detector.py`):
    *   Downsample mono harmonic mix to `sr = 11025` (Nyquist `5512.5 Hz` > `C8 = 4186 Hz`, keeping runtime `< 2 s` and RAM `< 80 MB` on 5-minute songs) using `scipy.signal.resample_poly` or `librosa.resample`.
    *   Avoid `librosa 1.0`-only APIs and deprecated NumPy 2.x aliases so `engine/requirements.txt` minimums (`librosa>=0.10.2`, `numpy>=1.26.0`, `scipy>=1.13.0`) remain valid.
    *   Compute `tuning = librosa.estimate_tuning(y=y_mono, sr=11025)` (clamped to `[-0.5, 0.5]`, `0.0` on exception/silence).
    *   Compute harmonic `chroma_cqt(y=y_mono, sr=11025, hop_length=2048, tuning=tuning)` and bass-register chroma (`bass` stem if present, else `fmin=C1, n_octaves=3` CQT). Blend `0.75 * harmonic_chroma + 0.25 * bass_chroma` normalized per window so relative major/minor ties (`C` vs `Am`) favor the actual bass root.
    *   Drop windows whose RMS is below `-45 dBFS` (or `< 15%` of median active-window RMS) to ignore silence, tuning, crowd noise, and drum-only intros.
    *   Correlate each active 12-second window (6-second hop) against the 24 L2-normalized Krumhansl-Schmuckler major/minor profiles (`NaN`-safe: zero-variance windows return uniform zero scores).
    *   Run lightweight 24-state Viterbi smoothing (or run-length consensus with self-transition bonus) across active windows:
        *   If the smoothed sequence stays on one key or visits transient `< 2`-window deviations, `key_modulation_detected = False` and pick the dominant key.
        *   If the smoothed sequence establishes an initial stable run (`>= 2` consecutive windows) and later shifts to a *different* key held for `>= 2` consecutive windows, `key_modulation_detected = True` and pick the **first** stable key.
    *   **Confidence & degenerate fallback**:
        *   `key_confidence` = gap/normalized margin between winning key score and best *non-winning* candidate (clamped `[0.0, 1.0]`).
        *   `key_low_confidence = key_confidence < 0.20` (still populates `musical_key` as requested).
        *   Zero-energy / all-silent / drums-only fallback: returns `detected_key = "C"`, `key_confidence = 0.0`, `key_low_confidence = True` on explicit detection (or leaves `None` with warning only if no audio files exist at all on disk, e.g. metadata-only backup).
*   **Pipeline lifecycle integration** (all 4 entry points in `engine/maestro_engine/pipeline.py`):
    *   `run_full_pipeline`, `run_multitrack_pipeline`, `reseparate_project`, `reanalyze_project_from_raw_stems`:
        *   Wrap detection in `try/except` so an unexpected DSP failure logs a warning and never aborts import/separation.
        *   Only write `project.musical_key = res.key` and `project.musical_key_source = "auto"` when `project.musical_key_source != "manual"`. Always record telemetry diagnostics (`detected_key`, `key_confidence`, `key_modulation_detected`, `key_stems_used`, `stage_timings_sec["key_detection_sec"]`).
*   **On-demand API endpoint** (`engine/maestro_engine/server.py`):
    *   `POST /api/projects/{project_id}/analyze-key` (`body: { force?: bool = false }`):
        *   Calls `_safe_pid(project_id)` and `_ensure_project_not_busy(safe_id)`.
        *   If `JOB_QUEUE.playback_guard.has_active_show_lease()`, returns HTTP `409` (`"Aguarde o fim da reprodução para detectar o tom."`).
        *   Loads project metadata under `_get_project_lock`, resolves base untransposed `tracks/*.wav` paths (and `count_in_duration_sec`), then **releases `_get_project_lock`** during librosa DSP so `GET .../tracks/*.wav` streaming never stalls.
        *   Re-acquires `_get_project_lock` only for atomic commit: if `not force` and `proj.musical_key_source == "manual"`, returns `proj` unchanged without overwriting (TOCTOU-safe). Otherwise commits `musical_key`, `musical_key_source = "auto"`, and telemetry, saves `project.json`, and returns `ProjectMap`.
        *   Returns HTTP `404` when project does not exist, or HTTP `422` when no readable audio exists on disk (e.g., metadata-only backup).
    *   `PUT /api/projects/{project_id}/key`: always sets `proj.musical_key_source = "manual"` (even when `musical_key` is cleared to `None`).
*   **Frontend integration**:
    *   `KeyTransposeControl.tsx`: adds `"Detectar tom"` button (triggers `analyzeProjectKey(id, { force: true })`; disabled while busy, transposing, locked, or playing). Shows subtle non-technical PT-BR status chips directly under `Tom original`:
        *   When `musical_key_source === "auto"` and `key_low_confidence`: `"Estimado — confira"`
        *   When `key_modulation_detected`: `"Tom inicial · música muda de tom"`
        *   No raw numeric percentages or forbidden terms (`librosa`, `chroma`, `modelo`, `dsp`).
    *   Lazy auto-detect in `App.tsx`: when opening a project in **Studio Mode** while stopped and not busy, if `project.musical_key == null && project.musical_key_source == null`, trigger `analyzeProjectKey(id, { force: false })` once (deduplicated per session via a ref set so it never loops on failures/metadata-only projects). Never triggers in Show Mode or during playback.
    *   Unified key display helper `resolveDisplayKey(originalKey, showItemKey, transposeSemitones)`:
        *   Used in both `ShowSetlistPanel.tsx` and `StageHud.tsx`: if `showItemKey` is set (manual show override), display it directly; otherwise display `transposeKeyLabel(originalKey, transposeSemitones ?? 0)`. Never mutates saved `ShowPlan` files.

--------------------------------------------------------------------------------

## Alternatives Considered

### Alternative A: Project-Global Click Multiplier (`ClickSettings`)
*   **Pros**: Single value across the entire project; naturally fits `PUT /api/projects/{id}/click` and `ExportInspector.tsx` with no split/merge inheritance rules.
*   **Cons**: Cannot put one section (such as a bridge) in half-time while keeping choruses at `1×`; creates scope confusion when buttons sit next to a per-region BPM input in `RegionInspector.tsx`.
*   **Reason for Rejection**: Rejected by author in Decision 1/4: per-region `TempoRegion.click_multiplier` with a click-only fast path matches placement next to region BPM and supports section-specific feel changes.

### Alternative B: Global Click Multiplier as Draft Requiring Explicit Apply
*   **Pros**: Matches existing `draftClick` / `clickDirty` save flow in `ExportInspector.tsx`.
*   **Cons**: Adds extra friction when toggled from the `Partes` tab and risks pressing Play before noticing a dirty dot on the hidden `Saída` tab.
*   **Reason for Rejection**: Rejected by author in Decision 1/4 in favor of immediate click-only updates with undo support.

### Alternative C: Routing Click Pulse Changes Through Full Region Re-Quantization
*   **Pros**: Reuses `PUT /api/projects/{id}/regions` with zero new route.
*   **Cons**: Re-warps all audio stems via RubberBand, wipes `cached_transpositions` (`pipeline.py:1689`), locks `CueInspector` via `regionsTimingDirty`, and forces an 8-track browser reload for a click-only edit.
*   **Reason for Rejection**: Eliminated by design: click pulse changes must take the fast `rerender_guides_only(skip_regencia=True)` path and preserve transpositions and cue editing.

### Alternative D: Literal `0.5×` Time Stride on `÷2` in Compound/Odd Meters (`6/8`, `3/4`, `5/4`)
*   **Pros**: One uniform mathematical rule (`2 * beat_dur`) across all time signatures.
*   **Cons**: Produces a `3/4` hemiola (`1, 3, 5`) against `6/8` and either skips Bar 2 downbeats (continuous across bars) or creates an asymmetric `2+1` gallop (resetting per bar) in `3/4` and `5/4`.
*   **Reason for Rejection**: Rejected by author in Decision 2/4: meter-aware musical pulse (`4/4` → `1, 3`; `2/4` → `1`; `6/8` → `1, 4`; `3/4` and `5/4` → `1`) keeps downbeats aligned across all meters.

### Alternative E: Scaling Lead-In Click Pulses to Match `regions[0].click_multiplier`
*   **Pros**: Eliminates any feel step between lead-in and Bar 1 when region 1 is in `÷2` or `×2`.
*   **Cons**: Desynchronizes click pulses from `1×` spoken count-in words (`"Um, Dois, Três, Quatro"`).
*   **Reason for Rejection**: Rejected by author in Decision 2/4: lead-in click pulses remain `1×` so spoken count-in stays aligned.

### Alternative F: Subdividing the Scaled Click Pulse (or Disabling Subdivisions Outside `1×`)
*   **Pros**: Subdividing the scaled pulse shifts `sub_hit` spacing together with `lo_hit`; disabling avoids transient overlap completely.
*   **Cons**: Scaled `×2` + `1/16` exceeds `42–65 ms` click sample envelopes at fast tempos; disabling blocks intentional `÷2` + gentle `1/8` pulse tracking.
*   **Reason for Rejection**: Rejected by author in Decision 3/4: anchoring `1/8` and `1/16` subdivisions strictly to the base `1×` beat avoids transient crowding while keeping subdivision predictable.

### Alternative G: Full-Rate `44.1 kHz` HPSS Key Detection or External ML Packages (`essentia`, `madmom`)
*   **Pros**: Higher theoretical accuracy on dense full-mix tracks in some benchmarks.
*   **Cons**: `44.1 kHz` stereo loading uses `500–850 MB` RAM and `10–35 s` CPU per long track; `essentia` and `madmom` are not installed and require native build toolchains incompatible with MaestroVS's zero-native-addon constraint.
*   **Reason for Rejection**: Replaced by `11025 Hz` streamed mono harmonic stem analysis reusing `librosa`, `scipy`, and `numpy`.

### Alternative H: Explicit `"Detectar tom"` Button Only (No Lazy Studio-Open Detection)
*   **Pros**: Zero automatic CPU usage when opening legacy songs.
*   **Cons**: Requires users to click `"Detectar tom"` manually on every pre-existing library song.
*   **Reason for Rejection**: Rejected by author in Decision 4/4: lazy detection on Studio open (strictly when `musical_key === null && musical_key_source === null`, never in Show Mode or during playback) plus an explicit `"Detectar tom"` button and discrete PT-BR cues.

### Alternative I: Startup Library-Wide Batch Key Scanner
*   **Pros**: Populates every legacy song without opening it first.
*   **Cons**: Delays app startup, risks CPU/disk contention during live Show Mode, and duplicates work on unused songs.
*   **Reason for Rejection**: Excluded from scope in favor of lazy per-song Studio-open detection and on-demand `"Detectar tom"`.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Performance & Memory**:
    *   Click-only rerender (`PUT /click-multipliers` → `rerender_guides_only(skip_regencia=True)` + `hotSwapTrack("click")`) targets `< 300 ms` round-trip for a 4-minute song and leaves musical stems and `transpositions/` untouched.
    *   Key detection streams one stem at a time into a single mono `11025 Hz` buffer (`< 80 MB` peak RAM, `< 2.0 s` typical 4-minute song).
    *   On-demand `POST /analyze-key` releases `_get_project_lock` during DSP computation so `GET /tracks/*.wav` streaming never blocks, and rejects requests with HTTP `409` when `has_active_show_lease()` is active.
*   **Compatibility & Rollback**:
    *   `ProjectMap.schema_version` stays `5`; all new fields (`TempoRegion.click_multiplier`, `ProjectMap.musical_key_source`, and `ProcessingTelemetry` diagnostics) are optional with safe defaults, preserving `.maestroshow.zip` backup/restore compatibility with `MAX_PROJECT_SCHEMA_VERSION = 5`.
    *   `engine/requirements.txt` minimums (`librosa>=0.10.2`, `numpy>=1.26.0`, `scipy>=1.13.0`) remain compatible by avoiding `librosa 1.0`-only APIs and removed NumPy 2.x aliases.
*   **Observability & Terminology**:
    *   Emit structured `logger.info` lines for click-multiplier updates (`project_id`, `multipliers`) and key detection (`project_id`, `key`, `source`, `confidence`, `low_confidence`, `modulated`, `stems`, `elapsed_sec`, `skipped_manual`).
    *   All visible PT-BR strings, tooltips, and status chips pass `frontend/src/__tests__/dejargon.test.ts` (`0` violations across `FORBIDDEN_UI_TERMS`).

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Files to Create/Modify

#### Backend (`engine/maestro_engine/`)

##### 1. `engine/maestro_engine/models.py` (Modify)
*   **Type / Scope**: Pydantic data models and `schema_version = 5` migration.
*   **Proposed Changes**:
    *   Add `click_multiplier: float = Field(default=1.0)` to `TempoRegion` with `@field_validator("click_multiplier")` accepting only `{0.5, 1.0, 2.0}`.
    *   Add `musical_key_source: Optional[Literal["auto", "manual"]] = None` to `ProjectMap`.
    *   Add optional telemetry fields on `ProcessingTelemetry`: `detected_key: Optional[str] = None`, `key_confidence: Optional[float] = None`, `key_low_confidence: bool = False`, `key_modulation_detected: bool = False`, `key_second_candidate: Optional[str] = None`, `key_tuning_cents: Optional[float] = None`, `key_stems_used: List[str] = Field(default_factory=list)`.
    *   Update `migrate_project_map()` (pure JSON only): set `click_multiplier = 1.0` on any region missing it; when `musical_key` is non-empty and `musical_key_source` is absent/`None`, set `musical_key_source = "manual"`.

##### 2. `engine/maestro_engine/click_generator.py` (Modify)
*   **Type / Scope**: Stereo metronome synthesizer.
*   **Proposed Changes**:
    *   Keep lead-in (`total_pre_beats`) strictly at `1×` anchored backwards from Bar `1` Beat `1`.
    *   Inside each region bar, evaluate `mult = reg.click_multiplier` (default `1.0`):
        *   `1.0`: `hi_hit` on `b == 0` (if `accent_downbeat`), `lo_hit` on remaining beats.
        *   `0.5` (meter-aware musical pulse): `active_main_beats` = `{0, 2}` for `4/4`, `{0, 3}` for `6/8`, `{0}` for `2/4`, `3/4`, `5/4`, and other odd meters, `{b for b in range(n) if b % 2 == 0}` for other even meters. `b == 0` gets `hi_hit` (if `accent_downbeat`), other active beats get `lo_hit`.
        *   `2.0`: emit main hit at `b_time` (`hi_hit` on `b == 0` if `accent_downbeat`, else `lo_hit`) plus an extra full-weight `lo_hit` at `b_time + 0.5 * beat_dur`.
    *   Keep `ClickSettings.subdivision` (`1/8` → `2`, `1/16` → `4`) strictly anchored to the base `1×` beat (`beat_dur / sub_div`), skipping any subdivision offset that coincides with an emitted main hit (`0.0`, and `0.5` when `mult == 2.0`).

##### 3. `engine/maestro_engine/key_detector.py` (Create)
*   **Type / Scope**: Local musical key and modulation detector (`librosa`, `scipy`, `numpy` only; zero external ML deps, zero NumPy 2.x deprecated aliases, compatible with `librosa>=0.10.2`).
*   **Proposed Changes**:
    *   Define `CANONICAL_KEYS_MAJOR = ("C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B")` and `CANONICAL_KEYS_MINOR = ("Cm", "C#m", "Dm", "Ebm", "Em", "Fm", "F#m", "Gm", "G#m", "Am", "Bbm", "Bm")` (exact 24-key subset of frontend `MUSICAL_KEY_OPTIONS`).
    *   Define `KeyDetectionResult` dataclass: `key: str`, `confidence: float`, `low_confidence: bool`, `modulation_detected: bool`, `second_candidate: Optional[str]`, `tuning_cents: float`, `stems_used: List[str]`, `elapsed_sec: float`.
    *   Implement `detect_key_from_mono(y_mono, sr, bass_mono=None, stems_used=None) -> KeyDetectionResult`:
        *   Resample to `TARGET_SR = 11025` (mono anti-aliased).
        *   Guard silence/zero-energy (`rms < 1e-5` or duration `< 0.5 s`) returning `key="C", confidence=0.0, low_confidence=True, modulation_detected=False`.
        *   Estimate tuning via `librosa.estimate_tuning` (clamped `[-0.5, 0.5]`, `0.0` fallback).
        *   Compute `chroma_cqt(hop_length=2048, tuning=tuning)` and low-register bass chroma (from `bass_mono` if provided, else `fmin=C1, n_octaves=3`); blend `0.75 * harmonic + 0.25 * bass`.
        *   Gate inactive windows (RMS `< -45 dBFS` or `< 0.15 * median_active_rms`).
        *   Evaluate 12 s windows (6 s hop) against L2-normalized Krumhansl-Schmuckler major/minor templates (`NaN`-safe).
        *   Apply lightweight 24-state Viterbi smoothing (self-transition bonus) across active windows. If two or more distinct runs each last `>= 2` consecutive windows, set `modulation_detected = True` and return the **first** stable key; otherwise return the dominant key with `modulation_detected = False`.
        *   Compute margin `confidence` in `[0.0, 1.0]` against the best non-winning key; set `low_confidence = confidence < 0.20`.
    *   Implement `detect_key_from_wav_files(pdir, project) -> Optional[KeyDetectionResult]`:
        *   Reads **base untransposed** `tracks/*.wav` only (never `transpositions/`), skipping `count_in_duration_sec` lead-in silence.
        *   Priority: (1) harmonic stems `bass`, `piano`, `guitar`, `other`; (2) `music.wav` with lightweight STFT median harmonic filtering; (3) `vocals.wav`. Stream one file at a time into a single mono `11025 Hz` accumulator (`< 80 MB` peak RAM). Returns `None` if no readable audio exists on disk.
    *   Implement `detect_key_from_stems_dict(stems, sr, start_sample=0, end_sample=None) -> Optional[KeyDetectionResult]` for in-memory import/reanalysis hooks.

##### 4. `engine/maestro_engine/pipeline.py` (Modify)
*   **Type / Scope**: Import/reanalysis lifecycle hooks and fast click-only rerender.
*   **Proposed Changes**:
    *   Tighten `click_stop_sample` tolerance proportionally to effective pulse spacing (`min(0.06, 0.25 * first_eff_pulse_sec)`).
    *   Add `skip_regencia: bool = False` option on `rerender_guides_only()` so click-only updates regenerate only `tracks/click.wav` atomically and skip Regência WAV generation and LUFS measurement.
    *   Add `update_region_click_multipliers(project_id, multipliers, base_dir) -> ProjectMap`: validates multipliers in `{0.5, 1.0, 2.0}`, updates matching `TempoRegion.click_multiplier` values, calls `rerender_guides_only(..., skip_regencia=True)`, logs `project_id` and effective multipliers, saves `project.json`, never calls `clear_project_transpositions()`.
    *   In `rerender_regions_and_quantization()`, detect when incoming regions differ from persisted regions **solely** in `click_multiplier` and route directly to `update_region_click_multipliers()` (avoiding stem re-quantization and transposition clearing).
    *   Add helper `_apply_detected_key(project, result)` that always writes telemetry fields (`detected_key`, `key_confidence`, `key_low_confidence`, `key_modulation_detected`, `key_second_candidate`, `key_tuning_cents`, `key_stems_used`, `stage_timings_sec["key_detection_sec"]`), emits structured `logger.info`, and updates `project.musical_key` / `project.musical_key_source = "auto"` **only when `project.musical_key_source != "manual"`**.
    *   Call `_apply_detected_key` inside `try/except` in all 4 entry points: `run_full_pipeline`, `run_multitrack_pipeline`, `reseparate_project`, and `reanalyze_project_from_raw_stems`.
    *   Add `commit_detected_key(project, result, force=False) -> bool` helper used by the on-demand route.

##### 5. `engine/maestro_engine/server.py` (Modify)
*   **Type / Scope**: REST endpoints and concurrency/lock safety.
*   **Proposed Changes**:
    *   Add `PUT /api/projects/{project_id}/click-multipliers` (`{ region_multipliers: Dict[str, float] }`, `_safe_pid`, `_ensure_project_not_busy`, `_get_project_lock`, returns `ProjectMap`).
    *   Update `PUT /api/projects/{project_id}/key` to always set `proj.musical_key_source = "manual"` (including when `musical_key` is cleared to `None`).
    *   Add `POST /api/projects/{project_id}/analyze-key` (`{ force: bool = False }`):
        *   Validates `_safe_pid`, `_ensure_project_not_busy`, and rejects with HTTP `409` (`"Aguarde o fim da reprodução para detectar o tom."`) if `JOB_QUEUE.playback_guard.has_active_show_lease()`.
        *   Loads `ProjectMap` under `_get_project_lock`, **releases lock** while executing `detect_key_from_wav_files(pdir, proj)` (so `GET .../tracks/*.wav` streaming never stalls), then re-acquires `_get_project_lock` for atomic commit (`commit_detected_key` re-checking `musical_key_source != "manual"` when `not force`).
        *   Returns `404` for missing project, `422` when no readable audio exists on disk.

#### Frontend (`frontend/src/`)

##### 6. `frontend/src/types.ts` (Modify)
*   **Type / Scope**: Mirror additive backend fields.
*   **Proposed Changes**:
    *   Add `ClickMultiplier = 0.5 | 1.0 | 2.0` and `click_multiplier?: ClickMultiplier` on `TempoRegion`.
    *   Add `musical_key_source?: "auto" | "manual" | null` on `ProjectMap`.
    *   Add optional key telemetry fields on `ProcessingTelemetry`: `detected_key`, `key_confidence`, `key_low_confidence`, `key_modulation_detected`, `key_second_candidate`, `key_tuning_cents`, `key_stems_used`.

##### 7. `frontend/src/api.ts` (Modify)
*   **Type / Scope**: API client helpers.
*   **Proposed Changes**:
    *   Add `updateClickMultipliers(projectId: string, regionMultipliers: Record<string, number>): Promise<ProjectMap>`.
    *   Add `analyzeProjectKey(projectId: string, force = false): Promise<ProjectMap>`.

##### 8. `frontend/src/utils/musicalKey.ts` (Modify)
*   **Type / Scope**: Canonical key helpers and unified Show/Stage display resolver.
*   **Proposed Changes**:
    *   Export `CANONICAL_DETECTED_KEYS: readonly string[]` (24 keys matching `key_detector.py`).
    *   Export `resolveDisplayKey(originalKey: string | null | undefined, showItemKey: string | null | undefined, transposeSemitones?: number | null): string | null` (uses `showItemKey` if manually set on the show item, else `transposeKeyLabel(originalKey, transposeSemitones ?? 0)`).

##### 9. `frontend/src/utils/clickPulse.ts` (Create)
*   **Type / Scope**: Pure UI formatting helper for effective click BPM readout per meter.
*   **Proposed Changes**:
    *   Implement `formatEffectiveClickPulseLabel(bpm: number, num: number, den: number, mult: number): string` (e.g., `1×`: `"Click: 140 BPM"`, `0.5×` in `4/4`: `"Click: 70 BPM (÷2)"`, `0.5×` in `6/8`: `"Click: 58 BPM (1, 4)"`, `0.5×` in `3/4` or `5/4`: `"Click: 1 por comp."`, `2×`: `"Click: 280 BPM (×2)"`). Zero forbidden UI terms.

##### 10. `frontend/src/components/RegionInspector.tsx` (Modify)
*   **Type / Scope**: Per-region `÷2` / `1×` / `×2` controls near BPM.
*   **Proposed Changes**:
    *   Add props: `isSavingClickMultiplier?: boolean`, `onChangeClickMultiplier?: (regionId: string, mult: 0.5 | 1.0 | 2.0) => void`.
    *   Render segmented 3-state control **`Pulso do Click`** (`÷2`, `1×`, `×2`) directly below/beside `#input-region-bpm`, plus the `formatEffectiveClickPulseLabel()` readout and tooltip explaining only Click pulses change (song BPM, bar grid, lead-in, and Regência stay fixed).
    *   In `handleSplitAtPlayhead()`, inherit `selected.click_multiplier ?? 1.0` on both halves; in `handleMergeWithNext()`, retain `cur.click_multiplier ?? 1.0`.
    *   Pass `musicalKeySource`, `keyLowConfidence`, `keyModulationDetected`, `isDetectingKey`, `onDetectKey` through to `KeyTransposeControl`.

##### 11. `frontend/src/components/KeyTransposeControl.tsx` (Modify)
*   **Type / Scope**: `"Detectar tom"` button and discrete PT-BR cues.
*   **Proposed Changes**:
    *   Add props: `musicalKeySource?: "auto" | "manual" | null`, `keyLowConfidence?: boolean`, `keyModulationDetected?: boolean`, `isDetectingKey?: boolean`, `onDetectKey?: () => void`.
    *   Render `"Detectar tom"` button next to `Tom original` (disabled when `disabled`, `isBusy`, or `isDetectingKey`).
    *   Render subtle non-technical PT-BR status chips below `Tom original`:
        *   If `musicalKeySource === "auto" && keyLowConfidence`: `"Estimado — confira"`
        *   If `keyModulationDetected`: `"Tom inicial · música muda de tom"`

##### 12. `frontend/src/components/ShowSetlistPanel.tsx` & `frontend/src/components/StageHud.tsx` (Modify)
*   **Type / Scope**: Unified key display across Show Mode.
*   **Proposed Changes**:
    *   Replace `item.key` direct display in `ShowSetlistPanel.tsx` and `activeSongItem?.key || project.musical_key` in `StageHud.tsx` with `resolveDisplayKey(proj?.musical_key, item.key, item.transpose_semitones ?? proj?.transpose_semitones ?? 0)`. Never mutate saved `ShowPlan` files.

##### 13. `frontend/src/App.tsx` (Modify)
*   **Type / Scope**: Wire fast click-multiplier updates, undo/redo, on-demand and lazy key detection.
*   **Proposed Changes**:
    *   Add `handleChangeClickMultiplier(regionId, mult)`: calls `updateClickMultipliers()`, updates `activeProject`/`draftRegions` (without setting `regionsDirty` or `regionsTimingDirty`), pushes undo entry on `domain: "click"`, and runs `engineRef.current.hotSwapTrack(id, "click", nextVer, nextVer)`.
    *   Add `handleDetectProjectKey(force = true)`: calls `analyzeProjectKey(id, force)`, updates `activeProject`/`projects`/`projectCacheRef`, shows friendly PT-BR toast (handling `409` active playback and `422` missing audio cleanly).
    *   Add lazy Studio-open effect: when `appMode === "studio" && !isPlaying && activeProject && activeProject.musical_key == null && activeProject.musical_key_source == null` and not busy/already attempted in `autoKeyTriedRef.current`, invoke `handleDetectProjectKey(false)` once.
    *   Keep `regionsTimingEqual()` untouched (already ignores `click_multiplier`).

#### Tests

##### 14. `engine/tests/test_click_pulse_multiplier.py` (Create)
*   Verify `generate_click_track()` across `4/4`, `2/4`, `6/8`, `3/4`, `5/4` at `0.5×`, `1.0×`, `2.0×`: exact downbeat/main-hit sample offsets, `1×` lead-in preservation, base-`1×` subdivision anchoring without double-trigger at `2.0×` + `1/8`, and tightened `click_stop_sample` boundary.
*   Verify `PUT /api/projects/{id}/click-multipliers` updates only `click.wav` and preserves `transpositions/`.
*   Verify `PUT /api/projects/{id}/regions` fast path skips re-quantization and `clear_project_transpositions()` when only `click_multiplier` changes.
*   Verify invalid multiplier values (e.g., `0.25`, `4.0`) return HTTP `400`/`422`.

##### 15. `engine/tests/test_key_detector.py` (Create)
*   Synthesized steady major & minor fixtures (including ±30 cents detuned audio) → exact canonical key match.
*   Modulating fixture (`G` for 24 s → `A` for 24 s) with 4 s unpitched drum/noise intro → `key == "G"`, `modulation_detected == True`.
*   All-silence / zero-energy / drums-only fixtures → no crash/`NaN`, valid canonical key, `low_confidence == True`.
*   Every canonical output verified in frontend `MUSICAL_KEY_OPTIONS` parity list.
*   Migration test: legacy `project.json` with `musical_key="E"` and missing `musical_key_source` migrates to `"manual"`; `musical_key=None` stays `None`.
*   API tests: `PUT /key` with `null` sets `musical_key_source="manual"`; `POST /analyze-key` with `force=False` skips manual override, returns `409` under active playback lease, returns `422` when audio missing, and `force=True` re-detects cleanly.

##### 16. `frontend/src/utils/__tests__/musicalKey.test.ts` & `frontend/src/utils/__tests__/clickPulse.test.ts` (Modify / Create)
*   Test `resolveDisplayKey()` precedence (show override > transposed project key > original project key > `null`) and `CANONICAL_DETECTED_KEYS ⊆ MUSICAL_KEY_OPTIONS`.
*   Test `formatEffectiveClickPulseLabel()` across `4/4`, `6/8`, `3/4`, `5/4`, `2/4` at `0.5×`, `1×`, `2×`.

### Verification Plan

*   **Backend Unit & Integration Tests**:
    ```bash
    PYTHONPATH=engine engine/.venv/bin/pytest -q --tb=short \
      engine/tests/test_click_pulse_multiplier.py \
      engine/tests/test_key_detector.py \
      engine/tests/test_pitch_transposer.py \
      engine/tests/test_show_backup.py \
      engine/tests/test_multitrack_ingest.py \
      engine/tests/test_trim_and_lead_in.py
    ```
    Confirm `0` failures.
*   **Frontend Tests & Production Build**:
    ```bash
    export PATH="/home/toniette/.nvm/versions/node/v20.20.1/bin:$PATH" && npm --prefix frontend test && npm --prefix frontend run build
    ```
    Confirm all vitest suites pass (including `dejargon.test.ts` with `[]` violations) and `tsc -b && vite build` exits `0`.
*   **Live Runtime & Real-Song Smoke Test**:
    *   Restart Python engine (`MAESTRO_PORT=8765`), test `POST /api/projects/vs_b816d41685/analyze-key` on real song `Panda` (`6/8`, `173 BPM`) confirming `< 2 s`–`4 s` runtime and canonical key returned; test `PUT /api/projects/vs_b816d41685/click-multipliers` toggling `0.5×` → `1.0×` confirming `cached_transpositions` (`m2`) stays intact.
    *   Browser E2E check at `http://127.0.0.1:5173` (`1280×800`) confirming `Pulso do Click` (`÷2` / `1×` / `×2`), `Detectar tom`, PT-BR cues, unified `StageHud`/`ShowSetlistPanel` key display, `0` console errors, and `0` HTTP `>= 400` responses.

--------------------------------------------------------------------------------

*Drafted with EGM*
