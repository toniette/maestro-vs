import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download, Layers, Mic, VolumeX } from "lucide-react";
import {
  cancelJob,
  createDemoProject,
  exportMultitrack,
  fetchActiveJobs,
  fetchHealth,
  fetchJob,
  fetchProject,
  fetchProjects,
  initApiBase,
  previewVoiceCue,
  reseparateProject,
  updateClick,
  updateCues,
  updateRegions,
  updateTrim,
  uploadSongProject,
} from "./api";
import { MultitrackAudioEngine } from "./audio/MultitrackAudioEngine";
import { CueInspector } from "./components/CueInspector";
import { ExportInspector } from "./components/ExportInspector";
import { ImportModal } from "./components/ImportModal";
import { ProcessingView } from "./components/ProcessingView";
import { RegionInspector } from "./components/RegionInspector";
import { ShowSetlistPanel } from "./components/ShowSetlistPanel";
import { TimelineWorkspace } from "./components/TimelineWorkspace";
import { TopTransportBar } from "./components/TopTransportBar";
import { useShowMode } from "./hooks/useShowMode";
import type {
  AppMode,
  ClickSettings,
  CueEvent,
  ExportRequest,
  ExportResponse,
  HealthInfo,
  JobProgress,
  ProcessingConfig,
  ProjectMap,
  RegenciaSettings,
  SeparationEngine,
  ShowSongItem,
  TempoRegion,
  TrackMixState,
  TrimSettings,
} from "./types";
import { getEngineLabel, getFriendlyErrorMessage } from "./uiLabels";

const DEFAULT_TRIM_OFF: TrimSettings = {
  enabled: false,
  mode: "auto",
  start_sample: 0,
  end_sample: null,
  tail_fade_out_ms: 0,
};

type InspectorTab = "regions" | "cues" | "export";

type PendingGuardAction =
  | { type: "enterShow" }
  | { type: "switchProject"; projectId: string };

function defaultMixStates(project: ProjectMap): Record<string, TrackMixState> {
  const map: Record<string, TrackMixState> = {};
  project.tracks.forEach((tr) => {
    map[tr.id] = {
      volume: tr.default_volume,
      pan: tr.default_pan,
      muted: false,
      solo: false,
    };
  });
  return map;
}

export const App: React.FC = () => {
  const [appMode, setAppMode] = useState<AppMode>("studio");
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [projects, setProjects] = useState<ProjectMap[]>([]);
  const [activeProject, setActiveProject] = useState<ProjectMap | null>(null);
  const [showImportModal, setShowImportModal] = useState(false);
  const [pendingGuardAction, setPendingGuardAction] = useState<PendingGuardAction | null>(null);
  const [isSavingGuardAll, setIsSavingGuardAll] = useState(false);

  // Active processing job
  const [activeJob, setActiveJob] = useState<JobProgress | null>(null);
  const [activeJobIsReseparation, setActiveJobIsReseparation] = useState(false);
  const [showReseparateModal, setShowReseparateModal] = useState(false);
  const [resepEngine, setResepEngine] = useState<SeparationEngine>("bs_roformer_cascade");
  const pollFailuresRef = useRef(0);

  // Playback & Mixer state
  const engineRef = useRef<MultitrackAudioEngine | null>(null);
  const [audioCtxState, setAudioCtxState] = useState<AudioContextState | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoadingAudio, setIsLoadingAudio] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [masterVolume, setMasterVolume] = useState(0.9);
  const [loopRegion, setLoopRegion] = useState(false);
  const [zoomPps, setZoomPps] = useState(26);
  const [mixStates, setMixStates] = useState<Record<string, TrackMixState>>({});
  const mixStatesRef = useRef<Record<string, TrackMixState>>({});
  const studioMixByProjectRef = useRef<Record<string, Record<string, TrackMixState>>>({});
  const projectVersionRef = useRef<Map<string, number>>(new Map());
  const projectCacheRef = useRef<Map<string, ProjectMap>>(new Map());
  const lastSpaceAtRef = useRef(0);
  const lastLoadedShowIdRef = useRef<string | null>(null);

  // Inspector & Editing drafts
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("regions");
  const [selectedRegionId, setSelectedRegionId] = useState<string | null>(null);
  const [selectedCueId, setSelectedCueId] = useState<string | null>(null);

  const [draftRegions, setDraftRegions] = useState<TempoRegion[]>([]);
  const [regionsDirty, setRegionsDirty] = useState(false);
  const [draftCues, setDraftCues] = useState<CueEvent[]>([]);
  const [draftRegencia, setDraftRegencia] = useState<RegenciaSettings | null>(null);
  const [cuesDirty, setCuesDirty] = useState(false);
  const [draftClick, setDraftClick] = useState<ClickSettings | null>(null);
  const [clickDirty, setClickDirty] = useState(false);
  const [draftTrim, setDraftTrim] = useState<TrimSettings>(DEFAULT_TRIM_OFF);
  const [trimDirty, setTrimDirty] = useState(false);

  const [isSavingRegions, setIsSavingRegions] = useState(false);
  const [isSavingCues, setIsSavingCues] = useState(false);
  const [isSavingClick, setIsSavingClick] = useState(false);
  const [isSavingTrim, setIsSavingTrim] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [lastExport, setLastExport] = useState<ExportResponse | null>(null);
  const [toast, setToast] = useState<{ msg: string; error?: boolean } | null>(null);

  const showToast = useCallback((msg: string, error = false) => {
    setToast({ msg, error });
    window.setTimeout(() => {
      setToast((cur) => (cur?.msg === msg ? null : cur));
    }, 3600);
  }, []);

  const showMode = useShowMode(projects, showToast);

  useEffect(() => {
    mixStatesRef.current = mixStates;
  }, [mixStates]);

  const getVersionKey = useCallback((projectId: string) => {
    return String(projectVersionRef.current.get(projectId) ?? 0);
  }, []);

  const bumpProjectVersion = useCallback((projectId: string) => {
    const nextVer = (projectVersionRef.current.get(projectId) ?? 0) + 1;
    projectVersionRef.current.set(projectId, nextVer);
    projectCacheRef.current.delete(projectId);
    engineRef.current?.invalidateCache(projectId);
    return String(nextVer);
  }, []);

  const fetchOrReuseProject = useCallback(async (projectId: string): Promise<ProjectMap> => {
    const cached = projectCacheRef.current.get(projectId);
    if (cached) return cached;
    const fetched = await fetchProject(projectId);
    projectCacheRef.current.set(projectId, fetched);
    return fetched;
  }, []);

  const hasDirtyDrafts = regionsDirty || cuesDirty || clickDirty || trimDirty;
  const isBusy =
    isSavingRegions ||
    isSavingCues ||
    isSavingClick ||
    isSavingTrim ||
    isSavingGuardAll ||
    isExporting ||
    Boolean(activeJob) ||
    isLoadingAudio;

  const openProjectIntoStudio = useCallback(
    async (
      proj: ProjectMap,
      cacheBust = Date.now(),
      preserveMix = false,
      explicitMix?: Record<string, TrackMixState>
    ) => {
      projectCacheRef.current.set(proj.project_id, proj);
      setActiveProject(proj);
      setDraftRegions(proj.regions);
      setRegionsDirty(false);
      setDraftCues(proj.cues);
      setDraftRegencia(proj.config.regencia);
      setCuesDirty(false);
      setDraftClick(proj.config.click);
      setClickDirty(false);
      setDraftTrim(proj.config.trim ?? DEFAULT_TRIM_OFF);
      setTrimDirty(false);
      setSelectedRegionId(proj.regions[0]?.id ?? null);
      setSelectedCueId(proj.cues[0]?.id ?? null);
      setLastExport(null);

      // Compute targetMix synchronously before updating React state or loading audio
      let targetMix: Record<string, TrackMixState>;
      if (explicitMix) {
        targetMix = { ...explicitMix };
      } else if (preserveMix) {
        const merged = { ...defaultMixStates(proj) };
        const prev = mixStatesRef.current;
        for (const tr of proj.tracks) {
          if (prev[tr.id]) merged[tr.id] = prev[tr.id];
        }
        targetMix = merged;
      } else {
        targetMix = defaultMixStates(proj);
      }

      mixStatesRef.current = targetMix;
      setMixStates(targetMix);

      const engine = engineRef.current;
      if (!engine) return;

      const versionKey = getVersionKey(proj.project_id);
      if (explicitMix && engine.activatePreloaded(proj.project_id, versionKey, targetMix)) {
        return;
      }

      setIsLoadingAudio(true);
      try {
        await engine.loadProjectTracks(
          proj.project_id,
          proj.tracks,
          targetMix,
          cacheBust,
          undefined,
          versionKey
        );
      } catch (err) {
        showToast(getFriendlyErrorMessage(err), true);
      } finally {
        setIsLoadingAudio(false);
      }
    },
    [getVersionKey, showToast]
  );

  // Refs for authoritative end-of-song callback inside Web Audio Engine
  const appModeRef = useRef(appMode);
  const showModeRef = useRef(showMode);
  const projectsRef = useRef(projects);
  useEffect(() => {
    appModeRef.current = appMode;
  }, [appMode]);
  useEffect(() => {
    showModeRef.current = showMode;
  }, [showMode]);
  useEffect(() => {
    projectsRef.current = projects;
  }, [projects]);

  const cueShowSongAtStart = useCallback(
    async (item: ShowSongItem, index: number, crossedDividerLabel: string | null = null) => {
      const sm = showModeRef.current;
      sm.setActiveItemIndex(index);
      sm.setQueuedNextItemId(null);
      sm.markEndOfShow(false);
      sm.setCrossedDividerBanner(crossedDividerLabel);
      try {
        const proj = await fetchOrReuseProject(item.project_id);
        const resolved = sm.resolveMixForProject(proj, item);
        await openProjectIntoStudio(proj, Date.now(), false, resolved);
      } catch (err) {
        showToast(getFriendlyErrorMessage(err), true);
      }
    },
    [fetchOrReuseProject, openProjectIntoStudio, showToast]
  );

  const handlePlaybackEndedRef = useRef<() => void>(() => {});
  handlePlaybackEndedRef.current = () => {
    if (appModeRef.current !== "show") return;
    const sm = showModeRef.current;
    const show = sm.activeShow;
    if (!show) return;

    const availableIds = new Set(projectsRef.current.map((p) => p.project_id));
    if (sm.queuedNextItemId) {
      const qIdx = show.items.findIndex(
        (it) => it.id === sm.queuedNextItemId && it.type === "song" && availableIds.has(it.project_id)
      );
      if (qIdx >= 0) {
        const qItem = show.items[qIdx] as ShowSongItem;
        void cueShowSongAtStart(qItem, qIdx, null);
        return;
      }
    }

    const next = sm.findNextPlayable(sm.activeItemIndex);
    if (next.item && next.index >= 0) {
      void cueShowSongAtStart(next.item, next.index, next.crossedDividerLabel);
    } else {
      sm.setQueuedNextItemId(null);
      sm.setCrossedDividerBanner(next.crossedDividerLabel);
      sm.markEndOfShow(true);
    }
  };

  // Initialize Web Audio Engine once
  useEffect(() => {
    const audioEngine = new MultitrackAudioEngine(
      (t, playing) => {
        setCurrentTime(t);
        setIsPlaying(playing);
      },
      () => {
        handlePlaybackEndedRef.current();
      },
      (state) => {
        setAudioCtxState(state);
      }
    );
    engineRef.current = audioEngine;
    return () => {
      audioEngine.dispose();
    };
  }, []);

  // Boot: discover API base, health, saved projects, and resume any active job after reload
  useEffect(() => {
    let alive = true;
    (async () => {
      await initApiBase();
      try {
        const [h, projs, jobs] = await Promise.all([
          fetchHealth(),
          fetchProjects(),
          fetchActiveJobs().catch(() => [] as JobProgress[]),
        ]);
        if (!alive) return;
        setHealth(h);
        setProjects(projs);
        projs.forEach((p) => projectCacheRef.current.set(p.project_id, p));
        if (h.audio_separator_available) {
          setResepEngine("bs_roformer_cascade");
        } else if (h.demucs_available) {
          setResepEngine("htdemucs_6s");
        } else {
          setResepEngine("fast_dsp");
        }
        const runningJob = jobs.find((j) => j.status === "queued" || j.status === "running");
        if (runningJob) {
          setActiveJob(runningJob);
          setActiveJobIsReseparation(projs.some((p) => p.project_id === runningJob.project_id));
        }
        if (projs.length > 0) {
          await openProjectIntoStudio(projs[0]);
        }
      } catch (err) {
        console.error("Falha ao conectar ao serviço de áudio:", err);
        showToast("Sem conexão com o aplicativo de áudio.", true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [openProjectIntoStudio, showToast]);

  // Poll active background processing job (with consecutive failure cap)
  useEffect(() => {
    if (
      !activeJob ||
      activeJob.status === "completed" ||
      activeJob.status === "failed" ||
      activeJob.status === "cancelled"
    ) {
      return;
    }
    pollFailuresRef.current = 0;
    const timer = window.setInterval(async () => {
      try {
        const updated = await fetchJob(activeJob.job_id);
        pollFailuresRef.current = 0;
        setActiveJob(updated);
        if (updated.status === "completed") {
          window.clearInterval(timer);
          const [proj, allProjs] = await Promise.all([
            fetchProject(updated.project_id),
            fetchProjects(),
          ]);
          bumpProjectVersion(proj.project_id);
          allProjs.forEach((p) => projectCacheRef.current.set(p.project_id, p));
          setProjects(allProjs);
          setActiveJob(null);
          setShowImportModal(false);
          const wasResep = activeJobIsReseparation;
          setActiveJobIsReseparation(false);
          await openProjectIntoStudio(proj, Date.now(), wasResep);
          showToast(
            wasResep
              ? `Instrumentos separados novamente com ${getEngineLabel(proj.separation_engine_used)}. Seções e avisos foram preservados!`
              : `Música "${proj.title}" pronta para tocar!`
          );
        } else if (updated.status === "failed" || updated.status === "cancelled") {
          window.clearInterval(timer);
        }
      } catch (err) {
        pollFailuresRef.current += 1;
        if (pollFailuresRef.current >= 5) {
          window.clearInterval(timer);
          setActiveJob((cur) =>
            cur
              ? {
                  ...cur,
                  status: "failed",
                  stage: "Conexão perdida com o serviço de áudio",
                  error: getFriendlyErrorMessage(err),
                  cancellable: false,
                }
              : null
          );
        }
      }
    }, 650);
    return () => window.clearInterval(timer);
  }, [activeJob, activeJobIsReseparation, bumpProjectVersion, openProjectIntoStudio, showToast]);

  // Enter Show Mode helper (after dirty drafts are resolved)
  const enterShowModeNow = useCallback(async () => {
    if (activeProject) {
      studioMixByProjectRef.current[activeProject.project_id] = mixStatesRef.current;
    }
    engineRef.current?.stop();
    setLoopRegion(false);
    setAppMode("show");
    lastLoadedShowIdRef.current = null;
    const loadedShows = await showModeRef.current.loadShows();
    const targetShow = loadedShows[0] ?? showModeRef.current.activeShow;
    if (targetShow) {
      lastLoadedShowIdRef.current = targetShow.show_id;
      const availableIds = new Set(projectsRef.current.map((p) => p.project_id));
      const firstIdx = targetShow.items.findIndex(
        (it) => it.type === "song" && availableIds.has(it.project_id)
      );
      if (firstIdx >= 0) {
        const firstItem = targetShow.items[firstIdx] as ShowSongItem;
        showModeRef.current.setActiveItemIndex(firstIdx);
        showModeRef.current.setQueuedNextItemId(null);
        showModeRef.current.setCrossedDividerBanner(null);
        showModeRef.current.markEndOfShow(false);
        try {
          const proj = await fetchOrReuseProject(firstItem.project_id);
          const resolved = showModeRef.current.resolveMixForProject(proj, firstItem);
          await openProjectIntoStudio(proj, Date.now(), false, resolved);
        } catch (err) {
          showToast(getFriendlyErrorMessage(err), true);
        }
      }
    }
  }, [activeProject, fetchOrReuseProject, openProjectIntoStudio, showToast]);

  // When user switches the active Show Plan inside Show Mode, cue its first playable song
  useEffect(() => {
    if (appMode !== "show" || !showMode.activeShow) return;
    if (lastLoadedShowIdRef.current === showMode.activeShow.show_id) return;
    lastLoadedShowIdRef.current = showMode.activeShow.show_id;
    engineRef.current?.stop();
    const next = showMode.findNextPlayable(-1);
    if (next.item && next.index >= 0) {
      void cueShowSongAtStart(next.item, next.index, null);
    }
  }, [appMode, showMode.activeShow?.show_id, showMode, cueShowSongAtStart]);

  // Strict 1-slot sequential lookahead preload in Show Mode
  useEffect(() => {
    if (appMode !== "show" || isLoadingAudio || !showMode.activeShow || !activeProject) return;
    const show = showMode.activeShow;
    const availableIds = new Set(projects.map((p) => p.project_id));
    let targetItem: ShowSongItem | null = null;

    if (showMode.queuedNextItemId) {
      const found = show.items.find(
        (it) => it.id === showMode.queuedNextItemId && it.type === "song" && availableIds.has(it.project_id)
      );
      if (found && found.type === "song") targetItem = found;
    }
    if (!targetItem) {
      const next = showMode.findNextPlayable(showMode.activeItemIndex);
      targetItem = next.item;
    }
    if (!targetItem || targetItem.project_id === activeProject.project_id) return;

    let cancelled = false;
    (async () => {
      try {
        const nextProj = await fetchOrReuseProject(targetItem!.project_id);
        if (cancelled) return;
        await engineRef.current?.preloadNextTrackSet(
          nextProj.project_id,
          nextProj.tracks,
          getVersionKey(nextProj.project_id),
          Date.now()
        );
      } catch {
        // Silent preload failure; regular load fallback handles playback
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    appMode,
    isLoadingAudio,
    showMode.activeShow,
    showMode.activeItemIndex,
    showMode.queuedNextItemId,
    showMode,
    activeProject,
    projects,
    fetchOrReuseProject,
    getVersionKey,
  ]);

  const handleRequestModeChange = useCallback(
    async (nextMode: AppMode) => {
      if (nextMode === appMode || isBusy) return;
      if (nextMode === "show") {
        if (hasDirtyDrafts) {
          setPendingGuardAction({ type: "enterShow" });
          return;
        }
        await enterShowModeNow();
      } else {
        await showMode.flushSave();
        engineRef.current?.stop();
        showMode.setQueuedNextItemId(null);
        showMode.clearCrossedBanner();
        setAppMode("studio");
        lastLoadedShowIdRef.current = null;
        if (activeProject) {
          const restored =
            studioMixByProjectRef.current[activeProject.project_id] ??
            defaultMixStates(activeProject);
          mixStatesRef.current = restored;
          setMixStates(restored);
          engineRef.current?.setMixStates(restored);
        }
      }
    },
    [appMode, isBusy, hasDirtyDrafts, enterShowModeNow, showMode, activeProject]
  );

  const handleSelectProject = useCallback(
    async (id: string) => {
      if (!id || id === activeProject?.project_id) return;
      if (appMode === "studio" && hasDirtyDrafts) {
        setPendingGuardAction({ type: "switchProject", projectId: id });
        return;
      }
      if (activeProject && appMode === "studio") {
        studioMixByProjectRef.current[activeProject.project_id] = mixStatesRef.current;
      }
      try {
        const proj = await fetchProject(id);
        await openProjectIntoStudio(proj, Date.now());
      } catch (err) {
        showToast(getFriendlyErrorMessage(err), true);
      }
    },
    [activeProject, appMode, hasDirtyDrafts, openProjectIntoStudio, showToast]
  );

  const executePendingGuardAction = useCallback(
    async (action: PendingGuardAction) => {
      setPendingGuardAction(null);
      if (action.type === "enterShow") {
        await enterShowModeNow();
      } else {
        try {
          const proj = await fetchProject(action.projectId);
          await openProjectIntoStudio(proj, Date.now());
        } catch (err) {
          showToast(getFriendlyErrorMessage(err), true);
        }
      }
    },
    [enterShowModeNow, openProjectIntoStudio, showToast]
  );

  const handleSaveAllAndProceed = useCallback(async () => {
    if (!activeProject || !pendingGuardAction) return;
    const action = pendingGuardAction;
    setIsSavingGuardAll(true);
    try {
      let current = activeProject;
      // Strict sequential order: trim -> regions -> click -> cues
      if (trimDirty) {
        current = await updateTrim(current.project_id, draftTrim);
        bumpProjectVersion(current.project_id);
        setTrimDirty(false);
      }
      if (regionsDirty) {
        current = await updateRegions(
          current.project_id,
          draftRegions,
          draftClick ?? undefined,
          draftRegencia ?? undefined
        );
        bumpProjectVersion(current.project_id);
        setRegionsDirty(false);
      }
      if (clickDirty && draftClick) {
        current = await updateClick(current.project_id, draftClick);
        bumpProjectVersion(current.project_id);
        setClickDirty(false);
      }
      if (cuesDirty) {
        current = await updateCues(current.project_id, draftCues, draftRegencia ?? undefined);
        bumpProjectVersion(current.project_id);
        setCuesDirty(false);
      }
      projectCacheRef.current.set(current.project_id, current);
      setActiveProject(current);
      setProjects((prev) => prev.map((p) => (p.project_id === current.project_id ? current : p)));
      setDraftRegions(current.regions);
      setDraftCues(current.cues);
      setDraftClick(current.config.click);
      setDraftRegencia(current.config.regencia);
      setDraftTrim(current.config.trim ?? DEFAULT_TRIM_OFF);
      showToast("Alterações salvas!");
      await executePendingGuardAction(action);
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
    } finally {
      setIsSavingGuardAll(false);
    }
  }, [
    activeProject,
    pendingGuardAction,
    trimDirty,
    draftTrim,
    regionsDirty,
    draftRegions,
    draftClick,
    draftRegencia,
    clickDirty,
    cuesDirty,
    draftCues,
    bumpProjectVersion,
    executePendingGuardAction,
    showToast,
  ]);

  const handleDiscardAndProceed = useCallback(async () => {
    if (!pendingGuardAction || !activeProject) return;
    const action = pendingGuardAction;
    setDraftRegions(activeProject.regions);
    setRegionsDirty(false);
    setDraftCues(activeProject.cues);
    setDraftRegencia(activeProject.config.regencia);
    setCuesDirty(false);
    setDraftClick(activeProject.config.click);
    setClickDirty(false);
    setDraftTrim(activeProject.config.trim ?? DEFAULT_TRIM_OFF);
    setTrimDirty(false);
    await executePendingGuardAction(action);
  }, [pendingGuardAction, activeProject, executePendingGuardAction]);

  // Show Mode setlist navigation with Live-Guard
  const handleSelectShowSong = useCallback(
    (index: number, item: ShowSongItem) => {
      if (isPlaying) {
        showMode.setQueuedNextItemId(item.id);
        const target = projects.find((p) => p.project_id === item.project_id);
        showToast(`Próxima da fila: ${target?.title ?? item.cached_title}`);
        return;
      }
      engineRef.current?.stop();
      void cueShowSongAtStart(item, index, null);
    },
    [isPlaying, showMode, projects, cueShowSongAtStart, showToast]
  );

  const handlePrevShowSong = useCallback(() => {
    const prev = showMode.findPrevPlayable(showMode.activeItemIndex);
    if (!prev.item || prev.index < 0) return;
    handleSelectShowSong(prev.index, prev.item);
  }, [showMode, handleSelectShowSong]);

  const handleNextShowSong = useCallback(() => {
    const next = showMode.findNextPlayable(showMode.activeItemIndex);
    if (!next.item || next.index < 0) {
      showMode.markEndOfShow(true);
      return;
    }
    if (isPlaying) {
      showMode.setQueuedNextItemId(next.item.id);
      const target = projects.find((p) => p.project_id === next.item!.project_id);
      showToast(`Próxima da fila: ${target?.title ?? next.item.cached_title}`);
      return;
    }
    engineRef.current?.stop();
    void cueShowSongAtStart(next.item, next.index, next.crossedDividerLabel);
  }, [showMode, isPlaying, projects, cueShowSongAtStart, showToast]);

  const handleResetOverridesAndApply = useCallback(() => {
    showMode.resetActiveSongOverrides();
    if (!activeProject || !showMode.activeItem) return;
    const baseItem: ShowSongItem = { ...showMode.activeItem, mix_overrides: {} };
    const resolved = showMode.resolveMixForProject(activeProject, baseItem);
    mixStatesRef.current = resolved;
    setMixStates(resolved);
    engineRef.current?.setMixStates(resolved);
  }, [showMode, activeProject]);

  const handlePromoteMixToShow = useCallback(() => {
    if (!activeProject) return;
    showMode.promoteSongMixToShowDefault(activeProject, mixStatesRef.current);
  }, [showMode, activeProject]);

  // Compute current bar, beat, and active region from currentTime
  const currentBarBeat = useMemo(() => {
    if (!activeProject) return { bar: 1, beat: 1, isCountIn: false };
    if (currentTime < activeProject.count_in_duration_sec - 0.01) {
      const firstReg = activeProject.regions[0];
      const beatsPerBar = firstReg?.time_signature_num ?? 4;
      const leadInBars = Math.max(1, activeProject.lead_in_bars ?? activeProject.count_in_bars);
      const barDur = activeProject.count_in_duration_sec / leadInBars;
      const beatDur = barDur / beatsPerBar;
      const absBeat = Math.max(0, Math.floor(currentTime / Math.max(1e-4, beatDur)));
      const barOffset = Math.min(leadInBars - 1, Math.floor(absBeat / beatsPerBar));
      const beat = (absBeat % beatsPerBar) + 1;
      return { bar: barOffset - leadInBars, beat, isCountIn: true };
    }
    for (const reg of activeProject.regions) {
      if (currentTime >= reg.start_time_quant - 0.01 && currentTime < reg.end_time_quant) {
        const beatDur = 60 / Math.max(30, reg.target_bpm);
        const totalBeatsInReg = Math.max(0, (currentTime - reg.start_time_quant) / beatDur);
        const barOffset = Math.floor(totalBeatsInReg / reg.time_signature_num);
        const beat = Math.floor(totalBeatsInReg % reg.time_signature_num) + 1;
        return { bar: reg.start_bar + barOffset, beat, isCountIn: false };
      }
    }
    return { bar: Math.max(1, activeProject.total_bars), beat: 1, isCountIn: false };
  }, [activeProject, currentTime]);

  const activeRegion = useMemo(() => {
    if (!activeProject) return null;
    if (selectedRegionId && appMode === "studio") {
      const sel = activeProject.regions.find((r) => r.id === selectedRegionId);
      if (sel && !isPlaying) return sel;
    }
    return (
      activeProject.regions.find(
        (r) => currentTime >= r.start_time_quant - 0.01 && currentTime < r.end_time_quant
      ) ?? activeProject.regions[0] ?? null
    );
  }, [activeProject, currentTime, isPlaying, selectedRegionId, appMode]);

  // Active or upcoming regência cue within next 3.5 seconds
  const upcomingCue = useMemo(() => {
    if (!activeProject) return null;
    const enabled = draftCues.filter((c) => c.enabled);
    const hit = enabled.find(
      (c) => currentTime >= c.speak_time_quant - 0.15 && currentTime <= c.time_quant + 0.8
    );
    if (hit) return hit;
    return enabled.find((c) => c.speak_time_quant > currentTime && c.speak_time_quant - currentTime < 3.5) ?? null;
  }, [activeProject, draftCues, currentTime]);

  // Sync loop region to Web Audio Engine (always off in Show Mode)
  useEffect(() => {
    if (!engineRef.current || !activeProject) return;
    const targetReg =
      activeProject.regions.find((r) => r.id === selectedRegionId) ?? activeProject.regions[0];
    if (appMode === "studio" && loopRegion && targetReg) {
      engineRef.current.setLoop(true, targetReg.start_time_quant, targetReg.end_time_quant);
    } else {
      engineRef.current.setLoop(false, 0, 0);
    }
  }, [appMode, loopRegion, selectedRegionId, activeProject]);

  // Hardened keyboard shortcuts: Spacebar (debounced, ignores repeat & focused buttons) + Show arrows
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return;
      if (!activeProject || showImportModal || activeJob || pendingGuardAction || showReseparateModal) {
        return;
      }
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      const isEditable =
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        Boolean(target?.isContentEditable);

      if (e.code === "Space") {
        if (isEditable || tag === "BUTTON") return;
        e.preventDefault();
        const now = performance.now();
        if (now - lastSpaceAtRef.current < 150) return;
        lastSpaceAtRef.current = now;
        if (engineRef.current?.getPlaying()) {
          engineRef.current.pause();
        } else {
          void engineRef.current?.play();
        }
        return;
      }

      if (appMode === "show" && !isEditable) {
        if (e.code === "ArrowUp") {
          e.preventDefault();
          handlePrevShowSong();
        } else if (e.code === "ArrowDown") {
          e.preventDefault();
          handleNextShowSong();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    appMode,
    activeProject,
    showImportModal,
    activeJob,
    pendingGuardAction,
    showReseparateModal,
    handlePrevShowSong,
    handleNextShowSong,
  ]);

  const overrideTrackIds = useMemo(() => {
    if (appMode !== "show" || !showMode.activeItem) return undefined;
    const keys = Object.keys(showMode.activeItem.mix_overrides || {});
    return keys.length > 0 ? new Set(keys) : undefined;
  }, [appMode, showMode.activeItem]);

  const handleChangeMix = useCallback(
    (trackId: string, patch: Partial<TrackMixState>) => {
      if (appMode === "show" && activeProject) {
        const nextMix = showMode.applyShowMixChange(trackId, patch, activeProject);
        mixStatesRef.current = nextMix;
        setMixStates(nextMix);
        engineRef.current?.setMixStates(nextMix);
        return;
      }
      setMixStates((prev) => {
        const next = {
          ...prev,
          [trackId]: {
            ...(prev[trackId] ?? { volume: 0.85, pan: 0, muted: false, solo: false }),
            ...patch,
          },
        };
        mixStatesRef.current = next;
        if (activeProject) {
          studioMixByProjectRef.current[activeProject.project_id] = next;
        }
        engineRef.current?.setMixStates(next);
        return next;
      });
    },
    [appMode, activeProject, showMode]
  );

  const handleApplyStageSplit = () => {
    if (!activeProject) return;
    const next: Record<string, TrackMixState> = { ...mixStates };
    activeProject.tracks.forEach((tr) => {
      const cur = next[tr.id] ?? { volume: tr.default_volume, pan: 0, muted: false, solo: false };
      next[tr.id] = { ...cur, pan: tr.category === "guide" ? -1.0 : 1.0 };
    });
    mixStatesRef.current = next;
    setMixStates(next);
    engineRef.current?.setMixStates(next);
    if (appMode === "show") {
      showMode.applyShowPresetAllTracks(next, activeProject);
    } else {
      studioMixByProjectRef.current[activeProject.project_id] = next;
    }
    showToast("Saída de palco aplicada: Click e Regência à esquerda, faixas à direita.");
  };

  const handleResetStereoPan = () => {
    if (!activeProject) return;
    const next: Record<string, TrackMixState> = { ...mixStates };
    activeProject.tracks.forEach((tr) => {
      const cur = next[tr.id] ?? { volume: tr.default_volume, pan: 0, muted: false, solo: false };
      next[tr.id] = { ...cur, pan: 0.0 };
    });
    mixStatesRef.current = next;
    setMixStates(next);
    engineRef.current?.setMixStates(next);
    if (appMode === "show") {
      showMode.applyShowPresetAllTracks(next, activeProject);
    } else {
      studioMixByProjectRef.current[activeProject.project_id] = next;
    }
    showToast("Saída centralizada em estéreo padrão.");
  };

  const handleMoveCue = useCallback(
    (
      cueId: string,
      patch: Pick<CueEvent, "event_bar" | "event_beat" | "time_quant" | "speak_time_quant">
    ) => {
      setDraftCues((prev) => prev.map((c) => (c.id === cueId ? { ...c, ...patch } : c)));
      setCuesDirty(true);
    },
    []
  );

  const handleUploadFile = async (file: File, title: string, config: ProcessingConfig) => {
    try {
      const { job_id, project_id } = await uploadSongProject(file, title, config);
      setActiveJobIsReseparation(false);
      setActiveJob({
        job_id,
        project_id,
        status: "running",
        stage: "Enviando música...",
        sub_stage: "starting",
        progress: 4,
        detail: file.name,
        device: "local",
        cancellable: true,
        started_at: new Date().toISOString(),
      });
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
    }
  };

  const handleCreateDemo = async (title: string, config: ProcessingConfig) => {
    try {
      const { job_id, project_id } = await createDemoProject(title, config);
      setActiveJobIsReseparation(false);
      setActiveJob({
        job_id,
        project_id,
        status: "running",
        stage: "Gerando música de exemplo...",
        sub_stage: "starting",
        progress: 6,
        detail: title,
        device: "local",
        cancellable: true,
        started_at: new Date().toISOString(),
      });
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
    }
  };

  const handleStartReseparate = async () => {
    if (!activeProject) return;
    if (hasDirtyDrafts) {
      showToast("Salve suas alterações pendentes antes de refazer a separação.", true);
      return;
    }
    try {
      const { job_id, project_id } = await reseparateProject(activeProject.project_id, resepEngine);
      setShowReseparateModal(false);
      setActiveJobIsReseparation(true);
      setActiveJob({
        job_id,
        project_id,
        status: "queued",
        stage: "Na fila para separar instrumentos...",
        sub_stage: "queued",
        progress: 3,
        detail: activeProject.title,
        device: "local",
        cancellable: true,
        started_at: new Date().toISOString(),
      });
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
    }
  };

  const handleCancelActiveJob = async () => {
    if (!activeJob) return;
    try {
      const updated = await cancelJob(activeJob.job_id);
      setActiveJob(updated);
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
    }
  };

  const handleApplyQuantization = async () => {
    if (!activeProject) return;
    setIsSavingRegions(true);
    try {
      const updated = await updateRegions(
        activeProject.project_id,
        draftRegions,
        draftClick ?? undefined,
        draftRegencia ?? undefined
      );
      bumpProjectVersion(updated.project_id);
      setProjects((prev) => prev.map((p) => (p.project_id === updated.project_id ? updated : p)));
      await openProjectIntoStudio(updated, Date.now(), true);
      showToast("Faixas alinhadas ao novo mapa de seções!");
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
    } finally {
      setIsSavingRegions(false);
    }
  };

  const handleApplyRegencia = async () => {
    if (!activeProject) return;
    setIsSavingCues(true);
    try {
      const prevDur = activeProject.total_duration_sec;
      const prevLead = activeProject.count_in_duration_sec;
      const updated = await updateCues(
        activeProject.project_id,
        draftCues,
        draftRegencia ?? undefined
      );
      bumpProjectVersion(updated.project_id);
      projectCacheRef.current.set(updated.project_id, updated);
      setProjects((prev) => prev.map((p) => (p.project_id === updated.project_id ? updated : p)));
      const geometryChanged =
        Math.abs(updated.total_duration_sec - prevDur) > 0.001 ||
        Math.abs(updated.count_in_duration_sec - prevLead) > 0.001 ||
        (updated.lead_in_bars ?? updated.count_in_bars) !==
          (activeProject.lead_in_bars ?? activeProject.count_in_bars);
      if (geometryChanged) {
        await openProjectIntoStudio(updated, Date.now(), true);
        showToast("Regência e contagem inicial atualizadas!");
      } else {
        setActiveProject(updated);
        setDraftCues(updated.cues);
        setDraftRegencia(updated.config.regencia);
        setCuesDirty(false);
        await engineRef.current?.reloadSingleTrack(updated.project_id, "regencia", Date.now());
        showToast("Faixa de Regência atualizada!");
      }
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
    } finally {
      setIsSavingCues(false);
    }
  };

  const handleApplyClick = async () => {
    if (!activeProject || !draftClick) return;
    setIsSavingClick(true);
    try {
      const prevDur = activeProject.total_duration_sec;
      const prevLead = activeProject.count_in_duration_sec;
      const updated = await updateClick(activeProject.project_id, draftClick);
      bumpProjectVersion(updated.project_id);
      projectCacheRef.current.set(updated.project_id, updated);
      setProjects((prev) => prev.map((p) => (p.project_id === updated.project_id ? updated : p)));
      const geometryChanged =
        Math.abs(updated.total_duration_sec - prevDur) > 0.001 ||
        Math.abs(updated.count_in_duration_sec - prevLead) > 0.001 ||
        (updated.lead_in_bars ?? updated.count_in_bars) !==
          (activeProject.lead_in_bars ?? activeProject.count_in_bars);
      if (geometryChanged) {
        await openProjectIntoStudio(updated, Date.now(), true);
      } else {
        setActiveProject(updated);
        setDraftClick(updated.config.click);
        setClickDirty(false);
        await engineRef.current?.reloadSingleTrack(updated.project_id, "click", Date.now());
      }
      showToast("Faixa de Click atualizada!");
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
    } finally {
      setIsSavingClick(false);
    }
  };

  const handleApplyTrim = async () => {
    if (!activeProject) return;
    setIsSavingTrim(true);
    try {
      if (clickDirty && draftClick) {
        await updateClick(activeProject.project_id, draftClick);
      }
      const updated = await updateTrim(activeProject.project_id, draftTrim);
      bumpProjectVersion(updated.project_id);
      setProjects((prev) => prev.map((p) => (p.project_id === updated.project_id ? updated : p)));
      await openProjectIntoStudio(updated, Date.now(), true);
      showToast("Corte de silêncio aplicado com sucesso!");
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
    } finally {
      setIsSavingTrim(false);
    }
  };

  const handlePreviewVoice = async (text: string) => {
    if (!draftRegencia) return;
    try {
      const wav = await previewVoiceCue(text, draftRegencia.voice, draftRegencia.speech_rate);
      await engineRef.current?.playVoicePreview(wav);
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
    }
  };

  const handleExport = async (req: ExportRequest) => {
    if (!activeProject) return;
    setIsExporting(true);
    try {
      const res = await exportMultitrack(activeProject.project_id, req);
      setLastExport(res);
      showToast(`Exportação concluída (${res.files.length} arquivos prontos)!`);
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
    } finally {
      setIsExporting(false);
    }
  };

  const projectWithDrafts = useMemo(() => {
    if (!activeProject) return null;
    return {
      ...activeProject,
      regions: draftRegions,
      cues: draftCues,
    };
  }, [activeProject, draftRegions, draftCues]);

  return (
    <div className="studio-app">
      <TopTransportBar
        mode={appMode}
        modeSwitchDisabled={isBusy}
        onChangeMode={(m) => void handleRequestModeChange(m)}
        projects={projects}
        activeProject={activeProject}
        onSelectProject={(id) => void handleSelectProject(id)}
        onOpenImport={() => setShowImportModal(true)}
        onOpenReseparate={() => setShowReseparateModal(true)}
        onOpenExportTab={() => setInspectorTab("export")}
        isPlaying={isPlaying}
        isLoadingAudio={isLoadingAudio}
        currentTime={currentTime}
        currentBarBeat={currentBarBeat}
        activeRegion={activeRegion}
        upcomingCue={upcomingCue}
        loopRegion={appMode === "studio" && loopRegion}
        onTogglePlay={() => {
          if (isPlaying) engineRef.current?.pause();
          else void engineRef.current?.play();
        }}
        onStop={() => engineRef.current?.stop()}
        onToggleLoop={() => {
          if (appMode === "studio") setLoopRegion((v) => !v);
        }}
        masterVolume={masterVolume}
        onMasterVolumeChange={(v) => {
          setMasterVolume(v);
          engineRef.current?.setMasterVolume(v);
        }}
      />

      {audioCtxState === "suspended" && activeProject && (
        <div className="audio-suspended-bar">
          <VolumeX size={14} />
          <span>Áudio aguardando interação. Clique em Tocar para ativar o som.</span>
        </div>
      )}

      {!projectWithDrafts ? (
        <ImportModal
          health={health}
          canClose={false}
          onClose={() => setShowImportModal(false)}
          onSubmitFile={handleUploadFile}
          onSubmitDemo={handleCreateDemo}
        />
      ) : (
        <main className="studio-body">
          <TimelineWorkspace
            mode={appMode}
            project={projectWithDrafts}
            mixStates={mixStates}
            overrideTrackIds={overrideTrackIds}
            onChangeMix={handleChangeMix}
            onApplyStageSplit={handleApplyStageSplit}
            onResetStereoPan={handleResetStereoPan}
            currentTime={currentTime}
            isPlaying={isPlaying}
            zoomPps={zoomPps}
            onZoomChange={setZoomPps}
            selectedRegionId={selectedRegionId}
            onSelectRegion={(id) => {
              if (appMode === "show") return;
              setSelectedRegionId(id);
              setInspectorTab("regions");
            }}
            selectedCueId={selectedCueId}
            onSelectCue={(id) => {
              if (appMode === "show") return;
              setSelectedCueId(id);
              setInspectorTab("cues");
            }}
            onMoveCue={appMode === "studio" ? handleMoveCue : undefined}
            regionsDirty={regionsDirty}
            cuesDirty={cuesDirty}
            onSeek={(sec) => {
              if (appMode === "show" && isPlaying) return;
              engineRef.current?.seek(sec);
            }}
            isLoadingAudio={isLoadingAudio}
          />

          {appMode === "show" ? (
            <ShowSetlistPanel
              showMode={showMode}
              projects={projects}
              activeProject={activeProject}
              isPlaying={isPlaying}
              onSelectSongItem={handleSelectShowSong}
              onPrevSong={handlePrevShowSong}
              onNextSong={handleNextShowSong}
              onResetOverridesAndApply={handleResetOverridesAndApply}
              onPromoteMixToShow={handlePromoteMixToShow}
            />
          ) : (
            <aside className="inspector-panel">
              <div className="inspector-tabs">
                <button
                  id="tab-regions"
                  className={`inspector-tab ${inspectorTab === "regions" ? "active" : ""}`}
                  onClick={() => setInspectorTab("regions")}
                >
                  <Layers size={13} /> Partes
                </button>
                <button
                  id="tab-cues"
                  className={`inspector-tab ${inspectorTab === "cues" ? "active" : ""}`}
                  onClick={() => setInspectorTab("cues")}
                >
                  <Mic size={13} /> Regência
                </button>
                <button
                  id="tab-export"
                  className={`inspector-tab ${inspectorTab === "export" ? "active" : ""}`}
                  onClick={() => setInspectorTab("export")}
                >
                  <Download size={13} /> Click & Exportar
                </button>
              </div>

              <div className="inspector-content">
                {inspectorTab === "regions" && (
                  <RegionInspector
                    regions={draftRegions}
                    selectedRegionId={selectedRegionId}
                    currentBar={Math.max(1, currentBarBeat.bar)}
                    totalBars={activeProject!.total_bars}
                    telemetry={activeProject!.processing_telemetry}
                    dirty={regionsDirty}
                    isSaving={isSavingRegions}
                    onSelectRegion={setSelectedRegionId}
                    onChangeRegions={(regs) => {
                      setDraftRegions(regs);
                      setRegionsDirty(true);
                    }}
                    onApplyQuantization={() => void handleApplyQuantization()}
                  />
                )}

                {inspectorTab === "cues" && draftRegencia && (
                  <CueInspector
                    cues={draftCues}
                    regions={draftRegions}
                    selectedCueId={selectedCueId}
                    currentBar={Math.max(1, currentBarBeat.bar)}
                    currentBeat={currentBarBeat.beat}
                    totalBars={activeProject!.total_bars}
                    countInBarsConfig={activeProject!.config.click.count_in_bars}
                    leadInBarsTotal={activeProject!.lead_in_bars ?? activeProject!.count_in_bars}
                    reusedAnnouncementBars={activeProject!.reused_announcement_bars ?? 0}
                    extraAnnouncementBars={activeProject!.extra_announcement_bars ?? 0}
                    regenciaSettings={draftRegencia}
                    voices={health?.voices ?? []}
                    dirty={cuesDirty}
                    isSaving={isSavingCues}
                    onSelectCue={setSelectedCueId}
                    onSeekToCue={(cue) => engineRef.current?.seek(Math.max(0, cue.speak_time_quant - 0.5))}
                    onChangeCues={(c) => {
                      setDraftCues(c);
                      setCuesDirty(true);
                    }}
                    onChangeRegenciaSettings={(rs) => {
                      setDraftRegencia(rs);
                      setCuesDirty(true);
                    }}
                    onPreviewVoice={(txt) => void handlePreviewVoice(txt)}
                    onApplyRegencia={() => void handleApplyRegencia()}
                  />
                )}

                {inspectorTab === "export" && draftClick && (
                  <ExportInspector
                    project={activeProject!}
                    clickSettings={draftClick}
                    trimSettings={draftTrim}
                    trimDirty={trimDirty}
                    isSavingTrim={isSavingTrim}
                    mixStates={mixStates}
                    isSavingClick={isSavingClick}
                    isExporting={isExporting}
                    lastExport={lastExport}
                    onChangeClickSettings={(cs) => {
                      setDraftClick(cs);
                      setClickDirty(true);
                    }}
                    onChangeTrimSettings={(ts) => {
                      setDraftTrim(ts);
                      setTrimDirty(true);
                    }}
                    onApplyClick={() => void handleApplyClick()}
                    onApplyTrim={() => void handleApplyTrim()}
                    onExport={(req) => void handleExport(req)}
                  />
                )}
              </div>
            </aside>
          )}
        </main>
      )}

      {pendingGuardAction && (
        <div className="modal-backdrop">
          <div className="processing-card">
            <h2 style={{ fontSize: 16, fontWeight: 700 }}>Alterações não salvas</h2>
            <p style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
              Você tem edições pendentes nesta música. Deseja salvar tudo antes de continuar?
            </p>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>
              <button
                className="btn btn-secondary"
                onClick={() => setPendingGuardAction(null)}
                disabled={isSavingGuardAll}
              >
                Cancelar
              </button>
              <button
                className="btn btn-danger"
                onClick={() => void handleDiscardAndProceed()}
                disabled={isSavingGuardAll}
              >
                Descartar alterações
              </button>
              <button
                className="btn btn-primary"
                onClick={() => void handleSaveAllAndProceed()}
                disabled={isSavingGuardAll}
              >
                {isSavingGuardAll ? "Salvando..." : "Salvar tudo e continuar"}
              </button>
            </div>
          </div>
        </div>
      )}

      {showImportModal && activeProject && (
        <ImportModal
          health={health}
          canClose={true}
          onClose={() => setShowImportModal(false)}
          onSubmitFile={handleUploadFile}
          onSubmitDemo={handleCreateDemo}
        />
      )}

      {showReseparateModal && activeProject && (
        <div className="modal-backdrop">
          <div className="processing-card">
            <h2 style={{ fontSize: 16, fontWeight: 700 }}>Refazer separação de instrumentos</h2>
            <p style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
              Refaz a separação de <strong>{activeProject.title}</strong> a partir do áudio original,
              preservando todas as partes, avisos de regência, click e volumes ajustados.
            </p>
            <div className="field">
              <label>Nível de qualidade</label>
              <select
                className="select"
                value={resepEngine}
                onChange={(e) => setResepEngine(e.target.value as SeparationEngine)}
              >
                <option value="bs_roformer_cascade" disabled={!health?.audio_separator_available}>
                  {getEngineLabel("bs_roformer_cascade")} (mais demorado)
                </option>
                <option value="bs_roformer_sw" disabled={!health?.audio_separator_available}>
                  {getEngineLabel("bs_roformer_sw")}
                </option>
                <option value="htdemucs_6s" disabled={!health?.demucs_available}>
                  {getEngineLabel("htdemucs_6s")}
                </option>
                <option value="fast_dsp">{getEngineLabel("fast_dsp")}</option>
              </select>
            </div>
            {hasDirtyDrafts && (
              <p style={{ fontSize: 11.5, color: "#fbbf24" }}>
                Atenção: salve as alterações pendentes antes de refazer a separação.
              </p>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button className="btn btn-secondary" onClick={() => setShowReseparateModal(false)}>
                Cancelar
              </button>
              <button
                id="btn-confirm-reseparate"
                className="btn btn-primary"
                onClick={() => void handleStartReseparate()}
                disabled={hasDirtyDrafts}
              >
                Iniciar separação
              </button>
            </div>
          </div>
        </div>
      )}

      {activeJob && (
        <ProcessingView
          job={activeJob}
          isReseparation={activeJobIsReseparation}
          onCancel={() => void handleCancelActiveJob()}
          onDismissError={() => {
            setActiveJob(null);
            setActiveJobIsReseparation(false);
          }}
        />
      )}

      {toast && (
        <div className={`toast-banner ${toast.error ? "error" : ""}`}>
          <span>{toast.msg}</span>
        </div>
      )}
    </div>
  );
};
