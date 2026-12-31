import type {
  CompParams,
  EqBandFilterType,
  EqFilterSlope,
  EqParams,
  GateParams,
  MasterBusCompParams,
  MasterChainSettings,
  MasterEqParams,
  MasterTapeParams,
  TrackDspSettings,
} from "../types";
import {
  EQ_BAND_META,
  canonicalEqSlope,
  isBusCompScHpfEnabled,
  isEqHpfActive,
  isEqLpfActive,
  isEqSatActive,
  isEqSatEnabled,
  isMasterSectionCustomized,
  isTapeMonoBassEnabled,
  isTrackSectionCustomized,
} from "./dspParams";

export function canonicalizeSlopeForUi(slope: EqFilterSlope): "6db" | "12db" | "18db" | "24db" | "36db" | "48db" {
  if (slope === "6db") return "6db";
  if (slope === "18db") return "18db";
  if (slope === "24db" || slope === "lr24") return "24db";
  if (slope === "36db") return "36db";
  if (slope === "48db") return "48db";
  return "12db";
}

export interface PresetBandSpec {
  hz: number;
  gain_db: number;
  q: number;
  filter_type: EqBandFilterType;
}

export interface EqPreset {
  id: string;
  label: string;
  hpf_hz: number;
  hpf_slope: EqFilterSlope;
  lpf_hz: number;
  lpf_slope: EqFilterSlope;
  bands: [PresetBandSpec, PresetBandSpec, PresetBandSpec, PresetBandSpec];
}

export const TRACK_EQ_PRESETS: readonly EqPreset[] = [
  {
    id: "flat",
    label: "Flat",
    hpf_hz: 20,
    hpf_slope: "18db",
    lpf_hz: 20000,
    lpf_slope: "18db",
    bands: [
      { hz: 100, gain_db: 0, q: 1.0, filter_type: "bell" },
      { hz: 400, gain_db: 0, q: 1.0, filter_type: "bell" },
      { hz: 1800, gain_db: 0, q: 1.0, filter_type: "bell" },
      { hz: 6500, gain_db: 0, q: 1.0, filter_type: "bell" },
    ],
  },
  {
    id: "warm",
    label: "Warm",
    hpf_hz: 40,
    hpf_slope: "18db",
    lpf_hz: 15000,
    lpf_slope: "18db",
    bands: [
      { hz: 110, gain_db: 2.5, q: 0.7, filter_type: "low_shelf" },
      { hz: 320, gain_db: 1.5, q: 0.9, filter_type: "bell" },
      { hz: 2200, gain_db: -1.5, q: 1.0, filter_type: "bell" },
      { hz: 7500, gain_db: -1.0, q: 0.7, filter_type: "high_shelf" },
    ],
  },
  {
    id: "presence",
    label: "Presence",
    hpf_hz: 80,
    hpf_slope: "18db",
    lpf_hz: 20000,
    lpf_slope: "18db",
    bands: [
      { hz: 100, gain_db: -0.5, q: 0.7, filter_type: "bell" },
      { hz: 380, gain_db: -2.0, q: 1.1, filter_type: "bell" },
      { hz: 2600, gain_db: 3.0, q: 1.0, filter_type: "bell" },
      { hz: 8000, gain_db: 1.5, q: 0.7, filter_type: "high_shelf" },
    ],
  },
  {
    id: "air",
    label: "Air",
    hpf_hz: 60,
    hpf_slope: "18db",
    lpf_hz: 20000,
    lpf_slope: "18db",
    bands: [
      { hz: 100, gain_db: 0, q: 0.7, filter_type: "bell" },
      { hz: 400, gain_db: -1.0, q: 0.9, filter_type: "bell" },
      { hz: 3200, gain_db: 1.5, q: 0.9, filter_type: "bell" },
      { hz: 10000, gain_db: 3.5, q: 0.7, filter_type: "high_shelf" },
    ],
  },
  {
    id: "scoop",
    label: "Scoop",
    hpf_hz: 50,
    hpf_slope: "18db",
    lpf_hz: 18000,
    lpf_slope: "18db",
    bands: [
      { hz: 95, gain_db: 2.5, q: 0.7, filter_type: "low_shelf" },
      { hz: 450, gain_db: -3.5, q: 1.2, filter_type: "bell" },
      { hz: 1800, gain_db: 0.5, q: 0.8, filter_type: "bell" },
      { hz: 7000, gain_db: 2.5, q: 0.7, filter_type: "high_shelf" },
    ],
  },
];

export const MASTER_EQ_PRESETS: readonly EqPreset[] = [
  {
    id: "flat",
    label: "Flat",
    hpf_hz: 20,
    hpf_slope: "18db",
    lpf_hz: 20000,
    lpf_slope: "18db",
    bands: [
      { hz: 100, gain_db: 0, q: 1.0, filter_type: "bell" },
      { hz: 400, gain_db: 0, q: 1.0, filter_type: "bell" },
      { hz: 1800, gain_db: 0, q: 1.0, filter_type: "bell" },
      { hz: 6500, gain_db: 0, q: 1.0, filter_type: "bell" },
    ],
  },
  {
    id: "warm",
    label: "Warm",
    hpf_hz: 28,
    hpf_slope: "18db",
    lpf_hz: 18000,
    lpf_slope: "18db",
    bands: [
      { hz: 90, gain_db: 1.2, q: 0.7, filter_type: "low_shelf" },
      { hz: 320, gain_db: 0.6, q: 0.9, filter_type: "bell" },
      { hz: 2500, gain_db: -0.6, q: 1.0, filter_type: "bell" },
      { hz: 9000, gain_db: -0.4, q: 0.7, filter_type: "high_shelf" },
    ],
  },
  {
    id: "open_air",
    label: "Open Air",
    hpf_hz: 30,
    hpf_slope: "18db",
    lpf_hz: 20000,
    lpf_slope: "18db",
    bands: [
      { hz: 100, gain_db: 0, q: 0.7, filter_type: "bell" },
      { hz: 360, gain_db: -0.8, q: 1.0, filter_type: "bell" },
      { hz: 2800, gain_db: 0.6, q: 0.9, filter_type: "bell" },
      { hz: 11000, gain_db: 1.8, q: 0.7, filter_type: "high_shelf" },
    ],
  },
  {
    id: "tight_low",
    label: "Tight Low",
    hpf_hz: 38,
    hpf_slope: "18db",
    lpf_hz: 20000,
    lpf_slope: "18db",
    bands: [
      { hz: 85, gain_db: 0.8, q: 0.9, filter_type: "bell" },
      { hz: 260, gain_db: -1.4, q: 1.2, filter_type: "bell" },
      { hz: 1800, gain_db: 0.4, q: 0.8, filter_type: "bell" },
      { hz: 7500, gain_db: 0.6, q: 0.7, filter_type: "high_shelf" },
    ],
  },
  {
    id: "smile",
    label: "Smile",
    hpf_hz: 30,
    hpf_slope: "18db",
    lpf_hz: 20000,
    lpf_slope: "18db",
    bands: [
      { hz: 90, gain_db: 1.6, q: 0.7, filter_type: "low_shelf" },
      { hz: 420, gain_db: -1.0, q: 1.0, filter_type: "bell" },
      { hz: 2000, gain_db: 0, q: 0.8, filter_type: "bell" },
      { hz: 8500, gain_db: 1.6, q: 0.7, filter_type: "high_shelf" },
    ],
  },
];

export interface GatePreset {
  id: string;
  label: string;
  params: Omit<GateParams, "enabled">;
}

export const GATE_PRESETS: readonly GatePreset[] = [
  {
    id: "expand",
    label: "Expand",
    params: { threshold_db: -46, range_db: -6, attack_ms: 4, hold_ms: 35, release_ms: 180 },
  },
  {
    id: "tight",
    label: "Tight",
    params: { threshold_db: -38, range_db: -24, attack_ms: 1, hold_ms: 20, release_ms: 70 },
  },
  {
    id: "vocal_clean",
    label: "Vocal Clean",
    params: { threshold_db: -44, range_db: -14, attack_ms: 4, hold_ms: 60, release_ms: 160 },
  },
  {
    id: "hard_gate",
    label: "Hard Gate",
    params: { threshold_db: -34, range_db: -36, attack_ms: 0.5, hold_ms: 25, release_ms: 90 },
  },
];

export interface CompPreset {
  id: string;
  label: string;
  params: Omit<CompParams, "enabled">;
}

export const COMP_PRESETS: readonly CompPreset[] = [
  {
    id: "leveling",
    label: "Leveling",
    params: {
      threshold_db: -18,
      ratio: 2.5,
      knee_db: 8,
      attack_ms: 15,
      release_ms: 240,
      makeup_db: 1.5,
      peak_clamp: false,
    },
  },
  {
    id: "glue",
    label: "Glue",
    params: {
      threshold_db: -16,
      ratio: 3.5,
      knee_db: 5,
      attack_ms: 20,
      release_ms: 140,
      makeup_db: 1.5,
      peak_clamp: false,
    },
  },
  {
    id: "punch",
    label: "Punch",
    params: {
      threshold_db: -15,
      ratio: 4.5,
      knee_db: 3,
      attack_ms: 30,
      release_ms: 90,
      makeup_db: 2.0,
      peak_clamp: false,
    },
  },
  {
    id: "limit",
    label: "Limit",
    params: {
      threshold_db: -12,
      ratio: 12.0,
      knee_db: 1,
      attack_ms: 2,
      release_ms: 100,
      makeup_db: 1.0,
      peak_clamp: true,
    },
  },
];

export interface TapePreset {
  id: string;
  label: string;
  params: Omit<MasterTapeParams, "enabled">;
}

export const TAPE_PRESETS: readonly TapePreset[] = [
  {
    id: "warm_tape",
    label: "Warm Tape",
    params: { drive: 0.42, tone: -0.15, width: 1.0, mono_bass_hz: 110 },
  },
  {
    id: "silk_air",
    label: "Silk Air",
    params: { drive: 0.25, tone: 0.35, width: 1.12, mono_bass_hz: 100 },
  },
  {
    id: "wide_stage",
    label: "Wide Stage",
    params: { drive: 0.18, tone: 0.1, width: 1.32, mono_bass_hz: 130 },
  },
  {
    id: "tight_mono_low",
    label: "Tight Mono Low",
    params: { drive: 0.2, tone: 0, width: 1.08, mono_bass_hz: 160 },
  },
];

export interface BusCompPreset {
  id: string;
  label: string;
  params: Omit<MasterBusCompParams, "enabled">;
}

export const BUS_COMP_PRESETS: readonly BusCompPreset[] = [
  {
    id: "gentle_glue",
    label: "Gentle Glue",
    params: {
      threshold_db: -10,
      ratio: 2.0,
      attack_ms: 10,
      release_ms: 300,
      makeup_db: 1.0,
      sc_hpf_hz: 80,
      mix: 1.0,
    },
  },
  {
    id: "mix_bus_2_1",
    label: "Mix Bus 2:1",
    params: {
      threshold_db: -14,
      ratio: 2.0,
      attack_ms: 30,
      release_ms: 100,
      makeup_db: 1.5,
      sc_hpf_hz: 90,
      mix: 1.0,
    },
  },
  {
    id: "punch_4_1",
    label: "Punch 4:1",
    params: {
      threshold_db: -14,
      ratio: 4.0,
      attack_ms: 10,
      release_ms: 120,
      makeup_db: 2.0,
      sc_hpf_hz: 110,
      mix: 1.0,
    },
  },
  {
    id: "parallel_crush",
    label: "Parallel Crush",
    params: {
      threshold_db: -22,
      ratio: 8.0,
      attack_ms: 3,
      release_ms: 150,
      makeup_db: 3.5,
      sc_hpf_hz: 100,
      mix: 0.4,
    },
  },
];

export interface MultibandPreset {
  id: string;
  label: string;
  mb_f_low_hz: number;
  mb_f_mid_hz: number;
  mb_f_high_hz: number;
  low_th: number;
  mid_th: number;
  high_mid_th: number;
  high_th: number;
  ratio: number;
}

export const MULTIBAND_PRESETS: readonly MultibandPreset[] = [
  {
    id: "gentle_glue",
    label: "Gentle Glue",
    mb_f_low_hz: 160,
    mb_f_mid_hz: 800,
    mb_f_high_hz: 3500,
    low_th: -8,
    mid_th: -8,
    high_mid_th: -8,
    high_th: -8,
    ratio: 2.5,
  },
  {
    id: "tight_bass",
    label: "Tight Bass",
    mb_f_low_hz: 140,
    mb_f_mid_hz: 700,
    mb_f_high_hz: 3500,
    low_th: -14,
    mid_th: -7,
    high_mid_th: -6,
    high_th: -6,
    ratio: 4.5,
  },
  {
    id: "vocal_focus",
    label: "Vocal Focus",
    mb_f_low_hz: 180,
    mb_f_mid_hz: 900,
    mb_f_high_hz: 4000,
    low_th: -9,
    mid_th: -11,
    high_mid_th: -13,
    high_th: -8,
    ratio: 3.5,
  },
  {
    id: "broadcast",
    label: "Broadcast",
    mb_f_low_hz: 160,
    mb_f_mid_hz: 800,
    mb_f_high_hz: 3200,
    low_th: -14,
    mid_th: -14,
    high_mid_th: -13,
    high_th: -12,
    ratio: 6.0,
  },
];

export interface LimiterPreset {
  id: string;
  label: string;
  ceiling_dbtp: number;
}

export const LIMITER_PRESETS: readonly LimiterPreset[] = [
  { id: "safe", label: "Safe -1,5", ceiling_dbtp: -1.5 },
  { id: "stage", label: "Stage -1,0", ceiling_dbtp: -1.0 },
  { id: "hot", label: "Hot -0,5", ceiling_dbtp: -0.5 },
  { id: "loud", label: "Loud -0,3", ceiling_dbtp: -0.3 },
];

const near = (a: number, b: number, eps = 0.25) => Math.abs(a - b) <= eps;

export function matchEqPreset(eq: EqParams | MasterEqParams, list: readonly EqPreset[]): string | null {
  if (!near(isEqSatActive(eq) ? (eq.sat_drive ?? 0) : 0, 0, 0.01)) return null;
  const effHpf = isEqHpfActive(eq) ? eq.hpf_hz : 20;
  const effLpf = isEqLpfActive(eq) ? eq.lpf_hz : 20000;
  for (const p of list) {
    if (p.id !== "flat" && !eq.enabled) continue;
    if (!near(effHpf, p.hpf_hz, 1.5) || !near(effLpf, p.lpf_hz, 20)) {
      continue;
    }
    if (effHpf > 20.5 && canonicalEqSlope(eq.hpf_slope) !== canonicalEqSlope(p.hpf_slope)) {
      continue;
    }
    if (effLpf < 19900 && canonicalEqSlope(eq.lpf_slope) !== canonicalEqSlope(p.lpf_slope)) {
      continue;
    }
    const ok = p.bands.every((pb, i) => {
      const b = eq.bands[i];
      if (!b) return false;
      return (
        (b.filter_type ?? "bell") === pb.filter_type &&
        near(b.hz, pb.hz, Math.max(2, pb.hz * 0.02)) &&
        near(b.gain_db, pb.gain_db, 0.15) &&
        near(b.q, pb.q, 0.08)
      );
    });
    if (ok) return p.id;
  }
  return null;
}

export function matchGatePreset(gate: GateParams): string | null {
  if (!gate.enabled) return null;
  for (const p of GATE_PRESETS) {
    const pp = p.params;
    if (
      near(gate.threshold_db, pp.threshold_db, 0.3) &&
      near(gate.range_db, pp.range_db, 0.3) &&
      near(gate.attack_ms, pp.attack_ms, 0.3) &&
      near(gate.hold_ms, pp.hold_ms, 1.5) &&
      near(gate.release_ms, pp.release_ms, 3)
    ) {
      return p.id;
    }
  }
  return null;
}

export function matchCompPreset(comp: CompParams): string | null {
  if (!comp.enabled) return null;
  for (const p of COMP_PRESETS) {
    const pp = p.params;
    if (
      near(comp.threshold_db, pp.threshold_db, 0.3) &&
      near(comp.ratio, pp.ratio, 0.2) &&
      near(comp.knee_db, pp.knee_db, 0.3) &&
      near(comp.attack_ms, pp.attack_ms, 0.4) &&
      near(comp.release_ms, pp.release_ms, 4) &&
      near(comp.makeup_db, pp.makeup_db, 0.2) &&
      comp.peak_clamp === pp.peak_clamp
    ) {
      return p.id;
    }
  }
  return null;
}

export function matchTapePreset(cfg: MasterChainSettings): string | null {
  const t = cfg.tape;
  if (!t || !t.enabled) return null;
  const mbOn = isTapeMonoBassEnabled(t);
  const effMonoBass = mbOn ? t.mono_bass_hz : 20;
  for (const p of TAPE_PRESETS) {
    const pp = p.params;
    if (pp.mono_bass_hz > 20.5 && !mbOn) continue;
    if (
      near(t.drive, pp.drive, 0.04) &&
      near(t.tone, pp.tone, 0.05) &&
      near(t.width, pp.width, 0.04) &&
      near(effMonoBass, pp.mono_bass_hz, 5)
    ) {
      return p.id;
    }
  }
  return null;
}

export function matchBusCompPreset(cfg: MasterChainSettings): string | null {
  const b = cfg.bus_comp;
  if (!b || !b.enabled) return null;
  const scOn = isBusCompScHpfEnabled(b);
  const effScHpf = scOn ? b.sc_hpf_hz : 20;
  for (const p of BUS_COMP_PRESETS) {
    const pp = p.params;
    if (pp.sc_hpf_hz > 20.5 && !scOn) continue;
    if (
      near(b.threshold_db, pp.threshold_db, 0.3) &&
      near(b.ratio, pp.ratio, 0.2) &&
      near(b.attack_ms, pp.attack_ms, 0.5) &&
      near(b.release_ms, pp.release_ms, 8) &&
      near(b.makeup_db, pp.makeup_db, 0.2) &&
      near(effScHpf, pp.sc_hpf_hz, 5) &&
      near(b.mix, pp.mix, 0.03)
    ) {
      return p.id;
    }
  }
  return null;
}

export function matchMultibandPreset(cfg: MasterChainSettings): string | null {
  if (!cfg.mb_enabled) return null;
  const hmid = cfg.band_high_mid ?? cfg.band_mid;
  for (const p of MULTIBAND_PRESETS) {
    if (
      near(cfg.mb_f_low_hz, p.mb_f_low_hz, 4) &&
      near(cfg.mb_f_mid_hz ?? 800, p.mb_f_mid_hz, 10) &&
      near(cfg.mb_f_high_hz, p.mb_f_high_hz, 20) &&
      near(cfg.band_low.threshold_db, p.low_th, 0.3) &&
      near(cfg.band_mid.threshold_db, p.mid_th, 0.3) &&
      near(hmid.threshold_db, p.high_mid_th, 0.3) &&
      near(cfg.band_high.threshold_db, p.high_th, 0.3) &&
      near(cfg.band_low.ratio, p.ratio, 0.2) &&
      near(cfg.band_mid.ratio, p.ratio, 0.2) &&
      near(hmid.ratio, p.ratio, 0.2) &&
      near(cfg.band_high.ratio, p.ratio, 0.2)
    ) {
      return p.id;
    }
  }
  return null;
}

export function matchLimiterPreset(cfg: MasterChainSettings): string | null {
  for (const p of LIMITER_PRESETS) {
    if (near(cfg.limiter_ceiling_dbtp, p.ceiling_dbtp, 0.05)) return p.id;
  }
  return null;
}

export function applyTrackEqPreset(cfg: TrackDspSettings, preset: EqPreset): TrackDspSettings {
  const isFlat = preset.id === "flat";
  const next: TrackDspSettings = {
    ...cfg,
    enabled: isFlat ? cfg.enabled : true,
    eq: {
      enabled: !isFlat,
      hpf_enabled: preset.hpf_hz > 20.5,
      hpf_hz: preset.hpf_hz,
      hpf_slope: canonicalEqSlope(preset.hpf_slope),
      lpf_enabled: preset.lpf_hz < 19900,
      lpf_hz: preset.lpf_hz,
      lpf_slope: canonicalEqSlope(preset.lpf_slope),
      sat_enabled: isFlat ? false : isEqSatEnabled(cfg.eq),
      sat_drive: isFlat ? 0 : (cfg.eq.sat_drive ?? 0),
      sat_mode: cfg.eq.sat_mode ?? "transistor",
      auto_makeup: cfg.eq.auto_makeup ?? true,
      bands: preset.bands.map((b, i) => ({
        hz: Math.max(EQ_BAND_META[i].minHz, Math.min(EQ_BAND_META[i].maxHz, b.hz)),
        gain_db: b.gain_db,
        q: b.q,
        filter_type: b.filter_type,
      })),
    },
  };
  next.customized = (["polish", "eq", "gate", "comp"] as const).some((s) =>
    isTrackSectionCustomized(next, s)
  );
  return next;
}

export function applyMasterEqPreset(
  cfg: MasterChainSettings,
  preset: EqPreset
): MasterChainSettings {
  const isFlat = preset.id === "flat";
  const next: MasterChainSettings = {
    ...cfg,
    enabled: isFlat ? cfg.enabled : true,
    limiter_enabled: isFlat ? cfg.limiter_enabled : true,
    eq: {
      enabled: !isFlat,
      hpf_enabled: preset.hpf_hz > 20.5,
      hpf_hz: preset.hpf_hz,
      hpf_slope: canonicalEqSlope(preset.hpf_slope),
      lpf_enabled: preset.lpf_hz < 19900,
      lpf_hz: preset.lpf_hz,
      lpf_slope: canonicalEqSlope(preset.lpf_slope),
      sat_enabled: isFlat ? false : isEqSatEnabled(cfg.eq),
      sat_drive: isFlat ? 0 : (cfg.eq.sat_drive ?? 0),
      sat_mode: cfg.eq.sat_mode ?? "tube",
      auto_makeup: cfg.eq.auto_makeup ?? true,
      bands: preset.bands.map((b, i) => ({
        hz: Math.max(EQ_BAND_META[i].minHz, Math.min(EQ_BAND_META[i].maxHz, b.hz)),
        gain_db: Math.max(-18, Math.min(18, b.gain_db)),
        q: b.q,
        filter_type: b.filter_type,
      })),
    },
  };
  next.customized = (["tape", "eq", "buscomp", "multiband", "limiter"] as const).some((s) =>
    isMasterSectionCustomized(next, s)
  );
  return next;
}

export function applyGatePreset(cfg: TrackDspSettings, preset: GatePreset): TrackDspSettings {
  const next: TrackDspSettings = {
    ...cfg,
    enabled: true,
    gate: { enabled: true, ...preset.params },
  };
  next.customized = (["polish", "eq", "gate", "comp"] as const).some((s) =>
    isTrackSectionCustomized(next, s)
  );
  return next;
}

export function applyCompPreset(cfg: TrackDspSettings, preset: CompPreset): TrackDspSettings {
  const next: TrackDspSettings = {
    ...cfg,
    enabled: true,
    comp: { enabled: true, auto_makeup: cfg.comp.auto_makeup ?? true, ...preset.params },
  };
  next.customized = (["polish", "eq", "gate", "comp"] as const).some((s) =>
    isTrackSectionCustomized(next, s)
  );
  return next;
}

export function applyMultibandPreset(
  cfg: MasterChainSettings,
  preset: MultibandPreset
): MasterChainSettings {
  const next: MasterChainSettings = {
    ...cfg,
    enabled: true,
    limiter_enabled: true,
    mb_enabled: true,
    mb_auto_makeup: cfg.mb_auto_makeup ?? true,
    mb_f_low_hz: preset.mb_f_low_hz,
    mb_f_mid_hz: preset.mb_f_mid_hz,
    mb_f_high_hz: preset.mb_f_high_hz,
    band_low: { ...cfg.band_low, threshold_db: preset.low_th, ratio: preset.ratio },
    band_mid: { ...cfg.band_mid, threshold_db: preset.mid_th, ratio: preset.ratio },
    band_high_mid: { ...(cfg.band_high_mid ?? cfg.band_mid), threshold_db: preset.high_mid_th, ratio: preset.ratio },
    band_high: { ...cfg.band_high, threshold_db: preset.high_th, ratio: preset.ratio },
  };
  next.customized = (["tape", "eq", "buscomp", "multiband", "limiter"] as const).some((s) =>
    isMasterSectionCustomized(next, s)
  );
  return next;
}

export function applyTapePreset(
  cfg: MasterChainSettings,
  preset: TapePreset
): MasterChainSettings {
  const next: MasterChainSettings = {
    ...cfg,
    enabled: true,
    limiter_enabled: true,
    tape: {
      enabled: true,
      auto_makeup: cfg.tape?.auto_makeup ?? true,
      mono_bass_enabled: preset.params.mono_bass_hz > 20.5,
      ...preset.params,
    },
  };
  next.customized = (["tape", "eq", "buscomp", "multiband", "limiter"] as const).some((s) =>
    isMasterSectionCustomized(next, s)
  );
  return next;
}

export function applyBusCompPreset(
  cfg: MasterChainSettings,
  preset: BusCompPreset
): MasterChainSettings {
  const next: MasterChainSettings = {
    ...cfg,
    enabled: true,
    limiter_enabled: true,
    bus_comp: {
      enabled: true,
      auto_makeup: cfg.bus_comp?.auto_makeup ?? true,
      sc_hpf_enabled: preset.params.sc_hpf_hz > 20.5,
      ...preset.params,
    },
  };
  next.customized = (["tape", "eq", "buscomp", "multiband", "limiter"] as const).some((s) =>
    isMasterSectionCustomized(next, s)
  );
  return next;
}

export function applyLimiterPreset(
  cfg: MasterChainSettings,
  preset: LimiterPreset
): MasterChainSettings {
  return {
    ...cfg,
    enabled: true,
    limiter_enabled: true,
    limiter_ceiling_dbtp: preset.ceiling_dbtp,
  };
}
