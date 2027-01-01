import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { RotateCcw, X } from "lucide-react";
import type { EqBandFilterType, EqParams, MasterEqParams } from "../../types";
import type { MultitrackAudioEngine, RtaTarget } from "../../audio/MultitrackAudioEngine";
import {
  EQ_BAND_META,
  canonicalEqSlope,
  cycleEqSlope,
  formatEqSlopeLabel,
  isEqHpfActive,
  isEqHpfEnabled,
  isEqLpfActive,
  isEqLpfEnabled,
  stepEqSlope,
} from "../../utils/dspParams";
import { computeEqResponse } from "../../utils/eqResponse";
import { withShortcut } from "../../utils/shortcuts";
import type { EqPatchOptions } from "./EqualizerRackModule";
import { EqRtaCanvas } from "./EqRtaCanvas";
import { FilterCurveIcon } from "./FilterCurveIcon";
import { SteppedSwitchButton, type SteppedSwitchOption } from "./SteppedSwitchButton";
import {
  EQ_GAIN_LIMIT_DB,
  EQ_MAX_HZ,
  EQ_MIN_HZ,
  HPF_MAX_HZ,
  HPF_MIN_HZ,
  LPF_MAX_HZ,
  LPF_MIN_HZ,
  NOTCH_Q_DEFAULT,
  coerceBandQForType,
  computeFilterDb,
  computeSingleBandDb,
  dbToNormY,
  deltaNormToLogQ,
  getBandQBounds,
  hzToNormX,
  normXToHz,
  normYToDb,
  snapHpfHz,
  snapLpfHz,
} from "./eqGraphMath";
import { valueToNorm } from "./RotaryKnob";
import {
  computeWheelNextValue,
  consumeWheelTick,
  createWheelAccumulator,
  createWheelGestureCoalescer,
} from "./knobWheel";
import { fmtDb, fmtHz } from "./rackFormat";

type EqNodeId = "hpf" | "lpf" | "b0" | "b1" | "b2" | "b3";
type BandIndex = 0 | 1 | 2 | 3;

const BAND_TYPE_OPTIONS: readonly SteppedSwitchOption<EqBandFilterType>[] = [
  { value: "bell", label: "Bell" },
  { value: "low_shelf", label: "Low Shelf" },
  { value: "high_shelf", label: "High Shelf" },
  { value: "notch", label: "Notch" },
];

const BAND_CODES: readonly string[] = ["LF", "LMF", "HMF", "HF"];
const ORDERED_NODE_IDS: readonly EqNodeId[] = ["hpf", "b0", "b1", "b2", "b3", "lpf"];
const BRASS_COLOR = "#8c6928";

const FREQ_GRID = [
  { hz: 30, label: "30", major: false },
  { hz: 50, label: "50", major: false },
  { hz: 100, label: "100", major: true },
  { hz: 200, label: "200", major: false },
  { hz: 500, label: "500", major: false },
  { hz: 1000, label: "1k", major: true },
  { hz: 2000, label: "2k", major: false },
  { hz: 5000, label: "5k", major: false },
  { hz: 10000, label: "10k", major: true },
  { hz: 15000, label: "15k", major: false },
] as const;

const DB_GRID = [24, 18, 12, 6, 0, -6, -12, -18, -24] as const;

const SVG_W = 1000;
const SVG_H = 400;
const DRAG_DEADZONE_PX = 2;
const SHIFT_FINE_FACTOR = 0.2;

function isBandNode(id: EqNodeId): id is "b0" | "b1" | "b2" | "b3" {
  return id === "b0" || id === "b1" || id === "b2" || id === "b3";
}

function bandIndexOf(id: "b0" | "b1" | "b2" | "b3"): BandIndex {
  return Number(id[1]) as BandIndex;
}

function buildLineAndFillPaths(freqs: Float64Array, dbVals: Float64Array): { line: string; fill: string } {
  const zeroY = dbToNormY(0) * SVG_H;
  let line = "";
  let firstX = 0;
  let lastX = SVG_W;
  for (let i = 0; i < freqs.length; i++) {
    const x = hzToNormX(freqs[i]) * SVG_W;
    const y = dbToNormY(dbVals[i]) * SVG_H;
    if (i === 0) {
      firstX = x;
      line = `M ${x.toFixed(1)} ${y.toFixed(1)}`;
    } else {
      line += ` L ${x.toFixed(1)} ${y.toFixed(1)}`;
    }
    lastX = x;
  }
  const fill = `${line} L ${lastX.toFixed(1)} ${zeroY.toFixed(1)} L ${firstX.toFixed(1)} ${zeroY.toFixed(1)} Z`;
  return { line, fill };
}

function fmtQ(q: number): string {
  return q.toFixed(2).replace(".", ",");
}

interface DragState {
  nodeId: EqNodeId;
  pointerId: number;
  startClientX: number;
  startClientY: number;
  lastClientX: number;
  lastClientY: number;
  accNx: number;
  accNy: number;
  accQNorm: number;
  dragging: boolean;
  startHpfHz: number;
  startHpfEnabled: boolean;
  startLpfHz: number;
  startLpfEnabled: boolean;
  startBand?: { hz: number; gain_db: number; q: number };
  fieldKey: string;
  label: string;
  pendingClientX: number;
  pendingClientY: number;
  pendingShift: boolean;
  hasPending: boolean;
  rafId: number | null;
}

export interface EqGraphModalProps {
  eq: EqParams | MasterEqParams;
  enabled: boolean;
  disabled: boolean;
  scopeLabel: string;
  ariaScope?: "suffix" | "prefix";
  engine?: MultitrackAudioEngine | null;
  rtaTarget?: RtaTarget;
  presetOptions: readonly SteppedSwitchOption<string>[];
  activePresetId: string | null;
  onSelectPreset: (presetId: string) => void;
  onToggleEnabled: () => void;
  onResetSection: () => void;
  onToggleAutoMakeup: (nextVal: boolean) => void;
  onPatchEq: (updater: (eq: EqParams | MasterEqParams) => void, opts: EqPatchOptions) => void;
  getGestureProps: (
    fieldKey: string,
    label: string
  ) => {
    onGestureStart?: () => void;
    onGestureEnd?: () => void;
    onGestureCancel?: () => void;
  };
  onClose: () => void;
}

export const EqGraphModal: React.FC<EqGraphModalProps> = ({
  eq,
  enabled,
  disabled,
  scopeLabel,
  ariaScope = "suffix",
  engine = null,
  rtaTarget,
  presetOptions,
  activePresetId,
  onSelectPreset,
  onToggleEnabled,
  onResetSection,
  onToggleAutoMakeup,
  onPatchEq,
  getGestureProps,
  onClose,
}) => {
  const isPrefix = ariaScope === "prefix";
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const plotRef = useRef<HTMLDivElement | null>(null);

  const [selectedNode, setSelectedNode] = useState<EqNodeId>("b2");
  const [rtaEnabled, setRtaEnabled] = useState(true);
  const canRta = Boolean(engine && rtaTarget);
  const [hoveredNode, setHoveredNode] = useState<EqNodeId | null>(null);
  const [draggingNode, setDraggingNode] = useState<EqNodeId | null>(null);
  const [scrollingQBand, setScrollingQBand] = useState<BandIndex | null>(null);
  const [scrollingSlopeFilter, setScrollingSlopeFilter] = useState<"hpf" | "lpf" | null>(null);
  const [editingQ, setEditingQ] = useState(false);
  const [qDraftText, setQDraftText] = useState("");
  const qInputRef = useRef<HTMLInputElement | null>(null);
  const qReadoutRef = useRef<HTMLDivElement | null>(null);
  const slopeReadoutRef = useRef<HTMLDivElement | null>(null);
  const skipQBlurRef = useRef(false);
  const editingQRef = useRef(false);
  editingQRef.current = editingQ;

  const dragRef = useRef<DragState | null>(null);
  const qPulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const slopePulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wheelAccRef = useRef(createWheelAccumulator());
  const wheelTargetRef = useRef<{ fieldKey: string; label: string } | null>(null);

  const latestRef = useRef({
    eq,
    disabled,
    selectedNode,
    hoveredNode,
    draggingNode,
    isPrefix,
    scopeLabel,
    onPatchEq,
    getGestureProps,
    onClose,
  });
  latestRef.current = {
    eq,
    disabled,
    selectedNode,
    hoveredNode,
    draggingNode,
    isPrefix,
    scopeLabel,
    onPatchEq,
    getGestureProps,
    onClose,
  };

  const nodeLabel = (id: EqNodeId): string => {
    if (id === "hpf") return "HPF";
    if (id === "lpf") return "LPF";
    return BAND_CODES[bandIndexOf(id)];
  };

  const gestureMeta = (id: EqNodeId): { fieldKey: string; label: string } => {
    if (id === "hpf") {
      return {
        fieldKey: "hpf",
        label: isPrefix ? "Master HPF" : `HPF (${scopeLabel})`,
      };
    }
    if (id === "lpf") {
      return {
        fieldKey: "lpf",
        label: isPrefix ? "Master LPF" : `LPF (${scopeLabel})`,
      };
    }
    const idx = bandIndexOf(id);
    const meta = EQ_BAND_META[idx];
    return {
      fieldKey: `b${idx + 1}_graph`,
      label: isPrefix ? `Master EQ ${meta.label}` : `EQ ${meta.label} (${scopeLabel})`,
    };
  };

  const wheelCoalescerRef = useRef(
    createWheelGestureCoalescer(
      () => {
        const target = wheelTargetRef.current;
        if (!target) return;
        latestRef.current.getGestureProps(target.fieldKey, target.label).onGestureStart?.();
      },
      () => {
        const target = wheelTargetRef.current;
        wheelTargetRef.current = null;
        if (!target) return;
        latestRef.current.getGestureProps(target.fieldKey, target.label).onGestureEnd?.();
      }
    )
  );

  const cancelNodeDragRaf = (d: DragState | null) => {
    if (d && d.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(d.rafId);
      d.rafId = null;
    }
  };

  // Focus close button on mount and restore focus on unmount
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();
    return () => {
      cancelNodeDragRaf(dragRef.current);
      if (qPulseTimerRef.current !== null) clearTimeout(qPulseTimerRef.current);
      if (slopePulseTimerRef.current !== null) clearTimeout(slopePulseTimerRef.current);
      wheelCoalescerRef.current.flush();
      if (prev && document.contains(prev)) prev.focus();
    };
  }, []);

  useEffect(() => {
    if (editingQ && qInputRef.current) {
      qInputRef.current.focus();
      qInputRef.current.select();
    }
  }, [editingQ]);

  useEffect(() => {
    setEditingQ(false);
  }, [selectedNode]);

  const restoreDrag = (d: DragState) => {
    const cur = latestRef.current;
    cur.onPatchEq(
      (targetEq) => {
        if (d.nodeId === "hpf") {
          targetEq.hpf_hz = d.startHpfHz;
          targetEq.hpf_enabled = d.startHpfEnabled;
        } else if (d.nodeId === "lpf") {
          targetEq.lpf_hz = d.startLpfHz;
          targetEq.lpf_enabled = d.startLpfEnabled;
        } else if (d.startBand) {
          const idx = bandIndexOf(d.nodeId);
          targetEq.bands[idx].hz = d.startBand.hz;
          targetEq.bands[idx].gain_db = d.startBand.gain_db;
          targetEq.bands[idx].q = d.startBand.q;
        }
      },
      { fieldKey: d.fieldKey, label: d.label, continuous: true }
    );
    cur.getGestureProps(d.fieldKey, d.label).onGestureCancel?.();
  };

  // Capture-phase Escape so closing the expanded graph never closes the underlying rack modal
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.shiftKey) return;
      if (editingQRef.current) {
        e.preventDefault();
        e.stopPropagation();
        skipQBlurRef.current = true;
        setEditingQ(false);
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const d = dragRef.current;
      if (d) {
        cancelNodeDragRaf(d);
        dragRef.current = null;
        setDraggingNode(null);
        if (d.dragging) {
          restoreDrag(d);
        }
        return;
      }
      latestRef.current.onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  // Non-passive wheel listener for smooth Q adjustment (bands) and Slope stepping (HPF/LPF)
  useEffect(() => {
    const el = plotRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const cur = latestRef.current;
      if (cur.disabled) return;

      const candidate = (cur.draggingNode ?? cur.hoveredNode ?? cur.selectedNode) as EqNodeId;
      const dir = consumeWheelTick(wheelAccRef.current, e.deltaY, e.deltaMode);
      if (dir === 0) return;

      if (candidate === "hpf" || candidate === "lpf") {
        const curSlope = canonicalEqSlope(
          candidate === "hpf" ? cur.eq.hpf_slope : cur.eq.lpf_slope
        );
        const nextSlope = stepEqSlope(curSlope, dir);
        if (nextSlope === curSlope) return;
        const fieldKey = `${candidate}_slope`;
        const label = cur.isPrefix
          ? `Master ${candidate.toUpperCase()} Slope`
          : `${candidate.toUpperCase()} Slope (${cur.scopeLabel})`;
        wheelTargetRef.current = { fieldKey, label };
        wheelCoalescerRef.current.touch();
        cur.onPatchEq(
          (targetEq) => {
            if (candidate === "hpf") targetEq.hpf_slope = nextSlope;
            else targetEq.lpf_slope = nextSlope;
          },
          { fieldKey, label, continuous: true }
        );
        setSelectedNode(candidate);
        setScrollingSlopeFilter(candidate);
        if (slopePulseTimerRef.current !== null) clearTimeout(slopePulseTimerRef.current);
        slopePulseTimerRef.current = setTimeout(() => {
          slopePulseTimerRef.current = null;
          setScrollingSlopeFilter(null);
        }, 700);
        return;
      }

      if (!isBandNode(candidate)) return;
      const idx = bandIndexOf(candidate);
      const band = cur.eq.bands[idx];
      const meta = EQ_BAND_META[idx];

      const qBounds = getBandQBounds(band.filter_type);
      const nextQ = computeWheelNextValue({
        value: band.q,
        min: qBounds.min,
        max: qBounds.max,
        step: 0.1,
        scale: "log",
        dir,
        fine: e.shiftKey,
      });
      if (Math.abs(nextQ - band.q) <= 1e-6) return;

      const fieldKey = `b${idx + 1}q`;
      const label = cur.isPrefix
        ? `Master EQ ${meta.label} Q`
        : `EQ ${meta.label} Q (${cur.scopeLabel})`;

      wheelTargetRef.current = { fieldKey, label };
      wheelCoalescerRef.current.touch();
      cur.onPatchEq(
        (targetEq) => {
          targetEq.enabled = true;
          targetEq.bands[idx].q = nextQ;
        },
        { fieldKey, label, continuous: true }
      );

      setSelectedNode(candidate);
      setScrollingQBand(idx);
      if (qPulseTimerRef.current !== null) clearTimeout(qPulseTimerRef.current);
      qPulseTimerRef.current = setTimeout(() => {
        qPulseTimerRef.current = null;
        setScrollingQBand(null);
      }, 700);
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    const el = slopeReadoutRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const cur = latestRef.current;
      if (cur.disabled) return;
      const sel = cur.selectedNode;
      if (sel !== "hpf" && sel !== "lpf") return;
      const dir = consumeWheelTick(wheelAccRef.current, e.deltaY, e.deltaMode);
      if (dir === 0) return;
      const curSlope = canonicalEqSlope(sel === "hpf" ? cur.eq.hpf_slope : cur.eq.lpf_slope);
      const nextSlope = stepEqSlope(curSlope, dir);
      if (nextSlope === curSlope) return;
      const fieldKey = `${sel}_slope`;
      const label = cur.isPrefix
        ? `Master ${sel.toUpperCase()} Slope`
        : `${sel.toUpperCase()} Slope (${cur.scopeLabel})`;
      wheelTargetRef.current = { fieldKey, label };
      wheelCoalescerRef.current.touch();
      cur.onPatchEq(
        (targetEq) => {
          if (sel === "hpf") targetEq.hpf_slope = nextSlope;
          else targetEq.lpf_slope = nextSlope;
        },
        { fieldKey, label, continuous: true }
      );
      setScrollingSlopeFilter(sel);
      if (slopePulseTimerRef.current !== null) clearTimeout(slopePulseTimerRef.current);
      slopePulseTimerRef.current = setTimeout(() => {
        slopePulseTimerRef.current = null;
        setScrollingSlopeFilter(null);
      }, 700);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [selectedNode]);

  const activeNode: EqNodeId = draggingNode ?? hoveredNode ?? selectedNode;

  const { mainLine, mainFill, activeBandLine, activeBandFill, activeBandColor } = useMemo(() => {
    const curve = computeEqResponse(eq, {
      sampleRate: 48000,
      numPoints: 200,
      minHz: EQ_MIN_HZ,
      maxHz: EQ_MAX_HZ,
    });
    const main = buildLineAndFillPaths(curve.freqs, curve.db);

    let actLine = "";
    let actFill = "";
    let actColor = "#7dc4f5";
    if (activeNode === "hpf") {
      if (isEqHpfActive(eq)) {
        const vals = computeFilterDb("hpf", eq.hpf_hz, curve.freqs, 48000, eq.hpf_slope);
        const p = buildLineAndFillPaths(curve.freqs, vals);
        actLine = p.line;
        actFill = p.fill;
      }
      actColor = BRASS_COLOR;
    } else if (activeNode === "lpf") {
      if (isEqLpfActive(eq)) {
        const vals = computeFilterDb("lpf", eq.lpf_hz, curve.freqs, 48000, eq.lpf_slope);
        const p = buildLineAndFillPaths(curve.freqs, vals);
        actLine = p.line;
        actFill = p.fill;
      }
      actColor = BRASS_COLOR;
    } else {
      const idx = bandIndexOf(activeNode);
      const vals = computeSingleBandDb(eq.bands[idx], curve.freqs);
      const p = buildLineAndFillPaths(curve.freqs, vals);
      actLine = p.line;
      actFill = p.fill;
      actColor = EQ_BAND_META[idx].color;
    }

    return {
      mainLine: main.line,
      mainFill: main.fill,
      activeBandLine: actLine,
      activeBandFill: actFill,
      activeBandColor: actColor,
    };
  }, [eq, activeNode]);

  const getNodeCoords = (id: EqNodeId): { nx: number; ny: number } => {
    if (id === "hpf") return { nx: hzToNormX(eq.hpf_hz), ny: dbToNormY(0) };
    if (id === "lpf") return { nx: hzToNormX(eq.lpf_hz), ny: dbToNormY(0) };
    const idx = bandIndexOf(id);
    const band = eq.bands[idx];
    const isNotch = (band.filter_type ?? "bell") === "notch";
    return {
      nx: hzToNormX(band.hz),
      ny: isNotch ? dbToNormY(0) : dbToNormY(band.gain_db),
    };
  };

  const hpfEnabled = isEqHpfEnabled(eq);
  const lpfEnabled = isEqLpfEnabled(eq);
  const hpfSlope = canonicalEqSlope(eq.hpf_slope);
  const lpfSlope = canonicalEqSlope(eq.lpf_slope);

  const toggleFilterEnabled = (id: "hpf" | "lpf", forceVal?: boolean) => {
    if (disabled) return;
    const curOn = id === "hpf" ? hpfEnabled : lpfEnabled;
    const nextOn = forceVal !== undefined ? forceVal : !curOn;
    onPatchEq(
      (cur) => {
        if (id === "hpf") {
          cur.hpf_enabled = nextOn;
        } else {
          cur.lpf_enabled = nextOn;
        }
        if (nextOn) cur.enabled = true;
      },
      {
        fieldKey: `${id}_enabled`,
        label: isPrefix
          ? `${nextOn ? "Ligar" : "Desligar"} Master ${id.toUpperCase()}`
          : `${nextOn ? "Ligar" : "Desligar"} ${id.toUpperCase()} (${scopeLabel})`,
        continuous: false,
      }
    );
  };

  const resetNodeGainOrFilter = (id: EqNodeId) => {
    if (disabled) return;
    if (id === "hpf" || id === "lpf") {
      toggleFilterEnabled(id, false);
      return;
    }
    const idx = bandIndexOf(id);
    const meta = EQ_BAND_META[idx];
    const isNotch = (eq.bands[idx].filter_type ?? "bell") === "notch";
    if (isNotch) {
      onPatchEq(
        (cur) => {
          cur.bands[idx].q = NOTCH_Q_DEFAULT;
        },
        {
          fieldKey: `b${idx + 1}q`,
          label: isPrefix ? `Master EQ ${meta.label} Q` : `EQ ${meta.label} Q (${scopeLabel})`,
          continuous: false,
        }
      );
      return;
    }
    onPatchEq(
      (cur) => {
        cur.bands[idx].gain_db = 0;
      },
      {
        fieldKey: `b${idx + 1}g`,
        label: isPrefix ? `Master EQ ${meta.label}` : `EQ ${meta.label} (${scopeLabel})`,
        continuous: false,
      }
    );
  };

  const resetNodeFull = (id: EqNodeId) => {
    if (disabled) return;
    if (id === "hpf") {
      onPatchEq(
        (cur) => {
          cur.hpf_hz = HPF_MIN_HZ;
          cur.hpf_slope = "18db";
          cur.hpf_enabled = false;
        },
        { fieldKey: "hpf_reset", label: isPrefix ? "Zerar HPF Master" : `Zerar HPF (${scopeLabel})`, continuous: false }
      );
      return;
    }
    if (id === "lpf") {
      onPatchEq(
        (cur) => {
          cur.lpf_hz = LPF_MAX_HZ;
          cur.lpf_slope = "18db";
          cur.lpf_enabled = false;
        },
        { fieldKey: "lpf_reset", label: isPrefix ? "Zerar LPF Master" : `Zerar LPF (${scopeLabel})`, continuous: false }
      );
      return;
    }
    const idx = bandIndexOf(id);
    const meta = EQ_BAND_META[idx];
    onPatchEq(
      (cur) => {
        cur.bands[idx].hz = meta.hz;
        cur.bands[idx].q = getBandQBounds(cur.bands[idx].filter_type).defaultQ;
        cur.bands[idx].gain_db = 0;
      },
      {
        fieldKey: `b${idx + 1}_reset`,
        label: isPrefix ? `Zerar ${meta.label} Master` : `Zerar ${meta.label} (${scopeLabel})`,
        continuous: false,
      }
    );
  };

  const handleNodePointerDown = (id: EqNodeId, e: React.PointerEvent<HTMLButtonElement>) => {
    setSelectedNode(id);
    if (disabled || e.button !== 0) return;

    if (e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      resetNodeFull(id);
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.focus();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without active pointer
    }

    const { nx, ny } = getNodeCoords(id);
    const { fieldKey, label } = gestureMeta(id);
    const band = isBandNode(id) ? eq.bands[bandIndexOf(id)] : undefined;
    const initQNorm = band
      ? (() => {
          const qb = getBandQBounds(band.filter_type);
          return valueToNorm(band.q, qb.min, qb.max, "log");
        })()
      : 0.5;
    dragRef.current = {
      nodeId: id,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      lastClientX: e.clientX,
      lastClientY: e.clientY,
      accNx: nx,
      accNy: ny,
      accQNorm: initQNorm,
      dragging: false,
      startHpfHz: eq.hpf_hz,
      startHpfEnabled: hpfEnabled,
      startLpfHz: eq.lpf_hz,
      startLpfEnabled: lpfEnabled,
      startBand: band ? { hz: band.hz, gain_db: band.gain_db, q: band.q } : undefined,
      fieldKey,
      label,
      pendingClientX: e.clientX,
      pendingClientY: e.clientY,
      pendingShift: e.shiftKey,
      hasPending: false,
      rafId: null,
    };
  };

  const flushNodeDrag = () => {
    const d = dragRef.current;
    if (!d) return;
    cancelNodeDragRaf(d);
    if (!d.dragging || !d.hasPending) return;
    const plotEl = plotRef.current;
    if (!plotEl) return;
    d.hasPending = false;
    const cur = latestRef.current;

    const rect = plotEl.getBoundingClientRect();
    const w = Math.max(rect.width, 1);
    const h = Math.max(rect.height, 1);
    const scale = d.pendingShift ? SHIFT_FINE_FACTOR : 1;
    const dx = ((d.pendingClientX - d.lastClientX) / w) * scale;
    const dy = ((d.pendingClientY - d.lastClientY) / h) * scale;
    d.lastClientX = d.pendingClientX;
    d.lastClientY = d.pendingClientY;
    d.accNx = Math.max(0, Math.min(1, d.accNx + dx));
    const minBandNy = isBandNode(d.nodeId) ? dbToNormY(EQ_GAIN_LIMIT_DB) : 0;
    const maxBandNy = isBandNode(d.nodeId) ? dbToNormY(-EQ_GAIN_LIMIT_DB) : 1;
    d.accNy = Math.max(minBandNy, Math.min(maxBandNy, d.accNy + dy));

    if (d.nodeId === "hpf") {
      const nextHz = snapHpfHz(normXToHz(d.accNx, HPF_MIN_HZ, HPF_MAX_HZ));
      cur.onPatchEq(
        (targetEq) => {
          targetEq.enabled = true;
          targetEq.hpf_enabled = true;
          targetEq.hpf_hz = nextHz;
        },
        { fieldKey: d.fieldKey, label: d.label, continuous: true }
      );
      return;
    }

    if (d.nodeId === "lpf") {
      const nextHz = snapLpfHz(normXToHz(d.accNx, LPF_MIN_HZ, LPF_MAX_HZ));
      cur.onPatchEq(
        (targetEq) => {
          targetEq.enabled = true;
          targetEq.lpf_enabled = true;
          targetEq.lpf_hz = nextHz;
        },
        { fieldKey: d.fieldKey, label: d.label, continuous: true }
      );
      return;
    }

    const idx = bandIndexOf(d.nodeId);
    const meta = EQ_BAND_META[idx];
    const isNotch = (cur.eq.bands[idx].filter_type ?? "bell") === "notch";
    const nextHz = normXToHz(d.accNx, meta.minHz, meta.maxHz);
    if (isNotch) {
      const qb = getBandQBounds("notch");
      // Drag UP (-dy) increases Q (narrower); drag DOWN (+dy) decreases Q (wider)
      const res = deltaNormToLogQ(d.accQNorm, -dy, qb.min, qb.max, d.pendingShift);
      d.accQNorm = res.norm;
      cur.onPatchEq(
        (targetEq) => {
          targetEq.enabled = true;
          targetEq.bands[idx].hz = nextHz;
          targetEq.bands[idx].q = res.q;
        },
        { fieldKey: d.fieldKey, label: d.label, continuous: true }
      );
      return;
    }
    const nextGain = normYToDb(d.accNy, d.pendingShift ? 0.1 : 0.5);

    cur.onPatchEq(
      (targetEq) => {
        targetEq.enabled = true;
        targetEq.bands[idx].hz = nextHz;
        targetEq.bands[idx].gain_db = nextGain;
      },
      { fieldKey: d.fieldKey, label: d.label, continuous: true }
    );
  };

  const handleNodePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (!plotRef.current) return;

    const totalDx = e.clientX - d.startClientX;
    const totalDy = e.clientY - d.startClientY;
    if (!d.dragging) {
      if (Math.hypot(totalDx, totalDy) < DRAG_DEADZONE_PX) return;
      d.dragging = true;
      setDraggingNode(d.nodeId);
      getGestureProps(d.fieldKey, d.label).onGestureStart?.();
    }

    d.pendingClientX = e.clientX;
    d.pendingClientY = e.clientY;
    d.pendingShift = e.shiftKey;
    d.hasPending = true;
    if (typeof requestAnimationFrame === "function") {
      if (d.rafId === null) {
        d.rafId = requestAnimationFrame(() => {
          if (dragRef.current === d) flushNodeDrag();
        });
      }
    } else {
      flushNodeDrag();
    }
  };

  const finishDrag = (e: React.PointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (!cancelled) {
      flushNodeDrag();
    } else {
      cancelNodeDragRaf(d);
    }
    dragRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore synthetic events
    }
    if (d.dragging) {
      setDraggingNode(null);
      if (cancelled) {
        restoreDrag(d);
      } else {
        getGestureProps(d.fieldKey, d.label).onGestureEnd?.();
      }
    }
  };

  const handleNodeKeyDown = (id: EqNodeId, e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    const fine = e.shiftKey;

    if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      e.stopPropagation();
      resetNodeGainOrFilter(id);
      return;
    }

    const { fieldKey, label } = gestureMeta(id);
    if (id === "hpf" || id === "lpf") {
      if (
        e.key === "ArrowUp" ||
        e.key === "ArrowDown" ||
        e.key === "[" ||
        e.key === "]" ||
        e.key === "-" ||
        e.key === "+" ||
        e.key === "="
      ) {
        e.preventDefault();
        e.stopPropagation();
        const dir =
          e.key === "ArrowUp" || e.key === "]" || e.key === "+" || e.key === "=" ? 1 : -1;
        const curSlope = id === "hpf" ? hpfSlope : lpfSlope;
        const nextSlope = stepEqSlope(curSlope, dir);
        if (nextSlope === curSlope) return;
        onPatchEq(
          (cur) => {
            if (id === "hpf") cur.hpf_slope = nextSlope;
            else cur.lpf_slope = nextSlope;
          },
          {
            fieldKey: `${id}_slope`,
            label: isPrefix
              ? `Master ${id.toUpperCase()} ${formatEqSlopeLabel(nextSlope)}`
              : `${id.toUpperCase()} ${formatEqSlopeLabel(nextSlope)} (${scopeLabel})`,
            continuous: false,
          }
        );
        return;
      }
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      e.stopPropagation();
      const dir = e.key === "ArrowRight" ? 1 : -1;
      const curHz = id === "hpf" ? eq.hpf_hz : eq.lpf_hz;
      const min = id === "hpf" ? HPF_MIN_HZ : LPF_MIN_HZ;
      const max = id === "hpf" ? HPF_MAX_HZ : LPF_MAX_HZ;
      const rawNext = computeWheelNextValue({
        value: curHz,
        min,
        max,
        step: id === "hpf" ? 1 : 10,
        scale: "log",
        dir,
        fine,
      });
      const nextHz = id === "hpf" ? snapHpfHz(rawNext) : snapLpfHz(rawNext);
      onPatchEq(
        (cur) => {
          cur.enabled = true;
          if (id === "hpf") {
            cur.hpf_enabled = true;
            cur.hpf_hz = nextHz;
          } else {
            cur.lpf_enabled = true;
            cur.lpf_hz = nextHz;
          }
        },
        { fieldKey, label, continuous: false }
      );
      return;
    }

    const idx = bandIndexOf(id);
    const band = eq.bands[idx];
    const meta = EQ_BAND_META[idx];
    const isNotch = (band.filter_type ?? "bell") === "notch";

    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      const dir = e.key === "ArrowRight" ? 1 : -1;
      const nextHz = Math.round(
        computeWheelNextValue({
          value: band.hz,
          min: meta.minHz,
          max: meta.maxHz,
          step: band.hz >= 1000 ? 10 : 1,
          scale: "log",
          dir,
          fine,
        })
      );
      onPatchEq(
        (cur) => {
          cur.enabled = true;
          cur.bands[idx].hz = Math.max(meta.minHz, Math.min(meta.maxHz, nextHz));
        },
        { fieldKey, label, continuous: false }
      );
      return;
    }

    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      if (isNotch) {
        const dir = e.key === "ArrowUp" ? 1 : -1;
        const qBounds = getBandQBounds("notch");
        const nextQ = computeWheelNextValue({
          value: band.q,
          min: qBounds.min,
          max: qBounds.max,
          step: 0.1,
          scale: "log",
          dir,
          fine,
        });
        onPatchEq(
          (cur) => {
            cur.enabled = true;
            cur.bands[idx].q = nextQ;
          },
          { fieldKey: `b${idx + 1}q`, label: isPrefix ? `Master EQ ${meta.label} Q` : `EQ ${meta.label} Q (${scopeLabel})`, continuous: false }
        );
        return;
      }
      const step = fine ? 0.1 : 0.5;
      const delta = e.key === "ArrowUp" ? step : -step;
      const nextGain = Math.max(
        -EQ_GAIN_LIMIT_DB,
        Math.min(EQ_GAIN_LIMIT_DB, Number((band.gain_db + delta).toFixed(2)))
      );
      onPatchEq(
        (cur) => {
          cur.enabled = true;
          cur.bands[idx].gain_db = nextGain;
        },
        { fieldKey, label, continuous: false }
      );
      return;
    }

    if (e.key === "[" || e.key === "]" || e.key === "-" || e.key === "+" || e.key === "=") {
      e.preventDefault();
      e.stopPropagation();
      const dir = e.key === "]" || e.key === "+" || e.key === "=" ? 1 : -1;
      const qBounds = getBandQBounds(band.filter_type);
      const nextQ = computeWheelNextValue({
        value: band.q,
        min: qBounds.min,
        max: qBounds.max,
        step: 0.1,
        scale: "log",
        dir,
        fine,
      });
      onPatchEq(
        (cur) => {
          cur.enabled = true;
          cur.bands[idx].q = nextQ;
        },
        { fieldKey, label, continuous: false }
      );
    }
  };

  const staticGridLines = useMemo(
    () => (
      <>
        {FREQ_GRID.map((g) => {
          const x = hzToNormX(g.hz) * SVG_W;
          return (
            <line
              key={g.hz}
              x1={x}
              y1={0}
              x2={x}
              y2={SVG_H}
              stroke={g.major ? "rgba(255,255,255,0.14)" : "rgba(255,255,255,0.06)"}
              strokeWidth={g.major ? 1.2 : 0.8}
            />
          );
        })}
        {DB_GRID.map((dbVal) => {
          const y = dbToNormY(dbVal) * SVG_H;
          return (
            <line
              key={dbVal}
              x1={0}
              y1={y}
              x2={SVG_W}
              y2={y}
              stroke={dbVal === 0 ? "rgba(255,255,255,0.3)" : "rgba(255,255,255,0.08)"}
              strokeWidth={dbVal === 0 ? 1.3 : 0.8}
              strokeDasharray={dbVal === 0 ? undefined : "4 5"}
            />
          );
        })}
      </>
    ),
    []
  );

  const renderHudText = (id: EqNodeId): string => {
    if (id === "hpf") {
      return `HPF · ${fmtHz(eq.hpf_hz)} · ${hpfEnabled ? formatEqSlopeLabel(hpfSlope) : `${formatEqSlopeLabel(hpfSlope)} (Desligado)`}`;
    }
    if (id === "lpf") {
      return `LPF · ${fmtHz(eq.lpf_hz)} · ${lpfEnabled ? formatEqSlopeLabel(lpfSlope) : `${formatEqSlopeLabel(lpfSlope)} (Desligado)`}`;
    }
    const idx = bandIndexOf(id);
    const band = eq.bands[idx];
    const isNotch = (band.filter_type ?? "bell") === "notch";
    return `${BAND_CODES[idx]} · ${fmtHz(band.hz)} · ${isNotch ? "Cut" : fmtDb(band.gain_db)} · Q ${fmtQ(band.q)}`;
  };

  const showHud = Boolean(
    draggingNode || hoveredNode || scrollingQBand !== null || scrollingSlopeFilter !== null
  );
  const hudNodeId: EqNodeId =
    draggingNode ??
    hoveredNode ??
    (scrollingSlopeFilter !== null
      ? scrollingSlopeFilter
      : scrollingQBand !== null
        ? (`b${scrollingQBand}` as EqNodeId)
        : selectedNode);
  const hudCoords = getNodeCoords(hudNodeId);
  const hudLeftPct = Math.max(12, Math.min(88, hudCoords.nx * 100));
  const hudTopPct = hudCoords.ny < 0.2 ? hudCoords.ny * 100 + 11 : hudCoords.ny * 100 - 11;

  const selIsBand = isBandNode(selectedNode);
  const selBandIdx = selIsBand ? bandIndexOf(selectedNode) : null;
  const selBand = selBandIdx !== null ? eq.bands[selBandIdx] : null;
  const selBandMeta = selBandIdx !== null ? EQ_BAND_META[selBandIdx] : null;
  const selFilterType: EqBandFilterType = selBand?.filter_type ?? "bell";
  const selIsNotch = selFilterType === "notch";

  const presetAria = isPrefix ? "Equalizador Preset" : `EQ Preset (${scopeLabel})`;

  return createPortal(
    <div
      className="eq-graph-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`eq-graph-chassis${enabled ? "" : " is-bypassed"}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="eq-graph-modal-title"
      >
        <div className="eq-graph-header">
          <div className="eq-graph-title-group">
            <span className={`rack-led ${enabled ? "on" : ""}`} aria-hidden="true" />
            <h2 id="eq-graph-modal-title">Equalizador · {scopeLabel}</h2>
          </div>

          <div className="eq-graph-header-controls">
            {canRta && (
              <button
                type="button"
                className={`rack-auto-btn eq-graph-rta-btn ${rtaEnabled ? "on" : ""}`}
                aria-pressed={rtaEnabled}
                title="Analisador de espectro em tempo real (RTA)"
                onClick={() => setRtaEnabled((prev) => !prev)}
              >
                <span className={`rack-led mini ${rtaEnabled ? "on" : ""}`} />
                <span>RTA</span>
              </button>
            )}

            <SteppedSwitchButton
              variant="preset"
              prefix="Preset"
              options={presetOptions}
              value={activePresetId}
              disabled={disabled}
              ariaLabel={presetAria}
              onChange={onSelectPreset}
            />

            <button
              type="button"
              className={`rack-auto-btn ${eq.auto_makeup !== false ? "on" : ""}`}
              disabled={disabled}
              aria-pressed={eq.auto_makeup !== false}
              title="Compensa automaticamente o ganho do equalizador"
              onClick={() => onToggleAutoMakeup(eq.auto_makeup === false)}
            >
              <span className={`rack-led mini ${eq.auto_makeup !== false ? "on" : ""}`} />
              <span>AUTO</span>
            </button>

            <button
              type="button"
              className={`rack-power-btn ${enabled ? "on" : ""}`}
              disabled={disabled}
              aria-pressed={enabled}
              onClick={onToggleEnabled}
              title={enabled ? "Desligar equalizador" : "Ligar equalizador"}
            >
              <span className={`rack-led ${enabled ? "on" : ""}`} />
              <span>{enabled ? "ON" : "OFF"}</span>
            </button>

            <button
              type="button"
              className="rack-reset-btn"
              disabled={disabled}
              onClick={onResetSection}
              aria-label="Zerar Equalizador"
              title="Restaurar os controles do equalizador"
            >
              <RotateCcw size={12} />
            </button>

            <div className="modal-close-slot">
              <button
                ref={closeBtnRef}
                type="button"
                className="modal-close-btn"
                onClick={onClose}
                aria-label="Fechar"
                title={withShortcut("Fechar", "escape")}
              >
                <X size={14} strokeWidth={2.5} />
              </button>
            </div>
          </div>
        </div>

        <div className="eq-graph-stage">
          <div className="eq-graph-axis-y" aria-hidden="true">
            {DB_GRID.map((dbVal) => (
              <span key={dbVal} style={{ top: `${dbToNormY(dbVal) * 100}%` }}>
                {dbVal > 0 ? `+${dbVal}` : dbVal}
              </span>
            ))}
          </div>

          <div ref={plotRef} className="eq-graph-plot">
            <EqRtaCanvas
              engine={engine}
              rtaTarget={rtaTarget}
              enabled={canRta && rtaEnabled}
            />
            <svg
              className="eq-graph-svg"
              viewBox={`0 0 ${SVG_W} ${SVG_H}`}
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              {staticGridLines}

              {enabled && activeBandFill && (
                <path
                  d={activeBandFill}
                  fill={activeBandColor}
                  fillOpacity={0.2}
                />
              )}
              {enabled && activeBandLine && (
                <path
                  d={activeBandLine}
                  fill="none"
                  stroke={activeBandColor}
                  strokeOpacity={0.72}
                  strokeWidth={1.6}
                />
              )}

              {enabled && (
                <path d={mainFill} fill="rgba(125, 196, 245, 0.14)" />
              )}
              <path
                d={mainLine}
                fill="none"
                stroke={enabled ? "#7dc4f5" : "rgba(220,224,230,0.45)"}
                strokeWidth={enabled ? 2.6 : 1.5}
                strokeDasharray={enabled ? undefined : "6 5"}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            </svg>

            {/* HPF handle */}
            {(() => {
              const { nx, ny } = getNodeCoords("hpf");
              const isOff = !hpfEnabled;
              const isSel = selectedNode === "hpf";
              const isDrag = draggingNode === "hpf";
              return (
                <button
                  type="button"
                  className={`eq-graph-node is-filter${isOff ? " is-off" : ""}${isSel ? " is-selected" : ""}${isDrag ? " is-dragging" : ""}`}
                  style={{
                    left: `${nx * 100}%`,
                    top: `${ny * 100}%`,
                    ["--node-color" as string]: BRASS_COLOR,
                  }}
                  disabled={disabled}
                  aria-label={`HPF: ${fmtHz(eq.hpf_hz)}, ${formatEqSlopeLabel(hpfSlope)}${hpfEnabled ? "" : " (Desligado)"}`}
                  onPointerEnter={() => setHoveredNode("hpf")}
                  onPointerLeave={() => setHoveredNode((prev) => (prev === "hpf" ? null : prev))}
                  onPointerDown={(e) => handleNodePointerDown("hpf", e)}
                  onPointerMove={handleNodePointerMove}
                  onPointerUp={(e) => finishDrag(e, false)}
                  onPointerCancel={(e) => finishDrag(e, true)}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    toggleFilterEnabled("hpf");
                  }}
                  onKeyDown={(e) => handleNodeKeyDown("hpf", e)}
                >
                  <span>HPF</span>
                </button>
              );
            })()}

            {/* LPF handle */}
            {(() => {
              const { nx, ny } = getNodeCoords("lpf");
              const isOff = !lpfEnabled;
              const isSel = selectedNode === "lpf";
              const isDrag = draggingNode === "lpf";
              return (
                <button
                  type="button"
                  className={`eq-graph-node is-filter${isOff ? " is-off" : ""}${isSel ? " is-selected" : ""}${isDrag ? " is-dragging" : ""}`}
                  style={{
                    left: `${nx * 100}%`,
                    top: `${ny * 100}%`,
                    ["--node-color" as string]: BRASS_COLOR,
                  }}
                  disabled={disabled}
                  aria-label={`LPF: ${fmtHz(eq.lpf_hz)}, ${formatEqSlopeLabel(lpfSlope)}${lpfEnabled ? "" : " (Desligado)"}`}
                  onPointerEnter={() => setHoveredNode("lpf")}
                  onPointerLeave={() => setHoveredNode((prev) => (prev === "lpf" ? null : prev))}
                  onPointerDown={(e) => handleNodePointerDown("lpf", e)}
                  onPointerMove={handleNodePointerMove}
                  onPointerUp={(e) => finishDrag(e, false)}
                  onPointerCancel={(e) => finishDrag(e, true)}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    toggleFilterEnabled("lpf");
                  }}
                  onKeyDown={(e) => handleNodeKeyDown("lpf", e)}
                >
                  <span>LPF</span>
                </button>
              );
            })()}

            {/* 4 Parametric band handles */}
            {eq.bands.map((band, rawIdx) => {
              const idx = rawIdx as BandIndex;
              const id = `b${idx}` as "b0" | "b1" | "b2" | "b3";
              const meta = EQ_BAND_META[idx];
              const isNotch = (band.filter_type ?? "bell") === "notch";
              const { nx, ny } = getNodeCoords(id);
              const isSel = selectedNode === id;
              const isDrag = draggingNode === id;
              const isQ = scrollingQBand === idx;
              return (
                <React.Fragment key={meta.key}>
                  {isNotch && (
                    <span
                      className="eq-graph-notch-stem"
                      aria-hidden="true"
                      style={{
                        left: `${nx * 100}%`,
                        borderColor: meta.color,
                      }}
                    />
                  )}
                  <button
                    type="button"
                    className={`eq-graph-node is-band${isNotch ? " is-notch" : ""}${isSel ? " is-selected" : ""}${isDrag ? " is-dragging" : ""}${isQ ? " is-scrolling-q" : ""}`}
                    style={{
                      left: `${nx * 100}%`,
                      top: `${ny * 100}%`,
                      ["--node-color" as string]: meta.color,
                    }}
                    disabled={disabled}
                    aria-label={`${BAND_CODES[idx]}: ${fmtHz(band.hz)}, ${isNotch ? "Cut" : fmtDb(band.gain_db)}, Q ${fmtQ(band.q)}`}
                    onPointerEnter={() => setHoveredNode(id)}
                    onPointerLeave={() => setHoveredNode((prev) => (prev === id ? null : prev))}
                    onPointerDown={(e) => handleNodePointerDown(id, e)}
                    onPointerMove={handleNodePointerMove}
                    onPointerUp={(e) => finishDrag(e, false)}
                    onPointerCancel={(e) => finishDrag(e, true)}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      resetNodeGainOrFilter(id);
                    }}
                    onKeyDown={(e) => handleNodeKeyDown(id, e)}
                  >
                    <span>{BAND_CODES[idx]}</span>
                  </button>
                </React.Fragment>
              );
            })}

            {showHud && (
              <div
                className={`eq-graph-live-hud${scrollingQBand !== null || scrollingSlopeFilter !== null ? " is-scrolling-q" : ""}`}
                style={{
                  left: `${hudLeftPct}%`,
                  top: `${hudTopPct}%`,
                }}
                aria-hidden="true"
              >
                {renderHudText(hudNodeId)}
              </div>
            )}
          </div>

          <div className="eq-graph-axis-x" aria-hidden="true">
            {FREQ_GRID.map((g) => (
              <span
                key={g.hz}
                className={g.major ? "is-major" : ""}
                style={{ left: `${hzToNormX(g.hz) * 100}%` }}
              >
                {g.label}
              </span>
            ))}
          </div>
        </div>

        <div className="eq-graph-controls-bar">
          <div className="eq-graph-node-pills" role="group" aria-label="Selecionar banda ou filtro">
            {ORDERED_NODE_IDS.map((id) => {
              const color = isBandNode(id) ? EQ_BAND_META[bandIndexOf(id)].color : BRASS_COLOR;
              const isSel = selectedNode === id;
              return (
                <button
                  key={id}
                  type="button"
                  className={`eq-graph-pill${isSel ? " is-selected" : ""}`}
                  style={{ ["--node-color" as string]: color }}
                  aria-pressed={isSel}
                  onClick={() => setSelectedNode(id)}
                >
                  <span className="eq-graph-pill-dot" aria-hidden="true" />
                  <span>{nodeLabel(id)}</span>
                </button>
              );
            })}
          </div>

          <div className="eq-graph-inspector">
            {selIsBand && selBand && selBandMeta && selBandIdx !== null ? (
              <>
                <div className="eq-graph-readout">
                  <span className="eq-graph-readout-label">Freq</span>
                  <span className="eq-graph-readout-val">{fmtHz(selBand.hz)}</span>
                </div>
                <div className="eq-graph-readout">
                  <span className="eq-graph-readout-label">Gain</span>
                  <span className="eq-graph-readout-val">
                    {selIsNotch ? "Cut" : fmtDb(selBand.gain_db)}
                  </span>
                </div>
                <div
                  ref={qReadoutRef}
                  className={`eq-graph-readout is-editable${scrollingQBand === selBandIdx ? " is-scrolling-q" : ""}`}
                  title="Duplo clique: digitar Q · Roda do mouse: ajustar Q"
                  onDoubleClick={(e) => {
                    if (disabled) return;
                    e.stopPropagation();
                    skipQBlurRef.current = false;
                    setQDraftText(selBand.q.toFixed(2).replace(".", ","));
                    setEditingQ(true);
                  }}
                  onWheel={(e) => {
                    if (disabled) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const dir = consumeWheelTick(wheelAccRef.current, e.deltaY, e.deltaMode);
                    if (dir === 0) return;
                    const qb = getBandQBounds(selFilterType);
                    const nextQ = computeWheelNextValue({
                      value: selBand.q,
                      min: qb.min,
                      max: qb.max,
                      step: 0.1,
                      scale: "log",
                      dir,
                      fine: e.shiftKey,
                    });
                    if (Math.abs(nextQ - selBand.q) <= 1e-6) return;
                    const fieldKey = `b${selBandIdx + 1}q`;
                    const label = isPrefix
                      ? `Master EQ ${selBandMeta.label} Q`
                      : `EQ ${selBandMeta.label} Q (${scopeLabel})`;
                    wheelTargetRef.current = { fieldKey, label };
                    wheelCoalescerRef.current.touch();
                    onPatchEq(
                      (cur) => {
                        cur.enabled = true;
                        cur.bands[selBandIdx].q = nextQ;
                      },
                      { fieldKey, label, continuous: true }
                    );
                    setScrollingQBand(selBandIdx);
                    if (qPulseTimerRef.current !== null) clearTimeout(qPulseTimerRef.current);
                    qPulseTimerRef.current = setTimeout(() => {
                      qPulseTimerRef.current = null;
                      setScrollingQBand(null);
                    }, 700);
                  }}
                >
                  <span className="eq-graph-readout-label">Q</span>
                  {editingQ ? (
                    <input
                      ref={qInputRef}
                      type="text"
                      inputMode="decimal"
                      className="eq-graph-readout-input"
                      aria-label={`Valor de Q (${selBandMeta.label})`}
                      value={qDraftText}
                      onChange={(e) => setQDraftText(e.target.value)}
                      onBlur={() => {
                        if (skipQBlurRef.current) {
                          skipQBlurRef.current = false;
                          return;
                        }
                        const parsed = Number(qDraftText.replace(",", ".").trim());
                        setEditingQ(false);
                        if (!Number.isFinite(parsed)) return;
                        const qb = getBandQBounds(selFilterType);
                        const clamped = Math.max(qb.min, Math.min(qb.max, Number(parsed.toFixed(2))));
                        onPatchEq(
                          (cur) => {
                            cur.enabled = true;
                            cur.bands[selBandIdx].q = clamped;
                          },
                          {
                            fieldKey: `b${selBandIdx + 1}q`,
                            label: isPrefix
                              ? `Master EQ ${selBandMeta.label} Q`
                              : `EQ ${selBandMeta.label} Q (${scopeLabel})`,
                            continuous: false,
                          }
                        );
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          e.stopPropagation();
                          skipQBlurRef.current = true;
                          const parsed = Number(qDraftText.replace(",", ".").trim());
                          setEditingQ(false);
                          if (!Number.isFinite(parsed)) return;
                          const qb = getBandQBounds(selFilterType);
                          const clamped = Math.max(qb.min, Math.min(qb.max, Number(parsed.toFixed(2))));
                          onPatchEq(
                            (cur) => {
                              cur.enabled = true;
                              cur.bands[selBandIdx].q = clamped;
                            },
                            {
                              fieldKey: `b${selBandIdx + 1}q`,
                              label: isPrefix
                                ? `Master EQ ${selBandMeta.label} Q`
                                : `EQ ${selBandMeta.label} Q (${scopeLabel})`,
                              continuous: false,
                            }
                          );
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          skipQBlurRef.current = true;
                          setEditingQ(false);
                        }
                      }}
                    />
                  ) : (
                    <span className="eq-graph-readout-val">{fmtQ(selBand.q)}</span>
                  )}
                </div>
                <SteppedSwitchButton
                  variant="filter"
                  options={BAND_TYPE_OPTIONS}
                  value={selFilterType}
                  disabled={disabled}
                  accentColor={selBandMeta.color}
                  icon={<FilterCurveIcon kind={selFilterType} color={selBandMeta.color} />}
                  ariaLabel={`${selBandMeta.label} Type`}
                  onChange={(nextType) =>
                    onPatchEq(
                      (cur) => {
                        cur.enabled = true;
                        cur.bands[selBandIdx].filter_type = nextType;
                        cur.bands[selBandIdx].q = coerceBandQForType(
                          cur.bands[selBandIdx].q,
                          nextType,
                          selBandMeta.q
                        );
                      },
                      {
                        fieldKey: `b${selBandIdx + 1}_type`,
                        label: isPrefix
                          ? `Master EQ ${selBandMeta.label} ${nextType}`
                          : `EQ ${selBandMeta.label} ${nextType} (${scopeLabel})`,
                        continuous: false,
                      }
                    )
                  }
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={disabled}
                  onClick={() => resetNodeFull(selectedNode)}
                >
                  Zerar banda
                </button>
              </>
            ) : (
              <>
                <div className="eq-graph-readout">
                  <span className="eq-graph-readout-label">Corte</span>
                  <span className="eq-graph-readout-val">
                    {selectedNode === "hpf" ? fmtHz(eq.hpf_hz) : fmtHz(eq.lpf_hz)}
                  </span>
                </div>
                <div
                  ref={slopeReadoutRef}
                  className={`eq-graph-readout is-editable${scrollingSlopeFilter === selectedNode ? " is-scrolling-q" : ""}`}
                  title="Roda do mouse ou clique: alterar inclinação (6/12/18/24/36/48 dB/oct)"
                  onClick={() => {
                    if (disabled) return;
                    const which = selectedNode === "hpf" ? "hpf" : "lpf";
                    const curSlope = which === "hpf" ? hpfSlope : lpfSlope;
                    const nextSlope = cycleEqSlope(curSlope);
                    onPatchEq(
                      (cur) => {
                        if (which === "hpf") cur.hpf_slope = nextSlope;
                        else cur.lpf_slope = nextSlope;
                      },
                      {
                        fieldKey: `${which}_slope`,
                        label: isPrefix
                          ? `Master ${which.toUpperCase()} ${formatEqSlopeLabel(nextSlope)}`
                          : `${which.toUpperCase()} ${formatEqSlopeLabel(nextSlope)} (${scopeLabel})`,
                        continuous: false,
                      }
                    );
                    setScrollingSlopeFilter(which);
                    if (slopePulseTimerRef.current !== null) clearTimeout(slopePulseTimerRef.current);
                    slopePulseTimerRef.current = setTimeout(() => {
                      slopePulseTimerRef.current = null;
                      setScrollingSlopeFilter(null);
                    }, 700);
                  }}
                >
                  <span className="eq-graph-readout-label">Inclinação</span>
                  <span className="eq-graph-readout-val">
                    {formatEqSlopeLabel(selectedNode === "hpf" ? hpfSlope : lpfSlope)}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={disabled}
                  aria-pressed={selectedNode === "hpf" ? hpfEnabled : lpfEnabled}
                  onClick={() => toggleFilterEnabled(selectedNode === "hpf" ? "hpf" : "lpf")}
                >
                  {(selectedNode === "hpf" ? hpfEnabled : lpfEnabled) ? "Desligar" : "Ligar"}
                </button>
              </>
            )}
          </div>
        </div>

        <div className="eq-graph-footer">
          Arraste os pontos: Freq e Ganho (Notch: Freq e Q) · Scroll: Q / Inclinação (6–48 dB/oct) · Shift: ajuste fino · Duplo clique: zerar/digitar · Esc: fechar
        </div>
      </div>
    </div>,
    document.body
  );
};
