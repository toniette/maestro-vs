import { describe, expect, it } from "vitest";
import type { CueEvent, TempoRegion, TrimSettings } from "../../types";
import { buildFallbackAnchors } from "../trimCoords";
import {
  computeTrimRunwayGeometry,
  resolveEndDragUpdate,
  resolveStartDragUpdate,
} from "../trimHandleMath";
import {
  changeRegionMeterPreservingBeats,
  projectActiveViewForTrim,
} from "../timelineGrid";

describe("trim and meter heavy simulation battery", () => {
  it("passes 400+ geometry & drag roundtrip scenarios across 5 meters, 4 BPMs, 4 zooms, and 5 trim states", () => {
    const meters: Array<[number, number]> = [
      [2, 4],
      [3, 4],
      [4, 4],
      [5, 4],
      [6, 8],
    ];
    const bpms = [80, 105, 120, 150];
    const zooms = [10, 26, 55, 110];
    const sr = 44100;
    const trimStates: Array<{
      name: string;
      committedExtra: number;
      headOverhang: number;
      trimmedBars: number;
      startSample: number;
      draftExtra: number;
      endFrac: number;
    }> = [
      { name: "rest", committedExtra: 0, headOverhang: 0, trimmedBars: 0, startSample: 0, draftExtra: 0, endFrac: 1.0 },
      { name: "neg_add", committedExtra: 0, headOverhang: 0, trimmedBars: 0, startSample: 0, draftExtra: 2, endFrac: 1.0 },
      { name: "neg_committed", committedExtra: 2, headOverhang: 0, trimmedBars: 0, startSample: 0, draftExtra: 1, endFrac: 1.0 },
      { name: "overhang_recover", committedExtra: 0, headOverhang: 6.0, trimmedBars: 4, startSample: sr * 3, draftExtra: 0, endFrac: 1.0 },
      { name: "tail_cut", committedExtra: 0, headOverhang: 0, trimmedBars: 0, startSample: 0, draftExtra: 0, endFrac: 0.72 },
    ];

    let checked = 0;
    for (const [tsNum] of meters) {
      for (const bpm of bpms) {
        const beatDur = 60 / bpm;
        const countInDur = tsNum * beatDur;
        // Short 12s song exercises the old false tail-curtain bug
        const sourceSamples = sr * 12;
        const totalDurationSec = countInDur + 12;
        const anchors = buildFallbackAnchors(sourceSamples, totalDurationSec, countInDur, sr, 0.25);

        for (const zoom of zooms) {
          for (const st of trimStates) {
            const committedTrim: TrimSettings = {
              enabled: st.startSample > 0 || st.committedExtra > 0 || st.endFrac < 1,
              mode: "manual",
              start_sample: st.trimmedBars > 0 ? sr * 6 : st.startSample,
              end_sample: Math.round(sourceSamples * st.endFrac),
              tail_fade_out_ms: 100,
              extra_head_beats: st.committedExtra,
            };
            const draftTrim: TrimSettings = {
              ...committedTrim,
              start_sample: st.startSample,
              extra_head_beats: st.draftExtra,
            };
            const geom = computeTrimRunwayGeometry({
              isShow: false,
              zoomPps: zoom,
              sr,
              sourceSamples,
              totalDurationSec,
              countInDurationSec: countInDur,
              firstBeatSec: 0.25,
              firstBeatDur: beatDur,
              timeSignatureNum: tsNum,
              committedExtraBeats: st.committedExtra,
              headOverhangSec: st.headOverhang,
              tailOverhangSec: 0,
              trimmedLeadingBars: st.trimmedBars,
              committedTrim,
              autoStartSample: 0,
              autoEndSample: sourceSamples,
              draftTrim,
              anchors,
            });

            // Universal geometry invariants
            expect(geom.maxExtraNegBeats).toBe(2 * tsNum);
            expect(geom.leftRunwayPx).toBe(geom.negRunwayPx + geom.headOverhangPx);
            expect(geom.draftStartCanvasX).toBeGreaterThanOrEqual(0);
            expect(geom.draftEndCanvasX).toBeGreaterThan(geom.draftStartCanvasX);
            expect(geom.draftEndCanvasX).toBeLessThanOrEqual(geom.sourceEndCanvasX + 6.01);
            // Untrimmed short song MUST NOT trigger a false tail curtain
            if (st.endFrac === 1.0) {
              expect(geom.draftEndCanvasX).toBeGreaterThanOrEqual(geom.sourceEndCanvasX - 1);
            }

            // Dragging far left MUST cap extra_head_beats strictly at 2 * tsNum
            const farLeft = resolveStartDragUpdate(-200, geom, {
              zoomPps: zoom,
              firstBeatDur: beatDur,
              committedExtraBeats: st.committedExtra,
              countInDurationSec: countInDur,
              trimmedLeadingBars: st.trimmedBars,
              anchors,
              trimSettings: draftTrim,
            });
            expect(farLeft.extra_head_beats ?? 0).toBeLessThanOrEqual(2 * tsNum);
            expect(farLeft.start_sample).toBe(0);

            // Dragging far right for END handle MUST clamp strictly to sourceSamples
            const farRightEnd = resolveEndDragUpdate(geom.totalWidth + 500, geom, {
              zoomPps: zoom,
              sourceSamples,
              anchors,
              trimSettings: draftTrim,
            });
            expect(farRightEnd.end_sample).toBe(sourceSamples);

            // Dragging END left must respect minimum 1s span
            const minLeftEnd = resolveEndDragUpdate(0, geom, {
              zoomPps: zoom,
              sourceSamples,
              anchors,
              trimSettings: draftTrim,
            });
            expect(minLeftEnd.end_sample ?? 0).toBeGreaterThanOrEqual(
              geom.effTrimStartSample + geom.minSpanSamples
            );

            checked += 1;
          }
        }
      }
    }
    expect(checked).toBe(400);
  });

  it("conserves total beat count across chained meter changes (4/4 -> 3/4 -> 6/8 -> 2/4 -> 5/4 -> 4/4)", () => {
    let regs: TempoRegion[] = [
      {
        id: "r1",
        name: "A",
        start_bar: 1,
        end_bar: 17, // 16 bars * 4 = 64 beats
        original_bpm: 120,
        target_bpm: 120,
        time_signature_num: 4,
        time_signature_den: 4,
        start_time_orig: 0,
        end_time_orig: 32,
        start_time_quant: 2,
        end_time_quant: 34,
        color: "#f59e0b",
        section_type: "parte",
      },
      {
        id: "r2",
        name: "B",
        start_bar: 17,
        end_bar: 25, // 8 bars * 4 = 32 beats
        original_bpm: 120,
        target_bpm: 120,
        time_signature_num: 4,
        time_signature_den: 4,
        start_time_orig: 32,
        end_time_orig: 48,
        start_time_quant: 34,
        end_time_quant: 50,
        color: "#10b981",
        section_type: "parte",
      },
    ];

    const sequence: Array<[number, number]> = [
      [3, 4],
      [6, 8],
      [2, 4],
      [5, 4],
      [4, 4],
    ];

    for (const [num, den] of sequence) {
      regs = changeRegionMeterPreservingBeats(regs, "r1", num, den);
      // r2 must stay contiguous with r1 and keep its exact 8 bars
      expect(regs[1].start_bar).toBe(regs[0].end_bar);
      expect(regs[1].end_bar - regs[1].start_bar).toBe(8);
      const r1Beats = (regs[0].end_bar - regs[0].start_bar) * num;
      // Within +/- 1 bar rounding error of 64 beats
      expect(Math.abs(r1Beats - 64)).toBeLessThanOrEqual(num);
    }
  });

  it("projectActiveViewForTrim aligns shifted regions/cues cleanly and clips tail", () => {
    const regions: TempoRegion[] = [
      {
        id: "r1",
        name: "-",
        start_bar: 1,
        end_bar: 78, // 77 bars in 3/4 @ 115 BPM
        original_bpm: 116.1,
        target_bpm: 115,
        time_signature_num: 3,
        time_signature_den: 4,
        start_time_orig: 0,
        end_time_orig: 156.75,
        start_time_quant: 1.5652,
        end_time_quant: 122.087,
        color: "#d97706",
        section_type: "parte",
      },
    ];
    const cues: CueEvent[] = [
      {
        id: "c_cut",
        text: "Intro",
        display_label: "Intro",
        category: "estrutura",
        event_bar: 2,
        event_beat: 1,
        lead_beats: 2,
        time_quant: 3.1304,
        speak_time_quant: 2.087,
        enabled: true,
        auto_detected: true,
        confidence: 1,
      },
      {
        id: "c_surv",
        text: "Parte A",
        display_label: "Parte A",
        category: "estrutura",
        event_bar: 8,
        event_beat: 1,
        lead_beats: 2,
        time_quant: 12.5217,
        speak_time_quant: 11.4783,
        enabled: true,
        auto_detected: true,
        confidence: 1,
      },
    ];

    const view = projectActiveViewForTrim(regions, cues, 5, 1.5652, 114.2609);
    expect(view.regions[0].start_bar).toBe(1);
    expect(view.regions[0].end_bar).toBe(73);
    expect(view.regions[0].start_time_quant).toBeCloseTo(1.5652, 3);
    expect(view.regions[0].end_time_quant).toBeLessThanOrEqual(114.2609);
    // Cut cue (bar 2 < 6) is excluded; surviving cue (bar 8 -> active bar 3) is kept
    expect(view.cues.map((c) => c.id)).toEqual(["c_surv"]);
    expect(view.cues[0].event_bar).toBe(3);
    expect(view.cues[0].time_quant).toBeCloseTo(4.6956, 2);
  });

  it("allows manual head trim into the music body even when extra negative margin beats are committed", () => {
    const sr = 44100;
    const zoomPps = 28;
    const cases = [
      { tsNum: 2, bpm: 120, committedExtra: 2 },
      { tsNum: 3, bpm: 115, committedExtra: 3 }, // Panda (vs_b816d41685)
      { tsNum: 4, bpm: 120, committedExtra: 4 },
      { tsNum: 5, bpm: 110, committedExtra: 5 },
      { tsNum: 6, bpm: 150, committedExtra: 6 },
    ];

    for (const c of cases) {
      const beatDur = 60 / c.bpm;
      const countInDur = (c.tsNum + c.committedExtra) * beatDur;
      const songDur = 120;
      const sourceSamples = Math.round(songDur * sr);
      const firstBeatSec = 0.06;
      const firstBeatSample = Math.round(firstBeatSec * sr);
      const anchors: Array<[number, number]> = [
        [0, countInDur],
        [sourceSamples, countInDur + songDur],
      ];
      const committedTrim: TrimSettings = {
        enabled: true,
        mode: "manual",
        start_sample: 0,
        end_sample: sourceSamples,
        tail_fade_out_ms: 120,
        extra_head_beats: c.committedExtra,
      };
      const baseInput = {
        isShow: false,
        zoomPps,
        sr,
        sourceSamples,
        totalDurationSec: countInDur + songDur,
        countInDurationSec: countInDur,
        firstBeatSec,
        firstBeatDur: beatDur,
        timeSignatureNum: c.tsNum,
        committedExtraBeats: c.committedExtra,
        headOverhangSec: 0,
        tailOverhangSec: 0,
        trimmedLeadingBars: 0,
        committedTrim,
        autoStartSample: 0,
        autoEndSample: sourceSamples,
        anchors,
      };

      const baseGeom = computeTrimRunwayGeometry({ ...baseInput, draftTrim: committedTrim });

      // 1) Dragging right past Bar 1 into the music body cuts music and tracks handle X accurately
      const targetCanvasX = baseGeom.leftRunwayPx + (countInDur + 8.0) * zoomPps;
      const cutDraft = resolveStartDragUpdate(targetCanvasX, baseGeom, {
        zoomPps,
        firstBeatDur: beatDur,
        committedExtraBeats: c.committedExtra,
        countInDurationSec: countInDur,
        trimmedLeadingBars: 0,
        anchors,
        trimSettings: committedTrim,
      });
      expect(cutDraft.extra_head_beats).toBe(0);
      expect(cutDraft.start_sample).toBeGreaterThan(firstBeatSample);

      const cutGeom = computeTrimRunwayGeometry({ ...baseInput, draftTrim: cutDraft });
      expect(cutGeom.isCuttingMusic).toBe(true);
      expect(Math.abs(cutGeom.draftStartCanvasX - targetCanvasX)).toBeLessThanOrEqual(2);

      // 2) Dragging partway inside committed extra margin only removes margin beats
      const removedBeats = Math.max(1, Math.floor(c.committedExtra / 2));
      const partialX = baseGeom.leftRunwayPx + removedBeats * beatDur * zoomPps;
      const partialDraft = resolveStartDragUpdate(partialX, baseGeom, {
        zoomPps,
        firstBeatDur: beatDur,
        committedExtraBeats: c.committedExtra,
        countInDurationSec: countInDur,
        trimmedLeadingBars: 0,
        anchors,
        trimSettings: committedTrim,
      });
      expect(partialDraft.extra_head_beats).toBe(c.committedExtra - removedBeats);
      expect(partialDraft.start_sample).toBe(0);

      const partialGeom = computeTrimRunwayGeometry({ ...baseInput, draftTrim: partialDraft });
      expect(partialGeom.isRemovingNegBeats).toBe(true);
      expect(partialGeom.isCuttingMusic).toBe(false);
      expect(Math.abs(partialGeom.draftStartCanvasX - partialX)).toBeLessThanOrEqual(2);
    }
  });
});
