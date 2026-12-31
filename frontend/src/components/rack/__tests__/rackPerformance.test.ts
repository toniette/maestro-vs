import { describe, expect, it, vi } from "vitest";
import { MultitrackAudioEngine } from "../../../audio/MultitrackAudioEngine";
import { createDefaultMasterChain, createDefaultTrackDsp } from "../../../utils/dspParams";
import { computeEqResponse } from "../../../utils/eqResponse";
import { areRotaryKnobPropsEqual, type RotaryKnobProps } from "../RotaryKnob";

function makeKnobProps(overrides: Partial<RotaryKnobProps> = {}): RotaryKnobProps {
  return {
    label: "Gain",
    value: 0,
    min: -24,
    max: 24,
    step: 0.5,
    defaultValue: 0,
    scale: "linear",
    bipolar: true,
    invertedArc: false,
    inactive: false,
    keepCapColor: false,
    accent: "ssl-red",
    knobStyle: "ssl",
    plateTone: "light",
    compact: false,
    size: "md",
    disabled: false,
    ariaLabel: "High Gain",
    title: undefined,
    commitOnUnchangedEdit: false,
    formatDisplay: (v) => `${v}`,
    onChange: () => {},
    ...overrides,
  };
}

describe("rackPerformance", () => {
  it("evaluates 100 full 4-band + notch EQ response curves within < 40 ms", () => {
    const eq = createDefaultTrackDsp().eq;
    eq.hpf_hz = 72;
    eq.lpf_hz = 16000;
    eq.bands[0] = { hz: 96, gain_db: 4.5, q: 0.7, filter_type: "low_shelf" };
    eq.bands[1] = { hz: 390, gain_db: -6.5, q: 0.8, filter_type: "bell" };
    eq.bands[2] = { hz: 1800, gain_db: 0, q: 10.0, filter_type: "notch" };
    eq.bands[3] = { hz: 6500, gain_db: 12.0, q: 0.7, filter_type: "high_shelf" };

    // Warmup JIT
    computeEqResponse(eq, { sampleRate: 48000, numPoints: 200 });

    const t0 = performance.now();
    for (let i = 0; i < 100; i++) {
      eq.bands[1].gain_db = -6 + (i % 12);
      computeEqResponse(eq, { sampleRate: 48000, numPoints: 200 });
    }
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(40);
  });

  it("ignores unstable inline callbacks in areRotaryKnobPropsEqual and reacts to visual/value changes", () => {
    const prev = makeKnobProps({
      formatDisplay: (v) => `${v} dB`,
      onChange: () => {},
      onGestureStart: () => {},
    });
    const nextSame = makeKnobProps({
      formatDisplay: (v) => `${v} dB`,
      onChange: () => {},
      onGestureStart: () => {},
    });
    expect(areRotaryKnobPropsEqual(prev, nextSame)).toBe(true);

    expect(areRotaryKnobPropsEqual(prev, makeKnobProps({ value: 0.5 }))).toBe(false);
    expect(areRotaryKnobPropsEqual(prev, makeKnobProps({ inactive: true }))).toBe(false);
    expect(areRotaryKnobPropsEqual(prev, makeKnobProps({ disabled: true }))).toBe(false);
    expect(areRotaryKnobPropsEqual(prev, makeKnobProps({ min: -12 }))).toBe(false);
    expect(areRotaryKnobPropsEqual(prev, makeKnobProps({ max: 12 }))).toBe(false);
    expect(areRotaryKnobPropsEqual(prev, makeKnobProps({ accent: "ssl-blue" }))).toBe(false);
  });

  it("coalesces rapid intra-frame setMasterChain and setTrackDsp posts (leading + single trailing rAF)", () => {
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

    try {
      const engine = new MultitrackAudioEngine();
      const masterPost = vi.fn();
      const stripPost = vi.fn();

      // Attach minimal mock worklet ports
      const engAny = engine as unknown as {
        dspMasterNode: { port: { postMessage: typeof masterPost } };
        dspStripPool: Map<string, { port: { postMessage: typeof stripPost } }>;
      };
      engAny.dspMasterNode = { port: { postMessage: masterPost } };
      engAny.dspStripPool.set("vocals", { port: { postMessage: stripPost } });

      // 40 rapid Master updates in the same frame -> 1 leading immediately + 1 trailing on rAF
      for (let i = 0; i < 40; i++) {
        const m = createDefaultMasterChain();
        m.enabled = true;
        m.limiter_ceiling_dbtp = -0.5 - i * 0.1;
        engine.setMasterChain(m);
      }
      expect(masterPost).toHaveBeenCalledTimes(1);

      // 40 rapid Track updates in the same frame -> 1 leading immediately + 1 trailing on rAF
      for (let i = 0; i < 40; i++) {
        const t = createDefaultTrackDsp();
        t.enabled = true;
        t.eq.bands[0].gain_db = i * 0.5;
        engine.setTrackDsp("vocals", t);
      }
      expect(stripPost).toHaveBeenCalledTimes(1);

      // Flush queued rAF callbacks
      const pending = rafQueue.splice(0, rafQueue.length);
      for (const cb of pending) cb(16.7);

      expect(masterPost).toHaveBeenCalledTimes(2);
      expect(stripPost).toHaveBeenCalledTimes(2);

      // Confirm trailing message carries the final value (index 39 -> 19.5 dB for track band 0)
      const trailingTrackParams = stripPost.mock.calls[1][0].params as Float64Array;
      expect(trailingTrackParams[8]).toBeCloseTo(19.5, 4);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
    }
  });
});
