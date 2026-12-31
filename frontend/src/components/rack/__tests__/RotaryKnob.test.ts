import { describe, expect, it } from "vitest";
import { parseNumericUnitInput, parsePercentInput } from "../../EditableSlider";
import { resolveCoaxialRing } from "../CoaxialKnob";
import { normToAngleDeg, normToValue, valueToNorm } from "../RotaryKnob";

describe("RotaryKnob & shared PT-BR unit parser helpers", () => {
  it("maps linear and logarithmic values to normalized [0..1] and 270-degree angles", () => {
    expect(valueToNorm(0, -12, 12, "linear")).toBeCloseTo(0.5, 6);
    expect(normToAngleDeg(0)).toBe(-135);
    expect(normToAngleDeg(0.5)).toBe(0);
    expect(normToAngleDeg(1)).toBe(135);

    const logNorm = valueToNorm(200, 20, 2000, "log");
    expect(logNorm).toBeCloseTo(0.5, 5);
    expect(normToValue(0.5, 20, 2000, 1, "log")).toBeCloseTo(200, 0);
  });

  it("parses PT-BR commas and strips audio units while clamping bounds", () => {
    expect(parseNumericUnitInput("-3,5 dB", -12, 12)).toBeCloseTo(-3.5, 4);
    expect(parseNumericUnitInput("1,2 kHz", 20, 20000)).toBeCloseTo(1200, 4);
    expect(parseNumericUnitInput("420,5 Hz", 20, 1000)).toBeCloseTo(420.5, 4);
    expect(parseNumericUnitInput("-1,2 dBTP", -6, -0.1)).toBeCloseTo(-1.2, 4);
    expect(parseNumericUnitInput("4,5:1", 1, 20)).toBeCloseTo(4.5, 4);
    expect(parseNumericUnitInput("75%", 0, 1.5, { percentToRatio: true })).toBeCloseTo(0.75, 4);
    expect(parseNumericUnitInput("99999 Hz", 20, 20000)).toBe(20000);
    expect(parseNumericUnitInput("abc", 0, 10)).toBeNull();
  });

  it("normalizes bare and % double-click inputs for ratio knobs", () => {
    expect(parsePercentInput("80", 0, 1)).toBeCloseTo(0.8, 4);
    expect(parsePercentInput("25", 0, 0.5)).toBeCloseTo(0.25, 4);
    expect(parsePercentInput("80", 0, 0.5)).toBeCloseTo(0.5, 4);
    expect(parsePercentInput("130", 0, 2)).toBeCloseTo(1.3, 4);
    expect(parsePercentInput("-35", -1, 1)).toBeCloseTo(-0.35, 4);
    expect(parsePercentInput("65%", 0, 1)).toBeCloseTo(0.65, 4);
  });

  it("classifies inner cap vs outer collar hits in CoaxialKnob", () => {
    expect(resolveCoaxialRing(0, 0, 40)).toBe("inner");
    expect(resolveCoaxialRing(22, 0, 40)).toBe("inner");
    expect(resolveCoaxialRing(23, 0, 40)).toBe("outer");
    expect(resolveCoaxialRing(0, -34, 40)).toBe("outer");
  });
});
