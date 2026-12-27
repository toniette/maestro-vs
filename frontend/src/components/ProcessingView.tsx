import React from "react";
import { AlertTriangle, Cpu } from "lucide-react";
import type { JobProgress } from "../types";

interface ProcessingViewProps {
  job: JobProgress;
  onDismissError: () => void;
}

export const ProcessingView: React.FC<ProcessingViewProps> = ({ job, onDismissError }) => {
  const isError = job.status === "failed";

  return (
    <div className="modal-backdrop">
      <div className="processing-card">
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div
            style={{
              width: 40,
              height: 40,
              borderRadius: 10,
              background: isError ? "var(--accent-coral-soft)" : "var(--accent-amber-soft)",
              color: isError ? "var(--accent-coral)" : "var(--accent-amber)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {isError ? <AlertTriangle size={20} /> : <Cpu size={20} />}
          </div>
          <div>
            <h2 style={{ fontSize: 16, fontWeight: 700 }}>
              {isError ? "Erro no Processamento" : "Construindo Versão VS Multipista"}
            </h2>
            <p style={{ fontSize: 12, color: "var(--text-secondary)" }}>{job.stage}</p>
          </div>
        </div>

        <div className="progress-track">
          <div className="progress-fill" style={{ width: `${Math.min(100, Math.max(4, job.progress))}%` }} />
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
          <span style={{ color: "var(--text-secondary)" }}>{job.detail || "Processando áudio..."}</span>
          <span style={{ fontFamily: "var(--font-mono)", fontWeight: 700, color: "var(--accent-amber)" }}>
            {Math.round(job.progress)}%
          </span>
        </div>

        {isError && (
          <>
            <div
              style={{
                background: "var(--bg-inset)",
                border: "1px solid rgba(244,63,94,0.35)",
                borderRadius: 6,
                padding: 10,
                fontFamily: "var(--font-mono)",
                fontSize: 11,
                color: "#fda4af",
                maxHeight: 120,
                overflow: "auto",
              }}
            >
              {job.error}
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
