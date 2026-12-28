export const METER_PROCESSOR_NAME = "maestro-meter-processor";

const WORKLET_SOURCE = `
class MaestroMeterProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.peakL = 0;
    this.peakR = 0;
    this.sumSqL = 0;
    this.sumSqR = 0;
    this.sampleCount = 0;
    this.reportInterval = Math.max(256, Math.round(sampleRate / 60));
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) {
      return true;
    }
    const chL = input[0];
    const chR = input.length > 1 ? input[1] : chL;
    if (!chL || chL.length === 0) {
      return true;
    }

    const len = chL.length;
    let pL = this.peakL;
    let pR = this.peakR;
    let sL = this.sumSqL;
    let sR = this.sumSqR;

    for (let i = 0; i < len; i++) {
      const l = chL[i];
      const r = chR ? chR[i] : l;
      const al = l < 0 ? -l : l;
      const ar = r < 0 ? -r : r;
      if (al > pL) pL = al;
      if (ar > pR) pR = ar;
      sL += l * l;
      sR += r * r;
    }

    this.peakL = pL;
    this.peakR = pR;
    this.sumSqL = sL;
    this.sumSqR = sR;
    this.sampleCount += len;

    if (this.sampleCount >= this.reportInterval) {
      const n = this.sampleCount;
      this.port.postMessage({
        peakL: pL,
        peakR: pR,
        rmsL: Math.sqrt(sL / n),
        rmsR: Math.sqrt(sR / n),
      });
      this.peakL = 0;
      this.peakR = 0;
      this.sumSqL = 0;
      this.sumSqR = 0;
      this.sampleCount = 0;
    }
    return true;
  }
}

registerProcessor("${METER_PROCESSOR_NAME}", MaestroMeterProcessor);
`;

export function createMeterWorkletBlobUrl(): string {
  const blob = new Blob([WORKLET_SOURCE], { type: "application/javascript" });
  return URL.createObjectURL(blob);
}
