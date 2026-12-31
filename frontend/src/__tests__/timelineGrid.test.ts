import { describe, expect, it } from "vitest";
import type { TempoRegion } from "../types";
import {
  barBeatToQuantTime,
  beatsBeforeBar1ToBarBeat,
  computeCueTimes,
  formatNegativeBarBeat,
  quantTimeToSnappedBarBeat,
  regionsTimingEqual,
} from "../utils/timelineGrid";

const MULTI_REGIONS: TempoRegion[] = [
  {
    id: "r1",
    name: "Intro 4/4",
    start_bar: 1,
    end_bar: 5, // bars 1..4 (16 beats at 120 BPM = 8.0s)
    original_bpm: 120,
    target_bpm: 120,
    time_signature_num: 4,
    time_signature_den: 4,
    start_time_orig: 2,
    end_time_orig: 10,
    start_time_quant: 2.0,
    end_time_quant: 10.0,
    color: "#3b82f6",
    section_type: "intro",
  },
  {
    id: "r2",
    name: "Valsa 3/4",
    start_bar: 5,
    end_bar: 9, // bars 5..8 (12 beats at 90 BPM = 8.0s)
    original_bpm: 90,
    target_bpm: 90,
    time_signature_num: 3,
    time_signature_den: 4,
    start_time_orig: 10,
    end_time_orig: 18,
    start_time_quant: 10.0,
    end_time_quant: 18.0,
    color: "#10b981",
    section_type: "verse",
  },
  {
    id: "r3",
    name: "Final 6/8",
    start_bar: 9,
    end_bar: 11, // bars 9..10 (12 beats at 150 BPM = 4.8s)
    original_bpm: 150,
    target_bpm: 150,
    time_signature_num: 6,
    time_signature_den: 8,
    start_time_orig: 18,
    end_time_orig: 22.8,
    start_time_quant: 18.0,
    end_time_quant: 22.8,
    color: "#f59e0b",
    section_type: "outro",
  },
];

describe("timelineGrid", () => {
  it("maps bar/beat accurately across multi-BPM and multi-meter regions", () => {
    expect(barBeatToQuantTime(1, 1, MULTI_REGIONS)).toBe(2.0);
    expect(barBeatToQuantTime(2, 3, MULTI_REGIONS)).toBe(5.0);
    expect(barBeatToQuantTime(5, 1, MULTI_REGIONS)).toBe(10.0);
    expect(barBeatToQuantTime(6, 2, MULTI_REGIONS)).toBeCloseTo(12.6667, 4);
    expect(barBeatToQuantTime(9, 4, MULTI_REGIONS)).toBeCloseTo(19.2, 4);
  });

  it("computes cue speak time across region BPM boundaries accurately", () => {
    const c1 = computeCueTimes(5, 1, 2, MULTI_REGIONS);
    expect(c1.time_quant).toBe(10.0);
    // Bar 5:1 sits at the r1(120 BPM) -> r2(90 BPM) boundary; stepping back 2 beats uses r1's 0.5s/beat => 9.0s
    expect(c1.speak_time_quant).toBeCloseTo(9.0, 3);

    // Unclamped signed projection allows detecting out-of-window negative speak times
    const c0 = computeCueTimes(1, 1, 10, MULTI_REGIONS);
    expect(c0.speak_time_quant).toBe(-3);
  });

  it("snaps drag times to the nearest whole beat inside multi-meter regions", () => {
    // 120 BPM in r1: 0.5s/beat. t=2.74 -> beat 1.48 -> rounds to 1 (Bar 1 Beat 2 = 2.5s)
    const s1 = quantTimeToSnappedBarBeat(2.74, MULTI_REGIONS, 22.8, 2);
    expect(s1.event_bar).toBe(1);
    expect(s1.event_beat).toBe(2);
    expect(s1.time_quant).toBe(2.5);

    // 90 BPM in r2 (3/4): t=10.6667 + 0.25 -> Bar 5 Beat 2
    const s2 = quantTimeToSnappedBarBeat(10.9, MULTI_REGIONS, 22.8, 2);
    expect(s2.event_bar).toBe(5);
    expect(s2.event_beat).toBe(2);

    // 150 BPM in r3 (6/8): 0.4s/beat. t=18 + 5*0.4 = 20.0 -> Bar 9 Beat 6
    const s3 = quantTimeToSnappedBarBeat(19.95, MULTI_REGIONS, 22.8, 2);
    expect(s3.event_bar).toBe(9);
    expect(s3.event_beat).toBe(6);
  });

  it("rolls over cleanly across region boundary onto the next region downbeat", () => {
    // Right before 10.0s (last beat of r1 ends at 10.0s -> rounds up to Bar 5 Beat 1)
    const snapped = quantTimeToSnappedBarBeat(9.82, MULTI_REGIONS, 22.8, 2);
    expect(snapped.event_bar).toBe(5);
    expect(snapped.event_beat).toBe(1);
    expect(snapped.time_quant).toBe(10.0);

    // Boundary between r2 (3/4) and r3 (6/8)
    const snapped2 = quantTimeToSnappedBarBeat(17.85, MULTI_REGIONS, 22.8, 2);
    expect(snapped2.event_bar).toBe(9);
    expect(snapped2.event_beat).toBe(1);
    expect(snapped2.time_quant).toBe(18.0);
  });

  it("clamps dragged cues to [Bar 1 Beat 1, totalDurationSec - 0.01)", () => {
    const startClamped = quantTimeToSnappedBarBeat(0.1, MULTI_REGIONS, 22.8, 2);
    expect(startClamped.event_bar).toBe(1);
    expect(startClamped.event_beat).toBe(1);
    expect(startClamped.time_quant).toBe(2.0);

    const endClamped = quantTimeToSnappedBarBeat(99.0, MULTI_REGIONS, 22.8, 2);
    expect(endClamped.time_quant).toBeLessThan(22.79);
    expect(endClamped.event_bar).toBe(10);
    expect(endClamped.event_beat).toBe(6);
  });

  it("regionsTimingEqual ignores name/color edits and detects timing changes", () => {
    const renamed = MULTI_REGIONS.map((r, i) =>
      i === 0 ? { ...r, name: "Abertura", color: "#ff0000" } : r
    );
    expect(regionsTimingEqual(MULTI_REGIONS, renamed)).toBe(true);

    const bpmChanged = MULTI_REGIONS.map((r, i) =>
      i === 1 ? { ...r, target_bpm: 95 } : r
    );
    expect(regionsTimingEqual(MULTI_REGIONS, bpmChanged)).toBe(false);

    const barChanged = MULTI_REGIONS.map((r, i) =>
      i === 0 ? { ...r, end_bar: 6 } : r
    );
    expect(regionsTimingEqual(MULTI_REGIONS, barChanged)).toBe(false);

    const meterChanged = MULTI_REGIONS.map((r, i) =>
      i === 2 ? { ...r, time_signature_num: 4 } : r
    );
    expect(regionsTimingEqual(MULTI_REGIONS, meterChanged)).toBe(false);

    expect(regionsTimingEqual(MULTI_REGIONS, MULTI_REGIONS.slice(0, 2))).toBe(false);
  });

  it("maps zero-less negative bars and beats across 4/4, 3/4, and 6/8", () => {
    expect(beatsBeforeBar1ToBarBeat(1, 4)).toEqual({ bar: -1, beat: 4 });
    expect(beatsBeforeBar1ToBarBeat(4, 4)).toEqual({ bar: -1, beat: 1 });
    expect(beatsBeforeBar1ToBarBeat(5, 4)).toEqual({ bar: -2, beat: 4 });
    expect(beatsBeforeBar1ToBarBeat(6, 4)).toEqual({ bar: -2, beat: 3 });
    expect(beatsBeforeBar1ToBarBeat(8, 4)).toEqual({ bar: -2, beat: 1 });

    expect(beatsBeforeBar1ToBarBeat(1, 3)).toEqual({ bar: -1, beat: 3 });
    expect(beatsBeforeBar1ToBarBeat(3, 3)).toEqual({ bar: -1, beat: 1 });
    expect(beatsBeforeBar1ToBarBeat(4, 3)).toEqual({ bar: -2, beat: 3 });

    expect(beatsBeforeBar1ToBarBeat(1, 6)).toEqual({ bar: -1, beat: 6 });
    expect(beatsBeforeBar1ToBarBeat(6, 6)).toEqual({ bar: -1, beat: 1 });
    expect(beatsBeforeBar1ToBarBeat(7, 6)).toEqual({ bar: -2, beat: 6 });

    expect(formatNegativeBarBeat(-2, 3)).toBe("-2:3");

    // In MULTI_REGIONS, r1 starts at t=2.0s (4/4 @ 120 BPM, 0.5s/beat)
    expect(barBeatToQuantTime(-1, 4, MULTI_REGIONS)).toBeCloseTo(1.5, 4);
    expect(barBeatToQuantTime(-1, 1, MULTI_REGIONS)).toBeCloseTo(0.0, 4);
  });

  it("steps computeCueTimes backward accurately across tempo region boundaries", () => {
    const regs = [
      {
        id: "a",
        name: "A",
        section_type: "verso",
        start_bar: 1,
        end_bar: 3,
        time_signature_num: 4,
        time_signature_den: 4,
        original_bpm: 100,
        target_bpm: 100,
        start_time_orig: 0,
        end_time_orig: 4.8,
        start_time_quant: 0,
        end_time_quant: 4.8,
        color: "#fff",
      },
      {
        id: "b",
        name: "B",
        section_type: "refrao",
        start_bar: 3,
        end_bar: 5,
        time_signature_num: 4,
        time_signature_den: 4,
        original_bpm: 150,
        target_bpm: 150,
        start_time_orig: 4.8,
        end_time_orig: 8.0,
        start_time_quant: 4.8,
        end_time_quant: 8.0,
        color: "#0f0",
      },
    ];
    // Bar 3 beat 1 is at 4.8s. Stepping back 2 beats into region A (0.6s/beat) => 4.8 - 1.2 = 3.6s
    const cue = computeCueTimes(3, 1, 2, regs);
    expect(cue.time_quant).toBeCloseTo(4.8, 4);
    expect(cue.speak_time_quant).toBeCloseTo(3.6, 4);
  });

  it("falls back to nearest region instead of song end on rounding gaps", () => {
    const gapped = [
      {
        id: "a",
        name: "A",
        section_type: "verso",
        start_bar: 1,
        end_bar: 2,
        time_signature_num: 4,
        time_signature_den: 4,
        original_bpm: 120,
        target_bpm: 120,
        start_time_orig: 0,
        end_time_orig: 2.0,
        start_time_quant: 0,
        end_time_quant: 2.0,
        color: "#fff",
      },
      {
        id: "b",
        name: "B",
        section_type: "refrao",
        start_bar: 2,
        end_bar: 4,
        time_signature_num: 4,
        time_signature_den: 4,
        original_bpm: 120,
        target_bpm: 120,
        start_time_orig: 2.05,
        end_time_orig: 6.05,
        start_time_quant: 2.05,
        end_time_quant: 6.05,
        color: "#0f0",
      },
      {
        id: "c",
        name: "C",
        section_type: "ponte",
        start_bar: 4,
        end_bar: 8,
        time_signature_num: 4,
        time_signature_den: 4,
        original_bpm: 120,
        target_bpm: 120,
        start_time_orig: 6.05,
        end_time_orig: 14.05,
        start_time_quant: 6.05,
        end_time_quant: 14.05,
        color: "#00f",
      },
    ];
    const snapped = quantTimeToSnappedBarBeat(2.01, gapped, 14.05, 0);
    expect(snapped.event_bar).toBeLessThanOrEqual(2);
  });
});
