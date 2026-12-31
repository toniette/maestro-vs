import { describe, expect, it } from "vitest";
import {
  computeShowTrimDb,
  formatLufsBadge,
  formatTrimDb,
  resolveProjectEffectiveLoudness,
} from "../loudness";

describe("loudness utils (exact parity with Python loudness.py)", () => {
  it("computes trim from target LUFS minus song LUFS plus manual offset", () => {
    expect(computeShowTrimDb(-16.0, -4.0, -14.0, 0.0, -1.0)).toBe(2.0);
    expect(computeShowTrimDb(-16.0, -4.0, -14.0, 1.5, -1.0)).toBe(3.0); // capped by ceiling (-1 - (-4) = +3.0)
  });

  it("uses manual_trim_db when targetLufs is null", () => {
    expect(computeShowTrimDb(-14.0, -2.0, null, 2.5, -1.0)).toBe(1.0); // capped by ceiling (-1 - (-2) = +1.0)
    expect(computeShowTrimDb(-14.0, -6.0, null, -2.5, -1.0)).toBe(-2.5);
  });

  it("clamps extremes safely to [-18, +12]", () => {
    expect(computeShowTrimDb(-40.0, -30.0, -10.0, 0.0, -1.0)).toBe(12.0);
    expect(computeShowTrimDb(-2.0, -10.0, -24.0, 0.0, -1.0)).toBe(-18.0);
  });

  it("relaxes raw true-peak clamp to bounded maxBoostDb when limiterActive is true", () => {
    expect(computeShowTrimDb(-20.0, -2.0, -14.0, 0.0, -1.0, false)).toBe(1.0);
    expect(computeShowTrimDb(-20.0, -2.0, -14.0, 0.0, -1.0, true, 6.0)).toBe(6.0);
    expect(computeShowTrimDb(-24.0, -2.0, -14.0, 0.0, -1.0, true, 6.0)).toBe(6.0);
    expect(computeShowTrimDb(-24.0, -2.0, -14.0, 0.0, -1.0, true, 9.0)).toBe(9.0);
  });

  it("formats PT-BR badges cleanly", () => {
    expect(formatTrimDb(0.2)).toBe("+0,2 dB");
    expect(formatTrimDb(-1.5)).toBe("-1,5 dB");
    expect(formatLufsBadge(-14.2, 0.2)).toBe("-14,2 LUFS · +0,2 dB");
    expect(formatLufsBadge(null)).toBe("Análise pendente");
  });

  it("resolves effective loudness preferring fresh processed, then raw, then last-known processed", () => {
    expect(resolveProjectEffectiveLoudness(null)).toEqual({
      loudnessLufs: null,
      truePeakDb: null,
    });
    expect(
      resolveProjectEffectiveLoudness({
        loudness_lufs: -15.0,
        true_peak_db: -0.5,
        processed_loudness_lufs: -11.4,
        processed_true_peak_db: 2.6,
        processed_loudness_dirty: false,
      })
    ).toEqual({ loudnessLufs: -11.4, truePeakDb: 2.6 });
    expect(
      resolveProjectEffectiveLoudness({
        loudness_lufs: -15.0,
        true_peak_db: -0.5,
        processed_loudness_lufs: -11.4,
        processed_true_peak_db: 2.6,
        processed_loudness_dirty: true,
      })
    ).toEqual({ loudnessLufs: -15.0, truePeakDb: -0.5 });
    expect(
      resolveProjectEffectiveLoudness({
        loudness_lufs: null,
        true_peak_db: null,
        processed_loudness_lufs: -11.4,
        processed_true_peak_db: 2.6,
        processed_loudness_dirty: true,
      })
    ).toEqual({ loudnessLufs: -11.4, truePeakDb: 2.6 });
  });
});
