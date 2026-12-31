import React from "react";
import { GitMerge, RefreshCw, Scissors } from "lucide-react";
import type { ProcessingTelemetry, TempoRegion } from "../types";
import { getQuantizationLabel } from "../uiLabels";
import { changeRegionMeterPreservingBeats } from "../utils/timelineGrid";
import { formatEffectiveClickPulseLabel, type ClickMultiplier } from "../utils/clickPulse";
import { withShortcut } from "../utils/shortcuts";
import { KeyTransposeControl } from "./KeyTransposeControl";
import { NumericInput } from "./NumericInput";

interface RegionInspectorProps {
  regions: TempoRegion[];
  selectedRegionId: string | null;
  currentBar: number;
  totalBars: number;
  telemetry?: ProcessingTelemetry | null;
  dirty: boolean;
  isSaving: boolean;
  isSavingClickMultiplier?: boolean;
  readOnly?: boolean;
  musicalKey?: string | null;
  musicalKeySource?: "auto" | "manual" | null;
  keyLowConfidence?: boolean;
  keyModulationDetected?: boolean;
  isDetectingKey?: boolean;
  transposeSemitones?: number;
  transposeDrums?: boolean;
  isTransposing?: boolean;
  transposeUnavailableReason?: string | null;
  onChangeMusicalKey?: (key: string | null) => void;
  onDetectKey?: () => void;
  onChangeTranspose?: (semitones: number, transposeDrums: boolean) => void;
  onChangeClickMultiplier?: (regionId: string, mult: ClickMultiplier) => void;
  onSelectRegion: (id: string) => void;
  onChangeRegions: (regions: TempoRegion[]) => void;
  onApplyQuantization: () => void;
}

const COLORS = ["#d97706", "#0284c7", "#059669", "#dc2626", "#0d9488", "#ca8a04", "#ea580c"];

function formatBpm(bpm: number): string {
  return Number.isInteger(bpm) ? bpm.toFixed(0) : bpm.toFixed(1).replace(/\.0$/, "").replace(".", ",");
}

export const RegionInspector: React.FC<RegionInspectorProps> = ({
  regions,
  selectedRegionId,
  currentBar,
  totalBars,
  telemetry,
  dirty,
  isSaving,
  isSavingClickMultiplier = false,
  readOnly = false,
  musicalKey = null,
  musicalKeySource = null,
  keyLowConfidence = false,
  keyModulationDetected = false,
  isDetectingKey = false,
  transposeSemitones = 0,
  transposeDrums = false,
  isTransposing = false,
  transposeUnavailableReason = null,
  onChangeMusicalKey,
  onDetectKey,
  onChangeTranspose,
  onChangeClickMultiplier,
  onSelectRegion,
  onChangeRegions,
  onApplyQuantization,
}) => {
  const selectedIdx = regions.findIndex((r) => r.id === selectedRegionId);
  const selected = selectedIdx >= 0 ? regions[selectedIdx] : regions[0] ?? null;

  const updateSelected = (patch: Partial<TempoRegion>) => {
    if (!selected) return;
    onChangeRegions(regions.map((r) => (r.id === selected.id ? { ...r, ...patch } : r)));
  };

  const handleSplitAtPlayhead = () => {
    if (!selected) return;
    const splitBar = Math.max(selected.start_bar + 1, Math.min(selected.end_bar - 1, currentBar));
    if (splitBar <= selected.start_bar || splitBar >= selected.end_bar) return;

    const frac = (splitBar - selected.start_bar) / Math.max(1, selected.end_bar - selected.start_bar);
    const midOrig = selected.start_time_orig + frac * (selected.end_time_orig - selected.start_time_orig);
    const midQuant = selected.start_time_quant + frac * (selected.end_time_quant - selected.start_time_quant);

    const firstHalf: TempoRegion = {
      ...selected,
      end_bar: splitBar,
      end_time_orig: Number(midOrig.toFixed(4)),
      end_time_quant: Number(midQuant.toFixed(4)),
      click_multiplier: selected.click_multiplier ?? 1.0,
    };
    const secondHalf: TempoRegion = {
      ...selected,
      id: `reg_${Date.now().toString(36)}`,
      name: `${selected.name} (Parte 2)`,
      start_bar: splitBar,
      start_time_orig: Number(midOrig.toFixed(4)),
      start_time_quant: Number(midQuant.toFixed(4)),
      color: COLORS[(selectedIdx + 1) % COLORS.length],
      click_multiplier: selected.click_multiplier ?? 1.0,
    };

    const next = [...regions];
    next.splice(selectedIdx, 1, firstHalf, secondHalf);
    onChangeRegions(next);
    onSelectRegion(secondHalf.id);
  };

  const handleMergeWithNext = () => {
    if (selectedIdx < 0 || selectedIdx >= regions.length - 1) return;
    const cur = regions[selectedIdx];
    const nxt = regions[selectedIdx + 1];
    const merged: TempoRegion = {
      ...cur,
      end_bar: nxt.end_bar,
      end_time_orig: nxt.end_time_orig,
      end_time_quant: nxt.end_time_quant,
    };
    const next = [...regions];
    next.splice(selectedIdx, 2, merged);
    onChangeRegions(next);
    onSelectRegion(merged.id);
  };

  const canSplit = selected && selected.end_bar - selected.start_bar >= 2;
  const canMerge = selectedIdx >= 0 && selectedIdx < regions.length - 1;

  return (
    <fieldset disabled={readOnly} className="readonly-fieldset">
      <div className="inspector-section">
        <div className="section-heading">
          <span>Regiões de Andamento ({regions.length})</span>
          <span style={{ fontSize: 10, color: "var(--text-muted)" }}>{totalBars} compassos</span>
        </div>

        <div className="item-list">
          {regions.map((reg) => (
            <div
              key={reg.id}
              role="button"
              tabIndex={readOnly ? -1 : 0}
              aria-disabled={readOnly || undefined}
              className={`list-row ${selected?.id === reg.id ? "selected" : ""}`}
              onClick={() => {
                if (readOnly) return;
                onSelectRegion(reg.id);
              }}
              onKeyDown={(e) => {
                if (readOnly) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelectRegion(reg.id);
                }
              }}
            >
              <div className="list-row-left">
                <span className="dot" style={{ background: reg.color }} />
                <div style={{ minWidth: 0 }}>
                  <div className="list-row-title">{reg.name}</div>
                  <div className="list-row-sub">
                    c.{reg.start_bar}–{reg.end_bar - 1} · {reg.time_signature_num}/{reg.time_signature_den} · orig {reg.original_bpm.toFixed(1).replace(".", ",")}
                  </div>
                </div>
              </div>
              <span
                style={{
                  fontFamily: "var(--font-mono)",
                  fontWeight: 700,
                  fontSize: 12.5,
                  color: "var(--ok-text)",
                }}
              >
                {formatBpm(reg.target_bpm)} BPM
              </span>
            </div>
          ))}
        </div>
      </div>

      {selected && (
        <div className="inspector-section">
          <div className="section-heading">
            <span>Editar Região Selecionada</span>
          </div>

          <div className="field">
            <label>Nome da Região / Seção</label>
            <input
              className="input"
              value={selected.name}
              onChange={(e) => updateSelected({ name: e.target.value })}
            />
          </div>

          <div className="field-grid">
            <div className="field">
              <label>Andamento (BPM)</label>
              <NumericInput
                id="input-region-bpm"
                className="input input-mono"
                min={40}
                max={240}
                step={1}
                integer
                value={selected.target_bpm}
                onChange={(bpm) => updateSelected({ target_bpm: Math.round(bpm) })}
              />
            </div>

            <div className="field">
              <label>Fórmula de Compasso</label>
              <select
                className="select input-mono"
                title="Fórmula de compasso desta região"
                value={`${selected.time_signature_num}/${selected.time_signature_den}`}
                onChange={(e) => {
                  const [num, den] = e.target.value.split("/").map(Number);
                  onChangeRegions(changeRegionMeterPreservingBeats(regions, selected.id, num, den));
                }}
              >
                <option value="4/4">4/4</option>
                <option value="3/4">3/4</option>
                <option value="6/8">6/8</option>
                <option value="2/4">2/4</option>
                <option value="5/4">5/4</option>
              </select>
            </div>
          </div>

          {onChangeClickMultiplier && (
            <div className="field">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <label title="Altera apenas o pulso do Click desta região (mantém BPM, compassos, pré-contagem e regência)">
                  Pulso do Click
                </label>
                <span className="input-mono" style={{ fontSize: 10.5, color: "var(--text-secondary)" }}>
                  {formatEffectiveClickPulseLabel(
                    selected.target_bpm,
                    selected.time_signature_num,
                    selected.time_signature_den,
                    selected.click_multiplier ?? 1.0
                  )}
                </span>
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                {([
                  { value: 0.5 as ClickMultiplier, label: "÷2", title: "Metade do pulso apenas no Click" },
                  { value: 1.0 as ClickMultiplier, label: "1×", title: "Pulso normal no Click" },
                  { value: 2.0 as ClickMultiplier, label: "×2", title: "Dobro do pulso apenas no Click" },
                ]).map((opt) => {
                  const active = (selected.click_multiplier ?? 1.0) === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      id={`btn-click-mult-${opt.value === 0.5 ? "half" : opt.value === 2.0 ? "double" : "normal"}`}
                      className={`btn btn-sm ${active ? "btn-primary" : "btn-secondary"}`}
                      style={{ flex: 1, fontFamily: "var(--font-mono)", fontWeight: 700 }}
                      disabled={readOnly || isSavingClickMultiplier}
                      title={opt.title}
                      onClick={(e) => {
                        if (e.detail > 0) e.currentTarget.blur();
                        if (!active) onChangeClickMultiplier(selected.id, opt.value);
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              style={{ flex: 1 }}
              disabled={!canSplit}
              onClick={handleSplitAtPlayhead}
              title={
                canSplit
                  ? `Dividir região no compasso ${currentBar}`
                  : "A região precisa ter pelo menos 2 compassos para ser dividida"
              }
            >
              <Scissors size={13} />
              Dividir (c.{Math.max(selected.start_bar + 1, Math.min(selected.end_bar - 1, currentBar))})
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              style={{ flex: 1 }}
              disabled={!canMerge}
              onClick={handleMergeWithNext}
              title={
                canMerge
                  ? "Unir esta região com a próxima"
                  : "Não há próxima região para mesclar"
              }
            >
              <GitMerge size={13} />
              Mesclar Próx.
            </button>
          </div>
        </div>
      )}

      {onChangeMusicalKey && onChangeTranspose && (
        <KeyTransposeControl
          musicalKey={musicalKey}
          musicalKeySource={musicalKeySource}
          keyLowConfidence={keyLowConfidence}
          keyModulationDetected={keyModulationDetected}
          isDetectingKey={isDetectingKey}
          transposeSemitones={transposeSemitones}
          transposeDrums={transposeDrums}
          isBusy={isTransposing}
          unavailableReason={transposeUnavailableReason}
          disabled={readOnly}
          onChangeMusicalKey={onChangeMusicalKey}
          onDetectKey={onDetectKey}
          onChangeTranspose={onChangeTranspose}
        />
      )}

      <div className="inspector-section">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
          <span className={`status-pill ${telemetry?.quantization_mode === "bypass_identity" ? "ok" : "warn"}`}>
            {getQuantizationLabel(telemetry?.quantization_mode)}
          </span>
        </div>
        <p style={{ fontSize: 11.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
          Músicas com andamento firme mantêm a gravação original intacta. Se você mudar o BPM ou
          dividir partes, as faixas são realinhadas mantendo a afinação original.
        </p>
        <button
          id="btn-apply-quantization"
          type="button"
          className={`btn ${dirty ? "btn-primary" : "btn-secondary"}`}
          disabled={isSaving}
          onClick={onApplyQuantization}
          title={withShortcut("Aplicar alterações pendentes", "save_all")}
        >
          <RefreshCw size={14} className={isSaving ? "spin" : ""} />
          {isSaving ? "Aplicando Andamento..." : dirty ? "Aplicar e Alinhar Faixas" : "Realinhar Faixas Agora"}
        </button>
      </div>
    </fieldset>
  );
};
