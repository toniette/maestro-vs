import type { TrimSettings } from "../types";
import { origSampleToQuantSec, quantSecToOrigSample, type TrimAnchor } from "./trimCoords";

export interface TrimRunwayInput {
  isShow: boolean;
  zoomPps: number;
  sr: number;
  sourceSamples: number;
  totalDurationSec: number;
  countInDurationSec: number;
  firstBeatSec: number;
  firstBeatDur: number;
  timeSignatureNum: number;
  committedExtraBeats: number;
  headOverhangSec: number;
  tailOverhangSec: number;
  trimmedLeadingBars: number;
  committedTrim?: TrimSettings | null;
  autoStartSample: number;
  autoEndSample: number;
  draftTrim?: TrimSettings | null;
  anchors: TrimAnchor[];
}

export interface TrimRunwayGeometry {
  minSpanSamples: number;
  firstBeatSample: number;
  maxExtraNegBeats: number;
  remainingNegBeats: number;
  negRunwayPx: number;
  headOverhangPx: number;
  leftRunwayPx: number;
  activeWidth: number;
  tailOverhangPx: number;
  sourceEndCanvasX: number;
  totalWidth: number;
  committedStartSample: number;
  committedStartQuantSec: number;
  draftExtraBeats: number;
  effTrimStartSample: number;
  effTrimEndSample: number;
  draftStartQuantSec: number;
  draftEndQuantSec: number;
  draftStartCanvasX: number;
  draftEndCanvasX: number;
  isCuttingMusic: boolean;
  isRecoveringHead: boolean;
  isAddingNegBeats: boolean;
  isRemovingNegBeats: boolean;
}

export function resolveCommittedStartSample(
  committedTrim: TrimSettings | null | undefined,
  autoStartSample: number,
  firstBeatSample: number,
  sourceSamples: number,
  minSpanSamples: number
): number {
  if (!committedTrim || !committedTrim.enabled) return 0;
  if (committedTrim.mode === "manual") {
    if ((committedTrim.extra_head_beats ?? 0) > 0) return 0;
    return Math.max(0, Math.min(sourceSamples - minSpanSamples, committedTrim.start_sample ?? 0));
  }
  return Math.max(0, Math.min(firstBeatSample, autoStartSample));
}

export function computeTrimRunwayGeometry(input: TrimRunwayInput): TrimRunwayGeometry {
  const sr = Math.max(1, input.sr);
  const sourceSamples = Math.max(1, input.sourceSamples);
  const minSpanSamples = Math.min(Math.max(1, sourceSamples - 1), sr);
  const nBeats = Math.max(1, Math.round(input.timeSignatureNum || 4));
  const maxExtraNegBeats = 2 * nBeats;
  const firstBeatDur = Math.max(0.1, input.firstBeatDur || 0.5);
  const firstBeatSample = Math.max(0, Math.min(sourceSamples - 1, Math.round(Math.max(0, input.firstBeatSec) * sr)));
  const committedExtraBeats = Math.max(0, Math.min(maxExtraNegBeats, Math.round(input.committedExtraBeats || 0)));
  const remainingNegBeats = Math.max(0, maxExtraNegBeats - committedExtraBeats);

  const zoomPps = Math.max(1, input.zoomPps);
  const activeWidth = Math.max(920, Math.ceil(input.totalDurationSec * zoomPps) + 40);
  const negRunwayPx = input.isShow ? 0 : Math.round(remainingNegBeats * firstBeatDur * zoomPps);
  const headOverhangSec = input.isShow ? 0 : Math.max(0, input.headOverhangSec || 0);
  const headOverhangPx = Math.round(headOverhangSec * zoomPps);
  // Two contiguous non-overlapping left zones: [0..negRunwayPx] (extra negative margin) + [negRunwayPx..leftRunwayPx] (trimmed intro overhang)
  const leftRunwayPx = negRunwayPx + headOverhangPx;
  const tailOverhangPx = input.isShow ? 0 : Math.round(Math.max(0, input.tailOverhangSec || 0) * zoomPps);

  const rawSourceEndSec = Math.max(0, origSampleToQuantSec(sourceSamples, input.anchors));
  const sourceEndCanvasX = leftRunwayPx + rawSourceEndSec * zoomPps;
  const totalWidth = Math.max(leftRunwayPx + activeWidth, Math.ceil(sourceEndCanvasX) + 40, leftRunwayPx + Math.ceil(input.totalDurationSec * zoomPps) + tailOverhangPx + 40);

  const committedStartSample = resolveCommittedStartSample(
    input.committedTrim,
    input.autoStartSample,
    firstBeatSample,
    sourceSamples,
    minSpanSamples
  );
  const committedStartQuantSec = origSampleToQuantSec(committedStartSample, input.anchors);

  const draftTrim = input.draftTrim ?? null;
  const draftExtraBeats =
    draftTrim?.enabled && draftTrim.mode === "manual"
      ? Math.max(0, Math.min(maxExtraNegBeats, Math.round(draftTrim.extra_head_beats ?? 0)))
      : 0;

  let effTrimStartSample = 0;
  if (draftTrim && draftTrim.enabled) {
    if (draftExtraBeats > 0) {
      effTrimStartSample = 0;
    } else if (draftTrim.mode === "auto") {
      effTrimStartSample = Math.max(0, Math.min(firstBeatSample, input.autoStartSample));
    } else {
      effTrimStartSample = Math.max(0, Math.min(sourceSamples - minSpanSamples, Math.round(draftTrim.start_sample ?? 0)));
    }
  }

  const effTrimEndSample =
    draftTrim && draftTrim.enabled
      ? Math.min(
          sourceSamples,
          Math.max(
            effTrimStartSample + minSpanSamples,
            draftTrim.mode === "manual"
              ? Math.round(draftTrim.end_sample ?? sourceSamples)
              : input.autoEndSample
          )
        )
      : sourceSamples;

  const draftStartQuantSec = origSampleToQuantSec(effTrimStartSample, input.anchors);
  const draftEndQuantSec = origSampleToQuantSec(effTrimEndSample, input.anchors);

  const isAddingNegBeats = draftExtraBeats > committedExtraBeats;
  const isRemovingNegBeats = draftExtraBeats < committedExtraBeats;
  const isRecoveringHead =
    !input.isShow &&
    input.trimmedLeadingBars > 0 &&
    headOverhangPx > 0 &&
    draftExtraBeats === 0 &&
    committedExtraBeats === 0 &&
    effTrimStartSample < committedStartSample - Math.round(0.02 * sr);
  const isCuttingMusic =
    draftExtraBeats === 0 &&
    !isRecoveringHead &&
    effTrimStartSample > Math.max(firstBeatSample, committedStartSample) + Math.round(0.02 * sr);

  const draftEndCanvasX = Math.max(
    6,
    Math.min(sourceEndCanvasX, leftRunwayPx + Math.max(0, draftEndQuantSec) * zoomPps)
  );

  let draftStartCanvasX = leftRunwayPx;
  if (isAddingNegBeats) {
    const addPx = (draftExtraBeats - committedExtraBeats) * firstBeatDur * zoomPps;
    draftStartCanvasX = Math.max(0, negRunwayPx - addPx);
  } else if (isCuttingMusic) {
    draftStartCanvasX = Math.max(
      leftRunwayPx,
      Math.min(
        draftEndCanvasX - 6,
        leftRunwayPx + Math.max(input.countInDurationSec, draftStartQuantSec) * zoomPps
      )
    );
  } else if (isRecoveringHead) {
    const minQuantSec = Math.min(0, origSampleToQuantSec(0, input.anchors));
    const span = Math.max(1e-4, Math.max(0, committedStartQuantSec) - minQuantSec);
    const frac = Math.max(0, Math.min(1, (draftStartQuantSec - minQuantSec) / span));
    draftStartCanvasX = negRunwayPx + frac * headOverhangPx;
  } else if (isRemovingNegBeats) {
    const remPx = (committedExtraBeats - draftExtraBeats) * firstBeatDur * zoomPps;
    draftStartCanvasX = Math.min(draftEndCanvasX - 6, leftRunwayPx + remPx);
  }

  return {
    minSpanSamples,
    firstBeatSample,
    maxExtraNegBeats,
    remainingNegBeats,
    negRunwayPx,
    headOverhangPx,
    leftRunwayPx,
    activeWidth,
    tailOverhangPx,
    sourceEndCanvasX,
    totalWidth,
    committedStartSample,
    committedStartQuantSec,
    draftExtraBeats,
    effTrimStartSample,
    effTrimEndSample,
    draftStartQuantSec,
    draftEndQuantSec,
    draftStartCanvasX,
    draftEndCanvasX: Math.max(draftStartCanvasX + 6, draftEndCanvasX),
    isCuttingMusic,
    isRecoveringHead,
    isAddingNegBeats,
    isRemovingNegBeats,
  };
}

export function resolveStartDragUpdate(
  canvasX: number,
  geom: TrimRunwayGeometry,
  input: {
    zoomPps: number;
    firstBeatDur: number;
    committedExtraBeats: number;
    countInDurationSec: number;
    trimmedLeadingBars: number;
    anchors: TrimAnchor[];
    trimSettings: TrimSettings;
  }
): TrimSettings {
  const zoomPps = Math.max(1, input.zoomPps);
  const firstBeatDur = Math.max(0.1, input.firstBeatDur || 0.5);
  const x = Math.max(0, Math.min(geom.draftEndCanvasX - 6, canvasX));

  // Zone 1: Extra negative margin runway [0 .. negRunwayPx]
  if (geom.negRunwayPx > 0 && x < geom.negRunwayPx - 0.15 * firstBeatDur * zoomPps) {
    const addSec = (geom.negRunwayPx - x) / zoomPps;
    const addBeats = Math.round(addSec / firstBeatDur);
    const nextExtra = Math.max(
      0,
      Math.min(geom.maxExtraNegBeats, input.committedExtraBeats + Math.max(1, addBeats))
    );
    return {
      ...input.trimSettings,
      enabled: true,
      mode: "manual",
      start_sample: 0,
      extra_head_beats: nextExtra,
      end_sample: geom.effTrimEndSample,
    };
  }

  // Zone 2: Recovering previously trimmed intro [negRunwayPx .. leftRunwayPx]
  if (
    input.committedExtraBeats === 0 &&
    input.trimmedLeadingBars > 0 &&
    geom.headOverhangPx > 0 &&
    x < geom.leftRunwayPx - 2
  ) {
    const frac = Math.max(0, Math.min(1, (x - geom.negRunwayPx) / geom.headOverhangPx));
    const minQuantSec = Math.min(0, origSampleToQuantSec(0, input.anchors));
    const targetQuantSec = minQuantSec + frac * (Math.max(0, geom.committedStartQuantSec) - minQuantSec);
    const nextSample = Math.max(
      0,
      Math.min(geom.effTrimEndSample - geom.minSpanSamples, quantSecToOrigSample(targetQuantSec, input.anchors))
    );
    return {
      ...input.trimSettings,
      enabled: true,
      mode: "manual",
      start_sample: nextSample,
      extra_head_beats: 0,
      end_sample: geom.effTrimEndSample,
    };
  }

  // Zone 3: Removing committed extra negative margin beats (dragging right inside active lead-in)
  const secFromActiveZero = (x - geom.leftRunwayPx) / zoomPps;
  if (input.committedExtraBeats > 0) {
    const baseExtraSec = input.committedExtraBeats * firstBeatDur;
    if (secFromActiveZero <= baseExtraSec + 0.05) {
      const removedBeats = Math.max(0, Math.round(secFromActiveZero / firstBeatDur));
      const nextExtra = Math.max(0, input.committedExtraBeats - removedBeats);
      return {
        ...input.trimSettings,
        enabled: true,
        mode: "manual",
        start_sample: 0,
        extra_head_beats: nextExtra,
        end_sample: geom.effTrimEndSample,
      };
    }
  }

  // Zone 4: Inside active count-in / rest anchor -> keep committed start (or 0 if untrimmed)
  if (secFromActiveZero <= input.countInDurationSec + 0.05) {
    return {
      ...input.trimSettings,
      enabled: true,
      mode: "manual",
      start_sample: input.committedExtraBeats > 0 ? 0 : geom.committedStartSample,
      extra_head_beats: 0,
      end_sample: geom.effTrimEndSample,
    };
  }

  // Zone 5: Cutting forward into music body
  const nextSample = quantSecToOrigSample(secFromActiveZero, input.anchors);
  const clampedStart = Math.max(0, Math.min(geom.effTrimEndSample - geom.minSpanSamples, nextSample));
  return {
    ...input.trimSettings,
    enabled: true,
    mode: "manual",
    start_sample: clampedStart,
    extra_head_beats: 0,
    end_sample: geom.effTrimEndSample,
  };
}

export function resolveEndDragUpdate(
  canvasX: number,
  geom: TrimRunwayGeometry,
  input: {
    zoomPps: number;
    sourceSamples: number;
    anchors: TrimAnchor[];
    trimSettings: TrimSettings;
  }
): TrimSettings {
  const zoomPps = Math.max(1, input.zoomPps);
  const secFromActiveZero = (canvasX - geom.leftRunwayPx) / zoomPps;
  const nextSample = quantSecToOrigSample(secFromActiveZero, input.anchors);
  const clampedEnd = Math.min(
    Math.max(1, input.sourceSamples),
    Math.max(geom.effTrimStartSample + geom.minSpanSamples, nextSample)
  );
  return {
    ...input.trimSettings,
    enabled: true,
    mode: "manual",
    start_sample: geom.effTrimStartSample,
    extra_head_beats: geom.draftExtraBeats,
    end_sample: clampedEnd,
  };
}
