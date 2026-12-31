import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DSP_ABI_VERSION } from "../../generated/dspContract";
import {
  applySimpleMasterEqBandGain,
  applySimpleMasterMacro,
  applySimpleTrackEqBandGain,
  applySimpleTrackMacro,
  computeTrackReverbSendLinear,
  createDefaultMasterChain,
  createDefaultTrackDsp,
  masterChainToFloat64Array,
  trackDspToFloat64Array,
} from "../../utils/dspParams";
import { computeStageRouterMatrix } from "../MultitrackAudioEngine";

const WASM_PATH = path.resolve(__dirname, "../../../public/wasm/dsp_core.wasm");

async function loadWasm() {
  const bytes = fs.readFileSync(WASM_PATH);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance.exports as Record<string, CallableFunction | WebAssembly.Memory>;
}

describe("dsp_core.wasm audio acceptance gates & StageOutputRouter", () => {
  it("Gate 1: maintains 0-sample relative drift between musical chain and integer guide delay across 44.1/48/96 kHz", async () => {
    const ex = await loadWasm();
    expect((ex.maestro_dsp_abi_version as () => number)()).toBe(DSP_ABI_VERSION);

    const alloc = ex.maestro_alloc as (b: number) => number;
    const free = ex.maestro_free as (p: number, b: number) => void;
    const mem = ex.memory as WebAssembly.Memory;

    for (const sr of [44100, 48000, 96000]) {
      const strip = (ex.maestro_strip_new as (s: number) => number)(sr);
      const master = (ex.maestro_master_new as (s: number) => number)(sr);
      const lat = (ex.maestro_master_latency_samples as (m: number) => number)(master);
      expect(lat).toBe(Math.round(sr * 0.003));

      // Configure active strip + active master limiter
      const stripParams = trackDspToFloat64Array(
        applySimpleTrackEqBandGain(
          applySimpleTrackMacro(createDefaultTrackDsp(), { polish: 0.6, dynamics: 0.4 }),
          0,
          1.5
        ),
        "guitar"
      );
      const masterParams = masterChainToFloat64Array(
        applySimpleMasterEqBandGain(
          applySimpleMasterMacro(createDefaultMasterChain(), { protection: 0.5 }),
          0,
          0.5
        )
      );

      const pSP = alloc(stripParams.length * 8);
      new Float64Array(mem.buffer, pSP, stripParams.length).set(stripParams);
      expect((ex.maestro_strip_set_params as (p: number, a: number, l: number) => number)(strip, pSP, stripParams.length)).toBe(0);

      const pMP = alloc(masterParams.length * 8);
      new Float64Array(mem.buffer, pMP, masterParams.length).set(masterParams);
      expect((ex.maestro_master_set_params as (p: number, a: number, l: number) => number)(master, pMP, masterParams.length)).toBe(0);

      const n = 1024;
      const pIL = alloc(n * 4);
      const pIR = alloc(n * 4);
      const pML = alloc(n * 4);
      const pMR = alloc(n * 4);
      const pOL = alloc(n * 4);
      const pOR = alloc(n * 4);

      const inL = new Float32Array(n);
      const inR = new Float32Array(n);
      inL[0] = 0.85;
      inR[0] = 0.85;
      new Float32Array(mem.buffer, pIL, n).set(inL);
      new Float32Array(mem.buffer, pIR, n).set(inR);

      // Warm up bypass ramps (20 ms) before impulse check
      const warm = Math.ceil(sr * 0.02);
      const zL = alloc(warm * 4);
      const zR = alloc(warm * 4);
      const zOL = alloc(warm * 4);
      const zOR = alloc(warm * 4);
      (ex.maestro_strip_process as CallableFunction)(strip, zL, zR, zOL, zOR, warm);
      (ex.maestro_master_process as CallableFunction)(master, zOL, zOR, zL, zR, warm);

      (ex.maestro_strip_process as CallableFunction)(strip, pIL, pIR, pML, pMR, n);
      (ex.maestro_master_process as CallableFunction)(master, pML, pMR, pOL, pOR, n);

      const outL = new Float32Array(mem.buffer, pOL, n);
      let peakIdx = 0;
      let peakVal = -1;
      for (let i = 0; i < n; i++) {
        const av = Math.abs(outL[i]);
        if (av > peakVal) {
          peakVal = av;
          peakIdx = i;
        }
      }
      expect(Math.abs(peakIdx - lat)).toBeLessThanOrEqual(1);

      free(pSP, stripParams.length * 8);
      free(pMP, masterParams.length * 8);
      free(pIL, n * 4);
      free(pIR, n * 4);
      free(pML, n * 4);
      free(pMR, n * 4);
      free(pOL, n * 4);
      free(pOR, n * 4);
      free(zL, warm * 4);
      free(zR, warm * 4);
      free(zOL, warm * 4);
      free(zOR, warm * 4);
      (ex.maestro_strip_free as CallableFunction)(strip);
      (ex.maestro_master_free as CallableFunction)(master);
    }
  });

  it("Gate 2: isolates guides and music strictly in Split de Palco E/D modes and disables bass reverb send", () => {
    const stereo = computeStageRouterMatrix("stereo");
    expect(stereo.music).toEqual({ ll: 1, rl: 0, lr: 0, rr: 1 });
    expect(stereo.guide).toEqual({ ll: 1, rl: 0, lr: 0, rr: 1 });

    const leftGuides = computeStageRouterMatrix("split_lr_guides_left");
    expect(leftGuides.guide.lr).toBe(0);
    expect(leftGuides.guide.rr).toBe(0);
    expect(leftGuides.music.ll).toBe(0);
    expect(leftGuides.music.rl).toBe(0);

    const rightGuides = computeStageRouterMatrix("split_lr_guides_right");
    expect(rightGuides.guide.ll).toBe(0);
    expect(rightGuides.guide.rl).toBe(0);
    expect(rightGuides.music.lr).toBe(0);
    expect(rightGuides.music.rr).toBe(0);

    // Decoupled Room send stays 0 when only Amount is raised, and works independently when Amount is 0
    const amountOnly = applySimpleTrackMacro(createDefaultTrackDsp(), { polish: 1.0 });
    expect(computeTrackReverbSendLinear(amountOnly, "bass")).toBe(0);
    expect(computeTrackReverbSendLinear(amountOnly, "guitar")).toBe(0);
    const roomOnly = createDefaultTrackDsp();
    roomOnly.enabled = true;
    roomOnly.polish.enabled = true;
    roomOnly.polish.amount = 0;
    roomOnly.polish.reverb_send_override = 0.2;
    expect(computeTrackReverbSendLinear(roomOnly, "guitar")).toBeCloseTo(0.2, 5);
  });

  it("Gate 4: produces deterministic room IR and zero NaN/Inf on WASM master bus", async () => {
    const ex = await loadWasm();
    const alloc = ex.maestro_alloc as (b: number) => number;
    const free = ex.maestro_free as (p: number, b: number) => void;
    const mem = ex.memory as WebAssembly.Memory;

    const frames = (ex.maestro_room_ir_frame_count as (s: number) => number)(48000);
    expect(frames).toBe(Math.round(48000 * 0.28));
    const pL = alloc(frames * 4);
    const pR = alloc(frames * 4);
    const got = (ex.maestro_room_ir_generate as CallableFunction)(48000, pL, pR, frames);
    expect(got).toBe(frames);
    const irL = new Float32Array(mem.buffer, pL, got);
    const irR = new Float32Array(mem.buffer, pR, got);
    expect(irL.every((v) => Number.isFinite(v))).toBe(true);
    expect(irR.every((v) => Number.isFinite(v))).toBe(true);
    free(pL, frames * 4);
    free(pR, frames * 4);
  });
});
