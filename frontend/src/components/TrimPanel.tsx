import React, { useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, RotateCcw, Scissors } from "lucide-react";
import type { ClickSettings, ProjectMap, TrimSettings } from "../types";
import { withShortcut } from "../utils/shortcuts";
import { NumericInput } from "./NumericInput";

interface TrimPanelProps {
  project: ProjectMap;
  trimSettings: TrimSettings;
  clickSettings: ClickSettings;
  dirty: boolean;
  clickDirty?: boolean;
  isSaving: boolean;
  readOnly?: boolean;
  onChangeTrim: (next: TrimSettings) => void;
  onChangeClickSettings: (next: ClickSettings) => void;
  onTrimGestureStart?: (key: string) => void;
  onTrimGestureEnd?: (key: string, label: string) => void;
  onApplyTrim: () => void;
}

export const TrimPanel: React.FC<TrimPanelProps> = ({
  project,
  trimSettings,
  clickSettings,
  dirty,
  clickDirty = false,
  isSaving,
  readOnly = false,
  onChangeTrim,
  onChangeClickSettings,
  onTrimGestureStart,
  onTrimGestureEnd,
  onApplyTrim,
}) => {
  const sr = project.sample_rate || 44100;
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [draggingHandle, setDraggingHandle] = useState<"start" | "end" | null>(null);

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
  const minSpanSamples = Math.min(Math.max(1, sourceSamples - 1), sr); // unified 1.0s minimum (clamped for short clips)
  const minSpanSec = minSpanSamples / sr;
  const firstReg = project.regions[0];
  const nBeats = Math.max(1, firstReg?.time_signature_num ?? 4);
  const firstBeatDur = firstReg ? 60 / Math.max(30, firstReg.target_bpm) : 0.5;
  const maxExtraNegBeats = 2 * nBeats;
  const firstBeatSec = project.beat_times_orig?.[0] ?? 0;
  const firstBeatSample = Math.max(0, Math.min(sourceSamples - 1, Math.round(firstBeatSec * sr)));

  const dragStartTrimRef = useRef<TrimSettings | null>(null);
  useEffect(() => {
    if (!draggingHandle) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        if (dragStartTrimRef.current) {
          onChangeTrim(dragStartTrimRef.current);
        }
        setDraggingHandle(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [draggingHandle, onChangeTrim]);

  const stopTargetBar = clickSettings.manual_stop_bar ?? Math.max(1, project.total_bars);
  const stopTargetRegion =
    project.regions.find((r) => stopTargetBar >= r.start_bar && stopTargetBar < r.end_bar) ??
    project.regions[project.regions.length - 1];
  const stopMaxBeat = Math.max(1, stopTargetRegion?.time_signature_num ?? nBeats);

  const analysis = project.trim_analysis ?? null;
  const autoStartSample = analysis?.auto_start_sample ?? 0;
  const autoEndSample = analysis?.auto_end_sample ?? sourceSamples;

  const extraHeadBeats =
    trimSettings.enabled && trimSettings.mode === "manual"
      ? Math.max(0, Math.min(maxExtraNegBeats, trimSettings.extra_head_beats ?? 0))
      : 0;

  const effStartSample = trimSettings.enabled
    ? trimSettings.mode === "manual"
      ? extraHeadBeats > 0
        ? 0
        : Math.max(0, Math.min(sourceSamples - minSpanSamples, trimSettings.start_sample))
      : Math.min(firstBeatSample, autoStartSample)
    : 0;
  const effEndSample = trimSettings.enabled
    ? Math.min(
        sourceSamples,
        Math.max(
          effStartSample + minSpanSamples,
          trimSettings.mode === "manual"
            ? (trimSettings.end_sample ?? sourceSamples)
            : autoEndSample
        )
      )
    : sourceSamples;

  const svgW = 280;
  const svgH = 48;
  const negW = 48;
  const srcW = svgW - negW;

  const xOf = (s: number) =>
    negW + Math.max(0, Math.min(srcW, (s / Math.max(1, sourceSamples)) * srcW));
  const startHandleX =
    extraHeadBeats > 0
      ? negW * (1 - extraHeadBeats / Math.max(1, maxExtraNegBeats))
      : xOf(effStartSample);

  const handleTrimPointerDown = (
    e: React.PointerEvent<SVGGElement>,
    side: "start" | "end"
  ) => {
    if (readOnly || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStartTrimRef.current = { ...trimSettings };
    setDraggingHandle(side);
    onTrimGestureStart?.(`trim:${side}`);
  };

  const handleTrimPointerMove = (e: React.PointerEvent<SVGGElement>) => {
    if (!draggingHandle || !svgRef.current) return;
    const rect = svgRef.current.getBoundingClientRect();
    const localX = ((e.clientX - rect.left) / Math.max(1, rect.width)) * svgW;
    if (draggingHandle === "start") {
      if (localX < negW) {
        const fracNeg = Math.max(0, Math.min(1, (negW - localX) / negW));
        const nextBeats = Math.max(0, Math.min(maxExtraNegBeats, Math.round(fracNeg * maxExtraNegBeats)));
        onChangeTrim({
          ...trimSettings,
          enabled: true,
          mode: "manual",
          start_sample: 0,
          extra_head_beats: nextBeats,
          end_sample: effEndSample,
        });
      } else {
        const fracSrc = Math.max(0, Math.min(1, (localX - negW) / srcW));
        const s = Math.round(fracSrc * sourceSamples);
        const nextStart = Math.max(0, Math.min(effEndSample - minSpanSamples, s));
        onChangeTrim({
          ...trimSettings,
          enabled: true,
          mode: "manual",
          start_sample: nextStart,
          extra_head_beats: 0,
          end_sample: effEndSample,
        });
      }
    } else {
      const fracSrc = Math.max(0, Math.min(1, (localX - negW) / srcW));
      const s = Math.round(fracSrc * sourceSamples);
      const nextEnd = Math.min(sourceSamples, Math.max(effStartSample + minSpanSamples, s));
      onChangeTrim({
        ...trimSettings,
        enabled: true,
        mode: "manual",
        start_sample: effStartSample,
        extra_head_beats: extraHeadBeats,
        end_sample: nextEnd,
      });
    }
  };

  const handleTrimPointerUp = (e: React.PointerEvent<SVGGElement>) => {
    if (!draggingHandle) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    const label =
      draggingHandle === "start"
        ? extraHeadBeats > 0
          ? "Ajustar margem inicial"
          : "Ajustar início do corte"
        : "Ajustar fim do corte";
    onTrimGestureEnd?.(`trim:${draggingHandle}`, label);
    setDraggingHandle(null);
  };

  const peaks = project.source_peaks_db ?? [];

  const wavePath = useMemo(() => {
    if (!peaks.length) return "";
    const step = srcW / peaks.length;
    const mid = svgH / 2;
    const maxAmp = mid - 3;
    let d = "";
    for (let i = 0; i < peaks.length; i++) {
      const x = (negW + i * step).toFixed(1);
      const amp = Math.max(0.6, peaks[i] * maxAmp);
      d += `M${x} ${(mid - amp).toFixed(1)}V${(mid + amp).toFixed(1)}`;
    }
    return d;
  }, [peaks, srcW]);

  const setExtraBeats = (next: number) => {
    const clamped = Math.max(0, Math.min(maxExtraNegBeats, Math.round(next)));
    onChangeTrim({
      ...trimSettings,
      enabled: true,
      mode: "manual",
      start_sample: 0,
      extra_head_beats: clamped,
      end_sample: effEndSample,
    });
  };

  const handleSetAuto = () => {
    onChangeTrim({
      enabled: true,
      mode: "auto",
      start_sample: autoStartSample,
      extra_head_beats: 0,
      end_sample: autoEndSample,
      tail_fade_out_ms: trimSettings.tail_fade_out_ms > 0 ? trimSettings.tail_fade_out_ms : 120,
    });
  };

  const handleSetOriginal = () => {
    onChangeTrim({
      enabled: false,
      mode: "manual",
      start_sample: 0,
      extra_head_beats: 0,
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
    <div className="inspector-section">
      <div className="section-heading">
        <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <Scissors size={12} color="#f59e0b" /> Início e Fim (Corte e Margem)
        </span>
        <span style={{ fontSize: 10, color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
          {trimSettings.enabled ? (trimSettings.mode === "manual" ? "Manual" : "Auto") : "Original"}
        </span>
      </div>

      {/* Piecewise SVG: dedicated negative margin runway (0..48px) + source waveform (48..280px) */}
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
            ref={svgRef}
            viewBox={`0 0 ${svgW} ${svgH}`}
            width="100%"
            height={svgH}
            style={{ display: "block", userSelect: "none", touchAction: "none" }}
            aria-label="Visualização do áudio original com margem extra e alças de corte"
          >
            {/* Negative extra margin zone */}
            <rect x={0} y={0} width={negW} height={svgH} fill="rgba(16, 185, 129, 0.08)" />
            {Array.from({ length: maxExtraNegBeats + 1 }, (_, idx) => {
              const bx = negW * (1 - idx / Math.max(1, maxExtraNegBeats));
              const isBar = idx > 0 && idx % nBeats === 0;
              return (
                <line
                  key={`neg-tick-${idx}`}
                  x1={bx}
                  y1={isBar ? 0 : svgH * 0.25}
                  x2={bx}
                  y2={isBar ? svgH : svgH * 0.75}
                  stroke={isBar ? "rgba(16, 185, 129, 0.45)" : "rgba(16, 185, 129, 0.18)"}
                  strokeWidth={isBar ? 1 : 0.7}
                />
              );
            })}
            {extraHeadBeats > 0 && (
              <rect
                x={startHandleX}
                y={0}
                width={Math.max(0, negW - startHandleX)}
                height={svgH}
                fill="rgba(16, 185, 129, 0.24)"
              />
            )}
            <line x1={negW} y1={0} x2={negW} y2={svgH} stroke="rgba(148, 163, 184, 0.45)" strokeWidth={1} />
            <text
              x={negW + 3}
              y={9}
              fill="#cbd5e1"
              fontSize="7.5"
              fontFamily="monospace"
              fontWeight="700"
              style={{ pointerEvents: "none", paintOrder: "stroke", stroke: "rgba(15, 23, 42, 0.9)", strokeWidth: 2 }}
            >
              0s
            </text>
            <path d={wavePath} stroke="#64748b" strokeWidth={0.9} opacity={0.85} />
            {/* Shaded trimmed-out head & tail */}
            {effStartSample > 0 && (
              <rect x={negW} y={0} width={Math.max(0, xOf(effStartSample) - negW)} height={svgH} fill="rgba(2, 6, 23, 0.74)" />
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
            {/* Original Bar 1 reference line */}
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
            {/* Draggable Start handle */}
            <g
              className="trim-svg-handle"
              style={{ cursor: readOnly ? "default" : "ew-resize" }}
              onPointerDown={(e) => handleTrimPointerDown(e, "start")}
              onPointerMove={handleTrimPointerMove}
              onPointerUp={handleTrimPointerUp}
              onPointerCancel={handleTrimPointerUp}
            >
              <rect x={startHandleX - 7} y={0} width={14} height={svgH} fill="transparent" />
              <line x1={startHandleX} y1={0} x2={startHandleX} y2={svgH} stroke="#10b981" strokeWidth={2} />
              <rect x={startHandleX - 3} y={0} width={6} height={11} rx={1.5} fill="#10b981" />
            </g>
            {/* Draggable End handle */}
            <g
              className="trim-svg-handle"
              style={{ cursor: readOnly ? "default" : "ew-resize" }}
              onPointerDown={(e) => handleTrimPointerDown(e, "end")}
              onPointerMove={handleTrimPointerMove}
              onPointerUp={handleTrimPointerUp}
              onPointerCancel={handleTrimPointerUp}
            >
              <rect x={xOf(effEndSample) - 7} y={0} width={14} height={svgH} fill="transparent" />
              <line x1={xOf(effEndSample)} y1={0} x2={xOf(effEndSample)} y2={svgH} stroke="#10b981" strokeWidth={2} />
              <rect x={xOf(effEndSample) - 3} y={0} width={6} height={11} rx={1.5} fill="#10b981" />
            </g>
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
            <span style={{ color: "#6ee7b7" }}>← Margem extra (até 2c)</span>
            <span style={{ color: "#38bdf8" }}>Azul: c.1 orig. ({firstBeatSec.toFixed(2).replace(".", ",")}s)</span>
          </div>
        </div>
      ) : (
        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
          Prévia visual indisponível para esta música (controles abaixo ativos).
        </div>
      )}

      {/* Beat-snapped extra negative margin stepper */}
      <div className="field">
        <label>Margem inicial extra (encaixada no tempo)</label>
        <div className="trim-neg-stepper">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={readOnly || extraHeadBeats <= 0}
            onClick={() => setExtraBeats(extraHeadBeats - 1)}
            aria-label="Remover 1 tempo de margem"
          >
            −
          </button>
          <span className="trim-neg-readout">
            {extraHeadBeats === 0
              ? `0 tempos (máx. ${maxExtraNegBeats}t / 2c)`
              : `+${extraHeadBeats} tempo${extraHeadBeats === 1 ? "" : "s"} (-${(extraHeadBeats * firstBeatDur).toFixed(2).replace(".", ",")}s)`}
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={readOnly || extraHeadBeats >= maxExtraNegBeats}
            onClick={() => setExtraBeats(extraHeadBeats + 1)}
            aria-label="Adicionar 1 tempo de margem"
          >
            +
          </button>
        </div>
      </div>

      <div className="field-grid">
        <div className="field">
          <label>Corte inicial (s)</label>
          <NumericInput
            className="input input-mono"
            min={0}
            max={Number(Math.max(0, sourceDurSec - minSpanSec).toFixed(2))}
            step={0.05}
            decimals={2}
            value={Number((effStartSample / sr).toFixed(2))}
            onChange={(sec) =>
              onChangeTrim({
                ...trimSettings,
                enabled: true,
                mode: "manual",
                start_sample: Math.max(0, Math.min(effEndSample - minSpanSamples, Math.round(sec * sr))),
                extra_head_beats: 0,
                end_sample: effEndSample,
              })
            }
          />
        </div>
        <div className="field">
          <label>Fim (s · orig {sourceDurSec.toFixed(1).replace(".", ",")}s)</label>
          <NumericInput
            className="input input-mono"
            min={Number(Math.min(sourceDurSec, (effStartSample / sr) + minSpanSec).toFixed(2))}
            max={Number(sourceDurSec.toFixed(2))}
            step={0.1}
            decimals={2}
            value={Number((effEndSample / sr).toFixed(2))}
            onChange={(sec) =>
              onChangeTrim({
                ...trimSettings,
                enabled: true,
                mode: "manual",
                start_sample: effStartSample,
                extra_head_beats: extraHeadBeats,
                end_sample: Math.min(sourceSamples, Math.max(effStartSample + minSpanSamples, Math.round(sec * sr))),
              })
            }
          />
        </div>
      </div>

      <div className="field-grid">
        <div className="field">
          <label>Fade-out Final (ms)</label>
          <NumericInput
            className="input input-mono"
            min={0}
            max={1000}
            step={20}
            integer
            value={trimSettings.tail_fade_out_ms}
            onChange={(ms) =>
              onChangeTrim({
                ...trimSettings,
                enabled: true,
                tail_fade_out_ms: ms,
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
            <label>Último Click (Compasso)</label>
            <NumericInput
              className="input input-mono"
              min={1}
              max={Math.max(1, project.total_bars)}
              step={1}
              integer
              value={clickSettings.manual_stop_bar ?? Math.max(1, project.total_bars)}
              onChange={(bar) => {
                const targetReg =
                  project.regions.find((r) => bar >= r.start_bar && bar < r.end_bar) ??
                  project.regions[project.regions.length - 1];
                const maxB = Math.max(1, targetReg?.time_signature_num ?? nBeats);
                onChangeClickSettings({
                  ...clickSettings,
                  manual_stop_bar: bar,
                  manual_stop_beat: Math.min(maxB, Math.max(1, clickSettings.manual_stop_beat ?? 1)),
                });
              }}
            />
          </div>
          <div className="field">
            <label>Tempo</label>
            <NumericInput
              className="input input-mono"
              min={1}
              max={stopMaxBeat}
              step={1}
              integer
              value={Math.min(stopMaxBeat, Math.max(1, clickSettings.manual_stop_beat ?? 1))}
              onChange={(beat) =>
                onChangeClickSettings({
                  ...clickSettings,
                  manual_stop_beat: Math.min(stopMaxBeat, Math.max(1, beat)),
                })
              }
            />
          </div>
        </div>
      )}

      <div style={{ display: "flex", gap: 6 }}>
        <button
          className="btn btn-secondary btn-sm"
          style={{ flex: 1 }}
          onClick={handleSetAuto}
          type="button"
          title="Detecta silêncio no início e fim (zera margem extra)"
        >
          <RotateCcw size={12} /> Auto
        </button>
        <button
          className="btn btn-secondary btn-sm"
          style={{ flex: 1 }}
          onClick={handleSetOriginal}
          type="button"
          title="Restaura início e fim originais (sem corte e sem margem extra)"
        >
          Original (sem corte)
        </button>
      </div>

      <div style={{ fontSize: 10.5, color: "var(--text-muted)", lineHeight: 1.4 }}>
        Ajuste rápido: preserva suas regiões, avisos de regência e mixagem sem separar novamente.
      </div>

      <button
        id="btn-apply-trim"
        type="button"
        className={`btn ${dirty || clickDirty ? "btn-primary" : "btn-secondary"}`}
        disabled={isSaving}
        onClick={onApplyTrim}
        title={withShortcut("Aplicar início e fim", "save_all")}
      >
        <RefreshCw size={14} className={isSaving ? "spin" : ""} />
        {isSaving
          ? "Aplicando..."
          : dirty
            ? "Aplicar Início e Fim"
            : clickDirty
              ? "Aplicar Parada do Click"
              : "Reaplicar Início e Fim"}
      </button>
    </div>
  );
};
