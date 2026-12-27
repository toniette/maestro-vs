import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createShow, deleteShow, duplicateShow, fetchShows, updateShow } from "../api";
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

export type ShowMixScope = "song" | "show";

export interface UseShowModeResult {
  shows: ShowPlan[];
  activeShow: ShowPlan | null;
  activeItemIndex: number;
  activeItem: ShowSongItem | null;
  queuedNextItemId: string | null;
  crossedDividerBanner: string | null;
  endOfShowReached: boolean;
  mixScope: ShowMixScope;
  saveStatus: "idle" | "saving" | "saved" | "error";
  setMixScope: (scope: ShowMixScope) => void;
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
  updateItemMeta: (itemId: string, patch: { key?: string; notes?: string; label?: string }) => void;
  replaceOrphanSong: (itemId: string, project: ProjectMap) => void;
  applyShowMixChange: (
    trackId: string,
    patch: Partial<TrackMixState>,
    currentProject: ProjectMap
  ) => Record<string, TrackMixState>;
  applyShowPresetAllTracks: (
    nextMix: Record<string, TrackMixState>,
    currentProject: ProjectMap
  ) => void;
  resetActiveSongOverrides: () => void;
  promoteSongMixToShowDefault: (currentProject: ProjectMap, currentMix: Record<string, TrackMixState>) => void;
  resolveMixForProject: (project: ProjectMap, item?: ShowSongItem | null) => Record<string, TrackMixState>;
  findNextPlayable: (fromIdx?: number) => { index: number; item: ShowSongItem | null; crossedDividerLabel: string | null };
  findPrevPlayable: (fromIdx?: number) => { index: number; item: ShowSongItem | null };
  flushSave: () => Promise<void>;
  markEndOfShow: (reached: boolean) => void;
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
  const [activeItemIndex, setActiveItemIndex] = useState<number>(-1);
  const [queuedNextItemId, setQueuedNextItemId] = useState<string | null>(null);
  const [crossedDividerBanner, setCrossedDividerBanner] = useState<string | null>(null);
  const [endOfShowReached, setEndOfShowReached] = useState(false);
  const [mixScope, setMixScope] = useState<ShowMixScope>("song");
  const [saveStatus, setSaveStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");

  const saveTimerRef = useRef<number | null>(null);
  const pendingPlanRef = useRef<ShowPlan | null>(null);

  const availableProjectIds = useMemo(
    () => new Set(projects.map((p) => p.project_id)),
    [projects]
  );

  const activeShow = useMemo(
    () => shows.find((s) => s.show_id === activeShowId) ?? shows[0] ?? null,
    [shows, activeShowId]
  );

  const activeItem = useMemo(() => {
    if (!activeShow || activeItemIndex < 0 || activeItemIndex >= activeShow.items.length) return null;
    const it = activeShow.items[activeItemIndex];
    return it && it.type === "song" ? it : null;
  }, [activeShow, activeItemIndex]);

  const flushSave = useCallback(async () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const pending = pendingPlanRef.current;
    if (!pending) return;
    pendingPlanRef.current = null;
    setSaveStatus("saving");
    try {
      const saved = await updateShow(pending.show_id, pending);
      setShows((prev) => prev.map((s) => (s.show_id === saved.show_id ? saved : s)));
      setSaveStatus("saved");
    } catch (err) {
      setSaveStatus("error");
      showToast(err instanceof Error ? err.message : "Erro ao salvar plano de show.", true);
    }
  }, [showToast]);

  // Flush pending autosave on browser unload
  useEffect(() => {
    const onBeforeUnload = () => {
      if (pendingPlanRef.current) {
        void flushSave();
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [flushSave]);

  const mutateActiveShow = useCallback(
    (updater: (plan: ShowPlan) => ShowPlan) => {
      if (!activeShow) return;
      const updated = updater(activeShow);
      setShows((prev) => prev.map((s) => (s.show_id === updated.show_id ? updated : s)));
      pendingPlanRef.current = updated;
      setSaveStatus("saving");
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        void flushSave();
      }, 500);
    },
    [activeShow, flushSave]
  );

  const loadShows = useCallback(async () => {
    try {
      const list = await fetchShows();
      setShows(list);
      if (list.length > 0 && !activeShowId) {
        setActiveShowId(list[0].show_id);
        const firstPlayable = findNextPlayableSongIndex(list[0].items, -1, availableProjectIds);
        setActiveItemIndex(firstPlayable.index);
      }
      return list;
    } catch {
      return [];
    }
  }, [activeShowId, availableProjectIds]);

  const selectShow = useCallback(
    (showId: string) => {
      void flushSave();
      setActiveShowId(showId);
      setQueuedNextItemId(null);
      setCrossedDividerBanner(null);
      setEndOfShowReached(false);
      const found = shows.find((s) => s.show_id === showId);
      if (found) {
        const first = findNextPlayableSongIndex(found.items, -1, availableProjectIds);
        setActiveItemIndex(first.index);
      } else {
        setActiveItemIndex(-1);
      }
    },
    [flushSave, shows, availableProjectIds]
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
        setShows((prev) => [created, ...prev]);
        setActiveShowId(created.show_id);
        setActiveItemIndex(items.length > 0 ? 0 : -1);
        setQueuedNextItemId(null);
        setEndOfShowReached(false);
        showToast(`Plano "${created.name}" criado!`);
        return created;
      } catch (err) {
        showToast(err instanceof Error ? err.message : "Erro ao criar plano.", true);
        return null;
      }
    },
    [flushSave, showToast]
  );

  const renameActiveShow = useCallback(
    (name: string) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      mutateActiveShow((plan) => ({ ...plan, name: trimmed.slice(0, 80) }));
    },
    [mutateActiveShow]
  );

  const duplicateActiveShow = useCallback(async () => {
    if (!activeShow) return null;
    await flushSave();
    try {
      const copy = await duplicateShow(activeShow.show_id);
      setShows((prev) => [copy, ...prev]);
      setActiveShowId(copy.show_id);
      showToast(`Plano duplicado: "${copy.name}".`);
      return copy;
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Erro ao duplicar plano.", true);
      return null;
    }
  }, [activeShow, flushSave, showToast]);

  const deleteActiveShow = useCallback(async () => {
    if (!activeShow) return;
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    pendingPlanRef.current = null;
    try {
      await deleteShow(activeShow.show_id);
      const remaining = shows.filter((s) => s.show_id !== activeShow.show_id);
      setShows(remaining);
      setActiveShowId(remaining[0]?.show_id ?? null);
      setActiveItemIndex(remaining[0] ? findNextPlayableSongIndex(remaining[0].items, -1, availableProjectIds).index : -1);
      showToast("Plano de show removido.");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Erro ao remover plano.", true);
    }
  }, [activeShow, shows, availableProjectIds, showToast]);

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
      mutateActiveShow((plan) => ({ ...plan, items: [...plan.items, item] }));
      if (activeItemIndex < 0 && activeShow) {
        setActiveItemIndex(activeShow.items.length);
      }
    },
    [mutateActiveShow, activeItemIndex, activeShow]
  );

  const addDividerItem = useCallback(
    (label: string, kind: "section" | "break") => {
      mutateActiveShow((plan) => ({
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
      }));
    },
    [mutateActiveShow]
  );

  const removeItem = useCallback(
    (itemId: string) => {
      mutateActiveShow((plan) => {
        const idx = plan.items.findIndex((i) => i.id === itemId);
        const nextItems = plan.items.filter((i) => i.id !== itemId);
        if (idx === activeItemIndex) {
          setActiveItemIndex(-1);
        } else if (idx >= 0 && idx < activeItemIndex) {
          setActiveItemIndex((cur) => Math.max(-1, cur - 1));
        }
        return { ...plan, items: nextItems };
      });
    },
    [mutateActiveShow, activeItemIndex]
  );

  const moveItem = useCallback(
    (itemId: string, delta: -1 | 1) => {
      mutateActiveShow((plan) => {
        const idx = plan.items.findIndex((i) => i.id === itemId);
        const target = idx + delta;
        if (idx < 0 || target < 0 || target >= plan.items.length) return plan;
        const copy = [...plan.items];
        const [moved] = copy.splice(idx, 1);
        copy.splice(target, 0, moved);
        if (activeItemIndex === idx) setActiveItemIndex(target);
        else if (activeItemIndex === target) setActiveItemIndex(idx);
        return { ...plan, items: copy };
      });
    },
    [mutateActiveShow, activeItemIndex]
  );

  const updateItemMeta = useCallback(
    (itemId: string, patch: { key?: string; notes?: string; label?: string }) => {
      mutateActiveShow((plan) => ({
        ...plan,
        items: plan.items.map((it) => {
          if (it.id !== itemId) return it;
          if (it.type === "song") {
            return {
              ...it,
              key: patch.key !== undefined ? patch.key.slice(0, 16) : it.key,
              notes: patch.notes !== undefined ? patch.notes.slice(0, 500) : it.notes,
            };
          }
          return {
            ...it,
            label: patch.label !== undefined ? patch.label.slice(0, 80) : it.label,
            notes: patch.notes !== undefined ? patch.notes.slice(0, 500) : it.notes,
          };
        }),
      }));
    },
    [mutateActiveShow]
  );

  const replaceOrphanSong = useCallback(
    (itemId: string, project: ProjectMap) => {
      mutateActiveShow((plan) => ({
        ...plan,
        items: plan.items.map((it) =>
          it.id === itemId && it.type === "song"
            ? { ...it, project_id: project.project_id, cached_title: project.title }
            : it
        ),
      }));
    },
    [mutateActiveShow]
  );

  const resolveMixForProject = useCallback(
    (project: ProjectMap, item?: ShowSongItem | null) => {
      if (!activeShow) return resolveShowTrackMix(project.tracks, {});
      return resolveShowTrackMix(project.tracks, activeShow.default_mix, item?.mix_overrides);
    },
    [activeShow]
  );

  const applyShowMixChange = useCallback(
    (trackId: string, patch: Partial<TrackMixState>, currentProject: ProjectMap) => {
      const tr = currentProject.tracks.find((t) => t.id === trackId);
      const baseDef: ShowTrackMixDefaults = activeShow?.default_mix[trackId] ?? {
        volume: tr?.default_volume ?? 0.85,
        pan: tr?.default_pan ?? 0,
        muted: tr?.muted ?? false,
      };
      const resolvedBefore = resolveMixForProject(currentProject, activeItem);
      const nextTrackState: TrackMixState = {
        ...(resolvedBefore[trackId] ?? { ...baseDef, solo: false }),
        ...patch,
      };

      // Solo is strictly ephemeral; never persist it into Show Plans
      const persistable = patch.volume !== undefined || patch.pan !== undefined || patch.muted !== undefined;
      if (activeShow && persistable) {
        if (mixScope === "show" || !activeItem) {
          mutateActiveShow((plan) => ({
            ...plan,
            default_mix: {
              ...plan.default_mix,
              [trackId]: {
                volume: patch.volume ?? plan.default_mix[trackId]?.volume ?? baseDef.volume,
                pan: patch.pan ?? plan.default_mix[trackId]?.pan ?? baseDef.pan,
                muted: patch.muted ?? plan.default_mix[trackId]?.muted ?? baseDef.muted,
              },
            },
          }));
        } else {
          const itemId = activeItem.id;
          mutateActiveShow((plan) => ({
            ...plan,
            items: plan.items.map((it) => {
              if (it.id !== itemId || it.type !== "song") return it;
              const nextOverrides = { ...it.mix_overrides };
              const updatedOv = computeTrackOverridePatch(nextOverrides[trackId], patch, baseDef);
              if (updatedOv) nextOverrides[trackId] = updatedOv;
              else delete nextOverrides[trackId];
              return { ...it, mix_overrides: nextOverrides };
            }),
          }));
        }
      }

      return { ...resolvedBefore, [trackId]: nextTrackState };
    },
    [activeShow, activeItem, mixScope, mutateActiveShow, resolveMixForProject]
  );

  const applyShowPresetAllTracks = useCallback(
    (nextMix: Record<string, TrackMixState>, currentProject: ProjectMap) => {
      if (!activeShow) return;
      if (mixScope === "show" || !activeItem) {
        mutateActiveShow((plan) => {
          const def = { ...plan.default_mix };
          for (const tr of currentProject.tracks) {
            const st = nextMix[tr.id];
            if (st) def[tr.id] = { volume: st.volume, pan: st.pan, muted: st.muted };
          }
          return { ...plan, default_mix: def };
        });
      } else {
        const itemId = activeItem.id;
        mutateActiveShow((plan) => ({
          ...plan,
          items: plan.items.map((it) => {
            if (it.id !== itemId || it.type !== "song") return it;
            const ov = { ...it.mix_overrides };
            for (const tr of currentProject.tracks) {
              const st = nextMix[tr.id];
              if (!st) continue;
              const baseDef = plan.default_mix[tr.id] ?? {
                volume: tr.default_volume,
                pan: tr.default_pan,
                muted: tr.muted ?? false,
              };
              const p = computeTrackOverridePatch(ov[tr.id], { pan: st.pan, volume: st.volume, muted: st.muted }, baseDef);
              if (p) ov[tr.id] = p;
              else delete ov[tr.id];
            }
            return { ...it, mix_overrides: ov };
          }),
        }));
      }
    },
    [activeShow, activeItem, mixScope, mutateActiveShow]
  );

  const resetActiveSongOverrides = useCallback(() => {
    if (!activeItem) return;
    const itemId = activeItem.id;
    mutateActiveShow((plan) => ({
      ...plan,
      items: plan.items.map((it) =>
        it.id === itemId && it.type === "song" ? { ...it, mix_overrides: {} } : it
      ),
    }));
    showToast("Ajustes da música voltaram ao padrão do show.");
  }, [activeItem, mutateActiveShow, showToast]);

  const promoteSongMixToShowDefault = useCallback(
    (currentProject: ProjectMap, currentMix: Record<string, TrackMixState>) => {
      if (!activeShow) return;
      const itemId = activeItem?.id;
      mutateActiveShow((plan) => {
        const nextDef = { ...plan.default_mix };
        for (const tr of currentProject.tracks) {
          const st = currentMix[tr.id];
          if (st) nextDef[tr.id] = { volume: st.volume, pan: st.pan, muted: st.muted };
        }
        return {
          ...plan,
          default_mix: nextDef,
          items: plan.items.map((it) =>
            it.id === itemId && it.type === "song" ? { ...it, mix_overrides: {} } : it
          ),
        };
      });
      showToast("Mixagem atual aplicada como padrão do show.");
    },
    [activeShow, activeItem, mutateActiveShow, showToast]
  );

  const findNextPlayable = useCallback(
    (fromIdx?: number) => {
      if (!activeShow) return { index: -1, item: null, crossedDividerLabel: null };
      const start = fromIdx !== undefined ? fromIdx : activeItemIndex;
      const res = findNextPlayableSongIndex(activeShow.items, start, availableProjectIds);
      const item = res.index >= 0 && activeShow.items[res.index]?.type === "song"
        ? (activeShow.items[res.index] as ShowSongItem)
        : null;
      return { index: res.index, item, crossedDividerLabel: res.crossedDividerLabel };
    },
    [activeShow, activeItemIndex, availableProjectIds]
  );

  const findPrevPlayable = useCallback(
    (fromIdx?: number) => {
      if (!activeShow) return { index: -1, item: null };
      const start = fromIdx !== undefined ? fromIdx : activeItemIndex;
      const idx = findPrevPlayableSongIndex(activeShow.items, start, availableProjectIds);
      const item = idx >= 0 && activeShow.items[idx]?.type === "song"
        ? (activeShow.items[idx] as ShowSongItem)
        : null;
      return { index: idx, item };
    },
    [activeShow, activeItemIndex, availableProjectIds]
  );

  return {
    shows,
    activeShow,
    activeItemIndex,
    activeItem,
    queuedNextItemId,
    crossedDividerBanner,
    endOfShowReached,
    mixScope,
    saveStatus,
    setMixScope,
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
    replaceOrphanSong,
    applyShowMixChange,
    applyShowPresetAllTracks,
    resetActiveSongOverrides,
    promoteSongMixToShowDefault,
    resolveMixForProject,
    findNextPlayable,
    findPrevPlayable,
    flushSave,
    markEndOfShow: (reached: boolean) => setEndOfShowReached(reached),
  };
}
