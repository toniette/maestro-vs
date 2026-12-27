import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download, Layers, Mic, RefreshCw, VolumeX } from "lucide-react";
import {
  createDemoProject,
  exportMultitrack,
  fetchActiveJobs,
  fetchHealth,
  fetchProject,
  fetchProjects,
  initApiBase,
  previewVoiceCue,
  reseparateProject,
  sendPlaybackGuard,
  updateClick,
  updateCues,
  updateRegions,
  updateTrim,
  uploadSongProject,
} from "./api";
import { MultitrackAudioEngine } from "./audio/MultitrackAudioEngine";
import { BootScreen, EmptyWaitingWorkspace } from "./components/BootScreen";
import { CueInspector } from "./components/CueInspector";
import { ExportInspector } from "./components/ExportInspector";
import { ImportModal } from "./components/ImportModal";
import { JobsPopover } from "./components/JobsPopover";
import { RegionInspector } from "./components/RegionInspector";
import { ShowSetlistPanel } from "./components/ShowSetlistPanel";
import { TimelineWorkspace } from "./components/TimelineWorkspace";
import { TopTransportBar } from "./components/TopTransportBar";
import { useBackgroundJobs } from "./hooks/useBackgroundJobs";
import { useShowMode } from "./hooks/useShowMode";
import type {
  AppMode,
  BootStatus,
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
  | { type: "switchProject"; projectId: string; preserveMix?: boolean }
  | { type: "reloadActiveReseparation"; projectId: string }
  | { type: "startReseparation"; projectId: string; engine: SeparationEngine };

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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => window.setTimeout(r, ms));
}

export const App: React.FC = () => {
  const [bootStatus, setBootStatus] = useState<BootStatus>("booting");
  const [bootAttempt, setBootAttempt] = useState(0);
  const [appMode, setAppMode] = useState<AppMode>("studio");
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [projects, setProjects] = useState<ProjectMap[]>([]);
  const [activeProject, setActiveProject] = useState<ProjectMap | null>(null);
  const [pendingUpdatedProjectId, setPendingUpdatedProjectId] = useState<string | null>(null);
  const [showImportModal, setShowImportModal] = useState(false);
  const [pendingGuardAction, setPendingGuardAction] = useState<PendingGuardAction | null>(null);
  const [isSavingGuardAll, setIsSavingGuardAll] = useState(false);

  const [showReseparateModal, setShowReseparateModal] = useState(false);
  const [resepEngine, setResepEngine] = useState<SeparationEngine>("bs_roformer_cascade");
  const [isStartingResep, setIsStartingResep] = useState(false);

  // Playback & Mixer state
  const engineRef = useRef<MultitrackAudioEngine | null>(null);
  const [audioCtxState, setAudioCtxState] = useState<AudioContextState | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoadingAudio, setIsLoadingAudio] = useState(false);
  const [audioLoadProgress, setAudioLoadProgress] = useState<{ loaded: number; total: number } | null>(null);
  const audioLoadTokenRef = useRef(0);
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
  const clientIdRef = useRef<string>(`client_${Math.random().toString(36).slice(2, 10)}`);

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
    }, 3800);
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

  const activeProjectRef = useRef(activeProject);
  const appModeRef = useRef(appMode);
  const showModeRef = useRef(showMode);
  const projectsRef = useRef(projects);
  useEffect(() => {
    activeProjectRef.current = activeProject;
  }, [activeProject]);
  useEffect(() => {
    appModeRef.current = appMode;
  }, [appMode]);
  useEffect(() => {
    showModeRef.current = showMode;
  }, [showMode]);
  useEffect(() => {
    projectsRef.current = projects;
  }, [projects]);

  // Notify-only completion callback for background tasks
  const handleJobTerminal = useCallback(
    (finished: JobProgress) => {
      if (finished.status === "completed") {
        if (finished.kind === "reseparate") {
          bumpProjectVersion(finished.project_id);
          if (activeProjectRef.current?.project_id === finished.project_id) {
            setPendingUpdatedProjectId(finished.project_id);
          }
        }
        void fetchProjects()
          .then((all) => {
            all.forEach((p) => {
              if (!projectCacheRef.current.has(p.project_id) || p.project_id === finished.project_id) {
                projectCacheRef.current.set(p.project_id, p);
              }
            });
            setProjects(all);
          })
          .catch(() => {
            // ignore silent refresh failure
          });

        if (appModeRef.current !== "show") {
          const label = finished.title || "Música";
          showToast(
            finished.kind === "reseparate"
              ? `Instrumentos de "${label}" atualizados! Abra ou aplique quando quiser.`
              : `"${label}" está pronta para tocar!`
          );
        }
      } else if (finished.status === "failed" && appModeRef.current !== "show") {
        const label = finished.title || "Música";
        showToast(`Não foi possível concluir "${label}". Veja os detalhes no menu superior.`, true);
      }
    },
    [bumpProjectVersion, showToast]
  );

  const backgroundJobs = useBackgroundJobs(handleJobTerminal, showToast);
  const backgroundJobsRef = useRef(backgroundJobs);
  useEffect(() => {
    backgroundJobsRef.current = backgroundJobs;
  }, [backgroundJobs]);

  const fetchOrReuseProject = useCallback(async (projectId: string): Promise<ProjectMap> => {
    const cached = projectCacheRef.current.get(projectId);
    if (cached) return cached;
    const fetched = await fetchProject(projectId);
    projectCacheRef.current.set(projectId, fetched);
    return fetched;
  }, []);

  const hasDirtyDrafts = regionsDirty || cuesDirty || clickDirty || trimDirty;
  const isTransitionBusy =
    isSavingRegions ||
    isSavingCues ||
    isSavingClick ||
    isSavingTrim ||
    isSavingGuardAll ||
    isExporting ||
    isLoadingAudio;
  const isActiveProjectLocked = Boolean(
    activeProject && backgroundJobs.isProjectBusy(activeProject.project_id)
  );
  const activeSongJob = activeProject
    ? backgroundJobs.getActiveJobForProject(activeProject.project_id)
    : null;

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
      setPendingUpdatedProjectId((cur) => (cur === proj.project_id ? null : cur));
      backgroundJobsRef.current.markProjectUpdatesRead(proj.project_id);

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
        setAudioLoadProgress(null);
        return;
      }

      const myToken = ++audioLoadTokenRef.current;
      setIsLoadingAudio(true);
      setAudioLoadProgress({ loaded: 0, total: proj.tracks.length });
      try {
        await engine.loadProjectTracks(
          proj.project_id,
          proj.tracks,
          targetMix,
          cacheBust,
          (loaded, total) => {
            if (myToken === audioLoadTokenRef.current) {
              setAudioLoadProgress({ loaded, total });
            }
          },
          versionKey
        );
      } catch (err) {
        if (myToken === audioLoadTokenRef.current) {
          showToast(getFriendlyErrorMessage(err), true);
        }
      } finally {
        // Guard against an older aborted load clearing loading state for a newer request
        if (myToken === audioLoadTokenRef.current) {
          setIsLoadingAudio(false);
          setAudioLoadProgress(null);
        }
      }
    },
    [getVersionKey, showToast]
  );

  // Playback-Guard heartbeat (T1 = Option B): pauses compute-only worker phase while playing or in Show Mode
  useEffect(() => {
    const clientId = clientIdRef.current;
    const active = isPlaying || appMode === "show";
    const reason: "playing" | "show_mode" | "idle" =
      appMode === "show" ? "show_mode" : isPlaying ? "playing" : "idle";

    if (!active) {
      void sendPlaybackGuard(clientId, false, "idle");
      return;
    }

    void sendPlaybackGuard(clientId, true, reason);
    const id = window.setInterval(() => {
      void sendPlaybackGuard(clientId, true, reason);
    }, 4000);

    const onUnload = () => {
      void sendPlaybackGuard(clientId, false, "idle", true);
    };
    window.addEventListener("beforeunload", onUnload);

    return () => {
      window.clearInterval(id);
      window.removeEventListener("beforeunload", onUnload);
    };
  }, [isPlaying, appMode]);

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

  // Control-Plane Boot (zero ImportModal flash + 3 cold-start retries + async WAV decode)
  useEffect(() => {
    let alive = true;
    setBootStatus("booting");
    (async () => {
      const backoffs = [0, 500, 1000, 1500];
      let lastErr: unknown = null;
      for (const delay of backoffs) {
        if (!alive) return;
        if (delay > 0) await sleep(delay);
        try {
          await initApiBase();
          const [h, projs, jobs] = await Promise.all([
            fetchHealth(5000),
            fetchProjects(5000),
            fetchActiveJobs(5000).catch(() => [] as JobProgress[]),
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
          // Hydrate jobs BEFORE switching to ready so active edit locks appear on frame 1
          backgroundJobsRef.current.hydrateInitial(jobs);
          setBootStatus("ready");
          if (projs.length > 0) {
            void openProjectIntoStudio(projs[0]);
          }
          return;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!alive) return;
      console.error("Falha ao inicializar MaestroVS:", lastErr);
      setBootStatus("error");
    })();
    return () => {
      alive = false;
    };
  }, [bootAttempt, openProjectIntoStudio]);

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

  // Strict 1-slot sequential lookahead preload in Show Mode (skips songs mid-re-separation)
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
    if (backgroundJobs.isProjectBusy(targetItem.project_id)) return;

    let cancelled = false;
    (async () => {
      try {
        const nextProj = await fetchOrReuseProject(targetItem!.project_id);
        if (cancelled || backgroundJobsRef.current.isProjectBusy(nextProj.project_id)) return;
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
    backgroundJobs,
    fetchOrReuseProject,
    getVersionKey,
  ]);

  const handleRequestModeChange = useCallback(
    async (nextMode: AppMode) => {
      if (nextMode === appMode || isTransitionBusy) return;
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
    [appMode, isTransitionBusy, hasDirtyDrafts, enterShowModeNow, showMode, activeProject]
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

  const launchReseparationNow = useCallback(
    async (projectId: string, engine: SeparationEngine) => {
      setIsStartingResep(true);
      try {
        const target = projectsRef.current.find((p) => p.project_id === projectId);
        const res = await reseparateProject(projectId, engine);
        setShowReseparateModal(false);
        setPendingUpdatedProjectId((cur) => (cur === projectId ? null : cur));
        backgroundJobsRef.current.registerEnqueuedJob(
          res.job ?? {
            job_id: res.job_id,
            project_id: res.project_id,
            title: target?.title ?? "Música",
            kind: "reseparate",
            lane: engine === "fast_dsp" ? "fast" : "heavy",
            separation_engine: engine,
            status: "queued",
            stage: "Aguardando na fila...",
            sub_stage: "queued",
            progress: 0,
            detail: "",
            cancellable: true,
            queued_at: new Date().toISOString(),
          }
        );
        showToast(
          `Atualizando os instrumentos de "${target?.title ?? "música"}". Você pode continuar ouvindo normalmente.`
        );
      } catch (err) {
        showToast(getFriendlyErrorMessage(err), true);
      } finally {
        setIsStartingResep(false);
      }
    },
    [showToast]
  );

  const executePendingGuardAction = useCallback(
    async (action: PendingGuardAction) => {
      setPendingGuardAction(null);
      if (action.type === "enterShow") {
        await enterShowModeNow();
      } else if (action.type === "startReseparation") {
        await launchReseparationNow(action.projectId, action.engine);
      } else if (action.type === "reloadActiveReseparation") {
        try {
          const proj = await fetchProject(action.projectId);
          const explicit =
            appModeRef.current === "show"
              ? showModeRef.current.resolveMixForProject(proj, showModeRef.current.activeItem)
              : undefined;
          await openProjectIntoStudio(proj, Date.now(), appModeRef.current === "studio", explicit);
          showToast("Novos instrumentos aplicados!");
        } catch (err) {
          showToast(getFriendlyErrorMessage(err), true);
        }
      } else {
        try {
          const proj = await fetchProject(action.projectId);
          const explicit =
            appModeRef.current === "show"
              ? showModeRef.current.resolveMixForProject(proj, showModeRef.current.activeItem)
              : undefined;
          await openProjectIntoStudio(proj, Date.now(), Boolean(action.preserveMix), explicit);
        } catch (err) {
          showToast(getFriendlyErrorMessage(err), true);
        }
      }
    },
    [enterShowModeNow, launchReseparationNow, openProjectIntoStudio, showToast]
  );

  const handleOpenJobResult = useCallback(
    async (job: JobProgress) => {
      if (appMode === "show" && isPlaying) {
        showToast("Pause a música para abrir ou atualizar agora.", true);
        return;
      }
      const isSameActive = activeProject?.project_id === job.project_id;
      if (isSameActive && job.kind === "reseparate") {
        if (hasDirtyDrafts) {
          setPendingGuardAction({ type: "reloadActiveReseparation", projectId: job.project_id });
          return;
        }
        try {
          const proj = await fetchProject(job.project_id);
          const explicit =
            appMode === "show"
              ? showMode.resolveMixForProject(proj, showMode.activeItem)
              : undefined;
          await openProjectIntoStudio(proj, Date.now(), appMode === "studio", explicit);
          showToast("Novos instrumentos aplicados!");
        } catch (err) {
          showToast(getFriendlyErrorMessage(err), true);
        }
        return;
      }

      if (appMode === "studio" && hasDirtyDrafts) {
        setPendingGuardAction({ type: "switchProject", projectId: job.project_id });
        return;
      }
      if (activeProject && appMode === "studio") {
        studioMixByProjectRef.current[activeProject.project_id] = mixStatesRef.current;
      }
      try {
        const proj = await fetchProject(job.project_id);
        await openProjectIntoStudio(proj, Date.now());
      } catch (err) {
        showToast(getFriendlyErrorMessage(err), true);
      }
    },
    [appMode, isPlaying, activeProject, hasDirtyDrafts, showMode, openProjectIntoStudio, showToast]
  );

  const handleSaveAllAndProceed = useCallback(async (explicitAction?: PendingGuardAction) => {
    const action = explicitAction ?? pendingGuardAction;
    if (!activeProject || !action) return;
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

  // Hardened keyboard shortcuts (NEVER blocked by pending tasks)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return;
      if (!activeProject || showImportModal || pendingGuardAction || showReseparateModal) {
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
      if (isActiveProjectLocked) return;
      setDraftCues((prev) => prev.map((c) => (c.id === cueId ? { ...c, ...patch } : c)));
      setCuesDirty(true);
    },
    [isActiveProjectLocked]
  );

  const handleUploadFile = async (
    file: File,
    title: string,
    config: ProcessingConfig
  ): Promise<boolean> => {
    try {
      const res = await uploadSongProject(file, title, config);
      backgroundJobs.registerEnqueuedJob(
        res.job ?? {
          job_id: res.job_id,
          project_id: res.project_id,
          title,
          kind: "import",
          lane: config.separation_engine === "fast_dsp" ? "fast" : "heavy",
          separation_engine: config.separation_engine,
          status: "queued",
          stage: "Aguardando na fila...",
          sub_stage: "queued",
          progress: 0,
          detail: "",
          cancellable: true,
          queued_at: new Date().toISOString(),
        }
      );
      showToast(`"${title}" adicionada à fila de preparo!`);
      return true;
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
      return false;
    }
  };

  const handleCreateDemo = async (
    title: string,
    config: ProcessingConfig
  ): Promise<boolean> => {
    try {
      const res = await createDemoProject(title, config);
      backgroundJobs.registerEnqueuedJob(
        res.job ?? {
          job_id: res.job_id,
          project_id: res.project_id,
          title,
          kind: "demo",
          lane: "fast",
          separation_engine: config.separation_engine,
          status: "queued",
          stage: "Iniciando...",
          sub_stage: "queued",
          progress: 0,
          detail: "",
          cancellable: true,
          queued_at: new Date().toISOString(),
        }
      );
      showToast(`"${title}" adicionada à fila de preparo!`);
      return true;
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
      return false;
    }
  };

  const handleStartReseparate = async () => {
    if (!activeProject || isActiveProjectLocked) return;
    if (hasDirtyDrafts) {
      await handleSaveAllAndProceed({
        type: "startReseparation",
        projectId: activeProject.project_id,
        engine: resepEngine,
      });
      return;
    }
    await launchReseparationNow(activeProject.project_id, resepEngine);
  };

  const handleApplyQuantization = async () => {
    if (!activeProject || isActiveProjectLocked) return;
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
    if (!activeProject || isActiveProjectLocked) return;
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
    if (!activeProject || !draftClick || isActiveProjectLocked) return;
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
    if (!activeProject || isActiveProjectLocked) return;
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
    if (!activeProject || isActiveProjectLocked) return;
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

  if (bootStatus !== "ready") {
    return (
      <BootScreen
        status={bootStatus}
        onRetry={() => setBootAttempt((n) => n + 1)}
      />
    );
  }

  const jobsPopoverNode = (
    <JobsPopover
      controller={backgroundJobs}
      activeProjectId={activeProject?.project_id ?? null}
      appMode={appMode}
      isPlaying={isPlaying}
      onOpenJobResult={(j) => void handleOpenJobResult(j)}
    />
  );

  const showPendingUpdateBanner = Boolean(
    activeProject && pendingUpdatedProjectId === activeProject.project_id && !isActiveProjectLocked
  );

  return (
    <div className="studio-app">
      <TopTransportBar
        mode={appMode}
        modeSwitchDisabled={isTransitionBusy}
        onChangeMode={(m) => void handleRequestModeChange(m)}
        projects={projects}
        activeProject={activeProject}
        onSelectProject={(id) => void handleSelectProject(id)}
        onOpenImport={() => setShowImportModal(true)}
        onOpenReseparate={() => setShowReseparateModal(true)}
        onOpenExportTab={() => setInspectorTab("export")}
        isPlaying={isPlaying}
        isLoadingAudio={isLoadingAudio}
        audioLoadProgress={audioLoadProgress}
        isActiveProjectLocked={isActiveProjectLocked}
        jobsPopoverSlot={jobsPopoverNode}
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
        backgroundJobs.jobs.length > 0 ? (
          <EmptyWaitingWorkspace
            jobs={backgroundJobs.jobs}
            onCancel={(id) => void backgroundJobs.cancel(id)}
            onOpenSong={(j) => void handleOpenJobResult(j)}
            onAddAnother={() => setShowImportModal(true)}
          />
        ) : (
          <ImportModal
            health={health}
            canClose={false}
            onClose={() => setShowImportModal(false)}
            onSubmitFile={handleUploadFile}
            onSubmitDemo={handleCreateDemo}
          />
        )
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
            onMoveCue={appMode === "studio" && !isActiveProjectLocked ? handleMoveCue : undefined}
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
              busyProjectIds={backgroundJobs.busyProjectIds}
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
                  {regionsDirty && <span className="inspector-tab-dirty-dot" title="Alterações não salvas" />}
                </button>
                <button
                  id="tab-cues"
                  className={`inspector-tab ${inspectorTab === "cues" ? "active" : ""}`}
                  onClick={() => setInspectorTab("cues")}
                >
                  <Mic size={13} /> Regência
                  {cuesDirty && <span className="inspector-tab-dirty-dot" title="Alterações não salvas" />}
                </button>
                <button
                  id="tab-export"
                  className={`inspector-tab ${inspectorTab === "export" ? "active" : ""}`}
                  onClick={() => setInspectorTab("export")}
                >
                  <Download size={13} /> Click & Exportar
                  {(clickDirty || trimDirty) && (
                    <span className="inspector-tab-dirty-dot" title="Alterações não salvas" />
                  )}
                </button>
              </div>

              {isActiveProjectLocked && (
                <div className="project-lock-banner">
                  <div style={{ fontSize: 12, lineHeight: 1.4 }}>
                    Instrumentos desta música sendo atualizados (
                    {Math.round(activeSongJob?.progress ?? 0)}%). Você pode ouvir normalmente; as
                    edições ficam pausadas até concluir.
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => backgroundJobs.setIsOpen(true)}
                    >
                      Ver andamento
                    </button>
                    {activeSongJob && activeSongJob.cancellable !== false && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void backgroundJobs.cancel(activeSongJob.job_id)}
                      >
                        Cancelar
                      </button>
                    )}
                  </div>
                </div>
              )}

              {showPendingUpdateBanner && (
                <div className="project-update-banner">
                  <span>Novos instrumentos prontos para esta música.</span>
                  <button
                    type="button"
                    className="btn btn-emerald btn-sm"
                    onClick={() =>
                      void handleOpenJobResult({
                        job_id: "apply_update",
                        project_id: activeProject!.project_id,
                        kind: "reseparate",
                        status: "completed",
                        stage: "Concluído",
                        progress: 100,
                        detail: "",
                      })
                    }
                  >
                    <RefreshCw size={12} /> Aplicar novos instrumentos
                  </button>
                </div>
              )}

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
                    readOnly={isActiveProjectLocked}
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
                    readOnly={isActiveProjectLocked}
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
                    readOnly={isActiveProjectLocked}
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

      {showImportModal && (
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
            <h2 style={{ fontSize: 16, fontWeight: 700 }}>Refazer separação</h2>
            <p style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
              Refaz a separação de <strong>{activeProject.title}</strong> a partir do áudio original,
              preservando todas as partes, avisos de regência, click e volumes ajustados. O áudio
              continua tocando normalmente enquanto atualiza.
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
                Há alterações não salvas nesta música. Você pode salvar tudo e iniciar em seguida.
              </p>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                className="btn btn-secondary"
                onClick={() => setShowReseparateModal(false)}
                disabled={isStartingResep || isSavingGuardAll}
              >
                Cancelar
              </button>
              <button
                id="btn-confirm-reseparate"
                className="btn btn-primary"
                onClick={() => void handleStartReseparate()}
                disabled={isActiveProjectLocked || isStartingResep || isSavingGuardAll}
              >
                {isSavingGuardAll
                  ? "Salvando..."
                  : isStartingResep
                    ? "Iniciando..."
                    : hasDirtyDrafts
                      ? "Salvar alterações e iniciar"
                      : "Iniciar separação"}
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div className={`toast-banner ${toast.error ? "error" : ""}`}>
          <span>{toast.msg}</span>
        </div>
      )}
    </div>
  );
};
