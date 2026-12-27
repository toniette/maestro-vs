import React, { useMemo } from "react";
import { RefreshCw, RotateCcw, Scissors } from "lucide-react";
import type { ClickSettings, ProjectMap, TrimSettings } from "../types";

interface TrimPanelProps {
  project: ProjectMap;
  trimSettings: TrimSettings;
  clickSettings: ClickSettings;
  dirty: boolean;
  isSaving: boolean;
  readOnly?: boolean;
  onChangeTrim: (next: TrimSettings) => void;
  onChangeClickSettings: (next: ClickSettings) => void;
  onApplyTrim: () => void;
}

export const TrimPanel: React.FC<TrimPanelProps> = ({
  project,
  trimSettings,
  clickSettings,
  dirty,
  isSaving,
  readOnly = false,
  onChangeTrim,
  onChangeClickSettings,
  onApplyTrim,
}) => {
  const sr = project.sample_rate || 44100;
  const sourceSamples = useMemo(() => {
    if (project.source_num_samples && project.source_num_samples > 0) {
      return project.source_num_samples;
    }
    const maxTrackDur = Math.max(
      project.total_duration_sec,
      ...project.tracks.map((t) => t.duration_sec || 0)
    );
    return Math.max(sr, Math.round(maxTrackDur * sr));
  }, [project, sr]);

  const sourceDurSec = sourceSamples / sr;
  const firstBeatSec = project.beat_times_orig?.[0] ?? 0;
  const firstBeatSample = Math.max(0, Math.min(sourceSamples - 1, Math.round(firstBeatSec * sr)));

  const analysis = project.trim_analysis ?? null;
  const autoStartSample = analysis?.auto_start_sample ?? 0;
  const autoEndSample = analysis?.auto_end_sample ?? sourceSamples;

  const effStartSample = trimSettings.enabled
    ? Math.min(
        firstBeatSample,
        trimSettings.mode === "manual" ? trimSettings.start_sample : autoStartSample
      )
    : 0;
  const effEndSample = trimSettings.enabled
    ? Math.min(
        sourceSamples,
        Math.max(
          effStartSample + 1,
          trimSettings.mode === "manual"
            ? (trimSettings.end_sample ?? sourceSamples)
            : autoEndSample
        )
      )
    : sourceSamples;

  const peaks = project.source_peaks_db ?? [];
  const svgW = 280;
  const svgH = 48;

  const wavePath = useMemo(() => {
    if (!peaks.length) return "";
    const step = svgW / peaks.length;
    const mid = svgH / 2;
    const maxAmp = mid - 3;
    let d = "";
    for (let i = 0; i < peaks.length; i++) {
      const x = (i * step).toFixed(1);
      const amp = Math.max(0.6, peaks[i] * maxAmp);
      d += `M${x} ${(mid - amp).toFixed(1)}V${(mid + amp).toFixed(1)}`;
    }
    return d;
  }, [peaks]);

  const xOf = (s: number) => Math.max(0, Math.min(svgW, (s / Math.max(1, sourceSamples)) * svgW));

  const handleSetAuto = () => {
    onChangeTrim({
      enabled: true,
      mode: "auto",
      start_sample: autoStartSample,
      end_sample: autoEndSample,
      tail_fade_out_ms: trimSettings.tail_fade_out_ms > 0 ? trimSettings.tail_fade_out_ms : 120,
    });
  };

  const handleSetOriginal = () => {
    onChangeTrim({
      enabled: false,
      mode: "manual",
      start_sample: 0,
      end_sample: sourceSamples,
      tail_fade_out_ms: 0,
    });
  };

  const stopMode =
    clickSettings.manual_stop_bar != null
      ? "manual"
      : clickSettings.stop_before_tail
        ? "auto"
        : "end";

  return (
    <fieldset disabled={readOnly} className="readonly-fieldset">
    <div className="inspector-section">
      <div className="section-heading">
        <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <Scissors size={12} color="#f59e0b" /> Corte de Silêncio (Início / Fim)
        </span>
        <span style={{ fontSize: 10, color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
          {trimSettings.enabled ? (trimSettings.mode === "manual" ? "Manual" : "Auto") : "Original"}
        </span>
      </div>

      {/* Compact dB-compressed source waveform (OQ3 = A) */}
      {peaks.length > 0 ? (
        <div
          style={{
            background: "rgba(15, 23, 42, 0.7)",
            border: "1px solid var(--border-subtle)",
            borderRadius: 6,
            padding: 4,
          }}
        >
          <svg
            viewBox={`0 0 ${svgW} ${svgH}`}
            width="100%"
            height={svgH}
            style={{ display: "block" }}
            aria-label="Visualização do áudio original"
          >
            <path d={wavePath} stroke="#64748b" strokeWidth={0.9} opacity={0.85} />
            {/* Shaded trimmed-out head & tail */}
            {effStartSample > 0 && (
              <rect x={0} y={0} width={xOf(effStartSample)} height={svgH} fill="rgba(2, 6, 23, 0.74)" />
            )}
            {effEndSample < sourceSamples && (
              <rect
                x={xOf(effEndSample)}
                y={0}
                width={svgW - xOf(effEndSample)}
                height={svgH}
                fill="rgba(2, 6, 23, 0.74)"
              />
            )}
            {/* Auto markers (dashed amber) */}
            {analysis && (
              <>
                <line
                  x1={xOf(autoStartSample)}
                  y1={0}
                  x2={xOf(autoStartSample)}
                  y2={svgH}
                  stroke="#fbbf24"
                  strokeDasharray="2 2"
                  strokeWidth={1}
                  opacity={0.7}
                />
                <line
                  x1={xOf(autoEndSample)}
                  y1={0}
                  x2={xOf(autoEndSample)}
                  y2={svgH}
                  stroke="#fbbf24"
                  strokeDasharray="2 2"
                  strokeWidth={1}
                  opacity={0.7}
                />
              </>
            )}
            {/* Bar 1 limit line (OQ1 = A) */}
            {firstBeatSample > 0 && (
              <line
                x1={xOf(firstBeatSample)}
                y1={0}
                x2={xOf(firstBeatSample)}
                y2={svgH}
                stroke="#38bdf8"
                strokeWidth={1.1}
                opacity={0.85}
              />
            )}
            {/* Active bounds */}
            <line x1={xOf(effStartSample)} y1={0} x2={xOf(effStartSample)} y2={svgH} stroke="#10b981" strokeWidth={1.5} />
            <line x1={xOf(effEndSample)} y1={0} x2={xOf(effEndSample)} y2={svgH} stroke="#10b981" strokeWidth={1.5} />
          </svg>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              fontSize: 9.5,
              color: "var(--text-muted)",
              marginTop: 3,
              fontFamily: "var(--font-mono)",
            }}
          >
            <span>Verde: corte atual</span>
            <span style={{ color: "#38bdf8" }}>Azul: limite c.1 ({firstBeatSec.toFixed(2)}s)</span>
          </div>
        </div>
      ) : (
        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
          Prévia visual indisponível para esta música (controles numéricos ativos).
        </div>
      )}

      <div className="field-grid">
        <div className="field">
          <label>Início (s · máx c.1)</label>
          <input
            type="number"
            className="input input-mono"
            min={0}
            max={Number(firstBeatSec.toFixed(2))}
            step={0.05}
            value={Number((effStartSample / sr).toFixed(2))}
            onChange={(e) => {
              const sec = Math.max(0, Math.min(firstBeatSec, parseFloat(e.target.value) || 0));
              onChangeTrim({
                ...trimSettings,
                enabled: true,
                mode: "manual",
                start_sample: Math.round(sec * sr),
                end_sample: effEndSample,
              });
            }}
          />
        </div>
        <div className="field">
          <label>Fim (s · orig {sourceDurSec.toFixed(1)}s)</label>
          <input
            type="number"
            className="input input-mono"
            min={Number(Math.min(sourceDurSec, (effStartSample / sr) + 1).toFixed(2))}
            max={Number(sourceDurSec.toFixed(2))}
            step={0.1}
            value={Number((effEndSample / sr).toFixed(2))}
            onChange={(e) => {
              const rawSec = parseFloat(e.target.value);
              const clamped = Math.max(
                effStartSample / sr + 0.5,
                Math.min(sourceDurSec, Number.isFinite(rawSec) ? rawSec : sourceDurSec)
              );
              onChangeTrim({
                ...trimSettings,
                enabled: true,
                mode: "manual",
                start_sample: effStartSample,
                end_sample: Math.round(clamped * sr),
              });
            }}
          />
        </div>
      </div>

      <div className="field-grid">
        <div className="field">
          <label>Fade-out Final (ms)</label>
          <input
            type="number"
            className="input input-mono"
            min={0}
            max={1000}
            step={20}
            value={trimSettings.tail_fade_out_ms}
            onChange={(e) =>
              onChangeTrim({
                ...trimSettings,
                enabled: true,
                tail_fade_out_ms: Math.max(0, Math.min(1000, parseInt(e.target.value, 10) || 0)),
              })
            }
          />
        </div>
        <div className="field">
          <label>Parada do Click</label>
          <select
            className="select"
            value={stopMode}
            onChange={(e) => {
              const val = e.target.value;
              if (val === "auto") {
                onChangeClickSettings({
                  ...clickSettings,
                  stop_before_tail: true,
                  manual_stop_bar: null,
                  manual_stop_beat: null,
                });
              } else if (val === "end") {
                onChangeClickSettings({
                  ...clickSettings,
                  stop_before_tail: false,
                  manual_stop_bar: null,
                  manual_stop_beat: null,
                });
              } else {
                onChangeClickSettings({
                  ...clickSettings,
                  stop_before_tail: true,
                  manual_stop_bar: Math.max(1, project.total_bars),
                  manual_stop_beat: 1,
                });
              }
            }}
          >
            <option value="auto">Auto antes da cauda</option>
            <option value="manual">Compasso manual</option>
            <option value="end">Até o fim do arquivo</option>
          </select>
        </div>
      </div>

      {stopMode === "manual" && (
        <div className="field-grid">
          <div className="field">
            <label>Último clique (Compasso)</label>
            <input
              type="number"
              className="input input-mono"
              min={1}
              max={Math.max(1, project.total_bars)}
              value={clickSettings.manual_stop_bar ?? Math.max(1, project.total_bars)}
              onChange={(e) =>
                onChangeClickSettings({
                  ...clickSettings,
                  manual_stop_bar: Math.max(1, parseInt(e.target.value, 10) || 1),
                })
              }
            />
          </div>
          <div className="field">
            <label>Tempo</label>
            <input
              type="number"
              className="input input-mono"
              min={1}
              max={6}
              step={1}
              value={clickSettings.manual_stop_beat ?? 1}
              onChange={(e) =>
                onChangeClickSettings({
                  ...clickSettings,
                  manual_stop_beat: Math.max(1, parseFloat(e.target.value) || 1),
                })
              }
            />
          </div>
        </div>
      )}

      <div style={{ display: "flex", gap: 6 }}>
        <button className="btn btn-secondary btn-sm" style={{ flex: 1 }} onClick={handleSetAuto} type="button">
          <RotateCcw size={12} /> Auto
        </button>
        <button className="btn btn-secondary btn-sm" style={{ flex: 1 }} onClick={handleSetOriginal} type="button">
          Original (sem corte)
        </button>
      </div>

      <div style={{ fontSize: 10.5, color: "var(--text-muted)", lineHeight: 1.4 }}>
        Ajuste rápido: preserva suas regiões, avisos de regência e mixagem sem separar novamente.
      </div>

      <button
        id="btn-apply-trim"
        className={`btn ${dirty ? "btn-primary" : "btn-secondary"}`}
        disabled={isSaving}
        onClick={onApplyTrim}
      >
        <RefreshCw size={14} />
        {isSaving ? "Aplicando corte..." : dirty ? "Aplicar Corte de Silêncio" : "Reaplicar Corte"}
      </button>
    </div>
    </fieldset>
  );
};
