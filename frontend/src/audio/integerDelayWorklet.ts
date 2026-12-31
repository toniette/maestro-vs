export const INTEGER_DELAY_PROCESSOR_NAME = "maestro-integer-delay-processor";

export const INTEGER_DELAY_WORKLET_SOURCE = `
class MaestroIntegerDelayProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    const defaultLat = Math.max(1, Math.round(sampleRate * 0.003));
    this.delaySamples = Math.max(1, Math.round(opts.delaySamples || defaultLat));
    this.clampEnabled = opts.clamp !== false;
    this.ceiling = typeof opts.ceiling === "number" ? opts.ceiling : 0.995;
    this.ringL = new Float32Array(this.delaySamples);
    this.ringR = new Float32Array(this.delaySamples);
    this.pos = 0;
    this.disposed = false;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (!msg) return;
      if (msg.type === "dispose") {
        this.disposed = true;
        return;
      }
      if (msg.type === "reset") {
        this.ringL.fill(0);
        this.ringR.fill(0);
        this.pos = 0;
      } else if (msg.type === "set-delay" && typeof msg.delaySamples === "number" && Number.isFinite(msg.delaySamples)) {
        const nextDelay = Math.max(1, Math.round(msg.delaySamples));
        if (nextDelay !== this.delaySamples) {
          this.delaySamples = nextDelay;
          this.ringL = new Float32Array(nextDelay);
          this.ringR = new Float32Array(nextDelay);
          this.pos = 0;
        }
      }
    };
  }

  process(inputs, outputs) {
    if (this.disposed) return false;
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    const frames = outL.length;
    const inL = input && input[0] && input[0].length >= frames ? input[0] : null;
    const inR = input && input.length > 1 && input[1] && input[1].length >= frames ? input[1] : inL;

    const ringL = this.ringL;
    const ringR = this.ringR;
    const len = this.delaySamples;
    const ceil = this.ceiling;
    const doClamp = this.clampEnabled;
    let pos = this.pos;

    for (let i = 0; i < frames; i++) {
      let l = ringL[pos];
      let r = ringR[pos];
      const sL = inL ? inL[i] : 0;
      const sR = inR ? inR[i] : 0;
      ringL[pos] = sL === sL ? sL : 0;
      ringR[pos] = sR === sR ? sR : 0;
      pos++;
      if (pos >= len) pos = 0;

      if (!(l === l)) l = 0;
      if (!(r === r)) r = 0;
      if (doClamp) {
        if (l > ceil) l = ceil;
        else if (l < -ceil) l = -ceil;
        if (r > ceil) r = ceil;
        else if (r < -ceil) r = -ceil;
      }
      outL[i] = l;
      if (outR) outR[i] = r;
    }
    this.pos = pos;
    return true;
  }
}

registerProcessor("${INTEGER_DELAY_PROCESSOR_NAME}", MaestroIntegerDelayProcessor);
`;

export function createIntegerDelayWorkletBlobUrl(): string {
  const blob = new Blob([INTEGER_DELAY_WORKLET_SOURCE], { type: "application/javascript" });
  return URL.createObjectURL(blob);
}
