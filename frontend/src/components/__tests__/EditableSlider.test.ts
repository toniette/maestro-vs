import { describe, expect, it } from "vitest";
import { parsePanInput, parsePercentInput } from "../EditableSlider";

describe("EditableSlider parsers", () => {
  it("parsePanInput accepts canonical -100..+100 signed values and E/D/L/R/C notation", () => {
    expect(parsePanInput("C")).toBe(0);
    expect(parsePanInput("centro")).toBe(0);
    expect(parsePanInput("0")).toBe(0);
    expect(parsePanInput("-0")).toBe(0);
    expect(parsePanInput("-50")).toBeCloseTo(-0.5, 6);
    expect(parsePanInput("50")).toBeCloseTo(0.5, 6);
    expect(parsePanInput("+50")).toBeCloseTo(0.5, 6);
    expect(parsePanInput("-100")).toBeCloseTo(-1.0, 6);
    expect(parsePanInput("100")).toBeCloseTo(1.0, 6);
    expect(parsePanInput("E50")).toBeCloseTo(-0.5, 6);
    expect(parsePanInput("e100")).toBeCloseTo(-1.0, 6);
    expect(parsePanInput("L25")).toBeCloseTo(-0.25, 6);
    expect(parsePanInput("D50")).toBeCloseTo(0.5, 6);
    expect(parsePanInput("d100")).toBeCloseTo(1.0, 6);
    expect(parsePanInput("R75")).toBeCloseTo(0.75, 6);
    expect(parsePanInput("E35,5")).toBeCloseTo(-0.355, 6);
    expect(parsePanInput("E150")).toBeCloseTo(-1.0, 6);
    expect(parsePanInput("D150")).toBeCloseTo(1.0, 6);
    expect(parsePanInput("E0")).toBe(0);
    expect(parsePanInput("")).toBeNull();
    expect(parsePanInput("abc")).toBeNull();
    expect(parsePanInput("X50")).toBeNull();
  });

  it("parsePercentInput parses integer, comma-decimal, and % suffix with clamping", () => {
    expect(parsePercentInput("92", 0, 1.3)).toBeCloseTo(0.92, 6);
    expect(parsePercentInput("92%", 0, 1.3)).toBeCloseTo(0.92, 6);
    expect(parsePercentInput("87,5", 0, 1.3)).toBeCloseTo(0.875, 6);
    expect(parsePercentInput("200", 0, 1.2)).toBeCloseTo(1.2, 6);
    expect(parsePercentInput("-10", 0, 1.3)).toBe(0);
    expect(parsePercentInput("5", 0.1, 0.95)).toBeCloseTo(0.1, 6);
    expect(parsePercentInput("", 0, 1.3)).toBeNull();
    expect(parsePercentInput("abc", 0, 1.3)).toBeNull();
  });
});
