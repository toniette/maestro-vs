import React, { useEffect, useRef, useState } from "react";

/**
 * Parse canonical -100..+100 (E100..C..D100) pan input into normalized [-1, +1].
 * Accepts signed numbers (-50, +50, 0), PT-BR/EN prefixes (E/L, D/R), C/centro,
 * decimal comma (E35,5), and optional %.
 */
export function parsePanInput(raw: string): number | null {
  const cleaned = raw.trim().replace(/\s+/g, "").replace(/%/g, "").replace(",", ".");
  if (!cleaned) return null;

  const low = cleaned.toLowerCase();
  if (low === "c" || low === "centro" || low === "center" || low === "0" || low === "+0" || low === "-0") {
    return 0;
  }

  const dirMatch = /^([edlr])([+-]?\d+(?:\.\d+)?)$/.exec(low);
  if (dirMatch) {
    const dir = dirMatch[1];
    const mag = Number(dirMatch[2]);
    if (!Number.isFinite(mag)) return null;
    const clamped = Math.max(0, Math.min(100, Math.abs(mag)));
    if (clamped === 0) return 0;
    return dir === "e" || dir === "l" ? -(clamped / 100) : clamped / 100;
  }

  const num = Number(low);
  if (!Number.isFinite(num)) return null;
  const clamped = Math.max(-100, Math.min(100, num));
  return clamped === 0 ? 0 : clamped / 100;
}

/**
 * Parse percentage text (e.g. "92", "92%", "87,5") into clamped [min, max] linear ratio.
 */
export function parsePercentInput(raw: string, min: number, max: number): number | null {
  return parseNumericUnitInput(raw, min, max, { percentToRatio: true });
}

/**
 * Shared PT-BR numeric parser supporting decimal commas (,), unit stripping
 * (dBTP, dB, kHz -> x1000, Hz, ms, %, :1), and clamping to [min, max].
 */
export function parseNumericUnitInput(
  raw: string,
  min: number,
  max: number,
  opts?: { percentToRatio?: boolean }
): number | null {
  const trimmed = raw.trim().replace(/\s+/g, "").replace(",", ".");
  if (!trimmed) return null;
  const low = trimmed.toLowerCase();
  const isKhz = low.endsWith("khz");
  const hasPct = low.endsWith("%");
  const stripped = low
    .replace(/lufs$/i, "")
    .replace(/dbtp$/i, "")
    .replace(/db$/i, "")
    .replace(/khz$/i, "")
    .replace(/hz$/i, "")
    .replace(/ms$/i, "")
    .replace(/:1$/i, "")
    .replace(/%$/i, "");
  if (!stripped || stripped === "-" || stripped === "+" || stripped === ".") return null;
  const num = Number(stripped);
  if (!Number.isFinite(num)) return null;
  let scaled = isKhz ? num * 1000 : num;
  if (opts?.percentToRatio || (hasPct && opts?.percentToRatio !== false && max <= 2)) {
    scaled = scaled / 100;
  }
  return Math.max(min, Math.min(max, scaled));
}

export const TRACK_VOLUME_MIN_DB = -60;
export const TRACK_VOLUME_MAX_DB = 0;
export const TRACK_VOLUME_STEP_DB = 3;

export function snapTrackDb(db: number): number {
  if (!Number.isFinite(db)) return 0;
  const clamped = Math.max(TRACK_VOLUME_MIN_DB, Math.min(TRACK_VOLUME_MAX_DB, db));
  const snapped = Math.round(clamped / TRACK_VOLUME_STEP_DB) * TRACK_VOLUME_STEP_DB;
  return snapped === 0 ? 0 : Math.max(TRACK_VOLUME_MIN_DB, Math.min(TRACK_VOLUME_MAX_DB, snapped));
}

export function linearToTrackDb(linear: number): number {
  if (!Number.isFinite(linear) || linear <= 0.001) return TRACK_VOLUME_MIN_DB;
  if (linear >= 1) return 0;
  return snapTrackDb(20 * Math.log10(linear));
}

export function trackDbToLinear(db: number): number {
  const snapped = snapTrackDb(db);
  if (snapped <= TRACK_VOLUME_MIN_DB) return 0;
  if (snapped >= 0) return 1;
  return Number(Math.pow(10, snapped / 20).toFixed(6));
}

export function formatTrackDb(db: number): string {
  const snapped = snapTrackDb(db);
  if (snapped <= TRACK_VOLUME_MIN_DB) return "-∞";
  return snapped === 0 ? "0 dB" : `${snapped} dB`;
}

export function parseTrackDbInput(raw: string): number | null {
  const cleaned = raw.trim().replace(/\s+/g, "").replace(/db$/i, "").replace(",", ".");
  if (!cleaned || cleaned === "-" || cleaned === "+" || cleaned === ".") return null;
  const low = cleaned.toLowerCase();
  if (low === "-inf" || low === "inf" || low === "-∞" || low === "∞" || low === "mudo" || low === "mute") {
    return TRACK_VOLUME_MIN_DB;
  }
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return null;
  // Attenuation-only: positive values clamp to 0 dB
  return snapTrackDb(Math.min(0, num));
}

interface EditableSliderProps {
  id?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  formatDisplay: (v: number) => string;
  formatEditInitial?: (v: number) => string;
  parseInput: (raw: string) => number | null;
  disabled?: boolean;
  disableInlineEdit?: boolean;
  className?: string;
  sliderClassName?: string;
  sliderStyle?: React.CSSProperties;
  labelClassName?: string;
  title?: string;
  ariaLabel?: string;
  hideReadout?: boolean;
  onChange: (nextValue: number) => void;
  onGestureStart?: () => void;
  onGestureEnd?: () => void;
  onDirectCommit?: (nextValue: number) => void;
}

function areEditableSliderPropsEqual(
  prev: Readonly<EditableSliderProps>,
  next: Readonly<EditableSliderProps>
): boolean {
  if (
    prev.id !== next.id ||
    prev.value !== next.value ||
    prev.min !== next.min ||
    prev.max !== next.max ||
    prev.step !== next.step ||
    prev.defaultValue !== next.defaultValue ||
    prev.disabled !== next.disabled ||
    prev.disableInlineEdit !== next.disableInlineEdit ||
    prev.className !== next.className ||
    prev.sliderClassName !== next.sliderClassName ||
    prev.labelClassName !== next.labelClassName ||
    prev.title !== next.title ||
    prev.ariaLabel !== next.ariaLabel ||
    prev.hideReadout !== next.hideReadout
  ) {
    return false;
  }
  const ps = prev.sliderStyle;
  const ns = next.sliderStyle;
  if (ps === ns) return true;
  if (!ps || !ns) return false;
  const pk = Object.keys(ps) as Array<keyof React.CSSProperties>;
  const nk = Object.keys(ns) as Array<keyof React.CSSProperties>;
  if (pk.length !== nk.length) return false;
  for (const k of pk) {
    if (ps[k] !== ns[k]) return false;
  }
  return true;
}

const EditableSliderInner: React.FC<EditableSliderProps> = ({
  id,
  value,
  min,
  max,
  step,
  defaultValue,
  formatDisplay,
  formatEditInitial,
  parseInput,
  disabled = false,
  disableInlineEdit = false,
  className = "",
  sliderClassName = "studio-slider",
  sliderStyle,
  labelClassName = "mini-label",
  title,
  ariaLabel,
  hideReadout = false,
  onChange,
  onGestureStart,
  onGestureEnd,
  onDirectCommit,
}) => {
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState("");
  const [dragVal, setDragVal] = useState<number | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const skipBlurRef = useRef(false);
  const editStartValueRef = useRef(value);
  const prePointerRef = useRef<{ value: number; at: number } | null>(null);
  const gestureOpenRef = useRef(false);
  const pendingDragRef = useRef<{ val: number; rafId: number | null }>({ val: value, rafId: null });
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onGestureEndRef = useRef(onGestureEnd);
  onGestureEndRef.current = onGestureEnd;

  const flushPendingDrag = () => {
    const pd = pendingDragRef.current;
    if (pd.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(pd.rafId);
      pd.rafId = null;
    }
    if (gestureOpenRef.current) {
      onChangeRef.current(pd.val);
    }
  };

  useEffect(() => {
    return () => {
      if (pendingDragRef.current.rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(pendingDragRef.current.rafId);
        pendingDragRef.current.rafId = null;
      }
      if (gestureOpenRef.current) {
        gestureOpenRef.current = false;
        onGestureEndRef.current?.();
      }
    };
  }, []);

  const displayValue = dragVal !== null ? dragVal : value;

  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editing]);

  const commitAtomic = (nextVal: number) => {
    if (onDirectCommit) {
      onDirectCommit(nextVal);
      return;
    }
    onGestureStart?.();
    onChange(nextVal);
    onGestureEnd?.();
  };

  const openInlineEdit = (revertFirstClickJump: boolean) => {
    if (disabled || disableInlineEdit) return;
    let baseVal = value;
    const now = performance.now();
    if (revertFirstClickJump && prePointerRef.current && now - prePointerRef.current.at < 450) {
      baseVal = prePointerRef.current.value;
      if (baseVal !== value) {
        onChange(baseVal);
      }
      if (gestureOpenRef.current) {
        gestureOpenRef.current = false;
        onGestureEnd?.();
      }
    }
    prePointerRef.current = null;
    editStartValueRef.current = baseVal;
    skipBlurRef.current = false;
    setDraftText(formatEditInitial ? formatEditInitial(baseVal) : formatDisplay(baseVal));
    setEditing(true);
  };

  const commitEdit = () => {
    const startVal = editStartValueRef.current;
    const parsed = parseInput(draftText);
    setEditing(false);
    if (parsed !== null && Math.abs(parsed - startVal) > 1e-6) {
      commitAtomic(parsed);
    } else if (parsed === null && value !== startVal) {
      onChange(startVal);
    }
  };

  const cancelEdit = () => {
    const startVal = editStartValueRef.current;
    setEditing(false);
    if (value !== startVal) {
      onChange(startVal);
    }
  };

  const hintSuffix = disableInlineEdit
    ? ""
    : " · Duplo clique para digitar · Alt+Clique para restaurar";
  const fullTitle = title ? `${title}${hintSuffix}` : undefined;

  return (
    <div className={`editable-slider-wrap ${disabled ? "is-disabled" : ""} ${className}`} title={fullTitle}>
      {editing ? (
        <input
          ref={inputRef}
          type="text"
          className="editable-slider-input"
          aria-label={ariaLabel}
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
        <>
          <input
            id={id}
            type="range"
            className={sliderClassName}
            style={sliderStyle}
            min={min}
            max={max}
            step={step}
            value={displayValue}
            disabled={disabled}
            aria-label={ariaLabel}
            onWheel={(e) => e.currentTarget.blur()}
            onPointerDown={(e) => {
              if (disabled) return;
              if (e.altKey) {
                e.preventDefault();
                if (!disableInlineEdit && Math.abs(value - defaultValue) > 1e-6) {
                  commitAtomic(defaultValue);
                }
                return;
              }
              if (e.detail >= 2 && !disableInlineEdit) {
                // Prevent native range thumb jump on the 2nd click of a double-click
                e.preventDefault();
                return;
              }
              if (gestureOpenRef.current) return;
              const now = performance.now();
              if (!prePointerRef.current || now - prePointerRef.current.at > 450) {
                prePointerRef.current = { value, at: now };
              }
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                // ignore synthetic pointer capture failure
              }
              pendingDragRef.current.val = value;
              gestureOpenRef.current = true;
              onGestureStart?.();
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && gestureOpenRef.current) {
                e.preventDefault();
                e.stopPropagation();
                flushPendingDrag();
                gestureOpenRef.current = false;
                setDragVal(null);
                onGestureEnd?.();
              }
            }}
            onPointerUp={() => {
              if (gestureOpenRef.current) {
                flushPendingDrag();
                gestureOpenRef.current = false;
                setDragVal(null);
                onGestureEnd?.();
              }
            }}
            onPointerCancel={() => {
              if (gestureOpenRef.current) {
                flushPendingDrag();
                gestureOpenRef.current = false;
                setDragVal(null);
                onGestureEnd?.();
              }
            }}
            onBlur={() => {
              if (gestureOpenRef.current) {
                flushPendingDrag();
                gestureOpenRef.current = false;
                setDragVal(null);
                onGestureEnd?.();
              }
            }}
            onDoubleClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setDragVal(null);
              openInlineEdit(true);
            }}
            onChange={(e) => {
              const nextVal = parseFloat(e.target.value);
              if (gestureOpenRef.current && typeof requestAnimationFrame === "function") {
                setDragVal(nextVal);
                pendingDragRef.current.val = nextVal;
                if (pendingDragRef.current.rafId === null) {
                  pendingDragRef.current.rafId = requestAnimationFrame(() => {
                    pendingDragRef.current.rafId = null;
                    if (gestureOpenRef.current) {
                      onChangeRef.current(pendingDragRef.current.val);
                    }
                  });
                }
              } else {
                onChangeRef.current(nextVal);
              }
            }}
          />
          {!hideReadout && (
            <span
              className={`${labelClassName} editable-slider-readout`}
              onDoubleClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                openInlineEdit(false);
              }}
              onClick={(e) => {
                if (e.altKey && !disabled && !disableInlineEdit) {
                  e.preventDefault();
                  e.stopPropagation();
                  if (Math.abs(value - defaultValue) > 1e-6) {
                    commitAtomic(defaultValue);
                  }
                }
              }}
            >
              {formatDisplay(displayValue)}
            </span>
          )}
        </>
      )}
    </div>
  );
};

export const EditableSlider = React.memo(EditableSliderInner, areEditableSliderPropsEqual);
EditableSlider.displayName = "EditableSlider";
