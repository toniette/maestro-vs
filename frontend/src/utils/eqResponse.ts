import type { EqBandFilterType, EqFilterSlope, EqParams, MasterEqParams } from "../types";
import { canonicalEqSlope, isEqHpfActive, isEqLpfActive } from "./dspParams";

const BUTTER6_QS = [
  0.5176380902050415,
  Math.SQRT1_2,
  1.9318516525781366,
] as const;

const BUTTER8_QS = [
  0.5097955791041592,
  0.6013448869350453,
  0.8999762231364157,
  2.562915447741506,
] as const;

export interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
  isIdentity: boolean;
}

const SQRT_2_INV = Math.SQRT1_2;

export function makeIdentityBiquad(): BiquadCoeffs {
  return { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0, isIdentity: true };
}

function normalizeCoeffs(
  b0: number,
  b1: number,
  b2: number,
  a0: number,
  a1: number,
  a2: number
): BiquadCoeffs {
  const inv = Math.abs(a0) > 1e-18 ? 1 / a0 : 1;
  return {
    b0: b0 * inv,
    b1: b1 * inv,
    b2: b2 * inv,
    a1: a1 * inv,
    a2: a2 * inv,
    isIdentity: false,
  };
}

function clampedOmega(sr: number, hz: number): [number, number] {
  const nyq = sr * 0.49;
  const f = Math.max(1, Math.min(Math.max(nyq, 20), hz));
  const w0 = (2 * Math.PI * f) / Math.max(sr, 1);
  return [Math.sin(w0), Math.cos(w0)];
}

export function setHpf1st(sr: number, hz: number): BiquadCoeffs {
  const f = Math.max(1, Math.min(Math.max(sr * 0.49, 20), hz));
  const k = Math.tan((Math.PI * f) / Math.max(sr, 1));
  return normalizeCoeffs(1, -1, 0, 1 + k, k - 1, 0);
}

export function setLpf1st(sr: number, hz: number): BiquadCoeffs {
  const f = Math.max(1, Math.min(Math.max(sr * 0.49, 20), hz));
  const k = Math.tan((Math.PI * f) / Math.max(sr, 1));
  return normalizeCoeffs(k, k, 0, 1 + k, k - 1, 0);
}

export function setHpf(sr: number, hz: number, q: number): BiquadCoeffs {
  const [sinW, cosW] = clampedOmega(sr, hz);
  const alpha = sinW / (2 * Math.max(q, 0.05));
  const b0 = (1 + cosW) * 0.5;
  return normalizeCoeffs(b0, -(1 + cosW), b0, 1 + alpha, -2 * cosW, 1 - alpha);
}

export function setLpf(sr: number, hz: number, q: number): BiquadCoeffs {
  const [sinW, cosW] = clampedOmega(sr, hz);
  const alpha = sinW / (2 * Math.max(q, 0.05));
  const b0 = (1 - cosW) * 0.5;
  return normalizeCoeffs(b0, 1 - cosW, b0, 1 + alpha, -2 * cosW, 1 - alpha);
}

export function setPeak(sr: number, hz: number, q: number, gainDb: number): BiquadCoeffs {
  if (Math.abs(gainDb) < 1e-4) return makeIdentityBiquad();
  const a = Math.pow(10, gainDb / 40);
  const [sinW, cosW] = clampedOmega(sr, hz);
  const alpha = sinW / (2 * Math.max(0.4, Math.min(12.0, q)));
  return normalizeCoeffs(
    1 + alpha * a,
    -2 * cosW,
    1 - alpha * a,
    1 + alpha / a,
    -2 * cosW,
    1 - alpha / a
  );
}

export function setNotch(sr: number, hz: number, q: number): BiquadCoeffs {
  const [sinW, cosW] = clampedOmega(sr, hz);
  const alpha = sinW / (2 * Math.max(0.4, Math.min(30.0, q)));
  return normalizeCoeffs(1, -2 * cosW, 1, 1 + alpha, -2 * cosW, 1 - alpha);
}

export function setLowShelfQ(sr: number, hz: number, q: number, gainDb: number): BiquadCoeffs {
  if (Math.abs(gainDb) < 1e-4) return makeIdentityBiquad();
  const a = Math.pow(10, gainDb / 40);
  const [sinW, cosW] = clampedOmega(sr, hz);
  const clampedQ = Math.max(0.4, Math.min(1.4, q));
  const alpha = sinW / (2 * clampedQ);
  const twoSqrtAAlpha = 2 * Math.sqrt(a) * alpha;
  return normalizeCoeffs(
    a * (a + 1 - (a - 1) * cosW + twoSqrtAAlpha),
    2 * a * (a - 1 - (a + 1) * cosW),
    a * (a + 1 - (a - 1) * cosW - twoSqrtAAlpha),
    a + 1 + (a - 1) * cosW + twoSqrtAAlpha,
    -2 * (a - 1 + (a + 1) * cosW),
    a + 1 + (a - 1) * cosW - twoSqrtAAlpha
  );
}

export function setHighShelfQ(sr: number, hz: number, q: number, gainDb: number): BiquadCoeffs {
  if (Math.abs(gainDb) < 1e-4) return makeIdentityBiquad();
  const a = Math.pow(10, gainDb / 40);
  const [sinW, cosW] = clampedOmega(sr, hz);
  const clampedQ = Math.max(0.4, Math.min(1.4, q));
  const alpha = sinW / (2 * clampedQ);
  const twoSqrtAAlpha = 2 * Math.sqrt(a) * alpha;
  return normalizeCoeffs(
    a * (a + 1 + (a - 1) * cosW + twoSqrtAAlpha),
    -2 * a * (a - 1 + (a + 1) * cosW),
    a * (a + 1 + (a - 1) * cosW - twoSqrtAAlpha),
    a + 1 - (a - 1) * cosW + twoSqrtAAlpha,
    2 * (a - 1 - (a + 1) * cosW),
    a + 1 - (a - 1) * cosW - twoSqrtAAlpha
  );
}

/**
 * Matches dsp_core/src/filters.rs configure_hpf_bank for 6/12/18/24/48 dB/oct (default 18 dB/oct).
 */
export function buildHpfStages(
  sr: number,
  hz: number,
  slope: EqFilterSlope = "18db"
): BiquadCoeffs[] {
  if (!Number.isFinite(hz) || hz <= 20.5) return [];
  const s = canonicalEqSlope(slope);
  if (s === "6db") return [setHpf1st(sr, hz)];
  if (s === "12db") return [setHpf(sr, hz, SQRT_2_INV)];
  if (s === "24db") {
    return [
      setHpf(sr, hz, 0.541196100146197),
      setHpf(sr, hz, 1.3065629648763766),
    ];
  }
  if (s === "36db") {
    return BUTTER6_QS.map((q) => setHpf(sr, hz, q));
  }
  if (s === "48db") {
    return BUTTER8_QS.map((q) => setHpf(sr, hz, q));
  }
  return [setHpf1st(sr, hz), setHpf(sr, hz, 1.0)];
}

/**
 * Matches dsp_core/src/filters.rs configure_lpf_bank for 6/12/18/24/48 dB/oct (default 18 dB/oct).
 */
export function buildLpfStages(
  sr: number,
  hz: number,
  slope: EqFilterSlope = "18db"
): BiquadCoeffs[] {
  if (!Number.isFinite(hz) || hz >= 19900) return [];
  const s = canonicalEqSlope(slope);
  if (s === "6db") return [setLpf1st(sr, hz)];
  if (s === "12db") return [setLpf(sr, hz, SQRT_2_INV)];
  if (s === "24db") {
    return [
      setLpf(sr, hz, 0.541196100146197),
      setLpf(sr, hz, 1.3065629648763766),
    ];
  }
  if (s === "36db") {
    return BUTTER6_QS.map((q) => setLpf(sr, hz, q));
  }
  if (s === "48db") {
    return BUTTER8_QS.map((q) => setLpf(sr, hz, q));
  }
  return [setLpf1st(sr, hz), setLpf(sr, hz, 1.0)];
}

export function buildBandStage(
  sr: number,
  hz: number,
  gainDb: number,
  q: number,
  filterType: EqBandFilterType | undefined
): BiquadCoeffs {
  if (filterType === "notch") return setNotch(sr, hz, q);
  if (filterType === "low_shelf") return setLowShelfQ(sr, hz, q, gainDb);
  if (filterType === "high_shelf") return setHighShelfQ(sr, hz, q, gainDb);
  return setPeak(sr, hz, q, gainDb);
}

/**
 * Cancellation-free half-angle magnitude-squared evaluation of a normalized biquad (a0 = 1).
 */
export function biquadMagSq(c: BiquadCoeffs, freqHz: number, sr: number): number {
  if (c.isIdentity) return 1;
  const w = (2 * Math.PI * freqHz) / Math.max(sr, 1);
  const s = Math.sin(w * 0.5);
  const phi = s * s;
  const sumB = c.b0 + c.b1 + c.b2;
  const num = sumB * sumB - 4 * (c.b0 * c.b1 + 4 * c.b0 * c.b2 + c.b1 * c.b2) * phi + 16 * c.b0 * c.b2 * phi * phi;
  const sumA = 1 + c.a1 + c.a2;
  const den = sumA * sumA - 4 * (c.a1 + 4 * c.a2 + c.a1 * c.a2) * phi + 16 * c.a2 * phi * phi;
  if (den <= 1e-24) return 1;
  return Math.max(0, num / den);
}

export interface EqResponseCurve {
  freqs: Float64Array;
  db: Float64Array;
  stages: BiquadCoeffs[];
  sampleRate: number;
  bandNodes: Array<{
    hz: number;
    db: number;
    filterType: EqBandFilterType;
  }>;
}

export function buildEqStages(eq: EqParams | MasterEqParams, sampleRate = 48000): BiquadCoeffs[] {
  const stages: BiquadCoeffs[] = [
    ...(isEqHpfActive(eq) ? buildHpfStages(sampleRate, eq.hpf_hz, eq.hpf_slope) : []),
    ...(isEqLpfActive(eq) ? buildLpfStages(sampleRate, eq.lpf_hz, eq.lpf_slope) : []),
  ];
  for (const band of eq.bands) {
    const st = buildBandStage(sampleRate, band.hz, band.gain_db, band.q, band.filter_type);
    if (!st.isIdentity) stages.push(st);
  }
  return stages;
}

export function evaluateStagesDb(stages: readonly BiquadCoeffs[], freqHz: number, sr: number): number {
  let magSq = 1;
  for (let i = 0; i < stages.length; i++) {
    magSq *= biquadMagSq(stages[i], freqHz, sr);
  }
  return 10 * Math.log10(Math.max(magSq, 1e-12));
}

const NOTCH_LOG_OFFSETS = [0.004, 0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.55, 0.9, 1.5, 2.5] as const;
const BELL_LOG_OFFSETS = [0.15, 0.35, 0.7, 1.4] as const;
const BASE_GRID_CACHE = new Map<string, Float64Array>();

function getBaseLogGrid(numPoints: number, minHz: number, maxHz: number): Float64Array {
  const key = `${numPoints}:${minHz}:${maxHz}`;
  const hit = BASE_GRID_CACHE.get(key);
  if (hit) return hit;
  const arr = new Float64Array(numPoints);
  const logRatio = Math.log(maxHz / minHz);
  for (let i = 0; i < numPoints; i++) {
    arr[i] = minHz * Math.exp((i / (numPoints - 1)) * logRatio);
  }
  if (BASE_GRID_CACHE.size > 16) BASE_GRID_CACHE.clear();
  BASE_GRID_CACHE.set(key, arr);
  return arr;
}

function buildAdaptiveFreqs(
  eq: EqParams | MasterEqParams,
  numPoints: number,
  minHz: number,
  maxHz: number
): Float64Array {
  const base = getBaseLogGrid(numPoints, minHz, maxHz);
  const extras: number[] = [];
  const pinned: number[] = [];

  for (let b = 0; b < eq.bands.length; b++) {
    const band = eq.bands[b];
    const fc = band.hz;
    if (!Number.isFinite(fc) || fc < minHz || fc > maxHz) continue;
    const ft: EqBandFilterType = band.filter_type ?? "bell";
    if (ft === "notch") {
      const q = Math.max(0.4, Math.min(30.0, band.q));
      pinned.push(fc);
      for (let k = 0; k < NOTCH_LOG_OFFSETS.length; k++) {
        const u = NOTCH_LOG_OFFSETS[k];
        const inv = Math.exp(u / q);
        const lo = fc / inv;
        const hi = fc * inv;
        if (lo >= minHz && lo <= maxHz) extras.push(lo);
        if (hi >= minHz && hi <= maxHz) extras.push(hi);
      }
    } else if (ft === "bell" && Math.abs(band.gain_db) >= 0.05 && band.q >= 2.0) {
      const q = Math.max(0.4, Math.min(12.0, band.q));
      pinned.push(fc);
      for (let k = 0; k < BELL_LOG_OFFSETS.length; k++) {
        const u = BELL_LOG_OFFSETS[k];
        const inv = Math.exp(u / q);
        const lo = fc / inv;
        const hi = fc * inv;
        if (lo >= minHz && lo <= maxHz) extras.push(lo);
        if (hi >= minHz && hi <= maxHz) extras.push(hi);
      }
    }
  }

  if (pinned.length === 0) return base;

  const combined = new Float64Array(base.length + extras.length + pinned.length);
  combined.set(base, 0);
  let idx = base.length;
  for (let i = 0; i < extras.length; i++) combined[idx++] = extras[i];
  for (let i = 0; i < pinned.length; i++) combined[idx++] = pinned[i];
  combined.sort();

  // Deduplicate close neighbors while never dropping an exact pinned band center frequency
  const outBuf = new Float64Array(combined.length);
  let outLen = 0;
  for (let i = 0; i < combined.length; i++) {
    const f = combined[i];
    if (outLen === 0) {
      outBuf[outLen++] = f;
      continue;
    }
    const prev = outBuf[outLen - 1];
    if (f / prev < 1.00005) {
      let curPinned = false;
      for (let p = 0; p < pinned.length; p++) {
        if (Math.abs(f - pinned[p]) <= 1e-9) {
          curPinned = true;
          break;
        }
      }
      if (curPinned) outBuf[outLen - 1] = f;
      continue;
    }
    outBuf[outLen++] = f;
  }

  return outLen === outBuf.length ? outBuf : outBuf.subarray(0, outLen);
}

export function computeEqResponse(
  eq: EqParams | MasterEqParams,
  options?: { sampleRate?: number; numPoints?: number; minHz?: number; maxHz?: number }
): EqResponseCurve {
  const sr = options?.sampleRate ?? 48000;
  const numPoints = Math.max(16, options?.numPoints ?? 110);
  const minHz = options?.minHz ?? 20;
  const maxHz = options?.maxHz ?? 20000;
  const stages = buildEqStages(eq, sr);
  const freqs = buildAdaptiveFreqs(eq, numPoints, minHz, maxHz);
  const db = new Float64Array(freqs.length);

  for (let i = 0; i < freqs.length; i++) {
    const w = (2 * Math.PI * freqs[i]) / Math.max(sr, 1);
    const s = Math.sin(w * 0.5);
    const phi = s * s;
    const phi2 = phi * phi;
    let magSq = 1;
    for (let j = 0; j < stages.length; j++) {
      const c = stages[j];
      if (c.isIdentity) continue;
      const sumB = c.b0 + c.b1 + c.b2;
      const num =
        sumB * sumB - 4 * (c.b0 * c.b1 + 4 * c.b0 * c.b2 + c.b1 * c.b2) * phi + 16 * c.b0 * c.b2 * phi2;
      const sumA = 1 + c.a1 + c.a2;
      const den =
        sumA * sumA - 4 * (c.a1 + 4 * c.a2 + c.a1 * c.a2) * phi + 16 * c.a2 * phi2;
      if (den > 1e-24 && num > 0) {
        magSq *= num / den;
      } else if (num <= 0) {
        magSq = 0;
        break;
      }
    }
    db[i] = 10 * Math.log10(Math.max(magSq, 1e-12));
  }

  const bandNodes = eq.bands.map((b) => {
    const ft: EqBandFilterType = b.filter_type ?? "bell";
    return {
      hz: b.hz,
      db: evaluateStagesDb(stages, b.hz, sr),
      filterType: ft,
    };
  });

  return { freqs, db, stages, sampleRate: sr, bandNodes };
}

export { SQRT_2_INV };
