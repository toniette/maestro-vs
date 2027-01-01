import React, { useEffect, useRef, useState } from "react";
import type { EqBandFilterType, EqParams, EqSatMode, MasterEqParams } from "../../types";
import type { MultitrackAudioEngine, RtaTarget } from "../../audio/MultitrackAudioEngine";
import {
  EQ_BAND_META,
  canonicalEqSlope,
  cycleEqSlope,
  formatEqSlopeLabel,
  isEqHpfEnabled,
  isEqLpfEnabled,
  isEqSatEnabled,
  stepEqSlope,
} from "../../utils/dspParams";
import { parsePercentInput } from "../EditableSlider";
import type { RackViewMode } from "./AnalogRackModal";
import { EqCurvePreview } from "./EqCurvePreview";
import { EqGraphModal } from "./EqGraphModal";
import {
  coerceBandQForType,
  EQ_GAIN_LIMIT_DB,
  getBandQBounds,
  NOTCH_Q_DEFAULT,
  NOTCH_Q_MAX,
  NOTCH_Q_MIN,
} from "./eqGraphMath";
import { FilterCurveIcon } from "./FilterCurveIcon";
import {
  consumeWheelTick,
  createWheelAccumulator,
  createWheelGestureCoalescer,
  ensureRackBodyScrollTracker,
  isRackBodyScrollLocked,
} from "./knobWheel";
import {
  RackModuleBay,
  type RackBayControls,
  type RackGestureHandlers,
} from "./RackModuleBay";
import { RotaryKnob } from "./RotaryKnob";
import { SteppedSwitchButton, type SteppedSwitchOption } from "./SteppedSwitchButton";
import { fmtDb, fmtHz, fmtPct } from "./rackFormat";

const BAND_TYPE_OPTIONS: readonly SteppedSwitchOption<EqBandFilterType>[] = [
  { value: "bell", label: "Bell" },
  { value: "low_shelf", label: "Low Shelf" },
  { value: "high_shelf", label: "High Shelf" },
  { value: "notch", label: "Notch" },
];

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

export interface EqPatchOptions {
  fieldKey: string;
  label: string;
  continuous?: boolean;
}

export type EqualizerBayControls = RackBayControls;

export interface EqualizerRackModuleProps {
  slotIndex: number;
  totalReorderable: number;
  eq: EqParams | MasterEqParams;
  enabled: boolean;
  customized: boolean;
  disabled: boolean;
  viewMode: RackViewMode;
  scopeLabel: string;
  ariaScope?: "suffix" | "prefix";
  engine?: MultitrackAudioEngine | null;
  rtaTarget?: RtaTarget;
  defaultSatMode: EqSatMode;
  presetOptions: readonly SteppedSwitchOption<string>[];
  activePresetId: string | null;
  onSelectPreset: (presetId: string) => void;
  bayControls: EqualizerBayControls;
  onToggleEnabled: () => void;
  onResetSection: () => void;
  onToggleAutoMakeup: (nextVal: boolean) => void;
  onSimpleBandGainChange: (bandIdx: 0 | 1 | 2 | 3, gainDb: number) => void;
  onPatchEq: (updater: (eq: EqParams | MasterEqParams) => void, opts: EqPatchOptions) => void;
  getGestureProps: (fieldKey: string, label: string) => RackGestureHandlers;
}

const EqualizerRackModuleInner: React.FC<EqualizerRackModuleProps> = ({
  slotIndex,
  totalReorderable,
  eq,
  enabled,
  customized,
  disabled,
  viewMode,
  scopeLabel,
  ariaScope = "suffix",
  engine = null,
  rtaTarget,
  defaultSatMode,
  presetOptions,
  activePresetId,
  onSelectPreset,
  bayControls,
  onToggleEnabled,
  onResetSection,
  onToggleAutoMakeup,
  onSimpleBandGainChange,
  onPatchEq,
  getGestureProps,
}) => {
  const [graphExpanded, setGraphExpanded] = useState(false);

  const hpfEnabled = isEqHpfEnabled(eq);
  const lpfEnabled = isEqLpfEnabled(eq);
  const hpfSlope = canonicalEqSlope(eq.hpf_slope);
  const lpfSlope = canonicalEqSlope(eq.lpf_slope);
  const satEnabled = isEqSatEnabled(eq);
  const satDrive = eq.sat_drive ?? 0;
  const satMode: EqSatMode = eq.sat_mode ?? defaultSatMode;

  const isPrefix = ariaScope === "prefix";
  const scopedAria = (name: string) => (isPrefix ? `${scopeLabel} ${name}` : `${name} (${scopeLabel})`);
  const simpleGainAria = (bandLabel: string) =>
    isPrefix ? `${scopeLabel} ${bandLabel} Gain` : `${bandLabel} Gain (${scopeLabel})`;
  const advBandAria = (bandLabel: string, param: string) =>
    isPrefix ? `${scopeLabel} ${bandLabel} ${param}` : `${bandLabel} ${param}`;
  const presetAria = isPrefix ? "Equalizador Preset" : `EQ Preset (${scopeLabel})`;
  const preampAria = isPrefix
    ? `Modo de pré-amplificação do ${scopeLabel}`
    : `Modo de pré-amplificação (${scopeLabel})`;

  const hpfSlopeBtnRef = useRef<HTMLButtonElement | null>(null);
  const lpfSlopeBtnRef = useRef<HTMLButtonElement | null>(null);
  const hpfWheelAccRef = useRef(createWheelAccumulator());
  const lpfWheelAccRef = useRef(createWheelAccumulator());

  const slopeStateRef = useRef({
    hpfSlope,
    lpfSlope,
    disabled,
    isPrefix,
    scopeLabel,
    onPatchEq,
    getGestureProps,
  });
  slopeStateRef.current = {
    hpfSlope,
    lpfSlope,
    disabled,
    isPrefix,
    scopeLabel,
    onPatchEq,
    getGestureProps,
  };

  const hpfSlopeWheelCoalescerRef = useRef(
    createWheelGestureCoalescer(
      () => {
        const s = slopeStateRef.current;
        s.getGestureProps("hpf_slope", s.isPrefix ? "Master HPF Slope" : `HPF Slope (${s.scopeLabel})`).onGestureStart?.();
      },
      () => {
        const s = slopeStateRef.current;
        s.getGestureProps("hpf_slope", s.isPrefix ? "Master HPF Slope" : `HPF Slope (${s.scopeLabel})`).onGestureEnd?.();
      }
    )
  );
  const lpfSlopeWheelCoalescerRef = useRef(
    createWheelGestureCoalescer(
      () => {
        const s = slopeStateRef.current;
        s.getGestureProps("lpf_slope", s.isPrefix ? "Master LPF Slope" : `LPF Slope (${s.scopeLabel})`).onGestureStart?.();
      },
      () => {
        const s = slopeStateRef.current;
        s.getGestureProps("lpf_slope", s.isPrefix ? "Master LPF Slope" : `LPF Slope (${s.scopeLabel})`).onGestureEnd?.();
      }
    )
  );

  const applyFilterSlopeStep = (which: "hpf" | "lpf", dir: 1 | -1) => {
    const s = slopeStateRef.current;
    if (s.disabled) return;
    const curSlope = which === "hpf" ? s.hpfSlope : s.lpfSlope;
    const nextSlope = stepEqSlope(curSlope, dir);
    if (nextSlope === curSlope) return;
    s.onPatchEq(
      (cur) => {
        if (which === "hpf") cur.hpf_slope = nextSlope;
        else cur.lpf_slope = nextSlope;
      },
      {
        fieldKey: `${which}_slope`,
        label: s.isPrefix
          ? `Master ${which.toUpperCase()} Slope`
          : `${which.toUpperCase()} Slope (${s.scopeLabel})`,
        continuous: true,
      }
    );
  };

  const applyFilterSlopeCycle = (which: "hpf" | "lpf") => {
    const s = slopeStateRef.current;
    if (s.disabled) return;
    const curSlope = which === "hpf" ? s.hpfSlope : s.lpfSlope;
    const nextSlope = cycleEqSlope(curSlope);
    s.onPatchEq(
      (cur) => {
        if (which === "hpf") cur.hpf_slope = nextSlope;
        else cur.lpf_slope = nextSlope;
      },
      {
        fieldKey: `${which}_slope`,
        label: s.isPrefix
          ? `Master ${which.toUpperCase()} ${formatEqSlopeLabel(nextSlope)}`
          : `${which.toUpperCase()} ${formatEqSlopeLabel(nextSlope)} (${s.scopeLabel})`,
        continuous: false,
      }
    );
  };

  useEffect(() => {
    const hc = hpfSlopeWheelCoalescerRef.current;
    const lc = lpfSlopeWheelCoalescerRef.current;
    return () => {
      hc.flush();
      lc.flush();
    };
  }, []);

  useEffect(() => {
    if (viewMode !== "advanced") return;
    const bindWheel = (
      el: HTMLButtonElement | null,
      which: "hpf" | "lpf",
      accRef: React.MutableRefObject<ReturnType<typeof createWheelAccumulator>>,
      coalescer: ReturnType<typeof createWheelGestureCoalescer>
    ) => {
      if (!el) return undefined;
      const rackBody = ensureRackBodyScrollTracker(el);
      const onWheel = (e: WheelEvent) => {
        if (slopeStateRef.current.disabled) return;
        if (isRackBodyScrollLocked(rackBody)) return;
        e.preventDefault();
        e.stopPropagation();
        const dir = consumeWheelTick(accRef.current, e.deltaY, e.deltaMode);
        if (dir === 0) return;
        coalescer.touch();
        applyFilterSlopeStep(which, dir);
      };
      el.addEventListener("wheel", onWheel, { passive: false });
      return () => el.removeEventListener("wheel", onWheel);
    };
    const cleanupHpf = bindWheel(
      hpfSlopeBtnRef.current,
      "hpf",
      hpfWheelAccRef,
      hpfSlopeWheelCoalescerRef.current
    );
    const cleanupLpf = bindWheel(
      lpfSlopeBtnRef.current,
      "lpf",
      lpfWheelAccRef,
      lpfSlopeWheelCoalescerRef.current
    );
    return () => {
      cleanupHpf?.();
      cleanupLpf?.();
    };
  }, [viewMode]);

  const eqPresetsBar = (
    <SteppedSwitchButton
      variant="preset"
      prefix="Preset"
      options={presetOptions}
      value={activePresetId}
      disabled={disabled}
      ariaLabel={presetAria}
      onChange={onSelectPreset}
    />
  );

  return (
    <RackModuleBay
      slotIndex={slotIndex}
      totalReorderable={totalReorderable}
      title="Equalizador"
      moduleKind="eq"
      enabled={enabled}
      customized={customized}
      disabled={disabled}
      presetsBar={eqPresetsBar}
      {...bayControls}
      autoMakeup={eq.auto_makeup !== false}
      onToggleAutoMakeup={() => onToggleAutoMakeup(eq.auto_makeup === false)}
      onToggleEnabled={onToggleEnabled}
      onResetSection={onResetSection}
    >
      <EqCurvePreview
        eq={
          viewMode === "simple"
            ? {
                ...eq,
                bands: eq.bands.map((b, i) =>
                  i === 0
                    ? { ...b, filter_type: "low_shelf" as EqBandFilterType }
                    : i === 3
                      ? { ...b, filter_type: "high_shelf" as EqBandFilterType }
                      : b
                ),
              }
            : eq
        }
        enabled={enabled}
        paused={graphExpanded}
        onExpand={() => setGraphExpanded(true)}
      />
      {graphExpanded && (
        <EqGraphModal
          eq={eq}
          enabled={enabled}
          disabled={disabled}
          scopeLabel={scopeLabel}
          ariaScope={ariaScope}
          engine={engine}
          rtaTarget={rtaTarget}
          presetOptions={presetOptions}
          activePresetId={activePresetId}
          onSelectPreset={onSelectPreset}
          onToggleEnabled={onToggleEnabled}
          onResetSection={onResetSection}
          onToggleAutoMakeup={onToggleAutoMakeup}
          onPatchEq={onPatchEq}
          getGestureProps={getGestureProps}
          onClose={() => setGraphExpanded(false)}
        />
      )}
      {viewMode === "simple" ? (
        <div className="rack-eq-ssl-simple">
          {SSL_EQ_DISPLAY_INDICES.map((bi, dispIdx) => {
            const meta = EQ_BAND_META[bi];
            const band = eq.bands[bi];
            const displayType: EqBandFilterType =
              bi === 0 ? "low_shelf" : bi === 3 ? "high_shelf" : (band.filter_type ?? "bell");
            const isNotch = bi !== 0 && bi !== 3 && displayType === "notch";
            const gestureLabel = isPrefix
              ? `${scopeLabel} ${meta.label}`
              : `Equalizador ${meta.label} (${scopeLabel})`;
            return (
              <div
                key={meta.key}
                className={`rack-eq-ssl-quad ${meta.bandClass} q-${dispIdx}`}
              >
                <div className="rack-eq-band-header">
                  <span className="rack-eq-ssl-code">{SSL_BAND_CODE[meta.key]}</span>
                  <span className="rack-eq-band-label">{meta.label}</span>
                  <FilterCurveIcon kind={displayType} color={meta.color} />
                </div>
                {isNotch ? (
                  <RotaryKnob
                    label="Q"
                    value={band.q}
                    min={NOTCH_Q_MIN}
                    max={NOTCH_Q_MAX}
                    step={0.1}
                    defaultValue={NOTCH_Q_DEFAULT}
                    scale="log"
                    knobStyle="ssl"
                    plateTone="light"
                    accent={meta.accent}
                    inactive={!enabled}
                    keepCapColor
                    size="xl"
                    disabled={disabled}
                    title="Largura do corte Notch (menor = mais largo, maior = mais cirúrgico)"
                    ariaLabel={isPrefix ? `${scopeLabel} ${meta.label} Q` : `${meta.label} Q (${scopeLabel})`}
                    formatDisplay={(v) => v.toFixed(1).replace(".", ",")}
                    formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                    onChange={(v) =>
                      onPatchEq(
                        (cur) => {
                          cur.enabled = true;
                          cur.bands[bi].q = v;
                        },
                        {
                          fieldKey: `b${bi + 1}q`,
                          label: isPrefix
                            ? `Master EQ ${meta.label} Q`
                            : `EQ ${meta.label} Q (${scopeLabel})`,
                          continuous: true,
                        }
                      )
                    }
                    {...getGestureProps(`eq_b${bi + 1}_q`, gestureLabel)}
                  />
                ) : (
                  <RotaryKnob
                    label="Gain"
                    value={band.gain_db}
                    min={-EQ_GAIN_LIMIT_DB}
                    max={EQ_GAIN_LIMIT_DB}
                    step={0.5}
                    defaultValue={0}
                    bipolar
                    knobStyle="ssl"
                    plateTone="light"
                    accent={meta.accent}
                    inactive={!enabled}
                    keepCapColor
                    size="xl"
                    disabled={disabled}
                    ariaLabel={simpleGainAria(meta.label)}
                    formatDisplay={fmtDb}
                    formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                    onChange={(v) => onSimpleBandGainChange(bi, v)}
                    {...getGestureProps(`eq_b${bi + 1}`, gestureLabel)}
                  />
                )}
                <div className="rack-eq-band-foot">
                  <span className="rack-eq-band-sub">{fmtHz(band.hz)}</span>
                  {displayType === "notch" && (
                    <span className="rack-eq-type-badge" style={{ color: meta.color }}>
                      {BAND_TYPE_BADGE[displayType]}
                    </span>
                  )}
                </div>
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
                <span className="rack-eq-band-label">Filtros</span>
              </div>
              <div className="rack-eq-slope-stack">
                <button
                  ref={hpfSlopeBtnRef}
                  type="button"
                  className={`rack-eq-slope-pill${hpfEnabled ? "" : " is-off"}`}
                  disabled={disabled}
                  aria-label={scopedAria(`HPF Inclinação: ${formatEqSlopeLabel(hpfSlope)}`)}
                  title={`HPF: ${formatEqSlopeLabel(hpfSlope)} · Roda do mouse ou clique para alternar (6/12/18/24/36/48 dB/oct)`}
                  onClick={() => applyFilterSlopeCycle("hpf")}
                >
                  <span className="slope-tag-key">HP</span>
                  <span className="slope-tag-val">{formatEqSlopeLabel(hpfSlope)}</span>
                </button>
                <button
                  ref={lpfSlopeBtnRef}
                  type="button"
                  className={`rack-eq-slope-pill${lpfEnabled ? "" : " is-off"}`}
                  disabled={disabled}
                  aria-label={scopedAria(`LPF Inclinação: ${formatEqSlopeLabel(lpfSlope)}`)}
                  title={`LPF: ${formatEqSlopeLabel(lpfSlope)} · Roda do mouse ou clique para alternar (6/12/18/24/36/48 dB/oct)`}
                  onClick={() => applyFilterSlopeCycle("lpf")}
                >
                  <span className="slope-tag-key">LP</span>
                  <span className="slope-tag-val">{formatEqSlopeLabel(lpfSlope)}</span>
                </button>
              </div>
            </div>

            <div className="rack-eq-ssl-cluster">
              <div className="ssl-pos-freq">
                <RotaryKnob
                  label="HPF"
                  value={eq.hpf_hz}
                  min={20}
                  max={400}
                  step={1}
                  defaultValue={20}
                  scale="log"
                  knobStyle="ssl"
                  plateTone="light"
                  accent="ssl-brass"
                  inactive={!hpfEnabled}
                  keepCapColor
                  size="md"
                  disabled={disabled}
                  ariaLabel={scopedAria("HPF")}
                  title={`HPF: ${fmtHz(eq.hpf_hz)} · ${formatEqSlopeLabel(hpfSlope)} · Arraste ↑↓: freq · Roda do mouse: inclinação (6/12/18/24/36/48 dB/oct)`}
                  toggleEnabled={hpfEnabled}
                  toggleTitle={hpfEnabled ? "Desligar HPF (mantém frequência)" : "Ligar HPF"}
                  commitOnUnchangedEdit={!hpfEnabled}
                  onWheelStep={(dir) => applyFilterSlopeStep("hpf", dir)}
                  onToggleEnabled={() =>
                    onPatchEq(
                      (cur) => {
                        const nextOn = !hpfEnabled;
                        cur.hpf_enabled = nextOn;
                        if (nextOn) cur.enabled = true;
                      },
                      {
                        fieldKey: "hpf_enabled",
                        label: isPrefix
                          ? `${hpfEnabled ? "Desligar" : "Ligar"} Master HPF`
                          : `${hpfEnabled ? "Desligar" : "Ligar"} HPF (${scopeLabel})`,
                        continuous: false,
                      }
                    )
                  }
                  formatDisplay={fmtHz}
                  formatEditInitial={(v) => String(Math.round(v))}
                  onChange={(v) =>
                    onPatchEq(
                      (cur) => {
                        cur.enabled = true;
                        cur.hpf_enabled = true;
                        cur.hpf_hz = v;
                      },
                      { fieldKey: "hpf", label: isPrefix ? "Master HPF" : `HPF (${scopeLabel})`, continuous: true }
                    )
                  }
                  {...getGestureProps("hpf_slope", isPrefix ? "Master HPF Slope" : `HPF Slope (${scopeLabel})`)}
                />
              </div>
              <div className="ssl-pos-q">
                <RotaryKnob
                  label="LPF"
                  value={eq.lpf_hz}
                  min={1500}
                  max={20000}
                  step={10}
                  defaultValue={20000}
                  scale="log"
                  knobStyle="ssl"
                  plateTone="light"
                  accent="ssl-brass"
                  invertedArc
                  inactive={!lpfEnabled}
                  keepCapColor
                  size="md"
                  disabled={disabled}
                  ariaLabel={scopedAria("LPF")}
                  title={`LPF: ${fmtHz(eq.lpf_hz)} · ${formatEqSlopeLabel(lpfSlope)} · Arraste ↑↓: freq · Roda do mouse: inclinação (6/12/18/24/36/48 dB/oct)`}
                  toggleEnabled={lpfEnabled}
                  toggleTitle={lpfEnabled ? "Desligar LPF (mantém frequência)" : "Ligar LPF"}
                  commitOnUnchangedEdit={!lpfEnabled}
                  onWheelStep={(dir) => applyFilterSlopeStep("lpf", dir)}
                  onToggleEnabled={() =>
                    onPatchEq(
                      (cur) => {
                        const nextOn = !lpfEnabled;
                        cur.lpf_enabled = nextOn;
                        if (nextOn) cur.enabled = true;
                      },
                      {
                        fieldKey: "lpf_enabled",
                        label: isPrefix
                          ? `${lpfEnabled ? "Desligar" : "Ligar"} Master LPF`
                          : `${lpfEnabled ? "Desligar" : "Ligar"} LPF (${scopeLabel})`,
                        continuous: false,
                      }
                    )
                  }
                  formatDisplay={fmtHz}
                  formatEditInitial={(v) => String(Math.round(v))}
                  onChange={(v) =>
                    onPatchEq(
                      (cur) => {
                        cur.enabled = true;
                        cur.lpf_enabled = true;
                        cur.lpf_hz = v;
                      },
                      { fieldKey: "lpf", label: isPrefix ? "Master LPF" : `LPF (${scopeLabel})`, continuous: true }
                    )
                  }
                  {...getGestureProps("lpf_slope", isPrefix ? "Master LPF Slope" : `LPF Slope (${scopeLabel})`)}
                />
              </div>
              <div className="ssl-pos-gain ssl-drive-cell">
                <RotaryKnob
                  label="Drive"
                  value={satDrive}
                  min={0}
                  max={1}
                  step={0.01}
                  defaultValue={0}
                  knobStyle="ssl"
                  plateTone="light"
                  accent={satMode === "tube" ? "ssl-orange" : "ssl-blue"}
                  inactive={!satEnabled}
                  keepCapColor
                  size="md"
                  disabled={disabled}
                  ariaLabel={scopedAria("EQ Drive")}
                  toggleEnabled={satEnabled}
                  toggleTitle={satEnabled ? "Desligar Drive (mantém valor)" : "Ligar Drive"}
                  commitOnUnchangedEdit={!satEnabled}
                  onToggleEnabled={() =>
                    onPatchEq(
                      (cur) => {
                        const nextOn = !satEnabled;
                        cur.sat_enabled = nextOn;
                        if (nextOn) cur.enabled = true;
                      },
                      {
                        fieldKey: "eq_sat_enabled",
                        label: isPrefix
                          ? `${satEnabled ? "Desligar" : "Ligar"} Master Drive`
                          : `${satEnabled ? "Desligar" : "Ligar"} EQ Drive (${scopeLabel})`,
                        continuous: false,
                      }
                    )
                  }
                  formatDisplay={fmtPct}
                  formatEditInitial={(v) => String(Math.round(v * 100))}
                  parseInput={(raw) => parsePercentInput(raw, 0, 1)}
                  onChange={(v) =>
                    onPatchEq(
                      (cur) => {
                        cur.enabled = true;
                        cur.sat_drive = v;
                        cur.sat_enabled = v > 0.005;
                      },
                      {
                        fieldKey: "eq_sat",
                        label: isPrefix ? "Master Drive" : `EQ Drive (${scopeLabel})`,
                        continuous: true,
                      }
                    )
                  }
                  {...getGestureProps("eq_sat", isPrefix ? "Master Drive" : `EQ Drive (${scopeLabel})`)}
                />
                <label
                  className={`rack-eq-sat-switch${satMode === "tube" ? " is-tube" : " is-trans"}${disabled ? " disabled" : ""}`}
                  title="Saturação do pré-amplificador: Tube (Válvula) ou Transistor"
                >
                  <input
                    type="checkbox"
                    checked={satMode === "tube"}
                    disabled={disabled}
                    aria-label={preampAria}
                    onChange={(e) => {
                      const nextMode: EqSatMode = e.target.checked ? "tube" : "transistor";
                      onPatchEq(
                        (cur) => {
                          cur.enabled = true;
                          cur.sat_mode = nextMode;
                        },
                        {
                          fieldKey: "eq_sat_mode",
                          label: isPrefix
                            ? "Master Preamp Mode"
                            : `EQ Preamp ${nextMode} (${scopeLabel})`,
                          continuous: false,
                        }
                      );
                    }}
                  />
                  <span className="eq-sat-bat-toggle" aria-hidden="true">
                    <span className="eq-sat-bat-nut" />
                    <span className="eq-sat-bat-lever" />
                  </span>
                  <span className="eq-sat-switch-text">
                    <span className={satMode === "tube" ? "is-active" : ""}>TUBE</span>
                    <span className={satMode === "transistor" ? "is-active" : ""}>TRNS</span>
                  </span>
                </label>
              </div>
            </div>
          </div>

          <div className="rack-eq-ssl-chain">
            {SSL_EQ_DISPLAY_INDICES.map((idx) => {
              const meta = EQ_BAND_META[idx];
              const band = eq.bands[idx];
              const bType: EqBandFilterType = band.filter_type ?? "bell";
              const isNotch = bType === "notch";
              const qBounds = getBandQBounds(bType);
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
                      disabled={disabled}
                      accentColor={meta.color}
                      icon={<FilterCurveIcon kind={bType} color={meta.color} />}
                      ariaLabel={scopedAria(`${meta.label} Type`)}
                      onChange={(nextType) =>
                        onPatchEq(
                          (cur) => {
                            cur.enabled = true;
                            cur.bands[idx].filter_type = nextType;
                            cur.bands[idx].q = coerceBandQForType(cur.bands[idx].q, nextType, meta.q);
                          },
                          {
                            fieldKey: `b${idx + 1}_type`,
                            label: isPrefix
                              ? `Master EQ ${meta.label} ${nextType}`
                              : `EQ ${meta.label} ${nextType} (${scopeLabel})`,
                            continuous: false,
                          }
                        )
                      }
                    />
                  </div>
                  <div className="rack-eq-ssl-cluster">
                    <div className="ssl-pos-freq">
                      <RotaryKnob
                        label="Freq"
                        value={band.hz}
                        min={meta.minHz}
                        max={meta.maxHz}
                        step={1}
                        defaultValue={meta.hz}
                        scale="log"
                        knobStyle="ssl"
                        plateTone="light"
                        accent={meta.accent}
                        size="md"
                        disabled={disabled}
                        ariaLabel={advBandAria(meta.label, "Freq")}
                        formatDisplay={fmtHz}
                        formatEditInitial={(v) => String(Math.round(v))}
                        onChange={(v) =>
                          onPatchEq(
                            (cur) => {
                              cur.enabled = true;
                              cur.bands[idx].hz = v;
                            },
                            {
                              fieldKey: `b${idx + 1}f`,
                              label: isPrefix
                                ? `Master Freq ${meta.label}`
                                : `EQ ${meta.label} Freq (${scopeLabel})`,
                              continuous: true,
                            }
                          )
                        }
                        {...getGestureProps(
                          `b${idx + 1}f`,
                          isPrefix
                            ? `Master EQ ${meta.label} Freq`
                            : `EQ ${meta.label} Freq (${scopeLabel})`
                        )}
                      />
                    </div>
                    <div className="ssl-pos-q">
                      <RotaryKnob
                        label="Q"
                        value={band.q}
                        min={qBounds.min}
                        max={qBounds.max}
                        step={0.1}
                        defaultValue={qBounds.defaultQ}
                        scale="log"
                        knobStyle="ssl"
                        plateTone="light"
                        accent={meta.accent}
                        size="md"
                        disabled={disabled}
                        ariaLabel={advBandAria(meta.label, "Q")}
                        formatDisplay={(v) => v.toFixed(1).replace(".", ",")}
                        formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                        onChange={(v) =>
                          onPatchEq(
                            (cur) => {
                              cur.enabled = true;
                              cur.bands[idx].q = v;
                            },
                            {
                              fieldKey: `b${idx + 1}q`,
                              label: isPrefix
                                ? `Master Q ${meta.label}`
                                : `EQ ${meta.label} Q (${scopeLabel})`,
                              continuous: true,
                            }
                          )
                        }
                        {...getGestureProps(
                          `b${idx + 1}q`,
                          isPrefix
                            ? `Master EQ ${meta.label} Q`
                            : `EQ ${meta.label} Q (${scopeLabel})`
                        )}
                      />
                    </div>
                    <div className="ssl-pos-gain">
                      <RotaryKnob
                        label="Gain"
                        value={band.gain_db}
                        min={-EQ_GAIN_LIMIT_DB}
                        max={EQ_GAIN_LIMIT_DB}
                        step={0.5}
                        defaultValue={0}
                        bipolar
                        knobStyle="ssl"
                        plateTone="light"
                        accent={meta.accent}
                        size="md"
                        inactive={isNotch}
                        disabled={disabled || isNotch}
                        title={isNotch ? "Notch possui corte profundo fixo" : undefined}
                        ariaLabel={advBandAria(meta.label, "Gain")}
                        formatDisplay={isNotch ? () => "Cut" : fmtDb}
                        formatEditInitial={(v) => v.toFixed(1).replace(".", ",")}
                        onChange={(v) =>
                          onPatchEq(
                            (cur) => {
                              cur.enabled = true;
                              cur.bands[idx].gain_db = v;
                            },
                            {
                              fieldKey: `b${idx + 1}g`,
                              label: isPrefix
                                ? `Master EQ ${meta.label}`
                                : `EQ ${meta.label} Gain (${scopeLabel})`,
                              continuous: true,
                            }
                          )
                        }
                        {...getGestureProps(
                          `b${idx + 1}g`,
                          isPrefix
                            ? `Master EQ ${meta.label} Gain`
                            : `EQ ${meta.label} Gain (${scopeLabel})`
                        )}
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
};

export const EqualizerRackModule = React.memo(EqualizerRackModuleInner);
EqualizerRackModule.displayName = "EqualizerRackModule";
