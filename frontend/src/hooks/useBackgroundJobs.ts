import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cancelAllJobs, cancelJob, clearFinishedJobs, deleteJob, fetchActiveJobs, retryJob } from "../api";
import type { JobProgress } from "../types";
import {
  MAX_NOTIFIED_JOB_IDS,
  detectTerminalTransitions,
  isJobActive,
  isJobTerminal,
  pruneNotifiedIds,
} from "../utils/jobHelpers";

const NOTIFIED_STORAGE_KEY = "maestro_notified_job_ids_v1";

function loadNotifiedSet(): Set<string> {
  try {
    const raw = window.localStorage.getItem(NOTIFIED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((x) => typeof x === "string")) : new Set();
  } catch {
    return new Set();
  }
}

function saveNotifiedSet(set: Set<string>): void {
  try {
    window.localStorage.setItem(
      NOTIFIED_STORAGE_KEY,
      JSON.stringify([...set].slice(-MAX_NOTIFIED_JOB_IDS))
    );
  } catch {
    // ignore storage errors
  }
}

export interface UseBackgroundJobsResult {
  jobs: JobProgress[];
  isOpen: boolean;
  setIsOpen: (open: boolean) => void;
  toggleOpen: () => void;
  isReconnecting: boolean;
  busyProjectIds: ReadonlySet<string>;
  activeCount: number;
  runningJob: JobProgress | null;
  unreadCount: number;
  hasUnreadError: boolean;
  hasUnreadReady: boolean;
  isProjectBusy: (projectId: string) => boolean;
  getActiveJobForProject: (projectId: string) => JobProgress | null;
  hydrateInitial: (initialJobs: JobProgress[]) => void;
  registerEnqueuedJob: (job: JobProgress) => void;
  refreshNow: () => Promise<void>;
  cancel: (jobId: string) => Promise<void>;
  cancelAll: (batchId?: string) => Promise<void>;
  retry: (jobId: string) => Promise<void>;
  dismiss: (jobId: string) => Promise<void>;
  clearFinished: () => Promise<void>;
  markProjectUpdatesRead: (projectId: string) => void;
}

export function useBackgroundJobs(
  onJobTerminal: (job: JobProgress) => void,
  showToast: (msg: string, error?: boolean) => void
): UseBackgroundJobsResult {
  const [jobs, setJobs] = useState<JobProgress[]>([]);
  const [isOpen, setIsOpenState] = useState(false);
  const [unreadIds, setUnreadIds] = useState<Set<string>>(() => new Set());
  const [isReconnecting, setIsReconnecting] = useState(false);

  const jobsRef = useRef<JobProgress[]>([]);
  const notifiedIdsRef = useRef<Set<string>>(loadNotifiedSet());
  const isOpenRef = useRef(false);
  const pollFailuresRef = useRef(0);
  const pollTimerRef = useRef<number | null>(null);
  const onJobTerminalRef = useRef(onJobTerminal);

  useEffect(() => {
    onJobTerminalRef.current = onJobTerminal;
  }, [onJobTerminal]);

  useEffect(() => {
    jobsRef.current = jobs;
  }, [jobs]);

  useEffect(() => {
    isOpenRef.current = isOpen;
  }, [isOpen]);

  const applyServerSnapshot = useCallback((incoming: JobProgress[], isBootSeed = false) => {
    const prev = jobsRef.current;
    if (isBootSeed) {
      // Seed pre-existing terminal jobs silently (no catch-up toast spam on F5)
      const nextNotified = new Set(notifiedIdsRef.current);
      const initialUnread = new Set<string>();
      for (const j of incoming) {
        if (isJobTerminal(j)) {
          if (!nextNotified.has(j.job_id)) {
            initialUnread.add(j.job_id);
          }
          nextNotified.add(j.job_id);
        }
      }
      notifiedIdsRef.current = pruneNotifiedIds(nextNotified, incoming);
      saveNotifiedSet(notifiedIdsRef.current);
      setUnreadIds(initialUnread);
      jobsRef.current = incoming;
      setJobs(incoming);
      return;
    }

    const freshly = detectTerminalTransitions(prev, incoming, notifiedIdsRef.current);
    if (freshly.length > 0) {
      const nextNotified = new Set(notifiedIdsRef.current);
      freshly.forEach((j) => nextNotified.add(j.job_id));
      notifiedIdsRef.current = pruneNotifiedIds(nextNotified, incoming);
      saveNotifiedSet(notifiedIdsRef.current);
      if (!isOpenRef.current) {
        setUnreadIds((cur) => {
          const copy = new Set(cur);
          freshly.forEach((j) => copy.add(j.job_id));
          return copy;
        });
      }
    } else {
      notifiedIdsRef.current = pruneNotifiedIds(notifiedIdsRef.current, incoming);
      saveNotifiedSet(notifiedIdsRef.current);
    }

    jobsRef.current = incoming;
    setJobs(incoming);

    for (const finished of freshly) {
      onJobTerminalRef.current(finished);
    }
  }, []);

  const hydrateInitial = useCallback(
    (initialJobs: JobProgress[]) => {
      pollFailuresRef.current = 0;
      setIsReconnecting(false);
      applyServerSnapshot(initialJobs, true);
    },
    [applyServerSnapshot]
  );

  const refreshNow = useCallback(async () => {
    try {
      const list = await fetchActiveJobs(5000);
      pollFailuresRef.current = 0;
      setIsReconnecting(false);
      applyServerSnapshot(list, false);
    } catch {
      pollFailuresRef.current += 1;
      if (pollFailuresRef.current >= 2) {
        setIsReconnecting(true);
      }
    }
  }, [applyServerSnapshot]);

  const activeCount = useMemo(
    () => jobs.filter(isJobActive).length,
    [jobs]
  );

  // Adaptive polling: 1s while any task is queued/running, 0 req/s when idle, capped backoff on error
  useEffect(() => {
    if (activeCount === 0) {
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      return;
    }

    let cancelled = false;
    const scheduleNext = () => {
      if (cancelled) return;
      const delay = pollFailuresRef.current > 0
        ? Math.min(5000, 1000 * Math.pow(1.6, pollFailuresRef.current))
        : 1000;
      pollTimerRef.current = window.setTimeout(async () => {
        if (cancelled) return;
        await refreshNow();
        scheduleNext();
      }, delay);
    };
    scheduleNext();

    return () => {
      cancelled = true;
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [activeCount, refreshNow]);

  // Refresh once when returning to tab
  useEffect(() => {
    const onFocus = () => {
      void refreshNow();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void refreshNow();
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refreshNow]);

  // Gentle browser close guard while preparations are running/queued
  useEffect(() => {
    if (activeCount === 0) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "Há músicas sendo preparadas no momento. Tem certeza de que deseja sair?";
      return e.returnValue;
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [activeCount]);

  const setIsOpen = useCallback(
    (open: boolean) => {
      setIsOpenState(open);
      if (open) {
        setUnreadIds(new Set());
        void refreshNow();
      }
    },
    [refreshNow]
  );

  const toggleOpen = useCallback(() => {
    setIsOpen(!isOpenRef.current);
  }, [setIsOpen]);

  const registerEnqueuedJob = useCallback(
    (job: JobProgress) => {
      const existing = jobsRef.current.filter((j) => j.job_id !== job.job_id);
      const next = [job, ...existing];
      jobsRef.current = next;
      setJobs(next);
      void refreshNow();
    },
    [refreshNow]
  );

  const cancel = useCallback(
    async (jobId: string) => {
      try {
        const updated = await cancelJob(jobId);
        applyServerSnapshot(
          jobsRef.current.map((j) => (j.job_id === jobId ? updated : j)),
          false
        );
        void refreshNow();
      } catch (err) {
        showToast(err instanceof Error ? err.message : "Não foi possível cancelar.", true);
      }
    },
    [applyServerSnapshot, refreshNow, showToast]
  );

  const cancelAll = useCallback(
    async (batchId?: string) => {
      try {
        const res = await cancelAllJobs(batchId);
        if (res.count > 0) {
          showToast(
            res.count === 1
              ? "1 música cancelada."
              : `${res.count} músicas canceladas.`
          );
        }
        await refreshNow();
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : "Não foi possível cancelar a fila.",
          true
        );
      }
    },
    [refreshNow, showToast]
  );

  const retry = useCallback(
    async (jobId: string) => {
      try {
        const res = await retryJob(jobId);
        const nextList = jobsRef.current.filter((j) => j.job_id !== jobId);
        if (res.job) {
          nextList.unshift(res.job);
        }
        jobsRef.current = nextList;
        setJobs(nextList);
        showToast("Música adicionada novamente ao final da fila.");
        await refreshNow();
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : "Não foi possível tentar novamente.",
          true
        );
      }
    },
    [refreshNow, showToast]
  );

  const dismiss = useCallback(
    async (jobId: string) => {
      try {
        await deleteJob(jobId);
        const next = jobsRef.current.filter((j) => j.job_id !== jobId);
        jobsRef.current = next;
        setJobs(next);
        if (next.length === 0) {
          isOpenRef.current = false;
          setIsOpenState(false);
        }
        setUnreadIds((cur) => {
          const copy = new Set(cur);
          copy.delete(jobId);
          return copy;
        });
      } catch (err) {
        showToast(err instanceof Error ? err.message : "Não foi possível remover o item.", true);
      }
    },
    [showToast]
  );

  const clearFinished = useCallback(async () => {
    try {
      await clearFinishedJobs();
      const next = jobsRef.current.filter(isJobActive);
      jobsRef.current = next;
      setJobs(next);
      if (next.length === 0) {
        isOpenRef.current = false;
        setIsOpenState(false);
      }
      setUnreadIds(new Set());
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Não foi possível limpar a lista.", true);
    }
  }, [showToast]);

  const markProjectUpdatesRead = useCallback((projectId: string) => {
    setUnreadIds((cur) => {
      if (cur.size === 0) return cur;
      let changed = false;
      const copy = new Set(cur);
      for (const j of jobsRef.current) {
        if (j.project_id === projectId && isJobTerminal(j) && copy.has(j.job_id)) {
          copy.delete(j.job_id);
          changed = true;
        }
      }
      return changed ? copy : cur;
    });
  }, []);

  const busyProjectIds = useMemo(() => {
    const s = new Set<string>();
    for (const j of jobs) {
      if (isJobActive(j)) s.add(j.project_id);
    }
    return s;
  }, [jobs]);

  const isProjectBusy = useCallback(
    (projectId: string) => busyProjectIds.has(projectId),
    [busyProjectIds]
  );

  const getActiveJobForProject = useCallback(
    (projectId: string) =>
      jobs.find((j) => j.project_id === projectId && isJobActive(j)) ?? null,
    [jobs]
  );

  const runningJob = useMemo(
    () => jobs.find((j) => j.status === "running") ?? null,
    [jobs]
  );

  const unreadStats = useMemo(() => {
    let count = 0;
    let hasError = false;
    let hasReady = false;
    for (const j of jobs) {
      if (!unreadIds.has(j.job_id)) continue;
      count += 1;
      if (j.status === "failed") hasError = true;
      if (j.status === "completed") hasReady = true;
    }
    return { count, hasError, hasReady };
  }, [jobs, unreadIds]);

  return {
    jobs,
    isOpen,
    setIsOpen,
    toggleOpen,
    isReconnecting,
    busyProjectIds,
    activeCount,
    runningJob,
    unreadCount: unreadStats.count,
    hasUnreadError: unreadStats.hasError,
    hasUnreadReady: unreadStats.hasReady,
    isProjectBusy,
    getActiveJobForProject,
    hydrateInitial,
    registerEnqueuedJob,
    refreshNow,
    cancel,
    cancelAll,
    retry,
    dismiss,
    clearFinished,
    markProjectUpdatesRead,
  };
}
