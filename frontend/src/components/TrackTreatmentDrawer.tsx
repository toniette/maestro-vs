import React, { useEffect, useRef, useState } from "react";
import type { MultitrackAudioEngine } from "../audio/MultitrackAudioEngine";
import type { EqBandFilterType, EqSatMode, TrackDspSettings, TrackInsertId } from "../types";
import { getShortTrackName } from "../uiLabels";
import {
  DEFAULT_TRACK_INSERT_ORDER,
  EQ_BAND_META,
  applySimpleTrackMacro,
  deriveSimpleTrackValues,
  getDefaultPolishTuneHz,
  isTrackSectionCustomized,
  normalizeTrackDsp,
  resetTrackDspSection,
} from "../utils/dspParams";
import {
  COMP_PRESETS,
  GATE_PRESETS,
  TRACK_EQ_PRESETS,
  applyCompPreset,
  applyGatePreset,
  applyTrackEqPreset,
  matchCompPreset,
  matchEqPreset,
  matchGatePreset,
} from "../utils/rackPresets";
import { parsePercentInput } from "./EditableSlider";
import { AnalogRackModal, type RackViewMode } from "./rack/AnalogRackModal";
import { CoaxialKnob } from "./rack/CoaxialKnob";
import { FilterCurveIcon } from "./rack/FilterCurveIcon";
import { InsertRackChain } from "./rack/InsertRackChain";
import { AnalogLedMeter, TrackGrMeter } from "./rack/RackMeters";
import { RackModuleBay } from "./rack/RackModuleBay";
import { RotaryKnob } from "./rack/RotaryKnob";
import { SteppedSwitchButton, type SteppedSwitchOption } from "./rack/SteppedSwitchButton";

interface TrackTreatmentDrawerProps {
  trackId: string;
  trackName?: string;
  settings: TrackDspSettings | undefined;
  engine?: MultitrackAudioEngine | null;
  readOnly?: boolean;
  readOnlyMessage?: string;
  onChange: (trackId: string, next: TrackDspSettings, coalesceKey?: string) => void;
  onGestureStart?: (trackId: string) => void;
  onGestureEnd?: (trackId: string, label: string) => void;
  onGestureCancel?: (trackId: string) => void;
  onClose: () => void;
}

const fmtDb = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(1).replace(".", ",")} dB`;
const fmtPct = (v: number) => `${Math.round(v * 100)}%`;
const fmtSignedPct = (v: number) =>
  Math.abs(v) < 0.01 ? "0%" : `${v > 0 ? "+" : ""}${Math.round(v * 100)}%`;
const fmtHz = (v: number) =>
  v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 1 : 2).replace(".", ",")} kHz` : `${Math.round(v)} Hz`;
const fmtMs = (v: number) => (v >= 100 ? `${Math.round(v)} ms` : `${v.toFixed(1).replace(".", ",")} ms`);

const MODULE_TITLES: Record<TrackInsertId, string> = {
  polish: "Polimento",
  eq: "Equalizador",
  gate: "Gate",
  comp: "Compressor",
};

const SAT_MODE_OPTIONS: readonly SteppedSwitchOption<EqSatMode>[] = [
  { value: "tube", label: "Tube" },
  { value: "transistor", label: "Transistor" },
];

const BAND_TYPE_OPTIONS: readonly SteppedSwitchOption<EqBandFilterType>[] = [
  { value: "bell", label: "Bell" },
  { value: "low_shelf", label: "Low Shelf" },
  { value: "high_shelf", label: "High Shelf" },
  { value: "notch", label: "Notch" },
];

const EQ_PRESET_OPTIONS: readonly SteppedSwitchOption<string>[] = TRACK_EQ_PRESETS.map((p) => ({
  value: p.id,
  label: p.label,
}));

const GATE_PRESET_OPTIONS: readonly SteppedSwitchOption<string>[] = GATE_PRESETS.map((p) => ({
  value: p.id,
  label: p.label,
}));

const COMP_PRESET_OPTIONS: readonly SteppedSwitchOption<string>[] = COMP_PRESETS.map((p) => ({
  value: p.id,
  label: p.label,
}));

const BAND_TYPE_BADGE: Record<EqBandFilterType, string> = {
  bell: "Bell",
  low_shelf: "Low Shelf",
  high_shelf: "High Shelf",
  notch: "Notch",
};

const SSL_EQ_DISPLAY_INDICES = [3, 2, 1, 0] as const;
const SSL_BAND_CODE: Record<(typeof EQ_BAND_META)[number]["key"], string> = {
  b4: "HF",
  b3: "HMF",
  b2: "LMF",
  b1: "LF",
};

export const TrackTreatmentDrawer: React.FC<TrackTreatmentDrawerProps> = ({
  trackId,
  trackName,
  settings,
  engine = null,
  readOnly = false,
  readOnlyMessage = "Música em processamento — aguarde para editar o tratamento.",
  onChange,
  onGestureStart,
  onGestureEnd,
  onGestureCancel,
  onClose,
}) => {
  const [viewMode, setViewMode] = useState<RackViewMode>("simple");
  const [compareOriginal, setCompareOriginal] = useState(false);

  const cfg = normalizeTrackDsp(settings);
  const cfgRef = useRef(cfg);
  cfgRef.current = cfg;
  const compareRef = useRef(false);
  compareRef.current = compareOriginal;

  const displayName = getShortTrackName(trackId, trackName);
  const simpleVals = deriveSimpleTrackValues(cfg);
  const order = cfg.insert_order ?? [...DEFAULT_TRACK_INSERT_ORDER];
  const isDefaultOrder = order.every((id, i) => id === DEFAULT_TRACK_INSERT_ORDER[i]);

  useEffect(() => {
    return () => {
      if (compareRef.current && engine) {
        engine.setTrackDsp(trackId, cfgRef.current);
      }
    };
  }, [engine, trackId]);

  useEffect(() => {
    setCompareOriginal(false);
  }, [trackId]);

  const applyPatch = (next: TrackDspSettings, coalesceKey?: string) => {
    if (readOnly) return;
    if (compareOriginal) setCompareOriginal(false);
    onChange(trackId, next, coalesceKey);
  };

  const applySection = (updater: (cur: TrackDspSettings) => void, coalesceKey?: string) => {
    const next = normalizeTrackDsp(cfg);
    updater(next);
    next.enabled = true;
    next.customized = (["polish", "eq", "gate", "comp"] as const).some((s) =>
      isTrackSectionCustomized(next, s)
    );
    applyPatch(next, coalesceKey);
  };

  const toggleCompareOriginal = () => {
    if (!engine) return;
    const nextState = !compareOriginal;
    setCompareOriginal(nextState);
    if (nextState) {
      engine.setTrackDsp(trackId, { ...cfg, enabled: false });
    } else {
      engine.setTrackDsp(trackId, cfg);
    }
  };

  const handleClose = () => {
    if (compareOriginal && engine) {
      engine.setTrackDsp(trackId, cfg);
      setCompareOriginal(false);
    }
    onClose();
  };

  const gestureProps = (label: string) => ({
    onGestureStart: () => onGestureStart?.(trackId),
    onGestureEnd: () => onGestureEnd?.(trackId, label),
    onGestureCancel: () => onGestureCancel?.(trackId),
  });

  const handleReorder = (nextOrder: TrackInsertId[]) => {
    if (readOnly) return;
    onGestureStart?.(trackId);
    applyPatch({ ...cfg, insert_order: nextOrder });
    onGestureEnd?.(trackId, `Reordenar cadeia (${displayName})`);
  };

  const handleResetOrder = () => {
    if (readOnly || isDefaultOrder) return;
    onGestureStart?.(trackId);
    applyPatch({ ...cfg, insert_order: [...DEFAULT_TRACK_INSERT_ORDER] });
    onGestureEnd?.(trackId, `Ordem padrão (${displayName})`);
  };

  const handleResetSection = (section: TrackInsertId) => {
    if (readOnly) return;
    onGestureStart?.(trackId);
    applyPatch(resetTrackDspSection(cfg, section));
    onGestureEnd?.(trackId, `Zerar ${MODULE_TITLES[section]} (${displayName})`);
  };

  const hasAnyCustom = (["polish", "eq", "gate", "comp"] as const).some((s) =>
    isTrackSectionCustomized(cfg, s)
  );

  const roomSend = Math.max(0, Math.min(0.5, cfg.polish.reverb_send_override ?? 0));

  const activeEqPreset = matchEqPreset(cfg.eq, TRACK_EQ_PRESETS);
  const activeGatePreset = matchGatePreset(cfg.gate);
  const activeCompPreset = matchCompPreset(cfg.comp);

  return (
    <AnalogRackModal
      title={`Tratamento da Faixa · ${displayName}`}
      subtitle="EQ em coluna dedicada à esquerda · arraste ⋮⋮ para reordenar"
      variant="track"
      viewMode={viewMode}
      onChangeViewMode={setViewMode}
      globalEnabled={cfg.enabled}
      onToggleGlobalEnabled={() => {
        onGestureStart?.(trackId);
        applyPatch({ ...cfg, enabled: !cfg.enabled });
        onGestureEnd?.(trackId, `${cfg.enabled ? "Desligar" : "Ligar"} tratamento (${displayName})`);
      }}
      compareOriginal={compareOriginal}
      onToggleCompareOriginal={toggleCompareOriginal}
      onResetOrder={handleResetOrder}
      isDefaultOrder={isDefaultOrder}
      customized={hasAnyCustom}
      readOnly={readOnly}
      readOnlyMessage={readOnlyMessage}
      onClose={handleClose}
    >
      <InsertRackChain
        order={order}
        dedicatedLeftId="eq"
        disabled={readOnly}
        getLabel={(id) => MODULE_TITLES[id]}
        onReorder={handleReorder}
        renderModule={(id, slotIdx, ctrls) => {
          const custom = isTrackSectionCustomized(cfg, id);
          const secEnabled =
            id === "polish"
              ? cfg.polish.enabled
              : id === "eq"
                ? cfg.eq.enabled
                : id === "gate"
                  ? cfg.gate.enabled
                  : cfg.comp.enabled;

          const toggleSec = () => {
            onGestureStart?.(trackId);
            const next = normalizeTrackDsp(cfg);
            if (id === "polish") next.polish.enabled = !next.polish.enabled;
            else if (id === "eq") next.eq.enabled = !next.eq.enabled;
            else if (id === "gate") next.gate.enabled = !next.gate.enabled;
            else next.comp.enabled = !next.comp.enabled;
            if (!secEnabled) next.enabled = true;
            applyPatch(next);
            onGestureEnd?.(
              trackId,
              `${secEnabled ? "Desligar" : "Ligar"} ${MODULE_TITLES[id]} (${displayName})`
            );
          };

          if (id === "polish") {
            const amountVal = viewMode === "simple" ? simpleVals.polish : cfg.polish.amount;
            const defaultTuneHz = getDefaultPolishTuneHz(trackId);
            const tuneHz =
              cfg.polish.tune_hz && cfg.polish.tune_hz >= 800 ? cfg.polish.tune_hz : defaultTuneHz;
            const bodyVal = cfg.polish.body ?? 0;
            const punchVal = cfg.polish.punch ?? 0;
            const deHarshVal = cfg.polish.de_harsh ?? 0;
            const hasPolishActive = (p: TrackDspSettings["polish"]) =>
              p.amount > 1e-4 ||
              (p.body ?? 0) > 1e-4 ||
              Math.abs(p.punch ?? 0) > 1e-4 ||
              (p.de_harsh ?? 0) > 1e-4 ||
              (p.reverb_send_override ?? 0) > 1e-4;
            return (
              <RackModuleBay
                slotIndex={slotIdx}
                totalReorderable={4}
                title={MODULE_TITLES.polish}
                moduleKind="polish"
                enabled={cfg.enabled && cfg.polish.enabled}
                customized={custom}
                disabled={readOnly}
                {...ctrls}
                autoMakeup={cfg.polish.auto_makeup !== false}
                onToggleAutoMakeup={() => {
                  const nextVal = cfg.polish.auto_makeup === false;
                  onGestureStart?.(trackId);
                  applySection((c) => {
                    c.polish.auto_makeup = nextVal;
                  });
                  onGestureEnd?.(trackId, `Auto Makeup Polimento (${displayName})`);
                }}
                onToggleEnabled={toggleSec}
                onResetSection={() => handleResetSection("polish")}
                meterStrip={
                  <div className="rack-led-row two">
                    <AnalogLedMeter
                      mode="drive"
                      driveTone="copper"
                      value={amountVal * 100}
                      label="Exciter"
                      readout={`${Math.round(amountVal * 100)}%`}
                      compact
                    />
                    <AnalogLedMeter
                      mode="drive"
                      driveTone="olive"
                      value={Math.min(100, roomSend * 200)}
                      label="Room"
                      readout={`${Math.round(roomSend * 100)}%`}
                      compact
                    />
                  </div>
                }
              >
                <div className="rack-controls-row rack-polish-row">
                  <CoaxialKnob
                    knobStyle="aphex"
                    plateTone="dark"
                    size="md"
                    disabled={readOnly}
                    outer={{
                      label: "Tune",
                      value: tuneHz,
                      min: 1000,
                      max: 8000,
                      step: 50,
                      defaultValue: defaultTuneHz,
                      scale: "log",
                      accent: "brass",
                      inactive: amountVal <= 1e-4,
                      ariaLabel: `Exciter Tune (${displayName})`,
                      formatDisplay: fmtHz,
                      formatEditInitial: (v) => String(Math.round(v)),
                      onChange: (v) =>
                        applySection((c) => {
                          c.polish.tune_hz = Math.abs(v - defaultTuneHz) < 1 ? 0 : v;
                          c.polish.enabled = hasPolishActive(c.polish);
                        }, `${trackId}:pol_tune`),
                      ...gestureProps(`Exciter Tune (${displayName})`),
                    }}
                    inner={{
                      label: "Exciter",
                      value: amountVal,
                      min: 0,
                      max: 1,
                      step: 0.01,
                      defaultValue: 0,
                      accent: "copper",
                      ariaLabel: `Exciter (${displayName})`,
                      formatDisplay: fmtPct,
                      formatEditInitial: (v) => String(Math.round(v * 100)),
                      parseInput: (raw) => parsePercentInput(raw, 0, 1),
                      onChange: (v) =>
                        applySection((c) => {
                          c.polish.amount = v;
                          c.polish.enabled = hasPolishActive(c.polish);
                        }, `${trackId}:polish`),
                      ...gestureProps(`Exciter (${displayName})`),
                    }}
                  />
                  <RotaryKnob
                    label="Body"
                    value={bodyVal}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                    knobStyle="aphex"
                    plateTone="dark"
                    accent="amber"
                    size="md"
                    disabled={readOnly}
                    ariaLabel={`Body (${displayName})`}
                    formatDisplay={fmtPct}
                    formatEditInitial={(v) => String(Math.round(v * 100))}
                    parseInput={(raw) => parsePercentInput(raw, 0, 1)}
                    onChange={(v) =>
                      applySection((c) => {
                        c.polish.body = v;
                        c.polish.enabled = hasPolishActive(c.polish);
                      }, `${trackId}:pol_body`)
                    }
                    {...gestureProps(`Body (${displayName})`)}
                  />
                  <RotaryKnob
                    label="Punch"
                    value={punchVal}
                    min={-1}
                    max={1}
                    step={0.02}
                    defaultValue={0}
                    bipolar
                    knobStyle="aphex"
                    plateTone="dark"
                    accent="coral"
                    size="md"
                    disabled={readOnly}
                    ariaLabel={`Punch (${displayName})`}
                    formatDisplay={fmtSignedPct}
                    formatEditInitial={(v) => String(Math.round(v * 100))}
                    parseInput={(raw) => parsePercentInput(raw, -1, 1)}
                    onChange={(v) =>
                      applySection((c) => {
                        c.polish.punch = v;
                        c.polish.enabled = hasPolishActive(c.polish);
                      }, `${trackId}:pol_punch`)
                    }
                    {...gestureProps(`Punch (${displayName})`)}
                  />
                  <RotaryKnob
                    label="De-Harsh"
                    value={deHarshVal}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                    knobStyle="aphex"
                    plateTone="dark"
                    accent="teal"
                    size="md"
                    disabled={readOnly}
                    ariaLabel={`De-Harsh (${displayName})`}
                    formatDisplay={fmtPct}
                    formatEditInitial={(v) => String(Math.round(v * 100))}
                    parseInput={(raw) => parsePercentInput(raw, 0, 1)}
                    onChange={(v) =>
                      applySection((c) => {
                        c.polish.de_harsh = v;
                        c.polish.enabled = hasPolishActive(c.polish);
                      }, `${trackId}:pol_deharsh`)
                    }
                    {...gestureProps(`De-Harsh (${displayName})`)}
                  />
                  <RotaryKnob
                    label="Room"
                    value={roomSend}
                    min={0}
                    max={0.5}
                    step={0.01}
                    defaultValue={0}
                    knobStyle="aphex"
                    plateTone="dark"
                    accent="olive"
                    size="md"
                    disabled={readOnly}
                    ariaLabel={`Room (${displayName})`}
                    formatDisplay={fmtPct}
                    formatEditInitial={(v) => String(Math.round(v * 100))}
                    parseInput={(raw) => parsePercentInput(raw, 0, 0.5)}
                    onChange={(v) =>
                      applySection((c) => {
                        c.polish.reverb_send_override = v;
                        c.polish.enabled = hasPolishActive(c.polish);
                      }, `${trackId}:pol_rev`)
                    }
                    {...gestureProps(`Room (${displayName})`)}
                  />
                </div>
              </RackModuleBay>
            );
          }

          if (id === "eq") {
            const hpfOff = cfg.eq.hpf_hz <= 20.5;
            const lpfOff = cfg.eq.lpf_hz >= 19900;
            const satDrive = cfg.eq.sat_drive ?? 0;
            const satMode: EqSatMode = cfg.eq.sat_mode ?? "transistor";

            const eqPresetValue =
              activeEqPreset === "flat" && cfg.eq.enabled ? null : activeEqPreset;
            const eqPresetsBar = (
              <SteppedSwitchButton
                variant="preset"
                prefix="Preset"
                options={EQ_PRESET_OPTIONS}
                value={eqPresetValue}
                disabled={readOnly}
                ariaLabel={`EQ Preset (${displayName})`}
                onChange={(nextId) => {
                  const preset = TRACK_EQ_PRESETS.find((p) => p.id === nextId);
                  if (!preset) return;
                  onGestureStart?.(trackId);
                  applyPatch(applyTrackEqPreset(cfg, preset));
                  onGestureEnd?.(trackId, `EQ ${preset.label} (${displayName})`);
                }}
              />
            );

            return (
              <RackModuleBay
                slotIndex={slotIdx}
                totalReorderable={4}
                title={MODULE_TITLES.eq}
                moduleKind="eq"
                enabled={cfg.enabled && cfg.eq.enabled}
                customized={custom}
                disabled={readOnly}
                presetsBar={eqPresetsBar}
                {...ctrls}
                autoMakeup={cfg.eq.auto_makeup !== false}
                onToggleAutoMakeup={() => {
                  const nextVal = cfg.eq.auto_makeup === false;
                  onGestureStart?.(trackId);
                  applySection((c) => {
                    c.eq.auto_makeup = nextVal;
                  });
                  onGestureEnd?.(trackId, `Auto Makeup Equalizador (${displayName})`);
                }}
                onToggleEnabled={toggleSec}
                onResetSection={() => handleResetSection("eq")}
              >
                {viewMode === "simple" ? (
                  <div className="rack-eq-ssl-simple">
                    {SSL_EQ_DISPLAY_INDICES.map((bi, dispIdx) => {
                      const meta = EQ_BAND_META[bi];
                      const band = cfg.eq.bands[bi];
                      const bType: EqBandFilterType = band.filter_type ?? "bell";
                      const isNotch = bType === "notch";
                      return (
                        <div
                          key={meta.key}
                          className={`rack-eq-ssl-quad ${meta.bandClass} q-${dispIdx}`}
                        >
                          <div className="rack-eq-band-header">
                            <span className="rack-eq-ssl-code">{SSL_BAND_CODE[meta.key]}</span>
                            <span className="rack-eq-band-label">{meta.label}</span>
                            <FilterCurveIcon kind={bType} color={meta.color} />
                          </div>
                          <CoaxialKnob
                            knobStyle="ssl"
                            plateTone="light"
                            size="xl"
                            disabled={readOnly}
                            outer={{
                              label: "Freq",
                              value: band.hz,
                              min: meta.minHz,
                              max: meta.maxHz,
                              step: 1,
                              defaultValue: meta.hz,
                              scale: "log",
                              accent: "steel",
                              ariaLabel: `${meta.label} Freq (${displayName})`,
                              formatDisplay: fmtHz,
                              formatEditInitial: (v) => String(Math.round(v)),
                              onChange: (v) =>
                                applySection((c) => {
                                  c.eq.enabled = true;
                                  c.eq.bands[bi].hz = v;
                                }, `${trackId}:eq_b${bi + 1}f`),
                              ...gestureProps(`EQ ${meta.label} Freq (${displayName})`),
                            }}
                            inner={{
                              label: "Gain",
                              value: simpleVals.bandGains[bi],
                              min: -18,
                              max: 18,
                              step: 0.5,
                              defaultValue: 0,
                              bipolar: true,
                              accent: meta.accent,
                              inactive: isNotch,
                              disabled: readOnly || isNotch,
                              title: isNotch ? "Notch possui corte profundo fixo" : undefined,
                              ariaLabel: `${meta.label} Gain (${displayName})`,
                              formatDisplay: isNotch ? () => "Cut" : fmtDb,
                              formatEditInitial: (v) => v.toFixed(1).replace(".", ","),
                              onChange: (v) =>
                                applySection((c) => {
                                  c.eq.enabled = true;
                                  c.eq.bands[bi].gain_db = v;
                                }, `${trackId}:eq_b${bi + 1}`),
                              ...gestureProps(`Equalizador ${meta.label} (${displayName})`),
                            }}
                          />
                          {bType !== "bell" && (
                            <div className="rack-eq-band-foot">
                              <span className="rack-eq-type-badge" style={{ color: meta.color }}>
                                {BAND_TYPE_BADGE[bType]}
                              </span>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="rack-eq-deck">
                    <div className="rack-eq-input-stage">
                      <div className="rack-eq-ssl-meta">
                        <div className="rack-eq-ssl-title-line">
                          <span className="rack-eq-ssl-code">IN</span>
                          <span className="rack-eq-slope-tag">18 dB/oct</span>
                        </div>
                        <SteppedSwitchButton
                          variant="filter"
                          options={SAT_MODE_OPTIONS}
                          value={satMode}
                          disabled={readOnly}
                          accentColor={satMode === "tube" ? "#c96e2c" : "#2b5d8a"}
                          ariaLabel={`Preamp Mode (${displayName})`}
                          onChange={(nextMode) => {
                            onGestureStart?.(trackId);
                            applySection((c) => {
                              c.eq.enabled = true;
                              c.eq.sat_mode = nextMode;
                            });
                            onGestureEnd?.(trackId, `EQ Preamp ${nextMode} (${displayName})`);
                          }}
                        />
                      </div>

                      <div className="rack-eq-ssl-cluster">
                        <div className="ssl-pos-coax">
                          <CoaxialKnob
                            knobStyle="ssl"
                            plateTone="light"
                            size="lg"
                            disabled={readOnly}
                            outer={{
                              label: "LPF",
                              value: cfg.eq.lpf_hz,
                              min: 1500,
                              max: 20000,
                              step: 10,
                              defaultValue: 20000,
                              scale: "log",
                              accent: "steel",
                              invertedArc: true,
                              inactive: lpfOff,
                              ariaLabel: `LPF (${displayName})`,
                              formatDisplay: (v) => (v >= 19900 ? "Off" : fmtHz(v)),
                              formatEditInitial: (v) => String(Math.round(v)),
                              onChange: (v) =>
                                applySection((c) => {
                                  c.eq.enabled = true;
                                  c.eq.lpf_hz = v;
                                }, `${trackId}:lpf`),
                              ...gestureProps(`LPF (${displayName})`),
                            }}
                            inner={{
                              label: "HPF",
                              value: cfg.eq.hpf_hz,
                              min: 20,
                              max: 400,
                              step: 1,
                              defaultValue: 20,
                              scale: "log",
                              accent: "steel",
                              inactive: hpfOff,
                              ariaLabel: `HPF (${displayName})`,
                              formatDisplay: (v) => (v <= 20.5 ? "Off" : fmtHz(v)),
                              formatEditInitial: (v) => String(Math.round(v)),
                              onChange: (v) =>
                                applySection((c) => {
                                  c.eq.enabled = true;
                                  c.eq.hpf_hz = v;
                                }, `${trackId}:hpf`),
                              ...gestureProps(`HPF (${displayName})`),
                            }}
                          />
                        </div>
                        <div className="ssl-pos-aux">
                          <RotaryKnob
                            label="Drive"
                            value={satDrive}
                            min={0}
                            max={1}
                            step={0.01}
                            defaultValue={0}
                            knobStyle="ssl"
                            accent={satMode === "tube" ? "copper" : "steel"}
                            inactive={satDrive <= 0.005}
                            size="lg"
                            disabled={readOnly}
                            ariaLabel={`Drive (${displayName})`}
                            formatDisplay={(v) => (v <= 0.005 ? "Off" : fmtPct(v))}
                            formatEditInitial={(v) => String(Math.round(v * 100))}
                            parseInput={(raw) => parsePercentInput(raw, 0, 1)}
                            onChange={(v) =>
                              applySection((c) => {
                                c.eq.enabled = true;
                                c.eq.sat_drive = v;
                              }, `${trackId}:eq_sat`)
                            }
                            {...gestureProps(`EQ Drive (${displayName})`)}
                          />
                        </div>
                      </div>
                    </div>

                    <div className="rack-eq-ssl-chain">
                      {SSL_EQ_DISPLAY_INDICES.map((idx) => {
                        const meta = EQ_BAND_META[idx];
                        const band = cfg.eq.bands[idx];
                        const bType: EqBandFilterType = band.filter_type ?? "bell";
                        const isNotch = bType === "notch";
                        return (
                          <div key={meta.key} className={`rack-eq-ssl-stage ${meta.bandClass}`}>
                            <div className="rack-eq-ssl-meta">
                              <div className="rack-eq-ssl-title-line">
                                <span className="rack-eq-ssl-code">{SSL_BAND_CODE[meta.key]}</span>
                                <span className="rack-eq-band-label">{meta.label}</span>
                              </div>
                              <SteppedSwitchButton
                                variant="filter"
                                options={BAND_TYPE_OPTIONS}
                                value={bType}
                                disabled={readOnly}
                                accentColor={meta.color}
                                icon={<FilterCurveIcon kind={bType} color={meta.color} />}
                                ariaLabel={`${meta.label} Type (${displayName})`}
                                onChange={(nextType) => {
                                  onGestureStart?.(trackId);
                                  applySection((c) => {
                                    c.eq.enabled = true;
                                    c.eq.bands[idx].filter_type = nextType;
                                  });
                                  onGestureEnd?.(
                                    trackId,
                                    `EQ ${meta.label} ${nextType} (${displayName})`
                                  );
                                }}
                              />
                            </div>
                            <div className="rack-eq-ssl-cluster">
                              <div className="ssl-pos-coax">
                                <CoaxialKnob
                                  knobStyle="ssl"
                                  plateTone="light"
                                  size="lg"
                                  disabled={readOnly}
                                  outer={{
                                    label: "Freq",
                                    value: band.hz,
                                    min: meta.minHz,
                                    max: meta.maxHz,
                                    step: 1,
                                    defaultValue: meta.hz,
                                    scale: "log",
                                    accent: "steel",
                                    ariaLabel: `${meta.label} Freq`,
                                    formatDisplay: fmtHz,
                                    formatEditInitial: (v) => String(Math.round(v)),
                                    onChange: (v) =>
                                      applySection((c) => {
                                        c.eq.enabled = true;
                                        c.eq.bands[idx].hz = v;
                                      }, `${trackId}:b${idx + 1}f`),
                                    ...gestureProps(`EQ ${meta.label} Freq (${displayName})`),
                                  }}
                                  inner={{
                                    label: "Gain",
                                    value: band.gain_db,
                                    min: -18,
                                    max: 18,
                                    step: 0.5,
                                    defaultValue: 0,
                                    bipolar: true,
                                    accent: meta.accent,
                                    inactive: isNotch,
                                    disabled: readOnly || isNotch,
                                    title: isNotch ? "Notch possui corte profundo fixo" : undefined,
                                    ariaLabel: `${meta.label} Gain`,
                                    formatDisplay: isNotch ? () => "Cut" : fmtDb,
                                    formatEditInitial: (v) => v.toFixed(1).replace(".", ","),
                                    onChange: (v) =>
                                      applySection((c) => {
                                        c.eq.enabled = true;
                                        c.eq.bands[idx].gain_db = v;
                                      }, `${trackId}:b${idx + 1}g`),
                                    ...gestureProps(`EQ ${meta.label} Gain (${displayName})`),
                                  }}
                                />
                              </div>
                              <div className="ssl-pos-aux">
                                <RotaryKnob
                                  label="Q"
                                  value={band.q}
                                  min={0.4}
                                  max={6}
                                  step={0.1}
                                  defaultValue={meta.q}
                                  scale="log"
                                  knobStyle="ssl"
                                  accent={meta.accent}
                                  size="lg"
                                  disabled={readOnly}
                                  ariaLabel={`${meta.label} Q`}
                                  formatDisplay={(v) => v.toFixed(1).replace(".", ",")}
                                  formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                                  onChange={(v) =>
                                    applySection((c) => {
                                      c.eq.enabled = true;
                                      c.eq.bands[idx].q = v;
                                    }, `${trackId}:b${idx + 1}q`)
                                  }
                                  {...gestureProps(`EQ ${meta.label} Q (${displayName})`)}
                                />
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </RackModuleBay>
            );
          }

          if (id === "gate") {
            const gatePresetsBar = (
              <SteppedSwitchButton
                variant="preset"
                prefix="Mode"
                options={GATE_PRESET_OPTIONS}
                value={activeGatePreset}
                disabled={readOnly}
                ariaLabel={`Gate Mode (${displayName})`}
                onChange={(nextId) => {
                  const preset = GATE_PRESETS.find((p) => p.id === nextId);
                  if (!preset) return;
                  onGestureStart?.(trackId);
                  applyPatch(applyGatePreset(cfg, preset));
                  onGestureEnd?.(trackId, `Gate ${preset.label} (${displayName})`);
                }}
              />
            );

            return (
              <RackModuleBay
                slotIndex={slotIdx}
                totalReorderable={4}
                title={MODULE_TITLES.gate}
                moduleKind="gate"
                enabled={cfg.enabled && cfg.gate.enabled}
                customized={custom}
                disabled={readOnly}
                presetsBar={gatePresetsBar}
                {...ctrls}
                onToggleEnabled={toggleSec}
                onResetSection={() => handleResetSection("gate")}
                meterStrip={
                  <TrackGrMeter engine={engine} trackId={trackId} kind="gate" compact />
                }
              >
                {viewMode === "simple" ? (
                  <div className="rack-card-basic-top">
                    <div className="rack-basic-info">
                      <span className="rack-basic-tag">Noise Gate</span>
                      <span className="rack-basic-desc">Redução de vazamentos entre notas</span>
                    </div>
                    <RotaryKnob
                      label="Clean"
                      value={simpleVals.leakClean}
                      min={0}
                      max={1}
                      step={0.01}
                      defaultValue={0}
                      knobStyle="neve"
                      plateTone="dark"
                      accent="neve-red"
                      size="xl"
                      disabled={readOnly}
                      ariaLabel={`Clean (${displayName})`}
                      formatDisplay={fmtPct}
                      formatEditInitial={(v) => String(Math.round(v * 100))}
                      parseInput={(raw) => parsePercentInput(raw, 0, 1)}
                      onChange={(v) =>
                        applyPatch(applySimpleTrackMacro(cfg, { leakClean: v }), `${trackId}:gate`)
                      }
                      {...gestureProps(`Gate Clean (${displayName})`)}
                    />
                  </div>
                ) : (
                  <div className="rack-controls-row">
                    <RotaryKnob
                      label="Threshold"
                      value={cfg.gate.threshold_db}
                      min={-70}
                      max={-10}
                      step={0.5}
                      defaultValue={-48}
                      knobStyle="neve"
                      plateTone="dark"
                      accent="neve-red"
                      size="md"
                      disabled={readOnly}
                      formatDisplay={fmtDb}
                      formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                      onChange={(v) =>
                        applySection((c) => {
                          c.gate.enabled = true;
                          c.gate.threshold_db = v;
                        }, `${trackId}:gth`)
                      }
                      {...gestureProps(`Gate Threshold (${displayName})`)}
                    />
                    <RotaryKnob
                      label="Range"
                      value={cfg.gate.range_db}
                      min={-36}
                      max={0}
                      step={0.5}
                      defaultValue={-12}
                      knobStyle="neve"
                      accent="neve"
                      size="md"
                      disabled={readOnly}
                      formatDisplay={fmtDb}
                      formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                      onChange={(v) =>
                        applySection((c) => {
                          c.gate.enabled = true;
                          c.gate.range_db = v;
                        }, `${trackId}:grng`)
                      }
                      {...gestureProps(`Gate Range (${displayName})`)}
                    />
                    <RotaryKnob
                      label="Attack"
                      value={cfg.gate.attack_ms}
                      min={0.5}
                      max={30}
                      step={0.5}
                      defaultValue={3}
                      scale="log"
                      knobStyle="neve"
                      accent="neve"
                      size="md"
                      disabled={readOnly}
                      formatDisplay={fmtMs}
                      formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                      onChange={(v) =>
                        applySection((c) => {
                          c.gate.enabled = true;
                          c.gate.attack_ms = v;
                        }, `${trackId}:gatt`)
                      }
                      {...gestureProps(`Gate Attack (${displayName})`)}
                    />
                    <RotaryKnob
                      label="Hold"
                      value={cfg.gate.hold_ms}
                      min={5}
                      max={250}
                      step={5}
                      defaultValue={40}
                      scale="log"
                      knobStyle="neve"
                      accent="neve"
                      size="md"
                      disabled={readOnly}
                      formatDisplay={fmtMs}
                      formatEditInitial={(v) => String(Math.round(v))}
                      onChange={(v) =>
                        applySection((c) => {
                          c.gate.enabled = true;
                          c.gate.hold_ms = v;
                        }, `${trackId}:ghld`)
                      }
                      {...gestureProps(`Gate Hold (${displayName})`)}
                    />
                    <RotaryKnob
                      label="Release"
                      value={cfg.gate.release_ms}
                      min={20}
                      max={500}
                      step={5}
                      defaultValue={120}
                      scale="log"
                      knobStyle="neve"
                      accent="neve"
                      size="md"
                      disabled={readOnly}
                      formatDisplay={fmtMs}
                      formatEditInitial={(v) => String(Math.round(v))}
                      onChange={(v) =>
                        applySection((c) => {
                          c.gate.enabled = true;
                          c.gate.release_ms = v;
                        }, `${trackId}:grel`)
                      }
                      {...gestureProps(`Gate Release (${displayName})`)}
                    />
                  </div>
                )}
              </RackModuleBay>
            );
          }

          // comp (Teletronix LA-2A)
          const compPresetsBar = (
            <SteppedSwitchButton
              variant="preset"
              prefix="Mode"
              options={COMP_PRESET_OPTIONS}
              value={activeCompPreset}
              disabled={readOnly}
              ariaLabel={`Compressor Mode (${displayName})`}
              onChange={(nextId) => {
                const preset = COMP_PRESETS.find((p) => p.id === nextId);
                if (!preset) return;
                onGestureStart?.(trackId);
                applyPatch(applyCompPreset(cfg, preset));
                onGestureEnd?.(trackId, `Compressor ${preset.label} (${displayName})`);
              }}
            />
          );

          return (
            <RackModuleBay
              slotIndex={slotIdx}
              totalReorderable={4}
              title={MODULE_TITLES.comp}
              moduleKind="comp"
              enabled={cfg.enabled && cfg.comp.enabled}
              customized={custom}
              disabled={readOnly}
              presetsBar={compPresetsBar}
              {...ctrls}
              autoMakeup={cfg.comp.auto_makeup !== false}
              onToggleAutoMakeup={() => {
                const nextVal = cfg.comp.auto_makeup === false;
                onGestureStart?.(trackId);
                applySection((c) => {
                  c.comp.auto_makeup = nextVal;
                });
                onGestureEnd?.(trackId, `Auto Makeup Compressor (${displayName})`);
              }}
              onToggleEnabled={toggleSec}
              onResetSection={() => handleResetSection("comp")}
              meterStrip={
                <div className="rack-comp-meter-row">
                  <label className={`rack-la2a-switch ${cfg.comp.peak_clamp ? "on" : ""}`}>
                    <input
                      type="checkbox"
                      checked={cfg.comp.peak_clamp}
                      disabled={readOnly}
                      onChange={(e) => {
                        onGestureStart?.(trackId);
                        applySection((c) => {
                          c.comp.enabled = true;
                          c.comp.peak_clamp = e.target.checked;
                        });
                        onGestureEnd?.(trackId, `Limiter (${displayName})`);
                      }}
                    />
                    <span className="la2a-bat-toggle" aria-hidden="true">
                      <span className="la2a-bat-nut" />
                      <span className="la2a-bat-lever" />
                    </span>
                    <span className="la2a-switch-text">
                      <span className={cfg.comp.peak_clamp ? "is-active" : ""}>LIMIT</span>
                      <span className={!cfg.comp.peak_clamp ? "is-active" : ""}>COMP</span>
                    </span>
                  </label>
                  <div className="la2a-meter-escutcheon">
                    <TrackGrMeter engine={engine} trackId={trackId} kind="comp" compact />
                  </div>
                </div>
              }
            >
              {viewMode === "simple" ? (
                <div className="rack-card-basic-top">
                  <div className="rack-basic-info">
                    <span className="rack-basic-tag">Optical Leveler</span>
                    <span className="rack-basic-desc">Controle de dinâmica e constância</span>
                  </div>
                  <RotaryKnob
                    label="Amount"
                    value={simpleVals.dynamics}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                    knobStyle="la2a"
                    accent="la2a"
                    size="xl"
                    disabled={readOnly}
                    ariaLabel={`Amount (${displayName})`}
                    formatDisplay={fmtPct}
                    formatEditInitial={(v) => String(Math.round(v * 100))}
                    parseInput={(raw) => parsePercentInput(raw, 0, 1)}
                    onChange={(v) =>
                      applyPatch(applySimpleTrackMacro(cfg, { dynamics: v }), `${trackId}:comp`)
                    }
                    {...gestureProps(`Compressor (${displayName})`)}
                  />
                </div>
              ) : (
                <div className="rack-controls-row">
                  <RotaryKnob
                    label="Threshold"
                    value={cfg.comp.threshold_db}
                    min={-40}
                    max={0}
                    step={0.5}
                    defaultValue={-16}
                    knobStyle="la2a"
                    accent="la2a"
                    size="md"
                    disabled={readOnly}
                    formatDisplay={fmtDb}
                    formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                    onChange={(v) =>
                      applySection((c) => {
                        c.comp.enabled = true;
                        c.comp.threshold_db = v;
                      }, `${trackId}:cth`)
                    }
                    {...gestureProps(`Comp Threshold (${displayName})`)}
                  />
                  <RotaryKnob
                    label="Ratio"
                    value={cfg.comp.ratio}
                    min={1}
                    max={20}
                    step={0.5}
                    defaultValue={3}
                    scale="log"
                    knobStyle="la2a"
                    accent="la2a"
                    size="md"
                    disabled={readOnly}
                    formatDisplay={(v) => `${v.toFixed(1).replace(".", ",")}:1`}
                    formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                    onChange={(v) =>
                      applySection((c) => {
                        c.comp.enabled = true;
                        c.comp.ratio = v;
                      }, `${trackId}:crat`)
                    }
                    {...gestureProps(`Comp Ratio (${displayName})`)}
                  />
                  <RotaryKnob
                    label="Attack"
                    value={cfg.comp.attack_ms}
                    min={0.5}
                    max={100}
                    step={0.5}
                    defaultValue={10}
                    scale="log"
                    knobStyle="la2a"
                    accent="la2a"
                    size="md"
                    disabled={readOnly}
                    formatDisplay={fmtMs}
                    formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                    onChange={(v) =>
                      applySection((c) => {
                        c.comp.enabled = true;
                        c.comp.attack_ms = v;
                      }, `${trackId}:catt`)
                    }
                    {...gestureProps(`Comp Attack (${displayName})`)}
                  />
                  <RotaryKnob
                    label="Release"
                    value={cfg.comp.release_ms}
                    min={20}
                    max={1000}
                    step={10}
                    defaultValue={120}
                    scale="log"
                    knobStyle="la2a"
                    accent="la2a"
                    size="md"
                    disabled={readOnly}
                    formatDisplay={fmtMs}
                    formatEditInitial={(v) => String(Math.round(v))}
                    onChange={(v) =>
                      applySection((c) => {
                        c.comp.enabled = true;
                        c.comp.release_ms = v;
                      }, `${trackId}:crel`)
                    }
                    {...gestureProps(`Comp Release (${displayName})`)}
                  />
                  <RotaryKnob
                    label="Makeup"
                    value={cfg.comp.makeup_db}
                    min={-6}
                    max={18}
                    step={0.5}
                    defaultValue={0}
                    bipolar
                    knobStyle="la2a"
                    accent="la2a"
                    size="md"
                    disabled={readOnly}
                    formatDisplay={fmtDb}
                    formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                    onChange={(v) =>
                      applySection((c) => {
                        c.comp.enabled = true;
                        c.comp.makeup_db = v;
                      }, `${trackId}:cmkp`)
                    }
                    {...gestureProps(`Comp Makeup (${displayName})`)}
                  />
                </div>
              )}
            </RackModuleBay>
          );
        }}
      />
    </AnalogRackModal>
  );
};
