import { describe, expect, it } from "vitest";
import { stepOptionValue } from "../../components/rack/SteppedSwitchButton";
import { createDefaultMasterChain, createDefaultTrackDsp } from "../dspParams";
import {
  BUS_COMP_PRESETS,
  COMP_PRESETS,
  GATE_PRESETS,
  LIMITER_PRESETS,
  MASTER_EQ_PRESETS,
  MULTIBAND_PRESETS,
  TAPE_PRESETS,
  TRACK_EQ_PRESETS,
  applyBusCompPreset,
  applyCompPreset,
  applyGatePreset,
  applyLimiterPreset,
  applyMasterEqPreset,
  applyMultibandPreset,
  applyTapePreset,
  applyTrackEqPreset,
  canonicalizeSlopeForUi,
  matchBusCompPreset,
  matchCompPreset,
  matchEqPreset,
  matchGatePreset,
  matchLimiterPreset,
  matchMultibandPreset,
  matchTapePreset,
} from "../rackPresets";

describe("rackPresets & stepped slope helpers", () => {
  it("maps legacy LR slopes transparently to standard Butterworth steps", () => {
    expect(canonicalizeSlopeForUi("6db")).toBe("6db");
    expect(canonicalizeSlopeForUi("12db")).toBe("12db");
    expect(canonicalizeSlopeForUi("lr12")).toBe("12db");
    expect(canonicalizeSlopeForUi("18db")).toBe("18db");
    expect(canonicalizeSlopeForUi("24db")).toBe("24db");
    expect(canonicalizeSlopeForUi("lr24")).toBe("24db");
    expect(canonicalizeSlopeForUi("36db")).toBe("36db");
    expect(canonicalizeSlopeForUi("48db")).toBe("48db");
  });

  it("applies and detects presets across Track EQ, Gate, Compressor, Master EQ, Multiband and Limiter", () => {
    const t = createDefaultTrackDsp();

    const warmEq = applyTrackEqPreset(t, TRACK_EQ_PRESETS.find((p) => p.id === "warm")!);
    expect(warmEq.enabled).toBe(true);
    expect(warmEq.eq.enabled).toBe(true);
    expect(matchEqPreset(warmEq.eq, TRACK_EQ_PRESETS)).toBe("warm");
    // Bypassed non-flat EQ or EQ with sat_drive does not falsely match preset
    expect(matchEqPreset({ ...warmEq.eq, enabled: false }, TRACK_EQ_PRESETS)).toBeNull();
    expect(matchEqPreset({ ...warmEq.eq, sat_enabled: true, sat_drive: 0.4 }, TRACK_EQ_PRESETS)).toBeNull();

    const tightGate = applyGatePreset(t, GATE_PRESETS.find((p) => p.id === "tight")!);
    expect(tightGate.gate.enabled).toBe(true);
    expect(matchGatePreset(tightGate.gate)).toBe("tight");

    const leveling = applyCompPreset(t, COMP_PRESETS.find((p) => p.id === "leveling")!);
    expect(leveling.comp.peak_clamp).toBe(false);
    expect(matchCompPreset(leveling.comp)).toBe("leveling");

    const limit = applyCompPreset(t, COMP_PRESETS.find((p) => p.id === "limit")!);
    expect(limit.comp.peak_clamp).toBe(true);
    expect(matchCompPreset(limit.comp)).toBe("limit");

    const m = createDefaultMasterChain();
    const mTape = applyTapePreset(m, TAPE_PRESETS.find((p) => p.id === "warm_tape")!);
    expect(mTape.tape?.enabled).toBe(true);
    expect(matchTapePreset(mTape)).toBe("warm_tape");

    const mBus = applyBusCompPreset(m, BUS_COMP_PRESETS.find((p) => p.id === "parallel_crush")!);
    expect(mBus.bus_comp?.enabled).toBe(true);
    expect(mBus.bus_comp?.mix).toBe(0.4);
    expect(matchBusCompPreset(mBus)).toBe("parallel_crush");

    const mEq = applyMasterEqPreset(m, MASTER_EQ_PRESETS.find((p) => p.id === "tight_low")!);
    expect(mEq.eq.hpf_slope).toBe("18db");
    expect(matchEqPreset(mEq.eq, MASTER_EQ_PRESETS)).toBe("tight_low");

    const mMb = applyMultibandPreset(m, MULTIBAND_PRESETS.find((p) => p.id === "tight_bass")!);
    expect(mMb.mb_enabled).toBe(true);
    expect(matchMultibandPreset(mMb)).toBe("tight_bass");
    expect(
      matchMultibandPreset({ ...mMb, band_low: { ...mMb.band_low, ratio: 2.0 } })
    ).toBeNull();

    const mLim = applyLimiterPreset(m, LIMITER_PRESETS.find((p) => p.id === "safe")!);
    expect(mLim.limiter_ceiling_dbtp).toBe(-1.5);
    expect(matchLimiterPreset(mLim)).toBe("safe");
  });

  it("cycles stepped switch values forward, backward, and wraps around cleanly", () => {
    const opts = [
      { value: "a", label: "A" },
      { value: "b", label: "B" },
      { value: "c", label: "C" },
    ] as const;
    expect(stepOptionValue(opts, null, 1)).toBe("a");
    expect(stepOptionValue(opts, null, -1)).toBe("c");
    expect(stepOptionValue(opts, "a", 1)).toBe("b");
    expect(stepOptionValue(opts, "c", 1)).toBe("a");
    expect(stepOptionValue(opts, "a", -1)).toBe("c");
    expect(stepOptionValue(opts, "b", -1)).toBe("a");
  });
});
