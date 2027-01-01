import { describe, expect, it } from "vitest";
import { hzToNormX } from "../eqGraphMath";
import {
  RTA_COLUMN_COUNT,
  RTA_FLOOR_DB,
  RTA_MAX_DB,
  RTA_MIN_DB,
  createRtaColumnFreqs,
  projectSpectrumToColumns,
  rtaDbToNormY,
  stepRtaBallistics,
} from "../rtaMath";

describe("rtaMath", () => {
  it("aligns logarithmic column frequencies 1:1 with eqGraphMath hzToNormX", () => {
    const freqs = createRtaColumnFreqs(RTA_COLUMN_COUNT);
    expect(freqs.length).toBe(RTA_COLUMN_COUNT);
    for (let i = 0; i < freqs.length; i += 17) {
      expect(hzToNormX(freqs[i])).toBeCloseTo(i / (RTA_COLUMN_COUNT - 1), 6);
    }
    expect(freqs[0]).toBeCloseTo(20, 2);
    expect(freqs[freqs.length - 1]).toBeCloseTo(20000, 1);
  });

  it("maps dB range monotonically to normalized canvas Y", () => {
    expect(rtaDbToNormY(RTA_MAX_DB)).toBe(0);
    expect(rtaDbToNormY(RTA_MIN_DB)).toBe(1);
    expect(rtaDbToNormY(0)).toBe(0);
    expect(rtaDbToNormY(-120)).toBe(1);
    expect(rtaDbToNormY(Number.NaN)).toBe(1);
  });

  it("projects a 1 kHz synthetic FFT peak onto the 1 kHz column and applies +3 dB/oct tilt", () => {
    const binCount = 2048;
    const sampleRate = 48000;
    const binHz = sampleRate / (binCount * 2);
    const fftDb = new Float32Array(binCount).fill(-96);
    const peakBin = Math.round(1000 / binHz);
    fftDb[peakBin] = -18;

    const colFreqs = createRtaColumnFreqs(RTA_COLUMN_COUNT);
    const outNoTilt = new Float32Array(RTA_COLUMN_COUNT);
    projectSpectrumToColumns(fftDb, binCount, sampleRate, colFreqs, outNoTilt, 0);

    let maxIdx = 0;
    for (let i = 1; i < outNoTilt.length; i++) {
      if (outNoTilt[i] > outNoTilt[maxIdx]) maxIdx = i;
    }
    expect(Math.abs(hzToNormX(colFreqs[maxIdx]) - hzToNormX(1000))).toBeLessThan(0.02);
    expect(outNoTilt[maxIdx]).toBeGreaterThan(-45);

    // Flat white-noise-like spectrum should rise with +3 dB/oct tilt from 1 kHz to 4 kHz (~+6 dB)
    const flatFft = new Float32Array(binCount).fill(-40);
    const outTilt = new Float32Array(RTA_COLUMN_COUNT);
    projectSpectrumToColumns(flatFft, binCount, sampleRate, colFreqs, outTilt, 3.0);
    const idx1k = Math.round(hzToNormX(1000) * (RTA_COLUMN_COUNT - 1));
    const idx4k = Math.round(hzToNormX(4000) * (RTA_COLUMN_COUNT - 1));
    expect(outTilt[idx4k] - outTilt[idx1k]).toBeCloseTo(6.0, 0);
  });

  it("handles fast attack, slower peak-hold decay, and settles to idle when inactive", () => {
    const n = 8;
    const target = new Float32Array(n).fill(-20);
    const display = new Float32Array(n).fill(RTA_FLOOR_DB);
    const peak = new Float32Array(n).fill(RTA_FLOOR_DB);

    const active1 = stepRtaBallistics(target, true, display, peak, 0.05);
    expect(active1).toBe(true);
    expect(display[0]).toBeGreaterThan(-40);
    expect(peak[0]).toBeCloseTo(display[0], 5);

    // Drop to inactive: peak should stay strictly above main curve as both decay
    const stillVisible = stepRtaBallistics(target, false, display, peak, 0.1);
    expect(stillVisible).toBe(true);
    expect(peak[0]).toBeGreaterThan(display[0]);

    // Step enough frames to settle completely below floor
    let animating = true;
    for (let step = 0; step < 120; step++) {
      animating = stepRtaBallistics(target, false, display, peak, 0.1);
      if (!animating) break;
    }
    expect(animating).toBe(false);
    expect(display[0]).toBe(RTA_FLOOR_DB);
    expect(peak[0]).toBe(RTA_FLOOR_DB);
  });
});
