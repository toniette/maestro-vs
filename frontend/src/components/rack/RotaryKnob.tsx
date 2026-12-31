import React, { useEffect, useId, useRef, useState } from "react";
import { parseNumericUnitInput } from "../EditableSlider";
import {
  computeWheelNextValue,
  consumeWheelTick,
  createWheelAccumulator,
  createWheelGestureCoalescer,
  ensureRackBodyScrollTracker,
  isRackBodyScrollLocked,
} from "./knobWheel";

export type KnobScale = "linear" | "log";
export type KnobStyle = "bakelite" | "ssl" | "neve" | "la2a" | "aphex";
export type PlateTone = "light" | "dark";
export type KnobAccent =
  | "cyan"
  | "amber"
  | "green"
  | "brass"
  | "copper"
  | "olive"
  | "coral"
  | "plum"
  | "red"
  | "ochre"
  | "teal"
  | "sky"
  | "steel"
  | "ssl-brown"
  | "ssl-blue"
  | "ssl-green"
  | "ssl-red"
  | "ssl-orange"
  | "ssl-brass"
  | "neve"
  | "neve-red"
  | "la2a"
  | "tubetech";

export const KNOB_THEMES: Record<
  KnobAccent,
  { arc: string; capLight: string; capMid: string; capDark: string; ring?: string; pointer?: string }
> = {
  cyan: { arc: "#d9923b", capLight: "#625749", capMid: "#332c24", capDark: "#1e1914" },
  brass: { arc: "#dfa046", capLight: "#8a6839", capMid: "#4d381d", capDark: "#251a0d", ring: "#c89748", pointer: "#f7dfb0" },
  copper: { arc: "#e39d4b", capLight: "#36312c", capMid: "#1b1815", capDark: "#0b0a09", ring: "#c9833d", pointer: "#f5b864" },
  amber: { arc: "#e5a044", capLight: "#443d35", capMid: "#1e1a16", capDark: "#0b0a09", ring: "#c99746", pointer: "#f5be5c" },
  green: { arc: "#84a96c", capLight: "#5a6e4c", capMid: "#313d29", capDark: "#181f14" },
  olive: { arc: "#a4c872", capLight: "#32352d", capMid: "#181a16", capDark: "#0a0b09", ring: "#89a363", pointer: "#d1e8a5" },
  coral: { arc: "#da6c54", capLight: "#362b28", capMid: "#1b1614", capDark: "#0b0908", ring: "#da6c54", pointer: "#ffaa96" },
  plum: { arc: "#9c85c9", capLight: "#665780", capMid: "#39304a", capDark: "#1d1826" },
  red: { arc: "#d65a47", capLight: "#874136", capMid: "#4c221b", capDark: "#240f0c" },
  ochre: { arc: "#e0a334", capLight: "#8c692c", capMid: "#4f3a18", capDark: "#261b0a" },
  teal: { arc: "#4ca88b", capLight: "#283430", capMid: "#141a18", capDark: "#080b0a", ring: "#4ca88b", pointer: "#8ee6c8" },
  sky: { arc: "#5ca8d6", capLight: "#446e88", capMid: "#243d4d", capDark: "#111d26" },
  steel: { arc: "#9aa6b4", capLight: "#596068", capMid: "#34383d", capDark: "#1b1e21", pointer: "#f4f6f8" },
  "ssl-brown": { arc: "#6e3c22", capLight: "#9c5c39", capMid: "#6e3c22", capDark: "#3e2010", pointer: "#fff7ec" },
  "ssl-blue": { arc: "#1f6eb5", capLight: "#4a93d4", capMid: "#1f6eb5", capDark: "#103f6b", pointer: "#f5fbff" },
  "ssl-green": { arc: "#248548", capLight: "#4ca86e", capMid: "#248548", capDark: "#124926", pointer: "#f4fff7" },
  "ssl-red": { arc: "#c4322a", capLight: "#de5a52", capMid: "#c4322a", capDark: "#721712", pointer: "#fff5f4" },
  "ssl-orange": { arc: "#d96b1f", capLight: "#f09446", capMid: "#d96b1f", capDark: "#7a360b", pointer: "#fff7ec" },
  "ssl-brass": { arc: "#8c6928", capLight: "#d8b468", capMid: "#9c7834", capDark: "#4e3914", pointer: "#fff7e6" },
  neve: { arc: "#8fb7d4", capLight: "#6f8fa8", capMid: "#4a657a", capDark: "#243440", pointer: "#ffffff" },
  "neve-red": { arc: "#e36c62", capLight: "#c84c42", capMid: "#992f27", capDark: "#4f1511", pointer: "#ffffff" },
  la2a: { arc: "#22201d", capLight: "#3b3833", capMid: "#181715", capDark: "#070706", pointer: "#f8f7f2" },
  tubetech: { arc: "#f2cf62", capLight: "#322e29", capMid: "#181613", capDark: "#090807", ring: "#e0be58", pointer: "#ffe078" },
};

export function valueToNorm(value: number, min: number, max: number, scale: KnobScale = "linear"): number {
  if (max <= min) return 0;
  const clamped = Math.max(min, Math.min(max, Number.isFinite(value) ? value : min));
  if (scale === "log" && min > 0) {
    return Math.log(clamped / min) / Math.log(max / min);
  }
  return (clamped - min) / (max - min);
}

export function normToValue(
  norm: number,
  min: number,
  max: number,
  step: number,
  scale: KnobScale = "linear"
): number {
  const n = Math.max(0, Math.min(1, Number.isFinite(norm) ? norm : 0));
  const raw = scale === "log" && min > 0 ? min * Math.pow(max / min, n) : min + (max - min) * n;
  const snapped = step > 0 ? Math.round(raw / step) * step : raw;
  return Math.max(min, Math.min(max, Number(snapped.toFixed(4))));
}

export const SWEEP_DEG = 270;
export const START_ANGLE_DEG = -135;
export const END_ANGLE_DEG = START_ANGLE_DEG + SWEEP_DEG;

export function normToAngleDeg(norm: number): number {
  const n = Math.max(0, Math.min(1, norm));
  return START_ANGLE_DEG + n * SWEEP_DEG;
}

export function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number): [number, number] {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
}

export function describeArc(cx: number, cy: number, r: number, startDeg: number, endDeg: number): string {
  const [sx, sy] = polarToCartesian(cx, cy, r, startDeg);
  const [ex, ey] = polarToCartesian(cx, cy, r, endDeg);
  const sweep = endDeg >= startDeg ? 1 : 0;
  const large = Math.abs(endDeg - startDeg) > 180 ? 1 : 0;
  return `M ${sx.toFixed(2)} ${sy.toFixed(2)} A ${r} ${r} 0 ${large} ${sweep} ${ex.toFixed(2)} ${ey.toFixed(2)}`;
}

export const TICK_INDICES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

// Precompute static tick coordinates and groove path once at module scope
const KNOB_CX = 28;
const KNOB_CY = 28;
const KNOB_R_ARC = 22.0;
const STATIC_GROOVE_PATH = describeArc(KNOB_CX, KNOB_CY, KNOB_R_ARC, START_ANGLE_DEG, END_ANGLE_DEG);
const STATIC_TICKS = TICK_INDICES.map((ti) => {
  const tDeg = START_ANGLE_DEG + (ti / 10) * SWEEP_DEG;
  const isMajor = ti === 0 || ti === 5 || ti === 10;
  const [x1, y1] = polarToCartesian(KNOB_CX, KNOB_CY, isMajor ? 22.8 : 23.8, tDeg);
  const [x2, y2] = polarToCartesian(KNOB_CX, KNOB_CY, isMajor ? 26.8 : 26.2, tDeg);
  return { ti, isMajor, x1, y1, x2, y2 };
});

export function areRotaryKnobPropsEqual(
  prev: Readonly<RotaryKnobProps>,
  next: Readonly<RotaryKnobProps>
): boolean {
  return (
    prev.value === next.value &&
    prev.min === next.min &&
    prev.max === next.max &&
    prev.step === next.step &&
    prev.defaultValue === next.defaultValue &&
    prev.scale === next.scale &&
    prev.bipolar === next.bipolar &&
    prev.invertedArc === next.invertedArc &&
    prev.inactive === next.inactive &&
    prev.keepCapColor === next.keepCapColor &&
    prev.accent === next.accent &&
    prev.knobStyle === next.knobStyle &&
    prev.plateTone === next.plateTone &&
    prev.compact === next.compact &&
    prev.size === next.size &&
    prev.disabled === next.disabled &&
    prev.label === next.label &&
    prev.ariaLabel === next.ariaLabel &&
    prev.title === next.title &&
    prev.toggleEnabled === next.toggleEnabled &&
    prev.toggleTitle === next.toggleTitle &&
    prev.commitOnUnchangedEdit === next.commitOnUnchangedEdit
  );
}

export function computeKeyboardKnobValue(params: {
  value: number;
  min: number;
  max: number;
  step: number;
  scale?: KnobScale;
  dir: 1 | -1;
  fine?: boolean;
}): number {
  const { value, min, max, step, scale = "linear", dir, fine = false } = params;
  const mult = fine ? 0.2 : 1;
  const safeStep = step > 0 ? step : (max - min) / 100;
  let next: number;
  if (scale === "log" && min > 0) {
    const norm = valueToNorm(value, min, max, "log");
    next = normToValue(norm + dir * 0.02 * mult, min, max, safeStep, "log");
    if (Math.abs(next - value) <= 1e-6) {
      next = value + dir * safeStep * mult;
    }
  } else {
    next = value + dir * safeStep * mult;
  }
  const clamped = Math.max(min, Math.min(max, next));
  return Number(clamped.toFixed(4));
}

export interface RotaryKnobProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  scale?: KnobScale;
  bipolar?: boolean;
  invertedArc?: boolean;
  inactive?: boolean;
  keepCapColor?: boolean;
  accent?: KnobAccent;
  knobStyle?: KnobStyle;
  plateTone?: PlateTone;
  compact?: boolean;
  size?: "sm" | "md" | "lg" | "xl";
  disabled?: boolean;
  ariaLabel?: string;
  title?: string;
  formatDisplay: (v: number) => string;
  formatEditInitial?: (v: number) => string;
  parseInput?: (raw: string) => number | null;
  commitOnUnchangedEdit?: boolean;
  toggleEnabled?: boolean;
  toggleTitle?: string;
  onToggleEnabled?: () => void;
  onWheelStep?: (dir: 1 | -1, e: WheelEvent) => void;
  onChange: (next: number) => void;
  onGestureStart?: () => void;
  onGestureEnd?: () => void;
  onGestureCancel?: () => void;
}

export const DRAG_DEADZONE_PX = 4;
export const FULL_SCALE_DRAG_PX = 150;
export const SHIFT_FINE_FACTOR = 0.15;

const RotaryKnobInner: React.FC<RotaryKnobProps> = ({
  label,
  value,
  min,
  max,
  step,
  defaultValue,
  scale = "linear",
  bipolar = false,
  invertedArc = false,
  inactive = false,
  keepCapColor = false,
  accent = "brass",
  knobStyle = "bakelite",
  plateTone: plateToneProp,
  compact = false,
  size: sizeProp,
  disabled = false,
  ariaLabel,
  title,
  formatDisplay,
  formatEditInitial,
  parseInput,
  commitOnUnchangedEdit = false,
  toggleEnabled,
  toggleTitle,
  onToggleEnabled,
  onWheelStep,
  onChange,
  onGestureStart,
  onGestureEnd,
  onGestureCancel,
}) => {
  const uid = useId().replace(/:/g, "");
  const skirtGradId = `rk-skirt-${uid}`;
  const capGradId = `rk-cap-${uid}`;
  const beakGradId = `rk-beak-${uid}`;
  const resolvedPlateTone: PlateTone =
    plateToneProp ?? (knobStyle === "ssl" || knobStyle === "la2a" ? "light" : "dark");
  const isLightPlate = resolvedPlateTone === "light";
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dialRef = useRef<HTMLDivElement | null>(null);
  const skipBlurRef = useRef(false);
  const editStartValueRef = useRef(value);

  const dragRef = useRef<{
    pointerId: number;
    startY: number;
    lastY: number;
    normAcc: number;
    dragging: boolean;
    startVal: number;
    pendingDy: number;
    lastFine: boolean;
    emittedVal: number;
    rafId: number | null;
  } | null>(null);

  const latestRef = useRef({
    value,
    min,
    max,
    step,
    scale,
    disabled,
    formatDisplay,
    formatEditInitial,
    parseInput,
    onWheelStep,
    onChange,
    onGestureStart,
    onGestureEnd,
    onGestureCancel,
  });
  latestRef.current = {
    value,
    min,
    max,
    step,
    scale,
    disabled,
    formatDisplay,
    formatEditInitial,
    parseInput,
    onWheelStep,
    onChange,
    onGestureStart,
    onGestureEnd,
    onGestureCancel,
  };

  const cancelDragRaf = (d: NonNullable<typeof dragRef.current>) => {
    if (d.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(d.rafId);
      d.rafId = null;
    }
  };

  const flushDragDelta = () => {
    const d = dragRef.current;
    if (!d) return;
    cancelDragRaf(d);
    if (!d.dragging || d.pendingDy === 0) return;
    const dy = d.pendingDy;
    d.pendingDy = 0;
    const cur = latestRef.current;
    const factor = d.lastFine ? SHIFT_FINE_FACTOR : 1.0;
    d.normAcc = Math.max(0, Math.min(1, d.normAcc + (dy / FULL_SCALE_DRAG_PX) * factor));
    const next = normToValue(d.normAcc, cur.min, cur.max, cur.step, cur.scale);
    if (Math.abs(next - d.emittedVal) > 1e-6) {
      d.emittedVal = next;
      cur.onChange(next);
    }
  };

  const wheelAccRef = useRef(createWheelAccumulator());
  const wheelGestureRef = useRef(
    createWheelGestureCoalescer(
      () => latestRef.current.onGestureStart?.(),
      () => latestRef.current.onGestureEnd?.()
    )
  );

  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editing]);

  useEffect(() => {
    if (disabled && editing) {
      setEditing(false);
    }
    if (disabled && dragRef.current) {
      const d = dragRef.current;
      cancelDragRaf(d);
      dragRef.current = null;
      if (d.dragging) {
        latestRef.current.onChange(d.startVal);
        latestRef.current.onGestureCancel?.();
      }
    }
  }, [disabled, editing]);

  // Cancel active drag and flush pending wheel gesture on unmount
  useEffect(() => {
    const wg = wheelGestureRef.current;
    return () => {
      wg.flush();
      const d = dragRef.current;
      if (d) cancelDragRaf(d);
      dragRef.current = null;
      if (d && d.dragging) {
        latestRef.current.onChange(d.startVal);
        latestRef.current.onGestureCancel?.();
      }
    };
  }, []);

  // Scroll-safe native non-passive wheel listener
  useEffect(() => {
    const el = dialRef.current;
    if (!el) return;
    const rackBody = ensureRackBodyScrollTracker(el);
    const onWheel = (e: WheelEvent) => {
      const cur = latestRef.current;
      if (cur.disabled) return;
      if (isRackBodyScrollLocked(rackBody)) return;
      e.preventDefault();
      e.stopPropagation();
      const dir = consumeWheelTick(wheelAccRef.current, e.deltaY, e.deltaMode);
      if (dir === 0) return;
      if (cur.onWheelStep) {
        wheelGestureRef.current.touch();
        cur.onWheelStep(dir, e);
        return;
      }
      const next = computeWheelNextValue({
        value: cur.value,
        min: cur.min,
        max: cur.max,
        step: cur.step,
        scale: cur.scale,
        dir,
        fine: e.shiftKey,
      });
      if (Math.abs(next - cur.value) > 1e-6) {
        wheelGestureRef.current.touch();
        cur.onChange(next);
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
    };
  }, []);

  const commitAtomic = (nextVal: number) => {
    if (disabled) return;
    const clamped = Math.max(min, Math.min(max, nextVal));
    if (Math.abs(clamped - value) <= 1e-6) return;
    onGestureStart?.();
    onChange(clamped);
    onGestureEnd?.();
  };

  const openInlineEdit = () => {
    if (disabled) return;
    editStartValueRef.current = value;
    skipBlurRef.current = false;
    setDraftText(formatEditInitial ? formatEditInitial(value) : formatDisplay(value));
    setEditing(true);
  };

  const resolveParsed = (raw: string): number | null => {
    if (parseInput) return parseInput(raw);
    return parseNumericUnitInput(raw, min, max);
  };

  const commitEdit = () => {
    const startVal = editStartValueRef.current;
    const parsed = resolveParsed(draftText);
    setEditing(false);
    if (parsed !== null && (commitOnUnchangedEdit || Math.abs(parsed - startVal) > 1e-6)) {
      onGestureStart?.();
      onChange(Math.max(min, Math.min(max, parsed)));
      onGestureEnd?.();
    }
  };

  const cancelEdit = () => {
    setEditing(false);
  };

  const escapeCleanupRef = useRef<(() => void) | null>(null);

  const endDrag = (canceled: boolean) => {
    escapeCleanupRef.current?.();
    escapeCleanupRef.current = null;
    const d = dragRef.current;
    if (!d) return;
    if (!canceled) {
      flushDragDelta();
    } else {
      cancelDragRaf(d);
    }
    dragRef.current = null;
    if (!d.dragging) return;
    if (canceled) {
      latestRef.current.onChange(d.startVal);
      latestRef.current.onGestureCancel?.();
    } else {
      latestRef.current.onGestureEnd?.();
    }
  };

  useEffect(() => {
    return () => {
      escapeCleanupRef.current?.();
      escapeCleanupRef.current = null;
    };
  }, []);

  const attachDragEscape = () => {
    escapeCleanupRef.current?.();
    const onWinKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !ev.shiftKey && dragRef.current) {
        ev.preventDefault();
        ev.stopPropagation();
        endDrag(true);
      }
    };
    window.addEventListener("keydown", onWinKeyDown, true);
    escapeCleanupRef.current = () => {
      window.removeEventListener("keydown", onWinKeyDown, true);
    };
  };

  const norm = valueToNorm(value, min, max, scale);
  const angle = normToAngleDeg(norm);
  const zeroNorm = bipolar ? valueToNorm(0, min, max, "linear") : 0;
  const zeroAngle = normToAngleDeg(zeroNorm);
  const theme = KNOB_THEMES[accent] ?? KNOB_THEMES.brass;

  const arcAnchorDeg = invertedArc ? END_ANGLE_DEG : bipolar ? zeroAngle : START_ANGLE_DEG;
  const showArc = !inactive && Math.abs(angle - arcAnchorDeg) > 0.5;
  const arcStartDeg = Math.min(arcAnchorDeg, angle);
  const arcEndDeg = Math.max(arcAnchorDeg, angle);

  const tip = disabled
    ? title ?? `${label}: ${formatDisplay(value)}`
    : title
      ? `${title} · Duplo clique: digitar · Alt+Clique: padrão`
      : `${label}: ${formatDisplay(value)} · Arraste ↑↓ · Shift: ajuste fino · Duplo clique: digitar · Alt+Clique: padrão`;

  const resolvedSize = sizeProp ?? (compact ? "sm" : "md");
  const cx = 28;
  const cy = 28;
  const rArc = 22.0;
  const rSkirt =
    knobStyle === "la2a"
      ? 17.5
      : knobStyle === "ssl"
        ? 17.2
        : knobStyle === "aphex"
          ? 17.8
          : 17.0;
  const rCap =
    knobStyle === "ssl"
      ? 11.8
      : knobStyle === "la2a"
        ? 10.6
        : knobStyle === "aphex"
          ? 12.6
          : 12.2;
  const [p1x, p1y] = polarToCartesian(cx, cy, 4.2, angle);
  const [p2x, p2y] = polarToCartesian(cx, cy, rSkirt - 1.2, angle);
  const dimCap = inactive && !keepCapColor;
  const pointerStroke = dimCap
    ? isLightPlate
      ? "#6e7275"
      : "#8a7d68"
    : theme.pointer ?? "#f4e8ce";
  const arcColor =
    knobStyle === "la2a" && !isLightPlate ? theme.arc : inactive ? "transparent" : theme.arc;
  const skirtGradStops =
    knobStyle === "ssl"
      ? { a: "#d1d5d9", b: "#9aa0a6", c: "#656b72" }
      : knobStyle === "aphex"
        ? { a: "#322e29", b: "#181613", c: "#080706" }
        : knobStyle === "la2a"
          ? { a: "#302d29", b: "#151412", c: "#050504" }
          : { a: "#3b332a", b: "#1b1713", c: "#0c0a08" };

  return (
    <div
      className={`rotary-knob-wrap ${resolvedSize === "sm" ? "compact" : ""} ${
        resolvedSize === "lg" ? "size-lg" : resolvedSize === "xl" ? "size-xl" : ""
      } tone-${resolvedPlateTone} style-${knobStyle} ${inactive ? "is-inactive" : ""} ${
        disabled ? "is-disabled" : ""
      }`}
      title={tip}
    >
      {onToggleEnabled ? (
        <button
          type="button"
          className={`rotary-knob-label rotary-knob-label-toggle ${toggleEnabled ? "is-on" : "is-off"}`}
          aria-pressed={Boolean(toggleEnabled)}
          disabled={disabled}
          title={toggleTitle ?? (toggleEnabled ? `Desligar ${label}` : `Ligar ${label}`)}
          onClick={(e) => {
            e.stopPropagation();
            onToggleEnabled();
          }}
        >
          <span className={`knob-bypass-led ${toggleEnabled ? "on" : ""}`} aria-hidden="true" />
          <span>{label}</span>
        </button>
      ) : (
        <span className="rotary-knob-label">{label}</span>
      )}
      <div
        ref={dialRef}
        className="rotary-knob-dial"
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={ariaLabel ?? label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value}
        aria-valuetext={formatDisplay(value)}
        aria-disabled={disabled}
        onDoubleClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          dragRef.current = null;
          openInlineEdit();
        }}
        onPointerDown={(e) => {
          if (disabled) return;
          e.stopPropagation();
          if (e.button !== 0 || dragRef.current) return;
          if (e.altKey) {
            e.preventDefault();
            commitAtomic(defaultValue);
            return;
          }
          if (e.detail >= 2) {
            e.preventDefault();
            openInlineEdit();
            return;
          }
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // Pointer capture can throw on synthetic or detached pointers
          }
          dragRef.current = {
            pointerId: e.pointerId,
            startY: e.clientY,
            lastY: e.clientY,
            normAcc: norm,
            dragging: false,
            startVal: value,
            pendingDy: 0,
            lastFine: false,
            emittedVal: value,
            rafId: null,
          };
          attachDragEscape();
        }}
        onPointerMove={(e) => {
          const d = dragRef.current;
          if (!d || d.pointerId !== e.pointerId || disabled) return;
          e.stopPropagation();
          if (!d.dragging) {
            if (Math.abs(e.clientY - d.startY) < DRAG_DEADZONE_PX) return;
            d.dragging = true;
            d.lastY = e.clientY;
            onGestureStart?.();
          }
          const dy = d.lastY - e.clientY;
          d.lastY = e.clientY;
          d.pendingDy += dy;
          d.lastFine = e.shiftKey;
          if (typeof requestAnimationFrame === "function") {
            if (d.rafId === null) {
              d.rafId = requestAnimationFrame(() => {
                if (dragRef.current === d) flushDragDelta();
              });
            }
          } else {
            flushDragDelta();
          }
        }}
        onPointerUp={(e) => {
          const d = dragRef.current;
          if (!d || d.pointerId !== e.pointerId) return;
          e.stopPropagation();
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          endDrag(false);
        }}
        onPointerCancel={(e) => {
          const d = dragRef.current;
          if (!d || d.pointerId !== e.pointerId) return;
          endDrag(true);
        }}
        onLostPointerCapture={() => {
          if (dragRef.current?.dragging) endDrag(false);
          else dragRef.current = null;
        }}
        onKeyDown={(e) => {
          if (disabled) return;
          if (e.key === "ArrowUp" || e.key === "ArrowRight") {
            e.preventDefault();
            e.stopPropagation();
            commitAtomic(
              computeKeyboardKnobValue({ value, min, max, step, scale, dir: 1, fine: e.shiftKey })
            );
          } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
            e.preventDefault();
            e.stopPropagation();
            commitAtomic(
              computeKeyboardKnobValue({ value, min, max, step, scale, dir: -1, fine: e.shiftKey })
            );
          } else if (e.key === "PageUp") {
            e.preventDefault();
            e.stopPropagation();
            commitAtomic(normToValue(norm + 0.1, min, max, step, scale));
          } else if (e.key === "PageDown") {
            e.preventDefault();
            e.stopPropagation();
            commitAtomic(normToValue(norm - 0.1, min, max, step, scale));
          } else if (e.key === "Home") {
            e.preventDefault();
            e.stopPropagation();
            commitAtomic(min);
          } else if (e.key === "End") {
            e.preventDefault();
            e.stopPropagation();
            commitAtomic(max);
          } else if (e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            openInlineEdit();
          } else if ((e.key === "Delete" || e.key === "Backspace") && !editing) {
            e.preventDefault();
            e.stopPropagation();
            commitAtomic(defaultValue);
          }
        }}
      >
        <svg viewBox="0 0 56 56" width="100%" height="100%" aria-hidden="true">
          <defs>
            <radialGradient id={skirtGradId} cx="35%" cy="28%" r="72%">
              <stop offset="0%" stopColor={skirtGradStops.a} />
              <stop offset="60%" stopColor={skirtGradStops.b} />
              <stop offset="100%" stopColor={skirtGradStops.c} />
            </radialGradient>
            <radialGradient id={capGradId} cx="34%" cy="26%" r="72%">
              <stop offset="0%" stopColor={dimCap ? "#5c5953" : theme.capLight} />
              <stop offset="56%" stopColor={dimCap ? "#383531" : theme.capMid} />
              <stop offset="100%" stopColor={dimCap ? "#1d1b18" : theme.capDark} />
            </radialGradient>
            <linearGradient id={beakGradId} x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#090807" />
              <stop offset="32%" stopColor="#35312c" />
              <stop offset="50%" stopColor="#46413b" />
              <stop offset="68%" stopColor="#26231f" />
              <stop offset="100%" stopColor="#080706" />
            </linearGradient>
          </defs>

          {/* 11 radial engraved silkscreen ticks */}
          {STATIC_TICKS.map((t) => {
            const tickStroke = isLightPlate
              ? inactive
                ? t.isMajor
                  ? "rgba(26, 28, 30, 0.42)"
                  : "rgba(26, 28, 30, 0.22)"
                : t.isMajor
                  ? "#16181a"
                  : "rgba(22, 24, 26, 0.56)"
              : inactive
                ? t.isMajor
                  ? "rgba(182, 165, 134, 0.48)"
                  : "rgba(182, 165, 134, 0.25)"
                : t.isMajor
                  ? "#efe2c6"
                  : "rgba(222, 206, 174, 0.55)";
            return (
              <line
                key={t.ti}
                x1={t.x1}
                y1={t.y1}
                x2={t.x2}
                y2={t.y2}
                stroke={tickStroke}
                strokeWidth={t.isMajor ? 1.45 : 0.95}
                strokeLinecap="round"
              />
            );
          })}

          {/* Recessed dial groove */}
          <path
            d={STATIC_GROOVE_PATH}
            fill="none"
            stroke={isLightPlate ? "rgba(20, 22, 24, 0.22)" : "rgba(6, 5, 4, 0.85)"}
            strokeWidth={isLightPlate ? 2.1 : 2.6}
            strokeLinecap="round"
          />

          {/* Active arc (suppressed completely when inactive) */}
          {showArc && (
            <path
              d={describeArc(cx, cy, rArc, arcStartDeg, arcEndDeg)}
              fill="none"
              stroke={arcColor}
              strokeWidth={isLightPlate ? 2.4 : 2.6}
              strokeLinecap="round"
              opacity={isLightPlate ? 0.92 : 0.95}
            />
          )}

          {/* ---------- SILHOUETTE 1: LA-2A Daka-Ware Fluted Pointer-Beak ---------- */}
          {knobStyle === "la2a" && (
            <>
              <circle
                cx={cx + 1.2}
                cy={cy + 2.4}
                r={rSkirt + 0.8}
                fill={isLightPlate ? "rgba(10, 10, 10, 0.38)" : "rgba(0, 0, 0, 0.65)"}
              />
              <g transform={`rotate(${angle.toFixed(2)} ${cx} ${cy})`}>
                {/* Deeply fluted outer bakelite skirt */}
                <circle
                  cx={cx}
                  cy={cy}
                  r={rSkirt}
                  fill={`url(#${skirtGradId})`}
                  stroke="#050504"
                  strokeWidth={1.2}
                />
                <circle
                  cx={cx}
                  cy={cy}
                  r={rSkirt - 1.3}
                  fill="none"
                  stroke={isLightPlate ? "rgba(235, 232, 224, 0.2)" : "rgba(218, 178, 102, 0.24)"}
                  strokeWidth={3.1}
                  strokeDasharray="2.5 2.09"
                />
                {!isLightPlate && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={rSkirt - 0.5}
                    fill="none"
                    stroke="rgba(201, 151, 70, 0.45)"
                    strokeWidth={0.8}
                  />
                )}
                {/* Sculpted bakelite pointer beak shadow */}
                <path
                  d={`M ${cx - 4.4} ${cy + 13.5} L ${cx - 3.6} ${cy - 17.5} L ${cx + 0.9} ${cy - 20.2} L ${cx + 5.0} ${cy - 16.5} L ${cx + 5.6} ${cy + 13.5} Z`}
                  fill="rgba(0,0,0,0.42)"
                />
                {/* Sculpted Daka-Ware pointer beak ridge */}
                <path
                  d={`M ${cx - 4.2} ${cy + 12.2} C ${cx - 4.6} ${cy + 15.6}, ${cx + 4.6} ${cy + 15.6}, ${cx + 4.2} ${cy + 12.2} L ${cx + 2.9} ${cy - 17.0} L ${cx} ${cy - 20.6} L ${cx - 2.9} ${cy - 17.0} Z`}
                  fill={`url(#${beakGradId})`}
                  stroke="#060605"
                  strokeWidth={1.0}
                  strokeLinejoin="round"
                />
                {/* Subtle center bakelite cap ridge */}
                <circle
                  cx={cx}
                  cy={cy}
                  r={7.6}
                  fill={`url(#${capGradId})`}
                  stroke="rgba(255,255,255,0.1)"
                  strokeWidth={0.6}
                />
                {/* Crisp white / gold engraved index line */}
                <line
                  x1={cx}
                  y1={cy - 2.2}
                  x2={cx}
                  y2={cy - 19.3}
                  stroke={dimCap ? "#8b8780" : isLightPlate ? "#ffffff" : theme.pointer ?? "#f5be5c"}
                  strokeWidth={2.5}
                  strokeLinecap="round"
                />
              </g>
            </>
          )}

          {/* ---------- SILHOUETTE 2: Neve Marconi Pointed Teardrop ---------- */}
          {knobStyle === "neve" && (
            <>
              <circle
                cx={cx + 1.1}
                cy={cy + 2.4}
                r={15.2}
                fill="rgba(0, 0, 0, 0.5)"
              />
              <g transform={`rotate(${angle.toFixed(2)} ${cx} ${cy})`}>
                {/* Drop shadow for pointed tip */}
                <path
                  d={`M ${cx - 11.4} ${cy + 8.5} C ${cx - 15.2} ${cy - 1.2}, ${cx - 6.8} ${cy - 13.8}, ${cx + 0.8} ${cy - 19.8} C ${cx + 8.4} ${cy - 13.8}, ${cx + 16.0} ${cy - 1.2}, ${cx + 12.6} ${cy + 8.5} C ${cx + 9.0} ${cy + 16.8}, ${cx - 8.2} ${cy + 16.8}, ${cx - 11.4} ${cy + 8.5} Z`}
                  fill="rgba(0,0,0,0.48)"
                />
                {/* Classic Marconi teardrop shell */}
                <path
                  d={`M ${cx - 11.8} ${cy + 7.4} C ${cx - 15.4} ${cy - 2.2}, ${cx - 7.0} ${cy - 14.8}, ${cx} ${cy - 21.0} C ${cx + 7.0} ${cy - 14.8}, ${cx + 15.4} ${cy - 2.2}, ${cx + 11.8} ${cy + 7.4} C ${cx + 8.5} ${cy + 15.6}, ${cx - 8.5} ${cy + 15.6}, ${cx - 11.8} ${cy + 7.4} Z`}
                  fill={`url(#${capGradId})`}
                  stroke="#0d1216"
                  strokeWidth={1.1}
                  strokeLinejoin="round"
                />
                {/* Beveled top rim highlight */}
                <path
                  d={`M ${cx - 9.4} ${cy + 5.8} C ${cx - 12.2} ${cy - 1.8}, ${cx - 5.4} ${cy - 11.8}, ${cx} ${cy - 17.2} C ${cx + 5.4} ${cy - 11.8}, ${cx + 12.2} ${cy - 1.8}, ${cx + 9.4} ${cy + 5.8}`}
                  fill="none"
                  stroke="rgba(255,255,255,0.22)"
                  strokeWidth={0.95}
                />
                {/* Recessed brass-trimmed center boss */}
                <circle
                  cx={cx}
                  cy={cy + 0.5}
                  r={7.8}
                  fill={dimCap ? "#3a3d40" : theme.capDark}
                  stroke="rgba(255,255,255,0.18)"
                  strokeWidth={0.75}
                />
                <circle cx={cx} cy={cy + 0.5} r={4.2} fill="rgba(255,255,255,0.08)" />
                {/* Sharp white engraved Marconi line */}
                <line
                  x1={cx}
                  y1={cy - 1.0}
                  x2={cx}
                  y2={cy - 19.6}
                  stroke={dimCap ? "#93a0aa" : "#ffffff"}
                  strokeWidth={2.5}
                  strokeLinecap="round"
                />
              </g>
            </>
          )}

          {/* ---------- SILHOUETTE 3: SSL Sifam Collet Knob ---------- */}
          {knobStyle === "ssl" && (
            <>
              <circle
                cx={cx + 0.9}
                cy={cy + 2.0}
                r={rSkirt + 0.8}
                fill="rgba(0, 0, 0, 0.36)"
              />
              <g transform={`rotate(${angle.toFixed(2)} ${cx} ${cy})`}>
                {/* Light-grey molded Sifam skirt */}
                <circle
                  cx={cx}
                  cy={cy}
                  r={rSkirt}
                  fill={`url(#${skirtGradId})`}
                  stroke="#2a2d30"
                  strokeWidth={1.1}
                />
                {/* Fine vertical molded fluting on grey skirt */}
                <circle
                  cx={cx}
                  cy={cy}
                  r={rSkirt - 1.2}
                  fill="none"
                  stroke="rgba(42, 46, 50, 0.28)"
                  strokeWidth={2.4}
                  strokeDasharray="1.8 2.7"
                />
                {/* Sifam skirt pointer notch / wing */}
                <path
                  d={`M ${cx - 2.3} ${cy - rCap} L ${cx - 1.3} ${cy - rSkirt - 0.5} L ${cx + 1.3} ${cy - rSkirt - 0.5} L ${cx + 2.3} ${cy - rCap} Z`}
                  fill="#1f2225"
                />
                {/* Crisp black collar bezel around colored cap */}
                <circle cx={cx} cy={cy} r={rCap + 0.7} fill="#181a1c" />
                {/* Bold colored flat SSL insert cap */}
                <circle
                  cx={cx}
                  cy={cy}
                  r={rCap}
                  fill={`url(#${capGradId})`}
                  stroke="rgba(255,255,255,0.22)"
                  strokeWidth={0.7}
                />
                {/* Specular crescent on glossy cap rim */}
                <path
                  d={describeArc(cx, cy, rCap - 1.2, -62, -16)}
                  fill="none"
                  stroke="rgba(255, 255, 255, 0.35)"
                  strokeWidth={0.85}
                  strokeLinecap="round"
                />
                {/* Crisp SSL indicator bar */}
                <line
                  x1={cx}
                  y1={cy - 1.5}
                  x2={cx}
                  y2={cy - rCap + 0.6}
                  stroke={dimCap ? "#aeb4ba" : theme.pointer ?? "#ffffff"}
                  strokeWidth={2.6}
                  strokeLinecap="square"
                />
                <line
                  x1={cx}
                  y1={cy - rCap - 0.8}
                  x2={cx}
                  y2={cy - rSkirt + 0.8}
                  stroke={dimCap ? "#7f858c" : theme.pointer ?? "#ffffff"}
                  strokeWidth={1.6}
                  strokeLinecap="square"
                />
              </g>
            </>
          )}

          {/* ---------- SILHOUETTE 4: Aphex / Tube-Tech Knurled Studio Knob ---------- */}
          {knobStyle === "aphex" && (
            <>
              <circle cx={cx + 1.1} cy={cy + 2.4} r={rSkirt + 0.7} fill="rgba(0,0,0,0.62)" />
              <g transform={`rotate(${angle.toFixed(2)} ${cx} ${cy})`}>
                {/* Deep anodized black knurled barrel */}
                <circle
                  cx={cx}
                  cy={cy}
                  r={rSkirt}
                  fill={`url(#${skirtGradId})`}
                  stroke="#050504"
                  strokeWidth={1.1}
                />
                {/* Tight machined knurl serrations */}
                <circle
                  cx={cx}
                  cy={cy}
                  r={rSkirt - 1.1}
                  fill="none"
                  stroke="rgba(235, 218, 185, 0.24)"
                  strokeWidth={2.6}
                  strokeDasharray="1.6 1.55"
                />
                {/* Machined metallic accent ring */}
                <circle
                  cx={cx}
                  cy={cy}
                  r={rCap + 1.5}
                  fill="none"
                  stroke={dimCap ? "#4a453e" : theme.ring ?? "#c9833d"}
                  strokeWidth={1.8}
                />
                {/* Dished matte-black aluminum top face */}
                <circle
                  cx={cx}
                  cy={cy}
                  r={rCap}
                  fill={`url(#${capGradId})`}
                  stroke="#090807"
                  strokeWidth={0.9}
                />
                {/* Lathe concentric spin highlight */}
                <circle
                  cx={cx}
                  cy={cy}
                  r={rCap - 3.6}
                  fill="none"
                  stroke="rgba(255, 244, 220, 0.08)"
                  strokeWidth={0.75}
                />
                <path
                  d={describeArc(cx, cy, rCap - 0.8, -68, -18)}
                  fill="none"
                  stroke="rgba(255, 242, 210, 0.28)"
                  strokeWidth={0.8}
                  strokeLinecap="round"
                />
                {/* Crisp luminous pointer stripe */}
                <line
                  x1={cx}
                  y1={cy - 2.6}
                  x2={cx}
                  y2={cy - rSkirt + 1.2}
                  stroke={pointerStroke}
                  strokeWidth={2.7}
                  strokeLinecap="round"
                />
              </g>
            </>
          )}

          {/* ---------- FALLBACK: Classic Bakelite ---------- */}
          {knobStyle === "bakelite" && (
            <>
              <circle cx={cx + 1} cy={cy + 2.2} r={rSkirt + 0.5} fill="rgba(0,0,0,0.58)" />
              <circle
                cx={cx}
                cy={cy}
                r={rSkirt}
                fill={`url(#${skirtGradId})`}
                stroke="#080706"
                strokeWidth={1.1}
              />
              <circle
                cx={cx}
                cy={cy}
                r={rSkirt - 0.8}
                fill="none"
                stroke="rgba(196, 179, 148, 0.22)"
                strokeWidth={1.8}
                strokeDasharray="2.2 1.8"
              />
              <circle
                cx={cx}
                cy={cy}
                r={rCap}
                fill={`url(#${capGradId})`}
                stroke="rgba(0,0,0,0.72)"
                strokeWidth={1}
              />
              <circle
                cx={cx}
                cy={cy}
                r={rCap - 1.4}
                fill="none"
                stroke="rgba(240, 226, 198, 0.2)"
                strokeWidth={0.75}
              />
              <line
                x1={p1x}
                y1={p1y}
                x2={p2x}
                y2={p2y}
                stroke={pointerStroke}
                strokeWidth={2.3}
                strokeLinecap="round"
              />
            </>
          )}
        </svg>
      </div>

      {editing ? (
        <input
          ref={inputRef}
          type="text"
          inputMode="decimal"
          className="rotary-knob-input"
          aria-label={`Valor de ${ariaLabel ?? label}`}
          value={draftText}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => setDraftText(e.target.value)}
          onBlur={() => {
            if (skipBlurRef.current) {
              skipBlurRef.current = false;
              return;
            }
            commitEdit();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              skipBlurRef.current = true;
              commitEdit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              skipBlurRef.current = true;
              cancelEdit();
            }
          }}
        />
      ) : (
        <button
          type="button"
          className="rotary-knob-readout"
          disabled={disabled}
          tabIndex={-1}
          title={disabled ? undefined : "Duplo clique: digitar · Alt+Clique: padrão"}
          onClick={(e) => {
            e.stopPropagation();
            if (e.altKey) {
              e.preventDefault();
              commitAtomic(defaultValue);
              return;
            }
            if (e.detail >= 2) openInlineEdit();
          }}
          onDoubleClick={(e) => {
            e.stopPropagation();
            openInlineEdit();
          }}
        >
          {formatDisplay(value)}
        </button>
      )}
    </div>
  );
};

export const RotaryKnob = React.memo(RotaryKnobInner, areRotaryKnobPropsEqual);
RotaryKnob.displayName = "RotaryKnob";
