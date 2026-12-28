import type { TempoRegion } from "../types";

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
  regions: TempoRegion[]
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
    return Number(Math.max(0, first.start_time_quant - beatsBefore * beatDur).toFixed(4));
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
  const timeQuant = barBeatToQuantTime(bar, beat, regions);
  const targetReg =
    regions.find((r) => bar >= r.start_bar && bar < r.end_bar) ??
    regions[regions.length - 1];
  const beatDur = targetReg ? 60 / Math.max(30, targetReg.target_bpm) : 0.5;
  const speakQuant = Number(Math.max(0, timeQuant - Math.max(0, leadBeats) * beatDur).toFixed(4));
  return { time_quant: timeQuant, speak_time_quant: speakQuant };
}

/**
 * Inverse map from quantized timeline seconds to the nearest whole beat (1..time_signature_num),
 * handling multi-BPM / multi-meter regions, boundary rollover into the next region's downbeat,
 * and strict clamping inside [Bar 1 Beat 1, totalDurationSec - 0.01).
 */
export function quantTimeToSnappedBarBeat(
  tSec: number,
  regions: TempoRegion[],
  totalDurationSec: number,
  leadBeats = 2
): SnappedBarBeat {
  if (!regions.length) {
    return { event_bar: 1, event_beat: 1, time_quant: 0, speak_time_quant: 0 };
  }

  const first = regions[0];
  const last = regions[regions.length - 1];
  const minT = first.start_time_quant;
  const maxT = Math.max(minT, Math.min(last.end_time_quant, totalDurationSec - 0.01));
  const clamped = Math.max(minT, Math.min(maxT - 1e-6, tSec));

  let regIdx = regions.findIndex(
    (r) => clamped >= r.start_time_quant - 1e-6 && clamped < r.end_time_quant
  );
  if (regIdx < 0) regIdx = regions.length - 1;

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
      targetBar -= 1;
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
