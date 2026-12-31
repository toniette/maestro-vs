import { describe, expect, it } from "vitest";
import { DSP_ABI_VERSION, MASTER_PARAM_COUNT, STRIP_PARAM_COUNT } from "../../generated/dspContract";
import { CHANNEL_STRIP_WORKLET_SOURCE } from "../channelStripWorklet";
import { INTEGER_DELAY_WORKLET_SOURCE } from "../integerDelayWorklet";
import { MASTER_BUS_WORKLET_SOURCE } from "../masterBusWorklet";
import { METER_WORKLET_SOURCE } from "../meterWorklet";

interface FakePort {
  onmessage: ((e: { data: unknown }) => void) | null;
  posted: unknown[];
  postMessage: (msg: unknown) => void;
}

interface WorkletInstance {
  port: FakePort;
  process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
  [key: string]: unknown;
}

function loadProcessorClass(
  source: string,
  sampleRate = 48000
): new (options?: { processorOptions?: Record<string, unknown> }) => WorkletInstance {
  let registered: (new (options?: { processorOptions?: Record<string, unknown> }) => WorkletInstance) | null = null;

  class FakeAudioWorkletProcessor {
    port: FakePort = {
      onmessage: null,
      posted: [],
      postMessage(msg: unknown) {
        this.posted.push(msg);
      },
    };
  }

  const registerProcessor = (
    _name: string,
    ctor: new (options?: { processorOptions?: Record<string, unknown> }) => WorkletInstance
  ) => {
    registered = ctor;
  };

  const fn = new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", source);
  fn(FakeAudioWorkletProcessor, registerProcessor, sampleRate);
  if (!registered) throw new Error("Processor was not registered");
  return registered;
}

describe("AudioWorklet processors safety, lifecycle & memory hygiene", () => {
  it("IntegerDelayWorklet handles 0-length input without NaN, supports set-delay and dispose", () => {
    const DelayCtor = loadProcessorClass(INTEGER_DELAY_WORKLET_SOURCE, 48000);
    const proc = new DelayCtor({ processorOptions: { delaySamples: 4, clamp: true, ceiling: 0.995 } });

    const outL = new Float32Array(128);
    const outR = new Float32Array(128);

    // 0-length upstream buffers (idle Chromium AudioWorklet behavior) must NOT inject NaN
    expect(proc.process([[new Float32Array(0), new Float32Array(0)]], [[outL, outR]])).toBe(true);
    expect(outL.every((v) => Number.isFinite(v) && v === 0)).toBe(true);
    expect(outR.every((v) => Number.isFinite(v) && v === 0)).toBe(true);

    // Short mismatched R channel falls back safely to L and preserves exact delay
    const inL = new Float32Array(16);
    inL[0] = 0.5;
    inL[1] = 2.0; // should clamp to ceiling 0.995
    const oL = new Float32Array(16);
    const oR = new Float32Array(16);
    expect(proc.process([[inL, new Float32Array(0)]], [[oL, oR]])).toBe(true);
    expect(oL.every((v) => Number.isFinite(v))).toBe(true);
    expect(oL[4]).toBeCloseTo(0.5, 6);
    expect(oL[5]).toBeCloseTo(0.995, 6);
    expect(oR[4]).toBeCloseTo(0.5, 6);

    // set-delay resizes ring buffer cleanly and resets phase
    proc.port.onmessage?.({ data: { type: "set-delay", delaySamples: 6 } });
    const in2 = new Float32Array(16);
    in2[0] = 0.25;
    const o2L = new Float32Array(16);
    const o2R = new Float32Array(16);
    expect(proc.process([[in2, in2]], [[o2L, o2R]])).toBe(true);
    expect(o2L[5]).toBe(0);
    expect(o2L[6]).toBeCloseTo(0.25, 6);

    // dispose returns false from process() so audio thread reaps processor
    proc.port.onmessage?.({ data: { type: "dispose" } });
    expect(proc.process([[in2, in2]], [[o2L, o2R]])).toBe(false);
  });

  it("MasterBusWorklet & ChannelStripWorklet preallocate >= 65 params, free on realloc & dispose, cache views, and gate meters", async () => {
    const MasterCtor = loadProcessorClass(MASTER_BUS_WORKLET_SOURCE, 48000);
    const StripCtor = loadProcessorClass(CHANNEL_STRIP_WORKLET_SOURCE, 48000);

    const makeMockWasm = () => {
      const memory = new WebAssembly.Memory({ initial: 4 });
      let nextPtr = 64;
      const allocs = new Map<number, number>();
      const freed: Array<{ ptr: number; bytes: number }> = [];
      let stripFreed = 0;
      let masterFreed = 0;
      const exportsObj = {
        memory,
        maestro_dsp_abi_version: () => DSP_ABI_VERSION,
        maestro_alloc: (bytes: number) => {
          const p = (nextPtr + 7) & ~7;
          nextPtr = p + bytes;
          allocs.set(p, bytes);
          return p;
        },
        maestro_free: (ptr: number, bytes: number) => {
          freed.push({ ptr, bytes });
          allocs.delete(ptr);
        },
        maestro_master_new: () => 101,
        maestro_master_free: () => {
          masterFreed += 1;
        },
        maestro_master_latency_samples: () => 144,
        maestro_master_set_params: () => 0,
        maestro_master_reset: () => {},
        maestro_master_process: (_ptr: number, pIL: number, pIR: number, pOL: number, pOR: number, frames: number) => {
          new Float32Array(memory.buffer, pOL, frames).set(new Float32Array(memory.buffer, pIL, frames));
          new Float32Array(memory.buffer, pOR, frames).set(new Float32Array(memory.buffer, pIR, frames));
        },
        maestro_master_get_meters: (_ptr: number, pM: number) => {
          new Float32Array(memory.buffer, pM, 6).set([-1, -2, -3, -4, -5, -6]);
        },
        maestro_strip_new: () => 202,
        maestro_strip_free: () => {
          stripFreed += 1;
        },
        maestro_strip_set_params: () => 0,
        maestro_strip_reset: () => {},
        maestro_strip_process: (_ptr: number, pIL: number, pIR: number, pOL: number, pOR: number, frames: number) => {
          new Float32Array(memory.buffer, pOL, frames).set(new Float32Array(memory.buffer, pIL, frames));
          new Float32Array(memory.buffer, pOR, frames).set(new Float32Array(memory.buffer, pIR, frames));
        },
        maestro_strip_get_meters: (_ptr: number, pM: number) => {
          new Float32Array(memory.buffer, pM, 4).set([1, 0, -2, 0.1]);
        },
      };
      return {
        exportsObj,
        allocs,
        freed,
        getStripFreed: () => stripFreed,
        getMasterFreed: () => masterFreed,
      };
    };

    const origInstantiate = WebAssembly.instantiate;
    const masterMock = makeMockWasm();
    const stripMock = makeMockWasm();
    let currentMock = masterMock;

    // @ts-expect-error test mock override
    WebAssembly.instantiate = async () => ({ instance: { exports: currentMock.exportsObj } });

    try {
      // 1) MasterBusWorklet
      const master = new MasterCtor();
      master.port.onmessage?.({ data: { type: "init-wasm", wasmBytes: new ArrayBuffer(8), abiVersion: DSP_ABI_VERSION } });
      await Promise.resolve();
      await Promise.resolve();

      expect(master.paramCap).toBeGreaterThanOrEqual(MASTER_PARAM_COUNT);
      expect(master.port.posted.some((m) => (m as { type?: string }).type === "ready")).toBe(true);

      // Flushing 65 ABI v8 params must NOT trigger realloc or leak
      master.port.onmessage?.({ data: { type: "set-params", params: new Float64Array(MASTER_PARAM_COUNT) } });
      expect(masterMock.freed.length).toBe(0);

      // Flushing > paramCap frees old buffer before reallocating
      master.port.onmessage?.({ data: { type: "set-params", params: new Float64Array(200) } });
      expect(masterMock.freed.length).toBe(1);
      expect(masterMock.freed[0].bytes).toBe(128 * 8);

      // Audio process caches Float32Array views across blocks and respects set-meters-active
      const inL = new Float32Array(128).fill(0.25);
      const inR = new Float32Array(128).fill(-0.25);
      const outL = new Float32Array(128);
      const outR = new Float32Array(128);

      master.port.onmessage?.({ data: { type: "set-meters-active", active: false } });
      const postedBefore = master.port.posted.length;
      for (let i = 0; i < 20; i++) {
        expect(master.process([[inL, inR]], [[outL, outR]])).toBe(true);
      }
      expect(outL[0]).toBeCloseTo(0.25, 6);
      expect(master.port.posted.length).toBe(postedBefore); // gated off!
      const cachedView = master._vIL;
      master.process([[inL, inR]], [[outL, outR]]);
      expect(master._vIL).toBe(cachedView); // reused cached view

      master.port.onmessage?.({ data: { type: "set-meters-active", active: true } });
      for (let i = 0; i < 20; i++) {
        master.process([[inL, inR]], [[outL, outR]]);
      }
      expect(master.port.posted.some((m) => (m as { type?: string }).type === "meters")).toBe(true);

      // Dispose frees every live WASM allocation and returns false from process()
      master.port.onmessage?.({ data: { type: "dispose" } });
      expect(masterMock.allocs.size).toBe(0);
      expect(masterMock.getMasterFreed()).toBe(1);
      expect(master.process([[inL, inR]], [[outL, outR]])).toBe(false);

      // 2) ChannelStripWorklet
      currentMock = stripMock;
      const strip = new StripCtor();
      strip.port.onmessage?.({ data: { type: "init-wasm", wasmBytes: new ArrayBuffer(8), abiVersion: DSP_ABI_VERSION } });
      await Promise.resolve();
      await Promise.resolve();
      expect(strip.paramCap).toBeGreaterThanOrEqual(STRIP_PARAM_COUNT);
      strip.port.onmessage?.({ data: { type: "set-params", params: new Float64Array(200) } });
      expect(stripMock.freed.length).toBe(1);
      strip.port.onmessage?.({ data: { type: "dispose" } });
      expect(stripMock.allocs.size).toBe(0);
      expect(stripMock.getStripFreed()).toBe(1);
      expect(strip.process([[inL, inR]], [[outL, outR]])).toBe(false);
    } finally {
      WebAssembly.instantiate = origInstantiate;
    }
  });

  it("MeterWorklet suppresses repeated silent posts and returns false after dispose", () => {
    const MeterCtor = loadProcessorClass(METER_WORKLET_SOURCE, 48000);
    const proc = new MeterCtor();
    const silent = new Float32Array(128);
    const loud = new Float32Array(128).fill(0.5);

    // Many blocks of silence (35 = 5 full 7-block intervals) should only emit ONE initial zero reading
    for (let i = 0; i < 35; i++) {
      expect(proc.process([[silent, silent]], [])).toBe(true);
    }
    expect(proc.port.posted.length).toBe(1);
    expect((proc.port.posted[0] as { peakL: number }).peakL).toBe(0);

    // Non-zero signal resumes posting (7 blocks * 128 = 896 >= 800 -> exact boundary, 0 leftover samples),
    // then silence emits exactly once and suppresses all subsequent silent frames
    for (let i = 0; i < 7; i++) {
      proc.process([[loud, loud]], []);
    }
    const afterLoud = proc.port.posted.length;
    expect(afterLoud).toBe(2);

    for (let i = 0; i < 40; i++) {
      proc.process([[silent, silent]], []);
    }
    expect(proc.port.posted.length).toBe(afterLoud + 1);
    expect((proc.port.posted[afterLoud] as { peakL: number }).peakL).toBe(0);

    proc.port.onmessage?.({ data: { type: "dispose" } });
    expect(proc.process([[loud, loud]], [])).toBe(false);
  });
});
