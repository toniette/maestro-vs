import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, FolderPlus, Loader2, RefreshCw, Waves, X } from "lucide-react";
import type { JobProgress } from "../types";
import {
  getExecutionModeLabel,
  getFriendlyErrorMessage,
  getSubStageLabel,
} from "../uiLabels";
import { formatJobElapsed } from "../utils/jobHelpers";

interface BootScreenProps {
  status: "booting" | "error";
  onRetry: () => void;
}

export const BootScreen: React.FC<BootScreenProps> = ({ status, onRetry }) => {
  const retryBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (status === "error") {
      window.setTimeout(() => retryBtnRef.current?.focus(), 0);
    }
  }, [status]);

  return (
    <div className="boot-screen">
      <div className="boot-card">
        <div className="boot-emblem">
          <Waves size={26} />
        </div>
        {status === "booting" ? (
          <div
            role="status"
            aria-live="polite"
            style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 14 }}
          >
            <h1 className="boot-title">Preparando o MaestroVS...</h1>
            <p className="boot-sub">
              <Loader2 size={14} className="spin-icon" /> Carregando suas músicas...
            </p>
          </div>
        ) : (
          <div
            role="alert"
            style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 14 }}
          >
            <h1 className="boot-title">Não foi possível conectar ao som do MaestroVS</h1>
            <p className="boot-sub">
              <AlertTriangle size={14} style={{ color: "#fb7185" }} /> Verifique se o aplicativo
              abriu corretamente e tente novamente.
            </p>
            <button ref={retryBtnRef} type="button" className="btn btn-primary" onClick={onRetry}>
              <RefreshCw size={14} /> Tentar novamente
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

interface EmptyWaitingWorkspaceProps {
  jobs: JobProgress[];
  onCancel: (jobId: string) => void;
  onCancelAll?: () => void;
  onRetry?: (jobId: string) => void;
  onOpenSong: (job: JobProgress) => void;
  onAddAnother: () => void;
}

export const EmptyWaitingWorkspace: React.FC<EmptyWaitingWorkspaceProps> = ({
  jobs,
  onCancel,
  onCancelAll,
  onRetry,
  onOpenSong,
  onAddAnother,
}) => {
  const [, setTick] = useState(0);
  const [confirmCancelAll, setConfirmCancelAll] = useState(false);
  const hasRunning = jobs.some((j) => j.status === "running");
  const activeCount = jobs.filter((j) => j.status === "queued" || j.status === "running").length;

  useEffect(() => {
    if (!confirmCancelAll) return;
    const t = window.setTimeout(() => setConfirmCancelAll(false), 4000);
    return () => window.clearTimeout(t);
  }, [confirmCancelAll]);

  useEffect(() => {
    if (!hasRunning) return;
    const id = window.setInterval(() => setTick((t) => t + 1), 1000);
    return () => window.clearInterval(id);
  }, [hasRunning]);

  const firstCompleted = jobs.find((j) => j.status === "completed");
  const remainingJobs = firstCompleted
    ? jobs.filter((j) => j.job_id !== firstCompleted.job_id)
    : jobs;

  return (
    <div className="empty-waiting-canvas">
      <div className="empty-waiting-card">
        {firstCompleted && (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 10,
              padding: "12px 14px",
              borderRadius: 8,
              border: "1px solid rgba(16, 185, 129, 0.35)",
              background: "rgba(16, 185, 129, 0.08)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <CheckCircle2 size={22} color="#10b981" />
              <h1 style={{ fontSize: 18, fontWeight: 700, margin: 0 }}>Sua música está pronta!</h1>
            </div>
            <p style={{ fontSize: 13, color: "var(--text-secondary)", margin: 0 }}>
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
          </div>
        )}

        {remainingJobs.length > 0 && (
          <>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <h1 style={{ fontSize: firstCompleted ? 15 : 18, fontWeight: 700, margin: 0 }}>
                {firstCompleted ? "Outras músicas na fila" : "Preparando suas músicas"}
              </h1>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                {onCancelAll && activeCount >= 1 && (
                  <button
                    type="button"
                    className={confirmCancelAll ? "btn-cancel-all-confirm" : "btn btn-secondary btn-sm"}
                    onClick={() => {
                      if (!confirmCancelAll) {
                        setConfirmCancelAll(true);
                        return;
                      }
                      setConfirmCancelAll(false);
                      onCancelAll();
                    }}
                  >
                    <X size={13} /> {confirmCancelAll ? "Confirmar?" : "Cancelar fila"}
                  </button>
                )}
                {!firstCompleted && (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={onAddAnother}>
                    <FolderPlus size={13} /> Adicionar outra música
                  </button>
                )}
              </div>
            </div>
            <div className="jobs-popover-list">
              {remainingJobs.map((item) => {
                const title = item.title || "Nova música";
                if (item.status === "running") {
                  const subText = item.paused_for_audio
                    ? "Em espera para manter o som fluindo sem interrupções"
                    : getSubStageLabel(item.sub_stage);
                  const execLabel = getExecutionModeLabel(item.execution_mode);
                  return (
                    <div key={item.job_id} className="job-card active">
                      <div className="job-card-top">
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <span className="job-card-title">{title}</span>
                          {execLabel && <span className="job-exec-badge">{execLabel}</span>}
                        </div>
                        <div className="job-card-stats">
                          <span className="job-card-pct">{Math.round(item.progress)}%</span>
                          <span className="job-card-time">{formatJobElapsed(item.started_at)}</span>
                        </div>
                      </div>
                      {item.cloud_notice && (
                        <div className="job-cloud-notice">{item.cloud_notice}</div>
                      )}
                      <div className="progress-track">
                        <div
                          className="progress-fill"
                          style={{ width: `${Math.min(100, Math.max(4, item.progress))}%` }}
                        />
                      </div>
                      <div className="job-card-foot">
                        <span className="job-card-stage">{subText}</span>
                        {item.cancellable !== false && item.sub_stage !== "cancelling" && (
                          <button
                            type="button"
                            className="btn-cancel-pill"
                            onClick={() => onCancel(item.job_id)}
                          >
                            <X size={11} /> Cancelar
                          </button>
                        )}
                      </div>
                    </div>
                  );
                }
                if (item.status === "queued") {
                  const isRetrying = (item.attempt ?? 1) > 1;
                  return (
                    <div key={item.job_id} className="job-card queued">
                      <div className="job-card-top queued-align">
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div className="job-card-title">{title}</div>
                          <div className={`job-card-meta ${isRetrying ? "job-retry-badge" : ""}`}>
                            {isRetrying
                              ? `Nova tentativa (${item.attempt} de ${item.max_attempts ?? 3}) · aguardando no final da fila`
                              : item.queue_position && item.queue_position > 1
                                ? `Aguardando na fila (posição ${item.queue_position})`
                                : "Iniciando..."}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn-cancel-pill"
                          onClick={() => onCancel(item.job_id)}
                        >
                          <X size={11} /> Remover
                        </button>
                      </div>
                    </div>
                  );
                }
                if (item.status === "completed") {
                  return (
                    <div key={item.job_id} className="job-card done">
                      <div className="job-card-top">
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div className="job-card-title">{title}</div>
                          <div className="job-card-meta">Pronto</div>
                        </div>
                        <button
                          type="button"
                          className="btn-apply-pill"
                          onClick={() => onOpenSong(item)}
                        >
                          Abrir
                        </button>
                      </div>
                    </div>
                  );
                }
                const isErr = item.status === "failed";
                return (
                  <div key={item.job_id} className={`job-card ${isErr ? "error" : "cancelled"}`}>
                    <div className="job-card-title">{title}</div>
                    <div className="job-card-error">
                      {isErr
                        ? getFriendlyErrorMessage(item.error)
                        : "Operação cancelada."}
                    </div>
                    {isErr && item.can_retry && onRetry && (
                      <div className="job-card-actions">
                        <button
                          type="button"
                          className="btn-retry-pill"
                          onClick={() => onRetry(item.job_id)}
                        >
                          <RefreshCw size={11} /> Tentar novamente
                        </button>
                      </div>
                    )}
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
