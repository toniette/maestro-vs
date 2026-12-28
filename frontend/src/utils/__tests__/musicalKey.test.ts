import { describe, expect, it } from "vitest";
import { formatSemitoneShift, transposeKeyLabel } from "../musicalKey";

describe("musicalKey", () => {
  it("transposes major and minor keys with sharp/flat preference", () => {
    expect(transposeKeyLabel("G", -1)).toBe("F#");
    expect(transposeKeyLabel("G", -2)).toBe("F");
    expect(transposeKeyLabel("Bb", 2)).toBe("C");
    expect(transposeKeyLabel("Eb", -1)).toBe("D");
    expect(transposeKeyLabel("Ebm", 1)).toBe("Em");
    expect(transposeKeyLabel("F#m", -3)).toBe("D#m");
    expect(transposeKeyLabel("C", -1)).toBe("B");
    expect(transposeKeyLabel("B", 1)).toBe("C");
    expect(transposeKeyLabel(null, 2)).toBeNull();
    expect(transposeKeyLabel("", -2)).toBeNull();
  });

  it("formats semitone shift labels", () => {
    expect(formatSemitoneShift(0)).toBe("0 st");
    expect(formatSemitoneShift(-2)).toBe("-2 st");
    expect(formatSemitoneShift(3)).toBe("+3 st");
  });
});
