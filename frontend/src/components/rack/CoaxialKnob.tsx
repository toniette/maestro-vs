import React, { useEffect, useId, useRef, useState } from "react";
import { parseNumericUnitInput } from "../EditableSlider";
import {
  computeKeyboardKnobValue,
  describeArc,
  DRAG_DEADZONE_PX,
  END_ANGLE_DEG,
  FULL_SCALE_DRAG_PX,
  KNOB_THEMES,
  normToAngleDeg,
  normToValue,
  polarToCartesian,
  SHIFT_FINE_FACTOR,
  START_ANGLE_DEG,
  SWEEP_DEG,
  TICK_INDICES,
  valueToNorm,
  type KnobAccent,
  type KnobScale,
  type PlateTone,
} from "./RotaryKnob";
import {
  computeWheelNextValue,
  consumeWheelTick,
  createWheelAccumulator,
  createWheelGestureCoalescer,
  ensureRackBodyScrollTracker,
  isRackBodyScrollLocked,
} from "./knobWheel";

export type CoaxialRingId = "inner" | "outer";

export function resolveCoaxialRing(dx: number, dy: number, radius: number): CoaxialRingId {
  return Math.hypot(dx, dy) <= radius * 0.56 ? "inner" : "outer";
}

export interface CoaxialRingSpec {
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
  disabled?: boolean;
  accent: KnobAccent;
  ariaLabel?: string;
  title?: string;
  formatDisplay: (v: number) => string;
  formatEditInitial?: (v: number) => string;
  parseInput?: (raw: string) => number | null;
  onChange: (next: number) => void;
  onGestureStart?: () => void;
  onGestureEnd?: () => void;
  onGestureCancel?: () => void;
}

export interface CoaxialKnobProps {
  outer: CoaxialRingSpec;
  inner: CoaxialRingSpec;
  knobStyle?: "ssl" | "aphex";
  plateTone?: PlateTone;
  size?: "md" | "lg" | "xl";
  disabled?: boolean;
}

function areCoaxialRingEqual(a: Readonly<CoaxialRingSpec>, b: Readonly<CoaxialRingSpec>): boolean {
  return (
    a.label === b.label &&
    a.value === b.value &&
    a.min === b.min &&
    a.max === b.max &&
    a.step === b.step &&
    a.defaultValue === b.defaultValue &&
    a.scale === b.scale &&
    a.bipolar === b.bipolar &&
    a.invertedArc === b.invertedArc &&
    a.inactive === b.inactive &&
    a.disabled === b.disabled &&
    a.accent === b.accent &&
    a.ariaLabel === b.ariaLabel &&
    a.title === b.title
  );
}

function areCoaxialKnobPropsEqual(
  prev: Readonly<CoaxialKnobProps>,
  next: Readonly<CoaxialKnobProps>
): boolean {
  return (
    prev.knobStyle === next.knobStyle &&
    prev.plateTone === next.plateTone &&
    prev.size === next.size &&
    prev.disabled === next.disabled &&
    areCoaxialRingEqual(prev.outer, next.outer) &&
    areCoaxialRingEqual(prev.inner, next.inner)
  );
}

const CoaxialKnobInner: React.FC<CoaxialKnobProps> = ({
  outer,
  inner,
  knobStyle = "ssl",
  plateTone: plateToneProp,
  size = "lg",
  disabled = false,
}) => {
  const uid = useId().replace(/:/g, "");
  const outerGradId = `cx-out-${uid}`;
  const innerGradId = `cx-in-${uid}`;
  const resolvedPlateTone: PlateTone =
    plateToneProp ?? (knobStyle === "ssl" ? "light" : "dark");
  const isLightPlate = resolvedPlateTone === "light";

  const [hoveredRing, setHoveredRing] = useState<CoaxialRingId | null>(null);
  const [hoveredDisabled, setHoveredDisabled] = useState(false);
  const [focusedRing, setFocusedRing] = useState<CoaxialRingId | null>(null);
  const [activeRing, setActiveRing] = useState<CoaxialRingId | null>(null);
  const [editingRing, setEditingRing] = useState<CoaxialRingId | null>(null);
  const [draftText, setDraftText] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dialRef = useRef<HTMLDivElement | null>(null);
  const skipBlurRef = useRef(false);
  const editStartValueRef = useRef<{ ring: CoaxialRingId; value: number } | null>(null);

  const dragRef = useRef<{
    ring: CoaxialRingId;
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
  const escapeCleanupRef = useRef<(() => void) | null>(null);

  const cancelCoaxRaf = (d: NonNullable<typeof dragRef.current>) => {
    if (d.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(d.rafId);
      d.rafId = null;
    }
  };

  const flushCoaxDelta = () => {
    const d = dragRef.current;
    if (!d) return;
    cancelCoaxRaf(d);
    if (!d.dragging || d.pendingDy === 0) return;
    const dy = d.pendingDy;
    d.pendingDy = 0;
    const spec = d.ring === "inner" ? latestRef.current.inner : latestRef.current.outer;
    const factor = d.lastFine ? SHIFT_FINE_FACTOR : 1.0;
    d.normAcc = Math.max(0, Math.min(1, d.normAcc + (dy / FULL_SCALE_DRAG_PX) * factor));
    const next = normToValue(
      d.normAcc,
      spec.min,
      spec.max,
      spec.step,
      spec.scale ?? "linear"
    );
    if (Math.abs(next - d.emittedVal) > 1e-6) {
      d.emittedVal = next;
      spec.onChange(next);
    }
  };

  const getSpec = (ring: CoaxialRingId): CoaxialRingSpec => (ring === "inner" ? inner : outer);
  const isRingDisabled = (ring: CoaxialRingId): boolean =>
    disabled || Boolean(getSpec(ring).disabled);

  const latestRef = useRef({ outer, inner, disabled });
  latestRef.current = { outer, inner, disabled };

  const wheelAccRef = useRef<{ outer: ReturnType<typeof createWheelAccumulator>; inner: ReturnType<typeof createWheelAccumulator> }>({
    outer: createWheelAccumulator(),
    inner: createWheelAccumulator(),
  });
  const wheelGesturesRef = useRef({
    outer: createWheelGestureCoalescer(
      () => latestRef.current.outer.onGestureStart?.(),
      () => latestRef.current.outer.onGestureEnd?.()
    ),
    inner: createWheelGestureCoalescer(
      () => latestRef.current.inner.onGestureStart?.(),
      () => latestRef.current.inner.onGestureEnd?.()
    ),
  });

  useEffect(() => {
    return () => {
      if (dragRef.current) cancelCoaxRaf(dragRef.current);
      escapeCleanupRef.current?.();
      escapeCleanupRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (editingRing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editingRing]);

  useEffect(() => {
    if (editingRing && isRingDisabled(editingRing)) {
      editStartValueRef.current = null;
      setEditingRing(null);
    }
    if (hoveredRing && isRingDisabled(hoveredRing)) {
      setHoveredRing(null);
    }
    if (focusedRing && isRingDisabled(focusedRing)) {
      setFocusedRing(null);
    }
    const d = dragRef.current;
    if (d && isRingDisabled(d.ring)) {
      escapeCleanupRef.current?.();
      escapeCleanupRef.current = null;
      dragRef.current = null;
      setActiveRing(null);
      if (d.dragging) {
        const spec = d.ring === "inner" ? latestRef.current.inner : latestRef.current.outer;
        spec.onChange(d.startVal);
        spec.onGestureCancel?.();
      }
    }
  }, [disabled, outer.disabled, inner.disabled, editingRing, hoveredRing, focusedRing]);

  // Cancel active drag and flush wheel gestures on unmount
  useEffect(() => {
    const wg = wheelGesturesRef.current;
    return () => {
      wg.outer.flush();
      wg.inner.flush();
      escapeCleanupRef.current?.();
      escapeCleanupRef.current = null;
      const d = dragRef.current;
      dragRef.current = null;
      if (d && d.dragging) {
        const spec = d.ring === "inner" ? latestRef.current.inner : latestRef.current.outer;
        spec.onChange(d.startVal);
        spec.onGestureCancel?.();
      }
    };
  }, []);

  // Scroll-safe native non-passive wheel listener with ring hit-testing
  useEffect(() => {
    const el = dialRef.current;
    if (!el) return;
    const rackBody = ensureRackBodyScrollTracker(el);
    const onWheel = (e: WheelEvent) => {
      const cur = latestRef.current;
      const rect = el.getBoundingClientRect();
      const ring = resolveCoaxialRing(
        e.clientX - (rect.left + rect.width * 0.5),
        e.clientY - (rect.top + rect.height * 0.5),
        rect.width * 0.5
      );
      const spec = ring === "inner" ? cur.inner : cur.outer;
      if (cur.disabled || spec.disabled) return;
      if (isRackBodyScrollLocked(rackBody)) return;
      e.preventDefault();
      e.stopPropagation();
      const dir = consumeWheelTick(wheelAccRef.current[ring], e.deltaY, e.deltaMode);
      if (dir === 0) return;
      const next = computeWheelNextValue({
        value: spec.value,
        min: spec.min,
        max: spec.max,
        step: spec.step,
        scale: spec.scale ?? "linear",
        dir,
        fine: e.shiftKey,
      });
      if (Math.abs(next - spec.value) > 1e-6) {
        wheelGesturesRef.current[ring].touch();
        spec.onChange(next);
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
    };
  }, []);

  const commitAtomic = (ring: CoaxialRingId, nextVal: number) => {
    if (isRingDisabled(ring)) return;
    const spec = getSpec(ring);
    const clamped = Math.max(spec.min, Math.min(spec.max, nextVal));
    if (Math.abs(clamped - spec.value) <= 1e-6) return;
    spec.onGestureStart?.();
    spec.onChange(clamped);
    spec.onGestureEnd?.();
  };

  const openInlineEdit = (ring: CoaxialRingId) => {
    if (isRingDisabled(ring)) return;
    const spec = getSpec(ring);
    editStartValueRef.current = { ring, value: spec.value };
    skipBlurRef.current = false;
    setDraftText(spec.formatEditInitial ? spec.formatEditInitial(spec.value) : spec.formatDisplay(spec.value));
    setEditingRing(ring);
  };

  const commitEdit = () => {
    const start = editStartValueRef.current;
    editStartValueRef.current = null;
    if (!start) {
      setEditingRing(null);
      return;
    }
    const spec = getSpec(start.ring);
    const parsed = spec.parseInput
      ? spec.parseInput(draftText)
      : parseNumericUnitInput(draftText, spec.min, spec.max);
    setEditingRing(null);
    if (parsed !== null && Math.abs(parsed - start.value) > 1e-6) {
      spec.onGestureStart?.();
      spec.onChange(Math.max(spec.min, Math.min(spec.max, parsed)));
      spec.onGestureEnd?.();
    }
  };

  const cancelEdit = () => {
    editStartValueRef.current = null;
    setEditingRing(null);
  };

  const endDrag = (canceled: boolean) => {
    escapeCleanupRef.current?.();
    escapeCleanupRef.current = null;
    const d = dragRef.current;
    if (!d) return;
    if (!canceled) {
      flushCoaxDelta();
    } else {
      cancelCoaxRaf(d);
    }
    dragRef.current = null;
    setActiveRing(null);
    if (!d.dragging) return;
    const spec = d.ring === "inner" ? latestRef.current.inner : latestRef.current.outer;
    if (canceled) {
      spec.onChange(d.startVal);
      spec.onGestureCancel?.();
    } else {
      spec.onGestureEnd?.();
    }
  };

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

  const cx = 42;
  const cy = 42;
  const rOuterArc = 33.8;
  const rOuterCollar = 28.8;
  const rInnerArc = 20.6;
  const rInnerCap = 17.6;

  const outerNorm = valueToNorm(outer.value, outer.min, outer.max, outer.scale ?? "linear");
  const outerAngle = normToAngleDeg(outerNorm);
  const outerZeroNorm = outer.bipolar ? valueToNorm(0, outer.min, outer.max, "linear") : 0;
  const outerZeroAngle = normToAngleDeg(outerZeroNorm);
  const outerAnchorDeg = outer.invertedArc
    ? END_ANGLE_DEG
    : outer.bipolar
      ? outerZeroAngle
      : START_ANGLE_DEG;
  const showOuterArc = !outer.inactive && Math.abs(outerAngle - outerAnchorDeg) > 0.5;
  const outerTheme = KNOB_THEMES[outer.accent] ?? KNOB_THEMES.steel;

  const innerNorm = valueToNorm(inner.value, inner.min, inner.max, inner.scale ?? "linear");
  const innerAngle = normToAngleDeg(innerNorm);
  const innerZeroNorm = inner.bipolar ? valueToNorm(0, inner.min, inner.max, "linear") : 0;
  const innerZeroAngle = normToAngleDeg(innerZeroNorm);
  const innerAnchorDeg = inner.invertedArc
    ? END_ANGLE_DEG
    : inner.bipolar
      ? innerZeroAngle
      : START_ANGLE_DEG;
  const showInnerArc = !inner.inactive && Math.abs(innerAngle - innerAnchorDeg) > 0.5;
  const innerTheme = KNOB_THEMES[inner.accent] ?? KNOB_THEMES.brass;

  const outerCollarStops =
    knobStyle === "ssl"
      ? { a: "#d8dce0", b: "#9aa0a6", c: "#5e646b", stroke: "#2d3136" }
      : { a: "#3a342e", b: "#1d1a16", c: "#0b0908", stroke: "#050403" };

  const outerPointerColor = outer.inactive
    ? isLightPlate
      ? "#5c6064"
      : "#a39885"
    : knobStyle === "ssl"
      ? "#181c20"
      : outerTheme.pointer ?? "#f5c570";

  const innerPointerColor = inner.inactive
    ? isLightPlate
      ? "#7c8084"
      : "#8a7d68"
    : innerTheme.pointer ?? "#fff8eb";

  const outerFocus =
    !isRingDisabled("outer") &&
    (activeRing === "outer" ||
      (!activeRing && (hoveredRing === "outer" || focusedRing === "outer")));
  const innerFocus =
    !isRingDisabled("inner") &&
    (activeRing === "inner" ||
      (!activeRing && (hoveredRing === "inner" || focusedRing === "inner")));
  const bothDisabled = isRingDisabled("outer") && isRingDisabled("inner");

  const outerDisabled = isRingDisabled("outer");
  const innerDisabled = isRingDisabled("inner");
  const outerTip = outerDisabled
    ? outer.title ?? `${outer.label}: ${outer.formatDisplay(outer.value)} (anel externo)`
    : outer.title ??
      `${outer.label}: ${outer.formatDisplay(outer.value)} (anel externo) · Arraste ↑↓ · Duplo clique: digitar · Alt+Clique: padrão`;
  const innerTip = innerDisabled
    ? inner.title ?? `${inner.label}: ${inner.formatDisplay(inner.value)} (botão interno)`
    : inner.title ??
      `${inner.label}: ${inner.formatDisplay(inner.value)} (botão interno) · Arraste ↑↓ · Duplo clique: digitar · Alt+Clique: padrão`;

  const renderReadout = (ring: CoaxialRingId) => {
    const spec = getSpec(ring);
    const ringDisabled = isRingDisabled(ring);
    const ringTheme = ring === "inner" ? innerTheme : outerTheme;
    const isEditing = editingRing === ring;
    const isFocused =
      activeRing === ring ||
      (!activeRing && (hoveredRing === ring || focusedRing === ring));
    const norm = ring === "inner" ? innerNorm : outerNorm;

    if (isEditing) {
      return (
        <input
          ref={inputRef}
          type="text"
          inputMode="decimal"
          className="coaxial-readout-input"
          aria-label={`Editar ${spec.ariaLabel ?? spec.label}`}
          value={draftText}
          onChange={(e) => setDraftText(e.target.value)}
          onBlur={() => {
            if (skipBlurRef.current) {
              skipBlurRef.current = false;
              return;
            }
            commitEdit();
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") {
              e.preventDefault();
              skipBlurRef.current = true;
              commitEdit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              skipBlurRef.current = true;
              cancelEdit();
            }
          }}
          onPointerDown={(e) => e.stopPropagation()}
        />
      );
    }

    return (
      <div
        role="slider"
        tabIndex={ringDisabled ? -1 : 0}
        aria-label={spec.ariaLabel ?? spec.label}
        aria-valuemin={spec.min}
        aria-valuemax={spec.max}
        aria-valuenow={spec.value}
        aria-valuetext={spec.formatDisplay(spec.value)}
        aria-disabled={ringDisabled}
        title={ring === "inner" ? innerTip : outerTip}
        className={`coaxial-readout-pill ring-${ring} ${isFocused ? "is-ring-active" : ""} ${
          spec.inactive ? "is-inactive" : ""
        } ${ringDisabled ? "is-disabled" : ""}`}
        onPointerEnter={() => {
          if (!activeRing && !ringDisabled) setHoveredRing(ring);
        }}
        onPointerLeave={() => {
          if (!activeRing) setHoveredRing(null);
        }}
        onFocus={() => {
          if (!ringDisabled) setFocusedRing(ring);
        }}
        onBlur={() => {
          setFocusedRing((prev) => (prev === ring ? null : prev));
        }}
        onClick={(e) => {
          e.stopPropagation();
          if (ringDisabled) return;
          if (e.altKey) {
            e.preventDefault();
            commitAtomic(ring, spec.defaultValue);
            return;
          }
          if (e.detail >= 2) {
            e.preventDefault();
            openInlineEdit(ring);
          }
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          openInlineEdit(ring);
        }}
        onKeyDown={(e) => {
          if (ringDisabled) return;
          const scale = spec.scale ?? "linear";
          if (e.key === "ArrowUp" || e.key === "ArrowRight") {
            e.preventDefault();
            e.stopPropagation();
            commitAtomic(
              ring,
              computeKeyboardKnobValue({
                value: spec.value,
                min: spec.min,
                max: spec.max,
                step: spec.step,
                scale,
                dir: 1,
                fine: e.shiftKey,
              })
            );
          } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
            e.preventDefault();
            e.stopPropagation();
            commitAtomic(
              ring,
              computeKeyboardKnobValue({
                value: spec.value,
                min: spec.min,
                max: spec.max,
                step: spec.step,
                scale,
                dir: -1,
                fine: e.shiftKey,
              })
            );
          } else if (e.key === "PageUp") {
            e.preventDefault();
            e.stopPropagation();
            commitAtomic(ring, normToValue(norm + 0.1, spec.min, spec.max, spec.step, scale));
          } else if (e.key === "PageDown") {
            e.preventDefault();
            e.stopPropagation();
            commitAtomic(ring, normToValue(norm - 0.1, spec.min, spec.max, spec.step, scale));
          } else if (e.key === "Home") {
            e.preventDefault();
            e.stopPropagation();
            commitAtomic(ring, spec.min);
          } else if (e.key === "End") {
            e.preventDefault();
            e.stopPropagation();
            commitAtomic(ring, spec.max);
          } else if (e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            openInlineEdit(ring);
          } else if (e.key === "Delete" || e.key === "Backspace") {
            e.preventDefault();
            e.stopPropagation();
            commitAtomic(ring, spec.defaultValue);
          }
        }}
      >
        <span
          className="coaxial-ring-dot"
          style={{ background: spec.inactive ? "#7c776f" : ringTheme.arc }}
          aria-hidden="true"
        />
        <span className="coaxial-readout-val">{spec.formatDisplay(spec.value)}</span>
      </div>
    );
  };

  return (
    <div
      className={`coaxial-knob-wrap size-${size} tone-${resolvedPlateTone} style-${knobStyle} ${
        bothDisabled ? "is-disabled" : ""
      }`}
    >
      <div className="coaxial-label-pair">
        <span
          className={`coaxial-lbl coaxial-lbl-outer ${outerFocus ? "is-ring-active" : ""}`}
          title={outerTip}
        >
          <span
            className="coaxial-ring-dot"
            style={{ background: outer.inactive ? "#7c776f" : outerTheme.arc }}
            aria-hidden="true"
          />
          {outer.label}
        </span>
        <span className="coaxial-lbl-sep" aria-hidden="true">
          /
        </span>
        <span
          className={`coaxial-lbl coaxial-lbl-inner ${innerFocus ? "is-ring-active" : ""}`}
          title={innerTip}
        >
          <span
            className="coaxial-ring-dot"
            style={{ background: inner.inactive ? "#7c776f" : innerTheme.arc }}
            aria-hidden="true"
          />
          {inner.label}
        </span>
      </div>

      <div
        ref={dialRef}
        className={`coaxial-dial ${activeRing ? `dragging-${activeRing}` : ""} ${
          hoveredRing ? `hover-${hoveredRing}` : ""
        } ${hoveredDisabled ? "hover-disabled" : ""}`}
        title={hoveredRing === "inner" ? innerTip : outerTip}
        onDoubleClick={(e) => {
          if (bothDisabled) return;
          e.stopPropagation();
          e.preventDefault();
          const rect = e.currentTarget.getBoundingClientRect();
          const ring = resolveCoaxialRing(
            e.clientX - (rect.left + rect.width * 0.5),
            e.clientY - (rect.top + rect.height * 0.5),
            rect.width * 0.5
          );
          if (isRingDisabled(ring)) return;
          dragRef.current = null;
          setActiveRing(null);
          openInlineEdit(ring);
        }}
        onPointerLeave={() => {
          if (!dragRef.current) {
            setHoveredRing(null);
            setHoveredDisabled(false);
          }
        }}
        onPointerDown={(e) => {
          if (bothDisabled || e.button !== 0 || dragRef.current) return;
          e.stopPropagation();
          const rect = e.currentTarget.getBoundingClientRect();
          const ring = resolveCoaxialRing(
            e.clientX - (rect.left + rect.width * 0.5),
            e.clientY - (rect.top + rect.height * 0.5),
            rect.width * 0.5
          );
          if (isRingDisabled(ring)) return;
          const spec = getSpec(ring);
          if (e.altKey) {
            e.preventDefault();
            commitAtomic(ring, spec.defaultValue);
            return;
          }
          if (e.detail >= 2) {
            e.preventDefault();
            openInlineEdit(ring);
            return;
          }
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // Pointer capture can throw on synthetic or detached pointers
          }
          setActiveRing(ring);
          setHoveredRing(ring);
          setHoveredDisabled(false);
          dragRef.current = {
            ring,
            pointerId: e.pointerId,
            startY: e.clientY,
            lastY: e.clientY,
            normAcc: ring === "inner" ? innerNorm : outerNorm,
            dragging: false,
            startVal: spec.value,
            pendingDy: 0,
            lastFine: false,
            emittedVal: spec.value,
            rafId: null,
          };
          attachDragEscape();
        }}
        onPointerMove={(e) => {
          const d = dragRef.current;
          if (!d) {
            const rect = e.currentTarget.getBoundingClientRect();
            const ring = resolveCoaxialRing(
              e.clientX - (rect.left + rect.width * 0.5),
              e.clientY - (rect.top + rect.height * 0.5),
              rect.width * 0.5
            );
            const ringOff = isRingDisabled(ring);
            setHoveredDisabled(ringOff);
            setHoveredRing(ringOff ? null : ring);
            return;
          }
          if (d.pointerId !== e.pointerId) return;
          if (isRingDisabled(d.ring)) {
            endDrag(true);
            return;
          }
          e.stopPropagation();
          const spec = getSpec(d.ring);
          if (!d.dragging) {
            if (Math.abs(e.clientY - d.startY) < DRAG_DEADZONE_PX) return;
            d.dragging = true;
            d.lastY = e.clientY;
            spec.onGestureStart?.();
          }
          const dy = d.lastY - e.clientY;
          d.lastY = e.clientY;
          d.pendingDy += dy;
          d.lastFine = e.shiftKey;
          if (typeof requestAnimationFrame === "function") {
            if (d.rafId === null) {
              d.rafId = requestAnimationFrame(() => {
                if (dragRef.current === d) flushCoaxDelta();
              });
            }
          } else {
            flushCoaxDelta();
          }
        }}
        onPointerUp={(e) => {
          const d = dragRef.current;
          if (!d || d.pointerId !== e.pointerId) return;
          e.stopPropagation();
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          if (e.pointerType === "touch") {
            setHoveredRing(null);
            setHoveredDisabled(false);
          }
          endDrag(false);
        }}
        onPointerCancel={(e) => {
          const d = dragRef.current;
          if (!d || d.pointerId !== e.pointerId) return;
          if (e.pointerType === "touch") {
            setHoveredRing(null);
            setHoveredDisabled(false);
          }
          endDrag(true);
        }}
        onLostPointerCapture={() => {
          if (dragRef.current?.dragging) endDrag(false);
          else {
            dragRef.current = null;
            setActiveRing(null);
          }
        }}
      >
        <svg viewBox="0 0 84 84" width="100%" height="100%" aria-hidden="true">
          <defs>
            <radialGradient
              id={outerGradId}
              gradientUnits="userSpaceOnUse"
              cx={cx - 8}
              cy={cy - 10}
              r={rOuterCollar * 1.65}
            >
              <stop offset="0%" stopColor={outerCollarStops.a} />
              <stop offset="58%" stopColor={outerCollarStops.b} />
              <stop offset="100%" stopColor={outerCollarStops.c} />
            </radialGradient>
            <radialGradient
              id={innerGradId}
              gradientUnits="userSpaceOnUse"
              cx={cx - 5}
              cy={cy - 6}
              r={rInnerCap * 1.65}
            >
              <stop offset="0%" stopColor={inner.inactive ? "#5c5953" : innerTheme.capLight} />
              <stop offset="58%" stopColor={inner.inactive ? "#383531" : innerTheme.capMid} />
              <stop offset="100%" stopColor={inner.inactive ? "#1d1b18" : innerTheme.capDark} />
            </radialGradient>
          </defs>

          {/* 11 radial outer silkscreen ticks */}
          {TICK_INDICES.map((ti) => {
            const tDeg = START_ANGLE_DEG + (ti / 10) * SWEEP_DEG;
            const isMajor = ti === 0 || ti === 5 || ti === 10;
            const [tx1, ty1] = polarToCartesian(cx, cy, isMajor ? 36.2 : 37.3, tDeg);
            const [tx2, ty2] = polarToCartesian(cx, cy, isMajor ? 40.8 : 39.8, tDeg);
            const tickStroke = isLightPlate
              ? isMajor
                ? "#16181a"
                : "rgba(22, 24, 26, 0.52)"
              : isMajor
                ? "#efe2c6"
                : "rgba(222, 206, 174, 0.5)";
            return (
              <line
                key={ti}
                x1={tx1}
                y1={ty1}
                x2={tx2}
                y2={ty2}
                stroke={tickStroke}
                strokeWidth={isMajor ? 1.55 : 1.0}
                strokeLinecap="round"
              />
            );
          })}

          {/* Outer recessed groove + active arc */}
          <path
            d={describeArc(cx, cy, rOuterArc, START_ANGLE_DEG, END_ANGLE_DEG)}
            fill="none"
            stroke={isLightPlate ? "rgba(20, 22, 24, 0.22)" : "rgba(6, 5, 4, 0.85)"}
            strokeWidth={2.7}
            strokeLinecap="round"
          />
          {showOuterArc && (
            <path
              d={describeArc(
                cx,
                cy,
                rOuterArc,
                Math.min(outerAnchorDeg, outerAngle),
                Math.max(outerAnchorDeg, outerAngle)
              )}
              fill="none"
              stroke={outerTheme.arc}
              strokeWidth={3.0}
              strokeLinecap="round"
              opacity={0.94}
            />
          )}

          {/* Outer collar shadow & fluted rotating body */}
          <circle
            cx={cx + 1.4}
            cy={cy + 2.6}
            r={rOuterCollar + 0.8}
            fill={isLightPlate ? "rgba(10, 12, 14, 0.34)" : "rgba(0, 0, 0, 0.62)"}
          />
          <g transform={`rotate(${outerAngle.toFixed(2)} ${cx} ${cy})`}>
            <circle
              cx={cx}
              cy={cy}
              r={rOuterCollar}
              fill={`url(#${outerGradId})`}
              stroke={outerFocus ? outerTheme.arc : outerCollarStops.stroke}
              strokeWidth={outerFocus ? 1.9 : 1.15}
            />
            {/* Knurled collar grip dashes */}
            <circle
              cx={cx}
              cy={cy}
              r={rOuterCollar - 1.9}
              fill="none"
              stroke={
                knobStyle === "ssl"
                  ? "rgba(255,255,255,0.28)"
                  : "rgba(209,165,92,0.32)"
              }
              strokeWidth={3.6}
              strokeDasharray="2.4 2.45"
            />
            {/* Prominent outer pointer tab extending visibly beyond inner cap */}
            <rect
              x={cx - 2.3}
              y={cy - (rOuterCollar + 1.2)}
              width={4.6}
              height={11.0}
              rx={1.4}
              fill={outerPointerColor}
              stroke={
                knobStyle === "ssl"
                  ? "rgba(255,255,255,0.65)"
                  : "rgba(0,0,0,0.65)"
              }
              strokeWidth={0.75}
            />
          </g>

          {/* Subtle recessed collar seam + inner micro-arc */}
          <circle
            cx={cx}
            cy={cy}
            r={rInnerArc + 1.2}
            fill="rgba(0,0,0,0.38)"
          />
          <path
            d={describeArc(cx, cy, rInnerArc, START_ANGLE_DEG, END_ANGLE_DEG)}
            fill="none"
            stroke="rgba(255,255,255,0.16)"
            strokeWidth={1.6}
            strokeLinecap="round"
          />
          {showInnerArc && (
            <path
              d={describeArc(
                cx,
                cy,
                rInnerArc,
                Math.min(innerAnchorDeg, innerAngle),
                Math.max(innerAnchorDeg, innerAngle)
              )}
              fill="none"
              stroke={innerTheme.arc}
              strokeWidth={2.0}
              strokeLinecap="round"
            />
          )}

          {/* Inner raised concentric cap */}
          <circle
            cx={cx + 1.0}
            cy={cy + 1.8}
            r={rInnerCap + 0.6}
            fill="rgba(0,0,0,0.48)"
          />
          <g transform={`rotate(${innerAngle.toFixed(2)} ${cx} ${cy})`}>
            <circle
              cx={cx}
              cy={cy}
              r={rInnerCap}
              fill={`url(#${innerGradId})`}
              stroke={innerFocus ? "#fff4d6" : "rgba(0,0,0,0.68)"}
              strokeWidth={innerFocus ? 1.8 : 1.05}
            />
            <line
              x1={cx}
              y1={cy - 4.0}
              x2={cx}
              y2={cy - (rInnerCap - 1.2)}
              stroke={innerPointerColor}
              strokeWidth={2.7}
              strokeLinecap="round"
            />
            <circle cx={cx} cy={cy} r={2.2} fill="rgba(255,255,255,0.16)" />
          </g>
        </svg>
      </div>

      <div className="coaxial-readout-pair">
        {renderReadout("outer")}
        {renderReadout("inner")}
      </div>
    </div>
  );
};

export const CoaxialKnob = React.memo(CoaxialKnobInner, areCoaxialKnobPropsEqual);
CoaxialKnob.displayName = "CoaxialKnob";
