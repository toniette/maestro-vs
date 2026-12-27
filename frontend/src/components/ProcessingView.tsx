import React, { useEffect, useState } from "react";
import { AlertTriangle, Cpu, Square, XCircle } from "lucide-react";
import type { JobProgress } from "../types";

interface ProcessingViewProps {
  job: JobProgress;
  isReseparation?: boolean;
  onCancel?: () => void;
  onDismissError: () => void;
}

const SUB_STAGE_LABELS: Record<string, string> = {
  queued: "Na fila",
  starting: "Iniciando",
  downloading_model: "Download único de checkpoint",
  loading_model: "Carregando modelo",
  separating: "Separação neural",
  quantizing: "Alinhamento / Bypass R3",
  rendering_guides: "Click & Regência",
  cancelling: "Cancelando...",
  cancelled: "Cancelado",
};

function formatElapsed(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export const ProcessingView: React.FC<ProcessingViewProps> = ({
  job,
  isReseparation = false,
  onCancel,
  onDismissError,
}) => {
  const isError = job.status === "failed";
  const isCancelled = job.status === "cancelled";
  const isTerminal = isError || isCancelled;
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    if (isTerminal) return;
    const baseMs = job.started_at ? Date.parse(job.started_at) : Date.now();
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - baseMs) / 1000)));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [job.job_id, job.started_at, isTerminal]);

  const subLabel = job.sub_stage ? SUB_STAGE_LABELS[job.sub_stage] : "";

  return (
    <div className="modal-backdrop">
      <div className="processing-card">
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div
            style={{
              width: 40,
              height: 40,
              borderRadius: 10,
              background: isError
                ? "var(--accent-coral-soft)"
                : isCancelled
                  ? "var(--bg-elevated)"
                  : "var(--accent-amber-soft)",
              color: isError
                ? "var(--accent-coral)"
                : isCancelled
                  ? "var(--text-secondary)"
                  : "var(--accent-amber)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {isError ? <AlertTriangle size={20} /> : isCancelled ? <XCircle size={20} /> : <Cpu size={20} />}
          </div>
          <div style={{ minWidth: 0, flex: 1 }}>
            <h2 style={{ fontSize: 16, fontWeight: 700 }}>
              {isError
                ? "Erro no Processamento"
                : isCancelled
                  ? "Processamento Cancelado"
                  : isReseparation
                    ? "Re-separando Stems do Projeto"
                    : "Construindo Versão VS Multipista"}
            </h2>
            <p style={{ fontSize: 12, color: "var(--text-secondary)" }}>{job.stage}</p>
          </div>
          {job.device && (
            <span className="status-pill warn" style={{ flexShrink: 0 }}>
              {job.device.toUpperCase()}
            </span>
          )}
        </div>

        {(subLabel || !isTerminal) && (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 11 }}>
            <span className="status-pill ok" style={{ opacity: subLabel ? 1 : 0.7 }}>
              {subLabel || "Processando"}
            </span>
            <span style={{ fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>
              Tempo decorrido: {formatElapsed(elapsedSec)}
            </span>
          </div>
        )}

        {isReseparation && !isTerminal && (
          <p style={{ fontSize: 11.5, color: "var(--text-secondary)", lineHeight: 1.45 }}>
            Suas regiões de andamento, cues de regência e controles do mixer serão preservados; os
            stems atuais só serão substituídos após o sucesso completo.
          </p>
        )}

        <div className="progress-track">
          <div className="progress-fill" style={{ width: `${Math.min(100, Math.max(4, job.progress))}%` }} />
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, gap: 10 }}>
          <span style={{ color: "var(--text-secondary)", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
            {job.detail || "Processando áudio..."}
          </span>
          <span style={{ fontFamily: "var(--font-mono)", fontWeight: 700, color: "var(--accent-amber)", flexShrink: 0 }}>
            {Math.round(job.progress)}%
          </span>
        </div>

        {!isTerminal && onCancel && job.cancellable !== false && (
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <button
              id="btn-cancel-job"
              className="btn btn-secondary btn-sm"
              onClick={onCancel}
              disabled={job.sub_stage === "cancelling"}
            >
              <Square size={12} />
              {job.sub_stage === "cancelling" ? "Cancelando..." : "Cancelar"}
            </button>
          </div>
        )}

        {isTerminal && (
          <>
            <div
              style={{
                background: "var(--bg-inset)",
                border: isError ? "1px solid rgba(244,63,94,0.35)" : "1px solid var(--border-medium)",
                borderRadius: 6,
                padding: 10,
                fontFamily: "var(--font-mono)",
                fontSize: 11,
                color: isError ? "#fda4af" : "var(--text-secondary)",
                maxHeight: 120,
                overflow: "auto",
              }}
            >
              {job.error || job.detail || (isCancelled ? "Operação cancelada. O projeto anterior permanece intacto." : "")}
            </div>
            <button className="btn btn-secondary" onClick={onDismissError}>
              Fechar
            </button>
          </>
        )}
      </div>
    </div>
  );
};
