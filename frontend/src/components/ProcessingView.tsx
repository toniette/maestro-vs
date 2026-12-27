import React, { useEffect, useState } from "react";
import { AlertTriangle, Music2, Square, XCircle } from "lucide-react";
import type { JobProgress } from "../types";
import { getFriendlyErrorMessage, getSubStageLabel } from "../uiLabels";

interface ProcessingViewProps {
  job: JobProgress;
  isReseparation?: boolean;
  onCancel?: () => void;
  onDismissError: () => void;
}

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

  const subLabel = getSubStageLabel(job.sub_stage);
  const friendlyDetail = isError
    ? getFriendlyErrorMessage(job.error || job.detail)
    : isCancelled
      ? "Operação cancelada. A versão anterior permanece intacta."
      : subLabel;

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
            {isError ? <AlertTriangle size={20} /> : isCancelled ? <XCircle size={20} /> : <Music2 size={20} />}
          </div>
          <div style={{ minWidth: 0, flex: 1 }}>
            <h2 style={{ fontSize: 16, fontWeight: 700 }}>
              {isError
                ? "Não foi possível concluir"
                : isCancelled
                  ? "Processamento Cancelado"
                  : isReseparation
                    ? "Atualizando Instrumentos"
                    : "Preparando Sua Música"}
            </h2>
            <p style={{ fontSize: 12, color: "var(--text-secondary)" }}>{subLabel}</p>
          </div>
        </div>

        {!isTerminal && (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 11 }}>
            <span className="status-pill ok">{subLabel}</span>
            <span style={{ fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>
              Tempo decorrido: {formatElapsed(elapsedSec)}
            </span>
          </div>
        )}

        {isReseparation && !isTerminal && (
          <p style={{ fontSize: 11.5, color: "var(--text-secondary)", lineHeight: 1.45 }}>
            Suas regiões, avisos de regência e mixagem serão preservados; os instrumentos só serão
            substituídos ao final.
          </p>
        )}

        <div className="progress-track">
          <div className="progress-fill" style={{ width: `${Math.min(100, Math.max(4, job.progress))}%` }} />
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, gap: 10 }}>
          <span style={{ color: "var(--text-secondary)", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
            {friendlyDetail}
          </span>
          <span style={{ fontFamily: "var(--font-mono)", fontWeight: 700, color: "var(--accent-amber)", flexShrink: 0 }}>
            {Math.round(job.progress)}%
          </span>
        </div>

        {!isTerminal && onCancel && job.cancellable !== false && (
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <button
              id="btn-cancel-job"
              type="button"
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
                fontSize: 12,
                color: isError ? "#fda4af" : "var(--text-secondary)",
                lineHeight: 1.45,
              }}
            >
              {friendlyDetail}
            </div>
            <button type="button" className="btn btn-secondary" onClick={onDismissError}>
              Fechar
            </button>
          </>
        )}
      </div>
    </div>
  );
};
