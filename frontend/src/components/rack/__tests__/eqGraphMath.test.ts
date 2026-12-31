import { describe, expect, it } from "vitest";
import {
  BAND_Q_MAX,
  BAND_Q_MIN,
  EQ_DB_RANGE,
  EQ_MAX_HZ,
  EQ_MIN_HZ,
  HPF_MAX_HZ,
  HPF_MIN_HZ,
  LPF_MAX_HZ,
  LPF_MIN_HZ,
  NOTCH_Q_DEFAULT,
  NOTCH_Q_MAX,
  NOTCH_Q_MIN,
  coerceBandQForType,
  computeFilterDb,
  computeSingleBandDb,
  dbToNormY,
  getBandQBounds,
  hzToNormX,
  normXToHz,
  normYToDb,
  snapHpfHz,
  snapLpfHz,
} from "../eqGraphMath";

describe("eqGraphMath", () => {
  it("maps frequencies logarithmically and round-trips cleanly", () => {
    expect(hzToNormX(EQ_MIN_HZ)).toBeCloseTo(0, 6);
    expect(hzToNormX(EQ_MAX_HZ)).toBeCloseTo(1, 6);
    expect(normXToHz(0)).toBe(EQ_MIN_HZ);
    expect(normXToHz(1)).toBe(EQ_MAX_HZ);

    const midHz = normXToHz(hzToNormX(632));
    expect(Math.abs(midHz - 632)).toBeLessThanOrEqual(1);

    const hiHz = normXToHz(hzToNormX(4520));
    expect(hiHz % 10).toBe(0);
    expect(Math.abs(hiHz - 4520)).toBeLessThanOrEqual(10);

    // Clamps to band bounds
    expect(normXToHz(0.95, 20, 400)).toBe(400);
    expect(normXToHz(0.05, 2000, 16000)).toBe(2000);
  });

  it("maps dB linearly over ±30 dB display scale and clamps gain to ±24 dB", () => {
    expect(dbToNormY(EQ_DB_RANGE)).toBeCloseTo(0, 6);
    expect(dbToNormY(24)).toBeCloseTo(0.1, 6);
    expect(dbToNormY(0)).toBeCloseTo(0.5, 6);
    expect(dbToNormY(-24)).toBeCloseTo(0.9, 6);
    expect(dbToNormY(-EQ_DB_RANGE)).toBeCloseTo(1, 6);

    expect(normYToDb(0)).toBe(24);
    expect(normYToDb(dbToNormY(24))).toBe(24);
    expect(normYToDb(0.5)).toBe(0);
    expect(normYToDb(dbToNormY(-24))).toBe(-24);
    expect(normYToDb(1)).toBe(-24);
    expect(normYToDb(dbToNormY(3.3), 0.5)).toBe(3.5);
    expect(normYToDb(dbToNormY(3.32), 0.1)).toBe(3.3);
  });

  it("snaps HPF and LPF cutoffs to Off cleanly and clamps bounds", () => {
    expect(snapHpfHz(18)).toBe(HPF_MIN_HZ);
    expect(snapHpfHz(20.9)).toBe(HPF_MIN_HZ);
    expect(snapHpfHz(85.4)).toBe(85);
    expect(snapHpfHz(900)).toBe(HPF_MAX_HZ);

    expect(snapLpfHz(19920)).toBe(LPF_MAX_HZ);
    expect(snapLpfHz(19850)).toBe(LPF_MAX_HZ);
    expect(snapLpfHz(8434)).toBe(8430);
    expect(snapLpfHz(800)).toBe(LPF_MIN_HZ);
  });

  it("computes single-band and filter response curves", () => {
    const freqs = new Float64Array([50, 1000, 10000]);

    const peakDb = computeSingleBandDb(
      { hz: 1000, gain_db: 6, q: 1.0, filter_type: "bell" },
      freqs
    );
    expect(peakDb[1]).toBeCloseTo(6, 1);
    expect(Math.abs(peakDb[0])).toBeLessThan(0.5);

    const flatDb = computeSingleBandDb(
      { hz: 1000, gain_db: 0, q: 1.0, filter_type: "bell" },
      freqs
    );
    expect(flatDb[1]).toBe(0);

    const hpfOff = computeFilterDb("hpf", 20, freqs);
    expect(hpfOff[0]).toBe(0);

    const hpfOn = computeFilterDb("hpf", 200, freqs);
    expect(hpfOn[0]).toBeLessThan(-10);
    expect(Math.abs(hpfOn[2])).toBeLessThan(0.2);

    const lpfOn = computeFilterDb("lpf", 2000, freqs);
    expect(lpfOn[2]).toBeLessThan(-15);
    expect(Math.abs(lpfOn[0])).toBeLessThan(0.2);
  });

  it("provides adjustable Q bounds and coercion when switching to/from notch", () => {
    expect(NOTCH_Q_MIN).toBe(0.4);
    expect(NOTCH_Q_DEFAULT).toBe(4.0);
    expect(NOTCH_Q_MAX).toBe(30.0);

    expect(getBandQBounds("bell")).toEqual({ min: BAND_Q_MIN, max: BAND_Q_MAX, defaultQ: 1.0 });
    expect(getBandQBounds("notch")).toEqual({
      min: NOTCH_Q_MIN,
      max: NOTCH_Q_MAX,
      defaultQ: NOTCH_Q_DEFAULT,
    });

    expect(coerceBandQForType(1.0, "notch")).toBe(NOTCH_Q_DEFAULT);
    expect(coerceBandQForType(1.8, "notch")).toBe(NOTCH_Q_DEFAULT);
    expect(coerceBandQForType(3.0, "notch")).toBe(3.0);
    expect(coerceBandQForType(18.0, "notch")).toBe(18.0);
    expect(coerceBandQForType(50.0, "notch")).toBe(NOTCH_Q_MAX);

    expect(coerceBandQForType(10.0, "bell", 1.0)).toBe(1.0);
    expect(coerceBandQForType(24.0, "low_shelf", 0.7)).toBe(0.7);
    expect(coerceBandQForType(2.5, "bell", 1.0)).toBe(2.5);
  });
});
