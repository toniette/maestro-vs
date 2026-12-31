import React from "react";

export interface SteppedSwitchOption<T extends string> {
  value: T;
  label: string;
}

export function stepOptionValue<T extends string>(
  options: readonly SteppedSwitchOption<T>[],
  currentValue: T | null,
  direction: 1 | -1
): T {
  const idx = currentValue === null ? -1 : options.findIndex((o) => o.value === currentValue);
  if (idx === -1) {
    return direction === 1 ? options[0].value : options[options.length - 1].value;
  }
  const nextIdx = (idx + direction + options.length) % options.length;
  return options[nextIdx].value;
}

export interface SteppedSwitchButtonProps<T extends string> {
  options: readonly SteppedSwitchOption<T>[];
  value: T | null;
  prefix?: string;
  emptyLabel?: string;
  icon?: React.ReactNode;
  variant?: "preset" | "filter";
  inactive?: boolean;
  disabled?: boolean;
  accentColor?: string;
  ariaLabel: string;
  onChange: (nextValue: T) => void;
}

export function SteppedSwitchButton<T extends string>({
  options,
  value,
  prefix,
  emptyLabel = "Custom",
  icon,
  variant = "preset",
  inactive = false,
  disabled = false,
  accentColor,
  ariaLabel,
  onChange,
}: SteppedSwitchButtonProps<T>) {
  const activeIdx = value === null ? -1 : options.findIndex((o) => o.value === value);
  const currentLabel = activeIdx >= 0 ? options[activeIdx].label : emptyLabel;
  const cycleHint = options.map((o) => o.label).join(" → ");
  const tooltip = `${currentLabel} (${cycleHint}) · Clique: próximo · Shift+Clique: anterior`;

  const handleStep = (dir: 1 | -1) => {
    if (disabled || options.length === 0) return;
    onChange(stepOptionValue(options, value, dir));
  };

  const style = accentColor
    ? ({ "--step-accent": accentColor } as React.CSSProperties)
    : undefined;

  return (
    <button
      type="button"
      className={`rack-stepped-btn variant-${variant} ${activeIdx >= 0 ? "is-matched" : ""} ${
        inactive ? "is-inactive" : ""
      }`}
      style={style}
      disabled={disabled}
      aria-label={`${ariaLabel}: ${currentLabel}`}
      title={tooltip}
      onClick={(e) => {
        e.stopPropagation();
        handleStep(e.shiftKey ? -1 : 1);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        handleStep(-1);
      }}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight") {
          e.preventDefault();
          e.stopPropagation();
          handleStep(1);
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          e.stopPropagation();
          handleStep(-1);
        }
      }}
    >
      <span className="rack-stepped-top">
        {icon && <span className="rack-stepped-icon">{icon}</span>}
        {prefix && <span className="rack-stepped-prefix">{prefix}</span>}
        <span className="rack-stepped-label">{currentLabel}</span>
      </span>
      <span className="rack-stepped-pips" aria-hidden="true">
        {options.map((opt, idx) => (
          <span
            key={opt.value}
            className={`rack-stepped-pip ${idx === activeIdx ? "active" : ""}`}
          />
        ))}
      </span>
    </button>
  );
}
