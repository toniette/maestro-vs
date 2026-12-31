import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createShow,
  deleteShow,
  duplicateShow,
  fetchShows,
  updateShow,
  updateShowKeepalive,
} from "../api";
import type {
  ProjectMap,
  ShowItem,
  ShowPlan,
  ShowSongItem,
  ShowTrackMixDefaults,
  TrackMixState,
} from "../types";
import {
  computeTrackOverridePatch,
  findNextPlayableSongIndex,
  findPrevPlayableSongIndex,
  resolveShowTrackMix,
} from "../utils/showMix";
import { useUndoStack, type HistoryEntry } from "./useUndoStack";

export type ShowMixScope = "song" | "show";

export interface ShowHistorySnapshot {
  plan: ShowPlan;
  soloMap: Record<string, boolean>;
  masterVolume: number;
}

function clonePlan(plan: ShowPlan): ShowPlan {
  return JSON.parse(JSON.stringify(plan)) as ShowPlan;
}

export function clearShowOverrideKeys(
  items: ShowItem[],
  trackIds: string[],
  keys: Array<"volume" | "pan" | "muted" | "mono">
): ShowItem[] {
  if (!trackIds.length || !keys.length) return items;
  const idSet = new Set(trackIds);
  return items.map((it) => {
    if (it.type !== "song") return it;
    let changed = false;
    const nextOverrides = { ...it.mix_overrides };
    for (const tid of idSet) {
      const ov = nextOverrides[tid];
      if (!ov) continue;
      const copy = { ...ov };
      for (const k of keys) {
        if (copy[k] !== undefined) {
          delete copy[k];
          changed = true;
        }
      }
      if (Object.keys(copy).length === 0) {
        delete nextOverrides[tid];
      } else {
        nextOverrides[tid] = copy;
      }
    }
    return changed ? { ...it, mix_overrides: nextOverrides } : it;
  });
}

export interface UseShowModeResult {
  shows: ShowPlan[];
  activeShow: ShowPlan | null;
  activeItemId: string | null;
  activeItemIndex: number;
  activeItem: ShowSongItem | null;
  queuedNextItemId: string | null;
  crossedDividerBanner: string | null;
  endOfShowReached: boolean;
  mixScope: ShowMixScope;
  saveStatus: "idle" | "saving" | "saved" | "error";
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  setMixScope: (scope: ShowMixScope) => void;
  setActiveItemId: (id: string | null) => void;
  setActiveItemIndex: (idx: number) => void;
  setQueuedNextItemId: (id: string | null) => void;
  setCrossedDividerBanner: (label: string | null) => void;
  clearCrossedBanner: () => void;
  loadShows: () => Promise<ShowPlan[]>;
  selectShow: (showId: string) => void;
  createNewShow: (name: string, initialProjects?: ProjectMap[]) => Promise<ShowPlan | null>;
  renameActiveShow: (name: string) => void;
  duplicateActiveShow: () => Promise<ShowPlan | null>;
  deleteActiveShow: () => Promise<void>;
  addSongItem: (project: ProjectMap) => void;
  addDividerItem: (label: string, kind: "section" | "break") => void;
  removeItem: (itemId: string) => void;
  moveItem: (itemId: string, delta: -1 | 1) => void;
  updateItemMeta: (
    itemId: string,
    patch: { key?: string; notes?: string; label?: string; manual_trim_db?: number }
  ) => void;
  updateShowSettings: (
    patch: Partial<
      Pick<
        ShowPlan,
        | "target_lufs"
        | "target_lufs_saved"
        | "auto_advance"
        | "auto_advance_countdown_sec"
        | "keep_guides_on_panic"
        | "master_volume"
        | "master_chain"
        | "stage_output_mode"
      >
    >,
    historyLabel?: string,
    coalesceKey?: string,
    skipHistory?: boolean
  ) => void;
  replaceOrphanSong: (itemId: string, project: ProjectMap) => void;
  applyShowMixChange: (
    trackId: string,
    patch: Partial<TrackMixState>,
    currentProject: ProjectMap,
    opts?: { skipHistory?: boolean; label?: string; currentSoloMap?: Record<string, boolean>; masterVolume?: number }
  ) => Record<string, TrackMixState>;
  applyShowTracksMuteBatch: (
    mutesByTrackId: Record<string, boolean>,
    currentProject: ProjectMap,
    label?: string,
    masterVolume?: number
  ) => void;
  applyShowPresetAllTracks: (
    nextMix: Record<string, TrackMixState>,
    currentProject: ProjectMap,
    label?: string,
    masterVolume?: number
  ) => void;
  resetActiveSongOverrides: () => void;
  promoteSongMixToShowDefault: (currentProject: ProjectMap, currentMix: Record<string, TrackMixState>) => void;
  resolveMixForProject: (project: ProjectMap, item?: ShowSongItem | null) => Record<string, TrackMixState>;
  findNextPlayable: (
    fromIdx?: number
  ) => { index: number; item: ShowSongItem | null; crossedDividerLabel: string | null; crossedBreak: boolean };
  findPrevPlayable: (fromIdx?: number) => { index: number; item: ShowSongItem | null };
  flushSave: () => Promise<boolean>;
  markEndOfShow: (reached: boolean) => void;
  undoShow: () => HistoryEntry<ShowHistorySnapshot> | null;
  redoShow: () => HistoryEntry<ShowHistorySnapshot> | null;
  restoreShowSnapshot: (snapshot: ShowHistorySnapshot) => void;
  beginShowGesture: (key: string, soloMap: Record<string, boolean>, masterVolume: number) => void;
  commitShowGesture: (key: string, label: string, soloMap: Record<string, boolean>, masterVolume: number) => boolean;
  cancelShowGesture: (key?: string) => ShowHistorySnapshot | null;
  flushShowBucket: () => boolean;
  recordShowMasterVolume: (
    beforeMaster: number,
    afterMaster: number,
    soloMap: Record<string, boolean>
  ) => void;
}

function makeId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

export function useShowMode(
  projects: ProjectMap[],
  showToast: (msg: string, error?: boolean) => void
): UseShowModeResult {
  const [shows, setShows] = useState<ShowPlan[]>([]);
  const [activeShowId, setActiveShowId] = useState<string | null>(null);
  const [activeItemId, setActiveItemId] = useState<string | null>(null);
  const [queuedNextItemId, setQueuedNextItemId] = useState<string | null>(null);
  const [crossedDividerBanner, setCrossedDividerBanner] = useState<string | null>(null);
  const [endOfShowReached, setEndOfShowReached] = useState(false);
  const [mixScope, setMixScope] = useState<ShowMixScope>("song");
  const [saveStatus, setSaveStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");

  const showsRef = useRef<ShowPlan[]>(shows);
  const activeShowIdRef = useRef<string | null>(activeShowId);
  const activeItemIdRef = useRef<string | null>(activeItemId);
  const soloMapRef = useRef<Record<string, boolean>>({});
  const masterVolumeRef = useRef<number>(0.9);

  showsRef.current = shows;
  activeShowIdRef.current = activeShowId;
  activeItemIdRef.current = activeItemId;

  // Single-flight latest-wins save queue (prevents older PUT responses clobbering Ctrl+Z)
  const saveTimerRef = useRef<number | null>(null);
  const saveGenByShowRef = useRef<Map<string, number>>(new Map());
  const deletedShowIdsRef = useRef<Set<string>>(new Set());
  const inFlightSaveRef = useRef(false);
  const inFlightShowIdRef = useRef<string | null>(null);
  const inFlightAbortRef = useRef<AbortController | null>(null);
  const inFlightPromiseRef = useRef<Promise<void> | null>(null);
  const lastSaveOkRef = useRef(true);
  const queuedSaveRef = useRef<{ plan: ShowPlan; gen: number } | null>(null);
  const pendingPlanRef = useRef<{ plan: ShowPlan; gen: number } | null>(null);
  const idleWaitersRef = useRef<Array<() => void>>([]);

  const availableProjectIds = useMemo(
    () => new Set(projects.map((p) => p.project_id)),
    [projects]
  );

  const activeShow = useMemo(
    () => shows.find((s) => s.show_id === activeShowId) ?? shows[0] ?? null,
    [shows, activeShowId]
  );

  const getActiveShowLive = useCallback((): ShowPlan | null => {
    const list = showsRef.current;
    const id = activeShowIdRef.current;
    return list.find((s) => s.show_id === id) ?? list[0] ?? null;
  }, []);

  const activeItemIndex = useMemo(() => {
    if (!activeShow || !activeItemId) return -1;
    return activeShow.items.findIndex((it) => it.id === activeItemId);
  }, [activeShow, activeItemId]);

  const activeItem = useMemo(() => {
    if (!activeShow || activeItemIndex < 0) return null;
    const it = activeShow.items[activeItemIndex];
    return it && it.type === "song" ? it : null;
  }, [activeShow, activeItemIndex]);

  const setActiveItemIndex = useCallback(
    (idx: number) => {
      const show = getActiveShowLive();
      if (!show || idx < 0 || idx >= show.items.length) {
        setActiveItemId(null);
        return;
      }
      setActiveItemId(show.items[idx].id);
    },
    [getActiveShowLive]
  );

  const history = useUndoStack<ShowHistorySnapshot>(activeShow?.show_id ?? null, 100);

  const notifyIdle = useCallback(() => {
    const list = idleWaitersRef.current.splice(0, idleWaitersRef.current.length);
    list.forEach((fn) => fn());
  }, []);

  const drainSaveQueueRef = useRef<() => Promise<void>>(async () => {});

  const drainSaveQueue = useCallback(async () => {
    if (inFlightSaveRef.current) return;
    const req = queuedSaveRef.current;
    if (!req) {
      notifyIdle();
      return;
    }
    const targetShowId = req.plan.show_id;
    if (deletedShowIdsRef.current.has(targetShowId)) {
      queuedSaveRef.current = null;
      notifyIdle();
      return;
    }
    queuedSaveRef.current = null;
    inFlightSaveRef.current = true;
    inFlightShowIdRef.current = targetShowId;
    const abortCtrl = new AbortController();
    inFlightAbortRef.current = abortCtrl;
    setSaveStatus("saving");
    const runPromise = (async () => {
      try {
        const saved = await updateShow(targetShowId, req.plan, abortCtrl.signal);
        if (deletedShowIdsRef.current.has(targetShowId)) return;
        const latestGen = saveGenByShowRef.current.get(targetShowId) ?? 0;
        lastSaveOkRef.current = true;
        // Only overwrite React state if no newer local mutation/undo superseded this request for this show
        const hasNewerQueued =
          (queuedSaveRef.current?.plan.show_id === targetShowId) ||
          (pendingPlanRef.current?.plan.show_id === targetShowId);
        if (req.gen >= latestGen && !hasNewerQueued) {
          const next = showsRef.current.map((s) => (s.show_id === saved.show_id ? saved : s));
          showsRef.current = next;
          setShows(next);
          setSaveStatus("saved");
        }
      } catch (err) {
        if (abortCtrl.signal.aborted || deletedShowIdsRef.current.has(targetShowId)) {
          return;
        }
        const latestGen = saveGenByShowRef.current.get(targetShowId) ?? 0;
        const hasNewerQueued = queuedSaveRef.current?.plan.show_id === targetShowId;
        if (req.gen >= latestGen && !hasNewerQueued) {
          lastSaveOkRef.current = false;
          setSaveStatus("error");
          showToast(err instanceof Error ? err.message : "Erro ao salvar plano de show.", true);
        }
      } finally {
        inFlightSaveRef.current = false;
        inFlightShowIdRef.current = null;
        inFlightAbortRef.current = null;
        inFlightPromiseRef.current = null;
        if (queuedSaveRef.current !== null) {
          void drainSaveQueueRef.current();
        } else {
          notifyIdle();
        }
      }
    })();
    inFlightPromiseRef.current = runPromise;
    await runPromise;
  }, [notifyIdle, showToast]);

  drainSaveQueueRef.current = drainSaveQueue;

  const schedulePlanSave = useCallback(
    (plan: ShowPlan, delayMs = 450) => {
      const nextGen = (saveGenByShowRef.current.get(plan.show_id) ?? 0) + 1;
      saveGenByShowRef.current.set(plan.show_id, nextGen);
      pendingPlanRef.current = { plan, gen: nextGen };
      setSaveStatus("saving");
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (delayMs <= 0) {
        const p = pendingPlanRef.current;
        pendingPlanRef.current = null;
        if (p) {
          queuedSaveRef.current = p;
          void drainSaveQueue();
        }
        return;
      }
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        const p = pendingPlanRef.current;
        pendingPlanRef.current = null;
        if (p) {
          queuedSaveRef.current = p;
          void drainSaveQueue();
        }
      }, delayMs);
    },
    [drainSaveQueue]
  );

  const flushSave = useCallback(async (): Promise<boolean> => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const pending = pendingPlanRef.current;
    pendingPlanRef.current = null;
    if (pending) {
      queuedSaveRef.current = pending;
      void drainSaveQueue();
    }
    if (inFlightSaveRef.current || queuedSaveRef.current !== null) {
      await new Promise<void>((resolve) => {
        idleWaitersRef.current.push(resolve);
      });
    }
    return lastSaveOkRef.current;
  }, [drainSaveQueue]);

  // Clear pending debounce timer on unmount & flush pending autosave on unload/unmount (<= 60 KiB keepalive)
  useEffect(() => {
    const flushKeepalive = () => {
      const pending = pendingPlanRef.current ?? queuedSaveRef.current;
      if (pending && !deletedShowIdsRef.current.has(pending.plan.show_id)) {
        const ok = updateShowKeepalive(pending.plan.show_id, pending.plan);
        if (!ok) {
          console.warn("Plano de show excede 60 KiB para envio rápido ao fechar a janela.");
        }
      }
    };
    window.addEventListener("beforeunload", flushKeepalive);
    return () => {
      window.removeEventListener("beforeunload", flushKeepalive);
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      flushKeepalive();
    };
  }, []);

  const mutateActiveShow = useCallback(
    (
      updater: (plan: ShowPlan) => ShowPlan,
      opts?: {
        historyLabel?: string;
        coalesceKey?: string;
        skipHistory?: boolean;
        delayMs?: number;
        soloMap?: Record<string, boolean>;
        masterVolume?: number;
      }
    ): ShowPlan | null => {
      const current = getActiveShowLive();
      if (!current) return null;
      const prevSoloMap = { ...soloMapRef.current };
      const prevMasterVolume = masterVolumeRef.current;
      const updated = updater(current);
      if (opts?.soloMap) soloMapRef.current = { ...opts.soloMap };
      if (opts?.masterVolume !== undefined) masterVolumeRef.current = opts.masterVolume;

      if (!opts?.skipHistory && opts?.historyLabel) {
        const beforePlan = clonePlan(current);
        const beforeSnap: ShowHistorySnapshot = {
          plan: beforePlan,
          soloMap: prevSoloMap,
          masterVolume: prevMasterVolume,
        };
        const afterSnap: ShowHistorySnapshot = {
          plan: clonePlan(updated),
          soloMap: { ...soloMapRef.current },
          masterVolume: masterVolumeRef.current,
        };
        if (opts.coalesceKey) {
          history.recordCoalesced(opts.coalesceKey, beforeSnap, afterSnap, opts.historyLabel, 400);
        } else {
          history.push({ label: opts.historyLabel, before: beforeSnap, after: afterSnap });
        }
      }

      const next = showsRef.current.map((s) => (s.show_id === updated.show_id ? updated : s));
      showsRef.current = next;
      setShows(next);
      schedulePlanSave(updated, opts?.delayMs ?? 450);
      return updated;
    },
    [getActiveShowLive, history, schedulePlanSave]
  );

  const restoreShowSnapshot = useCallback(
    (snapshot: ShowHistorySnapshot) => {
      const plan = clonePlan(snapshot.plan);
      soloMapRef.current = { ...snapshot.soloMap };
      masterVolumeRef.current = snapshot.masterVolume;
      const next = showsRef.current.map((s) => (s.show_id === plan.show_id ? plan : s));
      showsRef.current = next;
      setShows(next);
      // Reconcile activeItemId safely: if the playing item was removed, clear activeItemId
      // without stopping playback (Live-Guard is enforced by caller).
      const curId = activeItemIdRef.current;
      if (curId && !plan.items.some((it) => it.id === curId)) {
        setActiveItemId(null);
      }
      schedulePlanSave(plan, 0);
    },
    [schedulePlanSave]
  );

  const loadShows = useCallback(async () => {
    try {
      const list = await fetchShows();
      setShows(list);
      showsRef.current = list;
      if (list.length > 0 && !activeShowIdRef.current) {
        setActiveShowId(list[0].show_id);
        activeShowIdRef.current = list[0].show_id;
        const firstPlayable = findNextPlayableSongIndex(list[0].items, -1, availableProjectIds);
        setActiveItemId(firstPlayable.index >= 0 ? list[0].items[firstPlayable.index].id : null);
      }
      return list;
    } catch {
      return [];
    }
  }, [availableProjectIds]);

  const selectShow = useCallback(
    (showId: string) => {
      void flushSave();
      history.clearScope(activeShowIdRef.current ?? undefined);
      history.clearScope(showId);
      setActiveShowId(showId);
      activeShowIdRef.current = showId;
      setQueuedNextItemId(null);
      setCrossedDividerBanner(null);
      setEndOfShowReached(false);
      const found = showsRef.current.find((s) => s.show_id === showId);
      if (found) {
        const first = findNextPlayableSongIndex(found.items, -1, availableProjectIds);
        setActiveItemId(first.index >= 0 ? found.items[first.index].id : null);
      } else {
        setActiveItemId(null);
      }
    },
    [flushSave, history, availableProjectIds]
  );

  const createNewShow = useCallback(
    async (name: string, initialProjects: ProjectMap[] = []) => {
      await flushSave();
      const trimmed = name.trim() || "Novo Plano de Show";
      const items: ShowItem[] = initialProjects.map((p) => ({
        id: makeId("item"),
        type: "song",
        project_id: p.project_id,
        cached_title: p.title,
        key: null,
        notes: "",
        mix_overrides: {},
      }));
      try {
        const created = await createShow({ name: trimmed, items });
        history.clearScope(activeShowIdRef.current ?? undefined);
        history.clearScope(created.show_id);
        const next = [created, ...showsRef.current];
        showsRef.current = next;
        setShows(next);
        setActiveShowId(created.show_id);
        activeShowIdRef.current = created.show_id;
        setActiveItemId(items[0]?.id ?? null);
        setQueuedNextItemId(null);
        setEndOfShowReached(false);
        showToast(`Plano "${created.name}" criado!`);
        return created;
      } catch (err) {
        showToast(err instanceof Error ? err.message : "Erro ao criar plano.", true);
        return null;
      }
    },
    [flushSave, history, showToast]
  );

  const renameActiveShow = useCallback(
    (name: string) => {
      mutateActiveShow(
        (plan) => ({ ...plan, name: name.slice(0, 80) }),
        { historyLabel: "Renomear plano de show", coalesceKey: "show:rename" }
      );
    },
    [mutateActiveShow]
  );

  const duplicateActiveShow = useCallback(async () => {
    const cur = getActiveShowLive();
    if (!cur) return null;
    await flushSave();
    try {
      const copy = await duplicateShow(cur.show_id);
      history.clearScope(cur.show_id);
      history.clearScope(copy.show_id);
      const next = [copy, ...showsRef.current];
      showsRef.current = next;
      setShows(next);
      setActiveShowId(copy.show_id);
      activeShowIdRef.current = copy.show_id;
      showToast(`Plano duplicado: "${copy.name}".`);
      return copy;
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Erro ao duplicar plano.", true);
      return null;
    }
  }, [getActiveShowLive, flushSave, history, showToast]);

  const deleteActiveShow = useCallback(async () => {
    const cur = getActiveShowLive();
    if (!cur) return;
    const showId = cur.show_id;
    deletedShowIdsRef.current.add(showId);
    if (saveTimerRef.current !== null && pendingPlanRef.current?.plan.show_id === showId) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (pendingPlanRef.current?.plan.show_id === showId) {
      pendingPlanRef.current = null;
    }
    if (queuedSaveRef.current?.plan.show_id === showId) {
      queuedSaveRef.current = null;
    }
    saveGenByShowRef.current.set(showId, (saveGenByShowRef.current.get(showId) ?? 0) + 1);
    if (inFlightShowIdRef.current === showId) {
      inFlightAbortRef.current?.abort();
      if (inFlightPromiseRef.current) {
        try {
          await inFlightPromiseRef.current;
        } catch {
          // ignored
        }
      }
    }
    notifyIdle();
    try {
      await deleteShow(showId);
      history.clearScope(showId);
      const remaining = showsRef.current.filter((s) => s.show_id !== showId);
      setShows(remaining);
      showsRef.current = remaining;
      const nextShow = remaining[0] ?? null;
      setActiveShowId(nextShow?.show_id ?? null);
      activeShowIdRef.current = nextShow?.show_id ?? null;
      if (nextShow) {
        const first = findNextPlayableSongIndex(nextShow.items, -1, availableProjectIds);
        setActiveItemId(first.index >= 0 ? nextShow.items[first.index].id : null);
      } else {
        setActiveItemId(null);
      }
      showToast("Plano de show removido.");
    } catch (err) {
      deletedShowIdsRef.current.delete(showId);
      showToast(err instanceof Error ? err.message : "Erro ao remover plano.", true);
    }
  }, [getActiveShowLive, history, availableProjectIds, showToast, notifyIdle]);

  const addSongItem = useCallback(
    (project: ProjectMap) => {
      const item: ShowSongItem = {
        id: makeId("item"),
        type: "song",
        project_id: project.project_id,
        cached_title: project.title,
        key: null,
        notes: "",
        mix_overrides: {},
      };
      mutateActiveShow(
        (plan) => ({ ...plan, items: [...plan.items, item] }),
        { historyLabel: "Adicionar música ao show", delayMs: 250 }
      );
      if (!activeItemIdRef.current) {
        setActiveItemId(item.id);
      }
    },
    [mutateActiveShow]
  );

  const addDividerItem = useCallback(
    (label: string, kind: "section" | "break") => {
      mutateActiveShow(
        (plan) => ({
          ...plan,
          items: [
            ...plan.items,
            {
              id: makeId("item"),
              type: "divider",
              divider_kind: kind,
              label: (label.trim() || (kind === "break" ? "Pausa" : "Novo Bloco")).slice(0, 80),
              notes: "",
            },
          ],
        }),
        { historyLabel: kind === "break" ? "Adicionar pausa" : "Adicionar bloco", delayMs: 250 }
      );
    },
    [mutateActiveShow]
  );

  const removeItem = useCallback(
    (itemId: string) => {
      const cur = getActiveShowLive();
      const target = cur?.items.find((i) => i.id === itemId);
      const label = target?.type === "divider" ? "Remover divisor" : "Remover música do show";
      mutateActiveShow(
        (plan) => ({
          ...plan,
          items: plan.items.filter((i) => i.id !== itemId),
        }),
        { historyLabel: label, delayMs: 250 }
      );
      if (activeItemIdRef.current === itemId) {
        setActiveItemId(null);
      }
    },
    [getActiveShowLive, mutateActiveShow]
  );

  const moveItem = useCallback(
    (itemId: string, delta: -1 | 1) => {
      mutateActiveShow(
        (plan) => {
          const idx = plan.items.findIndex((i) => i.id === itemId);
          const target = idx + delta;
          if (idx < 0 || target < 0 || target >= plan.items.length) return plan;
          const copy = [...plan.items];
          const [moved] = copy.splice(idx, 1);
          copy.splice(target, 0, moved);
          return { ...plan, items: copy };
        },
        { historyLabel: "Reordenar repertório", delayMs: 250 }
      );
    },
    [mutateActiveShow]
  );

  const updateShowSettings = useCallback(
    (
      patch: Partial<
        Pick<
          ShowPlan,
          | "target_lufs"
        | "target_lufs_saved"
          | "auto_advance"
          | "auto_advance_countdown_sec"
          | "keep_guides_on_panic"
          | "master_volume"
          | "master_chain"
          | "stage_output_mode"
        >
      >,
      historyLabel = "Alterar configurações do show",
      coalesceKey?: string,
      skipHistory = false
    ) => {
      mutateActiveShow(
        (plan) => ({
          ...plan,
          ...patch,
        }),
        {
          historyLabel,
          coalesceKey,
          skipHistory,
          masterVolume: patch.master_volume,
          delayMs: 250,
        }
      );
    },
    [mutateActiveShow]
  );

  const updateItemMeta = useCallback(
    (
      itemId: string,
      patch: { key?: string; notes?: string; label?: string; manual_trim_db?: number }
    ) => {
      const field =
        patch.key !== undefined
          ? "key"
          : patch.label !== undefined
            ? "label"
            : patch.manual_trim_db !== undefined
              ? "trim"
              : "notes";
      const label =
        field === "key"
          ? "Alterar tom da música"
          : field === "label"
            ? "Alterar nome do divisor"
            : field === "trim"
              ? "Ajustar volume da música"
              : "Alterar anotação de palco";
      mutateActiveShow(
        (plan) => ({
          ...plan,
          items: plan.items.map((it) => {
            if (it.id !== itemId) return it;
            if (it.type === "song") {
              return {
                ...it,
                key: patch.key !== undefined ? patch.key.slice(0, 16) : it.key,
                manual_trim_db:
                  patch.manual_trim_db !== undefined
                    ? Math.max(-18, Math.min(12, Math.round(patch.manual_trim_db * 10) / 10))
                    : it.manual_trim_db,
                notes: patch.notes !== undefined ? patch.notes.slice(0, 500) : it.notes,
              };
            }
            return {
              ...it,
              label: patch.label !== undefined ? patch.label.slice(0, 80) : it.label,
              notes: patch.notes !== undefined ? patch.notes.slice(0, 500) : it.notes,
            };
          }),
        }),
        { historyLabel: label, coalesceKey: `show:item:${itemId}:${field}` }
      );
    },
    [mutateActiveShow]
  );

  const replaceOrphanSong = useCallback(
    (itemId: string, project: ProjectMap) => {
      mutateActiveShow(
        (plan) => ({
          ...plan,
          items: plan.items.map((it) =>
            it.id === itemId && it.type === "song"
              ? { ...it, project_id: project.project_id, cached_title: project.title }
              : it
          ),
        }),
        { historyLabel: "Substituir música indisponível", delayMs: 250 }
      );
    },
    [mutateActiveShow]
  );

  const resolveMixForProject = useCallback(
    (project: ProjectMap, item?: ShowSongItem | null) => {
      const show = activeShow ?? getActiveShowLive();
      if (!show) return resolveShowTrackMix(project.tracks, {});
      return resolveShowTrackMix(project.tracks, show.default_mix, item?.mix_overrides);
    },
    [activeShow, getActiveShowLive]
  );

  const applyShowMixChange = useCallback(
    (
      trackId: string,
      patch: Partial<TrackMixState>,
      currentProject: ProjectMap,
      opts?: {
        skipHistory?: boolean;
        label?: string;
        currentSoloMap?: Record<string, boolean>;
        masterVolume?: number;
      }
    ) => {
      const curShow = getActiveShowLive();
      const curItem =
        curShow && activeItemIdRef.current
          ? (curShow.items.find(
              (it) => it.id === activeItemIdRef.current && it.type === "song"
            ) as ShowSongItem | undefined) ?? null
          : null;
      const tr = currentProject.tracks.find((t) => t.id === trackId);
      const baseDef: ShowTrackMixDefaults = curShow?.default_mix[trackId] ?? {
        volume: 1.0,
        pan: 0,
        muted: tr?.muted ?? false,
        mono: false,
      };
      const resolvedBefore = resolveShowTrackMix(
        currentProject.tracks,
        curShow?.default_mix ?? {},
        curItem?.mix_overrides
      );
      const nextTrackState: TrackMixState = {
        ...(resolvedBefore[trackId] ?? { ...baseDef, solo: false }),
        ...patch,
      };

      const nextSoloMap = opts?.currentSoloMap
        ? { ...opts.currentSoloMap }
        : { ...soloMapRef.current };
      if (patch.solo !== undefined) {
        nextSoloMap[trackId] = patch.solo;
      }

      // Solo is strictly ephemeral; never persist it into Show Plans
      const persistable =
        patch.volume !== undefined ||
        patch.pan !== undefined ||
        patch.muted !== undefined ||
        patch.mono !== undefined;
      if (curShow && persistable) {
        const isSlider = patch.volume !== undefined || patch.pan !== undefined;
        const field =
          patch.mono !== undefined
            ? "mono"
            : patch.muted !== undefined
              ? "mute"
              : patch.volume !== undefined
                ? "volume"
                : "pan";
        const label =
          opts?.label ??
          (patch.mono !== undefined
            ? patch.mono
              ? `Passar faixa para mono (${tr?.name ?? trackId})`
              : `Passar faixa para estéreo (${tr?.name ?? trackId})`
            : patch.muted !== undefined
              ? "Alternar mute no show"
              : patch.volume !== undefined
                ? `Ajustar volume (${tr?.name ?? trackId})`
                : `Ajustar balanço (${tr?.name ?? trackId})`);

        if (mixScope === "show" || !curItem) {
          const clearedKeys: Array<"volume" | "pan" | "muted" | "mono"> = [];
          if (patch.volume !== undefined) clearedKeys.push("volume");
          if (patch.pan !== undefined) clearedKeys.push("pan");
          if (patch.muted !== undefined) clearedKeys.push("muted");
          if (patch.mono !== undefined) clearedKeys.push("mono");
          mutateActiveShow(
            (plan) => ({
              ...plan,
              default_mix: {
                ...plan.default_mix,
                [trackId]: {
                  volume: patch.volume ?? plan.default_mix[trackId]?.volume ?? baseDef.volume,
                  pan: patch.pan ?? plan.default_mix[trackId]?.pan ?? baseDef.pan,
                  muted: patch.muted ?? plan.default_mix[trackId]?.muted ?? baseDef.muted,
                  mono: patch.mono ?? plan.default_mix[trackId]?.mono ?? baseDef.mono ?? false,
                },
              },
              items: clearShowOverrideKeys(plan.items, [trackId], clearedKeys),
            }),
            {
              historyLabel: label,
              coalesceKey: isSlider && !opts?.skipHistory ? `show:mix:${trackId}:${field}` : undefined,
              skipHistory: opts?.skipHistory,
              soloMap: nextSoloMap,
              masterVolume: opts?.masterVolume,
            }
          );
        } else {
          const itemId = curItem.id;
          mutateActiveShow(
            (plan) => ({
              ...plan,
              items: plan.items.map((it) => {
                if (it.id !== itemId || it.type !== "song") return it;
                const nextOverrides = { ...it.mix_overrides };
                const updatedOv = computeTrackOverridePatch(nextOverrides[trackId], patch, baseDef);
                if (updatedOv) nextOverrides[trackId] = updatedOv;
                else delete nextOverrides[trackId];
                return { ...it, mix_overrides: nextOverrides };
              }),
            }),
            {
              historyLabel: label,
              coalesceKey: isSlider && !opts?.skipHistory ? `show:mix:${itemId}:${trackId}:${field}` : undefined,
              skipHistory: opts?.skipHistory,
              soloMap: nextSoloMap,
              masterVolume: opts?.masterVolume,
            }
          );
        }
      } else if (curShow && patch.solo !== undefined && !opts?.skipHistory) {
        const beforeSnap: ShowHistorySnapshot = {
          plan: clonePlan(curShow),
          soloMap: { ...soloMapRef.current },
          masterVolume: opts?.masterVolume ?? masterVolumeRef.current,
        };
        soloMapRef.current = nextSoloMap;
        const afterSnap: ShowHistorySnapshot = {
          plan: clonePlan(curShow),
          soloMap: { ...nextSoloMap },
          masterVolume: opts?.masterVolume ?? masterVolumeRef.current,
        };
        history.push({ label: `Alternar solo (${tr?.name ?? trackId})`, before: beforeSnap, after: afterSnap });
      } else {
        soloMapRef.current = nextSoloMap;
      }

      return { ...resolvedBefore, [trackId]: nextTrackState };
    },
    [getActiveShowLive, mixScope, mutateActiveShow, history]
  );

  const applyShowTracksMuteBatch = useCallback(
    (
      mutesByTrackId: Record<string, boolean>,
      currentProject: ProjectMap,
      label = "Alternar mute no show",
      masterVolume?: number
    ) => {
      const curShow = getActiveShowLive();
      const touchedIds = Object.keys(mutesByTrackId);
      if (!curShow || touchedIds.length === 0) return;
      const curItem = activeItemIdRef.current
        ? (curShow.items.find((it) => it.id === activeItemIdRef.current && it.type === "song") as
            | ShowSongItem
            | undefined) ?? null
        : null;
      if (mixScope === "show" || !curItem) {
        mutateActiveShow(
          (plan) => {
            const def = { ...plan.default_mix };
            for (const tid of touchedIds) {
              const tr = currentProject.tracks.find((t) => t.id === tid);
              const existing = def[tid] ?? {
                volume: tr?.default_volume ?? 1.0,
                pan: tr?.default_pan ?? 0,
                muted: tr?.muted ?? false,
              };
              def[tid] = {
                volume: existing.volume,
                pan: existing.pan,
                muted: Boolean(mutesByTrackId[tid]),
                mono: Boolean(existing.mono),
              };
            }
            return {
              ...plan,
              default_mix: def,
              items: clearShowOverrideKeys(plan.items, touchedIds, ["muted"]),
            };
          },
          { historyLabel: label, masterVolume, delayMs: 250 }
        );
      } else {
        const itemId = curItem.id;
        mutateActiveShow(
          (plan) => ({
            ...plan,
            items: plan.items.map((it) => {
              if (it.id !== itemId || it.type !== "song") return it;
              const ov = { ...it.mix_overrides };
              for (const tid of touchedIds) {
                const tr = currentProject.tracks.find((t) => t.id === tid);
                const baseDef = plan.default_mix[tid] ?? {
                  volume: tr?.default_volume ?? 1.0,
                  pan: tr?.default_pan ?? 0,
                  muted: tr?.muted ?? false,
                };
                const p = computeTrackOverridePatch(
                  ov[tid],
                  { muted: Boolean(mutesByTrackId[tid]) },
                  baseDef
                );
                if (p) ov[tid] = p;
                else delete ov[tid];
              }
              return { ...it, mix_overrides: ov };
            }),
          }),
          { historyLabel: label, masterVolume, delayMs: 250 }
        );
      }
    },
    [getActiveShowLive, mixScope, mutateActiveShow]
  );

  const applyShowPresetAllTracks = useCallback(
    (
      nextMix: Record<string, TrackMixState>,
      currentProject: ProjectMap,
      label = "Aplicar preset de mix no show",
      masterVolume?: number
    ) => {
      const curShow = getActiveShowLive();
      if (!curShow) return;
      const curItem = activeItemIdRef.current
        ? (curShow.items.find((it) => it.id === activeItemIdRef.current && it.type === "song") as
            | ShowSongItem
            | undefined) ?? null
        : null;
      if (mixScope === "show" || !curItem) {
        mutateActiveShow(
          (plan) => {
            const def = { ...plan.default_mix };
            const touchedIds: string[] = [];
            for (const tr of currentProject.tracks) {
              const st = nextMix[tr.id];
              if (st) {
                def[tr.id] = {
                  volume: st.volume,
                  pan: st.pan,
                  muted: st.muted,
                  mono: Boolean(st.mono),
                };
                touchedIds.push(tr.id);
              }
            }
            return {
              ...plan,
              default_mix: def,
              items: clearShowOverrideKeys(plan.items, touchedIds, ["volume", "pan", "muted", "mono"]),
            };
          },
          { historyLabel: label, masterVolume, delayMs: 250 }
        );
      } else {
        const itemId = curItem.id;
        mutateActiveShow(
          (plan) => ({
            ...plan,
            items: plan.items.map((it) => {
              if (it.id !== itemId || it.type !== "song") return it;
              const ov = { ...it.mix_overrides };
              for (const tr of currentProject.tracks) {
                const st = nextMix[tr.id];
                if (!st) continue;
                const baseDef = plan.default_mix[tr.id] ?? {
                  volume: 1.0,
                  pan: 0,
                  muted: tr.muted ?? false,
                  mono: false,
                };
                const p = computeTrackOverridePatch(
                  ov[tr.id],
                  { pan: st.pan, volume: st.volume, muted: st.muted, mono: Boolean(st.mono) },
                  baseDef
                );
                if (p) ov[tr.id] = p;
                else delete ov[tr.id];
              }
              return { ...it, mix_overrides: ov };
            }),
          }),
          { historyLabel: label, masterVolume, delayMs: 250 }
        );
      }
    },
    [getActiveShowLive, mixScope, mutateActiveShow]
  );

  const resetActiveSongOverrides = useCallback(() => {
    const itemId = activeItemIdRef.current;
    if (!itemId) return;
    mutateActiveShow(
      (plan) => ({
        ...plan,
        items: plan.items.map((it) =>
          it.id === itemId && it.type === "song" ? { ...it, mix_overrides: {} } : it
        ),
      }),
      { historyLabel: "Restaurar mix padrão do show", delayMs: 250 }
    );
    showToast("Ajustes da música voltaram ao padrão do show.");
  }, [mutateActiveShow, showToast]);

  const promoteSongMixToShowDefault = useCallback(
    (currentProject: ProjectMap, currentMix: Record<string, TrackMixState>) => {
      const curShow = getActiveShowLive();
      if (!curShow) return;
      const itemId = activeItemIdRef.current;
      mutateActiveShow(
        (plan) => {
          const nextDef = { ...plan.default_mix };
          for (const tr of currentProject.tracks) {
            const st = currentMix[tr.id];
            if (st) {
              nextDef[tr.id] = {
                volume: st.volume,
                pan: st.pan,
                muted: st.muted,
                mono: Boolean(st.mono),
              };
            }
          }
          return {
            ...plan,
            default_mix: nextDef,
            items: plan.items.map((it) =>
              it.id === itemId && it.type === "song" ? { ...it, mix_overrides: {} } : it
            ),
          };
        },
        { historyLabel: "Aplicar mix ao padrão do show", delayMs: 250 }
      );
      showToast("Mixagem atual aplicada como padrão do show.");
    },
    [getActiveShowLive, mutateActiveShow, showToast]
  );

  const findNextPlayable = useCallback(
    (fromIdx?: number) => {
      const show = activeShow ?? getActiveShowLive();
      if (!show) return { index: -1, item: null, crossedDividerLabel: null, crossedBreak: false };
      const start = fromIdx !== undefined ? fromIdx : activeItemIndex;
      const res = findNextPlayableSongIndex(show.items, start, availableProjectIds);
      const item =
        res.index >= 0 && show.items[res.index]?.type === "song"
          ? (show.items[res.index] as ShowSongItem)
          : null;
      return {
        index: res.index,
        item,
        crossedDividerLabel: res.crossedDividerLabel,
        crossedBreak: res.crossedBreak,
      };
    },
    [activeShow, getActiveShowLive, activeItemIndex, availableProjectIds]
  );

  const findPrevPlayable = useCallback(
    (fromIdx?: number) => {
      const show = activeShow ?? getActiveShowLive();
      if (!show) return { index: -1, item: null };
      const start = fromIdx !== undefined ? fromIdx : activeItemIndex;
      const idx = findPrevPlayableSongIndex(show.items, start, availableProjectIds);
      const item =
        idx >= 0 && show.items[idx]?.type === "song"
          ? (show.items[idx] as ShowSongItem)
          : null;
      return { index: idx, item };
    },
    [activeShow, getActiveShowLive, activeItemIndex, availableProjectIds]
  );

  const beginShowGesture = useCallback(
    (key: string, soloMap: Record<string, boolean>, masterVolume: number) => {
      const cur = getActiveShowLive();
      if (!cur) return;
      soloMapRef.current = { ...soloMap };
      masterVolumeRef.current = masterVolume;
      history.beginGesture(key, {
        plan: clonePlan(cur),
        soloMap: { ...soloMap },
        masterVolume,
      });
    },
    [getActiveShowLive, history]
  );

  const commitShowGesture = useCallback(
    (key: string, label: string, soloMap: Record<string, boolean>, masterVolume: number) => {
      const cur = getActiveShowLive();
      if (!cur) return false;
      soloMapRef.current = { ...soloMap };
      masterVolumeRef.current = masterVolume;
      return history.commitGesture(
        key,
        { plan: clonePlan(cur), soloMap: { ...soloMap }, masterVolume },
        label
      );
    },
    [getActiveShowLive, history]
  );

  const recordShowMasterVolume = useCallback(
    (beforeMaster: number, afterMaster: number, soloMap: Record<string, boolean>) => {
      const cur = getActiveShowLive();
      if (!cur) return;
      soloMapRef.current = { ...soloMap };
      masterVolumeRef.current = afterMaster;
      history.recordCoalesced(
        "show:master",
        { plan: clonePlan(cur), soloMap: { ...soloMap }, masterVolume: beforeMaster },
        { plan: clonePlan(cur), soloMap: { ...soloMap }, masterVolume: afterMaster },
        "Ajustar volume geral",
        400
      );
    },
    [getActiveShowLive, history]
  );

  return {
    shows,
    activeShow,
    activeItemId,
    activeItemIndex,
    activeItem,
    queuedNextItemId,
    crossedDividerBanner,
    endOfShowReached,
    mixScope,
    saveStatus,
    canUndo: history.canUndo,
    canRedo: history.canRedo,
    undoLabel: history.undoLabel,
    redoLabel: history.redoLabel,
    setMixScope,
    setActiveItemId,
    setActiveItemIndex,
    setQueuedNextItemId,
    setCrossedDividerBanner,
    clearCrossedBanner: () => setCrossedDividerBanner(null),
    loadShows,
    selectShow,
    createNewShow,
    renameActiveShow,
    duplicateActiveShow,
    deleteActiveShow,
    addSongItem,
    addDividerItem,
    removeItem,
    moveItem,
    updateItemMeta,
    updateShowSettings,
    replaceOrphanSong,
    applyShowMixChange,
    applyShowTracksMuteBatch,
    applyShowPresetAllTracks,
    resetActiveSongOverrides,
    promoteSongMixToShowDefault,
    resolveMixForProject,
    findNextPlayable,
    findPrevPlayable,
    flushSave,
    markEndOfShow: (reached: boolean) => setEndOfShowReached(reached),
    undoShow: history.undo,
    redoShow: history.redo,
    restoreShowSnapshot,
    beginShowGesture,
    commitShowGesture,
    cancelShowGesture: history.cancelGesture,
    flushShowBucket: history.flushBucket,
    recordShowMasterVolume,
  };
}
