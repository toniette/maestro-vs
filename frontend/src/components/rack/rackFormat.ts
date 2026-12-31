import type { SteppedSwitchOption } from "./SteppedSwitchButton";

export const fmtDb = (v: number): string =>
  `${v > 0 ? "+" : ""}${v.toFixed(1).replace(".", ",")} dB`;

export const fmtPct = (v: number): string => `${Math.round(v * 100)}%`;

export const fmtSignedPct = (v: number): string =>
  Math.abs(v) < 0.01 ? "0%" : `${v > 0 ? "+" : ""}${Math.round(v * 100)}%`;

export const fmtHz = (v: number): string =>
  v >= 1000
    ? `${(v / 1000).toFixed(v >= 10000 ? 1 : 2).replace(".", ",")} kHz`
    : `${Math.round(v)} Hz`;

export const fmtMs = (v: number): string =>
  v >= 100 ? `${Math.round(v)} ms` : `${v.toFixed(1).replace(".", ",")} ms`;

export const fmtRatio = (v: number): string => `${v.toFixed(1).replace(".", ",")}:1`;

export const editDec1 = (v: number): string => v.toFixed(1).replace(".", ",");

export const editInt = (v: number): string => String(Math.round(v));

export const editPct = (v: number): string => String(Math.round(v * 100));

export const toPresetOptions = <T extends { id: string; label: string }>(
  presets: readonly T[]
): readonly SteppedSwitchOption<string>[] =>
  presets.map((p) => ({ value: p.id, label: p.label }));
