import { describe, expect, it, vi } from "vitest";
import { parseNumericUnitInput, parsePercentInput } from "../../EditableSlider";
import { resolveCoaxialRing } from "../CoaxialKnob";
import {
  computeKeyboardKnobValue,
  normToAngleDeg,
  normToValue,
  valueToNorm,
} from "../RotaryKnob";
import {
  computeWheelNextValue,
  consumeWheelTick,
  createWheelAccumulator,
  createWheelGestureCoalescer,
  isRackBodyScrollLocked,
  markRackBodyScrolled,
} from "../knobWheel";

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
    expect(parseNumericUnitInput("-16 LUFS", -24, -6)).toBeCloseTo(-16, 4);
    expect(parseNumericUnitInput("-14,5 lufs", -24, -6)).toBeCloseTo(-14.5, 4);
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

  it("advances log-scale keyboard arrows at min without getting stuck and rounds linear Shift steps", () => {
    // Mono bass 20..250 Hz, step 5 Hz (previously stuck at 20 on 2% log step)
    const nextMono = computeKeyboardKnobValue({
      value: 20,
      min: 20,
      max: 250,
      step: 5,
      scale: "log",
      dir: 1,
    });
    expect(nextMono).toBeGreaterThan(20);

    // Gate Attack 0.5..50 ms, step 0.5 ms
    const nextAtk = computeKeyboardKnobValue({
      value: 0.5,
      min: 0.5,
      max: 50,
      step: 0.5,
      scale: "log",
      dir: 1,
    });
    expect(nextAtk).toBeGreaterThan(0.5);

    // Linear Shift+Arrow avoids floating-point drift (e.g. 0.1 + 0.02 = 0.12000000000000001)
    const nextLin = computeKeyboardKnobValue({
      value: 0.1,
      min: 0,
      max: 1,
      step: 0.1,
      scale: "linear",
      dir: 1,
      fine: true,
    });
    expect(nextLin).toBe(0.12);
  });

  it("handles mouse wheel notches, trackpad accumulation, Shift fine factor, and scroll-lock window", () => {
    const acc = createWheelAccumulator();
    // Standard mouse notch (-100px = scroll up = +1)
    expect(consumeWheelTick(acc, -100, 0)).toBe(1);
    expect(consumeWheelTick(acc, 120, 0)).toBe(-1);

    // Fractional trackpad deltas accumulate until threshold (28px)
    expect(consumeWheelTick(acc, -10, 0)).toBe(0);
    expect(consumeWheelTick(acc, -10, 0)).toBe(0);
    expect(consumeWheelTick(acc, -10, 0)).toBe(1);

    // Wheel step math with Shift fine factor and log safety
    const normal = computeWheelNextValue({ value: 0, min: -12, max: 12, step: 1, dir: 1 });
    const fine = computeWheelNextValue({ value: 0, min: -12, max: 12, step: 1, dir: 1, fine: true });
    expect(normal).toBe(1);
    expect(fine).toBe(0.15);

    const logUp = computeWheelNextValue({ value: 20, min: 20, max: 250, step: 5, scale: "log", dir: 1 });
    expect(logUp).toBeGreaterThan(20);

    // Scroll lock suppresses wheel adjustments inside 220ms window
    const fakeEl = {} as Element;
    markRackBodyScrolled(fakeEl, 1000);
    expect(isRackBodyScrollLocked(fakeEl, 1100)).toBe(true);
    expect(isRackBodyScrollLocked(fakeEl, 1250)).toBe(false);

    // Gesture coalescer groups rapid wheel turns into one Undo gesture
    vi.useFakeTimers();
    const onStart = vi.fn();
    const onEnd = vi.fn();
    const coalescer = createWheelGestureCoalescer(onStart, onEnd, 400);
    coalescer.touch();
    vi.advanceTimersByTime(200);
    coalescer.touch();
    vi.advanceTimersByTime(399);
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(2);
    expect(onEnd).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});
