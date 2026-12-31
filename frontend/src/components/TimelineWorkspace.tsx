import React, { useEffect, useMemo, useRef, useState } from "react";
import { Activity, GripVertical, Headphones, Layers, Mic, Redo2, Undo2, ZoomIn, ZoomOut } from "lucide-react";
import type { MultitrackAudioEngine } from "../audio/MultitrackAudioEngine";
import type { RegenciaSaveStatus } from "../hooks/useRegenciaAutoSave";
import type {
  AppMode,
  BlockSpan,
  ClickSettings,
  CueEvent,
  ProjectMap,
  RegenciaSourceMode,
  TempoRegion,
  TrackMixState,
  TrimSettings,
} from "../types";
import {
  expandCountInSteps,
  formatCountInCompactLabel,
  getCountInSpanBeats,
  getPatternBlockSpanSec,
} from "../audio/countInPatterns";
import { TrackHeader } from "./TrackHeader";
import {
  barBeatToQuantTime,
  beatsBeforeBar1ToBarBeat,
  formatNegativeBarBeat,
  quantTimeToSnappedBarBeat,
} from "../utils/timelineGrid";
import {
  buildFallbackAnchors,
  origSampleToQuantSec,
} from "../utils/trimCoords";
import {
  computeTrimRunwayGeometry,
  resolveEndDragUpdate,
  resolveStartDragUpdate,
} from "../utils/trimHandleMath";

interface TimelineWorkspaceProps {
  mode: AppMode;
  project: ProjectMap;
  mixStates: Record<string, TrackMixState>;
  engine?: MultitrackAudioEngine | null;
  overrideTrackIds?: Set<string>;
  onChangeMix: (trackId: string, patch: Partial<TrackMixState>) => void;
  onMixGestureStart?: (key: string) => void;
  onMixGestureEnd?: (key: string, label: string) => void;
  activeTreatmentTrackIds?: Set<string>;
  onOpenTrackTreatment?: (trackId: string) => void;
  onApplyStageSplit: () => void;
  onResetStereoPan: () => void;
  currentTime: number;
  isPlaying: boolean;
  zoomPps: number; // pixels per second
  onZoomChange: (pps: number) => void;
  selectedRegionId: string | null;
  onSelectRegion: (id: string) => void;
  selectedCueId: string | null;
  onSelectCue: (id: string) => void;
  outOfWindowCueIds?: string[];
  suppressedCueIds?: string[];
  blockSpansByCueId?: Record<string, BlockSpan>;
  onMoveCue?: (cueId: string, patch: Pick<CueEvent, "event_bar" | "event_beat" | "time_quant" | "speak_time_quant">) => void;
  onDragCuePreview?: (
    preview: {
      cueId: string;
      event_bar: number;
      event_beat: number;
      time_quant: number;
      speak_time_quant: number;
    } | null
  ) => void;
  regenciaSaveStatus?: RegenciaSaveStatus;
  regionsDirty?: boolean;
  onApplyRegions?: () => void;
  onDiscardRegions?: () => void;
  hasOriginalRegencia?: boolean;
  activeRegenciaSource?: RegenciaSourceMode;
  onChangeRegenciaSource?: (source: RegenciaSourceMode) => void;
  trimSettings?: TrimSettings;
  trimDirty?: boolean;
  isSavingTrim?: boolean;
  onChangeTrim?: (next: TrimSettings) => void;
  onTrimGestureStart?: (key: string) => void;
  onTrimGestureEnd?: (key: string, label: string) => void;
  onApplyTrim?: () => void;
  onDiscardTrim?: () => void;
  draftClick?: ClickSettings | null;
  clickDirty?: boolean;
  isSavingClick?: boolean;
  onChangeClick?: (next: ClickSettings) => void;
  onApplyClick?: () => void;
  onDiscardClick?: () => void;
  globalTrackTrimDb?: number;
  onChangeGlobalTrackTrimDb?: (db: number) => void;
  trackHeaderWidth?: number;
  onChangeTrackHeaderWidth?: (w: number) => void;
  canUndo?: boolean;
  canRedo?: boolean;
  undoLabel?: string | null;
  redoLabel?: string | null;
  onUndo?: () => void;
  onRedo?: () => void;
  onSeek: (sec: number) => void;
  isLoadingAudio: boolean;
}

interface DragState {
  cueId: string;
  cueKind: "spoken" | "count_in";
  patternId: string | null;
  pointerId: number;
  startClientX: number;
  grabOffsetPx: number;
  moved: boolean;
  frozenRow: number;
  leadBeats: number;
  previewBar: number;
  previewBeat: number;
  previewTimeQuant: number;
  previewSpeakQuant: number;
  origBar: number;
  origBeat: number;
  hudLeft: number;
  hudTop: number;
  hudBelow: boolean;
}

const WaveformSvg: React.FC<{
  peaks: number[];
  width: number;
  height: number;
  color: string;
}> = React.memo(({ peaks, width, height, color }) => {
  const pathD = useMemo(() => {
    if (!peaks.length) return "";
    const mid = height / 2;
    const maxAmp = mid - 5;
    const step = width / peaks.length;
    let d = "";
    for (let i = 0; i < peaks.length; i++) {
      const x = (i * step).toFixed(1);
      const amp = Math.max(0.8, peaks[i] * maxAmp);
      const y1 = (mid - amp).toFixed(1);
      const y2 = (mid + amp).toFixed(1);
      d += `M${x} ${y1}V${y2}`;
    }
    return d;
  }, [peaks, width, height]);

  return (
    <svg width={width} height={height} style={{ display: "block" }}>
      <line x1={0} y1={height / 2} x2={width} y2={height / 2} stroke="rgba(255,255,255,0.06)" />
      <path d={pathD} stroke={color} strokeWidth={Math.max(1.1, (width / Math.max(1, peaks.length)) * 0.72)} opacity={0.86} />
    </svg>
  );
});

export const TimelineWorkspace: React.FC<TimelineWorkspaceProps> = ({
  mode,
  project,
  mixStates,
  engine = null,
  overrideTrackIds,
  onChangeMix,
  onMixGestureStart,
  onMixGestureEnd,
  activeTreatmentTrackIds,
  onOpenTrackTreatment,
  onApplyStageSplit,
  onResetStereoPan,
  currentTime,
  isPlaying,
  zoomPps,
  onZoomChange,
  selectedRegionId,
  onSelectRegion,
  selectedCueId,
  onSelectCue,
  outOfWindowCueIds = [],
  suppressedCueIds = [],
  blockSpansByCueId = {},
  onMoveCue,
  onDragCuePreview,
  regenciaSaveStatus = "idle",
  regionsDirty = false,
  onApplyRegions,
  onDiscardRegions,
  hasOriginalRegencia = false,
  activeRegenciaSource = "generated",
  onChangeRegenciaSource,
  trimSettings,
  trimDirty = false,
  isSavingTrim = false,
  onChangeTrim,
  onTrimGestureStart,
  onTrimGestureEnd,
  onApplyTrim,
  onDiscardTrim,
  draftClick = null,
  clickDirty = false,
  isSavingClick = false,
  onChangeClick,
  onApplyClick,
  onDiscardClick,
  globalTrackTrimDb = -6,
  onChangeGlobalTrackTrimDb,
  trackHeaderWidth = 248,
  onChangeTrackHeaderWidth,
  canUndo = false,
  canRedo = false,
  undoLabel = null,
  redoLabel = null,
  onUndo,
  onRedo,
  onSeek,
  isLoadingAudio,
}) => {
  const isShow = mode === "show";
  const headersRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [trimDrag, setTrimDrag] = useState<{ side: "start" | "end"; pointerId: number; origBefore: TrimSettings } | null>(null);
  const [clickStopDrag, setClickStopDrag] = useState<{
    pointerId: number;
    origBefore: ClickSettings;
    previewBar: number;
    previewBeat: number;
    previewSec: number;
  } | null>(null);
  const [headerResizing, setHeaderResizing] = useState<{
    pointerId: number;
    startX: number;
    startW: number;
  } | null>(null);

  const sr = project.sample_rate || 44100;
  const sourceSamples = useMemo(() => {
    if (project.source_num_samples && project.source_num_samples > 0) return project.source_num_samples;
    return Math.max(sr, Math.round(project.total_duration_sec * sr));
  }, [project.source_num_samples, project.total_duration_sec, sr]);
  const firstReg = project.regions[0];
  const nBeats = Math.max(1, firstReg?.time_signature_num ?? 4);
  const firstBeatDur = firstReg ? 60 / Math.max(30, firstReg.target_bpm) : 0.5;
  const firstBeatSec = project.beat_times_orig?.[0] ?? 0;

  const committedExtraBeats =
    project.extra_head_beats ??
    (project.config.trim?.enabled && project.config.trim?.mode === "manual"
      ? (project.config.trim?.extra_head_beats ?? 0)
      : 0);

  const anchors = useMemo(() => {
    if (project.orig_to_quant_anchors && project.orig_to_quant_anchors.length >= 2) {
      return project.orig_to_quant_anchors;
    }
    return buildFallbackAnchors(
      sourceSamples,
      project.total_duration_sec,
      project.count_in_duration_sec,
      sr,
      firstBeatSec
    );
  }, [
    project.orig_to_quant_anchors,
    sourceSamples,
    project.total_duration_sec,
    project.count_in_duration_sec,
    sr,
    firstBeatSec,
  ]);

  const trimmedLeadingBars = project.trimmed_leading_bars ?? 0;
  const headOverhangSec = !isShow ? Math.max(0, project.head_overhang_sec ?? 0) : 0;
  const tailOverhangSec = !isShow ? Math.max(0, project.tail_overhang_sec ?? 0) : 0;
  const autoStartSample = project.trim_analysis?.auto_start_sample ?? 0;
  const autoEndSample = project.trim_analysis?.auto_end_sample ?? sourceSamples;

  const trimGeom = useMemo(
    () =>
      computeTrimRunwayGeometry({
        isShow,
        zoomPps,
        sr,
        sourceSamples,
        totalDurationSec: project.total_duration_sec,
        countInDurationSec: project.count_in_duration_sec,
        firstBeatSec,
        firstBeatDur,
        timeSignatureNum: nBeats,
        committedExtraBeats,
        headOverhangSec,
        tailOverhangSec,
        trimmedLeadingBars,
        committedTrim: project.config.trim,
        autoStartSample,
        autoEndSample,
        draftTrim: trimSettings,
        anchors,
      }),
    [
      isShow,
      zoomPps,
      sr,
      sourceSamples,
      project.total_duration_sec,
      project.count_in_duration_sec,
      firstBeatSec,
      firstBeatDur,
      nBeats,
      committedExtraBeats,
      headOverhangSec,
      tailOverhangSec,
      trimmedLeadingBars,
      project.config.trim,
      autoStartSample,
      autoEndSample,
      trimSettings,
      anchors,
    ]
  );

  const {
    maxExtraNegBeats,
    remainingNegBeats,
    negRunwayPx,
    headOverhangPx,
    leftRunwayPx,
    activeWidth,
    sourceEndCanvasX,
    totalWidth,
    committedStartSample,
    draftExtraBeats,
    effTrimStartSample,
    effTrimEndSample,
    draftStartCanvasX,
    draftEndCanvasX,
    isCuttingMusic,
    isRecoveringHead,
    isAddingNegBeats,
    isRemovingNegBeats,
  } = trimGeom;
  const px = (sec: number) => sec * zoomPps;

  // Auto-scroll to active start when opening a song or applying new head overhang/margin
  const lastAutoScrollKeyRef = useRef("");
  useEffect(() => {
    if (!scrollRef.current || isShow) return;
    const key = `${project.project_id}|${Math.round(headOverhangSec * 10)}|${committedExtraBeats}`;
    if (key !== lastAutoScrollKeyRef.current) {
      lastAutoScrollKeyRef.current = key;
      scrollRef.current.scrollLeft = leftRunwayPx;
    }
  }, [project.project_id, headOverhangSec, committedExtraBeats, leftRunwayPx, isShow]);

  const canDragTrim = !isShow && !regionsDirty && Boolean(trimSettings && onChangeTrim);
  const committedLeadInBeats =
    project.lead_in_beats && project.lead_in_beats > 0
      ? project.lead_in_beats
      : Math.max(0, Math.round(project.count_in_duration_sec / Math.max(1e-4, firstBeatDur)));
  const draftTotalLeadInBeats = committedLeadInBeats - committedExtraBeats + draftExtraBeats;

  const formatSecShort = (sec: number) => {
    const neg = sec < -0.005;
    const s = Math.abs(sec);
    const m = Math.floor(s / 60);
    const rem = (s % 60).toFixed(2).padStart(5, "0");
    return `${neg ? "-" : ""}${String(m).padStart(2, "0")}:${rem}`;
  };

  const startHudLabel = useMemo(() => {
    if (draftExtraBeats > 0) {
      const leadBeatsForLabel = Math.max(1, draftTotalLeadInBeats);
      const { bar, beat } = beatsBeforeBar1ToBarBeat(leadBeatsForLabel, nBeats);
      const deltaSec = -draftExtraBeats * firstBeatDur;
      const capTag = draftExtraBeats >= maxExtraNegBeats ? " · Limite máx." : "";
      return `Início: ${formatNegativeBarBeat(bar, beat)} (${deltaSec.toFixed(2).replace(".", ",")}s · +${draftExtraBeats}t)${capTag}`;
    }
    if (isRecoveringHead) {
      return `Recuperar intro: ${formatSecShort(effTrimStartSample / sr)}`;
    }
    return `Início: ${formatSecShort(effTrimStartSample / sr)}`;
  }, [draftExtraBeats, draftTotalLeadInBeats, nBeats, firstBeatDur, maxExtraNegBeats, isRecoveringHead, effTrimStartSample, sr]);

  const handleTrimHandleDown = (e: React.PointerEvent<HTMLDivElement>, side: "start" | "end") => {
    if (!canDragTrim || !trimSettings || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    onTrimGestureStart?.(`trim:${side}`);
    setTrimDrag({ side, pointerId: e.pointerId, origBefore: trimSettings });
  };

  const handleTrimHandleMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!trimDrag || e.pointerId !== trimDrag.pointerId || !scrollRef.current || !trimSettings || !onChangeTrim) return;
    e.stopPropagation();
    const sc = scrollRef.current;
    const rect = sc.getBoundingClientRect();

    // Smooth left & right edge auto-scroll during trim drags
    if (e.clientX < rect.left + 32 && sc.scrollLeft > 0) {
      sc.scrollLeft = Math.max(0, sc.scrollLeft - 18);
    } else if (e.clientX > rect.right - 32 && sc.scrollLeft < sc.scrollWidth - sc.clientWidth) {
      sc.scrollLeft = Math.min(sc.scrollWidth - sc.clientWidth, sc.scrollLeft + 18);
    }

    const canvasX = e.clientX - rect.left + sc.scrollLeft;
    if (trimDrag.side === "start") {
      onChangeTrim(
        resolveStartDragUpdate(canvasX, trimGeom, {
          zoomPps,
          firstBeatDur,
          committedExtraBeats,
          countInDurationSec: project.count_in_duration_sec,
          trimmedLeadingBars,
          anchors,
          trimSettings,
        })
      );
    } else {
      onChangeTrim(
        resolveEndDragUpdate(canvasX, trimGeom, {
          zoomPps,
          sourceSamples,
          anchors,
          trimSettings,
        })
      );
    }
  };

  const handleTrimHandleUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!trimDrag || e.pointerId !== trimDrag.pointerId) return;
    e.stopPropagation();
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    const label =
      trimDrag.side === "start"
        ? draftExtraBeats > 0 || committedExtraBeats > 0
          ? "Ajustar margem inicial"
          : "Ajustar início do corte"
        : "Ajustar fim do corte";
    onTrimGestureEnd?.(`trim:${trimDrag.side}`, label);
    setTrimDrag(null);
  };

  // Escape cancels active trim drag or click-stop drag cleanly
  useEffect(() => {
    if (!trimDrag && !clickStopDrag) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (trimDrag) {
          onChangeTrim?.(trimDrag.origBefore);
          onTrimGestureEnd?.(`trim:${trimDrag.side}`, "Cancelar ajuste");
          setTrimDrag(null);
        }
        if (clickStopDrag) {
          onChangeClick?.(clickStopDrag.origBefore);
          setClickStopDrag(null);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [trimDrag, clickStopDrag, onChangeTrim, onTrimGestureEnd, onChangeClick]);

  const handleClickStopDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isShow || !draftClick || !onChangeClick) return;
    e.stopPropagation();
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    const curSec =
      draftClick.manual_stop_bar != null
        ? barBeatToQuantTime(draftClick.manual_stop_bar, draftClick.manual_stop_beat ?? 1, project.regions)
        : project.click_stop_sample != null && project.sample_rate > 0
          ? project.click_stop_sample / project.sample_rate
          : project.total_duration_sec;
    const snapped = quantTimeToSnappedBarBeat(curSec, project.regions, project.total_duration_sec, 0);
    setClickStopDrag({
      pointerId: e.pointerId,
      origBefore: draftClick,
      previewBar: snapped.event_bar,
      previewBeat: snapped.event_beat,
      previewSec: snapped.time_quant,
    });
  };

  const handleClickStopMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!clickStopDrag || e.pointerId !== clickStopDrag.pointerId || !scrollRef.current || !onChangeClick || !draftClick) {
      return;
    }
    e.stopPropagation();
    const sc = scrollRef.current;
    const rect = sc.getBoundingClientRect();
    // Smooth left & right edge auto-scroll during Click-end drag
    if (e.clientX < rect.left + 32 && sc.scrollLeft > 0) {
      sc.scrollLeft = Math.max(0, sc.scrollLeft - 18);
    } else if (e.clientX > rect.right - 32 && sc.scrollLeft < sc.scrollWidth - sc.clientWidth) {
      sc.scrollLeft = Math.min(sc.scrollWidth - sc.clientWidth, sc.scrollLeft + 18);
    }
    const secFromActiveZero = (e.clientX - rect.left + sc.scrollLeft - leftRunwayPx) / zoomPps;
    const snapped = quantTimeToSnappedBarBeat(secFromActiveZero, project.regions, project.total_duration_sec, 0);
    setClickStopDrag((prev) =>
      prev
        ? { ...prev, previewBar: snapped.event_bar, previewBeat: snapped.event_beat, previewSec: snapped.time_quant }
        : null
    );
    onChangeClick({
      ...draftClick,
      stop_before_tail: true,
      manual_stop_bar: snapped.event_bar,
      manual_stop_beat: snapped.event_beat,
    });
  };

  const handleClickStopUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!clickStopDrag || e.pointerId !== clickStopDrag.pointerId) return;
    e.stopPropagation();
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    setClickStopDrag(null);
  };

  const handleHeaderResizeDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!onChangeTrackHeaderWidth) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    setHeaderResizing({ pointerId: e.pointerId, startX: e.clientX, startW: trackHeaderWidth });
  };

  const handleHeaderResizeMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!headerResizing || e.pointerId !== headerResizing.pointerId || !onChangeTrackHeaderWidth) return;
    const nextW = Math.max(224, Math.min(420, Math.round(headerResizing.startW + (e.clientX - headerResizing.startX))));
    onChangeTrackHeaderWidth(nextW);
  };

  const handleHeaderResizeUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!headerResizing || e.pointerId !== headerResizing.pointerId) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    setHeaderResizing(null);
  };

  // Auto-follow playhead horizontally during playback (essential on stage in Show Mode)
  useEffect(() => {
    if (!isPlaying || !scrollRef.current || drag) return;
    const sc = scrollRef.current;
    const playheadX = leftRunwayPx + px(currentTime);
    const viewW = sc.clientWidth;
    if (playheadX > sc.scrollLeft + viewW * 0.82 || playheadX < sc.scrollLeft) {
      sc.scrollLeft = Math.max(0, playheadX - viewW * 0.2);
    }
  }, [currentTime, isPlaying, zoomPps, drag, leftRunwayPx]);

  // Escape cancels active cue drag cleanly
  useEffect(() => {
    if (!drag) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setDrag(null);
        onDragCuePreview?.(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drag, onDragCuePreview]);

  const handleTimelineScroll = () => {
    if (scrollRef.current && headersRef.current) {
      headersRef.current.scrollTop = scrollRef.current.scrollTop;
    }
  };

  const handleHeaderScroll = () => {
    if (scrollRef.current && headersRef.current) {
      scrollRef.current.scrollTop = headersRef.current.scrollTop;
    }
  };

  // OQ2 = A: Live-Guard blocks single-click seek while playing in Show Mode
  const seekLocked = isShow && isPlaying;
  const handleClickSeek = (e: React.MouseEvent<HTMLDivElement>) => {
    if (seekLocked) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const t = Math.max(0, Math.min(project.total_duration_sec, x / zoomPps));
    onSeek(t);
  };

  const bpmPlot = useMemo(() => {
    const pts = project.bpm_curve;
    if (!pts.length) return { rawPath: "", quantPath: "", minBpm: 60, maxBpm: 160 };
    const allVals = pts.flatMap((p) => [p.raw_bpm, p.quantized_bpm]);
    const minBpm = Math.floor(Math.min(...allVals) - 8);
    const maxBpm = Math.ceil(Math.max(...allVals) + 8);
    const span = Math.max(10, maxBpm - minBpm);
    const h = 54;
    const mapY = (bpm: number) => h - 8 - ((bpm - minBpm) / span) * (h - 16);

    const rawCoords = pts.map((p) => `${(p.time_quant * zoomPps).toFixed(1)},${mapY(p.raw_bpm).toFixed(1)}`);
    const rawPath = `M${rawCoords.join(" L")}`;

    let quantPath = "";
    project.regions.forEach((reg, idx) => {
      const x0 = (reg.start_time_quant * zoomPps).toFixed(1);
      const x1 = (reg.end_time_quant * zoomPps).toFixed(1);
      const y = mapY(reg.target_bpm).toFixed(1);
      quantPath += idx === 0 ? `M${x0},${y} L${x1},${y}` : ` L${x0},${y} L${x1},${y}`;
    });

    return { rawPath, quantPath, minBpm, maxBpm };
  }, [project.bpm_curve, project.regions, zoomPps]);

  const outCueSet = useMemo(() => new Set(outOfWindowCueIds), [outOfWindowCueIds]);
  const suppressedCueSet = useMemo(() => new Set(suppressedCueIds), [suppressedCueIds]);
  const dormantCountInCount = useMemo(
    () => project.cues.filter((c) => c.enabled && c.cue_kind === "count_in" && outCueSet.has(c.id)).length,
    [project.cues, outCueSet]
  );

  const laidOutCues = useMemo(() => {
    const sorted = [...project.cues].sort((a, b) => a.time_quant - b.time_quant);
    const rowLastX: number[] = [-999, -999, -999];
    return sorted.map((cue) => {
      const isCountIn = cue.cue_kind === "count_in";
      const spanInfo = isCountIn
        ? getPatternBlockSpanSec(
            cue.event_bar,
            cue.event_beat,
            cue.count_in_pattern,
            project.regions,
            (bar, beat, regs) => barBeatToQuantTime(bar, beat, regs, false)
          )
        : null;
      const recordedSpan = blockSpansByCueId[cue.id];
      const startSec = recordedSpan ? recordedSpan.start_sec : spanInfo ? spanInfo.startSec : cue.time_quant;
      const endSec = recordedSpan ? recordedSpan.end_sec : spanInfo ? spanInfo.endSec : cue.time_quant;
      const x = Math.max(0, startSec) * zoomPps;
      const approxWidth = isCountIn
        ? Math.max(36, Math.max(0, endSec - Math.max(0, startSec)) * zoomPps)
        : Math.max(68, cue.display_label.length * 6.8 + 26);
      let row = 0;
      const freeRow = rowLastX.findIndex((lastX) => x >= lastX + 6);
      if (freeRow >= 0) {
        row = freeRow;
      } else {
        rowLastX.push(-999);
        row = rowLastX.length - 1;
      }
      rowLastX[row] = x + approxWidth;
      return { cue, x, width: approxWidth, speakX: Math.max(0, cue.speak_time_quant) * zoomPps, row, spanInfo };
    });
  }, [project.cues, project.regions, zoomPps, blockSpansByCueId]);

  const cueRowCount = useMemo(
    () => Math.max(3, laidOutCues.reduce((mx, item) => Math.max(mx, item.row + 1), 3)),
    [laidOutCues]
  );
  const cuesLaneHeight = Math.max(76, cueRowCount * 23 + 7);
  const canDragCues = !isShow && !regionsDirty && Boolean(onMoveCue);

  const handleCuePointerDown = (
    e: React.PointerEvent<HTMLButtonElement>,
    cue: CueEvent,
    cueX: number,
    row: number
  ) => {
    e.stopPropagation();
    if (!canDragCues || e.button !== 0 || !scrollRef.current) return;
    const sc = scrollRef.current;
    const canvasX = e.clientX - sc.getBoundingClientRect().left + sc.scrollLeft - leftRunwayPx;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({
      cueId: cue.id,
      cueKind: cue.cue_kind === "count_in" ? "count_in" : "spoken",
      patternId: cue.count_in_pattern ?? null,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      grabOffsetPx: canvasX - cueX,
      moved: false,
      frozenRow: row,
      leadBeats: cue.cue_kind === "count_in" ? 0 : cue.lead_beats,
      previewBar: cue.event_bar,
      previewBeat: cue.event_beat,
      previewTimeQuant: cue.time_quant,
      previewSpeakQuant: cue.speak_time_quant,
      origBar: cue.event_bar,
      origBeat: cue.event_beat,
      hudLeft: e.clientX,
      hudTop: sc.getBoundingClientRect().top + 130 - sc.scrollTop,
      hudBelow: row === 0,
    });
  };

  const handleCuePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!drag || e.pointerId !== drag.pointerId || !scrollRef.current) return;
    const sc = scrollRef.current;
    const dx = Math.abs(e.clientX - drag.startClientX);
    if (!drag.moved && dx < 5) return;

    const rect = sc.getBoundingClientRect();
    // Horizontal edge auto-scroll matching trim and click-stop drags
    const edgeMargin = 48;
    if (e.clientX > rect.right - edgeMargin) {
      sc.scrollLeft += Math.min(28, (e.clientX - (rect.right - edgeMargin)) * 0.65);
    } else if (e.clientX < rect.left + edgeMargin) {
      sc.scrollLeft = Math.max(0, sc.scrollLeft - Math.min(28, ((rect.left + edgeMargin) - e.clientX) * 0.65));
    }

    const canvasX = e.clientX - rect.left + sc.scrollLeft - leftRunwayPx - drag.grabOffsetPx;
    const snapped = quantTimeToSnappedBarBeat(
      canvasX / zoomPps,
      project.regions,
      project.total_duration_sec,
      drag.leadBeats,
      committedLeadInBeats
    );
    const drawX = Math.max(0, snapped.time_quant) * zoomPps;
    const rowTop = drag.frozenRow * 23 + 4;
    const cuesRowTop = rect.top + 130 - sc.scrollTop; // 30 ruler + 46 regions + 54 bpm
    const hudLeft = Math.max(rect.left + 124, Math.min(rect.right - 124, rect.left + leftRunwayPx + drawX - sc.scrollLeft));
    const hudBelow = drag.frozenRow === 0 || cuesRowTop + rowTop - 8 < rect.top + 28;
    const hudTop = hudBelow ? cuesRowTop + rowTop + 24 : cuesRowTop + rowTop - 6;

    setDrag((prev) =>
      prev
        ? {
            ...prev,
            moved: true,
            previewBar: snapped.event_bar,
            previewBeat: snapped.event_beat,
            previewTimeQuant: snapped.time_quant,
            previewSpeakQuant: snapped.speak_time_quant,
            hudLeft,
            hudTop,
            hudBelow,
          }
        : null
    );
    onDragCuePreview?.({
      cueId: drag.cueId,
      event_bar: snapped.event_bar,
      event_beat: snapped.event_beat,
      time_quant: snapped.time_quant,
      speak_time_quant: snapped.speak_time_quant,
    });
  };

  const handleCuePointerUp = (e: React.PointerEvent<HTMLButtonElement>, cueId: string) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    e.stopPropagation();
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // already released
    }
    const finalDrag = drag;
    setDrag(null);
    onDragCuePreview?.(null);
    if (!finalDrag.moved) {
      onSelectCue(cueId);
      return;
    }
    if (
      onMoveCue &&
      (finalDrag.previewBar !== finalDrag.origBar || finalDrag.previewBeat !== finalDrag.origBeat)
    ) {
      onMoveCue(cueId, {
        event_bar: finalDrag.previewBar,
        event_beat: finalDrag.previewBeat,
        time_quant: finalDrag.previewTimeQuant,
        speak_time_quant: finalDrag.previewSpeakQuant,
      });
    }
  };

  const anySolo = useMemo(() => Object.values(mixStates).some((m) => m.solo), [mixStates]);
  const totalCanvasHeight = 30 + 46 + 54 + cuesLaneHeight + project.tracks.length * 68;
  const leadInBars = project.lead_in_bars ?? project.count_in_bars;
  const announceBars = project.announcement_bars ?? 0;
  const leadInBadgeText = useMemo(() => {
    const whole = Math.floor(committedLeadInBeats / nBeats);
    const rem = committedLeadInBeats % nBeats;
    if (rem === 0) return `${whole} entrada`;
    if (whole === 0) return `${rem}t entrada`;
    return `${whole}c + ${rem}t entrada`;
  }, [committedLeadInBeats, nBeats]);

  // Backward-anchored pre-roll beat & bar markers (supports partial leading negative bars)
  const preRollMarkers = useMemo(() => {
    const bars: Array<{ t: number; negBar: number; startBeat: number; isPartial: boolean; isAnnounce: boolean; isCount: boolean }> = [];
    const beats: number[] = [];
    if (!firstReg || committedLeadInBeats <= 0 || firstBeatDur <= 0) {
      return { bars, beats };
    }
    const bar1Sec = project.count_in_duration_sec;
    const hasCountInAtMinus1 = project.cues.some(
      (c) => c.enabled && c.cue_kind === "count_in" && c.event_bar === -1 && c.event_beat === 1 && !outCueSet.has(c.id)
    );
    for (let k = committedLeadInBeats; k >= 1; k--) {
      const t = Math.max(0, bar1Sec - k * firstBeatDur);
      beats.push(t);
      const isDownbeat = k % nBeats === 0;
      const isFirstBeat = k === committedLeadInBeats;
      if (isDownbeat || isFirstBeat) {
        const { bar, beat } = beatsBeforeBar1ToBarBeat(k, nBeats);
        const isCount = hasCountInAtMinus1 && bar === -1 && beat === 1;
        const isAnnounce = announceBars > 0 && t < (project.count_in_start_sec ?? bar1Sec) - 0.05 && bar < -1;
        bars.push({
          t,
          negBar: bar,
          startBeat: beat,
          isPartial: !isDownbeat,
          isAnnounce,
          isCount,
        });
      }
    }
    return { bars, beats };
  }, [firstReg, committedLeadInBeats, firstBeatDur, project.count_in_duration_sec, project.cues, outCueSet, nBeats, announceBars, project.count_in_start_sec]);

  const runwayBeatXs = useMemo(() => {
    if (isShow || negRunwayPx <= 2 || firstBeatDur <= 0) return [] as Array<{ x: number; label: string; isDownbeat: boolean }>;
    const out: Array<{ x: number; label: string; isDownbeat: boolean }> = [];
    for (let add = 1; add <= remainingNegBeats; add++) {
      const x = negRunwayPx - add * firstBeatDur * zoomPps;
      if (x < -1) break;
      const totalBefore = committedLeadInBeats + add;
      const { bar, beat } = beatsBeforeBar1ToBarBeat(totalBefore, nBeats);
      out.push({
        x,
        label: beat === 1 ? `${bar}` : `${bar}:${beat}`,
        isDownbeat: beat === 1,
      });
    }
    return out;
  }, [isShow, negRunwayPx, firstBeatDur, remainingNegBeats, zoomPps, committedLeadInBeats, nBeats]);
  const committedClickStopSec =
    project.click_stop_sample != null && project.sample_rate > 0
      ? project.click_stop_sample / project.sample_rate
      : null;
  const effClickStopSec = useMemo(() => {
    if (draftClick?.manual_stop_bar != null && project.regions.length > 0) {
      return barBeatToQuantTime(
        draftClick.manual_stop_bar,
        draftClick.manual_stop_beat ?? 1,
        project.regions
      );
    }
    if (draftClick && !draftClick.stop_before_tail) {
      return project.total_duration_sec;
    }
    return committedClickStopSec ?? project.total_duration_sec;
  }, [draftClick, project.regions, project.total_duration_sec, committedClickStopSec]);
  const showClickStopLine =
    effClickStopSec < project.total_duration_sec - 0.05 || (draftClick?.manual_stop_bar != null);
  const canDragClickStop = !isShow && Boolean(draftClick && onChangeClick) && project.regions.length > 0;
  const clickStopHudText = useMemo(() => {
    if (clickStopDrag) {
      return `Click até: c.${clickStopDrag.previewBar}:${clickStopDrag.previewBeat}`;
    }
    if (draftClick?.manual_stop_bar != null) {
      return `Fim do Click: c.${draftClick.manual_stop_bar}:${draftClick.manual_stop_beat ?? 1}`;
    }
    return `Arrastar fim do Click (${formatSecShort(effClickStopSec)})`;
  }, [clickStopDrag, draftClick, effClickStopSec]);
  const tailFadeMs = project.config.trim?.enabled ? (project.config.trim.tail_fade_out_ms ?? 0) : 0;
  const tailFadeSec = tailFadeMs / 1000;

  return (
    <section className={`timeline-container ${isShow ? "show-mode" : ""}`}>
      <div className="timeline-toolbar">
        <div className="toolbar-group">
          <span className="badge-stat">
            Partes: <strong>{project.regions.length}</strong>
          </span>
          <span className="badge-stat">
            Compassos: <strong>{project.total_bars}</strong>
          </span>
          <span className="badge-stat">
            Avisos: <strong>{project.cues.filter((c) => c.enabled && !outCueSet.has(c.id)).length}</strong>
          </span>
          {!isShow && regionsDirty && (
            <div className="regions-lock-inline">
              <span className="status-pill warn">Andamento alterado — aplique ou descarte para mover avisos</span>
              {onApplyRegions && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  style={{ padding: "2px 8px", fontSize: 10.5 }}
                  onClick={onApplyRegions}
                >
                  Aplicar andamento
                </button>
              )}
              {onDiscardRegions && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{ padding: "2px 8px", fontSize: 10.5 }}
                  onClick={onDiscardRegions}
                >
                  Descartar
                </button>
              )}
            </div>
          )}
          {isShow && isPlaying && (
            <span className="status-pill ok">Proteção de palco ativa</span>
          )}
          {isLoadingAudio && (
            <span className="status-pill warn">Preparando áudio...</span>
          )}
          {!isShow && trimDirty && (
            <div className="regions-lock-inline">
              <span
                className="status-pill warn"
                title={
                  !isCuttingMusic && draftExtraBeats !== committedExtraBeats
                    ? "Aplique para renderizar e ouvir a margem inicial extra"
                    : "Aplique ou cancele o ajuste de início e fim"
                }
              >
                {!isCuttingMusic && draftExtraBeats !== committedExtraBeats ? "Margem extra pendente" : "Início/fim alterado"}
              </span>
              {onApplyTrim && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  style={{ padding: "2px 8px", fontSize: 10.5 }}
                  disabled={isSavingTrim}
                  onClick={onApplyTrim}
                >
                  {isSavingTrim ? "Aplicando..." : "Aplicar"}
                </button>
              )}
              {onDiscardTrim && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{ padding: "2px 8px", fontSize: 10.5 }}
                  disabled={isSavingTrim}
                  onClick={onDiscardTrim}
                >
                  Cancelar
                </button>
              )}
            </div>
          )}
          {!isShow && !trimDirty && clickDirty && (
            <div className="regions-lock-inline">
              <span className="status-pill warn" title="Aplique para atualizar o fim do Click">
                Click alterado
              </span>
              {onApplyClick && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={isSavingClick}
                  onClick={onApplyClick}
                >
                  {isSavingClick ? "Aplicando..." : "Aplicar"}
                </button>
              )}
              {onDiscardClick && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={isSavingClick}
                  onClick={onDiscardClick}
                >
                  Cancelar
                </button>
              )}
            </div>
          )}
          {!isShow && regenciaSaveStatus === "saving" && (
            <span className="status-pill warn">Salvando regência...</span>
          )}
          {!isShow && regenciaSaveStatus === "realigning" && (
            <span className="status-pill warn">Realinhando pré-contagem...</span>
          )}
          {!isShow && regenciaSaveStatus === "saved" && (
            <span className="status-pill ok">Regência salva</span>
          )}
          {!isShow && regenciaSaveStatus === "error" && (
            <span className="status-pill warn">Erro ao salvar regência</span>
          )}
        </div>

        <div className="toolbar-group">
          {!isShow && (onUndo || onRedo) && (
            <div className="history-btn-group">
              <button
                id="btn-studio-undo"
                type="button"
                className="btn btn-secondary btn-icon"
                disabled={!canUndo}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onUndo?.();
                }}
                title={undoLabel ? `Desfazer: ${undoLabel} (Ctrl+Z)` : "Nada para desfazer (Ctrl+Z)"}
                aria-label="Desfazer"
              >
                <Undo2 size={13} />
              </button>
              <button
                id="btn-studio-redo"
                type="button"
                className="btn btn-secondary btn-icon"
                disabled={!canRedo}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onRedo?.();
                }}
                title={redoLabel ? `Refazer: ${redoLabel} (Ctrl+Shift+Z)` : "Nada para refazer (Ctrl+Shift+Z)"}
                aria-label="Refazer"
              >
                <Redo2 size={13} />
              </button>
            </div>
          )}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={(e) => {
              e.currentTarget.blur();
              onApplyStageSplit();
            }}
            title="Joga Click + Regência para a Esquerda e Música para a Direita"
          >
            <Headphones size={13} />
            Palco E/D
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={(e) => {
              e.currentTarget.blur();
              onResetStereoPan();
            }}
            title="Centralizar balanço de todas as faixas"
          >
            Centro
          </button>
          {onChangeGlobalTrackTrimDb && (
            <div
              className="toolbar-trim-gain"
              title="Ganho global aplicado em cada faixa individual (não no Master)"
            >
              <label htmlFor="select-global-track-trim">Ganho</label>
              <select
                id="select-global-track-trim"
                className="select input-mono toolbar-trim-select"
                value={globalTrackTrimDb}
                onChange={(e) => onChangeGlobalTrackTrimDb(parseInt(e.target.value, 10))}
                aria-label="Ganho global por faixa"
              >
                {[0, -3, -6, -9, -12, -15, -18, -24].map((db) => (
                  <option key={db} value={db}>
                    {db === 0 ? "0dB" : `${db}dB`}
                  </option>
                ))}
              </select>
            </div>
          )}
          {!isShow && (
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <button
                type="button"
                className="btn btn-secondary btn-icon"
                onClick={() => onZoomChange(Math.max(10, zoomPps * 0.75))}
                title="Diminuir zoom"
              >
                <ZoomOut size={14} />
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-icon"
                onClick={() => onZoomChange(Math.min(120, zoomPps * 1.33))}
                title="Aumentar zoom"
              >
                <ZoomIn size={14} />
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="timeline-split">
        <div className="track-headers-col" ref={headersRef} onScroll={handleHeaderScroll}>
          <div className="lane-header ruler-h">
            <span>Compassos</span>
            <span>{leadInBadgeText}</span>
          </div>
          <div className="lane-header regions-h">
            <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <Layers size={12} color="#f59e0b" /> Regiões de Andamento
            </span>
          </div>
          <div className="lane-header bpm-h" style={{ flexDirection: "column", alignItems: "flex-start", justifyContent: "center", gap: 3 }}>
            <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <Activity size={12} color="#10b981" /> Curva BPM
            </span>
            <div style={{ display: "flex", gap: 10, fontSize: 9.5, fontFamily: "var(--font-mono)", textTransform: "none", letterSpacing: 0 }}>
              <span style={{ color: "#94a3b8" }}>--- Original</span>
              <span style={{ color: "#10b981" }}>━ Alinhado</span>
            </div>
          </div>
          <div className="lane-header cues-h" style={{ height: cuesLaneHeight, minHeight: cuesLaneHeight }}>
            <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <Mic size={12} color="#38bdf8" /> Mapa de Regência
            </span>
          </div>

          {project.tracks.map((tr) => (
            <TrackHeader
              key={tr.id}
              mode={mode}
              isPlaying={isPlaying}
              track={tr}
              engine={engine}
              hasOverride={overrideTrackIds?.has(tr.id)}
              hasOriginalRegencia={hasOriginalRegencia}
              activeRegenciaSource={activeRegenciaSource}
              onChangeRegenciaSource={onChangeRegenciaSource}
              mix={
                mixStates[tr.id] ?? {
                  volume: 1.0,
                  pan: 0.0,
                  muted: false,
                  solo: false,
                }
              }
              onChangeMix={onChangeMix}
              onMixGestureStart={onMixGestureStart}
              onMixGestureEnd={onMixGestureEnd}
              hasTreatmentActive={Boolean(activeTreatmentTrackIds?.has(tr.id))}
              onOpenTreatment={onOpenTrackTreatment}
            />
          ))}
        </div>

        <div
          className={`panel-resizer ${headerResizing ? "dragging" : ""}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="Redimensionar largura das faixas"
          title="Arraste para ajustar largura das faixas · Duplo clique para restaurar"
          onPointerDown={handleHeaderResizeDown}
          onPointerMove={handleHeaderResizeMove}
          onPointerUp={handleHeaderResizeUp}
          onPointerCancel={handleHeaderResizeUp}
          onDoubleClick={() => onChangeTrackHeaderWidth?.(264)}
        />

        <div className="timeline-scroll" ref={scrollRef} onScroll={handleTimelineScroll}>
          <div className="timeline-canvas-inner" style={{ width: totalWidth, height: totalCanvasHeight }}>
            {/* Inactive left runway curtain (never darkens active lead-in bars like -1 Cont.) */}
            {leftRunwayPx > 1 && Math.min(leftRunwayPx, draftStartCanvasX) > 1 && (
              <div
                className="trim-curtain head"
                style={{ left: 0, width: Math.min(leftRunwayPx, draftStartCanvasX), height: totalCanvasHeight }}
              />
            )}
            {/* Subtle highlight for newly drafted extra negative margin beats */}
            {isAddingNegBeats && draftStartCanvasX < negRunwayPx && (
              <div
                className="trim-neg-preview"
                style={{
                  left: draftStartCanvasX,
                  width: Math.max(0, negRunwayPx - draftStartCanvasX),
                  height: totalCanvasHeight,
                }}
              />
            )}
            {/* Highlight for recovering previously trimmed intro overhang */}
            {isRecoveringHead && headOverhangPx > 0 && effTrimStartSample < committedStartSample && (
              <div
                className="trim-neg-preview"
                style={{
                  left: draftStartCanvasX,
                  width: Math.max(0, leftRunwayPx - draftStartCanvasX),
                  height: totalCanvasHeight,
                }}
              />
            )}
            {/* Subtle dimmed zone when removing committed extra negative beats */}
            {isRemovingNegBeats && draftStartCanvasX > leftRunwayPx && (
              <div
                className="trim-curtain head"
                style={{
                  left: leftRunwayPx,
                  width: Math.min(
                    Math.max(0, draftStartCanvasX - leftRunwayPx),
                    Math.max(0, (committedExtraBeats - draftExtraBeats) * firstBeatDur * zoomPps)
                  ),
                  height: totalCanvasHeight,
                }}
              />
            )}
            {/* Cut-out music curtain strictly when trimming past Bar 1 */}
            {isCuttingMusic && draftStartCanvasX > leftRunwayPx + px(project.count_in_duration_sec) + 1 && (
              <div
                className="trim-curtain head"
                style={{
                  left: leftRunwayPx + px(project.count_in_duration_sec),
                  width: Math.max(0, draftStartCanvasX - (leftRunwayPx + px(project.count_in_duration_sec))),
                  height: totalCanvasHeight,
                }}
              />
            )}
            {/* Latent negative beat ticks in the dedicated negative margin runway [0..negRunwayPx] */}
            {runwayBeatXs.length > 0 && (
              <svg
                className="timeline-grid-svg"
                style={{ position: "absolute", left: 0, top: 0, pointerEvents: "none" }}
                width={negRunwayPx}
                height={totalCanvasHeight}
              >
                {runwayBeatXs.map((rb, idx) => (
                  <line
                    key={`rnw-${idx}`}
                    x1={rb.x}
                    y1={0}
                    x2={rb.x}
                    y2={totalCanvasHeight}
                    stroke={rb.isDownbeat ? "rgba(16, 185, 129, 0.35)" : "rgba(16, 185, 129, 0.14)"}
                    strokeDasharray={rb.isDownbeat ? "3 3" : "2 4"}
                    strokeWidth={1}
                  />
                ))}
              </svg>
            )}
            {runwayBeatXs.map((rb, idx) =>
              rb.isDownbeat || firstBeatDur * zoomPps >= 26 ? (
                <span
                  key={`rnw-lbl-${idx}`}
                  style={{
                    position: "absolute",
                    left: rb.x + 3,
                    top: 7,
                    fontSize: 9,
                    fontFamily: "var(--font-mono)",
                    color: rb.isDownbeat ? "rgba(110, 231, 183, 0.72)" : "rgba(148, 163, 184, 0.45)",
                    pointerEvents: "none",
                    whiteSpace: "nowrap",
                  }}
                >
                  {rb.label}
                </span>
              ) : null
            )}
            {/* Tail trim curtain strictly inside [draftEndCanvasX .. sourceEndCanvasX] (never false curtain on short songs) */}
            {draftEndCanvasX < sourceEndCanvasX - 1 && (
              <div
                className="trim-curtain tail"
                style={{ left: draftEndCanvasX, width: Math.max(0, sourceEndCanvasX - draftEndCanvasX), height: totalCanvasHeight }}
              />
            )}

            {/* Draggable Start / End Trim Handles (hidden in Show Mode) */}
            {canDragTrim && (
              <>
                <div
                  className={`timeline-trim-handle start ${trimDrag?.side === "start" ? "dragging" : ""}`}
                  style={{ left: draftStartCanvasX, height: totalCanvasHeight }}
                  onPointerDown={(e) => handleTrimHandleDown(e, "start")}
                  onPointerMove={handleTrimHandleMove}
                  onPointerUp={handleTrimHandleUp}
                  onPointerCancel={handleTrimHandleUp}
                  onClick={(e) => e.stopPropagation()}
                  title={startHudLabel}
                  role="slider"
                  aria-label="Início do corte"
                >
                  <div className="trim-handle-grip">INÍCIO</div>
                  {trimDrag?.side === "start" && (
                    <div
                      className={`trim-handle-hud ${draftStartCanvasX - (scrollRef.current?.scrollLeft ?? leftRunwayPx) < 120 ? "align-left" : ""}`}
                    >
                      {startHudLabel}
                    </div>
                  )}
                </div>
                <div
                  className={`timeline-trim-handle end ${trimDrag?.side === "end" ? "dragging" : ""}`}
                  style={{ left: draftEndCanvasX, height: totalCanvasHeight }}
                  onPointerDown={(e) => handleTrimHandleDown(e, "end")}
                  onPointerMove={handleTrimHandleMove}
                  onPointerUp={handleTrimHandleUp}
                  onPointerCancel={handleTrimHandleUp}
                  onClick={(e) => e.stopPropagation()}
                  title={`Arrastar fim do corte (${formatSecShort(effTrimEndSample / sr)})`}
                  role="slider"
                  aria-label="Fim do corte"
                >
                  <div className="trim-handle-grip">FIM</div>
                  {trimDrag?.side === "end" && (
                    <div className="trim-handle-hud">Fim: {formatSecShort(effTrimEndSample / sr)}</div>
                  )}
                </div>
              </>
            )}

            <div style={{ position: "relative", marginLeft: leftRunwayPx, width: activeWidth, height: totalCanvasHeight }}>
            {project.count_in_duration_sec > 0 && (
              <div className="count-in-shade" style={{ width: px(project.count_in_duration_sec) }} />
            )}

            <svg className="timeline-grid-svg" width={activeWidth} height={totalCanvasHeight}>
              {preRollMarkers.beats.map((bt, idx) => (
                <line
                  key={`prebeat-${idx}`}
                  x1={px(bt)}
                  y1={30}
                  x2={px(bt)}
                  y2={totalCanvasHeight}
                  stroke="rgba(245, 158, 11, 0.09)"
                  strokeWidth={1}
                />
              ))}
              {preRollMarkers.bars.map((m, idx) => (
                <line
                  key={`prebar-${idx}`}
                  x1={px(m.t)}
                  y1={0}
                  x2={px(m.t)}
                  y2={totalCanvasHeight}
                  stroke="rgba(245, 158, 11, 0.28)"
                  strokeDasharray="3 3"
                  strokeWidth={1}
                />
              ))}
              {project.beat_times_quant.map((bt, idx) => (
                <line
                  key={`beat-${idx}`}
                  x1={px(bt)}
                  y1={30}
                  x2={px(bt)}
                  y2={totalCanvasHeight}
                  stroke="rgba(255,255,255,0.035)"
                  strokeWidth={1}
                />
              ))}
              {project.bar_start_times_quant.map((bt, idx) => (
                <line
                  key={`bar-${idx}`}
                  x1={px(bt)}
                  y1={0}
                  x2={px(bt)}
                  y2={totalCanvasHeight}
                  stroke={idx % 4 === 0 ? "rgba(255,255,255,0.14)" : "rgba(255,255,255,0.07)"}
                  strokeWidth={1}
                />
              ))}
              {showClickStopLine && (
                <line
                  x1={px(effClickStopSec)}
                  y1={0}
                  x2={px(effClickStopSec)}
                  y2={totalCanvasHeight}
                  stroke="#f59e0b"
                  strokeDasharray="4 3"
                  strokeWidth={1.5}
                />
              )}
              {drag && drag.moved && (
                <line
                  x1={px(drag.previewTimeQuant)}
                  y1={0}
                  x2={px(drag.previewTimeQuant)}
                  y2={totalCanvasHeight}
                  stroke="#38bdf8"
                  strokeWidth={1.6}
                />
              )}
            </svg>

            {tailFadeSec > 0.01 && (
              <div
                style={{
                  position: "absolute",
                  left: Math.max(0, px(project.total_duration_sec - tailFadeSec)),
                  width: Math.max(2, px(tailFadeSec)),
                  top: 30,
                  height: totalCanvasHeight - 30,
                  background: "linear-gradient(90deg, rgba(16,185,129,0.0) 0%, rgba(16,185,129,0.20) 100%)",
                  pointerEvents: "none",
                }}
                title="Final suave automático"
              />
            )}

            <div className={`lane-row ruler-row ${seekLocked ? "seek-locked" : ""}`} onClick={handleClickSeek}>
              {preRollMarkers.bars.map((m, idx) => {
                const barWidthPx = nBeats * firstBeatDur * zoomPps;
                const compact = barWidthPx < 54;
                const baseLbl = m.isPartial ? formatNegativeBarBeat(m.negBar, m.startBeat) : `${m.negBar}`;
                const lbl = m.isAnnounce
                  ? (compact ? `${baseLbl} An.` : `${baseLbl} Anúncio`)
                  : m.isCount
                    ? (compact ? `${baseLbl} Ct.` : `${baseLbl} Cont.`)
                    : baseLbl;
                return (
                  <span
                    key={`prelbl-${idx}`}
                    style={{
                      position: "absolute",
                      left: px(m.t) + 4,
                      top: 7,
                      fontSize: 9.5,
                      fontFamily: "var(--font-mono)",
                      color: m.isAnnounce ? "#38bdf8" : "#f59e0b",
                      fontWeight: 700,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {lbl}
                  </span>
                );
              })}
              {!canDragClickStop && showClickStopLine && effClickStopSec < project.total_duration_sec - 0.05 && (
                <span
                  style={{
                    position: "absolute",
                    left: Math.max(4, px(effClickStopSec) - 72),
                    top: 17,
                    fontSize: 9,
                    fontFamily: "var(--font-mono)",
                    color: "#fbbf24",
                    fontWeight: 700,
                    pointerEvents: "none",
                  }}
                >
                  Fim do Click
                </span>
              )}
              {project.bar_start_times_quant.map((bt, idx) => {
                const step = zoomPps < 18 ? 4 : zoomPps < 32 ? 2 : 1;
                if (idx % step !== 0) return null;
                return (
                  <span
                    key={`lbl-${idx}`}
                    style={{
                      position: "absolute",
                      left: px(bt) + 4,
                      top: 7,
                      fontSize: 10.5,
                      fontFamily: "var(--font-mono)",
                      color: idx % 4 === 0 ? "#cbd5e1" : "#64748b",
                      fontWeight: idx % 4 === 0 ? 700 : 500,
                    }}
                  >
                    {idx + 1}
                  </span>
                );
              })}
            </div>

            <div className="lane-row regions-row">
              {project.regions.map((reg: TempoRegion) => {
                const left = px(reg.start_time_quant);
                const width = Math.max(24, px(reg.end_time_quant - reg.start_time_quant) - 2);
                const isSel = !isShow && reg.id === selectedRegionId;
                return (
                  <div
                    key={reg.id}
                    className={`region-block ${isSel ? "selected" : ""}`}
                    style={{
                      left,
                      width,
                      background: `linear-gradient(180deg, ${reg.color}dd 0%, ${reg.color}99 100%)`,
                      cursor: isShow ? "default" : "pointer",
                    }}
                    onClick={() => {
                      if (!isShow) onSelectRegion(reg.id);
                    }}
                    title={`${reg.name} · ${reg.target_bpm} BPM · Compassos ${reg.start_bar}–${reg.end_bar - 1}`}
                  >
                    <div className="region-block-title">{reg.name}</div>
                    <div className="region-block-meta">
                      {Math.round(reg.target_bpm)} BPM · {reg.time_signature_num}/{reg.time_signature_den} · {reg.start_bar}–{reg.end_bar - 1}
                    </div>
                  </div>
                );
              })}
            </div>

            <div className={`lane-row bpm-row ${seekLocked ? "seek-locked" : ""}`} onClick={handleClickSeek}>
              <svg width={activeWidth} height={54} style={{ display: "block" }}>
                <path
                  d={bpmPlot.rawPath}
                  fill="none"
                  stroke="#94a3b8"
                  strokeWidth={1.4}
                  strokeDasharray="4 3"
                  opacity={0.75}
                />
                <path d={bpmPlot.quantPath} fill="none" stroke="#10b981" strokeWidth={2.3} />
              </svg>
            </div>

            <div className="lane-row cues-row" style={{ height: cuesLaneHeight }}>
              {dormantCountInCount > 0 && !isShow && (
                <button
                  type="button"
                  className="dormant-countin-chip"
                  onClick={() => {
                    const firstDormant = project.cues.find(
                      (c) => c.enabled && c.cue_kind === "count_in" && outCueSet.has(c.id)
                    );
                    if (firstDormant) onSelectCue(firstDormant.id);
                  }}
                  title="Selecionar contagem fora do trecho ativo"
                >
                  {dormantCountInCount === 1
                    ? "← 1 contagem fora do início"
                    : `← ${dormantCountInCount} contagens fora do início`}
                </button>
              )}
              {laidOutCues.map(({ cue, x, width, speakX, row }) => {
                const isCountIn = cue.cue_kind === "count_in";
                const isOut = outCueSet.has(cue.id);
                const isSup = suppressedCueSet.has(cue.id);
                const isDragging = drag?.cueId === cue.id && drag.moved;
                const drawSpanInfo =
                  isCountIn && isDragging
                    ? getPatternBlockSpanSec(
                        drag.previewBar,
                        drag.previewBeat,
                        cue.count_in_pattern,
                        project.regions,
                        (bar, beat, regs) => barBeatToQuantTime(bar, beat, regs, false)
                      )
                    : isCountIn
                      ? getPatternBlockSpanSec(
                          cue.event_bar,
                          cue.event_beat,
                          cue.count_in_pattern,
                          project.regions,
                          (bar, beat, regs) => barBeatToQuantTime(bar, beat, regs, false)
                        )
                      : null;
                const drawX = isDragging ? px(Math.max(0, drag.previewTimeQuant)) : x;
                const drawWidth =
                  isCountIn && drawSpanInfo
                    ? Math.max(36, Math.max(0, drawSpanInfo.endSec - Math.max(0, isDragging ? drag.previewTimeQuant : drawSpanInfo.startSec)) * zoomPps)
                    : width;
                const drawSpeakX = isDragging ? px(Math.max(0, drag.previewSpeakQuant)) : speakX;
                const drawRow = isDragging ? drag.frozenRow : row;
                const isSel = !isShow && cue.id === selectedCueId;
                const rowTop = drawRow * 23 + 4;
                const stepTicks =
                  isCountIn && drawSpanInfo
                    ? expandCountInSteps(
                        cue.count_in_pattern,
                        (
                          project.regions.find(
                            (r) => (isDragging ? drag.previewBar : cue.event_bar) >= r.start_bar && (isDragging ? drag.previewBar : cue.event_bar) < r.end_bar
                          ) ?? project.regions[0]
                        )?.time_signature_num ?? nBeats
                      )
                    : [];
                const spanBeatsVal = drawSpanInfo?.spanBeats ?? getCountInSpanBeats(cue.count_in_pattern, nBeats);
                const countInLabel = isCountIn
                  ? formatCountInCompactLabel(
                      cue.count_in_pattern,
                      (
                        project.regions.find(
                          (r) => (isDragging ? drag.previewBar : cue.event_bar) >= r.start_bar && (isDragging ? drag.previewBar : cue.event_bar) < r.end_bar
                        ) ?? project.regions[0]
                      )?.time_signature_num ?? nBeats,
                      drawWidth
                    )
                  : cue.display_label;
                return (
                  <React.Fragment key={cue.id}>
                    {!isCountIn && cue.enabled && drawX > drawSpeakX + 4 && (
                      <div
                        style={{
                          position: "absolute",
                          left: drawSpeakX,
                          width: drawX - drawSpeakX,
                          top: rowTop + 9,
                          height: 1,
                          background: isDragging ? "#38bdf8" : "rgba(56, 189, 248, 0.45)",
                          pointerEvents: "none",
                        }}
                      />
                    )}
                    <button
                      type="button"
                      className={`cue-flag cue-cat-${cue.category} ${isCountIn ? "cue-count-in-capsule" : ""} ${
                        isOut ? "cue-out-of-window" : ""
                      } ${isSup ? "cue-conflict" : ""} ${isSel ? "selected" : ""} ${
                        !cue.enabled ? "disabled" : ""
                      } ${isDragging ? "dragging" : ""} ${canDragCues ? "draggable" : ""}`}
                      style={{
                        left: Math.max(2, drawX - 2),
                        top: rowTop,
                        width: isCountIn ? drawWidth : undefined,
                        transition: isDragging ? "none" : undefined,
                      }}
                      onPointerDown={(e) => handleCuePointerDown(e, cue, x, row)}
                      onPointerMove={handleCuePointerMove}
                      onPointerUp={(e) => handleCuePointerUp(e, cue.id)}
                      onPointerCancel={() => {
                        setDrag(null);
                        onDragCuePreview?.(null);
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!canDragCues && !isShow) onSelectCue(cue.id);
                      }}
                      title={
                        regionsDirty && !isShow
                          ? "Aplique as regiões antes de arrastar avisos."
                          : isCountIn && drawSpanInfo
                            ? `${cue.text} · ${cue.event_bar}:${cue.event_beat} → ${drawSpanInfo.endBar}:${drawSpanInfo.endBeat} (${spanBeatsVal}t)${isOut ? " · Fora do trecho ativo" : ""}`
                            : `${cue.text} · Compasso ${cue.event_bar}:${cue.event_beat} (fala ${cue.lead_beats} tempos antes)${isSup ? " · Ocultado por contagem" : isOut ? " · Fora do trecho ativo" : ""}`
                      }
                    >
                      {isCountIn &&
                        spanBeatsVal > 0 &&
                        stepTicks.slice(1).map((st, tIdx) => (
                          <span
                            key={`tick-${cue.id}-${tIdx}`}
                            className="cue-count-in-tick"
                            style={{ left: `${Math.min(98, (st.beat_offset / spanBeatsVal) * 100)}%` }}
                          />
                        ))}
                      {canDragCues && <GripVertical size={9} style={{ opacity: 0.65, flexShrink: 0 }} />}
                      <span style={{ position: "relative", zIndex: 1 }}>{countInLabel}</span>
                    </button>
                    {isDragging && (() => {
                      if (isCountIn && drawSpanInfo) {
                        const crossesBar1 = drag.previewBar < 0 && drawSpanInfo.endBar >= 1;
                        const atLeftEdge = committedLeadInBeats > 0 && drag.previewTimeQuant <= 0.02;
                        return (
                          <div
                            className={`cue-drag-hud ${drag.hudBelow ? "below" : ""}`}
                            style={{ left: drag.hudLeft, top: drag.hudTop }}
                          >
                            Contagem: {drag.previewBar}:{drag.previewBeat} → {drawSpanInfo.endBar}:{drawSpanInfo.endBeat} ({spanBeatsVal} tempos{crossesBar1 ? " · cruza compasso 1" : ""})
                            {atLeftEdge ? ' · Arraste "INÍCIO" para abrir mais compassos' : ""}
                          </div>
                        );
                      }
                      const speakSnap = quantTimeToSnappedBarBeat(
                        drag.previewSpeakQuant,
                        project.regions,
                        project.total_duration_sec,
                        0,
                        committedLeadInBeats
                      );
                      return (
                        <div
                          className={`cue-drag-hud ${drag.hudBelow ? "below" : ""}`}
                          style={{ left: drag.hudLeft, top: drag.hudTop }}
                        >
                          Compasso {drag.previewBar} · Tempo {drag.previewBeat} (fala {speakSnap.event_bar}:{speakSnap.event_beat})
                        </div>
                      );
                    })()}
                  </React.Fragment>
                );
              })}
            </div>

            {project.tracks.map((tr) => {
              const st = mixStates[tr.id];
              const isAudiblyMuted = st ? st.muted || (anySolo && !st.solo) : false;
              const trackWidth = px(tr.duration_sec || project.total_duration_sec);
              return (
                <div
                  key={tr.id}
                  className={`lane-row track-row ${isAudiblyMuted ? "track-muted" : ""} ${seekLocked ? "seek-locked" : ""}`}
                  onClick={handleClickSeek}
                >
                  <WaveformSvg
                    peaks={tr.peaks}
                    width={Math.max(40, trackWidth)}
                    height={68}
                    color={tr.color}
                  />
                </div>
              );
            })}

            {canDragClickStop && (
              <div
                className={`timeline-click-stop-handle ${clickStopDrag ? "dragging" : ""}`}
                style={{ left: Math.max(0, Math.min(activeWidth, px(effClickStopSec))), height: totalCanvasHeight }}
                onPointerDown={handleClickStopDown}
                onPointerMove={handleClickStopMove}
                onPointerUp={handleClickStopUp}
                onPointerCancel={handleClickStopUp}
                onClick={(e) => e.stopPropagation()}
                title={clickStopHudText}
                role="slider"
                aria-label="Fim do Click"
              >
                <div className="click-stop-grip">FIM CLICK</div>
                {clickStopDrag && (
                  <div className={`trim-handle-hud ${px(effClickStopSec) < 120 ? "align-left" : ""}`}>
                    {clickStopHudText}
                  </div>
                )}
              </div>
            )}

            <div className="playhead-line" style={{ transform: `translateX(${px(currentTime)}px)` }}>
              <div className="playhead-cap" />
            </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
