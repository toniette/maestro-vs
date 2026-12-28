import { describe, expect, it } from "vitest";
import { formatNumericDisplay, parseAndClampNumber } from "../NumericInput";

describe("NumericInput helpers", () => {
  it("parses PT-BR comma and dot decimal inputs", () => {
    expect(parseAndClampNumber("87,5", { min: 40, max: 240, decimals: 2, fallback: 120 })).toBe(87.5);
    expect(parseAndClampNumber("128.256", { min: 40, max: 240, decimals: 2, fallback: 120 })).toBe(128.26);
  });

  it("falls back safely on empty or invalid text", () => {
    expect(parseAndClampNumber("", { min: 40, max: 240, fallback: 92 })).toBe(92);
    expect(parseAndClampNumber("   ", { min: 40, max: 240, fallback: 92 })).toBe(92);
    expect(parseAndClampNumber("-", { min: 40, max: 240, fallback: 92 })).toBe(92);
    expect(parseAndClampNumber("abc", { min: 40, max: 240, fallback: 92 })).toBe(92);
  });

  it("clamps to min/max and rounds integers when requested", () => {
    expect(parseAndClampNumber("12", { min: 40, max: 240, fallback: 120 })).toBe(40);
    expect(parseAndClampNumber("310", { min: 40, max: 240, fallback: 120 })).toBe(240);
    expect(parseAndClampNumber("4.7", { min: 1, max: 10, integer: true, fallback: 1 })).toBe(5);
  });

  it("formats display values without trailing zeroes", () => {
    expect(formatNumericDisplay(120, { decimals: 2 })).toBe("120");
    expect(formatNumericDisplay(87.5, { decimals: 2 })).toBe("87.5");
    expect(formatNumericDisplay(4.6, { integer: true })).toBe("5");
  });
});
