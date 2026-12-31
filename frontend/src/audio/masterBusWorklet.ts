export const MASTER_BUS_PROCESSOR_NAME = "maestro-master-bus-processor";

const WORKLET_SOURCE = `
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
    this.pendingParams = null;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (!msg) return;
      if (msg.type === "init-wasm") {
        this._initWasm(msg.wasmBytes, msg.abiVersion);
      } else if (msg.type === "set-params" && msg.params) {
        this.pendingParams = msg.params;
        this._flushParams();
      } else if (msg.type === "reset" && this.ex && this.ptr) {
        this.ex.maestro_master_reset(this.ptr);
      }
    };
  }

  async _initWasm(wasmBytes, abiVersion) {
    try {
      const res = await WebAssembly.instantiate(wasmBytes, {});
      const ex = res.instance.exports;
      if (ex.maestro_dsp_abi_version() !== abiVersion) {
        this.port.postMessage({ type: "error", message: "ABI mismatch" });
        return;
      }
      this.ex = ex;
      this.ptr = ex.maestro_master_new(Math.round(sampleRate));
      this.pIL = ex.maestro_alloc(this.blockCap * 4);
      this.pIR = ex.maestro_alloc(this.blockCap * 4);
      this.pOL = ex.maestro_alloc(this.blockCap * 4);
      this.pOR = ex.maestro_alloc(this.blockCap * 4);
      this.pParams = ex.maestro_alloc(64 * 8);
      this.paramCap = 64;
      this.pMeters = ex.maestro_alloc(8 * 4);
      this._flushParams();
      const latencySamples = ex.maestro_master_latency_samples(this.ptr);
      this.port.postMessage({ type: "ready", latencySamples });
    } catch (err) {
      this.port.postMessage({ type: "error", message: String(err) });
    }
  }

  _flushParams() {
    if (!this.ex || !this.ptr || !this.pendingParams) return;
    const arr = this.pendingParams;
    if (arr.length > this.paramCap) {
      this.pParams = this.ex.maestro_alloc(arr.length * 8);
      this.paramCap = arr.length;
    }
    const view = new Float64Array(this.ex.memory.buffer, this.pParams, arr.length);
    view.set(arr);
    const rc = this.ex.maestro_master_set_params(this.ptr, this.pParams, arr.length);
    if (rc !== 0) {
      this.port.postMessage({ type: "error", code: rc, message: "master set_params failed: " + rc });
    }
    this.pendingParams = null;
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    const frames = outL.length;

    if (!input || input.length === 0 || !input[0] || input[0].length === 0) {
      outL.fill(0);
      if (outR) outR.fill(0);
      return true;
    }

    const inL = input[0];
    const inR = input.length > 1 && input[1] ? input[1] : inL;

    if (!this.ex || !this.ptr || frames > this.blockCap) {
      outL.set(inL.subarray(0, frames));
      if (outR) outR.set(inR.subarray(0, frames));
      return true;
    }

    const buf = this.ex.memory.buffer;
    const vIL = new Float32Array(buf, this.pIL, frames);
    const vIR = new Float32Array(buf, this.pIR, frames);
    vIL.set(inL.subarray(0, frames));
    vIR.set(inR.subarray(0, frames));

    this.ex.maestro_master_process(this.ptr, this.pIL, this.pIR, this.pOL, this.pOR, frames);

    const vOL = new Float32Array(this.ex.memory.buffer, this.pOL, frames);
    const vOR = new Float32Array(this.ex.memory.buffer, this.pOR, frames);
    outL.set(vOL);
    if (outR) outR.set(vOR);

    this.meterCount += frames;
    if (this.meterCount >= this.meterEvery) {
      this.meterCount = 0;
      this.ex.maestro_master_get_meters(this.ptr, this.pMeters, 6);
      const m = new Float32Array(this.ex.memory.buffer, this.pMeters, 6);
      this.port.postMessage({
        type: "meters",
        lowGrDb: m[0],
        midGrDb: m[1],
        highGrDb: m[2],
        limiterGrDb: m[3],
        outputTpDbtp: m[4],
        busCompGrDb: m[5],
      });
    }
    return true;
  }
}

registerProcessor("${MASTER_BUS_PROCESSOR_NAME}", MaestroMasterBusProcessor);
`;

export function createMasterBusWorkletBlobUrl(): string {
  const blob = new Blob([WORKLET_SOURCE], { type: "application/javascript" });
  return URL.createObjectURL(blob);
}
