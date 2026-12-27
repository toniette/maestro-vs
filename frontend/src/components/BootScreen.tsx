import React from "react";
import { AlertTriangle, CheckCircle2, FolderPlus, Loader2, RefreshCw, Square, Waves } from "lucide-react";
import type { JobProgress } from "../types";
import { getFriendlyErrorMessage, getSubStageLabel } from "../uiLabels";
import { formatJobElapsed } from "../utils/jobHelpers";

interface BootScreenProps {
  status: "booting" | "error";
  onRetry: () => void;
}

export const BootScreen: React.FC<BootScreenProps> = ({ status, onRetry }) => {
  return (
    <div className="boot-screen">
      <div className="boot-card">
        <div className="boot-emblem">
          <Waves size={26} />
        </div>
        {status === "booting" ? (
          <>
            <h1 className="boot-title">Preparando o MaestroVS...</h1>
            <p className="boot-sub">
              <Loader2 size={14} className="spin-icon" /> Carregando suas músicas...
            </p>
          </>
        ) : (
          <>
            <h1 className="boot-title">Não foi possível conectar ao som do MaestroVS</h1>
            <p className="boot-sub">
              <AlertTriangle size={14} style={{ color: "#fb7185" }} /> Verifique se o aplicativo
              abriu corretamente e tente novamente.
            </p>
            <button type="button" className="btn btn-primary" onClick={onRetry}>
              <RefreshCw size={14} /> Tentar novamente
            </button>
          </>
        )}
      </div>
    </div>
  );
};

interface EmptyWaitingWorkspaceProps {
  jobs: JobProgress[];
  onCancel: (jobId: string) => void;
  onOpenSong: (job: JobProgress) => void;
  onAddAnother: () => void;
}

export const EmptyWaitingWorkspace: React.FC<EmptyWaitingWorkspaceProps> = ({
  jobs,
  onCancel,
  onOpenSong,
  onAddAnother,
}) => {
  const firstCompleted = jobs.find((j) => j.status === "completed");

  return (
    <div className="empty-waiting-canvas">
      <div className="empty-waiting-card">
        {firstCompleted ? (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <CheckCircle2 size={24} color="#10b981" />
              <h1 style={{ fontSize: 19, fontWeight: 700 }}>Sua música está pronta!</h1>
            </div>
            <p style={{ fontSize: 13, color: "var(--text-secondary)" }}>
              <strong>{firstCompleted.title || "Nova música"}</strong> já foi preparada e está pronta
              para tocar e ajustar.
            </p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn btn-emerald"
                onClick={() => onOpenSong(firstCompleted)}
              >
                Abrir {firstCompleted.title || "música"}
              </button>
              <button type="button" className="btn btn-secondary" onClick={onAddAnother}>
                <FolderPlus size={14} /> Adicionar outra música
              </button>
            </div>
          </>
        ) : (
          <>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <h1 style={{ fontSize: 18, fontWeight: 700 }}>Preparando suas músicas</h1>
              <button type="button" className="btn btn-secondary btn-sm" onClick={onAddAnother}>
                <FolderPlus size={13} /> Adicionar outra música
              </button>
            </div>
            <div className="jobs-popover-list">
              {jobs.map((item) => {
                const title = item.title || "Nova música";
                if (item.status === "running") {
                  const subText = item.paused_for_audio
                    ? "Em espera para manter o som fluindo sem interrupções"
                    : getSubStageLabel(item.sub_stage);
                  return (
                    <div key={item.job_id} className="job-card active">
                      <div className="job-card-top">
                        <span className="job-card-title">{title}</span>
                        <span className="job-card-pct">{Math.round(item.progress)}%</span>
                      </div>
                      <div className="progress-track">
                        <div
                          className="progress-fill"
                          style={{ width: `${Math.min(100, Math.max(4, item.progress))}%` }}
                        />
                      </div>
                      <div className="job-card-foot">
                        <span className="job-card-stage">{subText}</span>
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <span className="job-card-time">{formatJobElapsed(item.started_at)}</span>
                          {item.cancellable !== false && item.sub_stage !== "cancelling" && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => onCancel(item.job_id)}
                            >
                              <Square size={10} /> Cancelar
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                }
                if (item.status === "queued") {
                  return (
                    <div key={item.job_id} className="job-card queued">
                      <div className="job-card-top">
                        <div>
                          <div className="job-card-title">{title}</div>
                          <div className="job-card-meta">
                            {item.queue_position && item.queue_position > 1
                              ? `Aguardando na fila (posição ${item.queue_position})`
                              : "Iniciando..."}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => onCancel(item.job_id)}
                        >
                          Remover da fila
                        </button>
                      </div>
                    </div>
                  );
                }
                return (
                  <div key={item.job_id} className="job-card error">
                    <div className="job-card-title">{title}</div>
                    <div className="job-card-error">
                      {item.status === "failed"
                        ? getFriendlyErrorMessage(item.error)
                        : "Operação cancelada."}
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
    </div>
  );
};
