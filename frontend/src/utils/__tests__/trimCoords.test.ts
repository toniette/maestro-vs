import { describe, expect, it } from "vitest";
import {
  buildFallbackAnchors,
  origSampleToQuantSec,
  quantSecToOrigSample,
  type TrimAnchor,
} from "../trimCoords";

describe("trimCoords", () => {
  it("roundtrips origSample <-> quantSec accurately across warped multi-BPM anchors", () => {
    const anchors: TrimAnchor[] = [
      [0, -4.0],        // trimmed head overhang
      [44100 * 4, -2.0],
      [44100 * 8, 2.0], // active start after 2s count-in
      [44100 * 16, 12.0], // slowed region
      [44100 * 24, 18.0], // sped-up region + tail overhang
    ];

    expect(origSampleToQuantSec(0, anchors)).toBeCloseTo(-4.0, 4);
    expect(origSampleToQuantSec(44100 * 8, anchors)).toBeCloseTo(2.0, 4);
    expect(origSampleToQuantSec(44100 * 12, anchors)).toBeCloseTo(7.0, 4);
    expect(origSampleToQuantSec(44100 * 20, anchors)).toBeCloseTo(15.0, 4);

    for (const s of [0, 44100 * 4, 44100 * 8, 44100 * 12, 44100 * 16, 44100 * 20, 44100 * 24]) {
      const q = origSampleToQuantSec(s, anchors);
      expect(Math.abs(quantSecToOrigSample(q, anchors) - s)).toBeLessThanOrEqual(2);
    }
  });

  it("buildFallbackAnchors covers legacy v1-v3 projects safely", () => {
    const anchors = buildFallbackAnchors(44100 * 20, 22.0, 2.0, 44100);
    expect(anchors.length).toBe(2);
    expect(origSampleToQuantSec(0, anchors)).toBeCloseTo(2.0, 4);
    expect(origSampleToQuantSec(44100 * 20, anchors)).toBeCloseTo(22.0, 4);
    expect(quantSecToOrigSample(12.0, anchors)).toBeCloseTo(44100 * 10, -1);

    const anchorsPickup = buildFallbackAnchors(44100 * 20, 22.0, 2.0, 44100, 0.75);
    expect(origSampleToQuantSec(0, anchorsPickup)).toBeCloseTo(1.25, 4);
  });

  it("quantSecToOrigSample mirrors linear left extrapolation clamped to >= 0", () => {
    const anchors: TrimAnchor[] = [
      [44100 * 4, 2.0],
      [44100 * 8, 4.0],
    ];
    expect(quantSecToOrigSample(1.0, anchors)).toBeCloseTo(44100 * 2, -1);
    expect(quantSecToOrigSample(-5.0, anchors)).toBe(0);
  });
});
