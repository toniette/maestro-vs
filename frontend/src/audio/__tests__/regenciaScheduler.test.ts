import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import type { CueEvent, RegenciaSettings, TempoRegion } from "../../types";
import {
  advanceClickBeats,
  bpmToCountInRate,
  expandCountInSteps,
  formatCountInCompactLabel,
} from "../countInPatterns";
import {
  buildRegenciaSchedule,
  buildRegenciaScheduleWithResult,
  composeRegenciaPeaks,
  normalizePhraseKey,
} from "../regenciaScheduler";

interface GoldenFixture {
  bpm_rate_cases: Array<{ bpm: number; expected_rate: string; expected_espeak_wpm: number }>;
  pattern_matrix: Array<{ pattern: string; num: number; words: string[]; offsets: number[] }>;
  schedule_cases: Array<{
    name: string;
    regions: TempoRegion[];
    cues: CueEvent[];
    settings: RegenciaSettings;
    total_duration_sec: number;
    announcement_active: boolean;
    announcement_text: string;
    clip_durations: Record<string, number>;
    expected_texts: string[];
    expected_starts: number[];
    expected_suppressed_ids: string[];
    expected_out_of_window_ids: string[];
    expected_announcement_suppressed: boolean;
  }>;
}

const GOLDEN_PATH = path.resolve(
  __dirname,
  "../../../../engine/tests/fixtures/regencia_count_in_golden.json"
);

describe("regenciaScheduler (Wave 1 golden parity with Python)", () => {
  it("matches shared golden fixture for rates, patterns, and two-pass scheduling (<= 1e-6s)", () => {
    const data = JSON.parse(fs.readFileSync(GOLDEN_PATH, "utf8")) as GoldenFixture;

    for (const c of data.bpm_rate_cases) {
      expect(bpmToCountInRate(c.bpm)).toBe(c.expected_rate);
    }

    for (const p of data.pattern_matrix) {
      const steps = expandCountInSteps(p.pattern, p.num);
      expect(steps.map((s) => s.word)).toEqual(p.words);
      expect(steps.map((s) => s.beat_offset)).toEqual(p.offsets);
    }

    for (const sc of data.schedule_cases) {
      const res = buildRegenciaScheduleWithResult({
        cues: sc.cues,
        regions: sc.regions,
        settings: sc.settings,
        lead_in_bars: 0,
        count_in_bars_config: 0,
        announcement_active: sc.announcement_active,
        announcement_text: sc.announcement_text,
        count_in_start_sec: 0,
        total_duration_sec: sc.total_duration_sec,
        clip_durations: sc.clip_durations,
        loopContext: undefined,
      });
      expect(res.clips.map((c) => c.text), sc.name).toEqual(sc.expected_texts);
      res.clips.forEach((got, idx) => {
        expect(Math.abs(got.start_sec - sc.expected_starts[idx]), `${sc.name}[${idx}]`).toBeLessThanOrEqual(1e-6);
      });
      expect(res.suppressed_cue_ids, sc.name).toEqual(sc.expected_suppressed_ids);
      expect(res.out_of_window_ids, sc.name).toEqual(sc.expected_out_of_window_ids);
      expect(res.announcement_suppressed, sc.name).toBe(sc.expected_announcement_suppressed);
    }
  });

  it("walks Click beats cleanly across Bar 0 gap, fractional beats, and region boundaries", () => {
    const regs: TempoRegion[] = [
      {
        id: "r1", name: "A", start_bar: 1, end_bar: 3,
        original_bpm: 100, target_bpm: 100,
        time_signature_num: 3, time_signature_den: 4,
        start_time_orig: 0, end_time_orig: 3.6,
        start_time_quant: 1.8, end_time_quant: 5.4,
        color: "#d97706", section_type: "parte",
      },
      {
        id: "r2", name: "B", start_bar: 3, end_bar: 6,
        original_bpm: 120, target_bpm: 120,
        time_signature_num: 4, time_signature_den: 4,
        start_time_orig: 3.6, end_time_orig: 9.6,
        start_time_quant: 5.4, end_time_quant: 11.4,
        color: "#0284c7", section_type: "parte",
      },
    ];
    expect(advanceClickBeats(-1, 3, 1, regs)).toEqual({ bar: 1, beat: 1 });
    expect(advanceClickBeats(1, 1, 1.5, regs)).toEqual({ bar: 1, beat: 2.5 });
    expect(advanceClickBeats(2, 2, 3, regs)).toEqual({ bar: 3, beat: 2 });
    expect(formatCountInCompactLabel("bar_1", 4, 30)).toBe("4t");
    expect(formatCountInCompactLabel("bar_1", 4, 120)).toBe("1·2·3·4");
  });

  it("composes 100-bin peaks accurately from mini_peaks", () => {
    const regions: TempoRegion[] = [
      {
        id: "r1", name: "Intro", start_bar: 1, end_bar: 9,
        original_bpm: 120, target_bpm: 120,
        time_signature_num: 4, time_signature_den: 4,
        start_time_orig: 0, end_time_orig: 16,
        start_time_quant: 4, end_time_quant: 20,
        color: "#d97706", section_type: "parte",
      },
    ];
    const sched = buildRegenciaSchedule({
      cues: [
        {
          id: "c1", text: "Refrão", display_label: "Refrão",
          category: "estrutura", cue_kind: "spoken", count_in_pattern: null,
          event_bar: 2, event_beat: 1, lead_beats: 0,
          time_quant: 6, speak_time_quant: 6,
          enabled: true, auto_detected: true, confidence: 1,
        },
      ],
      regions,
      settings: {
        voice: "pt-BR-AntonioNeural", speech_rate: "+0%", include_count_in: false,
        include_structure: true, include_entrances: true, include_solos: true,
        include_fills: true, include_phrases: true, include_breaks: true,
        include_tempo_changes: true, volume: 0.95,
      },
      lead_in_bars: 0,
      count_in_bars_config: 0,
      announcement_active: false,
      announcement_text: "",
      count_in_start_sec: 0,
      total_duration_sec: 10,
      clip_durations: { [normalizePhraseKey("+0%", "Refrão")]: 0.5 },
    });
    const peaks = composeRegenciaPeaks(
      sched,
      { [normalizePhraseKey("+0%", "Refrão")]: Array(15).fill(0.8) },
      10,
      0.5,
      100
    );
    expect(peaks).toHaveLength(100);
    expect(peaks[0]).toBe(0);
    expect(peaks[60]).toBe(0.4);
    expect(peaks[99]).toBe(0);
  });
});
