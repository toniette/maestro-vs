import type { CueEvent, TempoRegion } from "../types";

export interface SnappedBarBeat {
  event_bar: number;
  event_beat: number;
  time_quant: number;
  speak_time_quant: number;
}

/**
 * Zero-less negative bar/beat conversion (..., -3, -2, -1, 1, 2, ... — no Bar 0).
 * Example (4/4): beatsBefore=1 -> { bar: -1, beat: 4 }, beatsBefore=4 -> { bar: -1, beat: 1 }, beatsBefore=6 -> { bar: -2, beat: 3 }.
 */
export function beatsBeforeBar1ToBarBeat(
  beatsBefore: number,
  timeSignatureNum: number
): { bar: number; beat: number } {
  const n = Math.max(1, Math.round(timeSignatureNum));
  const b = Math.max(1, Math.round(beatsBefore));
  const bar = -Math.ceil(b / n);
  const beat = ((n - (b % n)) % n) + 1;
  return { bar, beat };
}

export function formatNegativeBarBeat(bar: number, beat: number): string {
  return `${bar}:${beat}`;
}

/**
 * Pure mirror of backend `tempo_quantizer.py:bar_beat_to_quant_time`.
 * Regions use half-open 1-indexed bars [start_bar, end_bar). Zero-less for bar < 0.
 */
export function barBeatToQuantTime(
  bar: number,
  beat: number,
  regions: TempoRegion[],
  clampZero = true
): number {
  if (!regions.length) return 0;
  for (const reg of regions) {
    if (bar >= reg.start_bar && bar < reg.end_bar) {
      const barOffset = bar - reg.start_bar;
      const beatDur = 60 / Math.max(30, reg.target_bpm);
      const beatsIntoReg = barOffset * reg.time_signature_num + (beat - 1);
      return Number((reg.start_time_quant + beatsIntoReg * beatDur).toFixed(4));
    }
  }

  const first = regions[0];
  if (bar < first.start_bar) {
    const beatDur = 60 / Math.max(30, first.target_bpm);
    const beatsBefore =
      bar < 0
        ? (-bar) * first.time_signature_num - (beat - 1)
        : (first.start_bar - bar) * first.time_signature_num - (beat - 1);
    const tVal = first.start_time_quant - beatsBefore * beatDur;
    return Number((clampZero ? Math.max(0, tVal) : tVal).toFixed(4));
  }

  const last = regions[regions.length - 1];
  const beatDur = 60 / Math.max(30, last.target_bpm);
  const beatsAfter = (bar - last.end_bar) * last.time_signature_num + (beat - 1);
  return Number((last.end_time_quant + beatsAfter * beatDur).toFixed(4));
}

export function computeCueTimes(
  bar: number,
  beat: number,
  leadBeats: number,
  regions: TempoRegion[]
): { time_quant: number; speak_time_quant: number } {
  if (!regions.length) return { time_quant: 0, speak_time_quant: 0 };
  const timeQuant = barBeatToQuantTime(bar, beat, regions, false);
  let remaining = Math.max(0, leadBeats);
  let curT = timeQuant;

  if (remaining > 0) {
    let idx = regions.findIndex((r) => bar >= r.start_bar && bar < r.end_bar);
    if (idx < 0) {
      if (bar < regions[0].start_bar) {
        idx = 0;
      } else {
        const last = regions[regions.length - 1];
        const lastBeatDur = 60 / Math.max(30, last.target_bpm);
        const availAfter = Math.max(0, (curT - last.end_time_quant) / lastBeatDur);
        if (availAfter >= remaining - 1e-9) {
          curT -= remaining * lastBeatDur;
          remaining = 0;
        } else {
          curT = last.end_time_quant;
          remaining -= availAfter;
          idx = regions.length - 1;
        }
      }
    }

    while (remaining > 1e-9) {
      const reg = regions[Math.max(0, idx)];
      const beatDur = 60 / Math.max(30, reg.target_bpm);
      if (idx <= 0 || curT <= reg.start_time_quant + 1e-9) {
        if (idx <= 0) {
          curT -= remaining * beatDur;
          remaining = 0;
          break;
        }
        idx -= 1;
        continue;
      }
      const avail = Math.max(0, (curT - reg.start_time_quant) / beatDur);
      if (avail >= remaining - 1e-9) {
        curT -= remaining * beatDur;
        remaining = 0;
      } else {
        curT = reg.start_time_quant;
        remaining -= avail;
        idx -= 1;
      }
    }
  }

  const speakQuant = Number(curT.toFixed(4));
  return { time_quant: timeQuant, speak_time_quant: speakQuant };
}

/**
 * Inverse map from quantized timeline seconds to the nearest whole beat (1..time_signature_num),
 * handling multi-BPM / multi-meter regions, boundary rollover into the next region's downbeat,
 * and optional zero-less negative lead-in bars (when leadInBeats > 0).
 */
export function quantTimeToSnappedBarBeat(
  tSec: number,
  regions: TempoRegion[],
  totalDurationSec: number,
  leadBeats = 2,
  leadInBeats = 0
): SnappedBarBeat {
  if (!regions.length) {
    return { event_bar: 1, event_beat: 1, time_quant: 0, speak_time_quant: 0 };
  }

  const first = regions[0];
  const last = regions[regions.length - 1];
  const safeLeadInBeats = Math.max(0, Math.round(leadInBeats || 0));
  const beatDurFirst = 60 / Math.max(30, first.target_bpm);
  const minT =
    safeLeadInBeats > 0
      ? Math.max(0, first.start_time_quant - safeLeadInBeats * beatDurFirst)
      : first.start_time_quant;
  const maxT = Math.max(minT, Math.min(last.end_time_quant, totalDurationSec - 0.01));
  const clamped = Math.max(minT, Math.min(maxT - 1e-6, tSec));

  // Negative lead-in region (zero-less ..., -2, -1)
  if (safeLeadInBeats > 0 && clamped < first.start_time_quant - 1e-6) {
    const rawBeatsBefore = (first.start_time_quant - clamped) / beatDurFirst;
    const snappedBefore = Math.max(1, Math.min(safeLeadInBeats, Math.round(rawBeatsBefore)));
    if (rawBeatsBefore < 0.5) {
      const { time_quant, speak_time_quant } = computeCueTimes(first.start_bar, 1, leadBeats, regions);
      return { event_bar: first.start_bar, event_beat: 1, time_quant, speak_time_quant };
    }
    const neg = beatsBeforeBar1ToBarBeat(snappedBefore, first.time_signature_num);
    const { time_quant, speak_time_quant } = computeCueTimes(neg.bar, neg.beat, leadBeats, regions);
    return { event_bar: neg.bar, event_beat: neg.beat, time_quant, speak_time_quant };
  }

  let regIdx = regions.findIndex(
    (r) => clamped >= r.start_time_quant - 1e-6 && clamped < r.end_time_quant
  );
  if (regIdx < 0) {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < regions.length; i++) {
      const r = regions[i];
      const dist =
        clamped < r.start_time_quant
          ? r.start_time_quant - clamped
          : clamped >= r.end_time_quant
          ? clamped - r.end_time_quant
          : 0;
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    regIdx = bestIdx;
  }

  const reg = regions[regIdx];
  const beatDur = 60 / Math.max(30, reg.target_bpm);
  const totalBeatsInReg = Math.max(1, (reg.end_bar - reg.start_bar) * reg.time_signature_num);
  const rawBeat = (clamped - reg.start_time_quant) / beatDur;
  const snappedBeat = Math.max(0, Math.round(rawBeat));

  let targetBar: number;
  let targetBeat: number;
  let targetReg = reg;

  if (snappedBeat >= totalBeatsInReg) {
    if (regIdx + 1 < regions.length) {
      targetReg = regions[regIdx + 1];
      targetBar = targetReg.start_bar;
      targetBeat = 1;
    } else {
      targetBar = Math.max(reg.start_bar, reg.end_bar - 1);
      targetBeat = reg.time_signature_num;
    }
  } else {
    const barOffset = Math.floor(snappedBeat / reg.time_signature_num);
    targetBar = reg.start_bar + barOffset;
    targetBeat = 1 + (snappedBeat - barOffset * reg.time_signature_num);
  }

  let { time_quant, speak_time_quant } = computeCueTimes(targetBar, targetBeat, leadBeats, regions);

  // Ensure snapped beat never crosses beyond totalDurationSec - 0.01 (backend drops cues there)
  while (time_quant >= totalDurationSec - 0.01 && (targetBar > first.start_bar || targetBeat > 1)) {
    if (targetBeat > 1) {
      targetBeat -= 1;
    } else {
      targetBar = targetBar === 1 ? -1 : targetBar - 1;
      const prevReg =
        regions.find((r) => targetBar >= r.start_bar && targetBar < r.end_bar) ?? first;
      targetBeat = prevReg.time_signature_num;
    }
    const recomputed = computeCueTimes(targetBar, targetBeat, leadBeats, regions);
    time_quant = recomputed.time_quant;
    speak_time_quant = recomputed.speak_time_quant;
  }

  return {
    event_bar: targetBar,
    event_beat: targetBeat,
    time_quant,
    speak_time_quant,
  };
}

/**
 * Returns true when two region arrays have identical timing/bar geometry
 * (ignoring metadata-only changes such as region name or color).
 */
export function regionsTimingEqual(a: TempoRegion[], b: TempoRegion[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ra = a[i];
    const rb = b[i];
    if (
      ra.start_bar !== rb.start_bar ||
      ra.end_bar !== rb.end_bar ||
      ra.time_signature_num !== rb.time_signature_num ||
      ra.time_signature_den !== rb.time_signature_den ||
      Math.abs(ra.target_bpm - rb.target_bpm) > 1e-4
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Change a region's time signature while preserving its total beat count (and re-packing
 * subsequent regions' start_bar/end_bar contiguously) so switching e.g. 4/4 -> 3/4 never
 * speeds up or slows down the audio by 33%.
 */
export function changeRegionMeterPreservingBeats(
  regions: TempoRegion[],
  regionId: string,
  newNum: number,
  newDen: number
): TempoRegion[] {
  const safeNum = Math.max(1, Math.round(newNum));
  const safeDen = Math.max(1, Math.round(newDen));
  let cursor = 1;
  let timeCursor = regions.length > 0 ? regions[0].start_time_quant : 0;
  return regions.map((r) => {
    const oldBars = Math.max(1, r.end_bar - r.start_bar);
    const beatDur = 60 / Math.max(30, r.target_bpm);
    if (r.id === regionId) {
      const oldBeats = oldBars * Math.max(1, r.time_signature_num);
      const newBars = Math.max(1, Math.round(oldBeats / safeNum));
      const newStartTime = Number(timeCursor.toFixed(4));
      const newEndTime = Number((newStartTime + newBars * safeNum * beatDur).toFixed(4));
      const updated: TempoRegion = {
        ...r,
        start_bar: cursor,
        end_bar: cursor + newBars,
        start_time_quant: newStartTime,
        end_time_quant: newEndTime,
        time_signature_num: safeNum,
        time_signature_den: safeDen,
      };
      cursor += newBars;
      timeCursor = newEndTime;
      return updated;
    }
    const origDur = Math.max(0.01, r.end_time_quant - r.start_time_quant);
    const newStartTime = Number(timeCursor.toFixed(4));
    const newEndTime = Number((newStartTime + origDur).toFixed(4));
    const shifted: TempoRegion = {
      ...r,
      start_bar: cursor,
      end_bar: cursor + oldBars,
      start_time_quant: newStartTime,
      end_time_quant: newEndTime,
    };
    cursor += oldBars;
    timeCursor = newEndTime;
    return shifted;
  });
}

/**
 * Exact frontend mirror of backend pipeline.py:_active_view_for_project.
 * Projects unshifted project regions & cues into the active trimmed playback window,
 * clamping region end_time_quant cleanly to totalDurationSec when tail is trimmed.
 */
export function projectActiveViewForTrim(
  regions: TempoRegion[],
  cues: CueEvent[],
  trimmedLeadingBars: number,
  leadInSec: number,
  totalDurationSec: number
): { regions: TempoRegion[]; cues: CueEvent[]; activeBarQuantStartSec: number } {
  if (!regions.length) {
    return { regions, cues, activeBarQuantStartSec: 0 };
  }
  const safeLead = Math.max(0, leadInSec);
  const safeTotal = Math.max(safeLead + 0.05, totalDurationSec);
  const trimBars = Math.max(0, Math.round(trimmedLeadingBars || 0));

  if (trimBars <= 0) {
    const clampedRegs = regions.map((r) => ({
      ...r,
      end_time_quant: Number(Math.min(safeTotal, Math.max(r.start_time_quant + 0.01, r.end_time_quant)).toFixed(4)),
    }));
    const clampedCues = cues.filter((c) => c.time_quant < safeTotal - 0.01);
    return { regions: clampedRegs, cues: clampedCues, activeBarQuantStartSec: 0 };
  }

  const firstActiveBar = 1 + trimBars;
  const activeBarQuantStartSec = Math.max(
    0,
    barBeatToQuantTime(firstActiveBar, 1, regions) - safeLead
  );

  const activeRegs: TempoRegion[] = [];
  for (const r of regions) {
    if (r.end_bar <= firstActiveBar) continue;
    const newStartBar = Math.max(1, r.start_bar - trimBars);
    const newEndBar = Math.max(newStartBar + 1, r.end_bar - trimBars);
    const newStartT = Number(Math.max(safeLead, r.start_time_quant - activeBarQuantStartSec).toFixed(4));
    const newEndT = Number(
      Math.min(safeTotal, Math.max(newStartT + 0.01, r.end_time_quant - activeBarQuantStartSec)).toFixed(4)
    );
    activeRegs.push({
      ...r,
      start_bar: newStartBar,
      end_bar: newEndBar,
      start_time_quant: newStartT,
      end_time_quant: newEndT,
    });
  }

  const resolvedRegs = activeRegs.length > 0 ? activeRegs : regions;
  const activeCues: CueEvent[] = [];
  for (const c of cues) {
    if (c.event_bar < 0) {
      const leadBeats = c.cue_kind === "count_in" ? 0 : c.lead_beats;
      const { time_quant, speak_time_quant } = computeCueTimes(
        c.event_bar,
        c.event_beat,
        leadBeats,
        resolvedRegs
      );
      if (time_quant >= safeTotal - 0.01) continue;
      activeCues.push({ ...c, time_quant, speak_time_quant });
      continue;
    }
    if (c.event_bar < firstActiveBar) continue;
    const newBar = c.event_bar - trimBars;
    const leadBeats = c.cue_kind === "count_in" ? 0 : c.lead_beats;
    const { time_quant, speak_time_quant } = computeCueTimes(
      newBar,
      c.event_beat,
      leadBeats,
      resolvedRegs
    );
    if (time_quant >= safeTotal - 0.01) continue;
    activeCues.push({
      ...c,
      event_bar: newBar,
      time_quant,
      speak_time_quant,
    });
  }

  return {
    regions: resolvedRegs,
    cues: activeCues,
    activeBarQuantStartSec,
  };
}

/** Convenience alias for Wave 1 dual-frame terminology. */
export const projectCuesForActiveView = projectActiveViewForTrim;
