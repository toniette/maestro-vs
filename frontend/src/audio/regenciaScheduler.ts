import type {
  BlockSpan,
  CueEvent,
  RegenciaSettings,
  SkippedOverlapSlot,
  TempoRegion,
} from "../types";
import { barBeatToQuantTime } from "../utils/timelineGrid";
import {
  COUNT_WORDS_PT,
  DEFAULT_COUNT_IN_PATTERN,
  advanceClickBeats,
  bpmToCountInRate,
  expandCountInSteps,
  getCountInSpanBeats,
} from "./countInPatterns";

export { COUNT_WORDS_PT };

export const OUT_OF_WINDOW_EPS_SEC = -0.005;
export const RESERVATION_PAD_SEC = 0.06;
export const PASS2_MIN_FIT_SEC = 0.25;
export const ANNOUNCEMENT_START_SEC = 0.05;
export const ANNOUNCEMENT_GUARD_SEC = 0.08;

export interface ScheduledRegenciaClip {
  phrase_key: string;
  text: string;
  rate: string;
  start_sec: number;
  max_duration_sec: number;
  gain: number;
  cue_id?: string | null;
  cue_kind?: "spoken" | "count_in" | "announcement";
}

export interface RegenciaScheduleResult {
  clips: ScheduledRegenciaClip[];
  out_of_window_ids: string[];
  suppressed_cue_ids: string[];
  skipped_overlap_slots: SkippedOverlapSlot[];
  block_spans_by_cue_id: Record<string, BlockSpan>;
  announcement_suppressed: boolean;
}

export interface RegenciaLoopContext {
  active: boolean;
  loopStartSec: number;
  loopEndSec: number;
  exiting: boolean;
}

export interface RegenciaScheduleInput {
  cues: CueEvent[];
  regions: TempoRegion[];
  settings: RegenciaSettings;
  lead_in_bars: number;
  count_in_bars_config?: number;
  announcement_active: boolean;
  announcement_text: string;
  count_in_start_sec: number;
  total_duration_sec: number;
  clip_durations: Record<string, number>;
  announcement_is_beep?: boolean;
  total_lead_in_beats?: number;
  loopContext?: RegenciaLoopContext;
}

export function normalizePhraseKey(rate: string, text: string): string {
  return `${(rate || "+0%").trim()}|${(text || "").trim().toLowerCase()}`;
}

function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

function regionForBar(bar: number, regions: TempoRegion[]): TempoRegion {
  for (const reg of regions) {
    if (bar >= reg.start_bar && bar < reg.end_bar) return reg;
  }
  return bar < regions[0].start_bar ? regions[0] : regions[regions.length - 1];
}

function findFreeSlotBeforeDeadline(
  preferredStart: number,
  desiredDur: number,
  deadline: number,
  occupiedIntervals: Array<[number, number]>,
  minFitSec = PASS2_MIN_FIT_SEC
): { startSec: number; availDur: number } | null {
  if (deadline <= 0) return null;

  const sortedOcc = [...occupiedIntervals].sort((a, b) =>
    a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]
  );
  const merged: Array<[number, number]> = [];
  for (const [s0, s1] of sortedOcc) {
    if (s1 <= 0) continue;
    const cs0 = Math.max(0, s0);
    if (merged.length > 0 && cs0 <= merged[merged.length - 1][1]) {
      merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], s1);
    } else {
      merged.push([cs0, s1]);
    }
  }

  const freeGaps: Array<[number, number]> = [];
  let cur = 0;
  for (const [s0, s1] of merged) {
    if (s0 >= deadline) break;
    if (s0 > cur) freeGaps.push([cur, Math.min(deadline, s0)]);
    cur = Math.max(cur, s1);
  }
  if (cur < deadline) freeGaps.push([cur, deadline]);
  if (freeGaps.length === 0) return null;

  let bestRight: { startSec: number; availDur: number } | null = null;
  for (const [g0, g1] of freeGaps) {
    if (g1 <= preferredStart && g1 - g0 < minFitSec) continue;
    if (g0 <= preferredStart && preferredStart < g1) {
      const avail = g1 - preferredStart;
      if (avail >= minFitSec) return { startSec: preferredStart, availDur: avail };
    } else if (g0 > preferredStart) {
      const avail = g1 - g0;
      if (avail >= minFitSec && bestRight === null) {
        bestRight = { startSec: g0, availDur: avail };
      }
    }
  }
  if (bestRight !== null) return bestRight;

  for (let i = freeGaps.length - 1; i >= 0; i--) {
    const [g0, g1] = freeGaps[i];
    if (g1 <= preferredStart + 1e-6) {
      const avail = g1 - g0;
      if (avail >= minFitSec) {
        const startSec = Math.max(g0, g1 - desiredDur);
        return { startSec, availDur: g1 - startSec };
      }
    }
  }

  for (let i = freeGaps.length - 1; i >= 0; i--) {
    const [g0, g1] = freeGaps[i];
    if (g0 < preferredStart) {
      const avail = g1 - g0;
      if (avail >= minFitSec) {
        const startSec = Math.max(g0, g1 - desiredDur);
        return { startSec, availDur: g1 - startSec };
      }
    }
  }

  return null;
}

/**
 * Pure deterministic two-pass mirror of engine/maestro_engine/regencia_scheduler.py:build_regencia_schedule_with_result.
 */
export function buildRegenciaScheduleWithResult(
  input: RegenciaScheduleInput
): RegenciaScheduleResult {
  const {
    cues,
    regions,
    settings,
    announcement_active,
    announcement_text,
    total_duration_sec,
    clip_durations,
    announcement_is_beep = false,
    loopContext,
  } = input;

  const totalLimit = Math.max(0, total_duration_sec);
  if (totalLimit <= 0) {
    return {
      clips: [],
      out_of_window_ids: [],
      suppressed_cue_ids: [],
      skipped_overlap_slots: [],
      block_spans_by_cue_id: {},
      announcement_suppressed: false,
    };
  }

  const clips: ScheduledRegenciaClip[] = [];
  const out_of_window_ids: string[] = [];
  const suppressed_cue_ids: string[] = [];
  const skipped_overlap_slots: SkippedOverlapSlot[] = [];
  const block_spans_by_cue_id: Record<string, BlockSpan> = {};
  let announcement_suppressed = false;

  // --- PASS 1: Hard-Locked Count-In Blocks ---
  const countInEntries: Array<{ blockStart: number; cue: CueEvent }> = [];
  for (const c of cues) {
    if (!c.enabled || c.cue_kind !== "count_in") continue;
    const rawStart =
      regions.length > 0
        ? barBeatToQuantTime(c.event_bar, c.event_beat, regions, false)
        : c.time_quant;
    if (rawStart < OUT_OF_WINDOW_EPS_SEC) {
      out_of_window_ids.push(c.id);
      continue;
    }
    if (rawStart >= totalLimit) continue;
    if (
      loopContext &&
      loopContext.active &&
      !loopContext.exiting &&
      (rawStart < loopContext.loopStartSec - 0.005 || rawStart >= loopContext.loopEndSec - 0.01)
    ) {
      continue;
    }
    countInEntries.push({ blockStart: rawStart, cue: c });
  }

  countInEntries.sort((a, b) =>
    a.blockStart !== b.blockStart
      ? a.blockStart - b.blockStart
      : a.cue.id.localeCompare(b.cue.id)
  );

  const occupiedBeatKeys = new Set<string>();
  const pass1Reservations: Array<[number, number]> = [];
  let earliestCountInStart: number | null = null;

  for (const { blockStart: rawBlockStart, cue } of countInEntries) {
    if (!regions.length) continue;
    const blockStart = Math.max(0, rawBlockStart);
    const startReg = regionForBar(cue.event_bar, regions);
    const patternId = cue.count_in_pattern || DEFAULT_COUNT_IN_PATTERN;
    const steps = expandCountInSteps(patternId, startReg.time_signature_num);
    const spanBeats = getCountInSpanBeats(patternId, startReg.time_signature_num);
    const endPos = advanceClickBeats(cue.event_bar, cue.event_beat, spanBeats, regions);
    const rawBlockEnd = barBeatToQuantTime(endPos.bar, endPos.beat, regions, false);
    const blockEnd = Math.min(totalLimit, Math.max(blockStart, rawBlockEnd));

    block_spans_by_cue_id[cue.id] = {
      start_sec: round6(blockStart),
      end_sec: round6(blockEnd),
    };
    if (earliestCountInStart === null || blockStart < earliestCountInStart) {
      earliestCountInStart = blockStart;
    }

    for (let idx = 0; idx < steps.length; idx++) {
      const step = steps[idx];
      const pos = advanceClickBeats(cue.event_bar, cue.event_beat, step.beat_offset, regions);
      const stepStart = Math.max(0, barBeatToQuantTime(pos.bar, pos.beat, regions, false));
      if (stepStart >= totalLimit) continue;
      if (
        loopContext &&
        loopContext.active &&
        !loopContext.exiting &&
        stepStart >= loopContext.loopEndSec - 0.01
      ) {
        continue;
      }
      const slotKey = `${pos.bar}:${Math.round(pos.beat * 1000)}`;
      if (occupiedBeatKeys.has(slotKey)) {
        skipped_overlap_slots.push({
          cue_id: cue.id,
          bar: pos.bar,
          beat: pos.beat,
          text: step.word,
        });
        continue;
      }
      occupiedBeatKeys.add(slotKey);

      const localReg = regionForBar(pos.bar, regions);
      const localBeatDur = 60 / Math.max(30, localReg.target_bpm);
      let slotGap = localBeatDur;
      if (idx + 1 < steps.length) {
        const nextPos = advanceClickBeats(
          cue.event_bar,
          cue.event_beat,
          steps[idx + 1].beat_offset,
          regions
        );
        const nextStart = Math.max(
          stepStart,
          barBeatToQuantTime(nextPos.bar, nextPos.beat, regions, false)
        );
        slotGap = Math.max(0, nextStart - stepStart);
      }

      const rate = bpmToCountInRate(localReg.target_bpm);
      const pKey = normalizePhraseKey(rate, step.word);
      const maxDur = Math.min(Math.max(0, slotGap - 0.02), localBeatDur * 0.85, totalLimit - stepStart);
      if (maxDur <= 0) continue;

      clips.push({
        phrase_key: pKey,
        text: step.word,
        rate,
        start_sec: round6(stepStart),
        max_duration_sec: round6(maxDur),
        gain: 0.95,
        cue_id: cue.id,
        cue_kind: "count_in",
      });
    }

    pass1Reservations.push([
      Math.max(0, blockStart - RESERVATION_PAD_SEC),
      Math.min(totalLimit, blockEnd + RESERVATION_PAD_SEC),
    ]);
  }

  // --- PASS 1b: Bounded Track Name Announcement ---
  const annClean = (announcement_text || "").trim();
  if (announcement_active && !announcement_is_beep && annClean) {
    const pKey = normalizePhraseKey(settings.speech_rate, annClean);
    const dur = clip_durations[pKey] ?? 0;
    const boundCandidates: number[] = [totalLimit];
    if (earliestCountInStart !== null) {
      boundCandidates.push(earliestCountInStart - ANNOUNCEMENT_GUARD_SEC);
    }
    if (regions.length > 0) {
      boundCandidates.push(regions[0].start_time_quant - ANNOUNCEMENT_GUARD_SEC);
    }
    const safeMaxEnd = Math.min(...boundCandidates);
    const maxDur = safeMaxEnd - ANNOUNCEMENT_START_SEC;
    if (dur <= 0 || maxDur <= 0) {
      announcement_suppressed = true;
    } else {
      clips.push({
        phrase_key: pKey,
        text: annClean,
        rate: settings.speech_rate,
        start_sec: ANNOUNCEMENT_START_SEC,
        max_duration_sec: round6(maxDur),
        gain: 1.0,
        cue_id: null,
        cue_kind: "announcement",
      });
      const annEnd = ANNOUNCEMENT_START_SEC + Math.min(dur, maxDur);
      pass1Reservations.push([0, Math.min(totalLimit, annEnd + RESERVATION_PAD_SEC)]);
    }
  }

  // --- PASS 2: Elastic Regular Spoken Cues ---
  const occupiedIntervals: Array<[number, number]> = pass1Reservations.map(([a, b]) => [a, b]);
  const regularEntries = cues
    .filter((c) => c.enabled && c.cue_kind !== "count_in" && (c.text || "").trim().length > 0)
    .map((cue) => {
      let tEvent: number;
      let tSpeakRaw: number;
      if (regions.length > 0) {
        tEvent = barBeatToQuantTime(cue.event_bar, cue.event_beat, regions, false);
        const evReg = regionForBar(cue.event_bar, regions);
        const leadSec = cue.lead_beats * (60 / Math.max(30, evReg.target_bpm));
        tSpeakRaw = tEvent - leadSec;
      } else {
        tEvent = cue.time_quant;
        tSpeakRaw = cue.speak_time_quant;
      }
      return { cue, tEvent, tSpeakRaw };
    })
    .sort((a, b) => {
      if (a.tSpeakRaw !== b.tSpeakRaw) return a.tSpeakRaw - b.tSpeakRaw;
      if (a.cue.event_bar !== b.cue.event_bar) return a.cue.event_bar - b.cue.event_bar;
      if (a.cue.event_beat !== b.cue.event_beat) return a.cue.event_beat - b.cue.event_beat;
      return a.cue.id.localeCompare(b.cue.id);
    });

  for (const { cue, tEvent, tSpeakRaw } of regularEntries) {
    if (tEvent >= totalLimit) continue;
    // Dynamic lookahead loop suppression: silence forward cues targeting >= loopEndSec - 0.05
    // and loop-straddling pre-roll cues starting before loopStartSec - 0.005 while looping
    if (
      loopContext &&
      loopContext.active &&
      !loopContext.exiting &&
      (tEvent >= loopContext.loopEndSec - 0.05 || tSpeakRaw < loopContext.loopStartSec - 0.005)
    ) {
      continue;
    }

    if (tSpeakRaw < OUT_OF_WINDOW_EPS_SEC && tEvent < PASS2_MIN_FIT_SEC) {
      out_of_window_ids.push(cue.id);
      continue;
    }

    const cueText = cue.text.trim();
    const pKey = normalizePhraseKey(settings.speech_rate, cueText);
    const dur = clip_durations[pKey] ?? 0.5;
    const preferredStart = Math.max(0, tSpeakRaw);
    const deadline = cue.lead_beats > 0 && tEvent > 0 ? Math.min(totalLimit, tEvent) : totalLimit;

    if (cue.lead_beats > 0 && tEvent <= PASS2_MIN_FIT_SEC) {
      out_of_window_ids.push(cue.id);
      continue;
    }

    const placement = findFreeSlotBeforeDeadline(
      preferredStart,
      dur,
      deadline,
      occupiedIntervals,
      PASS2_MIN_FIT_SEC
    );
    if (!placement) {
      if (tSpeakRaw < OUT_OF_WINDOW_EPS_SEC) {
        out_of_window_ids.push(cue.id);
      } else {
        suppressed_cue_ids.push(cue.id);
      }
      continue;
    }

    const { startSec, availDur } = placement;
    if (startSec >= totalLimit) continue;
    const actualDur = Math.min(dur, availDur);

    clips.push({
      phrase_key: pKey,
      text: cueText,
      rate: settings.speech_rate,
      start_sec: round6(startSec),
      max_duration_sec: round6(availDur),
      gain: 1.0,
      cue_id: cue.id,
      cue_kind: "spoken",
    });
    occupiedIntervals.push([
      Math.max(0, startSec - RESERVATION_PAD_SEC),
      Math.min(totalLimit, startSec + actualDur + RESERVATION_PAD_SEC),
    ]);
  }

  clips.sort((a, b) => {
    if (a.start_sec !== b.start_sec) return a.start_sec - b.start_sec;
    const pa = a.cue_kind === "count_in" ? 0 : 1;
    const pb = b.cue_kind === "count_in" ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return (a.cue_id || "").localeCompare(b.cue_id || "");
  });

  return {
    clips,
    out_of_window_ids,
    suppressed_cue_ids,
    skipped_overlap_slots,
    block_spans_by_cue_id,
    announcement_suppressed,
  };
}

/** Compatibility wrapper returning clip list. */
export function buildRegenciaSchedule(input: RegenciaScheduleInput): ScheduledRegenciaClip[] {
  return buildRegenciaScheduleWithResult(input).clips;
}

/**
 * Composite a 900-bin timeline waveform purely in memory from cached 30Hz per-clip mini_peaks (<1ms).
 */
export function composeRegenciaPeaks(
  schedule: ScheduledRegenciaClip[],
  miniPeaksByKey: Record<string, number[]>,
  totalDurationSec: number,
  volume = 1.0,
  numPoints = 900,
  binsPerSec = 30
): number[] {
  const nPts = Math.max(1, Math.round(numPoints));
  const peaks = new Array<number>(nPts).fill(0);
  const totalDur = Math.max(1e-6, totalDurationSec);
  const vol = Math.max(0, volume);

  for (const clip of schedule) {
    const mp = miniPeaksByKey[clip.phrase_key];
    if (!mp || mp.length === 0) continue;
    const clipDur = Math.min(mp.length / binsPerSec, clip.max_duration_sec);
    if (clipDur <= 0) continue;
    const nMp = Math.min(mp.length, Math.max(1, Math.round(clipDur * binsPerSec)));
    const scale = Math.min(1, clip.gain * vol);

    for (let i = 0; i < nMp; i++) {
      const val = mp[i] * scale;
      if (val <= 0) continue;
      const t0 = clip.start_sec + i / binsPerSec;
      const t1 = Math.min(clip.start_sec + clipDur, clip.start_sec + (i + 1) / binsPerSec);
      const idx0 = Math.max(0, Math.min(nPts - 1, Math.floor((t0 / totalDur) * nPts)));
      const idx1 = Math.max(idx0, Math.min(nPts - 1, Math.floor((t1 / totalDur) * nPts)));
      for (let j = idx0; j <= idx1; j++) {
        if (val > peaks[j]) peaks[j] = val;
      }
    }
  }

  return peaks.map((p) => Math.round(Math.min(1, p) * 10000) / 10000);
}
