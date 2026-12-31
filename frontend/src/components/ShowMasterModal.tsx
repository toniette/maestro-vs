import React, { useEffect, useRef, useState } from "react";
import type { MultitrackAudioEngine } from "../audio/MultitrackAudioEngine";
import type {
  EqBandFilterType,
  EqSatMode,
  MasterChainSettings,
  MasterInsertId,
  ShowPlan,
  StageOutputMode,
} from "../types";
import {
  DEFAULT_MASTER_ORDER,
  EQ_BAND_META,
  applySimpleMasterMacro,
  deriveSimpleMasterValues,
  isMasterSectionCustomized,
  normalizeMasterChain,
  resetMasterChainSection,
} from "../utils/dspParams";
import {
  BUS_COMP_PRESETS,
  LIMITER_PRESETS,
  MASTER_EQ_PRESETS,
  MULTIBAND_PRESETS,
  TAPE_PRESETS,
  applyBusCompPreset,
  applyLimiterPreset,
  applyMasterEqPreset,
  applyMultibandPreset,
  applyTapePreset,
  matchBusCompPreset,
  matchEqPreset,
  matchLimiterPreset,
  matchMultibandPreset,
  matchTapePreset,
} from "../utils/rackPresets";
import { parsePercentInput } from "./EditableSlider";
import { AnalogRackModal, type RackViewMode } from "./rack/AnalogRackModal";
import { CoaxialKnob } from "./rack/CoaxialKnob";
import { FilterCurveIcon } from "./rack/FilterCurveIcon";
import { InsertRackChain } from "./rack/InsertRackChain";
import { AnalogLedMeter, MasterBandGrMeter, MasterTruePeakMeter } from "./rack/RackMeters";
import { RackModuleBay } from "./rack/RackModuleBay";
import { RotaryKnob, type KnobAccent } from "./rack/RotaryKnob";
import { SteppedSwitchButton, type SteppedSwitchOption } from "./rack/SteppedSwitchButton";

interface ShowMasterModalProps {
  show: ShowPlan;
  engine?: MultitrackAudioEngine | null;
  locked?: boolean;
  studioMode?: boolean;
  onUpdateShow: (
    patch: Partial<Pick<ShowPlan, "target_lufs" | "master_chain" | "stage_output_mode">>,
    historyLabel: string,
    coalesceKey?: string,
    skipHistory?: boolean
  ) => void;
  onGestureStart?: (key: string) => void;
  onGestureEnd?: (key: string, label: string) => void;
  onGestureCancel?: (key: string) => void;
  onClose: () => void;
}

const fmtDb = (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(1).replace(".", ",")} dB`;
const fmtPct = (v: number) => `${Math.round(v * 100)}%`;
const fmtTone = (v: number) =>
  Math.abs(v) < 0.01 ? "0%" : `${v > 0 ? "+" : ""}${Math.round(v * 100)}%`;
const fmtHz = (v: number) =>
  v >= 1000
    ? `${(v / 1000).toFixed(v >= 10000 ? 1 : 2).replace(".", ",")} kHz`
    : `${Math.round(v)} Hz`;
const fmtMs = (v: number) =>
  v >= 100 ? `${Math.round(v)} ms` : `${v.toFixed(1).replace(".", ",")} ms`;

const MODULE_TITLES: Record<MasterInsertId, string> = {
  tape: "Fita & Estéreo",
  eq: "Equalizador",
  buscomp: "Compressor",
  multiband: "Multibanda",
};

const MANLEY_BAND_ACCENTS: Record<(typeof EQ_BAND_META)[number]["key"], KnobAccent> = {
  b1: "manley-brown",
  b2: "manley-blue",
  b3: "manley-green",
  b4: "manley-red",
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

const TAPE_PRESET_OPTIONS: readonly SteppedSwitchOption<string>[] = TAPE_PRESETS.map((p) => ({
  value: p.id,
  label: p.label,
}));

const MASTER_EQ_PRESET_OPTIONS: readonly SteppedSwitchOption<string>[] = MASTER_EQ_PRESETS.map(
  (p) => ({ value: p.id, label: p.label })
);

const BUS_COMP_PRESET_OPTIONS: readonly SteppedSwitchOption<string>[] = BUS_COMP_PRESETS.map(
  (p) => ({ value: p.id, label: p.label })
);

const MB_PRESET_OPTIONS: readonly SteppedSwitchOption<string>[] = MULTIBAND_PRESETS.map((p) => ({
  value: p.id,
  label: p.label,
}));

const LIMITER_PRESET_OPTIONS: readonly SteppedSwitchOption<string>[] = LIMITER_PRESETS.map((p) => ({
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

export const ShowMasterModal: React.FC<ShowMasterModalProps> = ({
  show,
  engine = null,
  locked = false,
  studioMode = false,
  onUpdateShow,
  onGestureStart,
  onGestureEnd,
  onGestureCancel,
  onClose,
}) => {
  const [viewMode, setViewMode] = useState<RackViewMode>("simple");
  const [compareOriginal, setCompareOriginal] = useState(false);

  const cfg = normalizeMasterChain(show.master_chain);
  const tape = cfg.tape!;
  const bus = cfg.bus_comp!;
  const cfgRef = useRef(cfg);
  cfgRef.current = cfg;
  const compareRef = useRef(false);
  compareRef.current = compareOriginal;

  const order = cfg.master_order ?? [...DEFAULT_MASTER_ORDER];
  const isDefaultOrder = order.every((id, i) => id === DEFAULT_MASTER_ORDER[i]);
  const stageMode: StageOutputMode = show.stage_output_mode ?? "stereo";
  const simpleVals = deriveSimpleMasterValues(cfg);

  useEffect(() => {
    return () => {
      if (compareRef.current && engine) {
        engine.setMasterChain(cfgRef.current);
      }
    };
  }, [engine]);

  const applyChain = (
    next: MasterChainSettings,
    label: string,
    coalesceKey?: string,
    skipHistory = false
  ) => {
    if (locked) return;
    if (compareOriginal) setCompareOriginal(false);
    const enforced: MasterChainSettings = {
      ...next,
      limiter_enabled: next.enabled ? true : next.limiter_enabled,
    };
    onUpdateShow({ master_chain: enforced }, label, coalesceKey, skipHistory);
  };

  const applySection = (
    updater: (c: MasterChainSettings) => void,
    label: string,
    coalesceKey?: string,
    skipHistory = false
  ) => {
    const next = normalizeMasterChain(cfg);
    updater(next);
    next.enabled = true;
    next.limiter_enabled = true;
    if (next.mb_f_high_hz < next.mb_f_low_hz * 2) {
      next.mb_f_high_hz = Math.min(12000, next.mb_f_low_hz * 2);
    }
    next.customized = (["tape", "eq", "buscomp", "multiband", "limiter"] as const).some((s) =>
      isMasterSectionCustomized(next, s)
    );
    applyChain(next, label, coalesceKey, skipHistory);
  };

  const toggleCompareOriginal = () => {
    if (!engine) return;
    const nextState = !compareOriginal;
    setCompareOriginal(nextState);
    if (nextState) {
      engine.setMasterChain({ ...cfg, enabled: false });
    } else {
      engine.setMasterChain(cfg);
    }
  };

  const handleClose = () => {
    if (compareOriginal && engine) {
      engine.setMasterChain(cfg);
      setCompareOriginal(false);
    }
    onClose();
  };

  const gestureProps = (key: string, label: string) => ({
    onGestureStart: () => onGestureStart?.(key),
    onGestureEnd: () => onGestureEnd?.(key, label),
    onGestureCancel: () => onGestureCancel?.(key),
  });

  const handleReorder = (nextOrder: MasterInsertId[]) => {
    if (locked) return;
    applyChain({ ...cfg, master_order: nextOrder }, "Reordenar cadeia Master");
  };

  const hasAnyCustom = (["tape", "eq", "buscomp", "multiband", "limiter"] as const).some((s) =>
    isMasterSectionCustomized(cfg, s)
  );

  const activeTapePreset = matchTapePreset(cfg);
  const activeEqPreset = matchEqPreset(cfg.eq, MASTER_EQ_PRESETS);
  const activeBusPreset = matchBusCompPreset(cfg);
  const activeMbPreset = matchMultibandPreset(cfg);
  const activeLimPreset = matchLimiterPreset(cfg);

  const subtitle = studioMode
    ? `Show: ${show.name} · Audição ativa (saída E/D só no Modo Show) · Click e Regência fora do Master`
    : `Show: ${show.name} · Click e Regência não passam pelo Master do Show`;

  const ioStrip = (
    <>
      <div className="rack-io-group">
        <span className="rack-io-label">Volume do Show</span>
        <label className="rack-vintage-toggle">
          <input
            type="checkbox"
            disabled={locked}
            checked={show.target_lufs !== null && show.target_lufs !== undefined}
            onChange={(e) =>
              onUpdateShow(
                { target_lufs: e.target.checked ? -14.0 : null },
                "Nivelar Volume do Show"
              )
            }
          />
          <span
            className={`rack-led ${show.target_lufs !== null && show.target_lufs !== undefined ? "on" : ""}`}
          />
          <span>Nivelar (LUFS)</span>
        </label>
        {show.target_lufs !== null && show.target_lufs !== undefined && (
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <RotaryKnob
              label="Target"
              value={show.target_lufs}
              min={-24}
              max={-6}
              step={0.5}
              defaultValue={-14}
              accent="brass"
              compact
              disabled={locked}
              formatDisplay={(v) => `${v.toFixed(1).replace(".", ",")} LUFS`}
              formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
              onChange={(v) =>
                onUpdateShow({ target_lufs: v }, "Target LUFS", "show:target_lufs", true)
              }
              {...gestureProps("show:lufs", "Target LUFS")}
            />
            {viewMode === "advanced" && (
              <RotaryKnob
                label="Max Boost"
                value={cfg.max_boost_db}
                min={0}
                max={9}
                step={0.5}
                defaultValue={6}
                accent="brass"
                compact
                disabled={locked}
                formatDisplay={fmtDb}
                formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                onChange={(v) =>
                  applySection(
                    (c) => {
                      c.max_boost_db = v;
                    },
                    "Max Boost dB",
                    "show:max_boost",
                    true
                  )
                }
                {...gestureProps("show:boost", "Max Boost dB")}
              />
            )}
          </div>
        )}
      </div>

      <div className="rack-io-group">
        <span className="rack-io-label">Saída de Palco</span>
        <select
          className="rack-vintage-select wide"
          disabled={locked}
          value={stageMode}
          onChange={(e) =>
            onUpdateShow({ stage_output_mode: e.target.value as StageOutputMode }, "Saída de Palco")
          }
        >
          <option value="stereo">Estéreo</option>
          <option value="split_lr_guides_left">Palco E/D (Guias E · VS D)</option>
          <option value="split_lr_guides_right">Palco E/D (VS E · Guias D)</option>
        </select>
      </div>
    </>
  );

  return (
    <AnalogRackModal
      title="Master do Show"
      subtitle={subtitle}
      variant="master"
      viewMode={viewMode}
      onChangeViewMode={setViewMode}
      globalEnabled={cfg.enabled}
      onToggleGlobalEnabled={() =>
        applyChain(
          { ...cfg, enabled: !cfg.enabled, limiter_enabled: true },
          `${cfg.enabled ? "Desligar" : "Ligar"} Master do Show`
        )
      }
      compareOriginal={compareOriginal}
      onToggleCompareOriginal={toggleCompareOriginal}
      onResetOrder={() =>
        applyChain({ ...cfg, master_order: [...DEFAULT_MASTER_ORDER] }, "Ordem padrão Master")
      }
      isDefaultOrder={isDefaultOrder}
      customized={hasAnyCustom}
      readOnly={locked}
      readOnlyMessage="Palco travado — destrave para editar o Master do Show."
      ioStrip={ioStrip}
      onClose={handleClose}
    >
      <InsertRackChain
        order={order}
        dedicatedLeftId="eq"
        disabled={locked}
        getLabel={(id) => MODULE_TITLES[id]}
        pinnedLabel="Limiter"
        onReorder={handleReorder}
        renderModule={(id, slotIdx, ctrls) => {
          const custom = isMasterSectionCustomized(cfg, id);

          if (id === "tape") {
            const tapePresetsBar = (
              <SteppedSwitchButton
                variant="preset"
                prefix="Preset"
                options={TAPE_PRESET_OPTIONS}
                value={activeTapePreset}
                disabled={locked}
                ariaLabel="Fita & Estéreo Preset"
                onChange={(nextId) => {
                  const preset = TAPE_PRESETS.find((p) => p.id === nextId);
                  if (!preset) return;
                  applyChain(applyTapePreset(cfg, preset), `Fita & Estéreo ${preset.label}`);
                }}
              />
            );

            return (
              <RackModuleBay
                slotIndex={slotIdx}
                totalReorderable={4}
                title={MODULE_TITLES.tape}
                moduleKind="tape"
                enabled={cfg.enabled && tape.enabled}
                customized={custom}
                disabled={locked}
                presetsBar={tapePresetsBar}
                {...ctrls}
                autoMakeup={tape.auto_makeup !== false}
                onToggleAutoMakeup={() => {
                  const nextVal = tape.auto_makeup === false;
                  applySection(
                    (c) => {
                      c.tape!.auto_makeup = nextVal;
                    },
                    `${nextVal ? "Ligar" : "Desligar"} Auto Makeup Fita & Estéreo`
                  );
                }}
                onToggleEnabled={() =>
                  applyChain(
                    {
                      ...cfg,
                      enabled: !tape.enabled ? true : cfg.enabled,
                      limiter_enabled: true,
                      tape: { ...tape, enabled: !tape.enabled },
                    },
                    `${tape.enabled ? "Desligar" : "Ligar"} Fita & Estéreo`
                  )
                }
                onResetSection={() =>
                  applyChain(resetMasterChainSection(cfg, "tape"), "Zerar Fita & Estéreo")
                }
                meterStrip={
                  <div className="rack-led-row two">
                    <AnalogLedMeter
                      mode="drive"
                      driveTone="copper"
                      value={tape.enabled ? tape.drive * 100 : 0}
                      label="Saturation"
                      readout={`${Math.round((tape.enabled ? tape.drive : 0) * 100)}%`}
                      compact
                    />
                    <AnalogLedMeter
                      mode="drive"
                      driveTone="olive"
                      value={tape.enabled ? (tape.width / 2) * 100 : 50}
                      label="Stereo"
                      readout={`${Math.round((tape.enabled ? tape.width : 1) * 100)}%`}
                      compact
                    />
                  </div>
                }
              >
                {viewMode === "simple" ? (
                  <div className="rack-controls-row wide-gap">
                    <RotaryKnob
                      label="Warmth"
                      value={simpleVals.tapeWarmth}
                      min={0}
                      max={1}
                      step={0.01}
                      defaultValue={0}
                      knobStyle="aphex"
                      plateTone="dark"
                      accent="copper"
                      size="xl"
                      disabled={locked}
                      ariaLabel="Tape Warmth"
                      formatDisplay={fmtPct}
                      formatEditInitial={(v) => String(Math.round(v * 100))}
                      parseInput={(raw) => parsePercentInput(raw, 0, 1)}
                      onChange={(v) =>
                        applyChain(
                          applySimpleMasterMacro(cfg, { tapeWarmth: v }),
                          "Tape Warmth",
                          "show:tape_warmth",
                          true
                        )
                      }
                      {...gestureProps("show:tape_warmth", "Tape Warmth")}
                    />
                    <RotaryKnob
                      label="Width"
                      value={simpleVals.tapeWidth}
                      min={0}
                      max={2}
                      step={0.02}
                      defaultValue={1}
                      bipolar={false}
                      knobStyle="aphex"
                      plateTone="dark"
                      accent="brass"
                      size="xl"
                      disabled={locked}
                      ariaLabel="Stereo Width"
                      formatDisplay={fmtPct}
                      formatEditInitial={(v) => String(Math.round(v * 100))}
                      parseInput={(raw) => parsePercentInput(raw, 0, 2)}
                      onChange={(v) =>
                        applyChain(
                          applySimpleMasterMacro(cfg, { tapeWidth: v }),
                          "Stereo Width",
                          "show:tape_width",
                          true
                        )
                      }
                      {...gestureProps("show:tape_width", "Stereo Width")}
                    />
                  </div>
                ) : (
                  <div className="rack-controls-row">
                    <RotaryKnob
                      label="Drive"
                      value={tape.drive}
                      min={0}
                      max={1}
                      step={0.01}
                      defaultValue={0.25}
                      knobStyle="aphex"
                      plateTone="dark"
                      accent="copper"
                      size="md"
                      disabled={locked}
                      formatDisplay={fmtPct}
                      formatEditInitial={(v) => String(Math.round(v * 100))}
                      parseInput={(raw) => parsePercentInput(raw, 0, 1)}
                      onChange={(v) =>
                        applySection(
                          (c) => {
                            c.tape!.enabled = true;
                            c.tape!.drive = v;
                          },
                          "Tape Drive",
                          "show:tape_drv",
                          true
                        )
                      }
                      {...gestureProps("show:tape_drv", "Tape Drive")}
                    />
                    <RotaryKnob
                      label="Tone"
                      value={tape.tone}
                      min={-1}
                      max={1}
                      step={0.02}
                      defaultValue={0}
                      bipolar
                      knobStyle="aphex"
                      plateTone="dark"
                      accent="copper"
                      size="md"
                      disabled={locked}
                      formatDisplay={fmtTone}
                      formatEditInitial={(v) => String(Math.round(v * 100))}
                      parseInput={(raw) => parsePercentInput(raw, -1, 1)}
                      onChange={(v) =>
                        applySection(
                          (c) => {
                            c.tape!.enabled = true;
                            c.tape!.tone = v;
                          },
                          "Tape Tone",
                          "show:tape_tone",
                          true
                        )
                      }
                      {...gestureProps("show:tape_tone", "Tape Tone")}
                    />
                    <RotaryKnob
                      label="Width"
                      value={tape.width}
                      min={0}
                      max={2}
                      step={0.02}
                      defaultValue={1}
                      knobStyle="aphex"
                      plateTone="dark"
                      accent="brass"
                      size="md"
                      disabled={locked}
                      formatDisplay={fmtPct}
                      formatEditInitial={(v) => String(Math.round(v * 100))}
                      parseInput={(raw) => parsePercentInput(raw, 0, 2)}
                      onChange={(v) =>
                        applySection(
                          (c) => {
                            c.tape!.enabled = true;
                            c.tape!.width = v;
                          },
                          "Stereo Width",
                          "show:tape_wid",
                          true
                        )
                      }
                      {...gestureProps("show:tape_wid", "Stereo Width")}
                    />
                    <RotaryKnob
                      label="Mono Bass"
                      value={tape.mono_bass_hz}
                      min={20}
                      max={250}
                      step={5}
                      defaultValue={120}
                      scale="log"
                      inactive={tape.mono_bass_hz <= 20.5}
                      knobStyle="aphex"
                      plateTone="dark"
                      accent="brass"
                      size="md"
                      disabled={locked}
                      formatDisplay={(v) => (v <= 20.5 ? "Off" : fmtHz(v))}
                      formatEditInitial={(v) => String(Math.round(v))}
                      onChange={(v) =>
                        applySection(
                          (c) => {
                            c.tape!.enabled = true;
                            c.tape!.mono_bass_hz = v;
                          },
                          "Mono Bass",
                          "show:tape_mbass",
                          true
                        )
                      }
                      {...gestureProps("show:tape_mbass", "Mono Bass")}
                    />
                  </div>
                )}
              </RackModuleBay>
            );
          }

          if (id === "eq") {
            const hpfOff = cfg.eq.hpf_hz <= 20.5;
            const lpfOff = cfg.eq.lpf_hz >= 19900;
            const satDrive = cfg.eq.sat_drive ?? 0;
            const satMode: EqSatMode = cfg.eq.sat_mode ?? "tube";

            const eqPresetValue =
              activeEqPreset === "flat" && cfg.eq.enabled ? null : activeEqPreset;
            const eqPresetsBar = (
              <SteppedSwitchButton
                variant="preset"
                prefix="Preset"
                options={MASTER_EQ_PRESET_OPTIONS}
                value={eqPresetValue}
                disabled={locked}
                ariaLabel="Equalizador Preset"
                onChange={(nextId) => {
                  const preset = MASTER_EQ_PRESETS.find((p) => p.id === nextId);
                  if (!preset) return;
                  applyChain(applyMasterEqPreset(cfg, preset), `Equalizador ${preset.label}`);
                }}
              />
            );

            return (
              <RackModuleBay
                slotIndex={slotIdx}
                totalReorderable={4}
                title={MODULE_TITLES.eq}
                moduleKind="master-eq"
                enabled={cfg.enabled && cfg.eq.enabled}
                customized={custom}
                disabled={locked}
                presetsBar={eqPresetsBar}
                {...ctrls}
                autoMakeup={cfg.eq.auto_makeup !== false}
                onToggleAutoMakeup={() => {
                  const nextVal = cfg.eq.auto_makeup === false;
                  applySection(
                    (c) => {
                      c.eq.auto_makeup = nextVal;
                    },
                    `${nextVal ? "Ligar" : "Desligar"} Auto Makeup Equalizador`
                  );
                }}
                onToggleEnabled={() =>
                  applyChain(
                    {
                      ...cfg,
                      enabled: !cfg.eq.enabled ? true : cfg.enabled,
                      limiter_enabled: true,
                      eq: { ...cfg.eq, enabled: !cfg.eq.enabled },
                    },
                    `${cfg.eq.enabled ? "Desligar" : "Ligar"} Equalizador`
                  )
                }
                onResetSection={() =>
                  applyChain(resetMasterChainSection(cfg, "eq"), "Zerar Equalizador")
                }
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
                            knobStyle="manley"
                            plateTone="light"
                            size="xl"
                            disabled={locked}
                            outer={{
                              label: "Freq",
                              value: band.hz,
                              min: meta.minHz,
                              max: meta.maxHz,
                              step: 1,
                              defaultValue: meta.hz,
                              scale: "log",
                              accent: "manley-brass",
                              ariaLabel: `Master ${meta.label} Freq`,
                              formatDisplay: fmtHz,
                              formatEditInitial: (v) => String(Math.round(v)),
                              onChange: (v) =>
                                applySection(
                                  (c) => {
                                    c.eq.enabled = true;
                                    c.eq.bands[bi].hz = v;
                                  },
                                  `Master Freq ${meta.label}`,
                                  `show:eq_b${bi + 1}f`,
                                  true
                                ),
                              ...gestureProps(`show:eq_b${bi + 1}f`, `Master Freq ${meta.label}`),
                            }}
                            inner={{
                              label: "Gain",
                              value: simpleVals.bandGains[bi],
                              min: -18,
                              max: 18,
                              step: 0.5,
                              defaultValue: 0,
                              bipolar: true,
                              accent: MANLEY_BAND_ACCENTS[meta.key],
                              inactive: isNotch,
                              disabled: locked || isNotch,
                              title: isNotch ? "Notch possui corte profundo fixo" : undefined,
                              ariaLabel: `Master ${meta.label} Gain`,
                              formatDisplay: isNotch ? () => "Cut" : fmtDb,
                              formatEditInitial: (v) => v.toFixed(1).replace(".", ","),
                              onChange: (v) =>
                                applySection(
                                  (c) => {
                                    c.eq.enabled = true;
                                    c.eq.bands[bi].gain_db = v;
                                  },
                                  `Master ${meta.label}`,
                                  `show:eq_b${bi + 1}`,
                                  true
                                ),
                              ...gestureProps(`show:eq_b${bi + 1}`, `Master ${meta.label}`),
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
                          disabled={locked}
                          accentColor={satMode === "tube" ? "#9e5a1f" : "#2b5d8a"}
                          ariaLabel="Master Preamp Mode"
                          onChange={(nextMode) =>
                            applySection((c) => {
                              c.eq.enabled = true;
                              c.eq.sat_mode = nextMode;
                            }, "Master Preamp Mode")
                          }
                        />
                      </div>

                      <div className="rack-eq-ssl-cluster">
                        <div className="ssl-pos-coax">
                          <CoaxialKnob
                            knobStyle="manley"
                            plateTone="light"
                            size="lg"
                            disabled={locked}
                            outer={{
                              label: "LPF",
                              value: cfg.eq.lpf_hz,
                              min: 1500,
                              max: 20000,
                              step: 10,
                              defaultValue: 20000,
                              scale: "log",
                              accent: "manley-brass",
                              invertedArc: true,
                              inactive: lpfOff,
                              ariaLabel: "Master LPF",
                              formatDisplay: (v) => (v >= 19900 ? "Off" : fmtHz(v)),
                              formatEditInitial: (v) => String(Math.round(v)),
                              onChange: (v) =>
                                applySection(
                                  (c) => {
                                    c.eq.enabled = true;
                                    c.eq.lpf_hz = v;
                                  },
                                  "Master LPF",
                                  "show:lpf",
                                  true
                                ),
                              ...gestureProps("show:lpf", "Master LPF"),
                            }}
                            inner={{
                              label: "HPF",
                              value: cfg.eq.hpf_hz,
                              min: 20,
                              max: 400,
                              step: 1,
                              defaultValue: 20,
                              scale: "log",
                              accent: "manley-brass",
                              inactive: hpfOff,
                              ariaLabel: "Master HPF",
                              formatDisplay: (v) => (v <= 20.5 ? "Off" : fmtHz(v)),
                              formatEditInitial: (v) => String(Math.round(v)),
                              onChange: (v) =>
                                applySection(
                                  (c) => {
                                    c.eq.enabled = true;
                                    c.eq.hpf_hz = v;
                                  },
                                  "Master HPF",
                                  "show:hpf",
                                  true
                                ),
                              ...gestureProps("show:hpf", "Master HPF"),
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
                            knobStyle="manley"
                            plateTone="light"
                            accent={satMode === "tube" ? "manley-red" : "manley-brass"}
                            inactive={satDrive <= 0.005}
                            size="lg"
                            disabled={locked}
                            ariaLabel="Master Drive"
                            formatDisplay={(v) => (v <= 0.005 ? "Off" : fmtPct(v))}
                            formatEditInitial={(v) => String(Math.round(v * 100))}
                            parseInput={(raw) => parsePercentInput(raw, 0, 1)}
                            onChange={(v) =>
                              applySection(
                                (c) => {
                                  c.eq.enabled = true;
                                  c.eq.sat_drive = v;
                                },
                                "Master Drive",
                                "show:eq_sat",
                                true
                              )
                            }
                            {...gestureProps("show:eq_sat", "Master Drive")}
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
                                disabled={locked}
                                accentColor={meta.color}
                                icon={<FilterCurveIcon kind={bType} color={meta.color} />}
                                ariaLabel={`Master ${meta.label} Type`}
                                onChange={(nextType) =>
                                  applySection((c) => {
                                    c.eq.enabled = true;
                                    c.eq.bands[idx].filter_type = nextType;
                                  }, `Master EQ ${meta.label} ${nextType}`)
                                }
                              />
                            </div>
                            <div className="rack-eq-ssl-cluster">
                              <div className="ssl-pos-coax">
                                <CoaxialKnob
                                  knobStyle="manley"
                                  plateTone="light"
                                  size="lg"
                                  disabled={locked}
                                  outer={{
                                    label: "Freq",
                                    value: band.hz,
                                    min: meta.minHz,
                                    max: meta.maxHz,
                                    step: 1,
                                    defaultValue: meta.hz,
                                    scale: "log",
                                    accent: "manley-brass",
                                    ariaLabel: `Master ${meta.label} Freq`,
                                    formatDisplay: fmtHz,
                                    formatEditInitial: (v) => String(Math.round(v)),
                                    onChange: (v) =>
                                      applySection(
                                        (c) => {
                                          c.eq.enabled = true;
                                          c.eq.bands[idx].hz = v;
                                        },
                                        `Master Freq ${meta.label}`,
                                        `show:b${idx + 1}f`,
                                        true
                                      ),
                                    ...gestureProps(
                                      `show:b${idx + 1}f`,
                                      `Master EQ ${meta.label} Freq`
                                    ),
                                  }}
                                  inner={{
                                    label: "Gain",
                                    value: band.gain_db,
                                    min: -18,
                                    max: 18,
                                    step: 0.5,
                                    defaultValue: 0,
                                    bipolar: true,
                                    accent: MANLEY_BAND_ACCENTS[meta.key],
                                    inactive: isNotch,
                                    disabled: locked || isNotch,
                                    title: isNotch ? "Notch possui corte profundo fixo" : undefined,
                                    ariaLabel: `Master ${meta.label} Gain`,
                                    formatDisplay: isNotch ? () => "Cut" : fmtDb,
                                    formatEditInitial: (v) => v.toFixed(1).replace(".", ","),
                                    onChange: (v) =>
                                      applySection(
                                        (c) => {
                                          c.eq.enabled = true;
                                          c.eq.bands[idx].gain_db = v;
                                        },
                                        `Master EQ ${meta.label}`,
                                        `show:b${idx + 1}g`,
                                        true
                                      ),
                                    ...gestureProps(
                                      `show:b${idx + 1}g`,
                                      `Master EQ ${meta.label} Gain`
                                    ),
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
                                  knobStyle="manley"
                                  plateTone="light"
                                  accent={MANLEY_BAND_ACCENTS[meta.key]}
                                  size="lg"
                                  disabled={locked}
                                  ariaLabel={`Master ${meta.label} Q`}
                                  formatDisplay={(v) => v.toFixed(1).replace(".", ",")}
                                  formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                                  onChange={(v) =>
                                    applySection(
                                      (c) => {
                                        c.eq.enabled = true;
                                        c.eq.bands[idx].q = v;
                                      },
                                      `Master Q ${meta.label}`,
                                      `show:b${idx + 1}q`,
                                      true
                                    )
                                  }
                                  {...gestureProps(`show:b${idx + 1}q`, `Master EQ ${meta.label} Q`)}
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

          if (id === "buscomp") {
            const busPresetsBar = (
              <SteppedSwitchButton
                variant="preset"
                prefix="Mode"
                options={BUS_COMP_PRESET_OPTIONS}
                value={activeBusPreset}
                disabled={locked}
                ariaLabel="Compressor Mode"
                onChange={(nextId) => {
                  const preset = BUS_COMP_PRESETS.find((p) => p.id === nextId);
                  if (!preset) return;
                  applyChain(applyBusCompPreset(cfg, preset), `Compressor ${preset.label}`);
                }}
              />
            );

            return (
              <RackModuleBay
                slotIndex={slotIdx}
                totalReorderable={4}
                title={MODULE_TITLES.buscomp}
                moduleKind="buscomp"
                enabled={cfg.enabled && bus.enabled}
                customized={custom}
                disabled={locked}
                presetsBar={busPresetsBar}
                {...ctrls}
                autoMakeup={bus.auto_makeup !== false}
                onToggleAutoMakeup={() => {
                  const nextVal = bus.auto_makeup === false;
                  applySection(
                    (c) => {
                      c.bus_comp!.auto_makeup = nextVal;
                    },
                    `${nextVal ? "Ligar" : "Desligar"} Auto Makeup Compressor`
                  );
                }}
                onToggleEnabled={() =>
                  applyChain(
                    {
                      ...cfg,
                      enabled: !bus.enabled ? true : cfg.enabled,
                      limiter_enabled: true,
                      bus_comp: { ...bus, enabled: !bus.enabled },
                    },
                    `${bus.enabled ? "Desligar" : "Ligar"} Compressor`
                  )
                }
                onResetSection={() =>
                  applyChain(resetMasterChainSection(cfg, "buscomp"), "Zerar Compressor")
                }
                meterStrip={
                  <MasterBandGrMeter engine={engine} band="buscomp" label="BUS GR" compact />
                }
              >
                {viewMode === "simple" ? (
                  <div className="rack-card-basic-top">
                    <div className="rack-basic-info">
                      <span className="rack-basic-tag">Stereo Glue</span>
                      <span className="rack-basic-desc">
                        Coesão clássica de mix bus com filtro de graves no detector
                      </span>
                    </div>
                    <RotaryKnob
                      label="Glue"
                      value={simpleVals.busGlue}
                      min={0}
                      max={1}
                      step={0.01}
                      defaultValue={0}
                      knobStyle="ssl"
                      plateTone="dark"
                      accent="ssl-blue"
                      size="xl"
                      disabled={locked}
                      ariaLabel="Bus Comp Glue"
                      formatDisplay={fmtPct}
                      formatEditInitial={(v) => String(Math.round(v * 100))}
                      parseInput={(raw) => parsePercentInput(raw, 0, 1)}
                      onChange={(v) =>
                        applyChain(
                          applySimpleMasterMacro(cfg, { busGlue: v }),
                          "Bus Comp Glue",
                          "show:bus_glue",
                          true
                        )
                      }
                      {...gestureProps("show:bus_glue", "Bus Comp Glue")}
                    />
                  </div>
                ) : (
                  <div className="rack-buscomp-grid">
                    <RotaryKnob
                      label="Threshold"
                      value={bus.threshold_db}
                      min={-30}
                      max={0}
                      step={0.5}
                      defaultValue={-12}
                      knobStyle="ssl"
                      plateTone="dark"
                      accent="ssl-blue"
                      size="sm"
                      disabled={locked}
                      formatDisplay={fmtDb}
                      formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                      onChange={(v) =>
                        applySection(
                          (c) => {
                            c.bus_comp!.enabled = true;
                            c.bus_comp!.threshold_db = v;
                          },
                          "Bus Threshold",
                          "show:bc_th",
                          true
                        )
                      }
                      {...gestureProps("show:bc_th", "Bus Threshold")}
                    />
                    <RotaryKnob
                      label="Ratio"
                      value={bus.ratio}
                      min={1.5}
                      max={10}
                      step={0.5}
                      defaultValue={2}
                      knobStyle="ssl"
                      plateTone="dark"
                      accent="gbus-white"
                      size="sm"
                      disabled={locked}
                      formatDisplay={(v) => `${v.toFixed(1).replace(".", ",")}:1`}
                      formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                      onChange={(v) =>
                        applySection(
                          (c) => {
                            c.bus_comp!.enabled = true;
                            c.bus_comp!.ratio = v;
                          },
                          "Bus Ratio",
                          "show:bc_rat",
                          true
                        )
                      }
                      {...gestureProps("show:bc_rat", "Bus Ratio")}
                    />
                    <RotaryKnob
                      label="Attack"
                      value={bus.attack_ms}
                      min={0.1}
                      max={30}
                      step={0.1}
                      defaultValue={10}
                      scale="log"
                      knobStyle="ssl"
                      plateTone="dark"
                      accent="ssl-red"
                      size="sm"
                      disabled={locked}
                      formatDisplay={fmtMs}
                      formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                      onChange={(v) =>
                        applySection(
                          (c) => {
                            c.bus_comp!.enabled = true;
                            c.bus_comp!.attack_ms = v;
                          },
                          "Bus Attack",
                          "show:bc_att",
                          true
                        )
                      }
                      {...gestureProps("show:bc_att", "Bus Attack")}
                    />
                    <RotaryKnob
                      label="Release"
                      value={bus.release_ms}
                      min={50}
                      max={1200}
                      step={10}
                      defaultValue={300}
                      scale="log"
                      knobStyle="ssl"
                      plateTone="dark"
                      accent="ssl-green"
                      size="sm"
                      disabled={locked}
                      formatDisplay={fmtMs}
                      formatEditInitial={(v) => String(Math.round(v))}
                      onChange={(v) =>
                        applySection(
                          (c) => {
                            c.bus_comp!.enabled = true;
                            c.bus_comp!.release_ms = v;
                          },
                          "Bus Release",
                          "show:bc_rel",
                          true
                        )
                      }
                      {...gestureProps("show:bc_rel", "Bus Release")}
                    />
                    <RotaryKnob
                      label="Makeup"
                      value={bus.makeup_db}
                      min={-6}
                      max={12}
                      step={0.5}
                      defaultValue={0}
                      bipolar
                      knobStyle="ssl"
                      plateTone="dark"
                      accent="brass"
                      size="sm"
                      disabled={locked}
                      formatDisplay={fmtDb}
                      formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                      onChange={(v) =>
                        applySection(
                          (c) => {
                            c.bus_comp!.enabled = true;
                            c.bus_comp!.makeup_db = v;
                          },
                          "Bus Makeup",
                          "show:bc_mkp",
                          true
                        )
                      }
                      {...gestureProps("show:bc_mkp", "Bus Makeup")}
                    />
                    <RotaryKnob
                      label="SC HPF"
                      value={bus.sc_hpf_hz}
                      min={20}
                      max={250}
                      step={5}
                      defaultValue={80}
                      scale="log"
                      inactive={bus.sc_hpf_hz <= 20.5}
                      knobStyle="ssl"
                      plateTone="dark"
                      accent="steel"
                      size="sm"
                      disabled={locked}
                      formatDisplay={(v) => (v <= 20.5 ? "Off" : fmtHz(v))}
                      formatEditInitial={(v) => String(Math.round(v))}
                      onChange={(v) =>
                        applySection(
                          (c) => {
                            c.bus_comp!.enabled = true;
                            c.bus_comp!.sc_hpf_hz = v;
                          },
                          "Bus SC HPF",
                          "show:bc_sc",
                          true
                        )
                      }
                      {...gestureProps("show:bc_sc", "Bus SC HPF")}
                    />
                    <RotaryKnob
                      label="Mix"
                      value={bus.mix}
                      min={0}
                      max={1}
                      step={0.02}
                      defaultValue={1}
                      knobStyle="ssl"
                      plateTone="dark"
                      accent="steel"
                      size="sm"
                      disabled={locked}
                      formatDisplay={fmtPct}
                      formatEditInitial={(v) => String(Math.round(v * 100))}
                      parseInput={(raw) => parsePercentInput(raw, 0, 1)}
                      onChange={(v) =>
                        applySection(
                          (c) => {
                            c.bus_comp!.enabled = true;
                            c.bus_comp!.mix = v;
                          },
                          "Bus Mix",
                          "show:bc_mix",
                          true
                        )
                      }
                      {...gestureProps("show:bc_mix", "Bus Mix")}
                    />
                  </div>
                )}
              </RackModuleBay>
            );
          }

          // multiband (Tube-Tech SMC 2B)
          const mbPresetsBar = (
            <SteppedSwitchButton
              variant="preset"
              prefix="Mode"
              options={MB_PRESET_OPTIONS}
              value={activeMbPreset}
              disabled={locked}
              ariaLabel="Multibanda Mode"
              onChange={(nextId) => {
                const preset = MULTIBAND_PRESETS.find((p) => p.id === nextId);
                if (!preset) return;
                applyChain(applyMultibandPreset(cfg, preset), `Multibanda ${preset.label}`);
              }}
            />
          );

          return (
            <RackModuleBay
              slotIndex={slotIdx}
              totalReorderable={4}
              title={MODULE_TITLES.multiband}
              moduleKind="multiband"
              enabled={cfg.enabled && cfg.mb_enabled}
              customized={custom}
              disabled={locked}
              presetsBar={mbPresetsBar}
              {...ctrls}
              autoMakeup={cfg.mb_auto_makeup !== false}
              onToggleAutoMakeup={() => {
                const nextVal = cfg.mb_auto_makeup === false;
                applySection(
                  (c) => {
                    c.mb_auto_makeup = nextVal;
                  },
                  `${nextVal ? "Ligar" : "Desligar"} Auto Makeup Multibanda`
                );
              }}
              onToggleEnabled={() =>
                applyChain(
                  {
                    ...cfg,
                    enabled: !cfg.mb_enabled ? true : cfg.enabled,
                    limiter_enabled: true,
                    mb_enabled: !cfg.mb_enabled,
                  },
                  `${cfg.mb_enabled ? "Desligar" : "Ligar"} Multibanda`
                )
              }
              onResetSection={() =>
                applyChain(resetMasterChainSection(cfg, "multiband"), "Zerar Multibanda")
              }
              meterStrip={
                <div className="rack-led-row three">
                  <MasterBandGrMeter engine={engine} band="low" label="Low" compact />
                  <MasterBandGrMeter engine={engine} band="mid" label="Mid" compact />
                  <MasterBandGrMeter engine={engine} band="high" label="High" compact />
                </div>
              }
            >
              {viewMode === "simple" ? (
                <div className="rack-card-basic-top">
                  <div className="rack-basic-info">
                    <span className="rack-basic-tag">3-Band Control</span>
                    <span className="rack-basic-desc">
                      Equilíbrio automático de graves, médios e agudos
                    </span>
                  </div>
                  <RotaryKnob
                    label="Amount"
                    value={simpleVals.protection}
                    min={0}
                    max={1}
                    step={0.02}
                    defaultValue={0}
                    knobStyle="aphex"
                    plateTone="dark"
                    accent="tubetech"
                    size="xl"
                    disabled={locked}
                    ariaLabel="Multibanda Amount"
                    formatDisplay={fmtPct}
                    formatEditInitial={(v) => String(Math.round(v * 100))}
                    parseInput={(raw) => parsePercentInput(raw, 0, 1)}
                    onChange={(v) =>
                      applyChain(
                        applySimpleMasterMacro(cfg, { protection: v }),
                        "Multibanda Amount",
                        "show:mb_prot",
                        true
                      )
                    }
                    {...gestureProps("show:mb_prot", "Multibanda Amount")}
                  />
                </div>
              ) : (
                <div className="rack-mb-grid">
                  <div className="rack-mb-row">
                    <RotaryKnob
                      label="Low Xover"
                      value={cfg.mb_f_low_hz}
                      min={60}
                      max={800}
                      step={10}
                      defaultValue={200}
                      scale="log"
                      knobStyle="aphex"
                      plateTone="dark"
                      accent="tubetech"
                      size="sm"
                      disabled={locked}
                      formatDisplay={fmtHz}
                      formatEditInitial={(v) => String(Math.round(v))}
                      onChange={(v) =>
                        applySection(
                          (c) => {
                            c.mb_f_low_hz = v;
                          },
                          "Low Xover",
                          "show:f1",
                          true
                        )
                      }
                      {...gestureProps("show:f1", "Low Xover")}
                    />
                    <RotaryKnob
                      label="High Xover"
                      value={cfg.mb_f_high_hz}
                      min={1000}
                      max={12000}
                      step={50}
                      defaultValue={2500}
                      scale="log"
                      knobStyle="aphex"
                      plateTone="dark"
                      accent="tubetech"
                      size="sm"
                      disabled={locked}
                      formatDisplay={fmtHz}
                      formatEditInitial={(v) => String(Math.round(v))}
                      onChange={(v) =>
                        applySection(
                          (c) => {
                            c.mb_f_high_hz = Math.max(c.mb_f_low_hz * 2, v);
                          },
                          "High Xover",
                          "show:f2",
                          true
                        )
                      }
                      {...gestureProps("show:f2", "High Xover")}
                    />
                  </div>
                  <div className="rack-mb-row">
                    {(
                      [
                        ["Low Thresh", "band_low"],
                        ["Mid Thresh", "band_mid"],
                        ["High Thresh", "band_high"],
                      ] as const
                    ).map(([label, key]) => (
                      <RotaryKnob
                        key={key}
                        label={label}
                        value={cfg[key].threshold_db}
                        min={-36}
                        max={0}
                        step={0.5}
                        defaultValue={-6}
                        knobStyle="aphex"
                        plateTone="dark"
                        accent="tubetech"
                        size="sm"
                        disabled={locked}
                        formatDisplay={fmtDb}
                        formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                        onChange={(v) =>
                          applySection(
                            (c) => {
                              c.mb_enabled = true;
                              c[key].threshold_db = v;
                            },
                            `Multibanda ${label}`,
                            `show:${key}`,
                            true
                          )
                        }
                        {...gestureProps(`show:${key}`, `Multibanda ${label}`)}
                      />
                    ))}
                  </div>
                </div>
              )}
            </RackModuleBay>
          );
        }}
        pinnedLast={
          <RackModuleBay
            slotIndex={4}
            totalReorderable={4}
            title="Limiter"
            moduleKind="limiter"
            enabled={cfg.enabled}
            pinned
            alwaysOnWhenMasterActive
            disabled={locked}
            presetsBar={
              <SteppedSwitchButton
                variant="preset"
                prefix="Ceiling"
                options={LIMITER_PRESET_OPTIONS}
                value={activeLimPreset}
                disabled={locked}
                ariaLabel="Limiter Ceiling Preset"
                onChange={(nextId) => {
                  const preset = LIMITER_PRESETS.find((p) => p.id === nextId);
                  if (!preset) return;
                  applyChain(applyLimiterPreset(cfg, preset), `Limiter ${preset.label}`);
                }}
              />
            }
            onResetSection={() =>
              applyChain(resetMasterChainSection(cfg, "limiter"), "Zerar Limiter")
            }
            layout="stacked"
            meterStrip={
              <div className="rack-led-row two">
                <MasterBandGrMeter engine={engine} band="limiter" label="GR" compact />
                <MasterTruePeakMeter engine={engine} ceilingDbtp={cfg.limiter_ceiling_dbtp} compact />
              </div>
            }
          >
            <div className="rack-card-basic-top">
              <div className="rack-basic-info">
                <span className="rack-basic-tag">Final Stage</span>
                <span className="rack-basic-desc">
                  Sempre no final · Protege contra distorção
                </span>
              </div>
              <RotaryKnob
                label="Ceiling"
                value={cfg.limiter_ceiling_dbtp}
                min={-6}
                max={-0.1}
                step={0.1}
                defaultValue={-1.0}
                knobStyle="la2a"
                plateTone="dark"
                accent="amber"
                size="xl"
                disabled={locked}
                formatDisplay={(v) => `${v.toFixed(1).replace(".", ",")} dBTP`}
                formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                onChange={(v) =>
                  applySection(
                    (c) => {
                      c.limiter_enabled = true;
                      c.limiter_ceiling_dbtp = v;
                    },
                    "Limiter Ceiling",
                    "show:ceil",
                    true
                  )
                }
                {...gestureProps("show:ceil", "Limiter Ceiling")}
              />
            </div>
          </RackModuleBay>
        }
      />
    </AnalogRackModal>
  );
};
