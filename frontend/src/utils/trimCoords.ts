export type TrimAnchor = [number, number]; // [orig_sample, active_timeline_sec]

/**
 * Pure TypeScript mirror of backend tempo_quantizer.py:build_orig_to_quant_anchors fallback
 * for legacy v1-v3 projects that do not yet have persisted orig_to_quant_anchors.
 */
export function buildFallbackAnchors(
  sourceNumSamples: number,
  totalDurationSec: number,
  countInDurationSec: number,
  sampleRate: number,
  firstBeatOrigSec = 0
): TrimAnchor[] {
  const sr = Math.max(1, sampleRate);
  const srcTotal = Math.max(1, sourceNumSamples);
  const activeStartSec = Math.max(0, countInDurationSec - Math.max(0, firstBeatOrigSec));
  const activeDurSec = Math.max(0.5, totalDurationSec - activeStartSec);
  const tailSec = activeStartSec + Math.max(activeDurSec, srcTotal / sr);
  return [
    [0, Number(activeStartSec.toFixed(5))],
    [srcTotal, Number(tailSec.toFixed(5))],
  ];
}

export function origSampleToQuantSec(origSample: number, anchors: TrimAnchor[]): number {
  if (!anchors.length) return 0;
  const s = origSample;
  if (s <= anchors[0][0]) {
    if (anchors.length >= 2 && anchors[1][0] > anchors[0][0]) {
      const slope = (anchors[1][1] - anchors[0][1]) / (anchors[1][0] - anchors[0][0]);
      return anchors[0][1] + (s - anchors[0][0]) * slope;
    }
    return anchors[0][1];
  }
  for (let i = 0; i < anchors.length - 1; i++) {
    const [s0, t0] = anchors[i];
    const [s1, t1] = anchors[i + 1];
    if (s <= s1) {
      const span = Math.max(1, s1 - s0);
      return t0 + ((s - s0) / span) * (t1 - t0);
    }
  }
  if (anchors.length >= 2) {
    const [s0, t0] = anchors[anchors.length - 2];
    const [s1, t1] = anchors[anchors.length - 1];
    const span = Math.max(1, s1 - s0);
    return t1 + ((s - s1) / span) * (t1 - t0);
  }
  return anchors[anchors.length - 1][1];
}

export function quantSecToOrigSample(quantSec: number, anchors: TrimAnchor[]): number {
  if (!anchors.length) return 0;
  const t = quantSec;
  if (t <= anchors[0][1]) {
    if (anchors.length >= 2 && anchors[1][1] > anchors[0][1]) {
      const slope = (anchors[1][0] - anchors[0][0]) / (anchors[1][1] - anchors[0][1]);
      return Math.max(0, Math.round(anchors[0][0] + (t - anchors[0][1]) * slope));
    }
    return Math.max(0, Math.round(anchors[0][0]));
  }
  for (let i = 0; i < anchors.length - 1; i++) {
    const [s0, t0] = anchors[i];
    const [s1, t1] = anchors[i + 1];
    if (t <= t1) {
      const span = Math.max(1e-6, t1 - t0);
      return Math.round(s0 + ((t - t0) / span) * (s1 - s0));
    }
  }
  return Math.round(anchors[anchors.length - 1][0]);
}
