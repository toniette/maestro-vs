import React, { useEffect, useRef, useState } from "react";

export interface ParseNumberOptions {
  min?: number;
  max?: number;
  integer?: boolean;
  decimals?: number;
  fallback: number;
}

export function parseAndClampNumber(raw: string, opts: ParseNumberOptions): number {
  const normalized = raw.trim().replace(",", ".");
  if (!normalized || normalized === "-" || normalized === "." || normalized === "-.") {
    return opts.fallback;
  }
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return opts.fallback;
  let val = opts.integer ? Math.round(parsed) : parsed;
  if (opts.min !== undefined) val = Math.max(opts.min, val);
  if (opts.max !== undefined) val = Math.min(opts.max, val);
  if (!opts.integer && opts.decimals !== undefined) {
    const factor = 10 ** opts.decimals;
    val = Math.round(val * factor) / factor;
  }
  return val;
}

export function formatNumericDisplay(
  value: number,
  opts?: { integer?: boolean; decimals?: number }
): string {
  if (!Number.isFinite(value)) return "";
  if (opts?.integer) return String(Math.round(value));
  if (opts?.decimals !== undefined) {
    const factor = 10 ** opts.decimals;
    const rounded = Math.round(value * factor) / factor;
    return Number.isInteger(rounded)
      ? String(rounded)
      : rounded.toFixed(opts.decimals).replace(/\.?0+$/, "").replace(".", ",");
  }
  return String(value).replace(".", ",");
}

interface NumericInputProps {
  id?: string;
  className?: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
  decimals?: number;
  skipZero?: boolean;
  placeholder?: string;
  title?: string;
  ariaLabel?: string;
  disabled?: boolean;
  onChange: (nextValue: number) => void;
  onCommit?: (committedValue: number) => void;
}

/**
 * Text-backed numeric input that allows clearing, typing intermediate prefixes below `min`,
 * and using either `.` or `,` as decimal separator without snapping mid-edit.
 */
export const NumericInput: React.FC<NumericInputProps> = ({
  id,
  className = "input input-mono",
  value,
  min,
  max,
  step = 1,
  integer = false,
  decimals,
  skipZero = false,
  placeholder,
  title,
  ariaLabel,
  disabled,
  onChange,
  onCommit,
}) => {
  const [text, setText] = useState<string>(() =>
    formatNumericDisplay(value, { integer, decimals })
  );
  const focusedRef = useRef(false);
  const skipBlurCommitRef = useRef(false);
  const startValueRef = useRef(value);

  useEffect(() => {
    if (!focusedRef.current) {
      setText(formatNumericDisplay(value, { integer, decimals }));
    }
  }, [value, integer, decimals]);

  const commitCurrent = (raw: string) => {
    let next = parseAndClampNumber(raw, {
      min,
      max,
      integer,
      decimals,
      fallback: startValueRef.current,
    });
    if (skipZero && next === 0) {
      next = startValueRef.current < 0 ? -1 : 1;
    }
    if (next !== value) {
      onChange(next);
    }
    setText(formatNumericDisplay(next, { integer, decimals }));
    onCommit?.(next);
  };

  const rangeHint =
    min !== undefined && max !== undefined
      ? `Intervalo: ${formatNumericDisplay(min, { integer, decimals })} a ${formatNumericDisplay(max, { integer, decimals })}`
      : min !== undefined
        ? `Mínimo: ${formatNumericDisplay(min, { integer, decimals })}`
        : max !== undefined
          ? `Máximo: ${formatNumericDisplay(max, { integer, decimals })}`
          : undefined;
  const resolvedTitle = title ? title : rangeHint;

  return (
    <input
      id={id}
      type="text"
      inputMode={integer ? "numeric" : "decimal"}
      className={className}
      placeholder={placeholder}
      title={resolvedTitle}
      aria-label={ariaLabel}
      disabled={disabled}
      value={text}
      onFocus={() => {
        focusedRef.current = true;
        startValueRef.current = value;
      }}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        const norm = raw.trim().replace(",", ".");
        if (!norm || norm.endsWith(".") || norm === "-") return;
        const parsed = Number(norm);
        if (!Number.isFinite(parsed)) return;
        if (integer && !Number.isInteger(parsed)) return;
        if (skipZero && parsed === 0) return;
        if (min !== undefined && parsed < min) return;
        if (max !== undefined && parsed > max) return;
        const rounded =
          !integer && decimals !== undefined
            ? Math.round(parsed * 10 ** decimals) / 10 ** decimals
            : parsed;
        onChange(rounded);
      }}
      onBlur={(e) => {
        focusedRef.current = false;
        if (skipBlurCommitRef.current) {
          skipBlurCommitRef.current = false;
          return;
        }
        commitCurrent(e.currentTarget.value);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          focusedRef.current = false;
          skipBlurCommitRef.current = true;
          commitCurrent(e.currentTarget.value);
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          e.preventDefault();
          focusedRef.current = false;
          skipBlurCommitRef.current = true;
          const orig = startValueRef.current;
          setText(formatNumericDisplay(orig, { integer, decimals }));
          if (orig !== value) {
            onChange(orig);
          }
          e.currentTarget.blur();
        } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          e.preventDefault();
          const base = parseAndClampNumber(text, {
            min,
            max,
            integer,
            decimals,
            fallback: value,
          });
          const delta = e.key === "ArrowUp" ? step : -step;
          let candidate = base + delta;
          if (skipZero && candidate === 0) {
            candidate = delta > 0 ? 1 : -1;
          }
          const next = parseAndClampNumber(String(candidate), {
            min,
            max,
            integer,
            decimals,
            fallback: value,
          });
          setText(formatNumericDisplay(next, { integer, decimals }));
          onChange(next);
          onCommit?.(next);
        }
      }}
    />
  );
};
