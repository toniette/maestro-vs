import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Loader2,
  PauseCircle,
  RefreshCw,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import type { AppMode, JobProgress } from "../types";
import type { UseBackgroundJobsResult } from "../hooks/useBackgroundJobs";
import {
  getEngineLabel,
  getExecutionModeLabel,
  getFriendlyErrorMessage,
  getSubStageLabel,
} from "../uiLabels";
import {
  formatJobElapsed,
  getJobCompletionCta,
  getJobKindLabel,
  isJobTerminal,
} from "../utils/jobHelpers";
import { withShortcut } from "../utils/shortcuts";

interface JobsPopoverProps {
  controller: UseBackgroundJobsResult;
  activeProjectId: string | null;
  appMode: AppMode;
  isPlaying: boolean;
  onOpenJobResult: (job: JobProgress) => void;
}

export const JobsPopover: React.FC<JobsPopoverProps> = ({
  controller,
  activeProjectId,
  appMode,
  isPlaying,
  onOpenJobResult,
}) => {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [, setTick] = useState(0);
  const [confirmCancelAll, setConfirmCancelAll] = useState(false);

  const { jobs, isOpen, activeCount, runningJob, hasUnreadError, hasUnreadReady, isReconnecting } =
    controller;

  useEffect(() => {
    if (!confirmCancelAll) return;
    const t = window.setTimeout(() => setConfirmCancelAll(false), 4000);
    return () => window.clearTimeout(t);
  }, [confirmCancelAll]);

  useEffect(() => {
    if (!isOpen) setConfirmCancelAll(false);
  }, [isOpen]);

  // Tick elapsed timer once per second only while popover is open and something is running
  useEffect(() => {
    if (!isOpen || !runningJob) return;
    const id = window.setInterval(() => setTick((t) => t + 1), 1000);
    return () => window.clearInterval(id);
  }, [isOpen, runningJob]);

  // Close popover on Escape or outside click
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      controller.setIsOpen(false);
      window.setTimeout(() => document.getElementById("btn-jobs-popover")?.focus(), 0);
    };
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        controller.setIsOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [isOpen, controller]);

  if (jobs.length === 0) return null;

  const hasTerminal = jobs.some(isJobTerminal);
  const showOpenBlocked = appMode === "show" && isPlaying;

  let triggerClass = "jobs-trigger";
  let triggerText = "Atividades";
  let triggerIcon: React.ReactNode = <Clock size={13} />;

  if (activeCount > 0) {
    if (runningJob?.paused_for_audio) {
      triggerClass += " paused";
      triggerText = activeCount > 1 ? `Em espera · ${activeCount}` : "Em espera";
      triggerIcon = <PauseCircle size={13} />;
    } else {
      triggerClass += " running";
      const pct = runningJob ? Math.round(runningJob.progress) : 0;
      triggerText = activeCount > 1 ? `${pct}% · 1/${activeCount}` : `${pct}%`;
      triggerIcon = <Loader2 size={13} className="spin-icon" />;
    }
  } else if (hasUnreadError) {
    triggerClass += " error";
    triggerText = "Atenção";
    triggerIcon = <AlertTriangle size={13} />;
  } else if (hasUnreadReady) {
    triggerClass += " ready";
    const readyCount = jobs.filter((j) => j.status === "completed").length;
    triggerText = readyCount > 1 ? `${readyCount} prontas` : "Pronta";
    triggerIcon = <CheckCircle2 size={13} />;
  }

  return (
    <div className="jobs-popover-wrap" ref={wrapRef}>
      <button
        id="btn-jobs-popover"
        type="button"
        className={triggerClass}
        onClick={(e) => {
          if (e.detail > 0) e.currentTarget.blur();
          controller.toggleOpen();
        }}
        title="Preparo de músicas"
        aria-haspopup="dialog"
        aria-expanded={isOpen}
      >
        {triggerIcon}
        <span>{triggerText}</span>
      </button>

      {isOpen && (
        <div className="jobs-popover" role="dialog" aria-label="Preparo de músicas">
          <div className="jobs-popover-header">
            <span>Preparo de músicas</span>
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              {activeCount >= 2 && (
                <button
                  type="button"
                  className={confirmCancelAll ? "btn-cancel-all-confirm" : "btn-ghost"}
                  onClick={() => {
                    if (!confirmCancelAll) {
                      setConfirmCancelAll(true);
                      return;
                    }
                    setConfirmCancelAll(false);
                    void controller.cancelAll();
                  }}
                >
                  <XCircle size={11} /> {confirmCancelAll ? "Confirmar?" : "Cancelar fila"}
                </button>
              )}
              {hasTerminal && (
                <button
                  type="button"
                  className="btn-ghost"
                  title="Limpa apenas a lista de atividades; suas músicas salvas não são apagadas"
                  onClick={() => void controller.clearFinished()}
                >
                  <Trash2 size={11} /> Limpar concluídas
                </button>
              )}
              <button
                type="button"
                className="modal-close-btn xs"
                onClick={() => {
                  controller.setIsOpen(false);
                  window.setTimeout(() => document.getElementById("btn-jobs-popover")?.focus(), 0);
                }}
                aria-label="Fechar"
                title={withShortcut("Fechar", "escape")}
              >
                <X size={13} strokeWidth={2.5} />
              </button>
            </div>
          </div>

          {isReconnecting && (
            <div className="jobs-reconnecting">
              Reconectando... o andamento será atualizado em instantes.
            </div>
          )}

          <div className="jobs-popover-list">
            {jobs.map((item) => {
              const title = item.title || "Música";
              const kindLabel = getJobKindLabel(item.kind);
              const engineLabel = item.separation_engine
                ? getEngineLabel(item.separation_engine)
                : null;

              if (item.status === "running") {
                const subText = item.paused_for_audio
                  ? "Em espera para manter o som fluindo sem interrupções"
                  : getSubStageLabel(item.sub_stage);
                const execLabel = getExecutionModeLabel(item.execution_mode);
                return (
                  <div key={item.job_id} className="job-card active">
                    <div className="job-card-top">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="job-card-title">{title}</div>
                        <div className="job-card-meta">
                          {kindLabel}
                          {engineLabel ? ` · ${engineLabel}` : ""}
                          {execLabel && <span className="job-exec-badge">{execLabel}</span>}
                        </div>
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
                          onClick={() => void controller.cancel(item.job_id)}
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
                const posLabel = isRetrying
                  ? `Nova tentativa (${item.attempt} de ${item.max_attempts ?? 3}) · aguardando no final da fila`
                  : item.queue_position && item.queue_position > 1
                    ? `Aguardando na fila (posição ${item.queue_position})`
                    : "Iniciando...";
                return (
                  <div key={item.job_id} className="job-card queued">
                    <div className="job-card-top queued-align">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="job-card-title">{title}</div>
                        <div className={`job-card-meta ${isRetrying ? "job-retry-badge" : ""}`}>
                          {kindLabel} · {posLabel}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn-cancel-pill"
                        onClick={() => void controller.cancel(item.job_id)}
                      >
                        <X size={11} /> Remover
                      </button>
                    </div>
                  </div>
                );
              }

              if (item.status === "completed") {
                const cta = getJobCompletionCta(item, activeProjectId);
                return (
                  <div key={item.job_id} className="job-card done">
                    <div className="job-card-top">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="job-card-title">{title}</div>
                        <div className="job-card-meta">
                          <CheckCircle2 size={11} style={{ color: "#34d399" }} /> Pronto ·{" "}
                          {kindLabel}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn-ghost-icon"
                        onClick={() => void controller.dismiss(item.job_id)}
                        title="Remover da lista"
                        aria-label="Remover da lista"
                      >
                        <X size={13} />
                      </button>
                    </div>
                    <div className="job-card-actions">
                      <button
                        type="button"
                        className="btn-apply-pill"
                        disabled={showOpenBlocked}
                        title={showOpenBlocked ? "Pause a música para abrir" : cta}
                        onClick={() => {
                          onOpenJobResult(item);
                          controller.setIsOpen(false);
                        }}
                      >
                        {cta}
                      </button>
                    </div>
                  </div>
                );
              }

              // failed | cancelled
              const isErr = item.status === "failed";
              return (
                <div key={item.job_id} className={`job-card ${isErr ? "error" : "cancelled"}`}>
                  <div className="job-card-top">
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="job-card-title">{title}</div>
                      <div className="job-card-meta">
                        {isErr ? (
                          <AlertTriangle size={11} style={{ color: "#fb7185" }} />
                        ) : (
                          <XCircle size={11} style={{ color: "var(--text-muted)" }} />
                        )}
                        {isErr ? "Não concluído" : "Cancelado"} · {kindLabel}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn-ghost-icon"
                      onClick={() => void controller.dismiss(item.job_id)}
                      title="Remover da lista"
                      aria-label="Remover da lista"
                    >
                      <X size={13} />
                    </button>
                  </div>
                  <div className="job-card-error">
                    {isErr
                      ? getFriendlyErrorMessage(item.error)
                      : "Operação cancelada. A versão anterior permanece intacta."}
                  </div>
                  {isErr && item.can_retry && (
                    <div className="job-card-actions">
                      <button
                        type="button"
                        className="btn-retry-pill"
                        onClick={() => void controller.retry(item.job_id)}
                      >
                        <RefreshCw size={11} /> Tentar novamente
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
