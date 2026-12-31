import { describe, expect, it } from "vitest";
import { createDefaultTrackDsp } from "../dspParams";
import { buildEqStages, computeEqResponse, evaluateStagesDb } from "../eqResponse";

describe("eqResponse (RBJ biquad preview matching filters.rs)", () => {
  it("evaluates flat EQ as 0.0 dB across 20 Hz - 20 kHz", () => {
    const eq = createDefaultTrackDsp().eq;
    const curve = computeEqResponse(eq, { sampleRate: 48000, numPoints: 64 });
    expect(curve.stages.length).toBe(0);
    for (let i = 0; i < curve.db.length; i++) {
      expect(curve.db[i]).toBeCloseTo(0, 6);
    }
  });

  it("evaluates +6 dB bell at 1 kHz accurately", () => {
    const eq = createDefaultTrackDsp().eq;
    eq.bands[2] = { hz: 1000, gain_db: 6, q: 1.0, filter_type: "bell" };
    const stages = buildEqStages(eq, 48000);
    expect(evaluateStagesDb(stages, 1000, 48000)).toBeCloseTo(6.0, 2);
    expect(Math.abs(evaluateStagesDb(stages, 30, 48000))).toBeLessThan(0.1);
  });

  it("evaluates fixed 18 dB/oct Butterworth HPF at 100 Hz", () => {
    const eq = createDefaultTrackDsp().eq;
    eq.hpf_enabled = true;
    eq.hpf_hz = 100;
    const stages = buildEqStages(eq, 48000);
    expect(evaluateStagesDb(stages, 100, 48000)).toBeCloseTo(-3.01, 1);
    expect(evaluateStagesDb(stages, 50, 48000)).toBeLessThan(-16);
    expect(evaluateStagesDb(stages, 50, 48000)).toBeGreaterThan(-20);
    expect(Math.abs(evaluateStagesDb(stages, 4000, 48000))).toBeLessThan(0.05);
  });

  it("evaluates notch filter deeply below -60 dB at center frequency", () => {
    const eq = createDefaultTrackDsp().eq;
    eq.bands[1] = { hz: 1000, gain_db: 0, q: 2.0, filter_type: "notch" };
    const stages = buildEqStages(eq, 48000);
    expect(evaluateStagesDb(stages, 1000, 48000)).toBeLessThan(-60);
    expect(Math.abs(evaluateStagesDb(stages, 5000, 48000))).toBeLessThan(0.2);
  });

  it("samples notch filters adaptively with exact center and symmetric narrow walls", () => {
    for (const qVal of [10.0, 24.0]) {
      const eq = createDefaultTrackDsp().eq;
      eq.bands[2] = { hz: 1800, gain_db: 0, q: qVal, filter_type: "notch" };
      const curve = computeEqResponse(eq, { sampleRate: 48000, numPoints: 110 });
      let centerIdx = -1;
      for (let i = 0; i < curve.freqs.length; i++) {
        if (Math.abs(curve.freqs[i] - 1800) < 1e-6) {
          centerIdx = i;
          break;
        }
      }
      expect(centerIdx).toBeGreaterThan(-1);
      expect(curve.db[centerIdx]).toBeLessThanOrEqual(-60);

      // Symmetric log-spaced walls around 1800 Hz
      const r = 1.0 + 0.5 / qVal;
      const leftDb = evaluateStagesDb(curve.stages, 1800 / r, 48000);
      const rightDb = evaluateStagesDb(curve.stages, 1800 * r, 48000);
      expect(Math.abs(leftDb - rightDb)).toBeLessThan(0.1);

      // Surgical selectivity at ±20% for Q=10
      if (qVal === 10.0) {
        expect(Math.abs(evaluateStagesDb(curve.stages, 1800 / 1.2, 48000))).toBeLessThan(1.0);
        expect(Math.abs(evaluateStagesDb(curve.stages, 1800 * 1.2, 48000))).toBeLessThan(1.0);
      }
    }
  });

  it("evaluates low/high shelves to asymptotic gain_db and clamps extreme Q safely", () => {
    const eqLow = createDefaultTrackDsp().eq;
    eqLow.bands[0] = { hz: 150, gain_db: 6, q: 6.0, filter_type: "low_shelf" };
    const lowStages = buildEqStages(eqLow, 48000);
    expect(evaluateStagesDb(lowStages, 20, 48000)).toBeCloseTo(6.0, 0);
    expect(evaluateStagesDb(lowStages, 150, 48000)).toBeLessThan(12); // clamped Q avoids +32 dB spike

    const eqHigh = createDefaultTrackDsp().eq;
    eqHigh.bands[3] = { hz: 6000, gain_db: -4.5, q: 0.7, filter_type: "high_shelf" };
    const highStages = buildEqStages(eqHigh, 48000);
    expect(evaluateStagesDb(highStages, 18000, 48000)).toBeCloseTo(-4.5, 0);
    expect(Math.abs(evaluateStagesDb(highStages, 100, 48000))).toBeLessThan(0.1);
  });

  it("ignores HPF and LPF in response curve when hpf_enabled/lpf_enabled are false", () => {
    const eq = createDefaultTrackDsp().eq;
    eq.hpf_hz = 120;
    eq.hpf_enabled = false;
    eq.lpf_hz = 4000;
    eq.lpf_enabled = false;
    const stagesOff = buildEqStages(eq, 48000);
    expect(stagesOff.length).toBe(0);
    const curveOff = computeEqResponse(eq, { sampleRate: 48000, numPoints: 32 });
    expect(Math.abs(curveOff.db[0])).toBeLessThan(1e-6);
    expect(Math.abs(curveOff.db[curveOff.db.length - 1])).toBeLessThan(1e-6);

    eq.hpf_enabled = true;
    eq.lpf_enabled = true;
    const stagesOn = buildEqStages(eq, 48000);
    expect(stagesOn.length).toBe(4);
    expect(evaluateStagesDb(stagesOn, 40, 48000)).toBeLessThan(-20);
    expect(evaluateStagesDb(stagesOn, 16000, 48000)).toBeLessThan(-25);
  });

  it("evaluates 6/12/18/24/36/48 dB/oct HPF and LPF slopes accurately and monotonically", () => {
    const slopes = ["6db", "12db", "18db", "24db", "36db", "48db"] as const;
    const hpfAt100 = slopes.map((sl) => {
      const eq = createDefaultTrackDsp().eq;
      eq.hpf_enabled = true;
      eq.hpf_hz = 200;
      eq.hpf_slope = sl;
      const st = buildEqStages(eq, 48000);
      expect(evaluateStagesDb(st, 200, 48000)).toBeCloseTo(-3.01, 1);
      return evaluateStagesDb(st, 100, 48000);
    });
    for (let i = 1; i < hpfAt100.length; i++) {
      expect(hpfAt100[i]).toBeLessThan(hpfAt100[i - 1] - 3);
    }
    expect(hpfAt100[4]).toBeLessThan(-32);
    expect(hpfAt100[5]).toBeLessThan(-45);

    const lpfAt4000 = slopes.map((sl) => {
      const eq = createDefaultTrackDsp().eq;
      eq.lpf_enabled = true;
      eq.lpf_hz = 2000;
      eq.lpf_slope = sl;
      const st = buildEqStages(eq, 48000);
      expect(evaluateStagesDb(st, 2000, 48000)).toBeCloseTo(-3.01, 1);
      return evaluateStagesDb(st, 4000, 48000);
    });
    for (let i = 1; i < lpfAt4000.length; i++) {
      expect(lpfAt4000[i]).toBeLessThan(lpfAt4000[i - 1] - 3);
    }
    expect(lpfAt4000[4]).toBeLessThan(-32);
    expect(lpfAt4000[5]).toBeLessThan(-45);
  });
});
