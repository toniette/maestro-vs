import React, { useEffect, useMemo, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import type { MultitrackAudioEngine } from "../audio/MultitrackAudioEngine";
import type {
  MasterChainSettings,
  MasterInsertId,
  ShowPlan,
  StageOutputMode,
} from "../types";
import {
  DEFAULT_MASTER_ORDER,
  applySimpleMasterEqBandGain,
  applySimpleMasterMacro,
  createDefaultMasterChain,
  deriveSimpleMasterValues,
  isBusCompScHpfEnabled,
  isMasterSectionCustomized,
  isTapeMonoBassEnabled,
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
import { computeShowTrimDb, formatTrimDb } from "../utils/loudness";
import { useRackAB } from "../hooks/useRackAB";
import { parsePercentInput } from "./EditableSlider";
import { AnalogRackModal, type RackViewMode } from "./rack/AnalogRackModal";
import { CompressorRackModule } from "./rack/CompressorRackModule";
import { EqualizerRackModule } from "./rack/EqualizerRackModule";
import { InsertRackChain } from "./rack/InsertRackChain";
import { RackABControls } from "./rack/RackABControls";
import { RackFaceplateIllustration } from "./rack/RackFaceplateIllustration";
import { AnalogLedMeter, MasterBandGrMeter, MasterTruePeakMeter } from "./rack/RackMeters";
import { RackModuleBay } from "./rack/RackModuleBay";
import { RotaryKnob } from "./rack/RotaryKnob";
import { SteppedSwitchButton } from "./rack/SteppedSwitchButton";
import {
  editDec1,
  editInt,
  editPct,
  fmtDb,
  fmtHz,
  fmtPct,
  fmtSignedPct as fmtTone,
  toPresetOptions,
} from "./rack/rackFormat";

interface ShowMasterModalProps {
  show: ShowPlan;
  engine?: MultitrackAudioEngine | null;
  locked?: boolean;
  studioMode?: boolean;
  activeLoudnessLufs?: number | null;
  activeTruePeakDb?: number | null;
  activeManualTrimDb?: number;
  onUpdateShow: (
    patch: Partial<
      Pick<ShowPlan, "target_lufs" | "target_lufs_saved" | "master_chain" | "stage_output_mode">
    >,
    historyLabel: string,
    coalesceKey?: string,
    skipHistory?: boolean
  ) => void;
  onGestureStart?: (key: string) => void;
  onGestureEnd?: (key: string, label: string) => void;
  onGestureCancel?: (key: string) => void;
  onClose: () => void;
}

const MODULE_TITLES: Record<MasterInsertId, string> = {
  tape: "Fita & Estéreo",
  eq: "Equalizador",
  buscomp: "Compressor",
  multiband: "Multibanda",
};

const TAPE_PRESET_OPTIONS = toPresetOptions(TAPE_PRESETS);

const MASTER_EQ_PRESET_OPTIONS = toPresetOptions(MASTER_EQ_PRESETS);

const BUS_COMP_PRESET_OPTIONS = toPresetOptions(BUS_COMP_PRESETS);

const MB_PRESET_OPTIONS = toPresetOptions(MULTIBAND_PRESETS);

const LIMITER_PRESET_OPTIONS = toPresetOptions(LIMITER_PRESETS);

export const ShowMasterModal: React.FC<ShowMasterModalProps> = ({
  show,
  engine = null,
  locked = false,
  studioMode = false,
  activeLoudnessLufs = null,
  activeTruePeakDb = null,
  activeManualTrimDb = 0,
  onUpdateShow,
  onGestureStart,
  onGestureEnd,
  onGestureCancel,
  onClose,
}) => {
  const [viewMode, setViewMode] = useState<RackViewMode>("simple");
  const [compareOriginal, setCompareOriginal] = useState(false);

  const [liveCfg, setLiveCfg] = useState<MasterChainSettings>(() =>
    normalizeMasterChain(show.master_chain)
  );
  const [liveTargetLufs, setLiveTargetLufs] = useState<number | null>(
    () => show.target_lufs ?? null
  );
  const [liveSavedTargetLufs, setLiveSavedTargetLufs] = useState<number>(
    () => show.target_lufs ?? show.target_lufs_saved ?? -14.0
  );
  const cfg = liveCfg;
  const tape = cfg.tape!;
  const bus = cfg.bus_comp!;
  const cfgRef = useRef(cfg);
  cfgRef.current = cfg;
  const liveTargetLufsRef = useRef(liveTargetLufs);
  liveTargetLufsRef.current = liveTargetLufs;
  const liveSavedTargetLufsRef = useRef(liveSavedTargetLufs);
  liveSavedTargetLufsRef.current = liveSavedTargetLufs;
  const compareRef = useRef(false);
  compareRef.current = compareOriginal;
  const activeGestureRef = useRef<string | null>(null);
  const preGestureRef = useRef<{
    cfg: MasterChainSettings;
    targetLufs: number | null;
    savedTargetLufs: number;
  } | null>(null);
  const dirtyDuringGestureRef = useRef<{ chain: boolean; lufs: boolean }>({
    chain: false,
    lufs: false,
  });
  const onUpdateShowRef = useRef(onUpdateShow);
  onUpdateShowRef.current = onUpdateShow;
  const activeLoudnessRef = useRef<number | null>(activeLoudnessLufs);
  activeLoudnessRef.current = activeLoudnessLufs;
  const activeTruePeakRef = useRef<number | null>(activeTruePeakDb);
  activeTruePeakRef.current = activeTruePeakDb;
  const activeManualTrimRef = useRef<number>(activeManualTrimDb);
  activeManualTrimRef.current = activeManualTrimDb;

  const computeLiveTrimDb = (targetLufs: number | null, chain: MasterChainSettings): number =>
    computeShowTrimDb(
      activeLoudnessRef.current,
      activeTruePeakRef.current,
      targetLufs,
      activeManualTrimRef.current,
      chain.limiter_ceiling_dbtp,
      Boolean(chain.enabled && chain.limiter_enabled),
      chain.max_boost_db
    );

  const syncLiveLoudnessTrim = (
    targetLufs: number | null,
    chain: MasterChainSettings,
    compareBypass = false
  ) => {
    if (!engine) return;
    if (compareBypass) {
      engine.setSongLoudnessTrimDb(0);
      return;
    }
    engine.setSongLoudnessTrimDb(computeLiveTrimDb(targetLufs, chain));
  };

  // Sync from parent props only when no continuous drag gesture is active
  useEffect(() => {
    if (activeGestureRef.current) return;
    const norm = normalizeMasterChain(show.master_chain);
    cfgRef.current = norm;
    setLiveCfg(norm);
  }, [show.show_id, show.master_chain]);

  useEffect(() => {
    if (activeGestureRef.current) return;
    const nextLufs = show.target_lufs ?? null;
    liveTargetLufsRef.current = nextLufs;
    setLiveTargetLufs(nextLufs);
    const nextSaved = show.target_lufs ?? show.target_lufs_saved;
    if (nextSaved !== null && nextSaved !== undefined) {
      liveSavedTargetLufsRef.current = nextSaved;
      setLiveSavedTargetLufs(nextSaved);
    }
  }, [show.show_id, show.target_lufs, show.target_lufs_saved]);

  const { activeSlot, selectSlot, copyToOther, resetAB } = useRackAB<MasterChainSettings>(
    `master:${show.show_id ?? "default"}`,
    cfg,
    normalizeMasterChain
  );

  const order = cfg.master_order ?? [...DEFAULT_MASTER_ORDER];
  const isDefaultOrder = order.every((id, i) => id === DEFAULT_MASTER_ORDER[i]);
  const stageMode: StageOutputMode = show.stage_output_mode ?? "stereo";
  const simpleVals = useMemo(() => deriveSimpleMasterValues(cfg), [cfg]);

  useEffect(() => {
    return () => {
      if (activeGestureRef.current && (dirtyDuringGestureRef.current.chain || dirtyDuringGestureRef.current.lufs)) {
        const patch: Partial<Pick<ShowPlan, "target_lufs" | "target_lufs_saved" | "master_chain">> = {};
        if (dirtyDuringGestureRef.current.chain) patch.master_chain = cfgRef.current;
        if (dirtyDuringGestureRef.current.lufs) {
          patch.target_lufs = liveTargetLufsRef.current;
          patch.target_lufs_saved = liveSavedTargetLufsRef.current;
        }
        onUpdateShowRef.current(patch, "Ajustar Master do Show", activeGestureRef.current, true);
      }
      if (compareRef.current && engine) {
        engine.setMasterChain(cfgRef.current);
        syncLiveLoudnessTrim(liveTargetLufsRef.current, cfgRef.current, false);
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
    if (compareRef.current) setCompareOriginal(false);
    const enforced: MasterChainSettings = {
      ...next,
      limiter_enabled: next.enabled ? true : next.limiter_enabled,
    };
    cfgRef.current = enforced;
    setLiveCfg(enforced);
    if (engine) {
      engine.setMasterChain(enforced);
      syncLiveLoudnessTrim(liveTargetLufsRef.current, enforced, false);
    }
    if (activeGestureRef.current !== null) {
      dirtyDuringGestureRef.current.chain = true;
      return;
    }
    onUpdateShow({ master_chain: enforced }, label, coalesceKey, skipHistory);
  };

  const applySection = (
    updater: (c: MasterChainSettings) => void,
    label: string,
    coalesceKey?: string,
    skipHistory = false
  ) => {
    const next = normalizeMasterChain(cfgRef.current);
    updater(next);
    next.enabled = true;
    next.limiter_enabled = true;
    if ((next.mb_f_mid_hz ?? 800) < next.mb_f_low_hz * 1.5) {
      next.mb_f_mid_hz = Math.min(3000, Math.round(next.mb_f_low_hz * 1.5));
    }
    if (next.mb_f_high_hz < (next.mb_f_mid_hz ?? 800) * 1.5) {
      next.mb_f_high_hz = Math.min(12000, Math.round((next.mb_f_mid_hz ?? 800) * 1.5));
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
      engine.setMasterChain({ ...cfgRef.current, enabled: false });
      syncLiveLoudnessTrim(liveTargetLufsRef.current, cfgRef.current, true);
    } else {
      engine.setMasterChain(cfgRef.current);
      syncLiveLoudnessTrim(liveTargetLufsRef.current, cfgRef.current, false);
    }
  };

  const handleClose = () => {
    if (compareOriginal && engine) {
      engine.setMasterChain(cfgRef.current);
      syncLiveLoudnessTrim(liveTargetLufsRef.current, cfgRef.current, false);
      setCompareOriginal(false);
    }
    onClose();
  };

  const gestureProps = (key: string, label: string) => ({
    onGestureStart: () => {
      activeGestureRef.current = key;
      preGestureRef.current = {
        cfg: cfgRef.current,
        targetLufs: liveTargetLufsRef.current,
        savedTargetLufs: liveSavedTargetLufsRef.current,
      };
      dirtyDuringGestureRef.current = { chain: false, lufs: false };
      onGestureStart?.(key);
    },
    onGestureEnd: () => {
      const wasKey = activeGestureRef.current ?? key;
      const dirty = dirtyDuringGestureRef.current;
      activeGestureRef.current = null;
      dirtyDuringGestureRef.current = { chain: false, lufs: false };
      preGestureRef.current = null;
      if (dirty.chain || dirty.lufs) {
        const patch: Partial<Pick<ShowPlan, "target_lufs" | "target_lufs_saved" | "master_chain">> = {};
        if (dirty.chain) patch.master_chain = cfgRef.current;
        if (dirty.lufs) {
          patch.target_lufs = liveTargetLufsRef.current;
          patch.target_lufs_saved = liveSavedTargetLufsRef.current;
        }
        onUpdateShowRef.current(patch, label, wasKey, true);
      }
      onGestureEnd?.(key, label);
    },
    onGestureCancel: () => {
      const pre = preGestureRef.current;
      activeGestureRef.current = null;
      dirtyDuringGestureRef.current = { chain: false, lufs: false };
      preGestureRef.current = null;
      if (pre) {
        cfgRef.current = pre.cfg;
        liveTargetLufsRef.current = pre.targetLufs;
        liveSavedTargetLufsRef.current = pre.savedTargetLufs;
        setLiveCfg(pre.cfg);
        setLiveTargetLufs(pre.targetLufs);
        setLiveSavedTargetLufs(pre.savedTargetLufs);
        if (engine && !compareRef.current) {
          engine.setMasterChain(pre.cfg);
          syncLiveLoudnessTrim(pre.targetLufs, pre.cfg, false);
        }
      }
      onGestureCancel?.(key);
    },
  });

  const handleReorder = (nextOrder: MasterInsertId[]) => {
    if (locked) return;
    applyChain({ ...cfg, master_order: nextOrder }, "Reordenar cadeia Master");
  };

  const hasAnyCustom = useMemo(
    () =>
      (["tape", "eq", "buscomp", "multiband", "limiter"] as const).some((s) =>
        isMasterSectionCustomized(cfg, s)
      ),
    [cfg]
  );

  const activeTapePreset = useMemo(() => matchTapePreset(cfg), [cfg]);
  const activeEqPreset = useMemo(() => matchEqPreset(cfg.eq, MASTER_EQ_PRESETS), [cfg.eq]);
  const activeBusPreset = useMemo(() => matchBusCompPreset(cfg), [cfg]);
  const activeMbPreset = useMemo(() => matchMultibandPreset(cfg), [cfg]);
  const activeLimPreset = useMemo(() => matchLimiterPreset(cfg), [cfg]);

  const subtitle = studioMode
    ? `Show: ${show.name} · Audição ativa (saída E/D só no Modo Show) · Click e Regência fora do Master`
    : `Show: ${show.name} · Click e Regência não passam pelo Master do Show`;

  const lufsEnabled = liveTargetLufs !== null && liveTargetLufs !== undefined;
  const targetLufsVal = liveTargetLufs ?? liveSavedTargetLufs;
  const appliedAutoLevelTrimDb =
    activeLoudnessLufs !== null && activeLoudnessLufs !== undefined
      ? computeShowTrimDb(
          activeLoudnessLufs,
          activeTruePeakDb,
          targetLufsVal,
          activeManualTrimDb,
          cfg.limiter_ceiling_dbtp,
          Boolean(cfg.enabled && cfg.limiter_enabled),
          cfg.max_boost_db
        )
      : null;
  const monoBassEnabled = isTapeMonoBassEnabled(tape);
  const scHpfEnabled = isBusCompScHpfEnabled(bus);

  const ioStrip = (
    <>
      <div className="rack-io-group">
        <span className="rack-io-label">Show</span>
        <span className="rack-io-value">{show.name}</span>
      </div>

      <div className="rack-io-group">
        <span className="rack-io-label">Saída de Palco</span>
        <select
          className="rack-vintage-select wide"
          aria-label="Saída de Palco"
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

  const handleResetAll = () => {
    if (locked) return;
    const blank = createDefaultMasterChain();
    applyChain(blank, "Zerar Master do Show");
    resetAB(blank);
  };

  const extraHeaderActions = (
    <div className="rack-extra-actions">
      <RackABControls
        activeSlot={activeSlot}
        disabled={locked}
        onSelectSlot={(slot) => {
          selectSlot(slot, (snapshot) => {
            applyChain(snapshot, "Comparar A/B Master");
          });
        }}
        onCopyToOther={copyToOther}
      />
      <button
        type="button"
        className="btn btn-secondary btn-sm rack-compact-action"
        disabled={locked}
        onClick={handleResetAll}
        title="Zerar todos os módulos do Master"
      >
        <RotateCcw size={12} /> Zerar
      </button>
    </div>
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
      canCompareOriginal={Boolean(engine)}
      onToggleCompareOriginal={toggleCompareOriginal}
      onResetOrder={() =>
        applyChain({ ...cfg, master_order: [...DEFAULT_MASTER_ORDER] }, "Ordem padrão Master")
      }
      isDefaultOrder={isDefaultOrder}
      customized={hasAnyCustom}
      readOnly={locked}
      readOnlyMessage="Palco travado — destrave para editar o Master do Show."
      extraHeaderActions={extraHeaderActions}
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
                      value={cfg.enabled && tape.enabled ? tape.drive * 100 : 0}
                      label="Saturation"
                      readout={`${Math.round((cfg.enabled && tape.enabled ? tape.drive : 0) * 100)}%`}
                      compact
                    />
                    <AnalogLedMeter
                      mode="drive"
                      driveTone="olive"
                      value={cfg.enabled && tape.enabled ? (tape.width / 2) * 100 : 0}
                      label="Stereo"
                      readout={`${Math.round((cfg.enabled && tape.enabled ? tape.width : 0) * 100)}%`}
                      scaleMarks={["0", "50", "100", "150", "200"]}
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
                      inactive={!(cfg.enabled && tape.enabled)}
                      keepCapColor
                      size="xl"
                      disabled={locked}
                      ariaLabel="Tape Warmth"
                      formatDisplay={fmtPct}
                      formatEditInitial={editPct}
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
                      inactive={!(cfg.enabled && tape.enabled)}
                      keepCapColor
                      size="xl"
                      disabled={locked}
                      ariaLabel="Stereo Width"
                      formatDisplay={fmtPct}
                      formatEditInitial={editPct}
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
                      ariaLabel="Tape Drive"
                      formatDisplay={fmtPct}
                      formatEditInitial={editPct}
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
                      ariaLabel="Tape Tone"
                      formatDisplay={fmtTone}
                      formatEditInitial={editPct}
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
                      ariaLabel="Stereo Width"
                      formatDisplay={fmtPct}
                      formatEditInitial={editPct}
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
                      inactive={!monoBassEnabled}
                      keepCapColor
                      knobStyle="aphex"
                      plateTone="dark"
                      accent="brass"
                      size="md"
                      disabled={locked}
                      ariaLabel="Tape Mono Bass"
                      toggleEnabled={monoBassEnabled}
                      toggleTitle={
                        monoBassEnabled
                          ? "Desligar Mono Bass (mantém frequência)"
                          : "Ligar Mono Bass"
                      }
                      commitOnUnchangedEdit={!monoBassEnabled}
                      onToggleEnabled={() => {
                        const nextOn = !monoBassEnabled;
                        applySection(
                          (c) => {
                            c.tape!.mono_bass_enabled = nextOn;
                            if (nextOn) c.tape!.enabled = true;
                          },
                          `${nextOn ? "Ligar" : "Desligar"} Mono Bass`,
                          "show:tape_mbass_en",
                          false
                        );
                      }}
                      formatDisplay={fmtHz}
                      formatEditInitial={editInt}
                      onChange={(v) =>
                        applySection(
                          (c) => {
                            c.tape!.enabled = true;
                            c.tape!.mono_bass_enabled = true;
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
            return (
              <EqualizerRackModule
                slotIndex={slotIdx}
                totalReorderable={4}
                eq={cfg.eq}
                enabled={cfg.enabled && cfg.eq.enabled}
                customized={custom}
                disabled={locked}
                viewMode={viewMode}
                scopeLabel="Master"
                ariaScope="prefix"
                defaultSatMode="tube"
                presetOptions={MASTER_EQ_PRESET_OPTIONS}
                activePresetId={activeEqPreset}
                onSelectPreset={(nextId) => {
                  const preset = MASTER_EQ_PRESETS.find((p) => p.id === nextId);
                  if (!preset) return;
                  applyChain(applyMasterEqPreset(cfg, preset), `Equalizador ${preset.label}`);
                }}
                bayControls={ctrls}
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
                onToggleAutoMakeup={(nextVal) =>
                  applySection(
                    (c) => {
                      c.eq.auto_makeup = nextVal;
                    },
                    `${nextVal ? "Ligar" : "Desligar"} Auto Makeup Equalizador`
                  )
                }
                onSimpleBandGainChange={(bi, v) =>
                  applyChain(
                    applySimpleMasterEqBandGain(cfg, bi, v),
                    `Master ${bi === 3 ? "High" : bi === 2 ? "High Mid" : bi === 1 ? "Low Mid" : "Low"}`,
                    `show:eq_b${bi + 1}`,
                    true
                  )
                }
                onPatchEq={(updater, opts) =>
                  applySection(
                    (c) => updater(c.eq),
                    opts.label,
                    `show:${opts.fieldKey}`,
                    Boolean(opts.continuous)
                  )
                }
                getGestureProps={(fieldKey, label) => gestureProps(`show:${fieldKey}`, label)}
              />
            );
          }

          if (id === "buscomp") {
            return (
              <CompressorRackModule
                slotIndex={slotIdx}
                totalReorderable={4}
                title={MODULE_TITLES.buscomp}
                enabled={cfg.enabled && bus.enabled}
                customized={custom}
                disabled={locked}
                viewMode={viewMode}
                scopeLabel="Master"
                ariaScope="prefix"
                presetOptions={BUS_COMP_PRESET_OPTIONS}
                activePresetId={activeBusPreset}
                onSelectPreset={(nextId) => {
                  const preset = BUS_COMP_PRESETS.find((p) => p.id === nextId);
                  if (!preset) return;
                  applyChain(applyBusCompPreset(cfg, preset), `Compressor ${preset.label}`);
                }}
                bayControls={ctrls}
                autoMakeup={bus.auto_makeup !== false}
                onToggleAutoMakeup={(nextVal) =>
                  applySection(
                    (c) => {
                      c.bus_comp!.auto_makeup = nextVal;
                    },
                    `${nextVal ? "Ligar" : "Desligar"} Auto Makeup Compressor`
                  )
                }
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
                basicValue={simpleVals.busGlue}
                onBasicChange={(v) =>
                  applyChain(
                    applySimpleMasterMacro(cfg, { busGlue: v }),
                    "Master Comp",
                    "show:bus_glue",
                    true
                  )
                }
                values={{
                  threshold_db: bus.threshold_db,
                  ratio: bus.ratio,
                  attack_ms: bus.attack_ms,
                  release_ms: bus.release_ms,
                  makeup_db: bus.makeup_db,
                }}
                bounds={{
                  threshold: [-30, 0, -12],
                  ratio: [1.5, 10, 2],
                  attack: [0.1, 30, 10, 0.1],
                  release: [50, 1200, 300, 10],
                  makeup: [-6, 12, 0],
                }}
                onChangeField={(field, v, meta) =>
                  applySection(
                    (c) => {
                      c.bus_comp!.enabled = true;
                      c.bus_comp![field] = v;
                    },
                    meta.label,
                    `show:${meta.fieldKey}`,
                    true
                  )
                }
                scHpf={{
                  hz: bus.sc_hpf_hz,
                  enabled: scHpfEnabled,
                  onToggleEnabled: () => {
                    const nextOn = !scHpfEnabled;
                    applySection(
                      (c) => {
                        c.bus_comp!.sc_hpf_enabled = nextOn;
                        if (nextOn) c.bus_comp!.enabled = true;
                      },
                      `${nextOn ? "Ligar" : "Desligar"} Master SC HPF`,
                      "show:bc_sc_en",
                      false
                    );
                  },
                  onChangeHz: (v) =>
                    applySection(
                      (c) => {
                        c.bus_comp!.enabled = true;
                        c.bus_comp!.sc_hpf_enabled = true;
                        c.bus_comp!.sc_hpf_hz = v;
                      },
                      "Master Comp SC HPF",
                      "show:bc_sc",
                      true
                    ),
                }}
                mix={{
                  value: bus.mix,
                  onChange: (v) =>
                    applySection(
                      (c) => {
                        c.bus_comp!.enabled = true;
                        c.bus_comp!.mix = v;
                      },
                      "Master Comp Mix",
                      "show:bc_mix",
                      true
                    ),
                }}
                meter={<MasterBandGrMeter engine={engine} band="buscomp" label="BUS GR" compact />}
                getGestureProps={(fieldKey, label) => gestureProps(`show:${fieldKey}`, label)}
              />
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
                <div className="rack-led-row four">
                  <MasterBandGrMeter engine={engine} band="low" label="Low" compact />
                  <MasterBandGrMeter engine={engine} band="low_mid" label="L-Mid" compact />
                  <MasterBandGrMeter engine={engine} band="high_mid" label="H-Mid" compact />
                  <MasterBandGrMeter engine={engine} band="high" label="High" compact />
                </div>
              }
            >
              {viewMode === "simple" ? (
                <div className="rack-card-basic-top">
                  <RackFaceplateIllustration
                    variant="multiband"
                    active={cfg.enabled && cfg.mb_enabled}
                  />
                  <RotaryKnob
                    label="Control"
                    value={simpleVals.protection}
                    min={0}
                    max={1}
                    step={0.02}
                    defaultValue={0}
                    knobStyle="aphex"
                    plateTone="dark"
                    accent="tubetech"
                    inactive={!(cfg.enabled && cfg.mb_enabled)}
                    keepCapColor
                    size="xl"
                    disabled={locked}
                    ariaLabel="Multibanda Control"
                    formatDisplay={fmtPct}
                    formatEditInitial={(v) => String(Math.round(v * 100))}
                    parseInput={(raw) => parsePercentInput(raw, 0, 1)}
                    onChange={(v) =>
                      applyChain(
                        applySimpleMasterMacro(cfg, { protection: v }),
                        "Multibanda Control",
                        "show:mb_prot",
                        true
                      )
                    }
                    {...gestureProps("show:mb_prot", "Multibanda Control")}
                  />
                </div>
              ) : (
                <div className="rack-mb-grid">
                  <div className="rack-mb-row">
                    <RotaryKnob
                      label="Low X"
                      value={cfg.mb_f_low_hz}
                      min={60}
                      max={600}
                      step={10}
                      defaultValue={160}
                      scale="log"
                      knobStyle="aphex"
                      plateTone="dark"
                      accent="tubetech"
                      compact
                      disabled={locked}
                      ariaLabel="Multibanda Low Xover"
                      formatDisplay={fmtHz}
                      formatEditInitial={editInt}
                      onChange={(v) =>
                        applySection(
                          (c) => {
                            c.mb_enabled = true;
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
                      label="Mid X"
                      value={cfg.mb_f_mid_hz ?? 800}
                      min={250}
                      max={3000}
                      step={10}
                      defaultValue={800}
                      scale="log"
                      knobStyle="aphex"
                      plateTone="dark"
                      accent="tubetech"
                      compact
                      disabled={locked}
                      ariaLabel="Multibanda Mid Xover"
                      formatDisplay={fmtHz}
                      formatEditInitial={editInt}
                      onChange={(v) =>
                        applySection(
                          (c) => {
                            c.mb_enabled = true;
                            c.mb_f_mid_hz = Math.max(c.mb_f_low_hz * 1.5, v);
                          },
                          "Mid Xover",
                          "show:fm",
                          true
                        )
                      }
                      {...gestureProps("show:fm", "Mid Xover")}
                    />
                    <RotaryKnob
                      label="High X"
                      value={cfg.mb_f_high_hz}
                      min={1200}
                      max={12000}
                      step={50}
                      defaultValue={3500}
                      scale="log"
                      knobStyle="aphex"
                      plateTone="dark"
                      accent="tubetech"
                      compact
                      disabled={locked}
                      ariaLabel="Multibanda High Xover"
                      formatDisplay={fmtHz}
                      formatEditInitial={editInt}
                      onChange={(v) =>
                        applySection(
                          (c) => {
                            c.mb_enabled = true;
                            c.mb_f_high_hz = Math.max((c.mb_f_mid_hz ?? 800) * 1.5, v);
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
                        ["Low", "band_low"],
                        ["L-Mid", "band_mid"],
                        ["H-Mid", "band_high_mid"],
                        ["High", "band_high"],
                      ] as const
                    ).map(([label, key]) => (
                      <RotaryKnob
                        key={key}
                        label={label}
                        value={(cfg[key] ?? cfg.band_mid).threshold_db}
                        min={-36}
                        max={0}
                        step={0.5}
                        defaultValue={-6}
                        knobStyle="aphex"
                        plateTone="dark"
                        accent="tubetech"
                        compact
                        disabled={locked}
                        ariaLabel={`Multibanda ${label} Thresh`}
                        formatDisplay={fmtDb}
                        formatEditInitial={editDec1}
                        onChange={(v) =>
                          applySection(
                            (c) => {
                              c.mb_enabled = true;
                              if (key === "band_high_mid") {
                                c.band_high_mid = { ...(c.band_high_mid ?? c.band_mid), threshold_db: v };
                              } else {
                                c[key].threshold_db = v;
                              }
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
            customized={
              isMasterSectionCustomized(cfg, "limiter") ||
              Math.abs(cfg.max_boost_db - 6) > 0.1
            }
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
            <div className="rack-limiter-deck">
              <div className="rack-limiter-lufs">
                <label
                  className={`rack-lufs-toggle${lufsEnabled ? " on" : ""}${locked ? " disabled" : ""}`}
                  title="Nivelar automaticamente o volume entre as músicas do show (LUFS)"
                >
                  <input
                    type="checkbox"
                    disabled={locked}
                    checked={lufsEnabled}
                    aria-label="Auto Levelling (LUFS)"
                    onChange={(e) => {
                      if (compareRef.current) setCompareOriginal(false);
                      if (e.target.checked) {
                        const restored = liveSavedTargetLufsRef.current;
                        liveTargetLufsRef.current = restored;
                        setLiveTargetLufs(restored);
                        if (!cfgRef.current.enabled) {
                          const enforced: MasterChainSettings = {
                            ...cfgRef.current,
                            enabled: true,
                            limiter_enabled: true,
                          };
                          cfgRef.current = enforced;
                          setLiveCfg(enforced);
                          engine?.setMasterChain(enforced);
                          syncLiveLoudnessTrim(restored, enforced, false);
                          onUpdateShow(
                            {
                              target_lufs: restored,
                              target_lufs_saved: restored,
                              master_chain: enforced,
                            },
                            "Nivelar Volume do Show"
                          );
                        } else {
                          syncLiveLoudnessTrim(restored, cfgRef.current, false);
                          onUpdateShow(
                            { target_lufs: restored, target_lufs_saved: restored },
                            "Nivelar Volume do Show"
                          );
                        }
                      } else {
                        const saved = liveTargetLufsRef.current ?? liveSavedTargetLufsRef.current;
                        liveSavedTargetLufsRef.current = saved;
                        setLiveSavedTargetLufs(saved);
                        liveTargetLufsRef.current = null;
                        setLiveTargetLufs(null);
                        syncLiveLoudnessTrim(null, cfgRef.current, false);
                        onUpdateShow(
                          { target_lufs: null, target_lufs_saved: saved },
                          "Nivelar Volume do Show"
                        );
                      }
                    }}
                  />
                  <span className={`rack-led ${lufsEnabled ? "on" : ""}`} />
                  <span className="rack-lufs-toggle-text">
                    <span>Auto</span>
                    <strong>Levelling</strong>
                    {lufsEnabled && (
                      <em className="rack-lufs-trim-readout">
                        {appliedAutoLevelTrimDb !== null
                          ? formatTrimDb(appliedAutoLevelTrimDb)
                          : "Medindo…"}
                      </em>
                    )}
                  </span>
                </label>

                <RotaryKnob
                  label="Target"
                  value={targetLufsVal}
                  min={-24}
                  max={-6}
                  step={0.5}
                  defaultValue={-14}
                  knobStyle="la2a"
                  plateTone="dark"
                  accent="brass"
                  size="md"
                  inactive={!lufsEnabled}
                  keepCapColor
                  disabled={locked}
                  ariaLabel="Target LUFS"
                  commitOnUnchangedEdit={!lufsEnabled}
                  formatDisplay={(v) => `${v.toFixed(1).replace(".", ",")} LUFS`}
                  formatEditInitial={editDec1}
                  onChange={(v) => {
                    if (compareRef.current) setCompareOriginal(false);
                    liveTargetLufsRef.current = v;
                    liveSavedTargetLufsRef.current = v;
                    setLiveTargetLufs(v);
                    setLiveSavedTargetLufs(v);
                    let autoEnabled = false;
                    if (!cfgRef.current.enabled) {
                      const enforced: MasterChainSettings = {
                        ...cfgRef.current,
                        enabled: true,
                        limiter_enabled: true,
                      };
                      cfgRef.current = enforced;
                      setLiveCfg(enforced);
                      engine?.setMasterChain(enforced);
                      autoEnabled = true;
                      if (activeGestureRef.current !== null) {
                        dirtyDuringGestureRef.current.chain = true;
                      }
                    }
                    syncLiveLoudnessTrim(v, cfgRef.current, false);
                    if (activeGestureRef.current !== null) {
                      dirtyDuringGestureRef.current.lufs = true;
                      return;
                    }
                    onUpdateShow(
                      {
                        target_lufs: v,
                        target_lufs_saved: v,
                        ...(autoEnabled ? { master_chain: cfgRef.current } : {}),
                      },
                      "Target LUFS",
                      "show:target_lufs",
                      true
                    );
                  }}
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
                    knobStyle="la2a"
                    plateTone="dark"
                    accent="brass"
                    size="md"
                    inactive={!lufsEnabled}
                    keepCapColor
                    disabled={locked}
                    ariaLabel="Max Boost"
                    formatDisplay={fmtDb}
                    formatEditInitial={editDec1}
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

              <span className="rack-limiter-divider" aria-hidden="true" />

              <div className="rack-limiter-ceiling">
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
                  size="md"
                  disabled={locked}
                  ariaLabel="Limiter Ceiling"
                  formatDisplay={(v) => `${v.toFixed(1).replace(".", ",")} dBTP`}
                  formatEditInitial={editDec1}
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
            </div>
          </RackModuleBay>
        }
      />
    </AnalogRackModal>
  );
};
