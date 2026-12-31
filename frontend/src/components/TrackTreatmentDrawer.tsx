import React, { useEffect, useMemo, useRef, useState } from "react";
import { ClipboardCopy, ClipboardPaste, RotateCcw } from "lucide-react";
import type { MultitrackAudioEngine } from "../audio/MultitrackAudioEngine";
import type { TrackDspSettings, TrackInsertId } from "../types";
import { useRackAB } from "../hooks/useRackAB";
import { getShortTrackName } from "../uiLabels";
import {
  DEFAULT_TRACK_INSERT_ORDER,
  applySimpleTrackEqBandGain,
  applySimpleTrackMacro,
  createDefaultTrackDsp,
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
import {
  copyTrackDsp,
  getTrackDspClipboard,
  pasteTrackDspNormalized,
  subscribeTrackDspClipboard,
} from "../utils/trackDspClipboard";
import { parsePercentInput } from "./EditableSlider";
import { AnalogRackModal, type RackViewMode } from "./rack/AnalogRackModal";
import { CoaxialKnob } from "./rack/CoaxialKnob";
import { CompressorRackModule } from "./rack/CompressorRackModule";
import { EqualizerRackModule } from "./rack/EqualizerRackModule";
import { InsertRackChain } from "./rack/InsertRackChain";
import { RackABControls } from "./rack/RackABControls";
import { RackFaceplateIllustration } from "./rack/RackFaceplateIllustration";
import { AnalogLedMeter, TrackGrMeter } from "./rack/RackMeters";
import { RackModuleBay } from "./rack/RackModuleBay";
import { RotaryKnob } from "./rack/RotaryKnob";
import { SteppedSwitchButton, type SteppedSwitchOption } from "./rack/SteppedSwitchButton";
import {
  editDec1,
  editInt,
  editPct,
  fmtDb,
  fmtHz,
  fmtMs,
  fmtPct,
  fmtSignedPct,
  toPresetOptions,
} from "./rack/rackFormat";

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

const MODULE_TITLES: Record<TrackInsertId, string> = {
  polish: "Polimento",
  eq: "Equalizador",
  gate: "Gate",
  comp: "Compressor",
};

const EQ_PRESET_OPTIONS = toPresetOptions(TRACK_EQ_PRESETS);

const GATE_PRESET_OPTIONS = toPresetOptions(GATE_PRESETS);

const COMP_PRESET_OPTIONS = toPresetOptions(COMP_PRESETS);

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
  const [clipboardEntry, setClipboardEntry] = useState(() => getTrackDspClipboard());
  const [copiedFlash, setCopiedFlash] = useState(false);

  useEffect(() => {
    return subscribeTrackDspClipboard(() => {
      setClipboardEntry(getTrackDspClipboard());
    });
  }, []);

  const [liveCfg, setLiveCfg] = useState<TrackDspSettings>(() => normalizeTrackDsp(settings));
  const cfg = liveCfg;
  const cfgRef = useRef(cfg);
  cfgRef.current = cfg;
  const compareRef = useRef(false);
  compareRef.current = compareOriginal;
  const activeGestureRef = useRef(false);
  const preGestureCfgRef = useRef<TrackDspSettings | null>(null);
  const dirtyDuringGestureRef = useRef(false);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    if (activeGestureRef.current) return;
    const norm = normalizeTrackDsp(settings);
    cfgRef.current = norm;
    setLiveCfg(norm);
  }, [trackId, settings]);

  const { activeSlot, selectSlot, copyToOther, resetAB } = useRackAB<TrackDspSettings>(
    trackId,
    cfg,
    normalizeTrackDsp
  );

  const displayName = getShortTrackName(trackId, trackName);
  const simpleVals = useMemo(() => deriveSimpleTrackValues(cfg), [cfg]);
  const order = cfg.insert_order ?? [...DEFAULT_TRACK_INSERT_ORDER];
  const isDefaultOrder = order.every((id, i) => id === DEFAULT_TRACK_INSERT_ORDER[i]);

  useEffect(() => {
    return () => {
      if (activeGestureRef.current && dirtyDuringGestureRef.current) {
        onChangeRef.current(trackId, cfgRef.current);
      }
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
    if (compareRef.current) setCompareOriginal(false);
    cfgRef.current = next;
    setLiveCfg(next);
    if (engine) {
      engine.setTrackDsp(trackId, next);
    }
    if (activeGestureRef.current) {
      dirtyDuringGestureRef.current = true;
      return;
    }
    onChange(trackId, next, coalesceKey);
  };

  const applySection = (updater: (cur: TrackDspSettings) => void, coalesceKey?: string) => {
    const next = normalizeTrackDsp(cfgRef.current);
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
      engine.setTrackDsp(trackId, { ...cfgRef.current, enabled: false });
    } else {
      engine.setTrackDsp(trackId, cfgRef.current);
    }
  };

  const handleClose = () => {
    if (compareOriginal && engine) {
      engine.setTrackDsp(trackId, cfgRef.current);
      setCompareOriginal(false);
    }
    onClose();
  };

  const gestureProps = (label: string) => ({
    onGestureStart: () => {
      activeGestureRef.current = true;
      preGestureCfgRef.current = cfgRef.current;
      dirtyDuringGestureRef.current = false;
      onGestureStart?.(trackId);
    },
    onGestureEnd: () => {
      const wasDirty = dirtyDuringGestureRef.current;
      activeGestureRef.current = false;
      dirtyDuringGestureRef.current = false;
      preGestureCfgRef.current = null;
      if (wasDirty) {
        onChangeRef.current(trackId, cfgRef.current);
      }
      onGestureEnd?.(trackId, label);
    },
    onGestureCancel: () => {
      const pre = preGestureCfgRef.current;
      activeGestureRef.current = false;
      dirtyDuringGestureRef.current = false;
      preGestureCfgRef.current = null;
      if (pre) {
        cfgRef.current = pre;
        setLiveCfg(pre);
        if (engine && !compareRef.current) {
          engine.setTrackDsp(trackId, pre);
        }
      }
      onGestureCancel?.(trackId);
    },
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

  const hasAnyCustom = useMemo(
    () =>
      (["polish", "eq", "gate", "comp"] as const).some((s) =>
        isTrackSectionCustomized(cfg, s)
      ),
    [cfg]
  );

  const roomSend = Math.max(0, Math.min(0.5, cfg.polish.reverb_send_override ?? 0));

  const activeEqPreset = useMemo(() => matchEqPreset(cfg.eq, TRACK_EQ_PRESETS), [cfg.eq]);
  const activeGatePreset = useMemo(() => matchGatePreset(cfg.gate), [cfg.gate]);
  const activeCompPreset = useMemo(() => matchCompPreset(cfg.comp), [cfg.comp]);

  const handleResetAll = () => {
    if (readOnly) return;
    const blank = createDefaultTrackDsp();
    onGestureStart?.(trackId);
    applyPatch(blank);
    onGestureEnd?.(trackId, `Zerar tratamento (${displayName})`);
    resetAB(blank);
  };

  const handleCopySettings = () => {
    copyTrackDsp(displayName, cfg);
    setCopiedFlash(true);
    window.setTimeout(() => setCopiedFlash(false), 1200);
  };

  const handlePasteSettings = () => {
    if (readOnly) return;
    const pasted = pasteTrackDspNormalized();
    if (!pasted) return;
    onGestureStart?.(trackId);
    applyPatch(pasted.settings);
    onGestureEnd?.(trackId, `Colar ajuste de ${pasted.sourceName} em ${displayName}`);
  };

  const extraHeaderActions = (
    <div className="rack-extra-actions">
      <RackABControls
        activeSlot={activeSlot}
        disabled={readOnly}
        onSelectSlot={(slot) => {
          selectSlot(slot, (snapshot) => {
            onGestureStart?.(trackId);
            applyPatch(snapshot);
            onGestureEnd?.(trackId, `Comparar A/B (${displayName})`);
          });
        }}
        onCopyToOther={copyToOther}
      />

      <button
        type="button"
        className="btn btn-secondary btn-sm rack-compact-action"
        onClick={handleCopySettings}
        title="Copiar ajustes desta faixa"
      >
        <ClipboardCopy size={12} /> {copiedFlash ? "Copiado!" : "Copiar"}
      </button>
      <button
        type="button"
        className="btn btn-secondary btn-sm rack-compact-action"
        disabled={readOnly || !clipboardEntry}
        onClick={handlePasteSettings}
        title={
          clipboardEntry
            ? `Colar ajuste copiado de ${clipboardEntry.sourceName}`
            : "Copie o ajuste de uma faixa primeiro"
        }
      >
        <ClipboardPaste size={12} /> Colar
      </button>
      <button
        type="button"
        className="btn btn-secondary btn-sm rack-compact-action"
        disabled={readOnly}
        onClick={handleResetAll}
        title="Zerar todos os módulos desta faixa"
      >
        <RotateCcw size={12} /> Zerar
      </button>
    </div>
  );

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
      canCompareOriginal={Boolean(engine)}
      onToggleCompareOriginal={toggleCompareOriginal}
      onResetOrder={handleResetOrder}
      isDefaultOrder={isDefaultOrder}
      customized={hasAnyCustom}
      readOnly={readOnly}
      readOnlyMessage={readOnlyMessage}
      extraHeaderActions={extraHeaderActions}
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
            const amountVal = cfg.polish.amount;
            const polishOn = cfg.enabled && cfg.polish.enabled;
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
                      value={polishOn ? amountVal * 100 : 0}
                      label="Exciter"
                      readout={`${Math.round((polishOn ? amountVal : 0) * 100)}%`}
                      compact
                    />
                    <AnalogLedMeter
                      mode="drive"
                      driveTone="olive"
                      value={polishOn ? Math.min(100, roomSend * 200) : 0}
                      label="Room"
                      readout={`${Math.round((polishOn ? roomSend : 0) * 100)}%`}
                      scaleMarks={["0", "12", "25", "38", "50"]}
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
                      inactive: !polishOn || amountVal <= 1e-4,
                      ariaLabel: `Exciter Tune (${displayName})`,
                      formatDisplay: fmtHz,
                      formatEditInitial: (v) => String(Math.round(v)),
                      onChange: (v) => {
                        const next = normalizeTrackDsp(cfg);
                        next.polish.tune_hz = Math.abs(v - defaultTuneHz) < 1 ? 0 : v;
                        const active = hasPolishActive(next.polish);
                        next.polish.enabled = active;
                        if (active) next.enabled = true;
                        next.customized = (["polish", "eq", "gate", "comp"] as const).some((s) =>
                          isTrackSectionCustomized(next, s)
                        );
                        applyPatch(next, `${trackId}:pol_tune`);
                      },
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
                      inactive: !polishOn,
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
                    inactive={!polishOn}
                    keepCapColor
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
                    inactive={!polishOn}
                    keepCapColor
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
                    inactive={!polishOn}
                    keepCapColor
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
                    inactive={!polishOn}
                    keepCapColor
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
            return (
              <EqualizerRackModule
                slotIndex={slotIdx}
                totalReorderable={4}
                eq={cfg.eq}
                enabled={cfg.enabled && cfg.eq.enabled}
                customized={custom}
                disabled={readOnly}
                viewMode={viewMode}
                scopeLabel={displayName}
                ariaScope="suffix"
                defaultSatMode="transistor"
                presetOptions={EQ_PRESET_OPTIONS}
                activePresetId={activeEqPreset}
                onSelectPreset={(nextId) => {
                  const preset = TRACK_EQ_PRESETS.find((p) => p.id === nextId);
                  if (!preset) return;
                  onGestureStart?.(trackId);
                  applyPatch(applyTrackEqPreset(cfg, preset));
                  onGestureEnd?.(trackId, `EQ ${preset.label} (${displayName})`);
                }}
                bayControls={ctrls}
                onToggleEnabled={toggleSec}
                onResetSection={() => handleResetSection("eq")}
                onToggleAutoMakeup={(nextVal) => {
                  onGestureStart?.(trackId);
                  applySection((c) => {
                    c.eq.auto_makeup = nextVal;
                  });
                  onGestureEnd?.(trackId, `Auto Makeup Equalizador (${displayName})`);
                }}
                onSimpleBandGainChange={(bi, v) =>
                  applyPatch(applySimpleTrackEqBandGain(cfg, bi, v), `${trackId}:eq_b${bi + 1}`)
                }
                onPatchEq={(updater, opts) => {
                  if (!opts.continuous) onGestureStart?.(trackId);
                  applySection(
                    (c) => updater(c.eq),
                    opts.continuous ? `${trackId}:${opts.fieldKey}` : undefined
                  );
                  if (!opts.continuous) onGestureEnd?.(trackId, opts.label);
                }}
                getGestureProps={(_fieldKey, label) => gestureProps(label)}
              />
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
                    <RackFaceplateIllustration
                      variant="gate"
                      active={cfg.enabled && cfg.gate.enabled}
                    />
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
                      inactive={!(cfg.enabled && cfg.gate.enabled)}
                      keepCapColor
                      size="xl"
                      disabled={readOnly}
                      ariaLabel={`Clean (${displayName})`}
                      formatDisplay={fmtPct}
                      formatEditInitial={editPct}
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
                      ariaLabel={`Gate Threshold (${displayName})`}
                      formatDisplay={fmtDb}
                      formatEditInitial={editDec1}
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
                      ariaLabel={`Gate Range (${displayName})`}
                      formatDisplay={fmtDb}
                      formatEditInitial={editDec1}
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
                      ariaLabel={`Gate Attack (${displayName})`}
                      formatDisplay={fmtMs}
                      formatEditInitial={editDec1}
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
                      ariaLabel={`Gate Hold (${displayName})`}
                      formatDisplay={fmtMs}
                      formatEditInitial={editInt}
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
                      ariaLabel={`Gate Release (${displayName})`}
                      formatDisplay={fmtMs}
                      formatEditInitial={editInt}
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

          return (
            <CompressorRackModule
              slotIndex={slotIdx}
              totalReorderable={4}
              title={MODULE_TITLES.comp}
              enabled={cfg.enabled && cfg.comp.enabled}
              customized={custom}
              disabled={readOnly}
              viewMode={viewMode}
              scopeLabel={displayName}
              ariaScope="suffix"
              presetOptions={COMP_PRESET_OPTIONS}
              activePresetId={activeCompPreset}
              onSelectPreset={(nextId) => {
                const preset = COMP_PRESETS.find((p) => p.id === nextId);
                if (!preset) return;
                onGestureStart?.(trackId);
                applyPatch(applyCompPreset(cfg, preset));
                onGestureEnd?.(trackId, `Compressor ${preset.label} (${displayName})`);
              }}
              bayControls={ctrls}
              autoMakeup={cfg.comp.auto_makeup !== false}
              onToggleAutoMakeup={(nextVal) => {
                onGestureStart?.(trackId);
                applySection((c) => {
                  c.comp.auto_makeup = nextVal;
                });
                onGestureEnd?.(trackId, `Auto Makeup Compressor (${displayName})`);
              }}
              onToggleEnabled={toggleSec}
              onResetSection={() => handleResetSection("comp")}
              basicValue={simpleVals.dynamics}
              onBasicChange={(v) =>
                applyPatch(applySimpleTrackMacro(cfg, { dynamics: v }), `${trackId}:comp`)
              }
              values={{
                threshold_db: cfg.comp.threshold_db,
                ratio: cfg.comp.ratio,
                attack_ms: cfg.comp.attack_ms,
                release_ms: cfg.comp.release_ms,
                makeup_db: cfg.comp.makeup_db,
              }}
              onChangeField={(field, v, meta) =>
                applySection((c) => {
                  c.comp.enabled = true;
                  c.comp[field] = v;
                }, `${trackId}:${meta.fieldKey}`)
              }
              peakClamp={{
                enabled: cfg.comp.peak_clamp,
                onChange: (checked) => {
                  onGestureStart?.(trackId);
                  applySection((c) => {
                    c.comp.enabled = true;
                    c.comp.peak_clamp = checked;
                  });
                  onGestureEnd?.(trackId, `Limiter (${displayName})`);
                },
              }}
              meter={<TrackGrMeter engine={engine} trackId={trackId} kind="comp" compact />}
              getGestureProps={(_fieldKey, label) => gestureProps(label)}
            />
          );
        }}
      />
    </AnalogRackModal>
  );
};
