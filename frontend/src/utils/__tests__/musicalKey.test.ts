import { describe, expect, it } from "vitest";
import {
  CANONICAL_DETECTED_KEYS,
  MUSICAL_KEY_OPTIONS,
  formatSemitoneShift,
  resolveDisplayKey,
  transposeKeyLabel,
} from "../musicalKey";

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

  it("keeps CANONICAL_DETECTED_KEYS a strict 24-key subset of MUSICAL_KEY_OPTIONS", () => {
    expect(CANONICAL_DETECTED_KEYS.length).toBe(24);
    const optSet = new Set(MUSICAL_KEY_OPTIONS);
    for (const k of CANONICAL_DETECTED_KEYS) {
      expect(optSet.has(k)).toBe(true);
    }
  });

  it("resolves unified display key precedence with transposition", () => {
    expect(resolveDisplayKey("G", null, 0)).toBe("G");
    expect(resolveDisplayKey("G", null, -2)).toBe("F");
    expect(resolveDisplayKey("G", "A", -2)).toBe("A");
    expect(resolveDisplayKey(null, null, 2)).toBeNull();
  });
});
