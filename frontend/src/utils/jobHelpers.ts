import type { JobProgress } from "../types";

export const TERMINAL_JOB_STATUSES = new Set<JobProgress["status"]>([
  "completed",
  "failed",
  "cancelled",
]);

export function isJobActive(job: JobProgress): boolean {
  return job.status === "queued" || job.status === "running";
}

export function isJobTerminal(job: JobProgress): boolean {
  return TERMINAL_JOB_STATUSES.has(job.status);
}

export function getJobKindLabel(kind?: JobProgress["kind"]): string {
  if (kind === "reseparate") return "Atualização de instrumentos";
  if (kind === "transpose") return "Ajuste de tom";
  return "Nova música";
}

export function getJobCompletionCta(
  job: JobProgress,
  activeProjectId: string | null
): string {
  if (job.kind === "transpose") {
    return "Aplicar novo tom";
  }
  if (job.kind === "reseparate") {
    if (activeProjectId && job.project_id === activeProjectId) {
      return "Aplicar novos instrumentos";
    }
    return "Abrir música atualizada";
  }
  return "Abrir música";
}

export function formatJobElapsed(startedAt?: string | null, finishedAt?: string | null): string {
  if (!startedAt) return "00:00";
  const startMs = Date.parse(startedAt);
  const endMs = finishedAt ? Date.parse(finishedAt) : Date.now();
  const totalSec = Math.max(0, Math.floor((endMs - startMs) / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function detectTerminalTransitions(
  prevJobs: JobProgress[],
  nextJobs: JobProgress[],
  notifiedIds: Set<string>
): JobProgress[] {
  const prevStatus = new Map(prevJobs.map((j) => [j.job_id, j.status]));
  const freshlyTerminal: JobProgress[] = [];
  for (const job of nextJobs) {
    if (!isJobTerminal(job)) continue;
    if (notifiedIds.has(job.job_id)) continue;
    const old = prevStatus.get(job.job_id);
    if (old === undefined || old === "queued" || old === "running") {
      freshlyTerminal.push(job);
    }
  }
  return freshlyTerminal;
}

export function pruneNotifiedIds(notifiedIds: Set<string>, currentJobs: JobProgress[], max = 50): Set<string> {
  const validIds = new Set(currentJobs.map((j) => j.job_id));
  const kept = [...notifiedIds].filter((id) => validIds.has(id)).slice(-max);
  return new Set(kept);
}
