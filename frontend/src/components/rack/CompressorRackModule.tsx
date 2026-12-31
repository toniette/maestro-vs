import React from "react";
import { parsePercentInput } from "../EditableSlider";
import type { RackViewMode } from "./AnalogRackModal";
import { RackFaceplateIllustration } from "./RackFaceplateIllustration";
import {
  RackModuleBay,
  type RackBayControls,
  type RackGestureHandlers,
} from "./RackModuleBay";
import { RotaryKnob } from "./RotaryKnob";
import { SteppedSwitchButton, type SteppedSwitchOption } from "./SteppedSwitchButton";
import {
  editDec1,
  editInt,
  editPct,
  fmtDb,
  fmtHz,
  fmtMs,
  fmtPct,
  fmtRatio,
} from "./rackFormat";

export type CompressorCoreField =
  | "threshold_db"
  | "ratio"
  | "attack_ms"
  | "release_ms"
  | "makeup_db";

export interface CompressorValues {
  threshold_db: number;
  ratio: number;
  attack_ms: number;
  release_ms: number;
  makeup_db: number;
}

export interface CompressorBounds {
  threshold?: [number, number, number];
  ratio?: [number, number, number];
  attack?: [number, number, number, number];
  release?: [number, number, number, number];
  makeup?: [number, number, number];
}

export interface CompressorFieldMeta {
  fieldKey: string;
  label: string;
}

export interface CompressorRackModuleProps {
  slotIndex: number;
  totalReorderable: number;
  title?: string;
  enabled: boolean;
  customized: boolean;
  disabled: boolean;
  viewMode: RackViewMode;
  scopeLabel: string;
  ariaScope?: "suffix" | "prefix";
  presetOptions: readonly SteppedSwitchOption<string>[];
  activePresetId: string | null;
  onSelectPreset: (presetId: string) => void;
  bayControls: RackBayControls;
  autoMakeup: boolean;
  onToggleAutoMakeup: (nextVal: boolean) => void;
  onToggleEnabled: () => void;
  onResetSection: () => void;
  basicValue: number;
  onBasicChange: (v: number) => void;
  values: CompressorValues;
  bounds?: CompressorBounds;
  onChangeField: (
    field: CompressorCoreField,
    value: number,
    meta: CompressorFieldMeta
  ) => void;
  scHpf?: {
    hz: number;
    enabled: boolean;
    onChangeHz: (hz: number) => void;
    onToggleEnabled: () => void;
  };
  mix?: {
    value: number;
    onChange: (v: number) => void;
  };
  peakClamp?: {
    enabled: boolean;
    onChange: (next: boolean) => void;
  };
  meter: React.ReactNode;
  getGestureProps: (fieldKey: string, label: string) => RackGestureHandlers;
}

const DEFAULT_THRESHOLD_BOUNDS: [number, number, number] = [-40, 0, -16];
const DEFAULT_RATIO_BOUNDS: [number, number, number] = [1, 20, 3];
const DEFAULT_ATTACK_BOUNDS: [number, number, number, number] = [0.5, 100, 10, 0.5];
const DEFAULT_RELEASE_BOUNDS: [number, number, number, number] = [20, 1000, 120, 10];
const DEFAULT_MAKEUP_BOUNDS: [number, number, number] = [-6, 18, 0];

const CompressorRackModuleInner: React.FC<CompressorRackModuleProps> = ({
  slotIndex,
  totalReorderable,
  title = "Compressor",
  enabled,
  customized,
  disabled,
  viewMode,
  scopeLabel,
  ariaScope = "suffix",
  presetOptions,
  activePresetId,
  onSelectPreset,
  bayControls,
  autoMakeup,
  onToggleAutoMakeup,
  onToggleEnabled,
  onResetSection,
  basicValue,
  onBasicChange,
  values,
  bounds,
  onChangeField,
  scHpf,
  mix,
  peakClamp,
  meter,
  getGestureProps,
}) => {
  const [thMin, thMax, thDef] = bounds?.threshold ?? DEFAULT_THRESHOLD_BOUNDS;
  const [ratMin, ratMax, ratDef] = bounds?.ratio ?? DEFAULT_RATIO_BOUNDS;
  const [attMin, attMax, attDef, attStep] = bounds?.attack ?? DEFAULT_ATTACK_BOUNDS;
  const [relMin, relMax, relDef, relStep] = bounds?.release ?? DEFAULT_RELEASE_BOUNDS;
  const [mkMin, mkMax, mkDef] = bounds?.makeup ?? DEFAULT_MAKEUP_BOUNDS;

  const hasExtras = Boolean(scHpf || mix);
  const knobSize = hasExtras ? "sm" : "md";

  const scopedAria = (base: string) =>
    ariaScope === "prefix" ? `${scopeLabel} ${base}` : `${base} (${scopeLabel})`;

  const compPresetsBar = (
    <SteppedSwitchButton
      variant="preset"
      prefix="Mode"
      options={presetOptions}
      value={activePresetId}
      disabled={disabled}
      ariaLabel={scopedAria("Compressor Mode")}
      onChange={onSelectPreset}
    />
  );

  return (
    <RackModuleBay
      slotIndex={slotIndex}
      totalReorderable={totalReorderable}
      title={title}
      moduleKind="comp"
      enabled={enabled}
      customized={customized}
      disabled={disabled}
      presetsBar={compPresetsBar}
      {...bayControls}
      autoMakeup={autoMakeup}
      onToggleAutoMakeup={() => onToggleAutoMakeup(!autoMakeup)}
      onToggleEnabled={onToggleEnabled}
      onResetSection={onResetSection}
      meterStrip={
        <div className="rack-comp-meter-row">
          {peakClamp && (
            <label
              className={`rack-la2a-switch ${peakClamp.enabled ? "on" : ""}${
                disabled ? " disabled" : ""
              }`}
            >
              <input
                type="checkbox"
                checked={peakClamp.enabled}
                disabled={disabled}
                onChange={(e) => peakClamp.onChange(e.target.checked)}
              />
              <span className="la2a-bat-toggle" aria-hidden="true">
                <span className="la2a-bat-nut" />
                <span className="la2a-bat-lever" />
              </span>
              <span className="la2a-switch-text">
                <span className={peakClamp.enabled ? "is-active" : ""}>LIMIT</span>
                <span className={!peakClamp.enabled ? "is-active" : ""}>COMP</span>
              </span>
            </label>
          )}
          <div className="la2a-meter-escutcheon">{meter}</div>
        </div>
      }
    >
      {viewMode === "simple" ? (
        <div className="rack-card-basic-top">
          <RackFaceplateIllustration variant="comp" active={enabled} />
          <RotaryKnob
            label="Comp"
            value={basicValue}
            min={0}
            max={1}
            step={0.01}
            defaultValue={0}
            knobStyle="la2a"
            accent="la2a"
            inactive={!enabled}
            keepCapColor
            size="xl"
            disabled={disabled}
            ariaLabel={scopedAria("Comp")}
            formatDisplay={fmtPct}
            formatEditInitial={editPct}
            parseInput={(raw) => parsePercentInput(raw, 0, 1)}
            onChange={onBasicChange}
            {...getGestureProps("comp", scopedAria("Compressor"))}
          />
        </div>
      ) : (
        <div className={hasExtras ? "rack-comp-grid" : "rack-controls-row"}>
          <RotaryKnob
            label="Threshold"
            value={values.threshold_db}
            min={thMin}
            max={thMax}
            step={0.5}
            defaultValue={thDef}
            knobStyle="la2a"
            accent="la2a"
            size={knobSize}
            disabled={disabled}
            ariaLabel={scopedAria("Comp Threshold")}
            formatDisplay={fmtDb}
            formatEditInitial={editDec1}
            onChange={(v) =>
              onChangeField("threshold_db", v, {
                fieldKey: "cth",
                label: scopedAria("Comp Threshold"),
              })
            }
            {...getGestureProps("cth", scopedAria("Comp Threshold"))}
          />
          <RotaryKnob
            label="Ratio"
            value={values.ratio}
            min={ratMin}
            max={ratMax}
            step={0.5}
            defaultValue={ratDef}
            scale="log"
            knobStyle="la2a"
            accent="la2a"
            size={knobSize}
            disabled={disabled}
            ariaLabel={scopedAria("Comp Ratio")}
            formatDisplay={fmtRatio}
            formatEditInitial={editDec1}
            onChange={(v) =>
              onChangeField("ratio", v, {
                fieldKey: "crat",
                label: scopedAria("Comp Ratio"),
              })
            }
            {...getGestureProps("crat", scopedAria("Comp Ratio"))}
          />
          <RotaryKnob
            label="Attack"
            value={values.attack_ms}
            min={attMin}
            max={attMax}
            step={attStep}
            defaultValue={attDef}
            scale="log"
            knobStyle="la2a"
            accent="la2a"
            size={knobSize}
            disabled={disabled}
            ariaLabel={scopedAria("Comp Attack")}
            formatDisplay={fmtMs}
            formatEditInitial={editDec1}
            onChange={(v) =>
              onChangeField("attack_ms", v, {
                fieldKey: "catt",
                label: scopedAria("Comp Attack"),
              })
            }
            {...getGestureProps("catt", scopedAria("Comp Attack"))}
          />
          <RotaryKnob
            label="Release"
            value={values.release_ms}
            min={relMin}
            max={relMax}
            step={relStep}
            defaultValue={relDef}
            scale="log"
            knobStyle="la2a"
            accent="la2a"
            size={knobSize}
            disabled={disabled}
            ariaLabel={scopedAria("Comp Release")}
            formatDisplay={fmtMs}
            formatEditInitial={editInt}
            onChange={(v) =>
              onChangeField("release_ms", v, {
                fieldKey: "crel",
                label: scopedAria("Comp Release"),
              })
            }
            {...getGestureProps("crel", scopedAria("Comp Release"))}
          />
          <RotaryKnob
            label="Makeup"
            value={values.makeup_db}
            min={mkMin}
            max={mkMax}
            step={0.5}
            defaultValue={mkDef}
            bipolar
            knobStyle="la2a"
            accent="la2a"
            size={knobSize}
            disabled={disabled}
            ariaLabel={scopedAria("Comp Makeup")}
            formatDisplay={fmtDb}
            formatEditInitial={editDec1}
            onChange={(v) =>
              onChangeField("makeup_db", v, {
                fieldKey: "cmkp",
                label: scopedAria("Comp Makeup"),
              })
            }
            {...getGestureProps("cmkp", scopedAria("Comp Makeup"))}
          />
          {scHpf && (
            <RotaryKnob
              label="SC HPF"
              value={scHpf.hz}
              min={20}
              max={250}
              step={5}
              defaultValue={80}
              scale="log"
              inactive={!scHpf.enabled}
              keepCapColor
              knobStyle="la2a"
              accent="la2a"
              size={knobSize}
              disabled={disabled}
              ariaLabel={scopedAria("Comp SC HPF")}
              toggleEnabled={scHpf.enabled}
              toggleTitle={
                scHpf.enabled
                  ? "Desligar SC HPF (mantém frequência)"
                  : "Ligar SC HPF"
              }
              commitOnUnchangedEdit={!scHpf.enabled}
              onToggleEnabled={scHpf.onToggleEnabled}
              formatDisplay={fmtHz}
              formatEditInitial={editInt}
              onChange={scHpf.onChangeHz}
              {...getGestureProps("csc", scopedAria("Comp SC HPF"))}
            />
          )}
          {mix && (
            <RotaryKnob
              label="Mix"
              value={mix.value}
              min={0}
              max={1}
              step={0.02}
              defaultValue={1}
              knobStyle="la2a"
              accent="la2a"
              size={knobSize}
              disabled={disabled}
              ariaLabel={scopedAria("Comp Mix")}
              formatDisplay={fmtPct}
              formatEditInitial={editPct}
              parseInput={(raw) => parsePercentInput(raw, 0, 1)}
              onChange={mix.onChange}
              {...getGestureProps("cmix", scopedAria("Comp Mix"))}
            />
          )}
        </div>
      )}
    </RackModuleBay>
  );
};

export const CompressorRackModule = React.memo(CompressorRackModuleInner);
CompressorRackModule.displayName = "CompressorRackModule";
