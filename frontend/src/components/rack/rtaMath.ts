import { EQ_MAX_HZ, EQ_MIN_HZ } from "./eqGraphMath";

export const RTA_COLUMN_COUNT = 140;
export const RTA_MIN_DB = -84;
export const RTA_MAX_DB = -6;
export const RTA_FLOOR_DB = -96;
export const RTA_TILT_DB_PER_OCT = 3.0;
export const RTA_TILT_PIVOT_HZ = 1000;

const ATTACK_TAU_SEC = 0.025;
const MAIN_FALL_DB_PER_SEC = 24;
const PEAK_FALL_DB_PER_SEC = 9;
const IDLE_SETTLE_DB = RTA_MIN_DB - 1;

/**
 * Generates logarithmically spaced frequencies aligned 1:1 with EqGraphModal's hzToNormX axis.
 */
export function createRtaColumnFreqs(count = RTA_COLUMN_COUNT): Float64Array {
  const n = Math.max(2, count);
  const freqs = new Float64Array(n);
  const denom = n - 1;
  const ratio = EQ_MAX_HZ / EQ_MIN_HZ;
  for (let i = 0; i < n; i++) {
    freqs[i] = EQ_MIN_HZ * Math.pow(ratio, i / denom);
  }
  return freqs;
}

/**
 * Maps an RTA magnitude in dB ([RTA_MIN_DB, RTA_MAX_DB]) to normalized canvas Y ([1, 0]).
 */
export function rtaDbToNormY(db: number): number {
  if (!Number.isFinite(db)) return 1;
  const t = (db - RTA_MIN_DB) / (RTA_MAX_DB - RTA_MIN_DB);
  if (t <= 0) return 1;
  if (t >= 1) return 0;
  return 1 - t;
}

/**
 * Projects linear FFT magnitude bins (in dB) onto logarithmically spaced display columns.
 * - Low frequencies (< 1 FFT bin per column): linear interpolation between adjacent bins.
 * - Mid/high frequencies (>= 1 FFT bin): peak-biased energy blend (0.65 * peak + 0.35 * rms).
 * - Applies perceptual pink-noise tilt (default +3 dB/oct around 1 kHz) and 3-point smoothing.
 */
export function projectSpectrumToColumns(
  fftDb: Float32Array,
  binCount: number,
  sampleRate: number,
  colFreqs: Float64Array,
  outDb: Float32Array,
  tiltDbPerOct = RTA_TILT_DB_PER_OCT
): void {
  const nCols = colFreqs.length;
  if (nCols === 0 || outDb.length < nCols) return;
  const usableBins = Math.min(binCount, fftDb.length);
  if (usableBins < 2 || !(sampleRate > 0)) {
    outDb.fill(RTA_FLOOR_DB, 0, nCols);
    return;
  }

  const binHz = sampleRate / (binCount * 2);
  const maxBin = usableBins - 1;

  for (let i = 0; i < nCols; i++) {
    const fCenter = colFreqs[i];
    const fLo = i === 0 ? fCenter / Math.sqrt(colFreqs[1] / fCenter) : Math.sqrt(colFreqs[i - 1] * fCenter);
    const fHi =
      i === nCols - 1
        ? fCenter * Math.sqrt(fCenter / colFreqs[i - 1])
        : Math.sqrt(fCenter * colFreqs[i + 1]);

    const rawStart = fLo / binHz;
    const rawEnd = fHi / binHz;
    const span = rawEnd - rawStart;

    let colVal = RTA_FLOOR_DB;

    if (span < 1.0) {
      const exact = Math.max(0, Math.min(maxBin, fCenter / binHz));
      const idx0 = Math.floor(exact);
      const idx1 = Math.min(maxBin, idx0 + 1);
      const frac = exact - idx0;
      const v0 = Number.isFinite(fftDb[idx0]) ? Math.max(RTA_FLOOR_DB, fftDb[idx0]) : RTA_FLOOR_DB;
      const v1 = Number.isFinite(fftDb[idx1]) ? Math.max(RTA_FLOOR_DB, fftDb[idx1]) : RTA_FLOOR_DB;
      colVal = v0 + (v1 - v0) * frac;
    } else {
      const startBin = Math.max(0, Math.min(maxBin, Math.floor(rawStart)));
      const endBin = Math.max(startBin, Math.min(maxBin, Math.ceil(rawEnd)));
      let peakDb = RTA_FLOOR_DB;
      let powerSum = 0;
      let count = 0;
      for (let b = startBin; b <= endBin; b++) {
        const raw = fftDb[b];
        const v = Number.isFinite(raw) ? Math.max(RTA_FLOOR_DB, raw) : RTA_FLOOR_DB;
        if (v > peakDb) peakDb = v;
        if (v > RTA_FLOOR_DB) {
          powerSum += Math.pow(10, v / 10);
        }
        count += 1;
      }
      const meanPower = count > 0 ? powerSum / count : 0;
      const rmsDb = meanPower > 0 ? Math.max(RTA_FLOOR_DB, 10 * Math.log10(meanPower)) : RTA_FLOOR_DB;
      colVal = 0.65 * peakDb + 0.35 * rmsDb;
    }

    if (tiltDbPerOct !== 0 && fCenter > 0) {
      colVal += tiltDbPerOct * Math.log2(fCenter / RTA_TILT_PIVOT_HZ);
    }

    outDb[i] = Math.max(RTA_FLOOR_DB, Math.min(RTA_MAX_DB + 6, colVal));
  }

  // Lightweight 3-point spatial smoothing (0.22 / 0.56 / 0.22) without allocating
  if (nCols >= 3) {
    let prev = outDb[0];
    for (let i = 1; i < nCols - 1; i++) {
      const curr = outDb[i];
      const next = outDb[i + 1];
      outDb[i] = prev * 0.22 + curr * 0.56 + next * 0.22;
      prev = curr;
    }
  }
}

/**
 * Advances main display curve and peak-hold trace ballistics.
 * Returns true while any column remains visibly above the floor (or while active).
 */
export function stepRtaBallistics(
  targetDb: Float32Array,
  active: boolean,
  displayDb: Float32Array,
  peakDb: Float32Array,
  dtSec: number
): boolean {
  const n = Math.min(displayDb.length, peakDb.length, targetDb.length);
  const dt = Math.max(0.001, Math.min(0.1, Number.isFinite(dtSec) ? dtSec : 1 / 60));
  const attackAlpha = 1 - Math.exp(-dt / ATTACK_TAU_SEC);
  const mainFall = MAIN_FALL_DB_PER_SEC * dt;
  const peakFall = PEAK_FALL_DB_PER_SEC * dt;

  let anyVisible = active;
  for (let i = 0; i < n; i++) {
    const target = active ? targetDb[i] : RTA_FLOOR_DB;
    let cur = displayDb[i];
    if (target > cur) {
      cur = cur + (target - cur) * attackAlpha;
      if (target - cur < 0.05) cur = target;
    } else {
      cur = Math.max(target, cur - mainFall);
    }
    if (cur < RTA_FLOOR_DB) cur = RTA_FLOOR_DB;
    displayDb[i] = cur;

    let pk = peakDb[i];
    if (cur >= pk) {
      pk = cur;
    } else {
      pk = Math.max(cur, pk - peakFall);
    }
    if (pk < RTA_FLOOR_DB) pk = RTA_FLOOR_DB;
    peakDb[i] = pk;

    if (cur > IDLE_SETTLE_DB || pk > IDLE_SETTLE_DB) {
      anyVisible = true;
    }
  }
  if (!anyVisible) {
    displayDb.fill(RTA_FLOOR_DB, 0, n);
    peakDb.fill(RTA_FLOOR_DB, 0, n);
  }
  return anyVisible;
}
