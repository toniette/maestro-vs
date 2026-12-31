import {
  EASY_TO_PRO_MACROS,
  MASTER_IDX,
  MASTER_PARAM_COUNT,
  STEM_POLISH_CURVES,
  STEM_TYPE_TO_INDEX,
  STRIP_IDX,
  STRIP_PARAM_COUNT,
  type DspStemType,
} from "../generated/dspContract";
import type {
  EqBandFilterType,
  EqBandSettings,
  EqFilterSlope,
  EqParams,
  EqSatMode,
  MasterChainSettings,
  MasterEqParams,
  MasterInsertId,
  TrackDspSettings,
  TrackInsertId,
} from "../types";

export const MUSICAL_DSP_TRACK_IDS: readonly DspStemType[] = [
  "drums",
  "bass",
  "guitar",
  "piano",
  "vocals",
  "other",
  "music",
];

export const DEFAULT_TRACK_INSERT_ORDER: readonly TrackInsertId[] = [
  "polish",
  "eq",
  "gate",
  "comp",
];

export const DEFAULT_MASTER_ORDER: readonly MasterInsertId[] = [
  "tape",
  "eq",
  "buscomp",
  "multiband",
];

export const MASTER_INSERT_TO_INDEX: Record<MasterInsertId, number> = {
  tape: 0,
  eq: 1,
  buscomp: 2,
  multiband: 3,
};

export const EQ_BAND_META = [
  {
    key: "b1",
    label: "Low",
    hz: 100,
    q: 0.7,
    minHz: 20,
    maxHz: 400,
    accent: "ssl-brown" as const,
    color: "#7a4224",
    bandClass: "band-low",
  },
  {
    key: "b2",
    label: "Low-Mid",
    hz: 400,
    q: 0.8,
    minHz: 120,
    maxHz: 1200,
    accent: "ssl-blue" as const,
    color: "#1f6eb5",
    bandClass: "band-low-mid",
  },
  {
    key: "b3",
    label: "High-Mid",
    hz: 1800,
    q: 0.8,
    minHz: 600,
    maxHz: 6000,
    accent: "ssl-green" as const,
    color: "#248548",
    bandClass: "band-high-mid",
  },
  {
    key: "b4",
    label: "High",
    hz: 6500,
    q: 0.7,
    minHz: 2000,
    maxHz: 16000,
    accent: "ssl-red" as const,
    color: "#c4322a",
    bandClass: "band-high",
  },
] as const;

export const EQ_SLOPE_OPTIONS: readonly { value: EqFilterSlope; label: string }[] = [
  { value: "6db", label: "6 dB/oct" },
  { value: "12db", label: "12 dB/oct" },
  { value: "18db", label: "18 dB/oct" },
  { value: "24db", label: "24 dB/oct" },
];

export const EQ_SLOPE_TO_INDEX: Record<EqFilterSlope, number> = {
  "6db": 0,
  "12db": 1,
  lr12: 2,
  "18db": 3,
  "24db": 4,
  lr24: 5,
};

export const EQ_BAND_TYPE_OPTIONS: readonly { value: EqBandFilterType; label: string }[] = [
  { value: "bell", label: "Bell" },
  { value: "low_shelf", label: "Low Shelf" },
  { value: "high_shelf", label: "High Shelf" },
  { value: "notch", label: "Notch" },
];

export const EQ_BAND_TYPE_TO_INDEX: Record<EqBandFilterType, number> = {
  bell: 0,
  low_shelf: 1,
  high_shelf: 2,
  notch: 3,
};

export const EQ_SAT_MODE_TO_INDEX: Record<EqSatMode, number> = {
  tube: 0,
  transistor: 1,
};

function normalizeEqSatMode(raw: unknown, fallback: EqSatMode): EqSatMode {
  if (raw === "tube" || raw === "transistor") return raw;
  return fallback;
}

function normalizeEqSlope(raw: unknown): EqFilterSlope {
  if (
    raw === "6db" ||
    raw === "12db" ||
    raw === "lr12" ||
    raw === "18db" ||
    raw === "24db" ||
    raw === "lr24"
  ) {
    return raw;
  }
  return "12db";
}

function normalizeEqBandType(raw: unknown): EqBandFilterType {
  if (raw === "bell" || raw === "low_shelf" || raw === "high_shelf" || raw === "notch") {
    return raw;
  }
  return "bell";
}

export const TRACK_INSERT_TO_INDEX: Record<TrackInsertId, number> = {
  polish: 0,
  eq: 1,
  gate: 2,
  comp: 3,
};

export type MasterSectionId = "tape" | "eq" | "buscomp" | "multiband" | "limiter";

const clamp = (v: number, lo: number, hi: number): number =>
  Math.max(lo, Math.min(hi, Number.isFinite(v) ? v : lo));

const lerp = (a: number, b: number, t: number): number =>
  a + (b - a) * Math.max(0, Math.min(1, t));

export function isMusicalDspTrack(trackId: string): trackId is DspStemType {
  return (MUSICAL_DSP_TRACK_IDS as readonly string[]).includes(trackId);
}

export function getDefaultPolishTuneHz(stemId: string): number {
  const key = isMusicalDspTrack(stemId) ? stemId : "music";
  return STEM_POLISH_CURVES[key].presence_hz;
}

export function createDefaultEqBands(): EqBandSettings[] {
  return EQ_BAND_META.map((m) => ({ hz: m.hz, gain_db: 0, q: m.q, filter_type: "bell" }));
}

export function createDefaultTrackEq(): EqParams {
  return {
    enabled: false,
    hpf_hz: 20,
    hpf_slope: "18db",
    lpf_hz: 20000,
    lpf_slope: "18db",
    sat_drive: 0,
    sat_mode: "transistor",
    auto_makeup: true,
    bands: createDefaultEqBands(),
  };
}

export function createDefaultMasterEq(): MasterEqParams {
  return {
    enabled: false,
    hpf_hz: 20,
    hpf_slope: "18db",
    lpf_hz: 20000,
    lpf_slope: "18db",
    sat_drive: 0,
    sat_mode: "tube",
    auto_makeup: true,
    bands: createDefaultEqBands(),
  };
}

export function createDefaultTrackDsp(): TrackDspSettings {
  return {
    enabled: false,
    customized: false,
    insert_order: [...DEFAULT_TRACK_INSERT_ORDER],
    polish: {
      enabled: false,
      amount: 0,
      tune_hz: 0,
      body: 0,
      punch: 0,
      de_harsh: 0,
      reverb_send_override: 0,
      auto_makeup: true,
    },
    eq: createDefaultTrackEq(),
    gate: {
      enabled: false,
      threshold_db: -48,
      range_db: -12,
      attack_ms: 3,
      hold_ms: 40,
      release_ms: 120,
    },
    comp: {
      enabled: false,
      threshold_db: -16,
      ratio: 3,
      knee_db: 4,
      attack_ms: 10,
      release_ms: 120,
      makeup_db: 0,
      peak_clamp: false,
      auto_makeup: true,
    },
  };
}

export function createDefaultMasterChain(): MasterChainSettings {
  return {
    enabled: false,
    customized: false,
    master_order: [...DEFAULT_MASTER_ORDER],
    tape: {
      enabled: false,
      drive: 0.25,
      tone: 0,
      width: 1.0,
      mono_bass_hz: 120,
      auto_makeup: true,
    },
    eq: createDefaultMasterEq(),
    bus_comp: {
      enabled: false,
      threshold_db: -12,
      ratio: 2.0,
      attack_ms: 10,
      release_ms: 300,
      makeup_db: 0,
      sc_hpf_hz: 80,
      mix: 1.0,
      auto_makeup: true,
    },
    mb_enabled: false,
    mb_auto_makeup: true,
    mb_f_low_hz: 200,
    mb_f_high_hz: 2500,
    band_low: { threshold_db: -6, ratio: 4, attack_ms: 12, release_ms: 140, makeup_db: 0 },
    band_mid: { threshold_db: -6, ratio: 4, attack_ms: 8, release_ms: 110, makeup_db: 0 },
    band_high: { threshold_db: -6, ratio: 4, attack_ms: 4, release_ms: 80, makeup_db: 0 },
    limiter_enabled: true,
    limiter_ceiling_dbtp: -1.0,
    max_boost_db: 6.0,
  };
}

export function normalizeTrackInsertOrder(raw: unknown): TrackInsertId[] {
  if (!Array.isArray(raw) || raw.length !== 4) {
    return [...DEFAULT_TRACK_INSERT_ORDER];
  }
  const seen = new Set<string>();
  const valid: TrackInsertId[] = [];
  for (const item of raw) {
    if (
      (item === "polish" || item === "eq" || item === "gate" || item === "comp") &&
      !seen.has(item)
    ) {
      seen.add(item);
      valid.push(item);
    }
  }
  return valid.length === 4 ? valid : [...DEFAULT_TRACK_INSERT_ORDER];
}

export function normalizeMasterOrder(raw: unknown): MasterInsertId[] {
  if (Array.isArray(raw) && raw.length === 2) {
    if (raw[0] === "eq" && raw[1] === "multiband") {
      return ["tape", "eq", "buscomp", "multiband"];
    }
    if (raw[0] === "multiband" && raw[1] === "eq") {
      return ["tape", "multiband", "buscomp", "eq"];
    }
  }
  if (!Array.isArray(raw) || raw.length !== 4) {
    return [...DEFAULT_MASTER_ORDER];
  }
  const seen = new Set<string>();
  const valid: MasterInsertId[] = [];
  for (const item of raw) {
    if (
      (item === "tape" || item === "eq" || item === "buscomp" || item === "multiband") &&
      !seen.has(item)
    ) {
      seen.add(item);
      valid.push(item);
    }
  }
  return valid.length === 4 ? valid : [...DEFAULT_MASTER_ORDER];
}

export function normalizeEqSettings(
  raw: unknown,
  maxGainDb = 18,
  defaultSatMode: EqSatMode = "transistor"
): EqParams {
  const def = createDefaultTrackEq();
  if (!raw || typeof raw !== "object") return { ...def, sat_mode: defaultSatMode };
  const r = raw as Record<string, unknown>;
  const autoMakeup = r.auto_makeup === undefined ? true : Boolean(r.auto_makeup);
  if (Array.isArray(r.bands) && r.bands.length === 4) {
    const bands: EqBandSettings[] = EQ_BAND_META.map((meta, i) => {
      const b = (r.bands as unknown[])[i];
      if (!b || typeof b !== "object") {
        return { hz: meta.hz, gain_db: 0, q: meta.q, filter_type: "bell" };
      }
      const bo = b as Record<string, unknown>;
      return {
        hz: clamp(Number(bo.hz ?? meta.hz), meta.minHz, meta.maxHz),
        gain_db: clamp(Number(bo.gain_db ?? 0), -maxGainDb, maxGainDb),
        q: clamp(Number(bo.q ?? meta.q), 0.4, 6.0),
        filter_type: normalizeEqBandType(bo.filter_type),
      };
    });
    return {
      enabled: Boolean(r.enabled),
      hpf_hz: clamp(Number(r.hpf_hz ?? 20), 20, 400),
      hpf_slope: "18db",
      lpf_hz: clamp(Number(r.lpf_hz ?? 20000), 1500, 20000),
      lpf_slope: "18db",
      sat_drive: clamp(Number(r.sat_drive ?? 0), 0, 1),
      sat_mode: normalizeEqSatMode(r.sat_mode, defaultSatMode),
      auto_makeup: autoMakeup,
      bands,
    };
  }
  // Lossless legacy migration from { hpf_hz, low_db, mid_hz, mid_db, mid_q, high_db }
  const bands = createDefaultEqBands();
  if (r.low_db !== undefined) bands[0].gain_db = clamp(Number(r.low_db), -maxGainDb, maxGainDb);
  if (r.high_db !== undefined) bands[3].gain_db = clamp(Number(r.high_db), -maxGainDb, maxGainDb);
  if (r.mid_hz !== undefined || r.mid_db !== undefined || r.mid_q !== undefined) {
    const midHz = Number(r.mid_hz ?? 1000);
    const midDb = clamp(Number(r.mid_db ?? 0), -maxGainDb, maxGainDb);
    const midQ = clamp(Number(r.mid_q ?? 1.0), 0.4, 6.0);
    if (midHz < 1000) {
      bands[1] = { hz: clamp(midHz, 120, 1200), gain_db: midDb, q: midQ, filter_type: "bell" };
    } else {
      bands[2] = { hz: clamp(midHz, 600, 6000), gain_db: midDb, q: midQ, filter_type: "bell" };
    }
  }
  return {
    enabled: Boolean(r.enabled),
    hpf_hz: clamp(Number(r.hpf_hz ?? 20), 20, 400),
    hpf_slope: "18db",
    lpf_hz: clamp(Number(r.lpf_hz ?? 20000), 1500, 20000),
    lpf_slope: "18db",
    sat_drive: clamp(Number(r.sat_drive ?? 0), 0, 1),
    sat_mode: normalizeEqSatMode(r.sat_mode, defaultSatMode),
    auto_makeup: autoMakeup,
    bands,
  };
}

export function normalizeMasterEqSettings(raw: unknown): MasterEqParams {
  const def = createDefaultMasterEq();
  if (!raw || typeof raw !== "object") return def;
  const r = raw as Record<string, unknown>;
  if (Array.isArray(r.bands) && r.bands.length === 4) {
    return normalizeEqSettings(r, 18, "tube");
  }
  // Lossless legacy migration from { low_cut_hz, tilt_db, low_db, high_db }
  const tilt = Number(r.tilt_db ?? 0);
  const lowDb = Number(r.low_db ?? 0);
  const highDb = Number(r.high_db ?? 0);
  const bands = createDefaultEqBands();
  bands[0].gain_db = clamp(lowDb - 0.5 * tilt, -18, 18);
  bands[3].gain_db = clamp(highDb + 0.5 * tilt, -18, 18);
  return {
    enabled: Boolean(r.enabled),
    hpf_hz: clamp(Number(r.low_cut_hz ?? r.hpf_hz ?? 20), 20, 400),
    hpf_slope: "18db",
    lpf_hz: clamp(Number(r.lpf_hz ?? 20000), 1500, 20000),
    lpf_slope: "18db",
    sat_drive: clamp(Number(r.sat_drive ?? 0), 0, 1),
    sat_mode: normalizeEqSatMode(r.sat_mode, "tube"),
    auto_makeup: r.auto_makeup === undefined ? true : Boolean(r.auto_makeup),
    bands,
  };
}

export function normalizeTrackDsp(raw?: TrackDspSettings | null): TrackDspSettings {
  const def = createDefaultTrackDsp();
  if (!raw || typeof raw !== "object") return def;
  const rawPol = raw.polish ?? def.polish;
  const ov = Number(rawPol.reverb_send_override ?? 0);
  const rawTune = Number(rawPol.tune_hz ?? 0);
  const tuneHz = rawTune >= 800 ? clamp(rawTune, 1000, 8000) : 0;
  const rawComp = raw.comp ?? def.comp;
  return {
    enabled: Boolean(raw.enabled),
    customized: Boolean(raw.customized),
    insert_order: normalizeTrackInsertOrder(raw.insert_order),
    polish: {
      ...def.polish,
      ...rawPol,
      tune_hz: tuneHz,
      body: clamp(Number(rawPol.body ?? 0), 0, 1),
      punch: clamp(Number(rawPol.punch ?? 0), -1, 1),
      de_harsh: clamp(Number(rawPol.de_harsh ?? 0), 0, 1),
      reverb_send_override: ov < 0 ? 0 : clamp(ov, 0, 0.5),
      auto_makeup: rawPol.auto_makeup === undefined ? true : Boolean(rawPol.auto_makeup),
    },
    eq: normalizeEqSettings(raw.eq, 18, "transistor"),
    gate: { ...def.gate, ...(raw.gate ?? {}) },
    comp: {
      ...def.comp,
      ...rawComp,
      auto_makeup: rawComp.auto_makeup === undefined ? true : Boolean(rawComp.auto_makeup),
    },
  };
}

export function normalizeMasterChain(raw?: MasterChainSettings | null): MasterChainSettings {
  const def = createDefaultMasterChain();
  if (!raw || typeof raw !== "object") return def;
  const enabled = Boolean(raw.enabled);
  const fl = clamp(Number(raw.mb_f_low_hz ?? def.mb_f_low_hz), 60, 800);
  const fh = Math.max(fl * 2, clamp(Number(raw.mb_f_high_hz ?? def.mb_f_high_hz), 1000, 12000));
  const rawTape = raw.tape ?? def.tape!;
  const rawBus = raw.bus_comp ?? def.bus_comp!;
  return {
    enabled,
    customized: Boolean(raw.customized),
    master_order: normalizeMasterOrder(raw.master_order),
    tape: {
      enabled: Boolean(rawTape.enabled),
      drive: clamp(Number(rawTape.drive ?? def.tape!.drive), 0, 1),
      tone: clamp(Number(rawTape.tone ?? def.tape!.tone), -1, 1),
      width: clamp(Number(rawTape.width ?? def.tape!.width), 0, 2),
      mono_bass_hz: clamp(Number(rawTape.mono_bass_hz ?? def.tape!.mono_bass_hz), 20, 250),
      auto_makeup: rawTape.auto_makeup === undefined ? true : Boolean(rawTape.auto_makeup),
    },
    eq: normalizeMasterEqSettings(raw.eq),
    bus_comp: {
      enabled: Boolean(rawBus.enabled),
      threshold_db: clamp(Number(rawBus.threshold_db ?? def.bus_comp!.threshold_db), -30, 0),
      ratio: clamp(Number(rawBus.ratio ?? def.bus_comp!.ratio), 1.5, 10),
      attack_ms: clamp(Number(rawBus.attack_ms ?? def.bus_comp!.attack_ms), 0.1, 30),
      release_ms: clamp(Number(rawBus.release_ms ?? def.bus_comp!.release_ms), 50, 1200),
      makeup_db: clamp(Number(rawBus.makeup_db ?? def.bus_comp!.makeup_db), -6, 12),
      sc_hpf_hz: clamp(Number(rawBus.sc_hpf_hz ?? def.bus_comp!.sc_hpf_hz), 20, 250),
      mix: clamp(Number(rawBus.mix ?? def.bus_comp!.mix), 0, 1),
      auto_makeup: rawBus.auto_makeup === undefined ? true : Boolean(rawBus.auto_makeup),
    },
    mb_enabled: Boolean(raw.mb_enabled),
    mb_auto_makeup: raw.mb_auto_makeup === undefined ? true : Boolean(raw.mb_auto_makeup),
    mb_f_low_hz: fl,
    mb_f_high_hz: fh,
    band_low: { ...def.band_low, ...(raw.band_low ?? {}) },
    band_mid: { ...def.band_mid, ...(raw.band_mid ?? {}) },
    band_high: { ...def.band_high, ...(raw.band_high ?? {}) },
    // Decision 2: pinned limiter is always enabled whenever Master is enabled
    limiter_enabled: enabled ? true : Boolean(raw.limiter_enabled ?? true),
    limiter_ceiling_dbtp: clamp(Number(raw.limiter_ceiling_dbtp ?? -1.0), -6.0, -0.1),
    max_boost_db: clamp(Number(raw.max_boost_db ?? 6.0), 0.0, 9.0),
  };
}

export function isTrackDspActive(cfg?: TrackDspSettings | null): boolean {
  if (!cfg || !cfg.enabled) return false;
  return Boolean(
    (cfg.polish.enabled &&
      (cfg.polish.amount > 1e-4 ||
        (cfg.polish.body ?? 0) > 1e-4 ||
        Math.abs(cfg.polish.punch ?? 0) > 1e-4 ||
        (cfg.polish.de_harsh ?? 0) > 1e-4 ||
        (cfg.polish.reverb_send_override ?? 0) > 1e-4)) ||
      cfg.eq.enabled ||
      cfg.gate.enabled ||
      cfg.comp.enabled
  );
}

export function computeTrackReverbSendLinear(
  cfg: TrackDspSettings | undefined | null,
  _stemId: string
): number {
  if (!cfg || !cfg.enabled || !cfg.polish.enabled) {
    return 0;
  }
  const ov = cfg.polish.reverb_send_override ?? 0;
  return ov <= 0 ? 0 : Math.min(0.5, ov);
}

export function trackDspToFloat64Array(
  cfg: TrackDspSettings | undefined | null,
  stemId: string
): Float64Array {
  const c = normalizeTrackDsp(cfg);
  const out = new Float64Array(STRIP_PARAM_COUNT);
  const key = isMusicalDspTrack(stemId) ? stemId : "music";
  out[STRIP_IDX.ENABLED] = c.enabled ? 1 : 0;
  out[STRIP_IDX.STEM_TYPE] = STEM_TYPE_TO_INDEX[key];
  out[STRIP_IDX.POLISH_ENABLED] = c.polish.enabled ? 1 : 0;
  out[STRIP_IDX.POLISH_AMOUNT] = c.polish.amount;
  out[STRIP_IDX.EQ_ENABLED] = c.eq.enabled ? 1 : 0;
  out[STRIP_IDX.EQ_HPF_HZ] = c.eq.hpf_hz;
  out[STRIP_IDX.EQ_HPF_SLOPE] = EQ_SLOPE_TO_INDEX["18db"];
  out[STRIP_IDX.EQ_LPF_HZ] = c.eq.lpf_hz;
  out[STRIP_IDX.EQ_LPF_SLOPE] = EQ_SLOPE_TO_INDEX["18db"];
  out[STRIP_IDX.EQ_SAT_DRIVE] = clamp(Number(c.eq.sat_drive ?? 0), 0, 1);
  out[STRIP_IDX.EQ_SAT_MODE] = EQ_SAT_MODE_TO_INDEX[normalizeEqSatMode(c.eq.sat_mode, "transistor")];
  c.eq.bands.forEach((b, i) => {
    const n = (i + 1) as 1 | 2 | 3 | 4;
    out[STRIP_IDX[`EQ_B${n}_HZ`]] = b.hz;
    out[STRIP_IDX[`EQ_B${n}_DB`]] = b.gain_db;
    out[STRIP_IDX[`EQ_B${n}_Q`]] = b.q;
    out[STRIP_IDX[`EQ_B${n}_TYPE`]] = EQ_BAND_TYPE_TO_INDEX[normalizeEqBandType(b.filter_type)];
  });
  out[STRIP_IDX.GATE_ENABLED] = c.gate.enabled ? 1 : 0;
  out[STRIP_IDX.GATE_THRESHOLD_DB] = c.gate.threshold_db;
  out[STRIP_IDX.GATE_RANGE_DB] = c.gate.range_db;
  out[STRIP_IDX.GATE_ATTACK_MS] = c.gate.attack_ms;
  out[STRIP_IDX.GATE_HOLD_MS] = c.gate.hold_ms;
  out[STRIP_IDX.GATE_RELEASE_MS] = c.gate.release_ms;
  out[STRIP_IDX.COMP_ENABLED] = c.comp.enabled ? 1 : 0;
  out[STRIP_IDX.COMP_THRESHOLD_DB] = c.comp.threshold_db;
  out[STRIP_IDX.COMP_RATIO] = c.comp.ratio;
  out[STRIP_IDX.COMP_KNEE_DB] = c.comp.knee_db;
  out[STRIP_IDX.COMP_ATTACK_MS] = c.comp.attack_ms;
  out[STRIP_IDX.COMP_RELEASE_MS] = c.comp.release_ms;
  out[STRIP_IDX.COMP_MAKEUP_DB] = c.comp.makeup_db;
  out[STRIP_IDX.COMP_PEAK_CLAMP] = c.comp.peak_clamp ? 1 : 0;
  out[STRIP_IDX.POLISH_REVERB_SEND_OVERRIDE] = clamp(c.polish.reverb_send_override ?? 0, 0, 0.5);
  out[STRIP_IDX.POLISH_AUTO_MAKEUP] = c.polish.auto_makeup !== false ? 1 : 0;
  out[STRIP_IDX.POLISH_BODY] = clamp(Number(c.polish.body ?? 0), 0, 1);
  out[STRIP_IDX.POLISH_PUNCH] = clamp(Number(c.polish.punch ?? 0), -1, 1);
  out[STRIP_IDX.POLISH_DEHARSH] = clamp(Number(c.polish.de_harsh ?? 0), 0, 1);
  out[STRIP_IDX.POLISH_TUNE_HZ] =
    c.polish.tune_hz && c.polish.tune_hz >= 800 ? clamp(c.polish.tune_hz, 1000, 8000) : 0;
  out[STRIP_IDX.EQ_AUTO_MAKEUP] = c.eq.auto_makeup !== false ? 1 : 0;
  out[STRIP_IDX.COMP_AUTO_MAKEUP] = c.comp.auto_makeup !== false ? 1 : 0;
  const order = normalizeTrackInsertOrder(c.insert_order);
  out[STRIP_IDX.ORDER_SLOT_0] = TRACK_INSERT_TO_INDEX[order[0]];
  out[STRIP_IDX.ORDER_SLOT_1] = TRACK_INSERT_TO_INDEX[order[1]];
  out[STRIP_IDX.ORDER_SLOT_2] = TRACK_INSERT_TO_INDEX[order[2]];
  out[STRIP_IDX.ORDER_SLOT_3] = TRACK_INSERT_TO_INDEX[order[3]];
  return out;
}

export function masterChainToFloat64Array(
  cfg: MasterChainSettings | undefined | null
): Float64Array {
  const c = normalizeMasterChain(cfg);
  const out = new Float64Array(MASTER_PARAM_COUNT);
  out[MASTER_IDX.ENABLED] = c.enabled ? 1 : 0;
  out[MASTER_IDX.EQ_ENABLED] = c.eq.enabled ? 1 : 0;
  out[MASTER_IDX.EQ_HPF_HZ] = c.eq.hpf_hz;
  out[MASTER_IDX.EQ_HPF_SLOPE] = EQ_SLOPE_TO_INDEX["18db"];
  out[MASTER_IDX.EQ_LPF_HZ] = c.eq.lpf_hz;
  out[MASTER_IDX.EQ_LPF_SLOPE] = EQ_SLOPE_TO_INDEX["18db"];
  out[MASTER_IDX.EQ_SAT_DRIVE] = clamp(Number(c.eq.sat_drive ?? 0), 0, 1);
  out[MASTER_IDX.EQ_SAT_MODE] = EQ_SAT_MODE_TO_INDEX[normalizeEqSatMode(c.eq.sat_mode, "tube")];
  c.eq.bands.forEach((b, i) => {
    const n = (i + 1) as 1 | 2 | 3 | 4;
    out[MASTER_IDX[`EQ_B${n}_HZ`]] = b.hz;
    out[MASTER_IDX[`EQ_B${n}_DB`]] = b.gain_db;
    out[MASTER_IDX[`EQ_B${n}_Q`]] = b.q;
    out[MASTER_IDX[`EQ_B${n}_TYPE`]] = EQ_BAND_TYPE_TO_INDEX[normalizeEqBandType(b.filter_type)];
  });
  out[MASTER_IDX.MB_ENABLED] = c.mb_enabled ? 1 : 0;
  out[MASTER_IDX.MB_F_LOW_HZ] = c.mb_f_low_hz;
  out[MASTER_IDX.MB_F_HIGH_HZ] = Math.max(c.mb_f_high_hz, c.mb_f_low_hz * 2);
  out[MASTER_IDX.BAND_LOW_THRESHOLD_DB] = c.band_low.threshold_db;
  out[MASTER_IDX.BAND_LOW_RATIO] = c.band_low.ratio;
  out[MASTER_IDX.BAND_LOW_ATTACK_MS] = c.band_low.attack_ms;
  out[MASTER_IDX.BAND_LOW_RELEASE_MS] = c.band_low.release_ms;
  out[MASTER_IDX.BAND_LOW_MAKEUP_DB] = c.band_low.makeup_db;
  out[MASTER_IDX.BAND_MID_THRESHOLD_DB] = c.band_mid.threshold_db;
  out[MASTER_IDX.BAND_MID_RATIO] = c.band_mid.ratio;
  out[MASTER_IDX.BAND_MID_ATTACK_MS] = c.band_mid.attack_ms;
  out[MASTER_IDX.BAND_MID_RELEASE_MS] = c.band_mid.release_ms;
  out[MASTER_IDX.BAND_MID_MAKEUP_DB] = c.band_mid.makeup_db;
  out[MASTER_IDX.BAND_HIGH_THRESHOLD_DB] = c.band_high.threshold_db;
  out[MASTER_IDX.BAND_HIGH_RATIO] = c.band_high.ratio;
  out[MASTER_IDX.BAND_HIGH_ATTACK_MS] = c.band_high.attack_ms;
  out[MASTER_IDX.BAND_HIGH_RELEASE_MS] = c.band_high.release_ms;
  out[MASTER_IDX.BAND_HIGH_MAKEUP_DB] = c.band_high.makeup_db;
  out[MASTER_IDX.LIMITER_ENABLED] = c.enabled || c.limiter_enabled ? 1 : 0;
  out[MASTER_IDX.LIMITER_CEILING_DBTP] = c.limiter_ceiling_dbtp;
  const order = normalizeMasterOrder(c.master_order);
  out[MASTER_IDX.ORDER_SLOT_0] = MASTER_INSERT_TO_INDEX[order[0]];
  out[MASTER_IDX.ORDER_SLOT_1] = MASTER_INSERT_TO_INDEX[order[1]];
  out[MASTER_IDX.ORDER_SLOT_2] = MASTER_INSERT_TO_INDEX[order[2]];
  out[MASTER_IDX.ORDER_SLOT_3] = MASTER_INSERT_TO_INDEX[order[3]];
  const tape = c.tape!;
  out[MASTER_IDX.TAPE_ENABLED] = tape.enabled ? 1 : 0;
  out[MASTER_IDX.TAPE_DRIVE] = tape.drive;
  out[MASTER_IDX.TAPE_TONE] = tape.tone;
  out[MASTER_IDX.STEREO_WIDTH] = tape.width;
  out[MASTER_IDX.MONO_BASS_HZ] = tape.mono_bass_hz;
  const bus = c.bus_comp!;
  out[MASTER_IDX.BUS_COMP_ENABLED] = bus.enabled ? 1 : 0;
  out[MASTER_IDX.BUS_COMP_THRESHOLD_DB] = bus.threshold_db;
  out[MASTER_IDX.BUS_COMP_RATIO] = bus.ratio;
  out[MASTER_IDX.BUS_COMP_ATTACK_MS] = bus.attack_ms;
  out[MASTER_IDX.BUS_COMP_RELEASE_MS] = bus.release_ms;
  out[MASTER_IDX.BUS_COMP_MAKEUP_DB] = bus.makeup_db;
  out[MASTER_IDX.BUS_COMP_SC_HPF_HZ] = bus.sc_hpf_hz;
  out[MASTER_IDX.BUS_COMP_MIX] = bus.mix;
  out[MASTER_IDX.TAPE_AUTO_MAKEUP] = tape.auto_makeup !== false ? 1 : 0;
  out[MASTER_IDX.EQ_AUTO_MAKEUP] = c.eq.auto_makeup !== false ? 1 : 0;
  out[MASTER_IDX.BUS_COMP_AUTO_MAKEUP] = bus.auto_makeup !== false ? 1 : 0;
  out[MASTER_IDX.MB_AUTO_MAKEUP] = c.mb_auto_makeup !== false ? 1 : 0;
  return out;
}

export function resetTrackDspSection(
  cfg: TrackDspSettings,
  section: TrackInsertId
): TrackDspSettings {
  const cur = normalizeTrackDsp(cfg);
  const def = createDefaultTrackDsp();
  const next: TrackDspSettings = {
    ...cur,
    insert_order: [...(cur.insert_order ?? DEFAULT_TRACK_INSERT_ORDER)],
    polish: { ...cur.polish },
    eq: { ...cur.eq, bands: cur.eq.bands.map((b) => ({ ...b })) },
    gate: { ...cur.gate },
    comp: { ...cur.comp },
  };
  if (section === "polish") next.polish = def.polish;
  else if (section === "eq") next.eq = def.eq;
  else if (section === "gate") next.gate = def.gate;
  else if (section === "comp") next.comp = def.comp;
  next.customized = (["polish", "eq", "gate", "comp"] as const).some((s) =>
    isTrackSectionCustomized(next, s)
  );
  return next;
}

export function resetMasterChainSection(
  cfg: MasterChainSettings,
  section: MasterSectionId
): MasterChainSettings {
  const cur = normalizeMasterChain(cfg);
  const def = createDefaultMasterChain();
  const next: MasterChainSettings = {
    ...cur,
    master_order: [...(cur.master_order ?? DEFAULT_MASTER_ORDER)],
    tape: { ...cur.tape! },
    eq: { ...cur.eq, bands: cur.eq.bands.map((b) => ({ ...b })) },
    bus_comp: { ...cur.bus_comp! },
    band_low: { ...cur.band_low },
    band_mid: { ...cur.band_mid },
    band_high: { ...cur.band_high },
  };
  if (section === "tape") {
    next.tape = { ...def.tape! };
  } else if (section === "eq") {
    next.eq = def.eq;
  } else if (section === "buscomp") {
    next.bus_comp = { ...def.bus_comp! };
  } else if (section === "multiband") {
    next.mb_enabled = false;
    next.mb_auto_makeup = true;
    next.mb_f_low_hz = def.mb_f_low_hz;
    next.mb_f_high_hz = def.mb_f_high_hz;
    next.band_low = def.band_low;
    next.band_mid = def.band_mid;
    next.band_high = def.band_high;
  } else if (section === "limiter") {
    // Safety invariant: resetting limiter always keeps protection enabled at -1.0 dBTP
    next.limiter_enabled = true;
    next.limiter_ceiling_dbtp = -1.0;
  }
  next.customized = (["tape", "eq", "buscomp", "multiband", "limiter"] as const).some((s) =>
    isMasterSectionCustomized(next, s)
  );
  return next;
}

export function isTrackSectionCustomized(
  cfg: TrackDspSettings,
  section: TrackInsertId
): boolean {
  const c = normalizeTrackDsp(cfg);
  const m = EASY_TO_PRO_MACROS.track;
  if (section === "polish") {
    return (
      (c.polish.body ?? 0) > 0.005 ||
      Math.abs(c.polish.punch ?? 0) > 0.005 ||
      (c.polish.de_harsh ?? 0) > 0.005 ||
      (c.polish.tune_hz ?? 0) >= 800
    );
  }
  if (section === "eq") {
    if (c.eq.hpf_hz > 20.5 || c.eq.lpf_hz < 19900 || (c.eq.sat_drive ?? 0) > 0.005) return true;
    return c.eq.bands.some((b, i) => {
      const meta = EQ_BAND_META[i];
      return (
        Math.abs(b.hz - meta.hz) > 0.5 ||
        Math.abs(b.q - meta.q) > 0.02 ||
        normalizeEqBandType(b.filter_type) !== "bell"
      );
    });
  }
  if (section === "gate") {
    if (!c.gate.enabled) return false;
    const t = clamp(
      (c.gate.threshold_db - m.leak_clean.threshold_db_min) /
        (m.leak_clean.threshold_db_max - m.leak_clean.threshold_db_min),
      0,
      1
    );
    const expectedRange = lerp(m.leak_clean.range_db_min, m.leak_clean.range_db_max, t);
    return (
      Math.abs(c.gate.range_db - expectedRange) > 0.8 ||
      Math.abs(c.gate.attack_ms - m.leak_clean.attack_ms) > 0.2 ||
      Math.abs(c.gate.hold_ms - m.leak_clean.hold_ms) > 1.0 ||
      Math.abs(c.gate.release_ms - m.leak_clean.release_ms) > 2.0
    );
  }
  if (!c.comp.enabled) return false;
  const t = clamp(
    (c.comp.threshold_db - m.dynamics.threshold_db_min) /
      (m.dynamics.threshold_db_max - m.dynamics.threshold_db_min),
    0,
    1
  );
  const expectedRatio = lerp(m.dynamics.ratio_min, m.dynamics.ratio_max, t);
  return (
    Math.abs(c.comp.ratio - expectedRatio) > 0.2 ||
    Math.abs(c.comp.attack_ms - m.dynamics.attack_ms) > 0.3 ||
    Math.abs(c.comp.release_ms - m.dynamics.release_ms) > 2.0 ||
    Math.abs(c.comp.knee_db - m.dynamics.knee_db) > 0.3
  );
}

export function isMasterSectionCustomized(
  cfg: MasterChainSettings,
  section: MasterSectionId
): boolean {
  const c = normalizeMasterChain(cfg);
  if (section === "tape") {
    const t = c.tape!;
    return (
      Math.abs(t.tone) > 0.02 ||
      Math.abs(t.mono_bass_hz - 120) > 1
    );
  }
  if (section === "buscomp") {
    const b = c.bus_comp!;
    if (!b.enabled) return false;
    return (
      Math.abs(b.attack_ms - 10) > 0.2 ||
      Math.abs(b.release_ms - 300) > 5 ||
      Math.abs(b.sc_hpf_hz - 80) > 1 ||
      Math.abs(b.mix - 1.0) > 0.02
    );
  }
  if (section === "eq") {
    if (c.eq.hpf_hz > 20.5 || c.eq.lpf_hz < 19900 || (c.eq.sat_drive ?? 0) > 0.005) return true;
    return c.eq.bands.some((b, i) => {
      const meta = EQ_BAND_META[i];
      return (
        Math.abs(b.hz - meta.hz) > 0.5 ||
        Math.abs(b.q - meta.q) > 0.02 ||
        normalizeEqBandType(b.filter_type) !== "bell"
      );
    });
  }
  if (section === "multiband") {
    if (Math.abs(c.mb_f_low_hz - 200) > 1 || Math.abs(c.mb_f_high_hz - 2500) > 5) return true;
    return (
      Math.abs(c.band_low.threshold_db - c.band_mid.threshold_db) > 0.5 ||
      Math.abs(c.band_high.threshold_db - c.band_mid.threshold_db) > 0.5
    );
  }
  return false;
}

export function deriveSimpleTrackValues(cfg: TrackDspSettings): {
  polish: number;
  bandGains: [number, number, number, number];
  leakClean: number;
  dynamics: number;
} {
  const c = normalizeTrackDsp(cfg);
  const m = EASY_TO_PRO_MACROS.track;
  const leakT = c.gate.enabled
    ? clamp(
        (c.gate.threshold_db - m.leak_clean.threshold_db_min) /
          (m.leak_clean.threshold_db_max - m.leak_clean.threshold_db_min),
        0,
        1
      )
    : 0;
  const dynT = c.comp.enabled
    ? clamp(
        (c.comp.threshold_db - m.dynamics.threshold_db_min) /
          (m.dynamics.threshold_db_max - m.dynamics.threshold_db_min),
        0,
        1
      )
    : 0;
  return {
    polish: c.polish.enabled ? c.polish.amount : 0,
    bandGains: [
      c.eq.enabled ? c.eq.bands[0].gain_db : 0,
      c.eq.enabled ? c.eq.bands[1].gain_db : 0,
      c.eq.enabled ? c.eq.bands[2].gain_db : 0,
      c.eq.enabled ? c.eq.bands[3].gain_db : 0,
    ],
    leakClean: Math.round(leakT * 100) / 100,
    dynamics: Math.round(dynT * 100) / 100,
  };
}

export function deriveSimpleMasterValues(cfg: MasterChainSettings): {
  tapeWarmth: number;
  tapeWidth: number;
  bandGains: [number, number, number, number];
  busGlue: number;
  protection: number;
} {
  const c = normalizeMasterChain(cfg);
  const p = EASY_TO_PRO_MACROS.master.protection;
  const tw = EASY_TO_PRO_MACROS.master.tape_warmth;
  const bg = EASY_TO_PRO_MACROS.master.bus_glue;
  const tapeWarmth = c.tape!.enabled
    ? clamp((c.tape!.drive - tw.drive_min) / (tw.drive_max - tw.drive_min), 0, 1)
    : 0;
  const busGlue = c.bus_comp!.enabled
    ? clamp(
        (c.bus_comp!.threshold_db - bg.threshold_db_min) /
          (bg.threshold_db_max - bg.threshold_db_min),
        0,
        1
      )
    : 0;
  const protT = c.mb_enabled
    ? clamp(
        (c.band_mid.threshold_db - p.threshold_db_min) /
          (p.threshold_db_max - p.threshold_db_min),
        0,
        1
      )
    : 0;
  return {
    tapeWarmth: Math.round(tapeWarmth * 100) / 100,
    tapeWidth: c.tape!.width,
    bandGains: [
      c.eq.enabled ? c.eq.bands[0].gain_db : 0,
      c.eq.enabled ? c.eq.bands[1].gain_db : 0,
      c.eq.enabled ? c.eq.bands[2].gain_db : 0,
      c.eq.enabled ? c.eq.bands[3].gain_db : 0,
    ],
    busGlue: Math.round(busGlue * 100) / 100,
    protection: Math.round(protT * 100) / 100,
  };
}

function hasAnyEqActive(eq: EqParams): boolean {
  return (
    eq.hpf_hz > 20.5 ||
    eq.lpf_hz < 19900 ||
    (eq.sat_drive ?? 0) > 0.005 ||
    eq.bands.some(
      (b) => Math.abs(b.gain_db) > 0.05 || normalizeEqBandType(b.filter_type) === "notch"
    )
  );
}

/**
 * Simple EQ band adjustment: modifies ONLY bands[bandIdx].gain_db,
 * preserving custom Advanced hz and q values (Decision 3).
 */
export function applySimpleTrackEqBandGain(
  current: TrackDspSettings,
  bandIdx: 0 | 1 | 2 | 3,
  gainDb: number
): TrackDspSettings {
  const c = normalizeTrackDsp(current);
  const bands = c.eq.bands.map((b, i) =>
    i === bandIdx ? { ...b, gain_db: Math.round(clamp(gainDb, -18, 18) * 10) / 10 } : { ...b }
  );
  const eq: EqParams = { ...c.eq, bands };
  eq.enabled = hasAnyEqActive(eq);
  return {
    ...c,
    enabled: true,
    eq,
    customized: (["polish", "eq", "gate", "comp"] as const).some((s) =>
      isTrackSectionCustomized({ ...c, eq }, s)
    ),
  };
}

export function applySimpleMasterEqBandGain(
  current: MasterChainSettings,
  bandIdx: 0 | 1 | 2 | 3,
  gainDb: number
): MasterChainSettings {
  const c = normalizeMasterChain(current);
  const bands = c.eq.bands.map((b, i) =>
    i === bandIdx ? { ...b, gain_db: Math.round(clamp(gainDb, -18, 18) * 10) / 10 } : { ...b }
  );
  const eq: MasterEqParams = { ...c.eq, bands };
  eq.enabled = hasAnyEqActive(eq);
  const next: MasterChainSettings = { ...c, enabled: true, limiter_enabled: true, eq };
  next.customized = (["tape", "eq", "buscomp", "multiband", "limiter"] as const).some((s) =>
    isMasterSectionCustomized(next, s)
  );
  return next;
}

/**
 * Simple Track macro updater preserving custom Advanced parameters (Decision 3):
 * - polish keeps custom reverb_send_override when set
 * - leakClean keeps custom gate attack/hold/release/range when customized
 * - dynamics keeps custom comp ratio/attack/release/knee/makeup when customized
 */
export function applySimpleTrackMacro(
  current: TrackDspSettings,
  patch: {
    polish?: number;
    leakClean?: number;
    dynamics?: number;
  }
): TrackDspSettings {
  const c = normalizeTrackDsp(current);
  const next: TrackDspSettings = {
    ...c,
    enabled: true,
    insert_order: [...(c.insert_order ?? DEFAULT_TRACK_INSERT_ORDER)],
    polish: { ...c.polish },
    eq: { ...c.eq, bands: c.eq.bands.map((b) => ({ ...b })) },
    gate: { ...c.gate },
    comp: { ...c.comp },
  };
  const m = EASY_TO_PRO_MACROS.track;
  if (patch.polish !== undefined) {
    const amt = clamp(patch.polish, 0, 1);
    next.polish.amount = Math.round(amt * 100) / 100;
    next.polish.enabled =
      amt > 1e-4 ||
      (next.polish.body ?? 0) > 1e-4 ||
      Math.abs(next.polish.punch ?? 0) > 1e-4 ||
      (next.polish.de_harsh ?? 0) > 1e-4 ||
      (next.polish.reverb_send_override ?? 0) > 1e-4;
  }
  if (patch.leakClean !== undefined) {
    const t = clamp(patch.leakClean, 0, 1);
    const custom = isTrackSectionCustomized(c, "gate");
    next.gate.enabled = t > 1e-4;
    next.gate.threshold_db =
      Math.round(lerp(m.leak_clean.threshold_db_min, m.leak_clean.threshold_db_max, t) * 10) / 10;
    if (!custom) {
      next.gate.range_db =
        Math.round(lerp(m.leak_clean.range_db_min, m.leak_clean.range_db_max, t) * 10) / 10;
      next.gate.attack_ms = m.leak_clean.attack_ms;
      next.gate.hold_ms = m.leak_clean.hold_ms;
      next.gate.release_ms = m.leak_clean.release_ms;
    }
  }
  if (patch.dynamics !== undefined) {
    const t = clamp(patch.dynamics, 0, 1);
    const custom = isTrackSectionCustomized(c, "comp");
    next.comp.enabled = t > 1e-4;
    next.comp.threshold_db =
      Math.round(lerp(m.dynamics.threshold_db_min, m.dynamics.threshold_db_max, t) * 10) / 10;
    if (!custom) {
      next.comp.ratio = Math.round(lerp(m.dynamics.ratio_min, m.dynamics.ratio_max, t) * 10) / 10;
      next.comp.knee_db = m.dynamics.knee_db;
      next.comp.attack_ms = m.dynamics.attack_ms;
      next.comp.release_ms = m.dynamics.release_ms;
      next.comp.makeup_db =
        next.comp.auto_makeup === false ? Math.round(t * m.dynamics.makeup_db_max * 10) / 10 : 0;
      next.comp.peak_clamp = t >= 0.85;
    }
  }
  next.customized = (["polish", "eq", "gate", "comp"] as const).some((s) =>
    isTrackSectionCustomized(next, s)
  );
  return next;
}

export function applySimpleMasterMacro(
  current: MasterChainSettings,
  patch: {
    tapeWarmth?: number;
    tapeWidth?: number;
    busGlue?: number;
    protection?: number;
  }
): MasterChainSettings {
  const c = normalizeMasterChain(current);
  const p = EASY_TO_PRO_MACROS.master.protection;
  const tw = EASY_TO_PRO_MACROS.master.tape_warmth;
  const bg = EASY_TO_PRO_MACROS.master.bus_glue;
  const next: MasterChainSettings = {
    ...c,
    enabled: true,
    limiter_enabled: true,
    master_order: [...(c.master_order ?? DEFAULT_MASTER_ORDER)],
    tape: { ...c.tape! },
    eq: { ...c.eq, bands: c.eq.bands.map((b) => ({ ...b })) },
    bus_comp: { ...c.bus_comp! },
    band_low: { ...c.band_low },
    band_mid: { ...c.band_mid },
    band_high: { ...c.band_high },
  };
  if (patch.tapeWarmth !== undefined) {
    const t = clamp(patch.tapeWarmth, 0, 1);
    next.tape!.enabled = t > 1e-4 || Math.abs(next.tape!.width - 1.0) > 0.01;
    next.tape!.drive = Math.round(lerp(tw.drive_min, tw.drive_max, t) * 100) / 100;
  }
  if (patch.tapeWidth !== undefined) {
    const w = clamp(patch.tapeWidth, 0, 2);
    next.tape!.width = Math.round(w * 100) / 100;
    next.tape!.enabled = next.tape!.drive > 1e-4 || Math.abs(w - 1.0) > 0.01;
  }
  if (patch.busGlue !== undefined) {
    const t = clamp(patch.busGlue, 0, 1);
    const custom = isMasterSectionCustomized(c, "buscomp");
    next.bus_comp!.enabled = t > 1e-4;
    next.bus_comp!.threshold_db =
      Math.round(lerp(bg.threshold_db_min, bg.threshold_db_max, t) * 10) / 10;
    if (!custom) {
      next.bus_comp!.ratio = Math.round(lerp(bg.ratio_min, bg.ratio_max, t) * 10) / 10;
      next.bus_comp!.attack_ms = bg.attack_ms;
      next.bus_comp!.release_ms = bg.release_ms;
      next.bus_comp!.sc_hpf_hz = bg.sc_hpf_hz;
      next.bus_comp!.makeup_db =
        next.bus_comp!.auto_makeup === false ? Math.round(t * bg.makeup_db_max * 10) / 10 : 0;
      next.bus_comp!.mix = 1.0;
    }
  }
  if (patch.protection !== undefined) {
    const t = clamp(patch.protection, 0, 1);
    const custom = isMasterSectionCustomized(c, "multiband");
    next.mb_enabled = t > 1e-4;
    const prevMid = c.band_mid.threshold_db;
    const newTh = Math.round(lerp(p.threshold_db_min, p.threshold_db_max, t) * 10) / 10;
    const delta = newTh - prevMid;
    if (custom) {
      next.band_low.threshold_db = Math.round(clamp(c.band_low.threshold_db + delta, -36, 0) * 10) / 10;
      next.band_mid.threshold_db = newTh;
      next.band_high.threshold_db = Math.round(clamp(c.band_high.threshold_db + delta, -36, 0) * 10) / 10;
    } else {
      const ratio = Math.round(lerp(p.ratio_min, p.ratio_max, t) * 10) / 10;
      next.band_low = { ...next.band_low, threshold_db: newTh, ratio };
      next.band_mid = { ...next.band_mid, threshold_db: newTh, ratio };
      next.band_high = { ...next.band_high, threshold_db: newTh, ratio };
    }
  }
  next.customized = (["tape", "eq", "buscomp", "multiband", "limiter"] as const).some((s) =>
    isMasterSectionCustomized(next, s)
  );
  return next;
}
