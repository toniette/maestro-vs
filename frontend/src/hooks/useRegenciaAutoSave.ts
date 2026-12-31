import { useCallback, useEffect, useRef, useState } from "react";
import { resetProjectCues, updateCues } from "../api";
import type { CueEvent, ProjectMap, RegenciaSettings } from "../types";
import { getFriendlyErrorMessage } from "../uiLabels";

export type RegenciaSaveStatus = "idle" | "saving" | "realigning" | "saved" | "error";

interface SavePayload {
  kind: "update" | "reset";
  projectId: string;
  gen: number;
  cues?: CueEvent[];
  regencia?: RegenciaSettings;
}

export function didLeadInGeometryChange(prev: ProjectMap, updated: ProjectMap): boolean {
  const prevBars = prev.lead_in_bars ?? prev.count_in_bars;
  const nextBars = updated.lead_in_bars ?? updated.count_in_bars;
  return (
    updated.total_num_samples !== prev.total_num_samples ||
    nextBars !== prevBars ||
    Math.abs(updated.count_in_duration_sec - prev.count_in_duration_sec) > 0.001 ||
    Math.abs(updated.total_duration_sec - prev.total_duration_sec) > 0.001
  );
}

export interface UseRegenciaAutoSaveOptions {
  getActiveProjectId: () => string | null;
  getCommittedProject: (projectId: string) => ProjectMap | null;
  shouldDeferWav?: () => boolean;
  onProjectMetadataReceived: (updated: ProjectMap) => void;
  onCommitNonGeometry: (updated: ProjectMap, prev: ProjectMap, kind: "update" | "reset") => Promise<void>;
  onCommitGeometry: (updated: ProjectMap, prev: ProjectMap, kind: "update" | "reset") => Promise<void>;
}

/**
 * Pure single-flight, latest-wins serializer for Regência edits and Reset.
 * - At most 1 HTTP mutation in flight at a time; intermediate edits coalesce into `queued`.
 * - Enforces stale-gen checks and activeProjectId fencing.
 */
export class RegenciaAutoSaveController {
  private options: UseRegenciaAutoSaveOptions;
  private onStateChange?: () => void;

  status: RegenciaSaveStatus = "idle";
  errorMessage: string | null = null;
  isResetting = false;

  private clientGen = 0;
  private inFlight = false;
  private queued: SavePayload | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private debouncedPayload: SavePayload | null = null;
  private lastFailed: SavePayload | null = null;
  private idleWaiters: Array<() => void> = [];
  private resetResults = new Map<number, ProjectMap | null>();
  private savedResetTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: UseRegenciaAutoSaveOptions, onStateChange?: () => void) {
    this.options = options;
    this.onStateChange = onStateChange;
  }

  setOptions(options: UseRegenciaAutoSaveOptions): void {
    this.options = options;
  }

  private setSaveStatus(next: RegenciaSaveStatus, err: string | null = null): void {
    this.status = next;
    this.errorMessage = err;
    this.onStateChange?.();
  }

  private notifyIdle(): void {
    const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
    waiters.forEach((fn) => fn());
  }

  private async runQueue(): Promise<void> {
    if (this.inFlight) return;
    const next = this.queued;
    if (!next) {
      this.notifyIdle();
      return;
    }
    this.queued = null;
    this.inFlight = true;
    if (next.kind === "reset") {
      this.isResetting = true;
    }
    this.setSaveStatus("saving", null);

    try {
      const prev = this.options.getCommittedProject(next.projectId);
      const deferWav = next.kind === "update" ? Boolean(this.options.shouldDeferWav?.()) : false;
      const updated =
        next.kind === "reset"
          ? await resetProjectCues(next.projectId, next.regencia)
          : deferWav
            ? await updateCues(next.projectId, next.cues ?? [], next.regencia, true)
            : await updateCues(next.projectId, next.cues ?? [], next.regencia);

      if (next.kind === "reset") {
        this.resetResults.set(next.gen, updated);
      }
      this.lastFailed = null;
      this.options.onProjectMetadataReceived(updated);

      const isActive = this.options.getActiveProjectId() === next.projectId;
      const isLatest = next.gen >= this.clientGen && this.queued === null;

      if (isActive && isLatest) {
        const geometryChanged = prev ? didLeadInGeometryChange(prev, updated) : false;
        if (geometryChanged && prev) {
          this.setSaveStatus("realigning", null);
          await this.options.onCommitGeometry(updated, prev, next.kind);
        } else {
          await this.options.onCommitNonGeometry(updated, prev ?? updated, next.kind);
        }
        if (next.gen >= this.clientGen && this.queued === null) {
          this.setSaveStatus("saved", null);
          if (this.savedResetTimer !== null) clearTimeout(this.savedResetTimer);
          this.savedResetTimer = setTimeout(() => {
            if (this.status === "saved") {
              this.setSaveStatus("idle", null);
            }
          }, 2600);
        }
      }
    } catch (err) {
      if (next.kind === "reset") {
        this.resetResults.set(next.gen, null);
      }
      this.lastFailed = next;
      const msg = getFriendlyErrorMessage(err);
      if (next.gen >= this.clientGen && this.queued === null) {
        this.setSaveStatus("error", msg);
      }
    } finally {
      if (next.kind === "reset") {
        this.isResetting = false;
      }
      this.inFlight = false;
      if (this.queued !== null) {
        void this.runQueue();
      } else {
        this.notifyIdle();
      }
    }
  }

  private enqueue(payload: SavePayload): void {
    this.queued = payload;
    if (!this.inFlight) {
      void this.runQueue();
    } else {
      this.setSaveStatus("saving", null);
    }
  }

  scheduleSave(
    projectId: string,
    cues: CueEvent[],
    regencia: RegenciaSettings,
    delayMs: number
  ): void {
    const hasBlankCue = cues.some((c) => c.enabled && c.text.trim() === "");
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.debouncedPayload = null;
    if (hasBlankCue) {
      if (!this.inFlight && this.queued === null && this.status === "saving") {
        this.setSaveStatus("idle", null);
      }
      return;
    }

    const gen = ++this.clientGen;
    const payload: SavePayload = {
      kind: "update",
      projectId,
      gen,
      cues,
      regencia,
    };
    if (delayMs <= 0) {
      this.enqueue(payload);
    } else {
      this.debouncedPayload = payload;
      this.setSaveStatus("saving", null);
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null;
        const p = this.debouncedPayload;
        this.debouncedPayload = null;
        if (p) this.enqueue(p);
      }, delayMs);
    }
  }

  async flush(): Promise<boolean> {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const pending = this.debouncedPayload;
    this.debouncedPayload = null;
    if (pending) {
      this.enqueue(pending);
    }
    if (this.inFlight || this.queued !== null) {
      await new Promise<void>((resolve) => {
        this.idleWaiters.push(resolve);
      });
    }
    return this.status !== "error";
  }

  async resetCues(projectId: string, regencia?: RegenciaSettings): Promise<ProjectMap | null> {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.debouncedPayload = null;
    if (this.inFlight || this.queued !== null) {
      await new Promise<void>((resolve) => {
        this.idleWaiters.push(resolve);
      });
    }
    const gen = ++this.clientGen;
    this.enqueue({ kind: "reset", projectId, gen, regencia });
    if (this.inFlight || this.queued !== null) {
      await new Promise<void>((resolve) => {
        this.idleWaiters.push(resolve);
      });
    }
    const result = this.resetResults.get(gen) ?? null;
    this.resetResults.delete(gen);
    return result;
  }

  retry(): void {
    const failed = this.lastFailed;
    if (!failed) return;
    this.lastFailed = null;
    const gen = ++this.clientGen;
    this.enqueue({ ...failed, gen });
  }

  cancelPending(projectId?: string): void {
    if (projectId && this.debouncedPayload && this.debouncedPayload.projectId !== projectId) {
      return;
    }
    this.clientGen += 1;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.debouncedPayload = null;
    if (this.queued && (!projectId || this.queued.projectId === projectId)) {
      this.queued = null;
    }
    if (!this.inFlight) {
      this.setSaveStatus("idle", null);
    }
  }

  dispose(): void {
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    if (this.savedResetTimer !== null) clearTimeout(this.savedResetTimer);
  }
}

export interface UseRegenciaAutoSaveResult {
  status: RegenciaSaveStatus;
  errorMessage: string | null;
  isSaving: boolean;
  isResetting: boolean;
  scheduleSave: (
    projectId: string,
    cues: CueEvent[],
    regencia: RegenciaSettings,
    delayMs: number
  ) => void;
  resetCues: (projectId: string, regencia?: RegenciaSettings) => Promise<ProjectMap | null>;
  flush: () => Promise<boolean>;
  retry: () => void;
  cancelPending: (projectId?: string) => void;
}

export function useRegenciaAutoSave(
  options: UseRegenciaAutoSaveOptions
): UseRegenciaAutoSaveResult {
  const [, setVersion] = useState(0);
  const controllerRef = useRef<RegenciaAutoSaveController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new RegenciaAutoSaveController(options, () =>
      setVersion((v) => v + 1)
    );
  }
  const ctrl = controllerRef.current;
  ctrl.setOptions(options);

  useEffect(() => {
    return () => {
      ctrl.dispose();
    };
  }, [ctrl]);

  return {
    status: ctrl.status,
    errorMessage: ctrl.errorMessage,
    isSaving: ctrl.status === "saving" || ctrl.status === "realigning",
    isResetting: ctrl.isResetting,
    scheduleSave: useCallback(
      (projectId: string, cues: CueEvent[], regencia: RegenciaSettings, delayMs: number) =>
        ctrl.scheduleSave(projectId, cues, regencia, delayMs),
      [ctrl]
    ),
    resetCues: useCallback(
      (projectId: string, regencia?: RegenciaSettings) => ctrl.resetCues(projectId, regencia),
      [ctrl]
    ),
    flush: useCallback(() => ctrl.flush(), [ctrl]),
    retry: useCallback(() => ctrl.retry(), [ctrl]),
    cancelPending: useCallback((projectId?: string) => ctrl.cancelPending(projectId), [ctrl]),
  };
}
