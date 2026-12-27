import React from "react";
import { GitMerge, RefreshCw, Scissors } from "lucide-react";
import type { ProcessingTelemetry, TempoRegion } from "../types";

interface RegionInspectorProps {
  regions: TempoRegion[];
  selectedRegionId: string | null;
  currentBar: number;
  totalBars: number;
  telemetry?: ProcessingTelemetry | null;
  dirty: boolean;
  isSaving: boolean;
  onSelectRegion: (id: string) => void;
  onChangeRegions: (regions: TempoRegion[]) => void;
  onApplyQuantization: () => void;
}

const COLORS = ["#d97706", "#0284c7", "#059669", "#dc2626", "#0d9488", "#ca8a04", "#ea580c"];

function formatBpm(bpm: number): string {
  return Number.isInteger(bpm) ? bpm.toFixed(0) : bpm.toFixed(2).replace(/\.?0+$/, "");
}

export const RegionInspector: React.FC<RegionInspectorProps> = ({
  regions,
  selectedRegionId,
  currentBar,
  totalBars,
  telemetry,
  dirty,
  isSaving,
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
    };
    const secondHalf: TempoRegion = {
      ...selected,
      id: `reg_${Date.now().toString(36)}`,
      name: `${selected.name} (Parte 2)`,
      start_bar: splitBar,
      start_time_orig: Number(midOrig.toFixed(4)),
      start_time_quant: Number(midQuant.toFixed(4)),
      color: COLORS[(selectedIdx + 1) % COLORS.length],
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
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div className="inspector-section">
        <div className="section-heading">
          <span>Regiões de Andamento ({regions.length})</span>
          <span style={{ fontSize: 10, color: "var(--text-muted)" }}>{totalBars} compassos</span>
        </div>

        <div className="item-list">
          {regions.map((reg) => (
            <div
              key={reg.id}
              className={`list-row ${selected?.id === reg.id ? "selected" : ""}`}
              onClick={() => onSelectRegion(reg.id)}
            >
              <div className="list-row-left">
                <span className="dot" style={{ background: reg.color }} />
                <div style={{ minWidth: 0 }}>
                  <div className="list-row-title">{reg.name}</div>
                  <div className="list-row-sub">
                    c.{reg.start_bar}–{reg.end_bar - 1} · {reg.time_signature_num}/{reg.time_signature_den} · orig {reg.original_bpm.toFixed(1)}
                  </div>
                </div>
              </div>
              <span
                style={{
                  fontFamily: "var(--font-mono)",
                  fontWeight: 700,
                  fontSize: 12.5,
                  color: "#34d399",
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
              <label>BPM Quantizado (Alvo)</label>
              <input
                type="number"
                className="input input-mono"
                min={40}
                max={240}
                step={0.5}
                value={selected.target_bpm}
                onChange={(e) =>
                  updateSelected({ target_bpm: Math.max(40, Math.min(240, parseFloat(e.target.value) || 120)) })
                }
              />
            </div>

            <div className="field">
              <label>Fórmula de Compasso</label>
              <select
                className="select input-mono"
                value={`${selected.time_signature_num}/${selected.time_signature_den}`}
                onChange={(e) => {
                  const [num, den] = e.target.value.split("/").map(Number);
                  updateSelected({ time_signature_num: num, time_signature_den: den });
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

          <div style={{ display: "flex", gap: 8 }}>
            <button
              className="btn btn-secondary btn-sm"
              style={{ flex: 1 }}
              disabled={!canSplit}
              onClick={handleSplitAtPlayhead}
              title={`Dividir região no compasso ${currentBar}`}
            >
              <Scissors size={13} />
              Dividir (c.{Math.max(selected.start_bar + 1, Math.min(selected.end_bar - 1, currentBar))})
            </button>
            <button
              className="btn btn-secondary btn-sm"
              style={{ flex: 1 }}
              disabled={!canMerge}
              onClick={handleMergeWithNext}
              title="Unir esta região com a próxima"
            >
              <GitMerge size={13} />
              Mesclar Próx.
            </button>
          </div>
        </div>
      )}

      <div className="inspector-section">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
          <span className={`status-pill ${telemetry?.quantization_mode === "bypass_identity" ? "ok" : "warn"}`}>
            {telemetry?.quantization_mode === "bypass_identity"
              ? "Original · Bypass zero-warp"
              : telemetry?.quantization_mode === "librosa_fallback"
                ? "Quantizado · Librosa"
                : "Quantizado · RubberBand R3"}
          </span>
          {telemetry && (
            <span style={{ fontFamily: "var(--font-mono)", fontSize: 10.5, color: "var(--text-muted)" }}>
              drift {telemetry.max_timemap_drift_ms.toFixed(2)} ms
            </span>
          )}
        </div>
        <p style={{ fontSize: 11.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
          Faixas estáveis com drift cumulativo &lt;= 4 ms usam <strong>bypass zero-warp</strong>{" "}
          (preservando transientes originais). Quando o andamento é alterado ou varia entre regiões,
          o <strong>RubberBand R3</strong> é aplicado mantendo o pitch original.
        </p>
        <button
          id="btn-apply-quantization"
          className={`btn ${dirty ? "btn-primary" : "btn-emerald"}`}
          disabled={isSaving}
          onClick={onApplyQuantization}
        >
          <RefreshCw size={14} className={isSaving ? "spin" : ""} />
          {isSaving ? "Re-Quantizando Stems..." : dirty ? "Aplicar e Re-Quantizar Stems" : "Re-Quantizar Stems Agora"}
        </button>
      </div>
    </div>
  );
};
