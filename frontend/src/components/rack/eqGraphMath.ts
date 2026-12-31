import type { EqBandFilterType, EqFilterSlope, EqParams } from "../../types";
import {
  buildBandStage,
  buildHpfStages,
  buildLpfStages,
  evaluateStagesDb,
} from "../../utils/eqResponse";

export const EQ_MIN_HZ = 20;
export const EQ_MAX_HZ = 20000;
export const EQ_DB_RANGE = 30;
export const EQ_GAIN_LIMIT_DB = 24;

export const HPF_MIN_HZ = 20;
export const HPF_MAX_HZ = 400;
export const LPF_MIN_HZ = 1500;
export const LPF_MAX_HZ = 20000;

export const BAND_Q_MIN = 0.4;
export const BAND_Q_MAX = 6.0;
export const NOTCH_Q_MIN = 0.4;
export const NOTCH_Q_MAX = 30.0;
export const NOTCH_Q_DEFAULT = 4.0;

export function getBandQBounds(filterType?: EqBandFilterType): {
  min: number;
  max: number;
  defaultQ: number;
} {
  if (filterType === "notch") {
    return { min: NOTCH_Q_MIN, max: NOTCH_Q_MAX, defaultQ: NOTCH_Q_DEFAULT };
  }
  return { min: BAND_Q_MIN, max: BAND_Q_MAX, defaultQ: 1.0 };
}

export function coerceBandQForType(
  currentQ: number,
  nextType: EqBandFilterType,
  fallbackQ = 1.0
): number {
  const safeQ = Number.isFinite(currentQ) ? currentQ : fallbackQ;
  if (nextType === "notch") {
    return safeQ < 2.0 ? NOTCH_Q_DEFAULT : clamp(safeQ, NOTCH_Q_MIN, NOTCH_Q_MAX);
  }
  return safeQ > BAND_Q_MAX ? fallbackQ : clamp(safeQ, BAND_Q_MIN, BAND_Q_MAX);
}

export function deltaNormToLogQ(
  currentQNorm: number,
  deltaNorm: number,
  minQ: number,
  maxQ: number,
  fine = false
): { norm: number; q: number } {
  const nextNorm = clamp(currentQNorm + deltaNorm, 0, 1);
  const raw = minQ * Math.pow(maxQ / minQ, nextNorm);
  const step = fine ? 0.05 : 0.1;
  const snapped = Math.round(raw / step) * step;
  return {
    norm: nextNorm,
    q: clamp(Number(snapped.toFixed(2)), minQ, maxQ),
  };
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function hzToNormX(hz: number): number {
  const safe = clamp(Number.isFinite(hz) ? hz : EQ_MIN_HZ, EQ_MIN_HZ, EQ_MAX_HZ);
  return Math.log(safe / EQ_MIN_HZ) / Math.log(EQ_MAX_HZ / EQ_MIN_HZ);
}

export function normXToHz(nx: number, minHz = EQ_MIN_HZ, maxHz = EQ_MAX_HZ): number {
  const t = clamp(Number.isFinite(nx) ? nx : 0, 0, 1);
  const raw = EQ_MIN_HZ * Math.pow(EQ_MAX_HZ / EQ_MIN_HZ, t);
  const clamped = clamp(raw, minHz, maxHz);
  if (clamped >= 1000) {
    return clamp(Math.round(clamped / 10) * 10, minHz, maxHz);
  }
  return clamp(Math.round(clamped), minHz, maxHz);
}

export function dbToNormY(db: number): number {
  const safe = clamp(Number.isFinite(db) ? db : 0, -EQ_DB_RANGE, EQ_DB_RANGE);
  return (EQ_DB_RANGE - safe) / (EQ_DB_RANGE * 2);
}

export function normYToDb(ny: number, step = 0.5): number {
  const t = clamp(Number.isFinite(ny) ? ny : 0.5, 0, 1);
  const raw = EQ_DB_RANGE - t * EQ_DB_RANGE * 2;
  const safeStep = step > 0 ? step : 0.5;
  const snapped = Math.round(raw / safeStep) * safeStep;
  return clamp(Number(snapped.toFixed(2)), -EQ_GAIN_LIMIT_DB, EQ_GAIN_LIMIT_DB);
}

export function snapHpfHz(hz: number): number {
  if (!Number.isFinite(hz) || hz <= 21) return HPF_MIN_HZ;
  return Math.round(clamp(hz, HPF_MIN_HZ, HPF_MAX_HZ));
}

export function snapLpfHz(hz: number): number {
  if (!Number.isFinite(hz) || hz >= 19850) return LPF_MAX_HZ;
  return clamp(Math.round(clamp(hz, LPF_MIN_HZ, LPF_MAX_HZ) / 10) * 10, LPF_MIN_HZ, LPF_MAX_HZ);
}

export function computeSingleBandDb(
  band: EqParams["bands"][number],
  freqs: Float64Array,
  sampleRate = 48000
): Float64Array {
  const stage = buildBandStage(sampleRate, band.hz, band.gain_db, band.q, band.filter_type);
  const out = new Float64Array(freqs.length);
  if (stage.isIdentity) return out;
  const stages = [stage];
  for (let i = 0; i < freqs.length; i++) {
    out[i] = evaluateStagesDb(stages, freqs[i], sampleRate);
  }
  return out;
}

export function computeFilterDb(
  kind: "hpf" | "lpf",
  hz: number,
  freqs: Float64Array,
  sampleRate = 48000,
  slope: EqFilterSlope = "18db"
): Float64Array {
  const stages =
    kind === "hpf"
      ? buildHpfStages(sampleRate, hz, slope)
      : buildLpfStages(sampleRate, hz, slope);
  const out = new Float64Array(freqs.length);
  if (stages.length === 0) return out;
  for (let i = 0; i < freqs.length; i++) {
    out[i] = evaluateStagesDb(stages, freqs[i], sampleRate);
  }
  return out;
}
