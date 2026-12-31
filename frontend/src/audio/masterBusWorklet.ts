export const MASTER_BUS_PROCESSOR_NAME = "maestro-master-bus-processor";

export const MASTER_BUS_WORKLET_SOURCE = `
class MaestroMasterBusProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ex = null;
    this.ptr = 0;
    this.pIL = 0;
    this.pIR = 0;
    this.pOL = 0;
    this.pOR = 0;
    this.pParams = 0;
    this.paramCap = 0;
    this.pMeters = 0;
    this.blockCap = 128;
    this.meterEvery = Math.max(256, Math.round(sampleRate / 30));
    this.meterCount = 0;
    this.metersActive = true;
    this.pendingParams = null;
    this.disposed = false;
    this._cachedBuf = null;
    this._cachedFrames = 0;
    this._vIL = null;
    this._vIR = null;
    this._vOL = null;
    this._vOR = null;
    this._vMeters = null;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (!msg) return;
      if (msg.type === "dispose") {
        this.disposed = true;
        this._freeWasm();
        return;
      }
      if (this.disposed) return;
      if (msg.type === "init-wasm") {
        this._initWasm(msg.wasmModule, msg.wasmBytes, msg.abiVersion);
      } else if (msg.type === "set-params" && msg.params) {
        this.pendingParams = msg.params;
        this._flushParams();
      } else if (msg.type === "set-meters-active") {
        this.metersActive = Boolean(msg.active);
        if (!this.metersActive) this.meterCount = 0;
      } else if (msg.type === "reset" && this.ex && this.ptr) {
        this.ex.maestro_master_reset(this.ptr);
      }
    };
  }

  _clearViews() {
    this._cachedBuf = null;
    this._cachedFrames = 0;
    this._vIL = null;
    this._vIR = null;
    this._vOL = null;
    this._vOR = null;
    this._vMeters = null;
  }

  _freeWasm() {
    const ex = this.ex;
    if (ex) {
      if (this.pIL) ex.maestro_free(this.pIL, this.blockCap * 4);
      if (this.pIR) ex.maestro_free(this.pIR, this.blockCap * 4);
      if (this.pOL) ex.maestro_free(this.pOL, this.blockCap * 4);
      if (this.pOR) ex.maestro_free(this.pOR, this.blockCap * 4);
      if (this.pParams && this.paramCap > 0) ex.maestro_free(this.pParams, this.paramCap * 8);
      if (this.pMeters) ex.maestro_free(this.pMeters, 8 * 4);
      if (this.ptr) ex.maestro_master_free(this.ptr);
    }
    this.ex = null;
    this.ptr = 0;
    this.pIL = 0;
    this.pIR = 0;
    this.pOL = 0;
    this.pOR = 0;
    this.pParams = 0;
    this.paramCap = 0;
    this.pMeters = 0;
    this.pendingParams = null;
    this._clearViews();
  }

  _ensureViews(frames) {
    const buf = this.ex.memory.buffer;
    if (buf !== this._cachedBuf || frames !== this._cachedFrames) {
      this._cachedBuf = buf;
      this._cachedFrames = frames;
      this._vIL = new Float32Array(buf, this.pIL, frames);
      this._vIR = new Float32Array(buf, this.pIR, frames);
      this._vOL = new Float32Array(buf, this.pOL, frames);
      this._vOR = new Float32Array(buf, this.pOR, frames);
      this._vMeters = new Float32Array(buf, this.pMeters, 7);
    }
  }

  async _initWasm(wasmModule, wasmBytes, abiVersion) {
    try {
      let instance;
      if (wasmModule) {
        instance = await WebAssembly.instantiate(wasmModule, {});
      } else {
        const res = await WebAssembly.instantiate(wasmBytes, {});
        instance = res.instance;
      }
      if (this.disposed) return;
      const ex = instance.exports;
      if (ex.maestro_dsp_abi_version() !== abiVersion) {
        this.port.postMessage({ type: "error", message: "ABI mismatch" });
        return;
      }
      this._freeWasm();
      this.ex = ex;
      this.ptr = ex.maestro_master_new(Math.round(sampleRate));
      this.pIL = ex.maestro_alloc(this.blockCap * 4);
      this.pIR = ex.maestro_alloc(this.blockCap * 4);
      this.pOL = ex.maestro_alloc(this.blockCap * 4);
      this.pOR = ex.maestro_alloc(this.blockCap * 4);
      this.paramCap = 128;
      this.pParams = ex.maestro_alloc(this.paramCap * 8);
      this.pMeters = ex.maestro_alloc(8 * 4);
      if (!this.ptr || !this.pIL || !this.pIR || !this.pOL || !this.pOR || !this.pParams || !this.pMeters) {
        this._freeWasm();
        this.port.postMessage({ type: "error", message: "WASM allocation failed" });
        return;
      }
      this._flushParams();
      const latencySamples = ex.maestro_master_latency_samples(this.ptr);
      this.port.postMessage({ type: "ready", latencySamples });
    } catch (err) {
      this._freeWasm();
      this.port.postMessage({ type: "error", message: String(err) });
    }
  }

  _flushParams() {
    if (!this.ex || !this.ptr || !this.pendingParams) return;
    const arr = this.pendingParams;
    if (arr.length > this.paramCap) {
      if (this.pParams && this.paramCap > 0) {
        this.ex.maestro_free(this.pParams, this.paramCap * 8);
      }
      const nextPtr = this.ex.maestro_alloc(arr.length * 8);
      if (!nextPtr) {
        this.pParams = 0;
        this.paramCap = 0;
        this.port.postMessage({ type: "error", message: "master param realloc failed" });
        return;
      }
      this.pParams = nextPtr;
      this.paramCap = arr.length;
    }
    if (!this.pParams) return;
    const view = new Float64Array(this.ex.memory.buffer, this.pParams, arr.length);
    view.set(arr);
    const rc = this.ex.maestro_master_set_params(this.ptr, this.pParams, arr.length);
    if (rc !== 0) {
      this.port.postMessage({ type: "error", code: rc, message: "master set_params failed: " + rc });
    }
    this.pendingParams = null;
  }

  process(inputs, outputs) {
    if (this.disposed) return false;
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    const frames = outL.length;

    if (!input || input.length === 0 || !input[0] || input[0].length < frames) {
      outL.fill(0);
      if (outR) outR.fill(0);
      return true;
    }

    const inL = input[0];
    const inR = input.length > 1 && input[1] && input[1].length >= frames ? input[1] : inL;

    if (!this.ex || !this.ptr || frames > this.blockCap) {
      outL.set(inL.length === frames ? inL : inL.subarray(0, frames));
      if (outR) outR.set(inR.length === frames ? inR : inR.subarray(0, frames));
      return true;
    }

    this._ensureViews(frames);
    this._vIL.set(inL.length === frames ? inL : inL.subarray(0, frames));
    this._vIR.set(inR.length === frames ? inR : inR.subarray(0, frames));

    this.ex.maestro_master_process(this.ptr, this.pIL, this.pIR, this.pOL, this.pOR, frames);

    if (this.ex.memory.buffer !== this._cachedBuf) {
      this._ensureViews(frames);
    }
    outL.set(this._vOL);
    if (outR) outR.set(this._vOR);

    if (this.metersActive) {
      this.meterCount += frames;
      if (this.meterCount >= this.meterEvery) {
        this.meterCount = 0;
        this.ex.maestro_master_get_meters(this.ptr, this.pMeters, 7);
        if (this.ex.memory.buffer !== this._cachedBuf) {
          this._ensureViews(frames);
        }
        const m = this._vMeters;
        this.port.postMessage({
          type: "meters",
          lowGrDb: m[0],
          midGrDb: m[1],
          highGrDb: m[2],
          limiterGrDb: m[3],
          outputTpDbtp: m[4],
          busCompGrDb: m[5],
          highMidGrDb: m[6],
        });
      }
    }
    return true;
  }
}

registerProcessor("${MASTER_BUS_PROCESSOR_NAME}", MaestroMasterBusProcessor);
`;

export function createMasterBusWorkletBlobUrl(): string {
  const blob = new Blob([MASTER_BUS_WORKLET_SOURCE], { type: "application/javascript" });
  return URL.createObjectURL(blob);
}
