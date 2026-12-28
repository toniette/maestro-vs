import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download, Layers, Mic, RefreshCw, VolumeX } from "lucide-react";
import {
  createDemoProject,
  exportMultitrack,
  fetchActiveJobs,
  fetchHealth,
  fetchProject,
  fetchProjects,
  fetchVoiceClipManifest,
  importMultitrackFiles,
  importMultitrackLocal,
  initApiBase,
  previewVoiceCue,
  reseparateProject,
  sendPlaybackGuard,
  setRegenciaSource,
  trackWavUrl,
  updateClick,
  updateRegions,
  updateTrim,
  uploadSongProject,
  voiceClipUrl,
  type VoiceClipMeta,
} from "./api";
import { MultitrackAudioEngine } from "./audio/MultitrackAudioEngine";
import {
  buildRegenciaSchedule,
  composeRegenciaPeaks,
  COUNT_WORDS_PT,
} from "./audio/regenciaScheduler";
import { beatsBeforeBar1ToBarBeat, regionsTimingEqual } from "./utils/timelineGrid";
import { buildFallbackAnchors, origSampleToQuantSec } from "./utils/trimCoords";
import { BootScreen, EmptyWaitingWorkspace } from "./components/BootScreen";
import { CueInspector, type CueEditMeta } from "./components/CueInspector";
import { ExportInspector } from "./components/ExportInspector";
import { ImportModal } from "./components/ImportModal";
import { JobsPopover } from "./components/JobsPopover";
import { RegionInspector } from "./components/RegionInspector";
import { ShowSetlistPanel } from "./components/ShowSetlistPanel";
import { TimelineWorkspace } from "./components/TimelineWorkspace";
import { TopTransportBar } from "./components/TopTransportBar";
import { useBackgroundJobs } from "./hooks/useBackgroundJobs";
import { useRegenciaAutoSave } from "./hooks/useRegenciaAutoSave";
import { useShowMode } from "./hooks/useShowMode";
import {
  cloneStudioValue,
  recomputeCuesForRegions,
  studioValuesEqual,
  useStudioHistory,
  type StudioHistoryState,
} from "./hooks/useStudioHistory";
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
  ShowPlan,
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
  extra_head_beats: 0,
};

function normalizeTrimSettings(t?: TrimSettings | null): TrimSettings {
  if (!t) return DEFAULT_TRIM_OFF;
  return {
    enabled: Boolean(t.enabled),
    mode: t.mode === "manual" ? "manual" : "auto",
    start_sample: Math.max(0, Math.round(t.start_sample ?? 0)),
    end_sample: t.end_sample ?? null,
    tail_fade_out_ms: Math.max(0, Math.round(t.tail_fade_out_ms ?? 0)),
    extra_head_beats: Math.max(0, Math.round(t.extra_head_beats ?? 0)),
  };
}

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
      muted: Boolean(tr.muted),
      solo: false,
    };
  });
  return map;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => window.setTimeout(r, ms));
}

function isTextEditableElement(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = ((el as HTMLInputElement).type || "text").toLowerCase();
    return (
      type === "text" ||
      type === "search" ||
      type === "number" ||
      type === "email" ||
      type === "url" ||
      type === "tel" ||
      type === "password"
    );
  }
  return false;
}

function extractSoloMap(mix: Record<string, TrackMixState>): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(mix)) {
    if (v.solo) out[k] = true;
  }
  return out;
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
  const [showResetCuesConfirmModal, setShowResetCuesConfirmModal] = useState(false);
  const resetCancelBtnRef = useRef<HTMLButtonElement | null>(null);

  // Playback & Mixer state
  const engineRef = useRef<MultitrackAudioEngine | null>(null);
  const [audioEngine, setAudioEngine] = useState<MultitrackAudioEngine | null>(null);
  const [audioCtxState, setAudioCtxState] = useState<AudioContextState | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoadingAudio, setIsLoadingAudio] = useState(false);
  const [audioLoadProgress, setAudioLoadProgress] = useState<{ loaded: number; total: number } | null>(null);
  const audioLoadTokenRef = useRef(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [masterVolume, setMasterVolume] = useState(0.9);
  const masterVolumeRef = useRef(0.9);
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
  const regionsTimingDirty = useMemo(
    () => Boolean(activeProject && !regionsTimingEqual(draftRegions, activeProject.regions)),
    [draftRegions, activeProject]
  );
  const regionsTimingDirtyRef = useRef(false);
  regionsTimingDirtyRef.current = regionsTimingDirty;
  const [draftCues, setDraftCues] = useState<CueEvent[]>([]);
  const [draftRegencia, setDraftRegencia] = useState<RegenciaSettings | null>(null);
  const [draftClick, setDraftClick] = useState<ClickSettings | null>(null);
  const [clickDirty, setClickDirty] = useState(false);
  const [draftTrim, setDraftTrim] = useState<TrimSettings>(DEFAULT_TRIM_OFF);
  const [trimDirty, setTrimDirty] = useState(false);

  const draftRegionsRef = useRef<TempoRegion[]>([]);
  const regionsDirtyRef = useRef(false);
  const draftCuesRef = useRef<CueEvent[]>([]);
  const draftRegenciaRef = useRef<RegenciaSettings | null>(null);
  const regenciaClipMetaRef = useRef<Map<string, VoiceClipMeta>>(new Map());
  const regenciaSparseReadyRef = useRef(false);
  const [clipMetaVersion, setClipMetaVersion] = useState(0);
  const [regenciaSparseReady, setRegenciaSparseReady] = useState(false);
  const [dragCuePreview, setDragCuePreview] = useState<{
    cueId: string;
    event_bar: number;
    event_beat: number;
    time_quant: number;
    speak_time_quant: number;
  } | null>(null);
  regenciaSparseReadyRef.current = regenciaSparseReady;
  const draftClickRef = useRef<ClickSettings | null>(null);
  const clickDirtyRef = useRef(false);
  const draftTrimRef = useRef<TrimSettings>(DEFAULT_TRIM_OFF);
  const trimDirtyRef = useRef(false);

  draftRegionsRef.current = draftRegions;
  regionsDirtyRef.current = regionsDirty;
  draftCuesRef.current = draftCues;
  draftRegenciaRef.current = draftRegencia;
  draftClickRef.current = draftClick;
  clickDirtyRef.current = clickDirty;
  draftTrimRef.current = draftTrim;
  trimDirtyRef.current = trimDirty;
  masterVolumeRef.current = masterVolume;

  const [isSavingRegions, setIsSavingRegions] = useState(false);
  const [isSavingClick, setIsSavingClick] = useState(false);
  const [isSavingTrim, setIsSavingTrim] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [lastExport, setLastExport] = useState<ExportResponse | null>(null);
  const [toast, setToast] = useState<{ id: number; msg: string; error?: boolean } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string, error = false) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    const id = Date.now() + Math.random();
    setToast({ id, msg, error });
    toastTimerRef.current = window.setTimeout(() => {
      setToast((cur) => (cur?.id === id ? null : cur));
      toastTimerRef.current = null;
    }, 3400);
  }, []);

  const showMode = useShowMode(projects, showToast);
  const studioHistory = useStudioHistory(activeProject?.project_id ?? null);
  const studioHistoryRef = useRef(studioHistory);
  studioHistoryRef.current = studioHistory;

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

  const applyGeometryReload = useCallback(
    async (updated: ProjectMap, prevProject: ProjectMap) => {
      projectCacheRef.current.set(updated.project_id, updated);
      setActiveProject(updated);
      setDraftCues(updated.cues);
      setDraftRegencia(updated.config.regencia);
      // Preserve unsaved drafts on other tabs, selection, and mixStates!
      if (!regionsDirtyRef.current) {
        setDraftRegions(updated.regions);
      }
      if (!clickDirtyRef.current) {
        setDraftClick(updated.config.click);
      }
      if (!trimDirtyRef.current) {
        setDraftTrim(normalizeTrimSettings(updated.config.trim));
      }

      const engine = engineRef.current;
      if (!engine) return;

      const wasPlaying = engine.getPlaying();
      const prevPos = engine.getCurrentTime();
      const deltaLeadInSec = updated.count_in_duration_sec - prevProject.count_in_duration_sec;
      const nextPos = Math.max(0, Math.min(updated.total_duration_sec, prevPos + deltaLeadInSec));
      const versionKey = getVersionKey(updated.project_id);

      const myToken = ++audioLoadTokenRef.current;
      setIsLoadingAudio(true);
      setAudioLoadProgress({ loaded: 0, total: updated.tracks.length });
      try {
        await engine.loadProjectTracks(
          updated.project_id,
          updated.tracks,
          mixStatesRef.current,
          Date.now(),
          (loaded, total) => {
            if (myToken === audioLoadTokenRef.current) {
              setAudioLoadProgress({ loaded, total });
            }
          },
          versionKey
        );
        if (myToken === audioLoadTokenRef.current) {
          engine.seek(nextPos);
          if (wasPlaying) {
            void engine.play(nextPos);
          }
          showToast("Pré-contagem ajustada — faixas realinhadas");
        }
      } catch (err) {
        if (myToken === audioLoadTokenRef.current) {
          showToast(getFriendlyErrorMessage(err), true);
        }
      } finally {
        if (myToken === audioLoadTokenRef.current) {
          setIsLoadingAudio(false);
          setAudioLoadProgress(null);
        }
      }
    },
    [getVersionKey, showToast]
  );

  const regenciaAutoSave = useRegenciaAutoSave({
    getActiveProjectId: () => activeProjectRef.current?.project_id ?? null,
    getCommittedProject: (projectId) =>
      projectCacheRef.current.get(projectId) ??
      (activeProjectRef.current?.project_id === projectId ? activeProjectRef.current : null),
    shouldDeferWav: () => regenciaSparseReadyRef.current,
    onProjectMetadataReceived: (updated) => {
      const nextVer = bumpProjectVersion(updated.project_id);
      void nextVer;
      projectCacheRef.current.set(updated.project_id, updated);
      setProjects((prev) => prev.map((p) => (p.project_id === updated.project_id ? updated : p)));
    },
    onCommitNonGeometry: async (updated, _prev, kind) => {
      setActiveProject(updated);
      setDraftCues(updated.cues);
      setDraftRegencia(updated.config.regencia);
      if (kind === "update" && regenciaSparseReadyRef.current) {
        return;
      }
      const versionKey = getVersionKey(updated.project_id);
      await engineRef.current?.hotSwapTrack(updated.project_id, "regencia", Date.now(), versionKey);
      if (kind === "reset") {
        setSelectedCueId(updated.cues[0]?.id ?? null);
      }
    },
    onCommitGeometry: async (updated, prev, kind) => {
      await applyGeometryReload(updated, prev);
      if (kind === "reset") {
        setSelectedCueId(updated.cues[0]?.id ?? null);
      }
    },
  });
  const regenciaAutoSaveRef = useRef(regenciaAutoSave);
  regenciaAutoSaveRef.current = regenciaAutoSave;

  const hasDirtyDrafts =
    regionsDirty || clickDirty || trimDirty || regenciaAutoSave.status === "error";
  // Do NOT block Undo/Redo while only regência background auto-save is in flight
  const isTransitionBusy =
    isSavingRegions ||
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

  useEffect(() => {
    if (showResetCuesConfirmModal) {
      window.setTimeout(() => resetCancelBtnRef.current?.focus(), 0);
    }
  }, [showResetCuesConfirmModal]);

  const openProjectIntoStudio = useCallback(
    async (
      proj: ProjectMap,
      cacheBust = Date.now(),
      preserveMix = false,
      explicitMix?: Record<string, TrackMixState>
    ) => {
      const prevProjId = activeProjectRef.current?.project_id ?? null;
      if (prevProjId && prevProjId !== proj.project_id) {
        studioHistoryRef.current.clearScope(prevProjId);
        regenciaAutoSaveRef.current.cancelPending(prevProjId);
      }
      projectCacheRef.current.set(proj.project_id, proj);
      setActiveProject(proj);
      setDraftRegions(proj.regions);
      setRegionsDirty(false);
      setDraftCues(proj.cues);
      setDraftRegencia(proj.config.regencia);
      setDraftClick(proj.config.click);
      setClickDirty(false);
      setDraftTrim(normalizeTrimSettings(proj.config.trim));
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

      const origSourceMode = proj.has_original_regencia
        ? (proj.active_regencia_source ?? "original")
        : "generated";
      engine.setRegenciaSourceMode(origSourceMode);
      engine.setRegenciaOriginalBuffer(null);
      if (proj.has_original_regencia) {
        void (async () => {
          try {
            const res = await fetch(trackWavUrl(proj.project_id, "regencia_original", cacheBust));
            if (!res.ok) return;
            const buf = await engine.decodeAudioBytes(await res.arrayBuffer());
            if (activeProjectRef.current?.project_id === proj.project_id) {
              engine.setRegenciaOriginalBuffer(buf);
            }
          } catch {
            // fallback gracefully to generated regencia
          }
        })();
      }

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
    setAudioEngine(audioEngine);
    return () => {
      setAudioEngine(null);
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
        const flushedOk = await regenciaAutoSaveRef.current.flush();
        if (!flushedOk || hasDirtyDrafts) {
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
      if (appMode === "studio") {
        const flushedOk = await regenciaAutoSaveRef.current.flush();
        if (!flushedOk || hasDirtyDrafts) {
          setPendingGuardAction({ type: "switchProject", projectId: id });
          return;
        }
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
          studioHistoryRef.current.clearScope(action.projectId);
          regenciaAutoSaveRef.current.cancelPending(action.projectId);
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
        const flushedOk = await regenciaAutoSaveRef.current.flush();
        if (!flushedOk || hasDirtyDrafts) {
          setPendingGuardAction({ type: "reloadActiveReseparation", projectId: job.project_id });
          return;
        }
        try {
          studioHistoryRef.current.clearScope(job.project_id);
          regenciaAutoSaveRef.current.cancelPending(job.project_id);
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

      if (appMode === "studio") {
        const flushedOk = await regenciaAutoSaveRef.current.flush();
        if (!flushedOk || hasDirtyDrafts) {
          setPendingGuardAction({ type: "switchProject", projectId: job.project_id });
          return;
        }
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
      const flushedOk = await regenciaAutoSaveRef.current.flush();
      if (!flushedOk && regenciaAutoSaveRef.current.status === "error") {
        regenciaAutoSaveRef.current.retry();
        const retryOk = await regenciaAutoSaveRef.current.flush();
        if (!retryOk) {
          showToast("Não foi possível salvar a regência antes de continuar.", true);
          return;
        }
      }
      let current = projectCacheRef.current.get(activeProject.project_id) ?? activeProject;
      // Strict sequential order: trim -> regions -> click (cues already flushed)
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
      projectCacheRef.current.set(current.project_id, current);
      setActiveProject(current);
      setProjects((prev) => prev.map((p) => (p.project_id === current.project_id ? current : p)));
      setDraftRegions(current.regions);
      setDraftCues(current.cues);
      setDraftClick(current.config.click);
      setDraftRegencia(current.config.regencia);
      setDraftTrim(normalizeTrimSettings(current.config.trim));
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
    bumpProjectVersion,
    executePendingGuardAction,
    showToast,
  ]);

  const handleDiscardAndProceed = useCallback(async () => {
    if (!pendingGuardAction || !activeProject) return;
    const action = pendingGuardAction;
    regenciaAutoSaveRef.current.cancelPending(activeProject.project_id);
    setDraftRegions(activeProject.regions);
    setRegionsDirty(false);
    setDraftCues(activeProject.cues);
    setDraftRegencia(activeProject.config.regencia);
    setDraftClick(activeProject.config.click);
    setClickDirty(false);
    setDraftTrim(normalizeTrimSettings(activeProject.config.trim));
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
      const beatsPerBar = Math.max(1, firstReg?.time_signature_num ?? 4);
      const beatDur = firstReg ? 60 / Math.max(30, firstReg.target_bpm) : 0.5;
      const bar1Sec = activeProject.count_in_duration_sec;
      const beatsBeforeBar1 = Math.max(1, Math.ceil((bar1Sec - currentTime) / Math.max(1e-4, beatDur)));
      const { bar, beat } = beatsBeforeBar1ToBarBeat(beatsBeforeBar1, beatsPerBar);
      return { bar, beat, isCountIn: true };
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

  const applyRestoredStudioState = useCallback(
    (state: StudioHistoryState, actionVerb: "Desfeito" | "Refeito", label: string) => {
      const proj = activeProjectRef.current;
      if (!proj) return;
      if (state.domain === "regencia") {
        const projected = recomputeCuesForRegions(state.cues, proj.regions);
        const nextReg = cloneStudioValue(state.regencia);
        setDraftCues(projected);
        setDraftRegencia(nextReg);
        regenciaAutoSaveRef.current.scheduleSave(proj.project_id, projected, nextReg, 0);
        showToast(`${actionVerb}: ${label}`);
      } else if (state.domain === "regions") {
        const nextRegs = cloneStudioValue(state.regions);
        const dirty = !studioValuesEqual(nextRegs, proj.regions);
        setDraftRegions(nextRegs);
        setRegionsDirty(dirty);
        if (dirty) {
          showToast(`${actionVerb} no rascunho — clique em Aplicar para atualizar o áudio`);
        } else {
          showToast(`${actionVerb}: ${label}`);
        }
      } else if (state.domain === "click") {
        const nextClick = cloneStudioValue(state.click);
        const dirty = !studioValuesEqual(nextClick, proj.config.click);
        setDraftClick(nextClick);
        setClickDirty(dirty);
        if (dirty) {
          showToast(`${actionVerb} no rascunho — clique em Aplicar para atualizar o áudio`);
        } else {
          showToast(`${actionVerb}: ${label}`);
        }
      } else if (state.domain === "trim") {
        const nextTrim = cloneStudioValue(state.trim);
        const dirty = !studioValuesEqual(nextTrim, proj.config.trim ?? DEFAULT_TRIM_OFF);
        setDraftTrim(nextTrim);
        setTrimDirty(dirty);
        if (dirty) {
          showToast(`${actionVerb} no rascunho — clique em Aplicar para atualizar o áudio`);
        } else {
          showToast(`${actionVerb}: ${label}`);
        }
      } else if (state.domain === "mix") {
        const nextMix = cloneStudioValue(state.mixStates);
        mixStatesRef.current = nextMix;
        setMixStates(nextMix);
        studioMixByProjectRef.current[proj.project_id] = nextMix;
        engineRef.current?.setMixStates(nextMix);
        masterVolumeRef.current = state.masterVolume;
        setMasterVolume(state.masterVolume);
        engineRef.current?.setMasterVolume(state.masterVolume);
        showToast(`${actionVerb}: ${label}`);
      }
    },
    [showToast]
  );

  const applyRestoredShowSnapshot = useCallback(
    (snap: { plan: ShowPlan; soloMap: Record<string, boolean>; masterVolume: number }, verb: "Desfeito" | "Refeito", label: string) => {
      // Live-Guard: never call engine.stop() during Show Mode Undo/Redo
      showModeRef.current.restoreShowSnapshot(snap);
      masterVolumeRef.current = snap.masterVolume;
      setMasterVolume(snap.masterVolume);
      engineRef.current?.setMasterVolume(snap.masterVolume);
      const proj = activeProjectRef.current;
      if (proj) {
        const curItemId = showModeRef.current.activeItemId;
        const matchedItem =
          curItemId
            ? (snap.plan.items.find((it) => it.id === curItemId && it.type === "song") as
                | ShowSongItem
                | undefined) ?? null
            : null;
        const baseMix: Record<string, TrackMixState> = {};
        for (const tr of proj.tracks) {
          const def = snap.plan.default_mix[tr.id] ?? {
            volume: tr.default_volume,
            pan: tr.default_pan,
            muted: tr.muted ?? false,
          };
          const ov = matchedItem?.mix_overrides?.[tr.id];
          baseMix[tr.id] = {
            volume: ov?.volume ?? def.volume,
            pan: ov?.pan ?? def.pan,
            muted: ov?.muted ?? def.muted,
            solo: Boolean(snap.soloMap[tr.id]),
          };
        }
        mixStatesRef.current = baseMix;
        setMixStates(baseMix);
        engineRef.current?.setMixStates(baseMix);
      }
      showToast(`${verb}: ${label}`);
    },
    [showToast]
  );

  const handleGlobalUndo = useCallback(() => {
    if (appModeRef.current === "show") {
      const canceled = showModeRef.current.cancelShowGesture();
      if (canceled) {
        applyRestoredShowSnapshot(canceled, "Desfeito", "Ajuste em andamento");
        return;
      }
      const entry = showModeRef.current.undoShow();
      if (!entry) return;
      applyRestoredShowSnapshot(entry.before, "Desfeito", entry.label);
      return;
    }

    const hist = studioHistoryRef.current;
    const canceled = hist.cancelGesture();
    if (canceled && canceled.domain === "mix") {
      applyRestoredStudioState(canceled, "Desfeito", "Ajuste de mix");
      return;
    }

    if (isActiveProjectLocked || isTransitionBusy) {
      // Allow pure local mix undo even while project audio is updating/re-separating
      const entry = hist.undo();
      if (!entry) return;
      if (entry.before.domain === "mix") {
        applyRestoredStudioState(entry.before, "Desfeito", entry.label);
        return;
      }
      // Put project-mutating entry back by redoing without applying
      hist.redo();
      showToast("Aguarde a operação atual concluir para desfazer edições da música.", true);
      return;
    }

    const entry = hist.undo();
    if (!entry) return;
    applyRestoredStudioState(entry.before, "Desfeito", entry.label);
  }, [applyRestoredShowSnapshot, applyRestoredStudioState, isActiveProjectLocked, isTransitionBusy, showToast]);

  const handleGlobalRedo = useCallback(() => {
    if (appModeRef.current === "show") {
      const entry = showModeRef.current.redoShow();
      if (!entry) return;
      applyRestoredShowSnapshot(entry.after, "Refeito", entry.label);
      return;
    }

    const hist = studioHistoryRef.current;
    if (isActiveProjectLocked || isTransitionBusy) {
      const entry = hist.redo();
      if (!entry) return;
      if (entry.after.domain === "mix") {
        applyRestoredStudioState(entry.after, "Refeito", entry.label);
        return;
      }
      hist.undo();
      showToast("Aguarde a operação atual concluir para refazer edições da música.", true);
      return;
    }

    const entry = hist.redo();
    if (!entry) return;
    applyRestoredStudioState(entry.after, "Refeito", entry.label);
  }, [applyRestoredShowSnapshot, applyRestoredStudioState, isActiveProjectLocked, isTransitionBusy, showToast]);

  // Hardened keyboard shortcuts (Space, Show navigation, global Ctrl/Cmd+Z, Ctrl+Shift+Z, Ctrl+Y)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return;
      if (
        !activeProject ||
        showImportModal ||
        pendingGuardAction ||
        showReseparateModal ||
        showResetCuesConfirmModal
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      const isTextEditable = isTextEditableElement(target);
      const isFormSelect = tag === "SELECT";

      const key = e.key.toLowerCase();
      const mod = e.ctrlKey || e.metaKey;
      if (mod && !e.altKey && (key === "z" || (key === "y" && e.ctrlKey && !e.metaKey && !e.shiftKey))) {
        if (isTextEditable) return;
        e.preventDefault();
        if (key === "y" || e.shiftKey) {
          handleGlobalRedo();
        } else {
          handleGlobalUndo();
        }
        return;
      }

      if (e.code === "Space") {
        if (isTextEditable || isFormSelect || tag === "BUTTON") return;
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

      if (appMode === "show" && !isTextEditable && !isFormSelect) {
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
    showResetCuesConfirmModal,
    handlePrevShowSong,
    handleNextShowSong,
    handleGlobalUndo,
    handleGlobalRedo,
  ]);

  const overrideTrackIds = useMemo(() => {
    if (appMode !== "show" || !showMode.activeItem) return undefined;
    const keys = Object.keys(showMode.activeItem.mix_overrides || {});
    return keys.length > 0 ? new Set(keys) : undefined;
  }, [appMode, showMode.activeItem]);

  const handleChangeMix = useCallback(
    (trackId: string, patch: Partial<TrackMixState>) => {
      const trName =
        activeProject?.tracks.find((t) => t.id === trackId)?.name ?? trackId;
      if (appMode === "show" && activeProject) {
        const nextMix = showMode.applyShowMixChange(trackId, patch, activeProject, {
          skipHistory: showGestureActiveRef.current,
          currentSoloMap: extractSoloMap(mixStatesRef.current),
          masterVolume: masterVolumeRef.current,
        });
        mixStatesRef.current = nextMix;
        setMixStates(nextMix);
        engineRef.current?.setMixStates(nextMix);
        return;
      }
      const beforeMix = mixStatesRef.current;
      const beforeMaster = masterVolumeRef.current;
      const next: Record<string, TrackMixState> = {
        ...beforeMix,
        [trackId]: {
          ...(beforeMix[trackId] ?? { volume: 0.85, pan: 0, muted: false, solo: false }),
          ...patch,
        },
      };
      mixStatesRef.current = next;
      setMixStates(next);
      if (activeProject) {
        studioMixByProjectRef.current[activeProject.project_id] = next;
      }
      engineRef.current?.setMixStates(next);

      if (!studioHistoryRef.current.hasActiveGesture()) {
        if (patch.muted !== undefined || patch.solo !== undefined) {
          studioHistoryRef.current.pushMix(
            patch.muted !== undefined ? `Alternar mute (${trName})` : `Alternar solo (${trName})`,
            { mixStates: beforeMix, masterVolume: beforeMaster },
            { mixStates: next, masterVolume: beforeMaster }
          );
        } else {
          const field = patch.volume !== undefined ? "volume" : "pan";
          studioHistoryRef.current.recordMixCoalesced(
            `mix:${trackId}:${field}`,
            patch.volume !== undefined ? `Ajustar volume (${trName})` : `Ajustar balanço (${trName})`,
            { mixStates: beforeMix, masterVolume: beforeMaster },
            { mixStates: next, masterVolume: beforeMaster }
          );
        }
      }
    },
    [appMode, activeProject, showMode]
  );

  const showGestureActiveRef = useRef(false);

  const handleMixGestureStart = useCallback(
    (key: string) => {
      if (appModeRef.current === "show") {
        showGestureActiveRef.current = true;
        showModeRef.current.beginShowGesture(
          key,
          extractSoloMap(mixStatesRef.current),
          masterVolumeRef.current
        );
      } else {
        studioHistoryRef.current.beginMixGesture(key, {
          mixStates: mixStatesRef.current,
          masterVolume: masterVolumeRef.current,
        });
      }
    },
    []
  );

  const handleMixGestureEnd = useCallback((key: string, label: string) => {
    if (appModeRef.current === "show") {
      showGestureActiveRef.current = false;
      showModeRef.current.commitShowGesture(
        key,
        label,
        extractSoloMap(mixStatesRef.current),
        masterVolumeRef.current
      );
    } else {
      studioHistoryRef.current.commitMixGesture(key, label, {
        mixStates: mixStatesRef.current,
        masterVolume: masterVolumeRef.current,
      });
    }
  }, []);

  const handleMasterGestureStart = useCallback(() => {
    if (appModeRef.current === "show") {
      showGestureActiveRef.current = true;
      showModeRef.current.beginShowGesture(
        "masterVolume",
        extractSoloMap(mixStatesRef.current),
        masterVolumeRef.current
      );
    } else {
      studioHistoryRef.current.beginMixGesture("masterVolume", {
        mixStates: mixStatesRef.current,
        masterVolume: masterVolumeRef.current,
      });
    }
  }, []);

  const handleMasterGestureEnd = useCallback(() => {
    if (appModeRef.current === "show") {
      showGestureActiveRef.current = false;
      showModeRef.current.commitShowGesture(
        "masterVolume",
        "Ajustar volume geral",
        extractSoloMap(mixStatesRef.current),
        masterVolumeRef.current
      );
    } else {
      studioHistoryRef.current.commitMixGesture("masterVolume", "Ajustar volume geral", {
        mixStates: mixStatesRef.current,
        masterVolume: masterVolumeRef.current,
      });
    }
  }, []);

  const handleMasterVolumeChange = useCallback((v: number) => {
    const beforeMaster = masterVolumeRef.current;
    masterVolumeRef.current = v;
    setMasterVolume(v);
    engineRef.current?.setMasterVolume(v);
    if (appModeRef.current === "show") {
      if (!showGestureActiveRef.current) {
        showModeRef.current.recordShowMasterVolume(
          beforeMaster,
          v,
          extractSoloMap(mixStatesRef.current)
        );
      }
    } else if (!studioHistoryRef.current.hasActiveGesture()) {
      studioHistoryRef.current.recordMixCoalesced(
        "mix:masterVolume",
        "Ajustar volume geral",
        { mixStates: mixStatesRef.current, masterVolume: beforeMaster },
        { mixStates: mixStatesRef.current, masterVolume: v }
      );
    }
  }, []);

  const handleApplyStageSplit = () => {
    if (!activeProject) return;
    const beforeMix = mixStatesRef.current;
    const next: Record<string, TrackMixState> = { ...beforeMix };
    activeProject.tracks.forEach((tr) => {
      const cur = next[tr.id] ?? { volume: tr.default_volume, pan: 0, muted: false, solo: false };
      next[tr.id] = { ...cur, pan: tr.category === "guide" ? -1.0 : 1.0 };
    });
    mixStatesRef.current = next;
    setMixStates(next);
    engineRef.current?.setMixStates(next);
    if (appMode === "show") {
      showMode.applyShowPresetAllTracks(next, activeProject, "Aplicar saída de palco E/D", masterVolumeRef.current);
    } else {
      studioMixByProjectRef.current[activeProject.project_id] = next;
      studioHistoryRef.current.pushMix(
        "Aplicar saída de palco E/D",
        { mixStates: beforeMix, masterVolume: masterVolumeRef.current },
        { mixStates: next, masterVolume: masterVolumeRef.current }
      );
    }
    showToast("Saída de palco aplicada: Click e Regência à esquerda, faixas à direita.");
  };

  const handleResetStereoPan = () => {
    if (!activeProject) return;
    const beforeMix = mixStatesRef.current;
    const next: Record<string, TrackMixState> = { ...beforeMix };
    activeProject.tracks.forEach((tr) => {
      const cur = next[tr.id] ?? { volume: tr.default_volume, pan: 0, muted: false, solo: false };
      next[tr.id] = { ...cur, pan: 0.0 };
    });
    mixStatesRef.current = next;
    setMixStates(next);
    engineRef.current?.setMixStates(next);
    if (appMode === "show") {
      showMode.applyShowPresetAllTracks(next, activeProject, "Centralizar balanço", masterVolumeRef.current);
    } else {
      studioMixByProjectRef.current[activeProject.project_id] = next;
      studioHistoryRef.current.pushMix(
        "Centralizar balanço",
        { mixStates: beforeMix, masterVolume: masterVolumeRef.current },
        { mixStates: next, masterVolume: masterVolumeRef.current }
      );
    }
    showToast("Saída centralizada em estéreo padrão.");
  };

  const handleDiscardRegions = useCallback(() => {
    if (!activeProject) return;
    setDraftRegions(activeProject.regions);
    setRegionsDirty(false);
    showToast("Alterações de regiões descartadas.");
  }, [activeProject, showToast]);

  const handleMoveCue = useCallback(
    (
      cueId: string,
      patch: Pick<CueEvent, "event_bar" | "event_beat" | "time_quant" | "speak_time_quant">
    ) => {
      if (!activeProject || isActiveProjectLocked || regionsTimingDirtyRef.current || !draftRegenciaRef.current) return;
      const beforeCues = draftCuesRef.current;
      const regSettings = draftRegenciaRef.current;
      const nextCues = beforeCues.map((c) => (c.id === cueId ? { ...c, ...patch } : c));
      studioHistoryRef.current.pushRegencia(
        "Mover aviso",
        { cues: beforeCues, regencia: regSettings },
        { cues: nextCues, regencia: regSettings }
      );
      setDraftCues(nextCues);
      regenciaAutoSaveRef.current.scheduleSave(
        activeProject.project_id,
        nextCues,
        regSettings,
        regenciaSparseReadyRef.current ? 250 : 0
      );
    },
    [activeProject, isActiveProjectLocked]
  );

  const handleChangeCues = useCallback(
    (nextCues: CueEvent[], meta: CueEditMeta) => {
      if (!activeProject || isActiveProjectLocked || regionsTimingDirtyRef.current || !draftRegenciaRef.current) return;
      const beforeCues = draftCuesRef.current;
      const regSettings = draftRegenciaRef.current;
      if (meta.bucketKey) {
        studioHistoryRef.current.recordRegenciaCoalesced(
          meta.bucketKey,
          meta.label,
          { cues: beforeCues, regencia: regSettings },
          { cues: nextCues, regencia: regSettings }
        );
      } else {
        studioHistoryRef.current.pushRegencia(
          meta.label,
          { cues: beforeCues, regencia: regSettings },
          { cues: nextCues, regencia: regSettings }
        );
      }
      setDraftCues(nextCues);
      regenciaAutoSaveRef.current.scheduleSave(
        activeProject.project_id,
        nextCues,
        regSettings,
        meta.debounceMs
      );
    },
    [activeProject, isActiveProjectLocked]
  );

  const handleChangeRegenciaSettings = useCallback(
    (nextReg: RegenciaSettings, meta: CueEditMeta) => {
      if (!activeProject || isActiveProjectLocked || regionsTimingDirtyRef.current || !draftRegenciaRef.current) return;
      const beforeReg = draftRegenciaRef.current;
      const cuesNow = draftCuesRef.current;
      if (meta.bucketKey) {
        studioHistoryRef.current.recordRegenciaCoalesced(
          meta.bucketKey,
          meta.label,
          { cues: cuesNow, regencia: beforeReg },
          { cues: cuesNow, regencia: nextReg }
        );
      } else {
        studioHistoryRef.current.pushRegencia(
          meta.label,
          { cues: cuesNow, regencia: beforeReg },
          { cues: cuesNow, regencia: nextReg }
        );
      }
      setDraftRegencia(nextReg);
      regenciaAutoSaveRef.current.scheduleSave(
        activeProject.project_id,
        cuesNow,
        nextReg,
        meta.debounceMs
      );
    },
    [activeProject, isActiveProjectLocked]
  );

  const handleConfirmResetCues = useCallback(async () => {
    setShowResetCuesConfirmModal(false);
    if (!activeProject || isActiveProjectLocked || regionsTimingDirtyRef.current || !draftRegenciaRef.current) return;
    const beforeCues = cloneStudioValue(draftCuesRef.current);
    const beforeReg = cloneStudioValue(draftRegenciaRef.current);
    const updated = await regenciaAutoSaveRef.current.resetCues(activeProject.project_id, beforeReg);
    if (updated) {
      studioHistoryRef.current.pushRegencia(
        "Restaurar avisos automáticos",
        { cues: beforeCues, regencia: beforeReg },
        { cues: updated.cues, regencia: updated.config.regencia }
      );
      showToast("Mapa de regência restaurado!");
    } else {
      showToast(
        regenciaAutoSaveRef.current.errorMessage ?? "Não foi possível restaurar os avisos.",
        true
      );
    }
  }, [activeProject, isActiveProjectLocked, showToast]);

  const handleUploadFile = async (
    file: File,
    title: string,
    config: ProcessingConfig,
    options?: { skipSeparation?: boolean; splitChannelMusicSide?: "left" | "right" | null }
  ): Promise<boolean> => {
    try {
      const res = await uploadSongProject(file, title, config, options);
      backgroundJobs.registerEnqueuedJob(
        res.job ?? {
          job_id: res.job_id,
          project_id: res.project_id,
          title,
          kind: "import",
          lane:
            config.separation_engine === "fast_dsp" || config.separation_engine === "none"
              ? "fast"
              : "heavy",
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

  const handleImportMultitrack = async (payload: {
    title: string;
    config: ProcessingConfig;
    roleOverrides: Record<string, string>;
    localPaths?: string[];
    files?: File[];
  }): Promise<boolean> => {
    try {
      const res =
        payload.localPaths && payload.localPaths.length > 0
          ? await importMultitrackLocal(
              payload.localPaths,
              payload.title,
              payload.config,
              payload.roleOverrides
            )
          : await importMultitrackFiles(
              payload.files ?? [],
              payload.title,
              payload.config,
              payload.roleOverrides
            );
      backgroundJobs.registerEnqueuedJob(
        res.job ?? {
          job_id: res.job_id,
          project_id: res.project_id,
          title: payload.title,
          kind: "import",
          lane: "fast",
          separation_engine: "none",
          status: "queued",
          stage: "Aguardando na fila...",
          sub_stage: "queued",
          progress: 0,
          detail: "",
          cancellable: true,
          queued_at: new Date().toISOString(),
        }
      );
      showToast(`"${payload.title}" adicionada à fila de preparo!`);
      return true;
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
      return false;
    }
  };

  const handleChangeRegenciaSource = useCallback(
    async (source: "generated" | "original") => {
      if (!activeProject || !activeProject.has_original_regencia) return;
      if (activeProject.active_regencia_source === source) return;
      engineRef.current?.setRegenciaSourceMode(source);
      const prev = activeProject;
      const optimistic = { ...activeProject, active_regencia_source: source };
      setActiveProject(optimistic);
      setProjects((list) =>
        list.map((p) => (p.project_id === optimistic.project_id ? optimistic : p))
      );
      try {
        const updated = await setRegenciaSource(activeProject.project_id, source);
        setActiveProject(updated);
        setProjects((list) =>
          list.map((p) => (p.project_id === updated.project_id ? updated : p))
        );
      } catch (err) {
        engineRef.current?.setRegenciaSourceMode(prev.active_regencia_source ?? "generated");
        setActiveProject(prev);
        setProjects((list) =>
          list.map((p) => (p.project_id === prev.project_id ? prev : p))
        );
        showToast(getFriendlyErrorMessage(err), true);
      }
    },
    [activeProject, showToast]
  );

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
    await regenciaAutoSaveRef.current.flush();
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

  const flushRegenciaOrAbort = useCallback(
    async (actionLabel: string): Promise<boolean> => {
      let ok = await regenciaAutoSaveRef.current.flush();
      if (!ok) {
        regenciaAutoSaveRef.current.retry();
        ok = await regenciaAutoSaveRef.current.flush();
      }
      if (!ok) {
        showToast(
          `Não foi possível salvar a regência antes de ${actionLabel}. Tente novamente.`,
          true
        );
        return false;
      }
      return true;
    },
    [showToast]
  );

  const handleApplyQuantization = async () => {
    if (!activeProject || isActiveProjectLocked) return;
    setIsSavingRegions(true);
    try {
      if (!(await flushRegenciaOrAbort("alinhar as faixas"))) return;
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

  const handleApplyClick = async () => {
    if (!activeProject || !draftClick || isActiveProjectLocked) return;
    setIsSavingClick(true);
    try {
      if (!(await flushRegenciaOrAbort("atualizar o Click"))) return;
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
        await applyGeometryReload(updated, activeProject);
      } else {
        setActiveProject(updated);
        setDraftClick(updated.config.click);
        setClickDirty(false);
        await engineRef.current?.hotSwapTrack(
          updated.project_id,
          "click",
          Date.now(),
          getVersionKey(updated.project_id)
        );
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
      if (!(await flushRegenciaOrAbort("aplicar o corte"))) return;
      const updated = await updateTrim(
        activeProject.project_id,
        draftTrim,
        clickDirty && draftClick ? draftClick : undefined
      );
      bumpProjectVersion(updated.project_id);
      setProjects((prev) => prev.map((p) => (p.project_id === updated.project_id ? updated : p)));
      await openProjectIntoStudio(updated, Date.now(), true);
      showToast("Corte aplicado com sucesso!");
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
    } finally {
      setIsSavingTrim(false);
    }
  };

  const handleChangeTrim = useCallback(
    (nextTrim: typeof draftTrim) => {
      if (!activeProject) return;
      const before = draftTrimRef.current;
      draftTrimRef.current = nextTrim;
      setDraftTrim(nextTrim);
      setTrimDirty(!studioValuesEqual(nextTrim, activeProject.config.trim ?? DEFAULT_TRIM_OFF));
      if (!studioHistoryRef.current.hasActiveGesture()) {
        studioHistoryRef.current.recordTrimCoalesced(
          "trim:edit",
          "Ajustar corte",
          before,
          nextTrim
        );
      }
    },
    [activeProject]
  );

  const handleTrimGestureStart = useCallback((key: string) => {
    studioHistoryRef.current.beginTrimGesture(key, draftTrimRef.current);
  }, []);

  const handleTrimGestureEnd = useCallback((key: string, label: string) => {
    studioHistoryRef.current.commitTrimGesture(key, label, draftTrimRef.current);
  }, []);

  const handleDiscardTrim = useCallback(() => {
    if (!activeProject) return;
    const base = activeProject.config.trim ?? DEFAULT_TRIM_OFF;
    draftTrimRef.current = base;
    setDraftTrim(base);
    setTrimDirty(false);
    engineRef.current?.setPreviewTrimWindow(null, null, 0);
    showToast("Ajustes de corte cancelados.");
  }, [activeProject, showToast]);

  // Live Web Audio preview window when draftTrim diverges from committed audio
  useEffect(() => {
    const engine = audioEngine;
    if (!engine || !activeProject) return;
    if (!trimDirty) {
      engine.setPreviewTrimWindow(null, null, 0);
      return;
    }
    const sr = activeProject.sample_rate || 44100;
    const srcSamples = activeProject.source_num_samples || Math.max(sr, Math.round(activeProject.total_duration_sec * sr));
    const anchors =
      activeProject.orig_to_quant_anchors && activeProject.orig_to_quant_anchors.length >= 2
        ? activeProject.orig_to_quant_anchors
        : buildFallbackAnchors(srcSamples, activeProject.total_duration_sec, activeProject.count_in_duration_sec, sr);
    const startS = draftTrim.enabled
      ? draftTrim.mode === "manual"
        ? (draftTrim.extra_head_beats ?? 0) > 0
          ? 0
          : draftTrim.start_sample
        : (activeProject.trim_analysis?.auto_start_sample ?? 0)
      : 0;
    const endS = draftTrim.enabled
      ? draftTrim.mode === "manual"
        ? (draftTrim.end_sample ?? srcSamples)
        : (activeProject.trim_analysis?.auto_end_sample ?? srcSamples)
      : srcSamples;
    const pStart =
      startS <= 0 || (draftTrim.extra_head_beats ?? 0) > 0
        ? 0
        : Math.max(0, origSampleToQuantSec(startS, anchors));
    const pEnd = Math.min(activeProject.total_duration_sec, origSampleToQuantSec(endS, anchors));
    engine.setPreviewTrimWindow(
      pStart,
      pEnd > pStart + 0.5 ? pEnd : null,
      draftTrim.enabled ? draftTrim.tail_fade_out_ms : 0
    );
  }, [audioEngine, activeProject, draftTrim, trimDirty]);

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
      if (!(await flushRegenciaOrAbort("exportar os arquivos"))) return;
      const res = await exportMultitrack(activeProject.project_id, req);
      setLastExport(res);
      showToast(`Exportação concluída (${res.files.length} arquivos prontos)!`);
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
    } finally {
      setIsExporting(false);
    }
  };

  // Load sparse phrase clips for instantaneous Regência updates (falls back silently if endpoint unavailable)
  useEffect(() => {
    const engine = audioEngine;
    if (!activeProject || !draftRegencia || !engine) {
      setRegenciaSparseReady(false);
      return;
    }
    const sr = activeProject.sample_rate || 44100;
    const voice = draftRegencia.voice;
    const rate = draftRegencia.speech_rate || "+10%";
    const needed: Array<{ text: string; rate: string }> = [];
    const seen = new Set<string>();
    const addNeed = (txt: string, r: string) => {
      const clean = txt.trim();
      if (!clean) return;
      const k = `${voice}|${sr}|${r}|${clean.toLowerCase()}`;
      if (seen.has(k)) return;
      seen.add(k);
      needed.push({ text: clean, rate: r });
    };

    if (draftRegencia.announce_track_name && (draftRegencia.track_name_text || "").trim()) {
      addNeed(draftRegencia.track_name_text || "", rate);
    }
    const leadInBars = activeProject.lead_in_bars ?? activeProject.count_in_bars;
    if (draftRegencia.include_count_in && leadInBars >= 1 && activeProject.regions.length > 0) {
      const nBeats = activeProject.regions[0].time_signature_num;
      for (const word of COUNT_WORDS_PT.slice(0, nBeats)) {
        addNeed(word, "+18%");
      }
    }
    for (const c of draftCues) {
      if (c.enabled && c.text.trim()) {
        addNeed(c.text, rate);
      }
    }

    const missing = needed.filter((item) => {
      const fullKey = `${voice}|${sr}|${item.rate}|${item.text.toLowerCase()}`;
      const meta = regenciaClipMetaRef.current.get(fullKey);
      return !meta || !engine.hasRegenciaClipBuffer(meta.phrase_key);
    });

    if (missing.length === 0) {
      setRegenciaSparseReady(true);
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        const metas = await fetchVoiceClipManifest(voice, rate, sr, missing);
        if (cancelled) return;
        for (const meta of metas) {
          const fullKey = `${voice}|${sr}|${meta.rate}|${meta.text.toLowerCase()}`;
          regenciaClipMetaRef.current.set(fullKey, meta);
          if (!engine.hasRegenciaClipBuffer(meta.phrase_key)) {
            const res = await fetch(voiceClipUrl(meta.key));
            if (!res.ok || cancelled) {
              if (!cancelled) setRegenciaSparseReady(false);
              return;
            }
            const wavBytes = await res.arrayBuffer();
            if (cancelled) return;
            const buf = await engine.decodeAudioBytes(wavBytes);
            if (cancelled) return;
            engine.setRegenciaClipBuffer(meta.phrase_key, buf);
          }
        }
        if (!cancelled) {
          setClipMetaVersion((v) => v + 1);
          setRegenciaSparseReady(true);
        }
      } catch {
        if (!cancelled) {
          // Graceful fallback to monolithic hotSwapTrack (e.g. older backend still running)
          setRegenciaSparseReady(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    audioEngine,
    activeProject?.project_id,
    activeProject?.sample_rate,
    activeProject?.lead_in_bars,
    activeProject?.lead_in_beats,
    activeProject?.count_in_duration_sec,
    activeProject?.count_in_bars,
    draftRegencia?.voice,
    draftRegencia?.speech_rate,
    draftRegencia?.include_count_in,
    draftRegencia?.announce_track_name,
    draftRegencia?.track_name_text,
    draftCues,
  ]);

  const clipLookupMaps = useMemo(() => {
    const durations: Record<string, number> = {};
    const miniPeaks: Record<string, number[]> = {};
    if (activeProject && draftRegencia) {
      const prefix = `${draftRegencia.voice}|${activeProject.sample_rate || 44100}|`;
      for (const [k, meta] of regenciaClipMetaRef.current.entries()) {
        if (k.startsWith(prefix)) {
          durations[meta.phrase_key] = meta.duration_sec;
          miniPeaks[meta.phrase_key] = meta.mini_peaks;
        }
      }
    }
    return { durations, miniPeaks };
  }, [activeProject, draftRegencia, clipMetaVersion]);

  const buildScheduleForCues = useCallback(
    (cuesList: CueEvent[]) => {
      if (!activeProject || !draftRegencia) return [];
      const leadInBars = activeProject.lead_in_bars ?? activeProject.count_in_bars;
      const announceBars = activeProject.announcement_bars ?? 0;
      const countInCfg = activeProject.config.click.count_in_bars;
      const firstReg = activeProject.regions[0];
      const nBeatsFirst = Math.max(1, firstReg?.time_signature_num ?? 4);
      const firstBeatDur = firstReg ? 60 / Math.max(30, firstReg.target_bpm) : 0.5;
      const totalLeadInBeats =
        activeProject.lead_in_beats && activeProject.lead_in_beats > 0
          ? activeProject.lead_in_beats
          : leadInBars * nBeatsFirst;
      const countInStartSec =
        activeProject.count_in_start_sec !== undefined && activeProject.count_in_start_sec !== null && activeProject.count_in_start_sec >= 0 && activeProject.lead_in_beats
          ? activeProject.count_in_start_sec
          : Math.max(0, activeProject.count_in_duration_sec - nBeatsFirst * firstBeatDur);
      return buildRegenciaSchedule({
        cues: cuesList,
        regions: activeProject.regions,
        settings: draftRegencia,
        lead_in_bars: leadInBars,
        total_lead_in_beats: totalLeadInBeats,
        count_in_bars_config: countInCfg,
        announcement_active:
          Boolean(draftRegencia.announce_track_name && (draftRegencia.track_name_text || "").trim()) &&
          announceBars >= 0 &&
          totalLeadInBeats >= nBeatsFirst,
        announcement_text: draftRegencia.track_name_text || "",
        count_in_start_sec: countInStartSec,
        total_duration_sec: activeProject.total_duration_sec,
        clip_durations: clipLookupMaps.durations,
        announcement_is_beep: activeProject.processing_telemetry?.announcement_engine === "beep_fallback",
      });
    },
    [activeProject, draftRegencia, clipLookupMaps.durations]
  );

  const committedRegenciaSchedule = useMemo(
    () => (regenciaSparseReady ? buildScheduleForCues(draftCues) : []),
    [regenciaSparseReady, buildScheduleForCues, draftCues]
  );

  useEffect(() => {
    if (!audioEngine || !draftRegencia) return;
    audioEngine.setRegenciaSchedule(
      committedRegenciaSchedule,
      draftRegencia.volume,
      regenciaSparseReady
    );
  }, [audioEngine, committedRegenciaSchedule, draftRegencia?.volume, regenciaSparseReady]);

  const liveRegenciaPeaks = useMemo(() => {
    if (!regenciaSparseReady || !activeProject || !draftRegencia) return null;
    const effectiveCues = dragCuePreview
      ? draftCues.map((c) =>
          c.id === dragCuePreview.cueId
            ? {
                ...c,
                event_bar: dragCuePreview.event_bar,
                event_beat: dragCuePreview.event_beat,
                time_quant: dragCuePreview.time_quant,
                speak_time_quant: dragCuePreview.speak_time_quant,
              }
            : c
        )
      : draftCues;
    const sched = dragCuePreview ? buildScheduleForCues(effectiveCues) : committedRegenciaSchedule;
    return composeRegenciaPeaks(
      sched,
      clipLookupMaps.miniPeaks,
      activeProject.total_duration_sec,
      draftRegencia.volume,
      900
    );
  }, [
    regenciaSparseReady,
    activeProject,
    draftRegencia,
    draftCues,
    dragCuePreview,
    buildScheduleForCues,
    committedRegenciaSchedule,
    clipLookupMaps.miniPeaks,
  ]);

  const projectWithDrafts = useMemo(() => {
    if (!activeProject) return null;
    const useOriginalPeaks =
      Boolean(activeProject.has_original_regencia) &&
      activeProject.active_regencia_source === "original" &&
      (activeProject.original_regencia_peaks?.length ?? 0) > 0;
    const displayRegPeaks = useOriginalPeaks
      ? activeProject.original_regencia_peaks
      : liveRegenciaPeaks;
    const tracks =
      displayRegPeaks && displayRegPeaks.length > 0
        ? activeProject.tracks.map((tr) =>
            tr.id === "regencia" ? { ...tr, peaks: displayRegPeaks } : tr
          )
        : activeProject.tracks;
    return {
      ...activeProject,
      tracks,
      regions: draftRegions,
      cues: draftCues,
    };
  }, [activeProject, draftRegions, draftCues, liveRegenciaPeaks]);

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
        engine={audioEngine}
        onMasterVolumeChange={handleMasterVolumeChange}
        onMasterGestureStart={handleMasterGestureStart}
        onMasterGestureEnd={handleMasterGestureEnd}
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
            onSubmitMultitrack={handleImportMultitrack}
            onSubmitDemo={handleCreateDemo}
          />
        )
      ) : (
        <main className="studio-body">
          <TimelineWorkspace
            mode={appMode}
            project={projectWithDrafts}
            mixStates={mixStates}
            engine={audioEngine}
            overrideTrackIds={overrideTrackIds}
            onChangeMix={handleChangeMix}
            onMixGestureStart={handleMixGestureStart}
            onMixGestureEnd={handleMixGestureEnd}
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
            onDragCuePreview={appMode === "studio" && !isActiveProjectLocked ? setDragCuePreview : undefined}
            regenciaSaveStatus={regenciaAutoSave.status}
            regionsDirty={regionsTimingDirty}
            onApplyRegions={() => void handleApplyQuantization()}
            onDiscardRegions={handleDiscardRegions}
            hasOriginalRegencia={Boolean(activeProject?.has_original_regencia)}
            activeRegenciaSource={activeProject?.active_regencia_source ?? "generated"}
            onChangeRegenciaSource={(src) => void handleChangeRegenciaSource(src)}
            trimSettings={draftTrim}
            trimDirty={trimDirty}
            isSavingTrim={isSavingTrim}
            onChangeTrim={handleChangeTrim}
            onTrimGestureStart={handleTrimGestureStart}
            onTrimGestureEnd={handleTrimGestureEnd}
            onApplyTrim={() => void handleApplyTrim()}
            onDiscardTrim={handleDiscardTrim}
            canUndo={studioHistory.canUndo}
            canRedo={studioHistory.canRedo}
            undoLabel={studioHistory.undoLabel}
            redoLabel={studioHistory.redoLabel}
            onUndo={handleGlobalUndo}
            onRedo={handleGlobalRedo}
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
              onUndoShow={handleGlobalUndo}
              onRedoShow={handleGlobalRedo}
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
                  {regenciaAutoSave.status === "error" && (
                    <span className="inspector-tab-dirty-dot" title="Erro ao atualizar regência" />
                  )}
                </button>
                <button
                  id="tab-export"
                  className={`inspector-tab ${inspectorTab === "export" ? "active" : ""}`}
                  onClick={() => setInspectorTab("export")}
                  title="Click, corte de silêncio e exportação"
                >
                  <Download size={13} /> Saída
                  {(clickDirty || trimDirty) && (
                    <span className="inspector-tab-dirty-dot" title="Alterações não salvas" />
                  )}
                </button>
              </div>

              {isActiveProjectLocked && (
                <div
                  className="project-lock-banner"
                  title="Você pode ouvir normalmente; as edições ficam pausadas até concluir."
                >
                  <span className="project-lock-text">
                    <span className="lock-pulse-dot" aria-hidden="true" />
                    Atualizando instrumentos ({Math.round(activeSongJob?.progress ?? 0)}%)
                  </span>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => backgroundJobs.setIsOpen(true)}
                  >
                    Ver fila
                  </button>
                </div>
              )}

              {showPendingUpdateBanner && (
                <div className="project-update-banner">
                  <span>Novos instrumentos prontos</span>
                  <button
                    type="button"
                    className="btn-apply-pill"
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
                    <RefreshCw size={11} /> Aplicar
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
                      const before = draftRegionsRef.current;
                      const sameLen = before.length === regs.length;
                      if (sameLen) {
                        studioHistoryRef.current.recordRegionsCoalesced(
                          "regions:edit",
                          "Editar partes da música",
                          before,
                          regs
                        );
                      } else {
                        studioHistoryRef.current.pushRegions(
                          regs.length > before.length ? "Dividir região" : "Mesclar regiões",
                          before,
                          regs
                        );
                      }
                      setDraftRegions(regs);
                      setRegionsDirty(!studioValuesEqual(regs, activeProject!.regions));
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
                    extraHeadBeats={activeProject!.extra_head_beats ?? 0}
                    regenciaSettings={draftRegencia}
                    voices={health?.voices ?? []}
                    autoSaveStatus={regenciaAutoSave.status}
                    autoSaveError={regenciaAutoSave.errorMessage}
                    regionsDirty={regionsTimingDirty}
                    onApplyRegions={() => void handleApplyQuantization()}
                    onDiscardRegions={handleDiscardRegions}
                    isResettingCues={regenciaAutoSave.isResetting}
                    readOnly={isActiveProjectLocked}
                    onSelectCue={setSelectedCueId}
                    onSeekToCue={(cue) => engineRef.current?.seek(Math.max(0, cue.speak_time_quant - 0.5))}
                    onChangeCues={handleChangeCues}
                    onChangeRegenciaSettings={handleChangeRegenciaSettings}
                    onPreviewVoice={(txt) => void handlePreviewVoice(txt)}
                    onFlushAutoSave={() => void regenciaAutoSave.flush()}
                    onRetryAutoSave={() => regenciaAutoSave.retry()}
                    onRequestResetCues={() => setShowResetCuesConfirmModal(true)}
                    hasOriginalRegencia={Boolean(activeProject?.has_original_regencia)}
                    activeRegenciaSource={activeProject?.active_regencia_source ?? "generated"}
                    onChangeRegenciaSource={(src) => void handleChangeRegenciaSource(src)}
                  />
                )}

                {inspectorTab === "export" && draftClick && (
                  <ExportInspector
                    key={activeProject!.project_id}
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
                      const before = draftClickRef.current;
                      if (before) {
                        studioHistoryRef.current.pushClick("Alterar configurações do click", before, cs);
                      }
                      setDraftClick(cs);
                      setClickDirty(!studioValuesEqual(cs, activeProject!.config.click));
                    }}
                    onChangeTrimSettings={handleChangeTrim}
                    onTrimGestureStart={handleTrimGestureStart}
                    onTrimGestureEnd={handleTrimGestureEnd}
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
          onSubmitMultitrack={handleImportMultitrack}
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

      {showResetCuesConfirmModal && activeProject && (
        <div className="modal-backdrop">
          <div className="processing-card">
            <h2 style={{ fontSize: 16, fontWeight: 700 }}>Restaurar avisos automáticos</h2>
            <p style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
              Isso substituirá todos os avisos manuais de <strong>{activeProject.title}</strong>{" "}
              pelos avisos detectados automaticamente a partir das partes atuais. A voz e as opções
              da regência serão preservadas, e você poderá desfazer com <code>Ctrl+Z</code>.
            </p>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                ref={resetCancelBtnRef}
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowResetCuesConfirmModal(false)}
              >
                Cancelar
              </button>
              <button
                id="btn-confirm-reset-cues"
                type="button"
                className="btn btn-primary"
                onClick={() => void handleConfirmResetCues()}
              >
                Restaurar avisos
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
