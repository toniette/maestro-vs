import { DSP_ABI_VERSION } from "../generated/dspContract";
import { createChannelStripWorkletBlobUrl } from "./channelStripWorklet";
import { createIntegerDelayWorkletBlobUrl } from "./integerDelayWorklet";
import { createMasterBusWorkletBlobUrl } from "./masterBusWorklet";

export interface DspWorkletLoadResult {
  ready: boolean;
  wasmBytes: ArrayBuffer | null;
  wasmModule?: WebAssembly.Module | null;
  latencySamples: number;
  roomIr: { left: Float32Array; right: Float32Array } | null;
}

const contextPromises = new WeakMap<AudioContext, Promise<DspWorkletLoadResult>>();
let cachedWasmBytesPromise: Promise<ArrayBuffer | null> | null = null;
let cachedWasmModulePromise: Promise<WebAssembly.Module | null> | null = null;
let stripBlobUrl: string | null = null;
let masterBlobUrl: string | null = null;
let delayBlobUrl: string | null = null;

function computeDefaultLatency(sampleRate: number): number {
  return Math.max(1, Math.round(sampleRate * 0.003));
}

async function fetchDspWasmBytes(): Promise<ArrayBuffer | null> {
  if (typeof fetch !== "function") return null;
  if (!cachedWasmBytesPromise) {
    cachedWasmBytesPromise = fetch("/wasm/dsp_core.wasm")
      .then((res) => (res.ok ? res.arrayBuffer() : null))
      .catch(() => null)
      .then((buf) => {
        if (!buf) {
          cachedWasmBytesPromise = null;
          cachedWasmModulePromise = null;
        }
        return buf;
      });
  }
  return cachedWasmBytesPromise;
}

async function compileDspWasmModule(wasmBytes: ArrayBuffer): Promise<WebAssembly.Module | null> {
  if (typeof WebAssembly === "undefined" || typeof WebAssembly.compile !== "function") {
    return null;
  }
  if (!cachedWasmModulePromise) {
    cachedWasmModulePromise = WebAssembly.compile(wasmBytes)
      .catch(() => null)
      .then((mod) => {
        if (!mod) cachedWasmModulePromise = null;
        return mod;
      });
  }
  return cachedWasmModulePromise;
}

async function synthesizeRoomIrFromWasm(
  wasmBytes: ArrayBuffer,
  sampleRate: number,
  wasmModule?: WebAssembly.Module | null
): Promise<{ left: Float32Array; right: Float32Array } | null> {
  try {
    let instance: WebAssembly.Instance;
    if (wasmModule) {
      try {
        instance = await WebAssembly.instantiate(wasmModule, {});
      } catch {
        const res = await WebAssembly.instantiate(wasmBytes.slice(0), {});
        instance = res.instance;
      }
    } else {
      const res = await WebAssembly.instantiate(wasmBytes.slice(0), {});
      instance = res.instance;
    }
    const ex = instance.exports as Record<string, CallableFunction | WebAssembly.Memory>;
    const abiFn = ex.maestro_dsp_abi_version as () => number;
    if (abiFn() !== DSP_ABI_VERSION) return null;
    const alloc = ex.maestro_alloc as (bytes: number) => number;
    const free = ex.maestro_free as (ptr: number, bytes: number) => void;
    const countFn = ex.maestro_room_ir_frame_count as (sr: number) => number;
    const genFn = ex.maestro_room_ir_generate as (sr: number, l: number, r: number, max: number) => number;
    const mem = ex.memory as WebAssembly.Memory;

    const frames = countFn(Math.round(sampleRate));
    if (frames <= 0) return null;
    const pL = alloc(frames * 4);
    const pR = alloc(frames * 4);
    if (!pL || !pR) {
      if (pL) free(pL, frames * 4);
      if (pR) free(pR, frames * 4);
      return null;
    }
    const got = genFn(Math.round(sampleRate), pL, pR, frames);
    const left = new Float32Array(mem.buffer, pL, got).slice();
    const right = new Float32Array(mem.buffer, pR, got).slice();
    free(pL, frames * 4);
    free(pR, frames * 4);
    return { left, right };
  } catch {
    return null;
  }
}

export function loadDspWorklets(ctx: AudioContext): Promise<DspWorkletLoadResult> {
  const existing = contextPromises.get(ctx);
  if (existing) return existing;

  const promise = (async (): Promise<DspWorkletLoadResult> => {
    const latencySamples = computeDefaultLatency(ctx.sampleRate || 44100);
    if (
      typeof AudioWorkletNode === "undefined" ||
      !ctx.audioWorklet ||
      typeof ctx.audioWorklet.addModule !== "function"
    ) {
      return { ready: false, wasmBytes: null, wasmModule: null, latencySamples, roomIr: null };
    }

    const wasmBytes = await fetchDspWasmBytes();
    if (!wasmBytes) {
      contextPromises.delete(ctx);
      return { ready: false, wasmBytes: null, wasmModule: null, latencySamples, roomIr: null };
    }

    try {
      if (!stripBlobUrl) stripBlobUrl = createChannelStripWorkletBlobUrl();
      if (!masterBlobUrl) masterBlobUrl = createMasterBusWorkletBlobUrl();
      if (!delayBlobUrl) delayBlobUrl = createIntegerDelayWorkletBlobUrl();

      const [wasmModule] = await Promise.all([
        compileDspWasmModule(wasmBytes),
        ctx.audioWorklet.addModule(stripBlobUrl),
        ctx.audioWorklet.addModule(masterBlobUrl),
        ctx.audioWorklet.addModule(delayBlobUrl),
      ]);

      const roomIr = await synthesizeRoomIrFromWasm(wasmBytes, ctx.sampleRate || 44100, wasmModule);
      return { ready: true, wasmBytes, wasmModule, latencySamples, roomIr };
    } catch {
      contextPromises.delete(ctx);
      return { ready: false, wasmBytes: null, wasmModule: null, latencySamples, roomIr: null };
    }
  })();

  contextPromises.set(ctx, promise);
  return promise;
}
