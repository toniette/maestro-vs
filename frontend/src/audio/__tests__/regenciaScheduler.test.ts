import { describe, expect, it } from "vitest";
import type { CueEvent, RegenciaSettings, TempoRegion } from "../../types";
import {
  buildRegenciaSchedule,
  composeRegenciaPeaks,
  normalizePhraseKey,
} from "../regenciaScheduler";

const GOLDEN_REGIONS: TempoRegion[] = [
  {
    id: "r1",
    name: "Intro",
    start_bar: 1,
    end_bar: 9,
    start_time_orig: 0.0,
    end_time_orig: 16.0,
    start_time_quant: 4.0,
    end_time_quant: 20.0,
    original_bpm: 120.0,
    target_bpm: 120.0,
    time_signature_num: 4,
    time_signature_den: 4,
    color: "#d97706",
    section_type: "intro",
  },
];

const GOLDEN_CUES: CueEvent[] = [
  {
    id: "c_intro",
    text: "Intro",
    display_label: "Intro",
    category: "estrutura",
    event_bar: 1,
    event_beat: 1,
    lead_beats: 2,
    time_quant: 4.0,
    speak_time_quant: 0.2,
    enabled: true,
    auto_detected: true,
    confidence: 1,
  },
  {
    id: "c_refrao",
    text: "Refrão",
    display_label: "Refrão",
    category: "estrutura",
    event_bar: 5,
    event_beat: 1,
    lead_beats: 2,
    time_quant: 12.0,
    speak_time_quant: 11.0,
    enabled: true,
    auto_detected: true,
    confidence: 1,
  },
  {
    id: "c_bat",
    text: "Entra bateria",
    display_label: "Entra bateria",
    category: "entrada",
    event_bar: 5,
    event_beat: 1,
    lead_beats: 1.6,
    time_quant: 12.0,
    speak_time_quant: 11.2,
    enabled: true,
    auto_detected: true,
    confidence: 1,
  },
  {
    id: "c_tail",
    text: "Final",
    display_label: "Final",
    category: "estrutura",
    event_bar: 12,
    event_beat: 1,
    lead_beats: 2,
    time_quant: 26.0,
    speak_time_quant: 25.0,
    enabled: true,
    auto_detected: true,
    confidence: 1,
  },
];

describe("regenciaScheduler (golden parity with Python)", () => {
  it("matches backend sequential schedule, announcement guard, and no 0.55s merge", () => {
    const settings: RegenciaSettings = {
      voice: "pt-BR-AntonioNeural",
      speech_rate: "+10%",
      volume: 0.95,
      include_count_in: true,
      announce_track_name: true,
      track_name_text: "Minha Música",
      include_structure: true,
      include_entrances: true,
      include_solos: true,
      include_fills: true,
      include_phrases: true,
      include_breaks: true,
      include_tempo_changes: true,
    };
    const durations: Record<string, number> = {
      [normalizePhraseKey("+10%", "Minha Música")]: 1.2,
      [normalizePhraseKey("+18%", "Um")]: 0.22,
      [normalizePhraseKey("+18%", "Dois")]: 0.24,
      [normalizePhraseKey("+18%", "Três")]: 0.24,
      [normalizePhraseKey("+18%", "Quatro")]: 0.26,
      [normalizePhraseKey("+10%", "Intro")]: 0.45,
      [normalizePhraseKey("+10%", "Refrão")]: 0.5,
      [normalizePhraseKey("+10%", "Entra bateria")]: 0.7,
    };

    const sched = buildRegenciaSchedule({
      cues: GOLDEN_CUES,
      regions: GOLDEN_REGIONS,
      settings,
      lead_in_bars: 2,
      count_in_bars_config: 1,
      announcement_active: true,
      announcement_text: "Minha Música",
      count_in_start_sec: 2.0,
      total_duration_sec: 20.0,
      clip_durations: durations,
      announcement_is_beep: false,
    });

    expect(sched.map((s) => s.text)).toEqual([
      "Minha Música",
      "Um",
      "Dois",
      "Três",
      "Quatro",
      "Intro",
      "Refrão",
      "Entra bateria",
    ]);
    expect(sched[0].start_sec).toBe(0.05);
    expect(sched[0].max_duration_sec).toBe(1.87);
    expect(sched[1].start_sec).toBe(2.0);
    expect(sched[4].start_sec).toBe(3.5);
    expect(sched[5].start_sec).toBeCloseTo(1.4, 6);
    expect(sched[6].start_sec).toBeCloseTo(11.0, 6);
    expect(sched[7].start_sec).toBeCloseTo(11.56, 6);
  });

  it("composes 900-bin (or custom) peaks accurately from mini_peaks", () => {
    const pKey = normalizePhraseKey("+0%", "Refrão");
    const sched = buildRegenciaSchedule({
      cues: [
        {
          id: "c1",
          text: "Refrão",
          display_label: "Refrão",
          category: "estrutura",
          event_bar: 2,
          event_beat: 1,
          lead_beats: 0,
          time_quant: 5.0,
          speak_time_quant: 5.0,
          enabled: true,
          auto_detected: true,
          confidence: 1,
        },
      ],
      regions: GOLDEN_REGIONS,
      settings: {
        voice: "pt-BR-AntonioNeural",
        speech_rate: "+0%",
        volume: 0.5,
        include_count_in: false,
        announce_track_name: false,
        track_name_text: "",
        include_structure: true,
        include_entrances: true,
        include_solos: true,
        include_fills: true,
        include_phrases: true,
        include_breaks: true,
        include_tempo_changes: true,
      },
      lead_in_bars: 0,
      count_in_bars_config: 0,
      announcement_active: false,
      announcement_text: "",
      count_in_start_sec: 0,
      total_duration_sec: 10.0,
      clip_durations: { [pKey]: 0.5 },
    });

    const peaks = composeRegenciaPeaks(
      sched,
      { [pKey]: new Array<number>(15).fill(0.8) },
      10.0,
      0.5,
      100
    );
    expect(peaks).toHaveLength(100);
    expect(peaks[0]).toBe(0);
    expect(peaks[50]).toBe(0.4);
    expect(peaks[99]).toBe(0);
  });

  it("matches backend negative-bar extra_head_beats parity (2, 4, 8 beats)", () => {
    const settingsNoAnn: RegenciaSettings = {
      voice: "pt-BR-AntonioNeural",
      speech_rate: "+10%",
      volume: 0.95,
      include_count_in: true,
      announce_track_name: false,
      track_name_text: "",
      include_structure: true,
      include_entrances: true,
      include_solos: true,
      include_fills: true,
      include_phrases: true,
      include_breaks: true,
      include_tempo_changes: true,
    };
    const settingsAnn: RegenciaSettings = {
      ...settingsNoAnn,
      announce_track_name: true,
      track_name_text: "Minha Música",
    };
    const durations: Record<string, number> = {
      [normalizePhraseKey("+10%", "Minha Música")]: 1.2,
      [normalizePhraseKey("+18%", "Um")]: 0.22,
      [normalizePhraseKey("+18%", "Dois")]: 0.24,
      [normalizePhraseKey("+18%", "Três")]: 0.24,
      [normalizePhraseKey("+18%", "Quatro")]: 0.26,
      [normalizePhraseKey("+10%", "Intro")]: 0.45,
    };

    // Case A: 2 extra beats (< 1 full bar) -> Click-only
    const sched2 = buildRegenciaSchedule({
      cues: [],
      regions: [{ ...GOLDEN_REGIONS[0], start_time_quant: 1.0, end_time_quant: 17.0 }],
      settings: settingsNoAnn,
      lead_in_bars: 1,
      count_in_bars_config: 0,
      announcement_active: false,
      announcement_text: "",
      count_in_start_sec: 0.0,
      total_duration_sec: 17.0,
      clip_durations: durations,
      total_lead_in_beats: 2,
    });
    expect(sched2).toEqual([]);

    // Case B: 4 extra beats (== 1 full bar, count_in_bars=0) -> spoken count-in auto-activates at -1:1 (0.0s)
    const sched4 = buildRegenciaSchedule({
      cues: [],
      regions: [{ ...GOLDEN_REGIONS[0], start_time_quant: 2.0, end_time_quant: 18.0 }],
      settings: settingsNoAnn,
      lead_in_bars: 1,
      count_in_bars_config: 0,
      announcement_active: false,
      announcement_text: "",
      count_in_start_sec: 0.0,
      total_duration_sec: 18.0,
      clip_durations: durations,
      total_lead_in_beats: 4,
    });
    expect(sched4.map((s) => s.text)).toEqual(["Um", "Dois", "Três", "Quatro"]);
    expect(sched4.map((s) => s.start_sec)).toEqual([0.0, 0.5, 1.0, 1.5]);

    // Case C: 8 extra beats (count_in_bars=0) + announcement fixed at 0.05s, count-in anchored at -1:1 (2.0s)
    const sched8 = buildRegenciaSchedule({
      cues: [GOLDEN_CUES[0]],
      regions: GOLDEN_REGIONS,
      settings: settingsAnn,
      lead_in_bars: 2,
      count_in_bars_config: 0,
      announcement_active: true,
      announcement_text: "Minha Música",
      count_in_start_sec: 2.0,
      total_duration_sec: 20.0,
      clip_durations: durations,
      total_lead_in_beats: 8,
    });
    expect(sched8.map((s) => s.text)).toEqual([
      "Minha Música",
      "Um",
      "Dois",
      "Três",
      "Quatro",
      "Intro",
    ]);
    expect(sched8[0].start_sec).toBe(0.05);
    expect(sched8.slice(1, 5).map((s) => s.start_sec)).toEqual([2.0, 2.5, 3.0, 3.5]);
    expect(sched8[5].start_sec).toBeCloseTo(1.4, 6);
  });
});
