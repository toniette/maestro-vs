# Analog Channel Strip, Mastering Rack, 4-Band Parametric EQ, Per-Section Reset & Reorderable Signal Chain

*   **Author:** toniettebusinessgroup
*   **Status:** Approved
*   **Date:** 2026-12-31

--------------------------------------------------------------------------------

## Overview

MaestroVS currently exposes per-track audio processing in a bottom-docked drawer (`TrackTreatmentDrawer`) and show-level mastering in a narrow sidebar accordion (`ShowMasterPanel`), both using plain horizontal `<input type="range">` controls, a fixed processing order, a 3-band/shelf EQ without an LPF, and no per-section reset.

This design replaces both surfaces with centered, hardware-inspired analog rack modals built on shared React primitives (`AnalogRackModal`, `InsertRackChain`, `RackModuleBay`, `RotaryKnob`). It upgrades both Track and Master equalizers to HPF + LPF + 4 parametric bands (with 4 fixed wide-Q gain knobs in Simple mode), adds per-section reset that preserves insert order, makes insert order drag-and-drop reorderable in both Simple and Advanced modes (with real click-free execution inside Rust `dsp_core` and WASM/native export parity), and enforces double-click numeric entry on every continuous slider and knob across the application.

## The Problem

1. **Hidden, cramped controls and poor hardware ergonomics:** Opening Track Treatment pins a small drawer at the bottom of the screen, and Show Master sits squeezed inside a `344 px` sidebar column. Users lack an unobstructed, centered channel strip view with clear status/reduction indicators, metallic hardware visual separation, and precise vertical-drag rotary controls.
2. **Rigid fixed signal chain:** `dsp_core/src/channel_strip.rs` hardcodes `polish → eq → gate → comp` and `dsp_core/src/master_bus.rs` hardcodes `eq → multiband → true_peak_limiter`. Users cannot test common live-sound routing changes (such as `gate → eq → comp`, `comp → eq`, or `multiband → eq`).
3. **No per-section reset:** Reverting a single module (for example, resetting `Gate` without losing `EQ` or `Compressor` settings, or changing insert order) requires manually returning every parameter to default.
4. **Incomplete EQ:** The current Track EQ lacks an LPF and has only 1 sweepable mid band; the current Master EQ uses fixed shelves plus tilt with no parametric bands or LPF. Neither supports matching surgical adjustments in Advanced mode with a 4-band wide-Q macro view in Simple mode.
5. **Inconsistent double-click numeric typing and control bugs:** While mixer faders and transport volume use `EditableSlider`, `StageSettingsModal.tsx` (`Volume Click/Regência`) and all 36 sliders inside `TrackTreatmentDrawer` and `ShowMasterPanel` use raw `<input type="range">` with no double-click typing. In addition, `<fieldset disabled>` does not block custom SVG knobs or drag handles, Advanced sliders lack undo gesture hooks, `App.tsx` drops canceled `track_dsp` undo gestures, and `compareOriginal` leaks bypassed engine state if the modal unmounts or closes via `Escape`.

## Goals

*   **Centered analog rack modals for both Track and Master:** Open Track Treatment (Studio Mode) and Show Master (Show Mode, launched from a compact sidebar status card displaying active LED, mini chain order, and live GR/TP readout) centered on screen with single-row horizontal bay topology (`1280 px – 1920 px`), CSS brushed-metal faceplates, LED indicators, and directional flow arrows (`Entrada → 1 → 2 → 3 → 4 → Saída`).
*   **Unified HPF + LPF + 4-band parametric EQ (Track & Master):**
    *   Advanced mode: 2nd-order Butterworth `HPF` (`20–400 Hz`), 2nd-order Butterworth `LPF` (`1500–20000 Hz`), and 4 parametric peaking bands (`Graves`, `Médio-Graves`, `Médio-Agudos`, `Agudos`), each with `Freq`, `Ganho`, and `Q` (`0.4–6.0`).
    *   Simple mode: 4 fixed-band gain knobs with wide musical Q (`100 Hz / Q 0.7`, `400 Hz / Q 0.8`, `1800 Hz / Q 0.8`, `6500 Hz / Q 0.7`).
    *   Lossless deserialization migration from existing saved `EqParams` and `MasterEqParams` JSON.
*   **Per-section reset preserving insert order:** Every module exposes an independent reset button restoring that module's parameters to default and disabling it — except Master's pinned `Proteção Final (Limiter)`, which resets safely to enabled `-1.0 dBTP` — without changing `insert_order` / `master_order` or sibling modules. A separate `"Ordem padrão"` action restores default routing order.
*   **Reorderable insert chains in both Simple and Advanced modes:**
    *   Track: 4 free bays (`polish`, `eq`, `gate`, `comp`) reorderable in any permutation via dedicated header drag handles (`⋮⋮`) and keyboard-accessible `←` / `→` buttons.
    *   Master: 2 reorderable bays (`eq` ↔ `multiband`) followed by a riveted, non-draggable pinned final `true_peak_limiter` bay exposing the live `outputTpDbtp` meter; `Nivelar Volume / LUFS` and `Saída de Palco` live in a fixed I/O header bar outside the reorderable chain.
*   **Click-free live reordering and WASM/native parity:** Bump `dsp_contract.json` to `abi_version: 2`, encode order and 4-band EQ directly in flat parameter arrays (zero new FFI functions), guard sample-0 offline export with `has_processed` so non-default orders have zero startup fade dip, run live transitions without toggling UI mute, keep Master `latency_samples` constant, and maintain `< 1e-5` WASM-vs-native parity.
*   **System-wide double-click numeric entry:** Every rotary knob (both dial and readout) and every range slider across the entire app (including migrating `StageSettingsModal.tsx` `Volume Click/Regência` to `EditableSlider`) supports double-click typing with PT-BR decimal commas and unit stripping, enforced by an automated Vitest guard banning raw `<input type="range">` outside `EditableSlider`.
*   **Undo, locking, A/B, and terminology integrity:** Full gesture/undo lifecycle across Track and Master (fixing `track_dsp` gesture cancel in `App.tsx`), explicit `disabled` propagation to custom controls, `Comparar original` parity with unmount cleanup, layered `Escape` handling, and zero `FORBIDDEN_UI_TERMS` violations in `dejargon.test.ts`.

## Non-Goals

*   No arbitrary DSP node graph, parallel split/mix routing, sidechain cross-track routing, duplicate module instances, or third-party plugin hosting.
*   No moving the shared stereo Room IR convolver send inside `ChannelStripCore` (it remains post-strip in both Web Audio and Python export).
*   No external knob, drag-and-drop, animation, or raster texture dependencies (`@dnd-kit`, `framer-motion`, PNG brushed metal, physics VU needles).
*   No interactive EQ frequency-response plot or real-time FFT spectrum analyzer.
*   No channel-strip/mastering preset library, A/B/C/D snapshot banks, copy-DSP-to-track, or MIDI learn for DSP knobs.
*   No exposing the 12 currently hidden per-band multiband ratio/attack/release/makeup parameters.
*   No `ProjectMap.schema_version` (`5`) or `ShowPlan.schema_version` (`1`) bump (backup ceiling compatibility in `show_backup.py`).

## Resolved Decisions

*   **Live order-swap transition curve:** Pre-allocated shadow-chain equal-power crossfade (~12 ms cosine/sine fade, transient 2× CPU peak on the single swapped strip/master bus, zero heap allocation on audio thread).
*   **Master pinned limiter power toggle:** `Proteção Final (Limiter)` stays permanently enabled whenever `Master do Show` is active; only `Teto de Saída (dBTP)` is adjustable, and resetting the limiter restores `-1.0 dBTP` enabled.
*   **Simple-mode edits over customized Advanced modules:** Preserve custom Advanced `Freq`/`Q` and dynamics sub-parameters. Simple EQ knobs modify only each band's `gain_db`; Simple Gate/Comp/Polimento knobs apply a pointerdown-anchored delta while lighting an amber `"Personalizado"` LED on that bay.
*   **Inline double-click typing during live Show playback:** Allowed across all controls whenever `!stageLocked` (removing `disableInlineEdit={isShow && isPlaying}` from `TrackHeader.tsx` and `TopTransportBar.tsx`).

## Critical User Journeys (CUJs)

### CUJ 1: Reorder track inserts live without clicks or losing UI state
*   **Given:** A song is playing in Studio Mode with `Guitarra` open in the centered Track Channel Strip modal (`Polimento → Timbre (EQ) → Limpeza (Gate) → Dinâmica (Comp)`), `Gate` and `Comp` active.
*   **When:** The user drags `Limpeza (Gate)` via its header handle (`⋮⋮`) ahead of `Timbre (EQ)` (or clicks `←`), in either Simple or Advanced mode.
*   **Then:** Audio transitions smoothly via shadow-chain equal-power crossfade without clicks or toggling any visible mute button, the slot order updates visually to `Polimento → Limpeza (Gate) → Timbre (EQ) → Dinâmica (Comp)`, the change is undoable via `Ctrl+Z`, and the new order persists to `project.json` as soon as playback pauses/stops (or immediately if paused).

### CUJ 2: Dial surgical 4-band parametric EQ and reset only one section
*   **Given:** `Voz` has active `Polimento`, `EQ` (with `HPF`, `LPF`, and customized parametric bands), `Gate`, and `Comp`, in custom order `Gate → EQ → Comp → Polimento`.
*   **When:** The user double-clicks the `Médio-Graves` frequency knob (or its readout), types `420,5 Hz`, presses `Enter`, then clicks the reset button on the `Gate` bay.
*   **Then:** `Médio-Graves` updates immediately to `420.5 Hz`; `Gate` resets to factory defaults and turns off; `EQ`, `Comp`, `Polimento`, and the custom order `Gate → EQ → Comp → Polimento` remain intact.

### CUJ 3: Master Show setup from compact sidebar launcher to centered Mastering Rack
*   **Given:** The user is in Show Mode with the compact Master status card in the right sidebar showing `Ativo · EQ → MB → LIM` and live GR/TP readout.
*   **When:** The user clicks to open the Mastering Rack, reorders `Multibanda` before `EQ Master` while `Proteção Final (Limiter)` stays riveted at slot 3, adjusts `Teto de Saída` to `-1,2 dBTP` via vertical drag + `Shift` fine-tune, and toggles `Comparar original`.
*   **Then:** Audio switches order cleanly before the pinned limiter with constant guide-bus latency (`click`/`regencia` stay in sync), `outputTpDbtp` remains capped at `-1.2 dBTP`, closing via `Escape` automatically restores active processing (no leaked original-compare bypass), and activating `stageLocked` disables every knob, reset, toggle, and drag handle.

### CUJ 4: Offline export parity and legacy project compatibility
*   **Given:** A legacy saved `project.json` (`schema_version: 5`, old 3-band EQ, no `insert_order`) and a custom-ordered `project.json` (`comp → eq → gate → polish` with `LPF` at `12000 Hz`).
*   **When:** Both projects are loaded in the browser and exported via Python `exporter.py`.
*   **Then:** The legacy project loads losslessly with default order and mapped EQ gains; the custom-ordered project renders from sample 0 with zero startup fade-in dip and matches WASM live output within `< 1e-5` max abs error.

### CUJ 5: System-wide double-click numeric entry
*   **Given:** Any slider or knob in the application (`TrackHeader`, `TopTransportBar`, `ImportModal`, `StageSettingsModal`, `TrackTreatmentDrawer`, `ShowMasterPanel`).
*   **When:** The user double-clicks the control (or its numeric readout), types a PT-BR formatted number (e.g., `-3,5` or `1200 Hz` or `75%`), and presses `Enter`.
*   **Then:** The value commits cleanly clamped to valid bounds as a single atomic undo entry; pressing `Escape` cancels the inline edit without closing the parent modal or triggering transport shortcuts.

## Technical Plan (Architecture)

### 1. System Architecture & Signal Flow

```text
+---------------------------------------------------------------------------------+
|                         Single Source of Truth                                  |
|  engine/maestro_engine/dsp_contract.json (abi_version: 2)                       |
|    └─ scripts/generate_dsp_contract.py                                          |
|         ├─ dsp_core/src/contract.rs                                             |
|         ├─ engine/maestro_engine/dsp_contract_gen.py                            |
|         └─ frontend/src/generated/dspContract.ts                                |
+---------------------------------------------------------------------------------+
                         │                                  │
       scripts/build_dsp.py (wasm32 + native cdylib)        │
          ▼                                                 ▼
+-----------------------------------+    +----------------------------------------+
| Live Browser / Electron Audio     |    | Offline Export & Loudness (Python)     |
|                                   |    |                                        |
| Track N AudioBuffer               |    | exporter.py / loudness.py              |
|   ▼                               |    |   ▼                                    |
| ChannelStripWorklet (WASM)        |    | NativeChannelStrip (ctypes)            |
|   Order: ORDER_SLOT_0..3          |    |   has_processed=false -> immediate     |
|   {polish, eq(HPF+LPF+4B),        |    |   {polish, eq(HPF+LPF+4B),             |
|    gate, comp}                    |    |    gate, comp} (sample-0 zero dip)     |
|   Shadow-chain xfade (~12 ms)     |    |   ▼                                    |
|   ▼                               |    | Post-strip Room IR send (shared)       |
| Track Fader -> Post-Fader Room IR |    |   ▼                                    |
|   ▼                               |    | NativeMasterBus (ctypes)               |
| musicBusGain (LUFS trim)          |    |   Order: CHAIN_ORDER ({EQ, MB})        |
|   ▼                               |    |   -> Pinned True-Peak Limiter (L_m)    |
| MasterBusWorklet (WASM)           |    |      (forced ON when master enabled)   |
|   Pre-lim shadow xfade (~12 ms)   |    +----------------------------------------+
|   Order: CHAIN_ORDER ({EQ, MB})   |
|   -> Pinned True-Peak Limiter(L_m)|
|      (forced ON when master ON)   |
|   ▼                               |
| musicGlobalTrim -> masterGain     |
|   ▼                               |
| StageOutputRouter (stereo / E-D)  |
+-----------------------------------+
  Guide Bus (click / regencia) -> IntegerDelayWorklet(L_m) -> StageOutputRouter
```

### 2. DSP Contract (`dsp_contract.json`, `abi_version: 2`)

No new FFI functions, no `ctypes` signature changes, and no AudioWorklet `postMessage` protocol changes are introduced. Existing AudioWorklets allocate `Math.max(64, arr.length) * 8` bytes so arrays fit comfortably in the pre-allocated WASM parameter buffer.

#### Track Strip (`strip_params`: 38 params)

| Indices | Names | Range / Default | Unit | Notes |
| --- | --- | --- | --- | --- |
| `0..3` | `ENABLED`, `STEM_TYPE`, `POLISH_ENABLED`, `POLISH_AMOUNT` | unchanged | — | Existing |
| `4` | `EQ_ENABLED` | `0..1` / `0` | bool | Existing |
| `5` | `EQ_HPF_HZ` | `20..400` / `20` | Hz | 2nd-order Butterworth HPF; bypassed when `<= 20.5 Hz` |
| `6` | `EQ_LPF_HZ` | `1500..20000` / `20000` | Hz | 2nd-order Butterworth LPF (`Biquad64::set_lpf`); bypassed when `>= 19900 Hz` |
| `7..9` | `EQ_B1_HZ`, `EQ_B1_DB`, `EQ_B1_Q` | `20..400` (`100`), `-12..12` (`0`), `0.4..6.0` (`0.7`) | Hz, dB, Q | `Graves` peaking band |
| `10..12` | `EQ_B2_HZ`, `EQ_B2_DB`, `EQ_B2_Q` | `120..1200` (`400`), `-12..12` (`0`), `0.4..6.0` (`0.8`) | Hz, dB, Q | `Médio-Graves` peaking band |
| `13..15` | `EQ_B3_HZ`, `EQ_B3_DB`, `EQ_B3_Q` | `600..6000` (`1800`), `-12..12` (`0`), `0.4..6.0` (`0.8`) | Hz, dB, Q | `Médio-Agudos` peaking band |
| `16..18` | `EQ_B4_HZ`, `EQ_B4_DB`, `EQ_B4_Q` | `2000..16000` (`6500`), `-12..12` (`0`), `0.4..6.0` (`0.7`) | Hz, dB, Q | `Agudos` peaking band |
| `19..24` | `GATE_ENABLED..GATE_RELEASE_MS` | unchanged | — | Existing |
| `25..32` | `COMP_ENABLED..COMP_PEAK_CLAMP` | unchanged | — | Existing |
| `33` | `POLISH_REVERB_SEND_OVERRIDE` | `-1..0.5` / `-1` | ratio | `-1` = auto from stem curve |
| `34..37` | `ORDER_SLOT_0..ORDER_SLOT_3` | `0..3` / `[0, 1, 2, 3]` | enum | `0=polish, 1=eq, 2=gate, 3=comp`; validated bijection (`bitmask == 0b1111`), else return `-4` |

#### Master Bus (`master_params`: 37 params)

| Indices | Names | Range / Default | Unit | Notes |
| --- | --- | --- | --- | --- |
| `0..1` | `ENABLED`, `EQ_ENABLED` | unchanged | bool | Existing |
| `2` | `EQ_HPF_HZ` | `20..400` / `20` | Hz | 2nd-order Butterworth HPF; bypassed `<= 20.5 Hz` |
| `3` | `EQ_LPF_HZ` | `1500..20000` / `20000` | Hz | 2nd-order Butterworth LPF; bypassed `>= 19900 Hz` |
| `4..6` | `EQ_B1_HZ`, `EQ_B1_DB`, `EQ_B1_Q` | `20..400` (`100`), `-6..6` (`0`), `0.4..6.0` (`0.7`) | Hz, dB, Q | `Graves` peaking band |
| `7..9` | `EQ_B2_HZ`, `EQ_B2_DB`, `EQ_B2_Q` | `120..1200` (`400`), `-6..6` (`0`), `0.4..6.0` (`0.8`) | Hz, dB, Q | `Médio-Graves` peaking band |
| `10..12` | `EQ_B3_HZ`, `EQ_B3_DB`, `EQ_B3_Q` | `600..6000` (`1800`), `-6..6` (`0`), `0.4..6.0` (`0.8`) | Hz, dB, Q | `Médio-Agudos` peaking band |
| `13..15` | `EQ_B4_HZ`, `EQ_B4_DB`, `EQ_B4_Q` | `2000..16000` (`6500`), `-6..6` (`0`), `0.4..6.0` (`0.7`) | Hz, dB, Q | `Agudos` peaking band |
| `16..18` | `MB_ENABLED`, `MB_F_LOW_HZ`, `MB_F_HIGH_HZ` | unchanged | — | `MB_F_HIGH_HZ >= 2 * MB_F_LOW_HZ` |
| `19..33` | `BAND_LOW_*`, `BAND_MID_*`, `BAND_HIGH_*` | unchanged | — | 5 params each (15 total) |
| `34` | `LIMITER_ENABLED` | `0..1` / `1` | bool | Forced `1.0` inside Rust & UI when `ENABLED > 0.5` |
| `35` | `LIMITER_CEILING_DBTP` | `-6..-0.1` / `-1.0` | dBTP | Existing |
| `36` | `CHAIN_ORDER` | `0..1` / `0` | enum | `0 = eq_then_mb`, `1 = mb_then_eq`; limiter pinned last in Rust |

### 3. Rust `dsp_core`: Dynamic Order, 4-Band EQ & Shadow-Chain Equal-Power Crossfade

#### 3.1 ChannelStripCore (`dsp_core/src/channel_strip.rs`)
*   Replace the 4-biquad EQ (`eq_hpf`, `eq_low`, `eq_mid`, `eq_high`) with 6 stereo `Biquad64` pairs (`eq_hpf`, `eq_lpf`, `eq_b1..eq_b4`), reusing `Biquad64::set_hpf`, `set_lpf`, and `set_peak` from `dsp_core/src/filters.rs`.
*   Extract a pure zero-allocation `StripChainState` struct holding all filter/exciter/gate/comp DSP state + `order: [u8; 4]`.
*   Move `gate_rms_sq` evaluation strictly inside the Gate module dispatch branch so `EQ → Gate` vs `Gate → EQ` changes what the Gate detector hears.
*   Keep `active_chain: StripChainState`, `shadow_chain: Box<StripChainState>` (pre-allocated in `new()` — **never** allocated in `process()` or `set_params()`), `xfade_pos: usize`, `xfade_len: usize` (`round(sr * 0.012)` = 576 samples @ 48 kHz), `xfading: bool`, `pending_order: Option<[u8; 4]>`, and `has_processed: bool`.
*   **`set_params()` fast path:**
    *   Validate `ORDER_SLOT_0..3` via bitmask (`mask == 0b1111`), returning `-4` with no state mutation on invalid permutation.
    *   Update coefficients on `active_chain` (and on `shadow_chain` if `xfading`).
    *   If `incoming_order == current_target_order`: no transition triggered (idempotent knob tweaks).
    *   If `!has_processed` (offline export / fresh instance) OR `enabled_ramp.is_settled_at(0.0)`: set `active_chain.order = incoming_order`, `xfading = false`, `pending_order = None` immediately (zero startup fade dip).
    *   If `has_processed && !xfading`: clone current parameter ramps/coefficients into `shadow_chain`, reset `shadow_chain`'s filter/detector state cleanly, set `shadow_chain.order = incoming_order`, `xfade_pos = 0`, `xfading = true`.
    *   If `xfading` (rapid double-swap mid-transition): store `pending_order = Some(incoming_order)`. When the current equal-power crossfade reaches `xfade_pos == xfade_len`, swap `active_chain` ↔ `shadow_chain`, clear `xfading`; if `pending_order` differs from the newly active order, immediately start the next transition.
*   **Equal-power crossfade curve during `xfading`:**
    *   For each sample in block, compute `theta = (xfade_pos / xfade_len) * FRAC_PI_2`, `w_old = theta.cos()`, `w_new = theta.sin()`.
    *   Process `active_chain` → `(old_l, old_r)` and `shadow_chain` → `(new_l, new_r)`, output `old * w_old + new * w_new`.
    *   After `xfade_len` samples, `std::mem::swap(&mut self.active_chain, &mut self.shadow_chain)` and return to 1× CPU steady state.
*   **Room Reverb Send:** `meter_reverb_send` (`meters[3]`) remains post-strip, feeding the existing shared stereo `ConvolverNode` / `convolve_stereo_room_ir`.

#### 3.2 MasterBusCore (`dsp_core/src/master_bus.rs`)
*   Replace fixed `tilt` + `low`/`high` shelves with 6 stereo `Biquad64` pairs (`eq_hpf`, `eq_lpf`, `eq_b1..eq_b4`), mirroring Track EQ.
*   Split the mutable state into:
    *   `MasterFrontState` (`eq_hpf..eq_b4`, `xover_l/r`, `band_states[0..3]`, `order: u8` where `0=eq_then_mb`, `1=mb_then_eq`).
    *   Pinned output stage (kept **outside** the swap): `delay_l`, `delay_r`, monotonic deque (`deque_idx`, `deque_val`, `deque_head`, `deque_len`, `sample_counter`, `ring_pos`), `tp_hist_l/r`, `lim_gain`, and constant `latency_samples = round(sr * 0.003)`.
*   Keep a pre-allocated `shadow_front: Box<MasterFrontState>` in `MasterBusCore::new()`.
*   When `CHAIN_ORDER` changes during streaming (`has_processed == true` and front chain active), run `active_front` and `shadow_front` in parallel with the same 12 ms equal-power cosine/sine crossfade **strictly before** the pinned true-peak limiter.
*   The limiter delay ring and monotonic deque are never cleared or bypassed during order swaps, guaranteeing constant `latency_samples` (zero Click/VS drift with `IntegerDelayWorklet`) and continuous `-1.0 dBTP` protection.
*   Preserve continuous LR4 crossover summation (`l = lo + mid + hi`) when `mb_enabled` is off in both `eq_then_mb` and `mb_then_eq` orders.
*   Force `lim_active = enabled` inside `update_coefficients()` (matching Decision 2: pinned limiter is always active when Master is enabled).

#### 3.3 AudioWorklet & Engine Observability
*   Update `frontend/src/audio/channelStripWorklet.ts` and `masterBusWorklet.ts` to:
    *   Allocate parameter memory as `Math.max(64, arr.length) * 8`.
    *   Check the return value of `maestro_strip_set_params()` / `maestro_master_set_params()` and post `{ type: "error", code: rc, message: ... }` on non-zero return.
*   Update `MultitrackAudioEngine.ts` to log and surface worklet `"error"` messages via an optional diagnostic listener instead of silently ignoring them.

### 4. Python Data Models, Legacy EQ Migration & Cache Continuity (`engine/maestro_engine/dsp_models.py`)

*   Do **not** change `ProjectMap.schema_version` (`5`) or `ShowPlan.schema_version` (`1`).
*   Define `EqBandParams`: `{ hz: float, gain_db: float, q: float }` with per-band `hz` bounds matching `dsp_contract.json`, `gain_db` clamped to `[-12, 12]` (Track) or `[-6, 6]` (Master), and `q` in `[0.4, 6.0]`.
*   Upgrade `EqParams` and `MasterEqParams` with:
    *   `enabled: bool = False`, `hpf_hz: float = 20.0`, `lpf_hz: float = 20000.0`
    *   `bands: List[EqBandParams]` (length 4: defaults `100/0.7`, `400/0.8`, `1800/0.8`, `6500/0.7`, all `gain_db = 0.0`).
    *   `@model_validator(mode="before")` lossless legacy migration:
        *   Legacy Track `EqParams` (`low_db`, `mid_hz`, `mid_db`, `mid_q`, `high_db`): map `hpf_hz` directly, `lpf_hz = 20000.0`, `low_db → bands[0].gain_db`, `mid_* → bands[1]` if `mid_hz < 1000` else `bands[2]`, `high_db → bands[3].gain_db`.
        *   Legacy Master `MasterEqParams` (`low_cut_hz`, `tilt_db`, `low_db`, `high_db`): map `low_cut_hz → hpf_hz`, `lpf_hz = 20000.0`, `bands[0].gain_db = clamp(low_db - 0.5 * tilt_db, -6, 6)`, `bands[3].gain_db = clamp(high_db + 0.5 * tilt_db, -6, 6)`.
*   Add optional defaulted `insert_order: List[Literal["polish", "eq", "gate", "comp"]] = ["polish", "eq", "gate", "comp"]` to `TrackDspSettings` and `master_order: List[Literal["eq", "multiband"]] = ["eq", "multiband"]` to `MasterChainSettings`, with Pydantic permutation validators returning HTTP `422` on duplicates/missing/unknown keys.
*   Force `limiter_enabled = True` whenever `master_chain` is saved/validated with `enabled = True` (or keep default `True` and ignore `False` in Rust/UI).
*   In `compute_track_dsp_hash()`: omit `insert_order` from the serialized dict when equal to `["polish", "eq", "gate", "comp"]` so legacy untouched projects keep cache continuity; non-default orders and changed 4-band EQ parameters hash distinctly.
*   In `server.py` (`_schedule_processed_loudness_refresh`): if native DSP execution throws (e.g., ABI mismatch), log the error clearly and clear `processed_loudness_dirty` with an explicit error telemetry field rather than leaving the UI stuck on `"Atualizando..."`.

### 5. Frontend Shared Rack Primitives & Analog UI (`frontend/src/components/rack/`)

Create a dedicated zero-dependency hardware UI layer with styles isolated in `frontend/src/styles/analog-rack.css`:

*   **`RotaryKnob.tsx`**:
    *   Inline SVG 270° sweep (track arc, active value arc starting at 12 o'clock when `bipolar`, metallic brushed cap, high-contrast pointer line).
    *   `setPointerCapture` + `touch-action: none`; `4 px` drag deadzone; incremental `deltaY` accumulation (`150 px` full scale, `0.15×` when `Shift` held so toggling `Shift` mid-drag never jumps); `scale: "linear" | "log"`.
    *   `Alt+Click` resets to `defaultValue` as a single atomic undo entry.
    *   **Double-click on knob body OR click/double-click on value readout** opens inline `<input type="text" inputMode="decimal">` reusing numeric parsing helpers (`parseKnobInput`) accepting PT-BR decimal commas (`,`) and stripping units (`dB`, `dBTP`, `Hz`, `kHz`, `ms`, `%`, `:1`).
    *   Full `role="slider"` keyboard support (`Arrow`, `Shift+Arrow`, `PageUp/Down`, `Home/End`, `Enter` to edit, `Escape` inside input calls `e.stopPropagation()` to cancel edit without closing modal).
    *   Explicit `disabled` prop short-circuits all pointer, wheel, keyboard, and double-click handlers (`aria-disabled="true"`, `tabIndex={-1}`).
    *   Fires `onGestureStart` / `onGestureEnd` / `onGestureCancel` (also on `pointercancel` and `lostpointercapture`).
*   **`AnalogRackModal.tsx`**:
    *   Centered modal shell (`width: min(1220px, 95vw)` for Track, `min(1020px, 95vw)` for Master; `max-height: min(88vh, 780px)`; `margin: auto` inside `.modal-backdrop`).
    *   Brushed dark metallic CSS chassis (`--rack-*` variables, subtle radial/linear gradients, corner rack screws, zero external assets or animated `feTurbulence`).
    *   Sticky header: icon, title, Simple/Advanced segmented switch, `Comparar original` A/B toggle (guaranteed revert via `useEffect` unmount cleanup + `Escape`), `"Ordem padrão"` secondary button, global `Ligado`/`Desligado` switch, close button, and explicit read-only banner when `disabled` (`stageLocked` or project busy).
    *   Sticky footer: concise interaction hint bar (`"Arraste ↑↓ · Shift: ajuste fino · Duplo clique: digitar · Alt+Clique: padrão"`).
*   **`InsertRackChain.tsx` & `RackModuleBay.tsx`**:
    *   Single-row horizontal desktop topology (`1280 px – 1920 px`) with two density tiers (`>= 1440 px`: `48 px` knobs; `1280–1439 px`: `40 px` knobs) and explicit directional connectors (`Entrada → 1 → 2 → 3 → 4 → Saída`).
    *   Track Advanced EQ bay receives wider grid weight (`1.55fr` vs `1fr`) to hold the `HPF` + `LPF` filter row and the compact 4×3 (`Graves`, `Médio-Graves`, `Médio-Agudos`, `Agudos` × `Freq`, `Ganho`, `Q`) matrix cleanly in one row.
    *   Header grip handle (`⋮⋮`) isolated from knob pointer events; pointer-based reordering (committing DSP swap on confirmed drop only) plus accessible `←` / `→` buttons with `aria-live="polite"` slot announcements.
    *   Per-section **Reset** button (`"Zerar"` / `RotateCcw` icon) clearly separated from the illuminated power LED toggle, calling pure helpers `resetTrackDspSection(cfg, section)` / `resetMasterChainSection(cfg, section)` preserving `insert_order` / `master_order` and sibling sections (Master Limiter resets safely to `-1.0 dBTP` enabled).
    *   Pinned final Master bay (`Proteção Final / Limiter`) rendered with riveted non-draggable styling (no grip handle, no `←`/`→` buttons, plain PT-BR caption `"Sempre no final · Protege a saída contra distorção"`), live `outputTpDbtp` readout, and permanently active indicator when Master is enabled.
    *   Memoized leaf meter components (`RackGrMeter`, `RackTruePeakMeter`) polling at 15 Hz without re-rendering knobs or disrupting active drags.
*   **Standardized PT-BR Copy (`dejargon.test.ts` clean):**
    *   Never use `"bypass"`, `"dsp"`, `"lock"`, `"pipeline"`, `"buffer"`, `"engine"`, `"modelo"`, `"cache"`, `"reload"`, `"background"`, `"api"`, or `"backend"` in visible text, tooltips, or `aria-label`s.
    *   Identical friendly module titles across Simple and Advanced: `Polimento`, `Timbre (EQ)`, `Limpeza (Gate)`, `Dinâmica (Comp)`, `EQ Master`, `Multibanda`, `Proteção Final (Limiter)`.
    *   Plain parameter labels: `Corte de Graves (HPF)`, `Corte de Agudos (LPF)`, `Divisão Graves/Médios`, `Divisão Médios/Agudos`, `Teto de Saída`, `Redução (dB)`.
*   **Simple-Mode Preservation Rule (Decision 3):**
    *   Simple EQ knobs display and edit `bands[i].gain_db` directly, preserving custom `hz`/`q`. Any band whose `hz` or `q` differs from the Simple wide-Q default lights an amber `"Personalizado"` LED dot on the bay.
    *   Simple `Polimento`, `Limpeza (Gate)`, and `Dinâmica (Comp)` macros compute a pointerdown-anchored delta when the module holds custom Advanced sub-parameters, preserving custom ratios/attack/hold/release unless reset via the section reset button.

### 6. Show Master Modal Mounting & Sidebar Launcher

*   Split `ShowMasterPanel.tsx` into:
    *   `ShowMasterLauncher.tsx` inside `ShowSetlistPanel.tsx`: compact hardware status card showing active LED, quick `Ativo/Desligado` toggle, mini order pill (`EQ → MB → LIM`), live GR/TP micro-meter, and `"Abrir Rack Master"` button.
    *   `ShowMasterModal.tsx` mounted at the root of `App.tsx` (same z-index/portal contract as `TrackTreatmentDrawer`), separating the fixed I/O header (`Nivelar Volume / LUFS` on input side, `Saída de Palco` on output side) from the 3-bay serial chain.
*   Remove the conflicting discrete `target_lufs` `<select>` in `ShowSetlistPanel.tsx` (or display the active continuous value read-only with a link to open the Mastering Rack) so only one canonical control edits `target_lufs`.

### 7. System-Wide Double-Click Numeric Entry, Undo & Shortcut Contract

*   **Complete Continuous Control Coverage:**
    *   `TrackTreatmentDrawer.tsx` & `ShowMasterPanel.tsx` → `<RotaryKnob />` (double-click on dial + readout).
    *   `StageSettingsModal.tsx:166` (`Volume Click/Regência`) → `<EditableSlider />` (with `%` parser, `Alt+Click` reset to default, and double-click typing).
    *   `TrackHeader.tsx` & `TopTransportBar.tsx`: remove `disableInlineEdit={isShow && isPlaying}` so double-click numeric entry works everywhere whenever `!stageLocked` (Decision 4).
    *   Add `frontend/src/__tests__/doubleClickControls.test.ts` statically asserting zero raw `<input type="range">` elements outside `EditableSlider.tsx`.
*   **Undo/Redo & Keyboard Contract:**
    *   Fix `App.tsx` `handleGlobalUndo` to restore `canceled.domain === "track_dsp"` snapshots (currently only `"mix"` restores).
    *   Add `skipHistory?: boolean` to `useShowMode.updateShowSettings` and wire Show Master knob/reorder gestures via `beginShowGesture` / `commitShowGesture` / `cancelShowGesture`.
    *   While either rack modal is open: allow `Space` (play/pause audition), `Ctrl/Cmd+Z` / `Ctrl/Cmd+Shift+Z` (undo/redo), and `Shift+Esc` (panic fade); block conflicting timeline/mixer single-letter shortcuts; layer `Escape` (cancel inline edit → cancel active drag → restore `compareOriginal` & close modal).

### 8. Parity & Regression Verification Strategy

*   **Contract & Build:** `python3 scripts/generate_dsp_contract.py --check` (`abi_version == 2`, 38 Track / 37 Master params) and `python3 scripts/build_dsp.py`.
*   **Rust (`cargo test --manifest-path dsp_core/Cargo.toml --release`):**
    *   Non-commuting order proofs (`[eq, comp] != [comp, eq]`, Master `[eq, mb] != [mb, eq]`, `LPF` rolloff attenuation).
    *   Invalid permutation returns `-4` without panicking or mutating active state.
    *   `has_processed == false` sample-0 impulse response check (zero startup fade dip on non-default orders).
    *   Shadow-chain equal-power crossfade continuity (bounded `max(|y[n] - y[n-1]|)`, zero silence trough on sustained sine, rapid double-swap convergence).
    *   Master constant `latency_samples` and `-1.0 dBTP` pinned limiter enforcement even in `MB → EQ` order with `+6 dB` boost.
*   **Python (`pytest`):**
    *   Legacy `EqParams` / `MasterEqParams` lossless migration, missing `insert_order` / `master_order` defaults, permutation 422 validation, `.maestroshow.zip` backup round-trip (schema versions unchanged at `5`/`1`).
    *   `compute_track_dsp_hash()` continuity for legacy default order and sensitivity for custom orders / 4-band EQ changes.
    *   **WASM vs. Native parity (`< 1e-5` max abs diff)** for non-default Track and Master orders with HPF + LPF + 4 parametric bands enabled.
*   **Frontend (`vitest run --run`, `tsc -b && vite build`):**
    *   `dspParams.test.ts`: legacy migration, `Float64Array` v2 wire layout, per-section reset preserving order (Master limiter stays enabled `-1.0 dBTP`), Simple delta preservation over customized Advanced params.
    *   `RotaryKnob.test.ts`: deadzone, incremental Shift fine-tune, PT-BR comma/unit double-click parsing, `Alt+Click` reset, keyboard ARIA, explicit `disabled` guard, `pointercancel` gesture cleanup.
    *   `doubleClickControls.test.ts`: zero raw `<input type="range">` outside `EditableSlider.tsx`.
    *   `dejargon.test.ts`: zero forbidden UI terms across all new rack components and labels.
    *   Live browser verification across `1280×720` and `1920×1080` checking layout symmetry, live reorder while playing, double-click typing, section reset, `Comparar original` Escape restore, and Show Mode `stageLocked` blocking.

## Alternatives Considered

### Alternative A: Single-Instance ~12 ms Micro Fade-Out/Swap/Fade-In
*   **Pros:** 1× CPU cost during transitions, zero extra pre-allocated DSP state, no momentary phase comb-filtering between nonlinear or LR4 stages.
*   **Cons:** Produces a brief ~12 ms energy dip on sustained notes (pads, bass) when reordering inserts live.
*   **Reason for Rejection:** Rejected by author: selected pre-allocated shadow-chain equal-power crossfade (~12 ms cosine/sine) to preserve continuous perceived loudness during live insert reordering.

### Alternative B: Separate FFI Functions (`maestro_strip_set_order`)
*   **Pros:** Keeps `strip_params` and `master_params` arrays shorter and separates order changes from parameter updates.
*   **Cons:** Requires changing `lib.rs` exports, `dsp_native.py` `ctypes` signatures, both AudioWorklet message protocols, and `MultitrackAudioEngine.ts`.
*   **Reason for Rejection:** Rejected by engineering minimalism: appending flat order slots directly to `dsp_contract.json` (`abi_version: 2`) fits inside the existing 64-slot pre-allocated worklet parameter buffer with zero new FFI symbols.

### Alternative C: Keeping 3-Band Fixed-Shelf EQ + Tilt
*   **Pros:** Preserves existing `abi_version: 1` contract and avoids EQ migration logic.
*   **Cons:** Lacks an LPF and leaves only 1 sweepable mid band on Track EQ and zero parametric bands on Master EQ.
*   **Reason for Rejection:** Rejected by author: required HPF + LPF + 4 parametric bands in Advanced mode and 4 fixed wide-Q gain knobs in Simple mode across Track and Master.

### Alternative D: Restricting Insert Reordering to Advanced Mode Only
*   **Pros:** Avoids splitting the Show Master Simple card (`Proteção do Show`) into separate Multibanda and pinned Limiter bays.
*   **Cons:** Hides signal-flow order and prevents Simple-mode musicians from dragging modules.
*   **Reason for Rejection:** Rejected by author: explicitly required drag-and-drop insert reordering in both Simple and Advanced modes across both Track and Master.

### Alternative E: Allowing Optional Off-Toggle on Master Pinned Limiter
*   **Pros:** Permits auditioning Master EQ/Multiband without brickwall limiting.
*   **Cons:** In `MB → EQ` order, EQ boosts up to `+6 dB` can clip the live PA output if the limiter is left off.
*   **Reason for Rejection:** Rejected by author: `Proteção Final (Limiter)` stays always active whenever `Master do Show` is enabled.

### Alternative F: Snapping Simple Mode Edits Back to Fixed Wide-Q Curves
*   **Pros:** Every Simple knob position corresponds strictly to one fixed EQ/dynamics curve.
*   **Cons:** Touching a Simple knob silently overwrites surgical `Freq`/`Q` or dynamics sub-parameters set in Advanced mode.
*   **Reason for Rejection:** Rejected by author: preserve custom Advanced `Freq`/`Q` and sub-parameters when editing Simple macros (gain-only / anchor-delta adjustments with an amber `"Personalizado"` LED).

### Alternative G: Bumping `ProjectMap.schema_version` / `ShowPlan.schema_version`
*   **Pros:** Signals format change explicitly via version integers.
*   **Cons:** Breaks `.maestroshow.zip` backup import compatibility against `show_backup.py`'s ceilings (`MAX_PROJECT_SCHEMA_VERSION = 5`, `MAX_SHOW_SCHEMA_VERSION = 1`).
*   **Reason for Rejection:** Additive optional fields with Pydantic `mode="before"` legacy EQ migrators preserve full backup portability and rollback safety.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Audio-Thread Determinism & CPU Budget:** Zero heap allocations inside `ChannelStripCore::process()`, `MasterBusCore::process()`, and `set_params()`. Both `shadow_chain` and `shadow_front` are pre-allocated in `new()`. Steady-state cost stays 1× (only the reordered strip/master runs 2× for 12 ms during an active crossfade).
*   **Latency & True-Peak Safety:** `MasterBusCore::latency_samples()` remains strictly constant (`round(sr * 0.003)`) across every reorder transition so `IntegerDelayWorklet` on the guide bus stays sample-aligned. Pinned true-peak limiting stays engaged whenever Master is enabled.
*   **Backward Compatibility & Rollback:** `ProjectMap.schema_version == 5` and `ShowPlan.schema_version == 1` remain untouched. Legacy projects/shows deserialize losslessly. Untouched legacy projects keep `compute_track_dsp_hash()` continuity by omitting canonical default `insert_order`.
*   **Rendering & Stage Legibility:** Zero external image/font/DnD/knob dependencies. Metallic faceplate textures use static CSS gradients (no animated `feTurbulence`). Live 15 Hz GR/TP meter updates execute in memoized leaf components so knob dragging stays at 60 fps.
*   **Accessibility & De-Jargonization:** Every `RotaryKnob` exposes `role="slider"`, `aria-value*`, keyboard stepping, and explicit `disabled` gating; every reorderable module pairs header drag handles with `←` / `→` buttons and `aria-live="polite"` announcements; zero `FORBIDDEN_UI_TERMS` violations.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Phase 1 — DSP Contract v2, Codegen & Rust Core (`dsp_core`)

1.  **`engine/maestro_engine/dsp_contract.json`** (modify)
    *   Bump `abi_version` from `1` to `2`.
    *   Expand `strip_params` to 38 entries: add `EQ_LPF_HZ`, replace `EQ_LOW_DB`/`EQ_MID_*`/`EQ_HIGH_DB` with `EQ_B1..B4_{HZ,DB,Q}`, and append `ORDER_SLOT_0..3` (defaults `[0, 1, 2, 3]`).
    *   Expand `master_params` to 37 entries: replace `EQ_LOW_CUT_HZ`/`EQ_TILT_DB`/`EQ_LOW_DB`/`EQ_HIGH_DB` with `EQ_HPF_HZ`, `EQ_LPF_HZ`, `EQ_B1..B4_{HZ,DB,Q}`, and append `CHAIN_ORDER` (default `0.0`).
2.  **`scripts/generate_dsp_contract.py`** (run; modify only if needed for new bounds/defaults export)
    *   Regenerate `dsp_core/src/contract.rs`, `engine/maestro_engine/dsp_contract_gen.py`, and `frontend/src/generated/dspContract.ts`.
3.  **`dsp_core/src/channel_strip.rs`** (modify)
    *   Replace 4-biquad EQ with 6 stereo `Biquad64` pairs (`eq_hpf`, `eq_lpf`, `eq_b1..eq_b4`), reusing `Biquad64::set_lpf`.
    *   Extract `StripChainState` holding all DSP stage state plus `order: [u8; 4]`; move `gate_rms_sq` updates inside the Gate dispatch branch.
    *   Add strict bijection validation (`bitmask == 0b1111`, returning `-4` on invalid permutation) in `set_params()`.
    *   Add `has_processed: bool` (sample-0 offline fast path), pre-allocated `shadow_chain: Box<StripChainState>`, `xfading`, `xfade_pos`, `xfade_len` (~12 ms), and `pending_order` supporting rapid double-swaps via cosine/sine equal-power crossfade.
4.  **`dsp_core/src/master_bus.rs`** (modify)
    *   Replace tilt/shelves EQ with 6 stereo `Biquad64` pairs (`eq_hpf`, `eq_lpf`, `eq_b1..eq_b4`).
    *   Split mutable state into `MasterFrontState` (`eq`, `xover_l/r`, `band_states[0..3]`, `order: u8`) and the pinned output true-peak limiter stage (`delay_l/r`, monotonic deque, `tp_hist_l/r`, `lim_gain`).
    *   Add pre-allocated `shadow_front: Box<MasterFrontState>` and 12 ms equal-power crossfade strictly before the pinned limiter; keep `latency_samples()` constant and force limiter active whenever `ENABLED > 0.5`.
5.  **`dsp_core/tests/parity_tests.rs`** (modify)
    *   Add tests for: non-commuting Track/Master orders, `LPF` attenuation, invalid permutation `-4` return, sample-0 impulse response (zero startup dip on non-default orders), shadow-chain equal-power continuity + rapid double-swap convergence, and Master constant latency + `-1.0 dBTP` enforcement in `MB → EQ` order with `+6 dB` boost.
6.  **`scripts/build_dsp.py`** (run)
    *   Rebuild `frontend/public/wasm/dsp_core.wasm`, `frontend/dist/wasm/dsp_core.wasm`, and `engine/maestro_engine/_native/linux-x86_64/libdsp_core.so`.

### Phase 2 — Python Models, Migration, Telemetry & Export Parity

7.  **`engine/maestro_engine/dsp_models.py`** (modify)
    *   Add `EqBandParams`, upgrade `EqParams` and `MasterEqParams` to `hpf_hz`, `lpf_hz`, and 4 `bands` with `@model_validator(mode="before")` lossless legacy migration.
    *   Add optional defaulted `insert_order` (Track) and `master_order` (Master) with strict permutation validators (HTTP 422 on invalid input).
    *   Update `to_strip_param_array()` / `to_master_param_array()` to emit v2 38/37-slot arrays (forcing `LIMITER_ENABLED = 1.0` when Master is enabled).
    *   Update `compute_track_dsp_hash()` to omit `insert_order` when equal to canonical default `["polish", "eq", "gate", "comp"]` while hashing custom orders and 4-band EQ distinctly.
8.  **`engine/maestro_engine/server.py`** (modify)
    *   Ensure `_schedule_processed_loudness_refresh` logs native DSP errors and clears `processed_loudness_dirty` with error telemetry instead of stalling forever on `"Atualizando..."`.
9.  **`engine/tests/test_dsp_export_parity.py`** (modify)
    *   Add legacy `EqParams` / `MasterEqParams` migration tests, missing `insert_order` / `master_order` tests, HTTP 422 permutation rejection tests, `.maestroshow.zip` round-trip check (schema versions `5`/`1`), `compute_track_dsp_hash()` continuity/sensitivity checks, and WASM-vs-native parity (`< 1e-5` max abs diff) for custom Track and Master orders with `HPF + LPF + 4 bands`.

### Phase 3 — AudioWorklets & Engine Observability

10. **`frontend/src/audio/channelStripWorklet.ts`** & **`frontend/src/audio/masterBusWorklet.ts`** (modify)
    *   Size parameter allocation defensively to `Math.max(64, arr.length) * 8`.
    *   Inspect return code from `maestro_strip_set_params()` / `maestro_master_set_params()` and post `{ type: "error", code, message }` on non-zero return.
11. **`frontend/src/audio/MultitrackAudioEngine.ts`** (modify)
    *   Log and surface worklet `"error"` messages via an optional diagnostic callback instead of silently discarding them; keep `IntegerDelayWorklet` alignment untouched.

### Phase 4 — Shared Analog Rack UI, 4-Band EQ & System-Wide Double-Click Entry

12. **`frontend/src/types.ts`** (modify)
    *   Add `TrackInsertId`, `MasterInsertId`, `EqBandSettings`, update `EqSettings` / `MasterEqSettings` (with optional legacy fields accepted only by hydrators), and add `insert_order` / `master_order` on `TrackDspSettings` / `MasterChainSettings`.
13. **`frontend/src/utils/dspParams.ts`** (modify)
    *   Implement `normalizeTrackDsp()`, `normalizeMasterChain()`, lossless legacy EQ migration mirrors, `trackDspToFloat64Array()` (38 slots), `masterChainToFloat64Array()` (37 slots), `resetTrackDspSection()`, `resetMasterChainSection()` (keeping Master Limiter enabled at `-1.0 dBTP`), `deriveSimpleMasterValues()`, `isTrackSectionCustomized()`, and Simple-mode gain-only / pointerdown-anchored delta helpers preserving custom Advanced `Freq`/`Q`/dynamics.
14. **`frontend/src/styles/analog-rack.css`** (create)
    *   Dedicated hardware stylesheet defining `--rack-*` tokens, static brushed-metal CSS gradients, recessed module bays, corner rack screws, status/reduction/custom LEDs, 2-tier responsive single-row desktop layout (`1280–1439 px` compact / `>= 1440 px` standard), drop-slot highlights, pinned riveted limiter styling, and modal viewport bounds (`max-height: min(88vh, 780px)`).
15. **`frontend/src/components/rack/RotaryKnob.tsx`** (create)
    *   Zero-dependency SVG 270° rotary knob with `setPointerCapture`, `4 px` deadzone, incremental `deltaY` + `Shift` fine-tune (`0.15×`), linear/log scaling, bipolar arc mode, `Alt+Click` reset, double-click inline numeric entry on both knob and value readout (PT-BR comma `,` + unit stripping), `role="slider"` keyboard controls, explicit `disabled` guard, and `onGestureStart`/`onGestureEnd`/`onGestureCancel` lifecycle.
16. **`frontend/src/components/rack/RackMeters.tsx`** (create)
    *   Memoized leaf components (`RackGrMeter`, `RackTruePeakMeter`) polling at 15 Hz without re-rendering parent knobs or interrupting drags.
17. **`frontend/src/components/rack/AnalogRackModal.tsx`** (create)
    *   Shared centered modal shell with brushed chassis, sticky header (Simple/Advanced toggle, `Comparar original` with guaranteed unmount/`Escape` revert, `"Ordem padrão"`, global `Ligado`/`Desligado`, close button, read-only banner when locked), and sticky interaction hint footer.
18. **`frontend/src/components/rack/InsertRackChain.tsx`** & **`RackModuleBay.tsx`** (create)
    *   Single-row serial insert container with explicit directional arrows (`Entrada → ... → Saída`), dedicated header grip handles (`⋮⋮`) isolated from knob pointer events, pointer drag-and-drop committing on drop only, accessible `←` / `→` buttons with `aria-live="polite"`, per-section `"Zerar"` reset button separate from power LED switch, amber `"Personalizado"` LED, and `pinnedLast` riveted slot support.
19. **`frontend/src/components/TrackTreatmentDrawer.tsx`** (refactor)
    *   Reimplement on `AnalogRackModal` + `InsertRackChain` + `RotaryKnob` with 4 reorderable bays (`Polimento`, `Timbre (EQ)` with HPF+LPF+4 bands, `Limpeza (Gate)`, `Dinâmica (Comp)`), per-section reset, `"Ordem padrão"`, and full gesture/undo + `compareOriginal` unmount cleanup.
20. **`frontend/src/components/ShowMasterModal.tsx`** & **`ShowMasterLauncher.tsx`** (create; replace inline accordion in `ShowMasterPanel.tsx`)
    *   Compact sidebar launcher card (`ShowMasterLauncher`) in `ShowSetlistPanel.tsx` displaying active LED, quick toggle, mini chain order (`EQ → MB → LIM`), and live GR/TP micro-meter.
    *   Centered root-mounted `ShowMasterModal` in `App.tsx` with fixed I/O header (`Nivelar Volume / LUFS` on input, `Saída de Palco` on output), 2 reorderable bays (`EQ Master` with HPF+LPF+4 bands ↔ `Multibanda`), and riveted always-on `Proteção Final (Limiter)` exposing `outputTpDbtp`, plus `Comparar original` parity.
21. **`frontend/src/components/ShowSetlistPanel.tsx`** (modify)
    *   Mount `ShowMasterLauncher`, pass `onOpenMasterRack`, and remove/consolidate the duplicate discrete `target_lufs` `<select>`.
22. **`frontend/src/components/EditableSlider.tsx`** (modify)
    *   Extract shared PT-BR unit/comma parsing helper used by both `EditableSlider` and `RotaryKnob`.
23. **`frontend/src/components/StageSettingsModal.tsx`** (modify)
    *   Replace raw `<input id="range-guide-volume" type="range">` (`L166`) with `<EditableSlider>` (`%` parser, `Alt+Click` reset, double-click numeric typing).
24. **`frontend/src/components/TrackHeader.tsx`** & **`frontend/src/components/TopTransportBar.tsx`** (modify)
    *   Remove `disableInlineEdit={isShow && isPlaying}` so double-click numeric entry stays enabled everywhere whenever `!stageLocked`.
25. **`frontend/src/hooks/useShowMode.ts`** (modify)
    *   Add `skipHistory?: boolean` to `updateShowSettings` for clean Show Master drag gestures.
26. **`frontend/src/App.tsx`** (modify)
    *   Mount `ShowMasterModal` at root modal layer; fix `handleGlobalUndo` to restore `canceled.domain === "track_dsp"` snapshots; wire Show Master gesture callbacks; guard single-letter shortcuts while either rack modal is open (keeping `Space`, `Ctrl/Cmd+Z/Y`, `Shift+Esc`); implement layered `Escape` handling; keep deferred `PUT /dsp` flush intact.

### Phase 5 — Automated Tests & Live Verification

27. **`frontend/src/utils/__tests__/dspParams.test.ts`** (create)
    *   Verify legacy migration, v2 38/37-slot wire serialization, per-section reset preserving order (and Master Limiter remaining enabled at `-1.0 dBTP`), and Simple-mode delta preservation over customized Advanced settings.
28. **`frontend/src/components/rack/__tests__/RotaryKnob.test.ts`** (create)
    *   Verify deadzone, incremental `Shift` fine-tune, PT-BR comma/unit double-click parsing, `Alt+Click` reset, keyboard ARIA, explicit `disabled` gating, and `pointercancel` gesture cleanup.
29. **`frontend/src/__tests__/doubleClickControls.test.ts`** (create)
    *   Statically assert zero raw `<input type="range">` elements outside `EditableSlider.tsx`.
30. **Existing tests & browser verification**
    *   Run `python3 scripts/generate_dsp_contract.py --check`, `cargo test --manifest-path dsp_core/Cargo.toml --release`, `pytest engine/tests/test_dsp_export_parity.py test_loudness.py test_shows.py test_show_backup.py test_exporter.py`, `npm --prefix frontend run test -- --run` (incl. `dejargon.test.ts`), and `npm --prefix frontend run build`.
    *   Verify live in browser at `1280×720` and `1920×1080` across Studio and Show modes.

--------------------------------------------------------------------------------

## Addendum — ABI v3 Filter Types/Slopes, Vertical 19" Stack & Distressed Vintage Hardware UI

*   **Vertical 19" Rack Stack:** Replaced horizontal columns in `InsertRackChain` / `RackModuleBay` with a vertical top-to-bottom stack (`IN ↓ Unit 1 ↓ Unit 2 ↓ ... ↓ OUT`), vertical pointer drag-and-drop (`clientY`), `↑` / `↓` reorder buttons, and 19" rackmount ears with oval slots and tarnished flathead bolts per unit.
*   **Equalizer Filter Slopes & Band Types (`abi_version: 3`):**
    *   `strip_params`: `44` params; `master_params`: `43` params (appended `EQ_HPF_SLOPE`, `EQ_LPF_SLOPE`, `EQ_B1_TYPE..EQ_B4_TYPE`).
    *   HPF & LPF use 2 cascaded `Biquad64` stages per channel supporting `6 dB` (1st-order), `12 dB` (2nd-order Butterworth, default), `LR 12` (Q=0.5), `18 dB` (3rd-order Butterworth), `24 dB` (4th-order Butterworth), and `LR 24` (4th-order Linkwitz-Riley).
    *   Parametric bands support `Bell` (default), `Low Shelf` (Q-aware RBJ), `High Shelf` (Q-aware RBJ), and `Notch` (active regardless of `gain_db`; `Gain` knob dimmed/disabled in UI while `Notch` is selected).
    *   Additive optional fields preserve `ProjectMap.schema_version == 5`, `ShowPlan.schema_version == 1`, and lossless legacy deserialization.
*   **Labels & Vintage Distressed Aesthetic:**
    *   Module renamed from `"Timbre (EQ)"` to `"Equalizador"` (`"Equalizador Master"` on Master); compressor `"Travar pico"` renamed to `"Limiter"`.
    *   Rack-internal knob and meter labels use concise English studio-hardware terminology (`Amount`, `Room`, `HPF`, `LPF`, `Low`, `Low-Mid`, `High-Mid`, `High`, `Gain`, `Freq`, `Q`, `Clean`, `Threshold`, `Range`, `Attack`, `Hold`, `Release`, `Ratio`, `Makeup`, `Limiter`, `Target`, `Max Boost`, `Low Xover`, `High Xover`, `Low Thresh`, `Mid Thresh`, `High Thresh`, `Ceiling`, `Open`/`Closed`, `GR`, `Output`), passing `dejargon.test.ts`.
    *   Rustic, aged, worn analog hardware CSS + static inline SVG grit/scratch textures, distinct weathered faceplate tones per module, engraved 11-tick Bakelite rotary knobs with unique SVG gradient IDs, incandescent glass-jewel pilot lamps, and warm amber/vermilion vintage meters (zero external assets).
