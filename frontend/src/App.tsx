import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download, Layers, Mic, PanelLeft, PanelRight, RefreshCw, VolumeX } from "lucide-react";
import {
  analyzeProjectKey,
  analyzeProjectLoudness,
  createDemoProject,
  deleteProject,
  exportMultitrack,
  exportShowBackup,
  fetchActiveJobs,
  fetchHealth,
  fetchProject,
  fetchProjects,
  fetchVoiceClipManifest,
  importMultitrackFiles,
  importMultitrackLocal,
  importShowBackupFile,
  initApiBase,
  preflightBatchImport,
  previewVoiceCue,
  reseparateProject,
  sendPlaybackGuard,
  setRegenciaSource,
  trackWavUrl,
  transposeProject,
  updateClick,
  updateClickMultipliers,
  updateProjectKey,
  updateProjectDsp,
  updateRegions,
  updateTrim,
  uploadSongProject,
  voiceClipUrl,
  type VoiceClipMeta,
} from "./api";
import { MultitrackAudioEngine, type AudioOutputDevice } from "./audio/MultitrackAudioEngine";
import { MidiController, type MidiActionId, type MidiMapping } from "./audio/midiController";
import {
  advanceClickBeats,
  bpmToCountInRate,
  extractRequiredCountInTokens,
  getCountInSpanBeats,
} from "./audio/countInPatterns";
import {
  buildRegenciaScheduleWithResult,
  composeRegenciaPeaks,
  normalizePhraseKey,
} from "./audio/regenciaScheduler";
import {
  beatsBeforeBar1ToBarBeat,
  computeCueTimes,
  projectActiveViewForTrim,
  regionsTimingEqual,
} from "./utils/timelineGrid";
import { resolveCommittedStartSample } from "./utils/trimHandleMath";
import { buildFallbackAnchors, origSampleToQuantSec } from "./utils/trimCoords";
import { BootScreen, EmptyWaitingWorkspace } from "./components/BootScreen";
import { CloudSettingsCard } from "./components/CloudSettingsCard";
import { CueInspector, type CueEditMeta } from "./components/CueInspector";
import { StageHud } from "./components/StageHud";
import { computeShowTrimDb, resolveProjectEffectiveLoudness } from "./utils/loudness";
import { computeVsMuteToggle } from "./utils/showMix";
import { withShortcut } from "./utils/shortcuts";
import { ExportInspector } from "./components/ExportInspector";
import { JobsPopover } from "./components/JobsPopover";
import { ModalDialog } from "./components/ModalDialog";
import { RegionInspector } from "./components/RegionInspector";
import { ShowSetlistPanel } from "./components/ShowSetlistPanel";
import { TimelineWorkspace } from "./components/TimelineWorkspace";

const ImportModal = lazy(() =>
  import("./components/ImportModal").then((m) => ({ default: m.ImportModal }))
);
const ShortcutsModal = lazy(() =>
  import("./components/ShortcutsModal").then((m) => ({ default: m.ShortcutsModal }))
);
const StageSettingsModal = lazy(() =>
  import("./components/StageSettingsModal").then((m) => ({ default: m.StageSettingsModal }))
);
const TrackTreatmentDrawer = lazy(() =>
  import("./components/TrackTreatmentDrawer").then((m) => ({ default: m.TrackTreatmentDrawer }))
);
const ShowMasterModal = lazy(() =>
  import("./components/ShowMasterModal").then((m) => ({ default: m.ShowMasterModal }))
);
import { isTrackDspActive, normalizeTrackDsp } from "./utils/dspParams";
import { TopTransportBar } from "./components/TopTransportBar";
import { useBackgroundJobs } from "./hooks/useBackgroundJobs";
import { useRegenciaAutoSave } from "./hooks/useRegenciaAutoSave";
import { useShowMode } from "./hooks/useShowMode";
import {
  cloneStudioValue,
  studioValuesEqual,
  useStudioHistory,
  type StudioHistoryState,
} from "./hooks/useStudioHistory";
import type {
  AppMode,
  BootStatus,
  ClickSettings,
  CloudHealthInfo,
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
  TrackDspSettings,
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

const STUDIO_MIX_STORAGE_KEY = "maestro_studio_mix_v1";

function loadPersistedStudioMix(): Record<string, Record<string, TrackMixState>> {
  try {
    const raw = window.localStorage.getItem(STUDIO_MIX_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, Record<string, TrackMixState>>;
  } catch {
    return {};
  }
}

function savePersistedStudioMix(map: Record<string, Record<string, TrackMixState>>): void {
  try {
    window.localStorage.setItem(STUDIO_MIX_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

function defaultMixStates(project: ProjectMap): Record<string, TrackMixState> {
  const map: Record<string, TrackMixState> = {};
  project.tracks.forEach((tr) => {
    map[tr.id] = {
      volume: 1.0,
      pan: 0.0,
      muted: Boolean(tr.muted),
      solo: false,
      mono: false,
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

function isInteractiveControl(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  if (tag === "BUTTON" || tag === "A" || tag === "SELECT" || tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = ((el as HTMLInputElement).type || "text").toLowerCase();
    return (
      type === "range" ||
      type === "checkbox" ||
      type === "radio" ||
      type === "file" ||
      type === "button" ||
      type === "submit"
    );
  }
  const role = el.getAttribute("role");
  return role === "slider" || role === "button" || role === "tab" || role === "separator";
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
  const [showCloudModal, setShowCloudModal] = useState(false);
  const [pendingGuardAction, setPendingGuardAction] = useState<PendingGuardAction | null>(null);
  const [isSavingGuardAll, setIsSavingGuardAll] = useState(false);

  const [showReseparateModal, setShowReseparateModal] = useState(false);
  const [resepEngine, setResepEngine] = useState<SeparationEngine>("bs_roformer_cascade");
  const [isStartingResep, setIsStartingResep] = useState(false);
  const [showResetCuesConfirmModal, setShowResetCuesConfirmModal] = useState(false);
  const [showDeleteProjectModal, setShowDeleteProjectModal] = useState(false);
  const [isDeletingProject, setIsDeletingProject] = useState(false);
  const [showDeleteShowModal, setShowDeleteShowModal] = useState(false);
  const [isDeletingShow, setIsDeletingShow] = useState(false);
  const [stageLocked, setStageLocked] = useState(false);
  const [panicActive, setPanicActive] = useState(false);
  const [showHudOpen, setShowHudOpen] = useState(true);
  const [queuedRegionId, setQueuedRegionId] = useState<string | null>(null);
  const [loopExiting, setLoopExiting] = useState(false);
  const [stageSettingsOpen, setStageSettingsOpen] = useState(false);
  const [audioOutputs, setAudioOutputs] = useState<AudioOutputDevice[]>([
    { deviceId: "", label: "Saída padrão do sistema" },
  ]);
  const [selectedOutputId, setSelectedOutputId] = useState("");
  const [guideVolume, setGuideVolume] = useState(0.501);
  const [audioFallbackNotice, setAudioFallbackNotice] = useState<string | null>(null);
  const [midiMappings, setMidiMappings] = useState<MidiMapping[]>([]);
  const [midiDevices, setMidiDevices] = useState<Array<{ id: string; name: string }>>([]);
  const [midiLearningAction, setMidiLearningAction] = useState<MidiActionId | null>(null);
  const midiControllerRef = useRef<MidiController | null>(null);
  const backupFileInputRef = useRef<HTMLInputElement | null>(null);
  const [isExportingBackup, setIsExportingBackup] = useState(false);
  const [isImportingBackup, setIsImportingBackup] = useState(false);
  const [transposeUnavailableReason, setTransposeUnavailableReason] = useState<string | null>(null);
  const [pendingTransposeSwap, setPendingTransposeSwap] = useState<{
    projectId: string;
    semitones: number;
    transposeDrums: boolean;
  } | null>(null);
  const [autoAdvanceCountdown, setAutoAdvanceCountdown] = useState<{
    secondsLeft: number;
    nextIndex: number;
    nextItem: ShowSongItem;
    nextTitle: string;
    crossedDividerLabel: string | null;
    preparing: boolean;
  } | null>(null);
  const autoAdvanceTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const autoAdvanceMicroTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoAdvanceTokenRef = useRef(0);
  const cancelAutoAdvance = useCallback(() => {
    autoAdvanceTokenRef.current += 1;
    if (autoAdvanceTimerRef.current !== null) {
      clearInterval(autoAdvanceTimerRef.current);
      autoAdvanceTimerRef.current = null;
    }
    if (autoAdvanceMicroTimerRef.current !== null) {
      clearTimeout(autoAdvanceMicroTimerRef.current);
      autoAdvanceMicroTimerRef.current = null;
    }
    setAutoAdvanceCountdown(null);
  }, []);
  const [showShortcutsModal, setShowShortcutsModal] = useState(false);
  const resetCancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const deleteCancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const deleteShowCancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const guardCancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const resepCancelBtnRef = useRef<HTMLButtonElement | null>(null);

  // Persisted UI layout & global per-track gain trim (-6 dB default, applied per track, not master)
  const [globalTrackTrimDb, setGlobalTrackTrimDb] = useState<number>(() => {
    try {
      const raw = window.localStorage.getItem("maestro_vs_global_track_trim_db");
      if (raw !== null) {
        const parsed = parseInt(raw, 10);
        if (Number.isFinite(parsed)) {
          return Math.max(-24, Math.min(0, Math.round(parsed / 3) * 3));
        }
      }
    } catch {
      // ignore
    }
    return -6;
  });
  const [trackHeaderWidth, setTrackHeaderWidth] = useState<number>(() => {
    try {
      const raw = Number(window.localStorage.getItem("maestro_vs_track_header_width"));
      if (Number.isFinite(raw) && raw >= 224 && raw <= 420) return Math.round(raw);
    } catch {
      // ignore
    }
    return 264;
  });
  const [inspectorWidth, setInspectorWidth] = useState<number>(() => {
    try {
      const raw = Number(window.localStorage.getItem("maestro_vs_inspector_width"));
      if (Number.isFinite(raw) && raw >= 260 && raw <= 520) return Math.round(raw);
    } catch {
      // ignore
    }
    return 344;
  });
  const [sidebarSide, setSidebarSide] = useState<"left" | "right">(() => {
    try {
      return window.localStorage.getItem("maestro_vs_sidebar_side") === "left" ? "left" : "right";
    } catch {
      return "right";
    }
  });
  const [sidebarResizing, setSidebarResizing] = useState<{
    pointerId: number;
    startX: number;
    startW: number;
  } | null>(null);
  const [trackDspMap, setTrackDspMap] = useState<Record<string, TrackDspSettings>>({});
  const trackDspMapRef = useRef<Record<string, TrackDspSettings>>({});
  const [activeDspTrackId, setActiveDspTrackId] = useState<string | null>(null);
  const [showMasterModalOpen, setShowMasterModalOpen] = useState(false);
  const [previewShowMasterInStudio] = useState(true);
  const dspSaveTimerRef = useRef<number | null>(null);
  const dspSaveInFlightRef = useRef(false);
  const dspSavePendingRef = useRef<{ projectId: string; map: Record<string, TrackDspSettings> } | null>(null);
  const flushProjectDspSaveRef = useRef<(opts?: { force?: boolean }) => Promise<void>>(async () => {});
  const playheadUpdaterRef = useRef<((t: number, autoScroll: boolean) => void) | null>(null);
  const lastUiBeatKeyRef = useRef<string>("");
  const projectSwitchAbortRef = useRef<AbortController | null>(null);
  const projectSwitchTokenRef = useRef(0);
  const loudnessAnalyzeRequestedRef = useRef<Set<string>>(new Set());
  const creatingDefaultShowPromiseRef = useRef<Promise<ShowPlan | null> | null>(null);

  // Playback & Mixer state
  const engineRef = useRef<MultitrackAudioEngine | null>(null);
  const [audioEngine, setAudioEngine] = useState<MultitrackAudioEngine | null>(null);
  const [audioCtxState, setAudioCtxState] = useState<AudioContextState | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const isPlayingRef = useRef(false);
  isPlayingRef.current = isPlaying;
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
  const preVsMuteSnapshotRef = useRef<{
    projectId: string;
    itemId: string | null;
    mutes: Record<string, boolean>;
  } | null>(null);
  const studioMixByProjectRef = useRef<Record<string, Record<string, TrackMixState>>>(
    loadPersistedStudioMix()
  );
  const studioMixPersistTimerRef = useRef<number | null>(null);
  const studioMixPersistDirtyRef = useRef(false);

  const flushPersistStudioMix = useCallback(() => {
    if (studioMixPersistTimerRef.current !== null) {
      window.clearTimeout(studioMixPersistTimerRef.current);
      studioMixPersistTimerRef.current = null;
    }
    if (!studioMixPersistDirtyRef.current) return;
    studioMixPersistDirtyRef.current = false;
    savePersistedStudioMix(studioMixByProjectRef.current);
  }, []);

  const schedulePersistStudioMix = useCallback(() => {
    studioMixPersistDirtyRef.current = true;
    if (studioMixPersistTimerRef.current !== null) return;
    studioMixPersistTimerRef.current = window.setTimeout(() => {
      studioMixPersistTimerRef.current = null;
      if (!studioMixPersistDirtyRef.current) return;
      studioMixPersistDirtyRef.current = false;
      savePersistedStudioMix(studioMixByProjectRef.current);
    }, 300);
  }, []);

  useEffect(() => {
    const onUnload = () => flushPersistStudioMix();
    window.addEventListener("beforeunload", onUnload);
    window.addEventListener("pagehide", onUnload);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      window.removeEventListener("pagehide", onUnload);
      flushPersistStudioMix();
    };
  }, [flushPersistStudioMix]);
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
  const [isSavingClickMultiplier, setIsSavingClickMultiplier] = useState(false);
  const [isDetectingKey, setIsDetectingKey] = useState(false);
  const autoKeyTriedRef = useRef<Set<string>>(new Set());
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
        if (finished.kind === "transpose") {
          bumpProjectVersion(finished.project_id);
        }
        void fetchProjects()
          .then(async (all) => {
            all.forEach((p) => {
              if (!projectCacheRef.current.has(p.project_id) || p.project_id === finished.project_id) {
                projectCacheRef.current.set(p.project_id, p);
              }
            });
            setProjects(all);
            if (finished.kind === "transpose") {
              const updated = all.find((p) => p.project_id === finished.project_id);
              if (updated && activeProjectRef.current?.project_id === updated.project_id) {
                setActiveProject(updated);
                const st = updated.transpose_semitones ?? 0;
                const td = Boolean(updated.transpose_drums);
                const engine = engineRef.current;
                if (engine && !engine.getPlaying()) {
                  try {
                    const musicalTracks = updated.tracks.filter(
                      (t) => t.id !== "click" && t.id !== "regencia" && t.id !== "regencia_original"
                    );
                    const batch = new Map<string, AudioBuffer>();
                    for (const tr of musicalTracks) {
                      const res = await fetch(
                        trackWavUrl(updated.project_id, tr.id, getVersionKey(updated.project_id), st, td)
                      );
                      if (res.ok) {
                        const buf = await engine.decodeAudioBytes(await res.arrayBuffer());
                        batch.set(tr.id, buf);
                      }
                    }
                    engine.swapMusicalStemsBatch(batch, getVersionKey(updated.project_id), st);
                    showToast(`Novo tom aplicado (${st === 0 ? "Original" : st > 0 ? `+${st} st` : `${st} st`}).`);
                  } catch {
                    showToast("Novo tom salvo. Recarregue a música para ouvir.", true);
                  }
                } else {
                  setPendingTransposeSwap({ projectId: updated.project_id, semitones: st, transposeDrums: td });
                  showToast("Novo tom pronto — será aplicado ao parar a reprodução.");
                }
              }
            }
          })
          .catch(() => {
            // ignore silent refresh failure
          });

        if (appModeRef.current !== "show" && finished.kind !== "transpose") {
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
    [bumpProjectVersion, getVersionKey, showToast]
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
    isDeletingProject ||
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

  useEffect(() => {
    if (showDeleteProjectModal) {
      window.setTimeout(() => deleteCancelBtnRef.current?.focus(), 0);
    }
  }, [showDeleteProjectModal]);

  useEffect(() => {
    if (showDeleteShowModal) {
      window.setTimeout(() => deleteShowCancelBtnRef.current?.focus(), 0);
    }
  }, [showDeleteShowModal]);

  useEffect(() => {
    if (pendingGuardAction) {
      window.setTimeout(() => guardCancelBtnRef.current?.focus(), 0);
    }
  }, [pendingGuardAction]);

  useEffect(() => {
    if (showReseparateModal) {
      window.setTimeout(() => resepCancelBtnRef.current?.focus(), 0);
    }
  }, [showReseparateModal]);

  const handleConfirmDeleteShow = useCallback(async () => {
    setIsDeletingShow(true);
    try {
      await showModeRef.current.deleteActiveShow();
      setShowDeleteShowModal(false);
    } finally {
      setIsDeletingShow(false);
    }
  }, []);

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
          if (prev[tr.id]) merged[tr.id] = { ...merged[tr.id], ...prev[tr.id], mono: Boolean(prev[tr.id].mono) };
        }
        targetMix = merged;
      } else if (appModeRef.current === "studio" && studioMixByProjectRef.current[proj.project_id]) {
        const merged = { ...defaultMixStates(proj) };
        const saved = studioMixByProjectRef.current[proj.project_id];
        for (const tr of proj.tracks) {
          if (saved[tr.id]) {
            merged[tr.id] = {
              volume: typeof saved[tr.id].volume === "number" ? saved[tr.id].volume : merged[tr.id].volume,
              pan: typeof saved[tr.id].pan === "number" ? saved[tr.id].pan : merged[tr.id].pan,
              muted: Boolean(saved[tr.id].muted),
              solo: false,
              mono: Boolean(saved[tr.id].mono),
            };
          }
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
      void sendPlaybackGuard(clientId, false, "idle").finally(() => {
        if (dspSavePendingRef.current && !isPlayingRef.current && appModeRef.current === "studio") {
          void flushProjectDspSaveRef.current();
        }
      });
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
      projectSwitchAbortRef.current?.abort();
      const ctrl = new AbortController();
      projectSwitchAbortRef.current = ctrl;
      const myToken = ++projectSwitchTokenRef.current;
      const sm = showModeRef.current;
      sm.setActiveItemIndex(index);
      sm.setQueuedNextItemId(null);
      sm.markEndOfShow(false);
      sm.setCrossedDividerBanner(crossedDividerLabel);
      try {
        const proj = await fetchOrReuseProject(item.project_id);
        if (ctrl.signal.aborted || myToken !== projectSwitchTokenRef.current) return;
        const resolved = sm.resolveMixForProject(proj, item);
        await openProjectIntoStudio(proj, Date.now(), false, resolved);
      } catch (err) {
        if (!ctrl.signal.aborted && myToken === projectSwitchTokenRef.current) {
          showToast(getFriendlyErrorMessage(err), true);
        }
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
      const nextProj = projectsRef.current.find((p) => p.project_id === next.item!.project_id);
      const nextTitle = nextProj?.title ?? next.item.cached_title;
      if (show.auto_advance && !next.crossedBreak) {
        cancelAutoAdvance();
        const myAdvToken = autoAdvanceTokenRef.current;
        const countdownSec = Math.max(0, Math.min(30, show.auto_advance_countdown_sec ?? 4));
        if (countdownSec === 0) {
          setAutoAdvanceCountdown({
            secondsLeft: 0,
            nextIndex: next.index,
            nextItem: next.item,
            nextTitle,
            crossedDividerLabel: next.crossedDividerLabel,
            preparing: true,
          });
          autoAdvanceMicroTimerRef.current = setTimeout(() => {
            autoAdvanceMicroTimerRef.current = null;
            void cueShowSongAtStart(next.item!, next.index, next.crossedDividerLabel).then(() => {
              if (autoAdvanceTokenRef.current !== myAdvToken) return;
              setAutoAdvanceCountdown(null);
              void engineRef.current?.play(0);
            });
          }, 250);
        } else {
          setAutoAdvanceCountdown({
            secondsLeft: countdownSec,
            nextIndex: next.index,
            nextItem: next.item,
            nextTitle,
            crossedDividerLabel: next.crossedDividerLabel,
            preparing: false,
          });
          const cuePromise = cueShowSongAtStart(next.item, next.index, next.crossedDividerLabel);
          let left = countdownSec;
          autoAdvanceTimerRef.current = setInterval(() => {
            left -= 1;
            if (left <= 0) {
              if (autoAdvanceTimerRef.current !== null) {
                clearInterval(autoAdvanceTimerRef.current);
                autoAdvanceTimerRef.current = null;
              }
              setAutoAdvanceCountdown((prev) => (prev ? { ...prev, secondsLeft: 0, preparing: true } : null));
              void cuePromise.then(() => {
                if (autoAdvanceTokenRef.current !== myAdvToken) return;
                setAutoAdvanceCountdown(null);
                void engineRef.current?.play(0);
              });
            } else {
              setAutoAdvanceCountdown((prev) => (prev ? { ...prev, secondsLeft: left } : null));
            }
          }, 1000);
        }
      } else {
        void cueShowSongAtStart(next.item, next.index, next.crossedDividerLabel);
      }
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
        if (playing) {
          // Imperatively update playhead at 40 Hz without triggering root App re-renders
          playheadUpdaterRef.current?.(t, true);
          const proj = activeProjectRef.current;
          let beatKey = "";
          if (proj) {
            if (t < proj.count_in_duration_sec - 0.01) {
              const firstReg = proj.regions[0];
              const beatDur = firstReg ? 60 / Math.max(30, firstReg.target_bpm) : 0.5;
              const beatsBefore = Math.max(
                1,
                Math.ceil((proj.count_in_duration_sec - t) / Math.max(1e-4, beatDur))
              );
              beatKey = `pre:${beatsBefore}`;
            } else {
              const reg = proj.regions.find(
                (r) => t >= r.start_time_quant - 0.01 && t < r.end_time_quant
              );
              if (reg) {
                const beatDur = 60 / Math.max(30, reg.target_bpm);
                const beatIdx = Math.floor(Math.max(0, (t - reg.start_time_quant) / beatDur));
                beatKey = `${reg.id}:${beatIdx}`;
              } else {
                beatKey = `end:${Math.floor(t)}`;
              }
            }
          } else {
            beatKey = String(Math.floor(t * 2));
          }
          if (beatKey !== lastUiBeatKeyRef.current || !isPlayingRef.current) {
            lastUiBeatKeyRef.current = beatKey;
            setCurrentTime(t);
            if (!isPlayingRef.current) setIsPlaying(true);
          }
          return;
        }
        lastUiBeatKeyRef.current = "";
        playheadUpdaterRef.current?.(t, false);
        setCurrentTime(t);
        setIsPlaying(false);
      },
      () => {
        handlePlaybackEndedRef.current();
      },
      (state) => {
        setAudioCtxState(state);
      }
    );
    engineRef.current = audioEngine;
    audioEngine.setPanicStateListener(setPanicActive);
    setAudioEngine(audioEngine);
    const offFlush = window.maestroDesktop?.onFlushState?.(() => {
      void showModeRef.current.flushSave().finally(() => {
        window.maestroDesktop?.notifyFlushStateDone?.();
      });
    });
    return () => {
      offFlush?.();
      cancelAutoAdvance();
      audioEngine.setPanicStateListener(undefined);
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
          if (h.audio_separator_available || h.cloud?.worker_status === "ready") {
            setResepEngine("bs_roformer_cascade");
          } else if (h.demucs_available) {
            setResepEngine("htdemucs_6s");
          } else {
            setResepEngine("fast_dsp");
          }
          // Hydrate jobs & shows BEFORE switching to ready so locks & existing shows appear immediately
          backgroundJobsRef.current.hydrateInitial(jobs);
          void showModeRef.current.loadShows();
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
      savePersistedStudioMix(studioMixByProjectRef.current);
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
        engineRef.current?.stop();
        await flushProjectDspSaveRef.current({ force: true });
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
        savePersistedStudioMix(studioMixByProjectRef.current);
      }
      projectSwitchAbortRef.current?.abort();
      const ctrl = new AbortController();
      projectSwitchAbortRef.current = ctrl;
      const myToken = ++projectSwitchTokenRef.current;
      try {
        const proj = await fetchProject(id, ctrl.signal);
        if (ctrl.signal.aborted || myToken !== projectSwitchTokenRef.current) return;
        await openProjectIntoStudio(proj, Date.now());
      } catch (err) {
        if (!ctrl.signal.aborted && myToken === projectSwitchTokenRef.current) {
          showToast(getFriendlyErrorMessage(err), true);
        }
      }
    },
    [activeProject, appMode, hasDirtyDrafts, openProjectIntoStudio, showToast]
  );

  const handleConfirmDeleteProject = useCallback(async () => {
    const target = activeProjectRef.current;
    if (!target || isDeletingProject) return;
    if (backgroundJobsRef.current.isProjectBusy(target.project_id)) {
      showToast("Aguarde o processamento desta música terminar para excluí-la.", true);
      setShowDeleteProjectModal(false);
      return;
    }

    setIsDeletingProject(true);
    try {
      engineRef.current?.stop();
      regenciaAutoSaveRef.current.cancelPending(target.project_id);
      await deleteProject(target.project_id);

      engineRef.current?.clearProject(target.project_id);
      studioHistoryRef.current.clearScope(target.project_id);
      projectCacheRef.current.delete(target.project_id);
      delete studioMixByProjectRef.current[target.project_id];
      savePersistedStudioMix(studioMixByProjectRef.current);
      setPendingUpdatedProjectId((cur) => (cur === target.project_id ? null : cur));

      const remaining = projectsRef.current.filter((p) => p.project_id !== target.project_id);
      setProjects(remaining);
      setShowDeleteProjectModal(false);

      if (remaining.length > 0) {
        let nextProj = remaining[0];
        try {
          nextProj = await fetchProject(remaining[0].project_id);
        } catch {
          // fallback to cached project metadata in list
        }
        await openProjectIntoStudio(nextProj, Date.now());
      } else {
        setActiveProject(null);
        setDraftRegions([]);
        setRegionsDirty(false);
        setDraftCues([]);
        setDraftRegencia(null);
        setDraftClick(null);
        setClickDirty(false);
        setDraftTrim(DEFAULT_TRIM_OFF);
        setTrimDirty(false);
        setSelectedRegionId(null);
        setSelectedCueId(null);
        setLastExport(null);
        setMixStates({});
        mixStatesRef.current = {};
      }

      showToast(`Música "${target.title}" excluída.`);
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
    } finally {
      setIsDeletingProject(false);
    }
  }, [isDeletingProject, openProjectIntoStudio, showToast]);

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
      if (appModeRef.current === "studio" && activeProjectRef.current) {
        studioMixByProjectRef.current[activeProjectRef.current.project_id] = mixStatesRef.current;
        savePersistedStudioMix(studioMixByProjectRef.current);
      }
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
        savePersistedStudioMix(studioMixByProjectRef.current);
      }
      projectSwitchAbortRef.current?.abort();
      const ctrl = new AbortController();
      projectSwitchAbortRef.current = ctrl;
      const myToken = ++projectSwitchTokenRef.current;
      try {
        const proj = await fetchProject(job.project_id, ctrl.signal);
        if (ctrl.signal.aborted || myToken !== projectSwitchTokenRef.current) return;
        await openProjectIntoStudio(proj, Date.now());
      } catch (err) {
        if (!ctrl.signal.aborted && myToken === projectSwitchTokenRef.current) {
          showToast(getFriendlyErrorMessage(err), true);
        }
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

  const refreshAudioOutputs = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine) return;
    const list = await engine.enumerateAudioOutputs();
    setAudioOutputs(list);
    setSelectedOutputId(engine.getOutputDeviceId());
  }, []);

  const handleOpenStageSettings = useCallback(() => {
    setStageSettingsOpen(true);
    setGuideVolume(engineRef.current?.getGuideVolume() ?? 0.501);
    void refreshAudioOutputs();
  }, [refreshAudioOutputs]);

  const handleChangeMusicalKey = useCallback(
    async (key: string | null) => {
      const proj = activeProjectRef.current;
      if (!proj) return;
      try {
        const updated = await updateProjectKey(proj.project_id, key);
        projectCacheRef.current.set(updated.project_id, updated);
        setActiveProject(updated);
        setProjects((prev) => prev.map((p) => (p.project_id === updated.project_id ? updated : p)));
      } catch (err) {
        showToast(getFriendlyErrorMessage(err), true);
      }
    },
    [showToast]
  );

  const handleDetectProjectKey = useCallback(
    async (force = true) => {
      const proj = activeProjectRef.current;
      if (!proj) return;
      setIsDetectingKey(true);
      try {
        const updated = await analyzeProjectKey(proj.project_id, force);
        projectCacheRef.current.set(updated.project_id, updated);
        if (activeProjectRef.current?.project_id === updated.project_id) {
          setActiveProject(updated);
        }
        setProjects((prev) => prev.map((p) => (p.project_id === updated.project_id ? updated : p)));
        if (force) {
          showToast(
            updated.musical_key
              ? `Tom detectado: ${updated.musical_key}${updated.processing_telemetry?.key_modulation_detected ? " (tom inicial)" : ""}.`
              : "Não foi possível detectar o tom."
          );
        }
      } catch (err) {
        if (force) {
          showToast(getFriendlyErrorMessage(err), true);
        }
      } finally {
        setIsDetectingKey(false);
      }
    },
    [showToast]
  );

  const handleChangeClickMultiplier = useCallback(
    async (regionId: string, mult: 0.5 | 1.0 | 2.0) => {
      const proj = activeProjectRef.current;
      if (!proj) return;
      const beforeRegs = draftRegionsRef.current;
      const optimisticRegs = beforeRegs.map((r) =>
        r.id === regionId ? { ...r, click_multiplier: mult } : r
      );
      setDraftRegions(optimisticRegs);
      setIsSavingClickMultiplier(true);
      try {
        const updated = await updateClickMultipliers(proj.project_id, { [regionId]: mult });
        const nextVer = bumpProjectVersion(updated.project_id);
        projectCacheRef.current.set(updated.project_id, updated);
        setActiveProject(updated);
        setProjects((prev) => prev.map((p) => (p.project_id === updated.project_id ? updated : p)));
        setDraftRegions((cur) =>
          cur.map((r) => {
            const srv = updated.regions.find((x) => x.id === r.id);
            return srv ? { ...r, click_multiplier: srv.click_multiplier ?? 1.0 } : r;
          })
        );
        await engineRef.current?.hotSwapTrack(updated.project_id, "click", nextVer, nextVer);
        const label = mult === 0.5 ? "÷2" : mult === 2.0 ? "×2" : "1×";
        showToast(`Pulso do Click ajustado para ${label}.`);
      } catch (err) {
        setDraftRegions(beforeRegs);
        showToast(getFriendlyErrorMessage(err), true);
      } finally {
        setIsSavingClickMultiplier(false);
      }
    },
    [bumpProjectVersion, showToast]
  );

  // Lazy auto-detect key on Studio open for never-analyzed library songs
  useEffect(() => {
    if (appMode !== "studio" || isPlaying || isLoadingAudio || isDetectingKey) return;
    if (!activeProject) return;
    if (activeProject.musical_key != null || activeProject.musical_key_source != null) return;
    if (backgroundJobs.isProjectBusy(activeProject.project_id)) return;
    if (autoKeyTriedRef.current.has(activeProject.project_id)) return;
    autoKeyTriedRef.current.add(activeProject.project_id);
    void handleDetectProjectKey(false);
  }, [
    appMode,
    isPlaying,
    isLoadingAudio,
    isDetectingKey,
    activeProject,
    backgroundJobs,
    handleDetectProjectKey,
  ]);

  const handleChangeTranspose = useCallback(
    async (semitones: number, transposeDrums: boolean) => {
      const proj = activeProjectRef.current;
      if (!proj) return;
      setTransposeUnavailableReason(null);
      try {
        const res = await transposeProject(proj.project_id, semitones, transposeDrums);
        if (res.status === 200 && res.project) {
          const updated = res.project;
          bumpProjectVersion(updated.project_id);
          projectCacheRef.current.set(updated.project_id, updated);
          setActiveProject(updated);
          setProjects((prev) => prev.map((p) => (p.project_id === updated.project_id ? updated : p)));
          const engine = engineRef.current;
          if (engine && !engine.getPlaying()) {
            const musicalTracks = updated.tracks.filter(
              (t) => t.id !== "click" && t.id !== "regencia" && t.id !== "regencia_original"
            );
            const batch = new Map<string, AudioBuffer>();
            for (const tr of musicalTracks) {
              const r = await fetch(
                trackWavUrl(updated.project_id, tr.id, getVersionKey(updated.project_id), semitones, transposeDrums)
              );
              if (r.ok) {
                batch.set(tr.id, await engine.decodeAudioBytes(await r.arrayBuffer()));
              }
            }
            engine.swapMusicalStemsBatch(batch, getVersionKey(updated.project_id), semitones);
          }
          showToast(
            semitones === 0
              ? "Tom restaurado para o original."
              : `Tom ajustado para ${semitones > 0 ? `+${semitones}` : semitones} st.`
          );
        } else if (res.status === 202 && res.job) {
          backgroundJobsRef.current.registerEnqueuedJob(res.job);
          showToast("Preparando novo tom...");
        }
      } catch (err) {
        const raw = err instanceof Error ? err.message : "";
        const msg = raw.toLowerCase().includes("indisponível")
          ? raw
          : getFriendlyErrorMessage(err);
        if (msg.toLowerCase().includes("indisponível")) {
          setTransposeUnavailableReason(msg);
        }
        showToast(msg, true);
      }
    },
    [bumpProjectVersion, getVersionKey, showToast]
  );

  const handleExportShowBackup = useCallback(
    async (mode: "metadata" | "full") => {
      const show = showModeRef.current.activeShow;
      if (!show) return;
      setIsExportingBackup(true);
      try {
        let outputPath: string | null = null;
        if (window.maestroDesktop?.saveBackupZip) {
          const safe = show.name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40) || "show";
          outputPath = await window.maestroDesktop.saveBackupZip(`${safe}.maestroshow.zip`);
          if (!outputPath) {
            setIsExportingBackup(false);
            return;
          }
        }
        const res = await exportShowBackup(show.show_id, {
          mode,
          include_raw_stems: false,
          output_path: outputPath,
        });
        if (res.download_url) {
          const a = document.createElement("a");
          a.href = res.download_url;
          a.download = res.filename;
          document.body.appendChild(a);
          a.click();
          a.remove();
        }
        showToast(
          mode === "metadata"
            ? "Pacote do show (somente ajustes) exportado!"
            : "Pacote completo do show exportado!"
        );
      } catch (err) {
        showToast(getFriendlyErrorMessage(err), true);
      } finally {
        setIsExportingBackup(false);
      }
    },
    [showToast]
  );

  const handleImportShowBackup = useCallback(
    async (file: File) => {
      setIsImportingBackup(true);
      try {
        const res = await importShowBackupFile(file, "create_new");
        const all = await fetchProjects();
        setProjects(all);
        await showModeRef.current.loadShows();
        showModeRef.current.selectShow(res.show.show_id);
        showToast(`Show "${res.show.name}" importado com sucesso!`);
      } catch (err) {
        showToast(getFriendlyErrorMessage(err), true);
      } finally {
        setIsImportingBackup(false);
      }
    },
    [showToast]
  );

  // Sync deferred transposition swap as soon as playback stops
  useEffect(() => {
    if (isPlaying || !pendingTransposeSwap) return;
    const { projectId, semitones, transposeDrums } = pendingTransposeSwap;
    setPendingTransposeSwap(null);
    const engine = engineRef.current;
    const proj = activeProjectRef.current;
    if (!engine || !proj || proj.project_id !== projectId) return;
    void (async () => {
      try {
        const musicalTracks = proj.tracks.filter(
          (t) => t.id !== "click" && t.id !== "regencia" && t.id !== "regencia_original"
        );
        const batch = new Map<string, AudioBuffer>();
        for (const tr of musicalTracks) {
          const r = await fetch(
            trackWavUrl(projectId, tr.id, getVersionKey(projectId), semitones, transposeDrums)
          );
          if (r.ok) {
            batch.set(tr.id, await engine.decodeAudioBytes(await r.arrayBuffer()));
          }
        }
        engine.swapMusicalStemsBatch(batch, getVersionKey(projectId), semitones);
        showToast("Novo tom aplicado!");
      } catch {
        // ignore
      }
    })();
  }, [isPlaying, pendingTransposeSwap, getVersionKey, showToast]);

  const handlePrevShowSongRef = useRef<() => void>(() => {});
  const handleNextShowSongRef = useRef<() => void>(() => {});
  useEffect(() => {
    handlePrevShowSongRef.current = handlePrevShowSong;
    handleNextShowSongRef.current = handleNextShowSong;
  }, [handlePrevShowSong, handleNextShowSong]);

  // Attach Wave 4 output-device fallback & Wave 3 queued-jump listener + Web MIDI
  useEffect(() => {
    const engine = engineRef.current;
    if (engine) {
      engine.setOutputDeviceFallbackListener((msg) => {
        setSelectedOutputId("");
        setAudioFallbackNotice(msg);
        showToast(msg, true);
      });
      engine.setQueuedJumpListener((targetSec) => {
        if (targetSec === null) {
          setQueuedRegionId(null);
          return;
        }
        const reg = activeProjectRef.current?.regions.find(
          (r) => Math.abs(r.start_time_quant - targetSec) < 0.05
        );
        setQueuedRegionId(reg?.id ?? null);
      });
    }
    const midi = new MidiController({
      onAction: (action, edge) => {
        const eng = engineRef.current;
        if (!eng) return;
        if (action === "play_pause" && edge === "rising") {
          if (eng.getPlaying()) eng.pause();
          else void eng.play();
        } else if (action === "panic_fade" && edge === "rising") {
          eng.triggerPanicFade(2.5, showModeRef.current.activeShow?.keep_guides_on_panic !== false);
        } else if (action === "next_song" && edge === "rising") {
          handleNextShowSongRef.current();
        } else if (action === "prev_song" && edge === "rising") {
          handlePrevShowSongRef.current();
        } else if (action === "toggle_section_loop") {
          if (edge === "falling") {
            eng.exitSectionLoopAtBoundary(activeProjectRef.current?.bar_start_times_quant);
            setLoopExiting(true);
          } else {
            setLoopRegion((v) => !v);
          }
        } else if (action === "jump_next_section" && edge === "rising") {
          const proj = activeProjectRef.current;
          if (!proj || proj.regions.length === 0) return;
          const nowT = eng.getCurrentTime();
          const nxt = proj.regions.find((r) => r.start_time_quant > nowT + 0.15) ?? proj.regions[0];
          eng.queueSectionJump(nxt.start_time_quant, "bar", proj.bar_start_times_quant);
        } else if (action === "jump_prev_section" && edge === "rising") {
          const proj = activeProjectRef.current;
          if (!proj || proj.regions.length === 0) return;
          const nowT = eng.getCurrentTime();
          const prevs = proj.regions.filter((r) => r.start_time_quant < nowT - 0.5);
          const target = prevs.length > 0 ? prevs[prevs.length - 1] : proj.regions[0];
          eng.queueSectionJump(target.start_time_quant, "bar", proj.bar_start_times_quant);
        }
      },
      onLearnCaptured: (_mapping, replaced) => {
        setMidiLearningAction(null);
        setMidiMappings(midi.getMappings());
        showToast(replaced ? "Botão reatribuído (substituiu o anterior)." : "Botão configurado!");
      },
      onDevicesChanged: (devs) => setMidiDevices(devs),
    });
    midiControllerRef.current = midi;
    setMidiMappings(midi.getMappings());
    void midi.init();
    return () => {
      midi.dispose();
      midiControllerRef.current = null;
      engineRef.current?.setOutputDeviceFallbackListener(undefined);
      engineRef.current?.setQueuedJumpListener(undefined);
    };
  }, [showToast]);

  // Keep loop region to Web Audio Engine
  useEffect(() => {
    if (!engineRef.current || !activeProject) return;
    const targetReg =
      activeProject.regions.find((r) => r.id === selectedRegionId) ?? activeProject.regions[0];
    if (loopRegion && targetReg) {
      setLoopExiting(false);
      engineRef.current.setSectionLoop(
        true,
        targetReg.start_time_quant,
        targetReg.end_time_quant,
        activeProject.bar_start_times_quant
      );
    } else {
      setLoopExiting(false);
      engineRef.current.setSectionLoop(false, 0, 0);
    }
  }, [loopRegion, selectedRegionId, activeProject]);

  const applyRestoredStudioState = useCallback(
    (state: StudioHistoryState, actionVerb: "Desfeito" | "Refeito", label: string) => {
      const proj = activeProjectRef.current;
      if (!proj) return;
      if (state.domain === "regencia") {
        const leadInSec = proj.count_in_duration_sec ?? 0;
        const trimmedBars = proj.trimmed_leading_bars ?? 0;
        const activeView = projectActiveViewForTrim(
          proj.regions,
          [],
          trimmedBars,
          leadInSec,
          proj.total_duration_sec
        );
        const projected = state.cues.map((cue) => {
          const leadBeats = cue.cue_kind === "count_in" ? 0 : cue.lead_beats;
          const regsForCue = cue.event_bar < 0 ? activeView.regions : proj.regions;
          const times = computeCueTimes(cue.event_bar, cue.event_beat, leadBeats, regsForCue);
          return {
            ...cue,
            time_quant: times.time_quant,
            speak_time_quant: times.speak_time_quant,
          };
        });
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
      } else if (state.domain === "track_dsp") {
        const nextDsp = cloneStudioValue(state.trackDsp);
        trackDspMapRef.current = nextDsp;
        setTrackDspMap(nextDsp);
        engineRef.current?.setTrackDspMap(nextDsp);
        if (proj.project_id) {
          scheduleProjectDspSave(proj.project_id, nextDsp, 0);
        }
        showToast(`${actionVerb}: ${label}`);
      }
    },
    [showToast]
  );

  const flushProjectDspSave = useCallback(async (opts?: { force?: boolean }) => {
    if (dspSaveInFlightRef.current) return;
    if (!opts?.force && (isPlayingRef.current || appModeRef.current === "show")) return;
    const pending = dspSavePendingRef.current;
    if (!pending) return;
    if (dspSaveTimerRef.current !== null) {
      window.clearTimeout(dspSaveTimerRef.current);
      dspSaveTimerRef.current = null;
    }
    dspSavePendingRef.current = null;
    dspSaveInFlightRef.current = true;
    try {
      const updated = await updateProjectDsp(pending.projectId, pending.map);
      setProjects((prev) =>
        prev.map((p) => (p.project_id === updated.project_id ? updated : p))
      );
      setActiveProject((prev) =>
        prev && prev.project_id === updated.project_id ? updated : prev
      );
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
    } finally {
      dspSaveInFlightRef.current = false;
      if (dspSavePendingRef.current) {
        void flushProjectDspSave();
      }
    }
  }, [showToast]);
  flushProjectDspSaveRef.current = flushProjectDspSave;

  const scheduleProjectDspSave = useCallback(
    (projectId: string, nextMap: Record<string, TrackDspSettings>, delayMs = 280) => {
      dspSavePendingRef.current = { projectId, map: cloneStudioValue(nextMap) };
      if (dspSaveTimerRef.current !== null) {
        window.clearTimeout(dspSaveTimerRef.current);
      }
      dspSaveTimerRef.current = window.setTimeout(() => {
        dspSaveTimerRef.current = null;
        void flushProjectDspSave();
      }, delayMs);
    },
    [flushProjectDspSave]
  );

  const handleChangeTrackDsp = useCallback(
    (trackId: string, nextCfg: TrackDspSettings, coalesceKey?: string) => {
      const proj = activeProjectRef.current;
      if (!proj) return;
      const before = trackDspMapRef.current;
      const after = { ...before, [trackId]: nextCfg };
      trackDspMapRef.current = after;
      setTrackDspMap(after);
      engineRef.current?.setTrackDsp(trackId, nextCfg);
      if (!studioHistoryRef.current.hasActiveGesture()) {
        if (coalesceKey) {
          studioHistoryRef.current.recordTrackDspCoalesced(
            coalesceKey,
            "Ajustar tratamento da faixa",
            before,
            after
          );
        } else {
          studioHistoryRef.current.pushTrackDsp("Ajustar tratamento da faixa", before, after);
        }
      }
      scheduleProjectDspSave(proj.project_id, after);
    },
    [scheduleProjectDspSave]
  );

  const activeTreatmentTrackIds = useMemo(() => {
    const s = new Set<string>();
    for (const [tid, cfg] of Object.entries(trackDspMap)) {
      if (isTrackDspActive(cfg)) s.add(tid);
    }
    return s;
  }, [trackDspMap]);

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
            volume: 1.0,
            pan: 0.0,
            muted: tr.muted ?? false,
            mono: false,
          };
          const ov = matchedItem?.mix_overrides?.[tr.id];
          baseMix[tr.id] = {
            volume: ov?.volume ?? def.volume,
            pan: ov?.pan ?? def.pan,
            muted: ov?.muted ?? def.muted,
            solo: Boolean(snap.soloMap[tr.id]),
            mono:
              !["click", "regencia", "regencia_original"].includes(tr.id) &&
              Boolean(ov?.mono ?? def.mono ?? false),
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
    if (appModeRef.current === "show" || showMasterModalOpen) {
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
    if (canceled) {
      if (canceled.domain === "mix" || canceled.domain === "track_dsp") {
        applyRestoredStudioState(canceled, "Desfeito", canceled.domain === "track_dsp" ? "Tratamento da faixa" : "Ajuste de mix");
        return;
      }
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
  }, [applyRestoredShowSnapshot, applyRestoredStudioState, isActiveProjectLocked, isTransitionBusy, showMasterModalOpen, showToast]);

  const handleGlobalRedo = useCallback(() => {
    if (appModeRef.current === "show" || showMasterModalOpen) {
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

  // Full conflict-free keyboard shortcuts dispatcher (ref-backed to avoid stale closures)
  const shortcutCtxRef = useRef<{
    toggleMute: (trackId: string) => void;
    stageSplit: () => void;
    panCenter: () => void;
    saveAll: () => void;
    addFreeCue: () => void;
    removeSelectedCue: () => void;
    toggleMode: () => void;
    toggleMasterRack: () => void;
    stepBar: (delta: number) => void;
    undo: () => void;
    redo: () => void;
    prevSong: () => void;
    nextSong: () => void;
  } | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      const isTextEditable = isTextEditableElement(target);
      const isFormSelect = tag === "SELECT";
      const key = e.key.toLowerCase();
      const mod = e.ctrlKey || e.metaKey;

      const anyBlockingModal = Boolean(
        showImportModal ||
        stageSettingsOpen ||
        pendingGuardAction ||
        showReseparateModal ||
        showResetCuesConfirmModal ||
        showDeleteProjectModal ||
        showDeleteShowModal
      );

      // Conflict-free Panic Fade-Out (Shift + Esc) ALWAYS runs FIRST, even over open modals or stage lock
      if (e.shiftKey && !e.altKey && !mod && e.key === "Escape") {
        e.preventDefault();
        engineRef.current?.triggerPanicFade(2.5, showModeRef.current.activeShow?.keep_guides_on_panic !== false);
        return;
      }

      // Escape closes open dialogs cleanly
      if (e.key === "Escape") {
        if (showShortcutsModal) {
          e.preventDefault();
          setShowShortcutsModal(false);
          return;
        }
        if (showResetCuesConfirmModal) {
          e.preventDefault();
          setShowResetCuesConfirmModal(false);
          return;
        }
        if (showDeleteProjectModal) {
          e.preventDefault();
          if (!isDeletingProject) setShowDeleteProjectModal(false);
          return;
        }
        if (showDeleteShowModal) {
          e.preventDefault();
          if (!isDeletingShow) setShowDeleteShowModal(false);
          return;
        }
        if (showReseparateModal) {
          e.preventDefault();
          if (!isStartingResep && !isSavingGuardAll) setShowReseparateModal(false);
          return;
        }
        if (showImportModal && (activeProject || backgroundJobs.jobs.length > 0)) {
          e.preventDefault();
          setShowImportModal(false);
          return;
        }
        if (pendingGuardAction) {
          e.preventDefault();
          if (!isSavingGuardAll) setPendingGuardAction(null);
          return;
        }
        if (autoAdvanceCountdown) {
          e.preventDefault();
          cancelAutoAdvance();
          return;
        }
      }

      // Help modal toggle (? or F1) blocked while any blocking modal is open
      if (e.key === "F1" || (e.key === "?" && !isTextEditable && !mod)) {
        if (anyBlockingModal) return;
        e.preventDefault();
        setShowShortcutsModal((v) => !v);
        return;
      }

      // Ctrl/Cmd + O opens Import modal (unless blocked by stage lock / live Show / guard modals)
      if (mod && !e.altKey && !e.shiftKey && key === "o") {
        if (anyBlockingModal || showShortcutsModal) return;
        if (stageLocked || (appMode === "show" && engineRef.current?.getPlaying())) return;
        e.preventDefault();
        setShowImportModal(true);
        return;
      }

      if (!activeProject || anyBlockingModal || showShortcutsModal) {
        return;
      }

      const ctx = shortcutCtxRef.current;

      // Undo / Redo (guarded while stage locked or playing in Show Mode)
      if (mod && !e.altKey && (key === "z" || (key === "y" && e.ctrlKey && !e.metaKey && !e.shiftKey))) {
        if (isTextEditable || stageLocked || (appMode === "show" && engineRef.current?.getPlaying())) return;
        e.preventDefault();
        if (key === "y" || e.shiftKey) ctx?.redo();
        else ctx?.undo();
        return;
      }

      // Allow Space playback auditioning even while Track/Show analog rack modal is open
      if (!mod && !e.altKey && e.code === "Space" && (activeDspTrackId || showMasterModalOpen)) {
        if (isTextEditable || isFormSelect || tag === "BUTTON" || target?.getAttribute("role") === "button") return;
        e.preventDefault();
        const now = performance.now();
        if (now - lastSpaceAtRef.current < 150) return;
        lastSpaceAtRef.current = now;
        if (engineRef.current?.getPlaying()) engineRef.current.pause();
        else void engineRef.current?.play();
        return;
      }

      // Shift + M toggles Master Rack modal cleanly (even while it is open)
      if (!mod && !e.altKey && e.shiftKey && key === "m" && !isTextEditable && !isFormSelect) {
        e.preventDefault();
        if (showMasterModalOpen) {
          setShowMasterModalOpen(false);
        } else {
          ctx?.toggleMasterRack();
        }
        return;
      }

      // Block conflicting single-letter/timeline shortcuts while either analog rack modal is open
      if (activeDspTrackId || showMasterModalOpen) {
        return;
      }

      // Ctrl/Cmd + S applies pending edits in Studio
      if (mod && !e.altKey && !e.shiftKey && key === "s") {
        e.preventDefault();
        if (appMode === "studio") ctx?.saveAll();
        return;
      }

      if (mod || e.altKey) return;

      if (e.code === "Space") {
        if (isTextEditable || isFormSelect) return;
        if (tag === "BUTTON" && !(appMode === "show" || stageLocked)) return;
        if (target?.getAttribute("role") === "button" && !(appMode === "show" || stageLocked)) return;
        e.preventDefault();
        const now = performance.now();
        if (now - lastSpaceAtRef.current < 150) return;
        lastSpaceAtRef.current = now;
        if (engineRef.current?.getPlaying()) engineRef.current.pause();
        else void engineRef.current?.play();
        return;
      }

      if (isTextEditable || isFormSelect || isInteractiveControl(target)) return;

      if (e.key === "Home" || e.key === "Enter") {
        if (stageLocked || (appMode === "show" && engineRef.current?.getPlaying())) return;
        e.preventDefault();
        engineRef.current?.stop();
        return;
      }

      if (e.code === "ArrowLeft" || e.code === "ArrowRight") {
        if (stageLocked || (appMode === "show" && engineRef.current?.getPlaying())) return;
        e.preventDefault();
        const delta = (e.code === "ArrowRight" ? 1 : -1) * (e.shiftKey ? 4 : 1);
        ctx?.stepBar(delta);
        return;
      }

      if (appMode === "show") {
        if (stageLocked) return;
        if (e.code === "ArrowUp" || e.key === "[") {
          e.preventDefault();
          ctx?.prevSong();
          return;
        }
        if (e.code === "ArrowDown" || e.key === "]") {
          e.preventDefault();
          ctx?.nextSong();
          return;
        }
      }

      // Single-letter & symbol shortcuts (stage-locked & live-Show guarded)
      const stageMutateBlocked = stageLocked || (appMode === "show" && Boolean(engineRef.current?.getPlaying()));
      if (key === "c") {
        if (!stageMutateBlocked) ctx?.toggleMute("click");
      } else if (key === "r") {
        if (!stageMutateBlocked) ctx?.toggleMute("regencia");
      } else if (key === "v") {
        if (!stageMutateBlocked) ctx?.toggleMute("vocals");
      } else if (key === "p") {
        if (!stageMutateBlocked) {
          if (e.shiftKey) ctx?.panCenter();
          else ctx?.stageSplit();
        }
      } else if (key === "m") {
        if (!engineRef.current?.getPlaying() && !stageLocked) ctx?.toggleMode();
      } else if (key === "l") {
        if (!stageLocked) setLoopRegion((v) => !v);
      } else if (appMode === "studio") {
        if (key === "n") {
          ctx?.addFreeCue();
        } else if (e.key === "Delete") {
          ctx?.removeSelectedCue();
        } else if (e.key === "+" || e.key === "=") {
          setZoomPps((z) => Math.min(180, z * 1.3));
        } else if (e.key === "-") {
          setZoomPps((z) => Math.max(10, z * 0.75));
        } else if (e.key === "0") {
          setZoomPps(26);
        } else if (e.key === "1") {
          setInspectorTab("regions");
        } else if (e.key === "2") {
          setInspectorTab("cues");
        } else if (e.key === "3") {
          setInspectorTab("export");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    appMode,
    activeProject,
    showImportModal,
    showShortcutsModal,
    stageSettingsOpen,
    pendingGuardAction,
    isSavingGuardAll,
    showReseparateModal,
    isStartingResep,
    showResetCuesConfirmModal,
    showDeleteProjectModal,
    isDeletingProject,
    showDeleteShowModal,
    isDeletingShow,
    stageLocked,
    backgroundJobs.jobs.length,
    autoAdvanceCountdown,
    cancelAutoAdvance,
    activeDspTrackId,
    showMasterModalOpen,
  ]);

  const overrideTrackIds = useMemo(() => {
    if (appMode !== "show" || !showMode.activeItem) return undefined;
    const keys = Object.keys(showMode.activeItem.mix_overrides || {});
    return keys.length > 0 ? new Set(keys) : undefined;
  }, [appMode, showMode.activeItem]);

  const handleChangeMix = useCallback(
    (trackId: string, patch: Partial<TrackMixState>) => {
      if (
        patch.muted !== undefined &&
        trackId !== "click" &&
        trackId !== "regencia" &&
        trackId !== "regencia_original"
      ) {
        preVsMuteSnapshotRef.current = null;
      }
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
          ...(beforeMix[trackId] ?? { volume: 0.85, pan: 0, muted: false, solo: false, mono: false }),
          ...patch,
        },
      };
      mixStatesRef.current = next;
      setMixStates(next);
      if (activeProject) {
        studioMixByProjectRef.current[activeProject.project_id] = next;
        schedulePersistStudioMix();
      }
      engineRef.current?.setMixStates(next);

      if (!studioHistoryRef.current.hasActiveGesture()) {
        if (patch.muted !== undefined || patch.solo !== undefined || patch.mono !== undefined) {
          const histLabel =
            patch.mono !== undefined
              ? patch.mono
                ? `Passar faixa para mono (${trName})`
                : `Passar faixa para estéreo (${trName})`
              : patch.muted !== undefined
                ? `Alternar mute (${trName})`
                : `Alternar solo (${trName})`;
          studioHistoryRef.current.pushMix(
            histLabel,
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
      const cur = next[tr.id] ?? { volume: 1.0, pan: 0, muted: false, solo: false };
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
      const cur = next[tr.id] ?? { volume: 1.0, pan: 0, muted: false, solo: false };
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
      const origCue = beforeCues.find((c) => c.id === cueId);
      const isCountIn = origCue?.cue_kind === "count_in";
      const leadBeats = isCountIn ? 0 : origCue?.lead_beats ?? 2;
      const trimmedBars = Math.max(0, activeProject.trimmed_leading_bars ?? 0);
      let storedPatch = patch;
      if (patch.event_bar < 0) {
        // Negative-bar cues are invariant to trimmed_leading_bars (anchored backward from active Bar 1)
        const activeView = projectActiveViewForTrim(
          draftRegionsRef.current,
          [],
          trimmedBars,
          activeProject.count_in_duration_sec,
          activeProject.total_duration_sec
        );
        const times = computeCueTimes(
          patch.event_bar,
          patch.event_beat,
          leadBeats,
          activeView.regions
        );
        storedPatch = {
          event_bar: patch.event_bar,
          event_beat: patch.event_beat,
          time_quant: times.time_quant,
          speak_time_quant: times.speak_time_quant,
        };
      } else if (trimmedBars > 0) {
        const origBar = patch.event_bar + trimmedBars;
        const times = computeCueTimes(
          origBar,
          patch.event_beat,
          leadBeats,
          draftRegionsRef.current
        );
        storedPatch = {
          event_bar: origBar,
          event_beat: patch.event_beat,
          time_quant: times.time_quant,
          speak_time_quant: times.speak_time_quant,
        };
      }
      const nextCues = beforeCues.map((c) => (c.id === cueId ? { ...c, ...storedPatch } : c));
      studioHistoryRef.current.pushRegencia(
        isCountIn ? "Mover contagem" : "Mover aviso",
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
      if (activeProject.trimmed_leading_bars || nextCues.some((c) => c.event_bar < 0)) {
        const activeView = projectActiveViewForTrim(
          draftRegionsRef.current,
          [],
          activeProject.trimmed_leading_bars ?? 0,
          activeProject.count_in_duration_sec ?? 0,
          activeProject.total_duration_sec
        );
        nextCues = nextCues.map((c) => {
          if (c.event_bar >= 0) return c;
          const leadBeats = c.cue_kind === "count_in" ? 0 : c.lead_beats;
          const times = computeCueTimes(c.event_bar, c.event_beat, leadBeats, activeView.regions);
          return { ...c, time_quant: times.time_quant, speak_time_quant: times.speak_time_quant };
        });
      }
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

  const handleCloudUpdated = useCallback((next: CloudHealthInfo) => {
    setHealth((prev) => (prev ? { ...prev, cloud: next } : prev));
  }, []);

  const handleUploadFile = async (
    file: File,
    title: string,
    config: ProcessingConfig,
    options?: {
      skipSeparation?: boolean;
      splitChannelMusicSide?: "left" | "right" | null;
      batchId?: string;
      maxAttempts?: number;
    }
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
          batch_id: options?.batchId ?? null,
        }
      );
      showToast(`"${title}" adicionada à fila de preparo!`);
      return true;
    } catch (err) {
      showToast(getFriendlyErrorMessage(err), true);
      return false;
    }
  };

  const handleSubmitBatch = async (
    items: Array<{ file: File; title: string }>,
    config: ProcessingConfig,
    options: {
      skipSeparation?: boolean;
      splitChannelMusicSide?: "left" | "right" | null;
      onProgress?: (current: number, total: number) => void;
    }
  ): Promise<{
    submittedCount: number;
    failedIndexes: Record<number, string>;
    errorMessage?: string | null;
  }> => {
    const totalBytes = items.reduce((acc, it) => acc + it.file.size, 0);
    try {
      const pf = await preflightBatchImport(items.length, totalBytes, config.separation_engine);
      if (!pf.ok) {
        return {
          submittedCount: 0,
          failedIndexes: {},
          errorMessage:
            pf.reason || "Não há espaço suficiente para enviar todas as músicas agora.",
        };
      }
    } catch (err) {
      return {
        submittedCount: 0,
        failedIndexes: {},
        errorMessage: getFriendlyErrorMessage(err),
      };
    }

    const batchId = `batch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const failedIndexes: Record<number, string> = {};
    let submittedCount = 0;

    for (let i = 0; i < items.length; i += 1) {
      options.onProgress?.(i + 1, items.length);
      const item = items[i];
      try {
        const res = await uploadSongProject(item.file, item.title, config, {
          skipSeparation: options.skipSeparation,
          splitChannelMusicSide: options.splitChannelMusicSide,
          batchId,
          maxAttempts: 3,
        });
        backgroundJobs.registerEnqueuedJob(
          res.job ?? {
            job_id: res.job_id,
            project_id: res.project_id,
            title: item.title,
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
            batch_id: batchId,
          }
        );
        submittedCount += 1;
      } catch (err) {
        failedIndexes[i] = getFriendlyErrorMessage(err);
      }
    }

    if (submittedCount > 0) {
      showToast(
        submittedCount === 1
          ? "1 música adicionada à fila de preparo!"
          : `${submittedCount} músicas adicionadas à fila de preparo!`
      );
    }
    return { submittedCount, failedIndexes };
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

  const handleGlobalTrackTrimChange = useCallback((db: number) => {
    const clamped = Math.max(-24, Math.min(0, Math.round((Number.isFinite(db) ? db : -6) / 3) * 3));
    setGlobalTrackTrimDb(clamped);
    engineRef.current?.setGlobalTrackTrimDb(clamped);
    try {
      window.localStorage.setItem("maestro_vs_global_track_trim_db", String(clamped));
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    engineRef.current?.setGlobalTrackTrimDb(globalTrackTrimDb);
  }, [globalTrackTrimDb, audioEngine]);

  useEffect(() => {
    try {
      window.localStorage.setItem("maestro_vs_track_header_width", String(trackHeaderWidth));
    } catch {
      // ignore
    }
  }, [trackHeaderWidth]);

  useEffect(() => {
    try {
      window.localStorage.setItem("maestro_vs_inspector_width", String(inspectorWidth));
    } catch {
      // ignore
    }
  }, [inspectorWidth]);

  useEffect(() => {
    try {
      window.localStorage.setItem("maestro_vs_sidebar_side", sidebarSide);
    } catch {
      // ignore
    }
  }, [sidebarSide]);

  const handleToggleSidebarSide = useCallback(() => {
    setSidebarSide((s) => (s === "right" ? "left" : "right"));
  }, []);

  const handleSidebarResizeDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    setSidebarResizing({ pointerId: e.pointerId, startX: e.clientX, startW: inspectorWidth });
  };

  const handleSidebarResizeMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!sidebarResizing || e.pointerId !== sidebarResizing.pointerId) return;
    const dx = e.clientX - sidebarResizing.startX;
    const delta = sidebarSide === "right" ? -dx : dx;
    setInspectorWidth(Math.max(260, Math.min(520, Math.round(sidebarResizing.startW + delta))));
  };

  const handleSidebarResizeUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!sidebarResizing || e.pointerId !== sidebarResizing.pointerId) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    setSidebarResizing(null);
  };

  const handleChangeClick = useCallback(
    (cs: ClickSettings) => {
      if (!activeProject) return;
      const before = draftClickRef.current;
      if (before && !studioValuesEqual(before, cs) && !studioHistoryRef.current.hasActiveGesture()) {
        studioHistoryRef.current.pushClick("Alterar configurações do click", before, cs);
      }
      draftClickRef.current = cs;
      setDraftClick(cs);
      setClickDirty(!studioValuesEqual(cs, activeProject.config.click));
    },
    [activeProject]
  );

  const handleClickGestureStart = useCallback(() => {
    if (draftClickRef.current) {
      studioHistoryRef.current.beginClickGesture("click:stop", draftClickRef.current);
    }
  }, []);

  const handleClickGestureEnd = useCallback((label: string) => {
    if (draftClickRef.current) {
      studioHistoryRef.current.commitClickGesture("click:stop", label, draftClickRef.current);
    }
  }, []);

  const handleClickGestureCancel = useCallback(() => {
    studioHistoryRef.current.cancelGesture("click:stop");
  }, []);

  const handleDiscardClick = useCallback(() => {
    if (!activeProject) return;
    draftClickRef.current = activeProject.config.click;
    setDraftClick(activeProject.config.click);
    setClickDirty(false);
    showToast("Ajustes do Click cancelados.");
  }, [activeProject, showToast]);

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
        draftClickRef.current = updated.config.click;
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
    const firstBeatSec = activeProject.beat_times_orig?.[0] ?? 0;
    const firstBeatSample = Math.max(0, Math.min(srcSamples - 1, Math.round(firstBeatSec * sr)));
    const minSpanSamples = Math.min(Math.max(1, srcSamples - 1), sr);
    const committedStartSample = resolveCommittedStartSample(
      activeProject.config.trim,
      activeProject.trim_analysis?.auto_start_sample ?? 0,
      firstBeatSample,
      srcSamples,
      minSpanSamples
    );
    const pStart =
      startS <= committedStartSample + 100 || (draftTrim.extra_head_beats ?? 0) > 0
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
      await flushProjectDspSaveRef.current({ force: true });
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
    const activeViewForPreload = projectActiveViewForTrim(
      activeProject.regions,
      draftCues,
      activeProject.trimmed_leading_bars ?? 0,
      activeProject.count_in_duration_sec,
      activeProject.total_duration_sec
    );
    for (const tok of extractRequiredCountInTokens(activeViewForPreload.cues, activeViewForPreload.regions)) {
      addNeed(tok.text, tok.rate);
    }
    for (const c of draftCues) {
      if (c.enabled && c.cue_kind !== "count_in" && c.text.trim()) {
        addNeed(c.text, rate);
      }
    }

    const activePhraseKeys = needed.map((n) => normalizePhraseKey(n.rate, n.text));
    engine.pinRegenciaClipKeys(activePhraseKeys);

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
              if (!cancelled) {
                console.warn(
                  "[regencia] sparse playback fallback: clip fetch failed",
                  meta.phrase_key,
                  res.status
                );
                setRegenciaSparseReady(false);
              }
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
      } catch (err) {
        if (!cancelled) {
          console.warn(
            "[regencia] sparse playback fallback: manifest fetch failed",
            missing.map((m) => `${m.rate}|${m.text}`),
            err
          );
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
    activeProject?.trimmed_leading_bars,
    draftRegencia?.voice,
    draftRegencia?.speech_rate,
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

  const buildScheduleResultForCues = useCallback(
    (cuesList: CueEvent[]) => {
      if (!activeProject || !draftRegencia) return null;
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
      const activeView = projectActiveViewForTrim(
        activeProject.regions,
        cuesList,
        activeProject.trimmed_leading_bars ?? 0,
        activeProject.count_in_duration_sec,
        activeProject.total_duration_sec
      );
      return buildRegenciaScheduleWithResult({
        cues: activeView.cues,
        regions: activeView.regions,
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

  const committedScheduleResult = useMemo(
    () => buildScheduleResultForCues(draftCues),
    [buildScheduleResultForCues, draftCues]
  );

  const upcomingCue = useMemo(() => {
    if (!activeProject) return null;
    const outSet = new Set(committedScheduleResult?.out_of_window_ids ?? []);
    const spans = committedScheduleResult?.block_spans_by_cue_id ?? {};
    const enabled = draftCues.filter((c) => c.enabled && !outSet.has(c.id));
    const hit = enabled.find((c) => {
      if (c.cue_kind === "count_in") {
        const sp = spans[c.id];
        const end = sp ? sp.end_sec : c.time_quant + getCountInSpanBeats(c.count_in_pattern, activeProject.regions[0]?.time_signature_num ?? 4) * 0.5;
        return currentTime >= (sp ? sp.start_sec : c.time_quant) - 0.15 && currentTime <= end + 0.2;
      }
      return currentTime >= c.speak_time_quant - 0.15 && currentTime <= c.time_quant + 0.8;
    });
    if (hit) return hit;
    return enabled.find((c) => c.speak_time_quant > currentTime && c.speak_time_quant - currentTime < 3.5) ?? null;
  }, [activeProject, draftCues, currentTime, committedScheduleResult]);

  const committedRegenciaSchedule = useMemo(
    () => (regenciaSparseReady && committedScheduleResult ? committedScheduleResult.clips : []),
    [regenciaSparseReady, committedScheduleResult]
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
    const sched = dragCuePreview
      ? (buildScheduleResultForCues(effectiveCues)?.clips ?? [])
      : committedRegenciaSchedule;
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
    buildScheduleResultForCues,
    committedRegenciaSchedule,
    clipLookupMaps.miniPeaks,
  ]);

  const handlePreviewCountIn = useCallback(
    async (
      steps: Array<{ word: string; rate: string; beatOffset: number }>,
      bpm: number
    ) => {
      const engine = engineRef.current;
      if (!activeProject || !draftRegencia || !engine) return;
      const voice = draftRegencia.voice;
      const sr = activeProject.sample_rate || 44100;
      const beatDur = 60 / Math.max(30, bpm);
      const rate = bpmToCountInRate(bpm);
      const missing = steps
        .filter((s) => !engine.hasRegenciaClipBuffer(normalizePhraseKey(s.rate || rate, s.word)))
        .map((s) => ({ text: s.word, rate: s.rate || rate }));
      if (missing.length > 0) {
        try {
          const metas = await fetchVoiceClipManifest(voice, rate, sr, missing);
          for (const meta of metas) {
            const fullKey = `${voice}|${sr}|${meta.rate}|${meta.text.toLowerCase()}`;
            regenciaClipMetaRef.current.set(fullKey, meta);
            if (!engine.hasRegenciaClipBuffer(meta.phrase_key)) {
              const res = await fetch(voiceClipUrl(meta.key));
              if (!res.ok) throw new Error(`HTTP ${res.status}`);
              const buf = await engine.decodeAudioBytes(await res.arrayBuffer());
              engine.setRegenciaClipBuffer(meta.phrase_key, buf);
            }
          }
          setClipMetaVersion((v) => v + 1);
        } catch {
          showToast("Não foi possível carregar os clipes de voz para a prévia.", true);
          return;
        }
      }
      const seq = steps.map((s, idx) => {
        const nextOffset = idx + 1 < steps.length ? steps[idx + 1].beatOffset : s.beatOffset + 1;
        const slotGap = Math.max(0.05, (nextOffset - s.beatOffset) * beatDur);
        return {
          phraseKey: normalizePhraseKey(s.rate || rate, s.word),
          offsetSec: s.beatOffset * beatDur,
          maxDurSec: Math.min(Math.max(0.05, slotGap - 0.02), beatDur * 0.85),
        };
      });
      await engine.playCountInSequencePreview(seq);
    },
    [activeProject, draftRegencia, showToast]
  );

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
    const activeView = projectActiveViewForTrim(
      draftRegions,
      draftCues,
      activeProject.trimmed_leading_bars ?? 0,
      activeProject.count_in_duration_sec,
      activeProject.total_duration_sec
    );
    return {
      ...activeProject,
      tracks,
      regions: activeView.regions,
      cues: activeView.cues,
    };
  }, [activeProject, draftRegions, draftCues, liveRegenciaPeaks]);

  // Keep song loudness normalization trim, track DSP, master chain & stage output router synced
  useEffect(() => {
    const rawMap = activeProject?.track_dsp ?? {};
    const nextDsp: Record<string, TrackDspSettings> = {};
    for (const [k, v] of Object.entries(rawMap)) {
      nextDsp[k] = normalizeTrackDsp(v);
    }
    trackDspMapRef.current = nextDsp;
    setTrackDspMap(nextDsp);
    engineRef.current?.setTrackDspMap(nextDsp);
    setActiveDspTrackId(null);
  }, [activeProject?.project_id]);

  const handleOpenMasterRack = useCallback(async () => {
    if (showModeRef.current.activeShow) {
      setShowMasterModalOpen(true);
      return;
    }
    if (creatingDefaultShowPromiseRef.current) {
      const existing = await creatingDefaultShowPromiseRef.current;
      if (existing) setShowMasterModalOpen(true);
      return;
    }
    const promise = (async (): Promise<ShowPlan | null> => {
      const loaded = await showModeRef.current.loadShows();
      if (showModeRef.current.activeShow) {
        return showModeRef.current.activeShow;
      }
      if (loaded.length > 0) {
        showModeRef.current.selectShow(loaded[0].show_id);
        return loaded[0];
      }
      return showModeRef.current.createNewShow(
        "Show Principal",
        activeProject ? [activeProject] : []
      );
    })();
    creatingDefaultShowPromiseRef.current = promise;
    try {
      const resolvedShow = await promise;
      if (resolvedShow) {
        setShowMasterModalOpen(true);
      }
    } finally {
      creatingDefaultShowPromiseRef.current = null;
    }
  }, [activeProject]);

  // Gate audio worklet meter messages so idle playback sends zero postMessages when racks are closed
  useEffect(() => {
    const engine = engineRef.current as (MultitrackAudioEngine & {
      setDspMetersActive?: (active: boolean) => void;
    }) | null;
    engine?.setDspMetersActive?.(Boolean(activeDspTrackId || showMasterModalOpen));
  }, [activeDspTrackId, showMasterModalOpen, audioEngine]);

  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    const useShowMaster =
      Boolean(showMode.activeShow) && (appMode === "show" || previewShowMasterInStudio);
    engine.setMasterChain(useShowMaster ? (showMode.activeShow?.master_chain ?? null) : null);
    engine.setStageOutputMode(
      appMode === "show" ? (showMode.activeShow?.stage_output_mode ?? "stereo") : "stereo"
    );
  }, [
    appMode,
    audioEngine,
    previewShowMasterInStudio,
    showMode.activeShow?.master_chain,
    showMode.activeShow?.stage_output_mode,
  ]);

  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    const useShowMaster =
      Boolean(showMode.activeShow) && (appMode === "show" || previewShowMasterInStudio);
    if (useShowMaster && activeProject && showMode.activeShow) {
      const { loudnessLufs, truePeakDb } = resolveProjectEffectiveLoudness(activeProject);
      const limiterActive = Boolean(
        showMode.activeShow.master_chain?.enabled &&
          showMode.activeShow.master_chain.limiter_enabled
      );
      const ceilingDbtp = showMode.activeShow.master_chain?.limiter_ceiling_dbtp ?? -1.0;
      const maxBoostDb = showMode.activeShow.master_chain?.max_boost_db ?? 6.0;
      const manualTrimDb =
        appMode === "show" ? (showMode.activeItem?.manual_trim_db ?? 0) : 0;
      const trimDb = computeShowTrimDb(
        loudnessLufs,
        truePeakDb,
        showMode.activeShow.target_lufs ?? null,
        manualTrimDb,
        ceilingDbtp,
        limiterActive,
        maxBoostDb
      );
      engine.setSongLoudnessTrimDb(trimDb);
    } else {
      engine.setSongLoudnessTrimDb(0);
    }
  }, [
    appMode,
    audioEngine,
    previewShowMasterInStudio,
    activeProject,
    showMode.activeShow?.target_lufs,
    showMode.activeShow?.master_chain,
    showMode.activeItem?.manual_trim_db,
  ]);

  useEffect(() => {
    const useShowMaster =
      Boolean(showMode.activeShow) && (appMode === "show" || previewShowMasterInStudio);
    if (!useShowMaster || !activeProject || showMode.activeShow?.target_lufs == null) return;
    const { loudnessLufs } = resolveProjectEffectiveLoudness(activeProject);
    if (loudnessLufs !== null) return;
    const pid = activeProject.project_id;
    if (loudnessAnalyzeRequestedRef.current.has(pid)) return;
    loudnessAnalyzeRequestedRef.current.add(pid);
    void analyzeProjectLoudness(pid)
      .then((updated) => {
        projectCacheRef.current.set(updated.project_id, updated);
        setProjects((prev) =>
          prev.map((p) => (p.project_id === updated.project_id ? updated : p))
        );
        setActiveProject((cur) =>
          cur && cur.project_id === updated.project_id ? updated : cur
        );
      })
      .catch(() => {
        loudnessAnalyzeRequestedRef.current.delete(pid);
      });
  }, [
    appMode,
    previewShowMasterInStudio,
    activeProject,
    showMode.activeShow?.target_lufs,
  ]);

  // Clear stageLock when leaving Show Mode and invalidate preload cache on Show->Studio
  useEffect(() => {
    if (appMode === "studio") {
      setStageLocked(false);
      cancelAutoAdvance();
      engineRef.current?.invalidateCache();
    } else {
      setShowHudOpen(true);
    }
  }, [appMode, cancelAutoAdvance]);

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

  shortcutCtxRef.current = {
    toggleMute: (trackId: string) => {
      if (!activeProject) return;
      if (!activeProject.tracks.some((t) => t.id === trackId)) return;
      const cur = mixStatesRef.current[trackId];
      handleChangeMix(trackId, { muted: !cur?.muted });
    },
    stageSplit: () => handleApplyStageSplit(),
    panCenter: () => handleResetStereoPan(),
    saveAll: () => {
      if (!activeProject || isActiveProjectLocked) return;
      if (trimDirty) void handleApplyTrim();
      else if (regionsDirty) void handleApplyQuantization();
      else if (clickDirty) void handleApplyClick();
      else void regenciaAutoSave.flush();
    },
    addFreeCue: () => {
      if (!activeProject || isActiveProjectLocked || regionsTimingDirtyRef.current) return;
      const firstReg = activeProject.regions[0];
      const nBeats = firstReg?.time_signature_num ?? 4;
      const leadInBeats =
        activeProject.lead_in_beats && activeProject.lead_in_beats > 0
          ? activeProject.lead_in_beats
          : (activeProject.lead_in_bars ?? activeProject.count_in_bars) * nBeats;
      const bar =
        currentBarBeat.bar < 0 && leadInBeats > 0
          ? currentBarBeat.bar
          : Math.max(1, Math.min(activeProject.total_bars, currentBarBeat.bar));
      const beat = Math.max(1, currentBarBeat.beat);
      const times = computeCueTimes(bar, beat, 2, draftRegionsRef.current);
      const newCue: CueEvent = {
        id: `cue_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        text: "Atenção",
        display_label: "Novo Aviso",
        category: "personalizado",
        cue_kind: "spoken",
        count_in_pattern: null,
        event_bar: bar,
        event_beat: beat,
        lead_beats: 2,
        time_quant: times.time_quant,
        speak_time_quant: times.speak_time_quant,
        enabled: true,
        auto_detected: false,
        confidence: 1.0,
      };
      handleChangeCues([...draftCuesRef.current, newCue], {
        label: `Adicionar aviso (${newCue.display_label})`,
        debounceMs: 0,
      });
      setSelectedCueId(newCue.id);
      setInspectorTab("cues");
    },
    removeSelectedCue: () => {
      if (!activeProject || isActiveProjectLocked || regionsTimingDirtyRef.current || !selectedCueId) return;
      const target = draftCuesRef.current.find((c) => c.id === selectedCueId);
      if (!target) return;
      handleChangeCues(
        draftCuesRef.current.filter((c) => c.id !== selectedCueId),
        { label: `Remover aviso (${target.display_label})`, debounceMs: 0 }
      );
    },
    toggleMode: () => {
      void handleRequestModeChange(appMode === "studio" ? "show" : "studio");
    },
    toggleMasterRack: () => {
      void handleOpenMasterRack();
    },
    stepBar: (delta: number) => {
      if (!activeProject) return;
      const starts = activeProject.bar_start_times_quant;
      if (!starts || starts.length === 0) {
        const cur = engineRef.current?.getCurrentTime() ?? 0;
        engineRef.current?.seek(Math.max(0, Math.min(activeProject.total_duration_sec, cur + delta * 2)));
        return;
      }
      const cur = engineRef.current?.getCurrentTime() ?? 0;
      let idx = 0;
      for (let i = 0; i < starts.length; i++) {
        if (starts[i] <= cur + 0.08) idx = i;
        else break;
      }
      const targetIdx = Math.max(0, Math.min(starts.length - 1, idx + delta));
      engineRef.current?.seek(starts[targetIdx]);
    },
    undo: () => handleGlobalUndo(),
    redo: () => handleGlobalRedo(),
    prevSong: () => handlePrevShowSong(),
    nextSong: () => handleNextShowSong(),
  };

  return (
    <div className="studio-app">
      <TopTransportBar
        mode={appMode}
        modeSwitchDisabled={isTransitionBusy || stageLocked || (appMode === "show" && isPlaying)}
        onChangeMode={(m) => void handleRequestModeChange(m)}
        projects={projects}
        activeProject={activeProject}
        onSelectProject={(id) => void handleSelectProject(id)}
        onRequestDeleteProject={() => setShowDeleteProjectModal(true)}
        isDeletingProject={isDeletingProject}
        onOpenImport={() => setShowImportModal(true)}
        onOpenReseparate={() => setShowReseparateModal(true)}
        onOpenExportTab={() => setInspectorTab("export")}
        onOpenShortcuts={() => setShowShortcutsModal((v) => !v)}
        isPlaying={isPlaying}
        isLoadingAudio={isLoadingAudio}
        audioLoadProgress={audioLoadProgress}
        isActiveProjectLocked={isActiveProjectLocked}
        jobsPopoverSlot={jobsPopoverNode}
        cloudStatus={health?.cloud ?? null}
        onOpenCloudModal={() => setShowCloudModal(true)}
        currentTime={currentTime}
        currentBarBeat={currentBarBeat}
        activeRegion={activeRegion}
        upcomingCue={upcomingCue}
        loopRegion={loopRegion}
        stageLocked={stageLocked}
        panicActive={panicActive}
        onTogglePlay={() => {
          cancelAutoAdvance();
          if (isPlaying) engineRef.current?.pause();
          else void engineRef.current?.play();
        }}
        onStop={() => {
          cancelAutoAdvance();
          engineRef.current?.stop();
        }}
        onPanicFade={() => {
          cancelAutoAdvance();
          engineRef.current?.triggerPanicFade(
            2.5,
            showMode.activeShow?.keep_guides_on_panic !== false
          );
        }}
        onToggleStageLock={() => setStageLocked((v) => !v)}
        onToggleLoop={() => setLoopRegion((v) => !v)}
        masterVolume={masterVolume}
        masterRackEnabled={Boolean(showMode.activeShow?.master_chain?.enabled)}
        onOpenMasterRack={() => void handleOpenMasterRack()}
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
            onCancelAll={() => void backgroundJobs.cancelAll()}
            onRetry={(id) => void backgroundJobs.retry(id)}
            onOpenSong={(j) => void handleOpenJobResult(j)}
            onAddAnother={() => setShowImportModal(true)}
          />
        ) : (
          <Suspense fallback={null}>
            <ImportModal
              health={health}
              canClose={false}
              onClose={() => setShowImportModal(false)}
              onSubmitFile={handleUploadFile}
              onSubmitBatch={handleSubmitBatch}
              onSubmitMultitrack={handleImportMultitrack}
              onSubmitDemo={handleCreateDemo}
              onCloudUpdated={handleCloudUpdated}
              onNotify={showToast}
            />
          </Suspense>
        )
      ) : (
        <main
          className={`studio-body ${sidebarSide === "left" ? "sidebar-left" : ""}`}
          style={
            {
              "--track-header-width": `${trackHeaderWidth}px`,
              "--inspector-width": `${inspectorWidth}px`,
            } as React.CSSProperties
          }
        >
          {appMode === "show" && (showHudOpen || stageLocked) ? (
            <StageHud
              project={projectWithDrafts}
              activeSongItem={showMode.activeItem}
              nextSongTitle={(() => {
                const nxt = showMode.findNextPlayable(showMode.activeItemIndex);
                if (!nxt.item) return null;
                return projects.find((p) => p.project_id === nxt.item!.project_id)?.title ?? nxt.item.cached_title;
              })()}
              currentTime={currentTime}
              isPlaying={isPlaying}
              currentBar={currentBarBeat.bar}
              currentBeat={currentBarBeat.beat}
              timeSigNum={activeRegion?.time_signature_num ?? projectWithDrafts.regions[0]?.time_signature_num ?? 4}
              timeSigDen={activeRegion?.time_signature_den ?? projectWithDrafts.regions[0]?.time_signature_den ?? 4}
              currentBpm={activeRegion?.target_bpm ?? projectWithDrafts.average_bpm}
              currentRegion={activeRegion}
              nextRegion={(() => {
                if (!activeRegion) return null;
                const idx = projectWithDrafts.regions.findIndex((r) => r.id === activeRegion.id);
                return idx >= 0 && idx + 1 < projectWithDrafts.regions.length
                  ? projectWithDrafts.regions[idx + 1]
                  : null;
              })()}
              upcomingCue={upcomingCue}
              setlistRemainingSec={(() => {
                const show = showMode.activeShow;
                if (!show) return Math.max(0, projectWithDrafts.total_duration_sec - currentTime);
                let total = Math.max(0, projectWithDrafts.total_duration_sec - currentTime);
                for (let i = Math.max(0, showMode.activeItemIndex + 1); i < show.items.length; i++) {
                  const it = show.items[i];
                  if (it.type === "song") {
                    total += projects.find((p) => p.project_id === it.project_id)?.total_duration_sec ?? 0;
                  }
                }
                return total;
              })()}
              mixStates={mixStates}
              stageLocked={stageLocked}
              panicActive={panicActive}
              suppressedCueCount={committedScheduleResult?.suppressed_cue_ids.length ?? 0}
              loopRegionId={loopRegion ? (activeRegion?.id ?? null) : null}
              loopExiting={loopExiting}
              queuedRegionId={queuedRegionId}
              onToggleTrackMute={(tid) => {
                const st = mixStatesRef.current[tid] ?? mixStates[tid];
                if (st) handleChangeMix(tid, { muted: !st.muted });
              }}
              onToggleVsMute={() => {
                const beforeMix = mixStatesRef.current;
                const curItemId = showMode.activeItemId ?? null;
                const savedSnap =
                  preVsMuteSnapshotRef.current &&
                  preVsMuteSnapshotRef.current.projectId === projectWithDrafts.project_id &&
                  preVsMuteSnapshotRef.current.itemId === curItemId
                    ? preVsMuteSnapshotRef.current.mutes
                    : null;
                const { nextMix, mutesByTrackId, nextSnapshot, muting } = computeVsMuteToggle(
                  projectWithDrafts.tracks,
                  beforeMix,
                  savedSnap
                );
                if (Object.keys(mutesByTrackId).length === 0) return;
                preVsMuteSnapshotRef.current = nextSnapshot
                  ? { projectId: projectWithDrafts.project_id, itemId: curItemId, mutes: nextSnapshot }
                  : null;
                mixStatesRef.current = nextMix;
                setMixStates(nextMix);
                engineRef.current?.setMixStates(nextMix);
                if (appMode === "show" && activeProject) {
                  showMode.applyShowTracksMuteBatch(
                    mutesByTrackId,
                    activeProject,
                    muting ? "Mutar VS" : "Reabrir VS",
                    masterVolumeRef.current
                  );
                }
              }}
              onToggleLoopRegion={() => {
                if (loopRegion && isPlaying) {
                  engineRef.current?.exitSectionLoopAtBoundary(projectWithDrafts.bar_start_times_quant);
                  setLoopExiting(true);
                  setLoopRegion(false);
                } else {
                  setLoopRegion((v) => !v);
                }
              }}
              onJumpToRegion={(reg) => {
                engineRef.current?.queueSectionJump(
                  reg.start_time_quant,
                  isPlaying ? "bar" : "immediate",
                  projectWithDrafts.bar_start_times_quant
                );
                setSelectedRegionId(reg.id);
              }}
              autoAdvanceCountdown={autoAdvanceCountdown}
              onCancelAutoAdvance={cancelAutoAdvance}
              onStartNextNow={() => {
                const pending = autoAdvanceCountdown;
                cancelAutoAdvance();
                if (!pending) return;
                void cueShowSongAtStart(pending.nextItem, pending.nextIndex, pending.crossedDividerLabel).then(() => {
                  void engineRef.current?.play(0);
                });
              }}
              onOpenTimelineView={() => setShowHudOpen(false)}
            />
          ) : (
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
            outOfWindowCueIds={committedScheduleResult?.out_of_window_ids ?? []}
            suppressedCueIds={committedScheduleResult?.suppressed_cue_ids ?? []}
            blockSpansByCueId={committedScheduleResult?.block_spans_by_cue_id ?? {}}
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
            draftClick={draftClick}
            clickDirty={clickDirty}
            isSavingClick={isSavingClick}
            onChangeClick={handleChangeClick}
            onClickGestureStart={handleClickGestureStart}
            onClickGestureEnd={handleClickGestureEnd}
            onClickGestureCancel={handleClickGestureCancel}
            onApplyClick={() => void handleApplyClick()}
            onDiscardClick={handleDiscardClick}
            globalTrackTrimDb={globalTrackTrimDb}
            onChangeGlobalTrackTrimDb={handleGlobalTrackTrimChange}
            trackHeaderWidth={trackHeaderWidth}
            onChangeTrackHeaderWidth={setTrackHeaderWidth}
            canUndo={studioHistory.canUndo}
            canRedo={studioHistory.canRedo}
            undoLabel={studioHistory.undoLabel}
            redoLabel={studioHistory.redoLabel}
            onUndo={handleGlobalUndo}
            onRedo={handleGlobalRedo}
            activeTreatmentTrackIds={activeTreatmentTrackIds}
            onOpenTrackTreatment={(tid) => setActiveDspTrackId(tid)}
            onReturnToStage={() => setShowHudOpen(true)}
            onSeek={(sec) => {
              if (appMode === "show" && isPlaying) return;
              engineRef.current?.seek(sec);
            }}
            isLoadingAudio={isLoadingAudio}
            playheadRegisterRef={playheadUpdaterRef}
          />
          )}

          <div
            className={`panel-resizer ${sidebarResizing ? "dragging" : ""}`}
            role="separator"
            aria-orientation="vertical"
            aria-label="Redimensionar painel lateral"
            aria-valuemin={260}
            aria-valuemax={520}
            aria-valuenow={inspectorWidth}
            tabIndex={0}
            title="Arraste para ajustar largura do painel lateral · Duplo clique para restaurar"
            onPointerDown={handleSidebarResizeDown}
            onPointerMove={handleSidebarResizeMove}
            onPointerUp={handleSidebarResizeUp}
            onPointerCancel={handleSidebarResizeUp}
            onDoubleClick={() => setInspectorWidth(344)}
            onKeyDown={(e) => {
              const step = e.shiftKey ? 32 : 12;
              if (e.key === "ArrowLeft") {
                e.preventDefault();
                const delta = sidebarSide === "right" ? step : -step;
                setInspectorWidth((w) => Math.max(260, Math.min(520, w + delta)));
              } else if (e.key === "ArrowRight") {
                e.preventDefault();
                const delta = sidebarSide === "right" ? -step : step;
                setInspectorWidth((w) => Math.max(260, Math.min(520, w + delta)));
              } else if (e.key === "Home") {
                e.preventDefault();
                setInspectorWidth(344);
              }
            }}
          />

          {appMode === "show" ? (
            <ShowSetlistPanel
              showMode={showMode}
              projects={projects}
              activeProject={activeProject}
              busyProjectIds={backgroundJobs.busyProjectIds}
              engine={engineRef.current}
              isPlaying={isPlaying}
              stageLocked={stageLocked}
              onSelectSongItem={handleSelectShowSong}
              onPrevSong={handlePrevShowSong}
              onNextSong={handleNextShowSong}
              onResetOverridesAndApply={handleResetOverridesAndApply}
              onPromoteMixToShow={handlePromoteMixToShow}
              onUndoShow={handleGlobalUndo}
              onRedoShow={handleGlobalRedo}
              onOpenStageSettings={handleOpenStageSettings}
              onOpenMasterRack={() => void handleOpenMasterRack()}
              onRequestDeleteShow={() => setShowDeleteShowModal(true)}
              sidebarSide={sidebarSide}
              onToggleSidebarSide={handleToggleSidebarSide}
              backupActionsSlot={
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={!showMode.activeShow || isExportingBackup || isPlaying}
                    onClick={() => void handleExportShowBackup("metadata")}
                    title="Exportar somente ajustes do show (tons extras são gerados sob demanda)"
                  >
                    Backup: só ajustes
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={!showMode.activeShow || isExportingBackup || isPlaying}
                    onClick={() => void handleExportShowBackup("full")}
                    title="Exportar pacote do show completo (com áudios)"
                  >
                    {isExportingBackup ? "Exportando..." : "Exportar pacote do show"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={isImportingBackup || isPlaying}
                    onClick={() => backupFileInputRef.current?.click()}
                  >
                    {isImportingBackup ? "Importando..." : "Importar pacote do show"}
                  </button>
                </div>
              }
            />
          ) : (
            <aside className={`inspector-panel ${sidebarSide === "left" ? "side-left" : ""}`}>
              <div className="inspector-tabs" role="tablist" aria-label="Abas do painel lateral">
                <button
                  id="tab-regions"
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === "regions"}
                  className={`inspector-tab ${inspectorTab === "regions" ? "active" : ""}`}
                  onClick={() => setInspectorTab("regions")}
                  title={withShortcut("Partes e andamento", "tab_regions")}
                >
                  <Layers size={13} /> Partes
                  {regionsDirty && <span className="inspector-tab-dirty-dot" title="Alterações não salvas" />}
                </button>
                <button
                  id="tab-cues"
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === "cues"}
                  className={`inspector-tab ${inspectorTab === "cues" ? "active" : ""}`}
                  onClick={() => setInspectorTab("cues")}
                  title={withShortcut("Mapa de regência e avisos", "tab_cues")}
                >
                  <Mic size={13} /> Regência
                  {regenciaAutoSave.status === "error" && (
                    <span className="inspector-tab-dirty-dot" title="Erro ao atualizar regência" />
                  )}
                </button>
                <button
                  id="tab-export"
                  type="button"
                  role="tab"
                  aria-selected={inspectorTab === "export"}
                  className={`inspector-tab ${inspectorTab === "export" ? "active" : ""}`}
                  onClick={() => setInspectorTab("export")}
                  title={withShortcut("Click, corte de silêncio e exportação", "tab_export")}
                >
                  <Download size={13} /> Saída
                  {(clickDirty || trimDirty) && (
                    <span className="inspector-tab-dirty-dot" title="Alterações não salvas" />
                  )}
                </button>
                <button
                  type="button"
                  className="inspector-side-toggle"
                  onClick={handleToggleSidebarSide}
                  title={sidebarSide === "right" ? "Mover barra lateral para a esquerda" : "Mover barra lateral para a direita"}
                  aria-label="Trocar lado da barra lateral"
                >
                  {sidebarSide === "right" ? <PanelLeft size={13} /> : <PanelRight size={13} />}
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
                    isSavingClickMultiplier={isSavingClickMultiplier}
                    readOnly={isActiveProjectLocked}
                    musicalKey={activeProject!.musical_key ?? null}
                    musicalKeySource={activeProject!.musical_key_source ?? null}
                    keyLowConfidence={Boolean(activeProject!.processing_telemetry?.key_low_confidence)}
                    keyModulationDetected={Boolean(activeProject!.processing_telemetry?.key_modulation_detected)}
                    isDetectingKey={isDetectingKey}
                    transposeSemitones={activeProject!.transpose_semitones ?? 0}
                    transposeDrums={Boolean(activeProject!.transpose_drums)}
                    isTransposing={backgroundJobs.jobs.some(
                      (j) =>
                        j.project_id === activeProject!.project_id &&
                        j.kind === "transpose" &&
                        (j.status === "queued" || j.status === "running")
                    )}
                    transposeUnavailableReason={transposeUnavailableReason}
                    onChangeMusicalKey={(k) => void handleChangeMusicalKey(k)}
                    onDetectKey={() => void handleDetectProjectKey(true)}
                    onChangeTranspose={(st, td) => void handleChangeTranspose(st, td)}
                    onChangeClickMultiplier={(rid, mult) => void handleChangeClickMultiplier(rid, mult)}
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
                    currentBar={currentBarBeat.bar}
                    currentBeat={currentBarBeat.beat}
                    totalBars={activeProject!.total_bars}
                    countInBarsConfig={activeProject!.config.click.count_in_bars}
                    leadInBarsTotal={activeProject!.lead_in_bars ?? activeProject!.count_in_bars}
                    leadInBeatsTotal={
                      activeProject!.lead_in_beats && activeProject!.lead_in_beats > 0
                        ? activeProject!.lead_in_beats
                        : (activeProject!.lead_in_bars ?? activeProject!.count_in_bars) *
                          (activeProject!.regions[0]?.time_signature_num ?? 4)
                    }
                    outOfWindowCueIds={committedScheduleResult?.out_of_window_ids ?? []}
                    suppressedCueIds={committedScheduleResult?.suppressed_cue_ids ?? []}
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
                    onPreviewCountIn={(steps, bpm) => void handlePreviewCountIn(steps, bpm)}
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
                    clickDirty={clickDirty}
                    isSavingTrim={isSavingTrim}
                    mixStates={mixStates}
                    isSavingClick={isSavingClick}
                    isExporting={isExporting}
                    readOnly={isActiveProjectLocked}
                    lastExport={lastExport}
                    globalTrackTrimDb={globalTrackTrimDb}
                    showMasterChain={showMode.activeShow?.master_chain ?? null}
                    showVsTrimDb={
                      showMode.activeShow && activeProject
                        ? (() => {
                            const eff = resolveProjectEffectiveLoudness(activeProject);
                            return computeShowTrimDb(
                              eff.loudnessLufs,
                              eff.truePeakDb,
                              showMode.activeShow.target_lufs ?? null,
                              showMode.activeItem?.manual_trim_db ?? 0,
                              showMode.activeShow.master_chain?.limiter_ceiling_dbtp ?? -1.0,
                              Boolean(
                                showMode.activeShow.master_chain?.enabled &&
                                  showMode.activeShow.master_chain.limiter_enabled
                              ),
                              showMode.activeShow.master_chain?.max_boost_db ?? 6.0
                            );
                          })()
                        : 0
                    }
                    onChangeGlobalTrackTrimDb={handleGlobalTrackTrimChange}
                    onChangeClickSettings={handleChangeClick}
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
        <ModalDialog
          title="Alterações não salvas"
          titleId="guard-modal-title"
          closeVariant="compact"
          closeDisabled={isSavingGuardAll}
          onClose={() => setPendingGuardAction(null)}
          footerStyle={{ flexWrap: "wrap" }}
          footer={
            <>
              <button
                ref={guardCancelBtnRef}
                type="button"
                className="btn btn-secondary"
                onClick={() => setPendingGuardAction(null)}
                disabled={isSavingGuardAll}
                title={withShortcut("Cancelar", "escape")}
              >
                Cancelar
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void handleDiscardAndProceed()}
                disabled={isSavingGuardAll}
              >
                Descartar alterações
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleSaveAllAndProceed()}
                disabled={isSavingGuardAll}
              >
                {isSavingGuardAll ? "Salvando..." : "Salvar tudo e continuar"}
              </button>
            </>
          }
        >
          <p style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
            Você tem edições pendentes nesta música. Deseja salvar tudo antes de continuar?
          </p>
        </ModalDialog>
      )}

      {showImportModal && (
        <Suspense fallback={null}>
          <ImportModal
            health={health}
            canClose={true}
            onClose={() => setShowImportModal(false)}
            onSubmitFile={handleUploadFile}
            onSubmitBatch={handleSubmitBatch}
            onSubmitMultitrack={handleImportMultitrack}
            onSubmitDemo={handleCreateDemo}
            onCloudUpdated={handleCloudUpdated}
            onNotify={showToast}
          />
        </Suspense>
      )}

      {showCloudModal && (
        <ModalDialog
          title="Acelerador na Nuvem"
          titleId="cloud-modal-title"
          closeVariant="compact"
          onClose={() => setShowCloudModal(false)}
        >
          <CloudSettingsCard
            cloud={health?.cloud ?? null}
            onCloudUpdated={handleCloudUpdated}
            onNotify={showToast}
          />
        </ModalDialog>
      )}

      {showReseparateModal && activeProject && (
        <ModalDialog
          title="Refazer separação"
          titleId="reseparate-modal-title"
          closeDisabled={isStartingResep || isSavingGuardAll}
          onClose={() => setShowReseparateModal(false)}
          footer={
            <>
              <button
                ref={resepCancelBtnRef}
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowReseparateModal(false)}
                disabled={isStartingResep || isSavingGuardAll}
                title={withShortcut("Cancelar", "escape")}
              >
                Cancelar
              </button>
              <button
                id="btn-confirm-reseparate"
                type="button"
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
            </>
          }
        >
          <p style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
            Refaz a separação de <strong>{activeProject.title}</strong> a partir do áudio original,
            preservando todas as partes, avisos de regência, click e volumes ajustados. O áudio
            continua tocando normalmente enquanto atualiza.
          </p>
          <div className="field">
            <label htmlFor="select-resep-engine">Nível de qualidade</label>
            <select
              id="select-resep-engine"
              className="select"
              value={resepEngine}
              onChange={(e) => setResepEngine(e.target.value as SeparationEngine)}
            >
              <option
                value="bs_roformer_cascade"
                disabled={
                  !health?.audio_separator_available &&
                  health?.cloud?.worker_status !== "ready"
                }
              >
                {getEngineLabel("bs_roformer_cascade")} (mais demorado)
              </option>
              <option
                value="bs_roformer_sw"
                disabled={
                  !health?.audio_separator_available &&
                  health?.cloud?.worker_status !== "ready"
                }
              >
                {getEngineLabel("bs_roformer_sw")}
              </option>
              <option
                value="htdemucs_6s"
                disabled={
                  !health?.demucs_available &&
                  health?.cloud?.worker_status !== "ready"
                }
              >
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
        </ModalDialog>
      )}

      {showResetCuesConfirmModal && activeProject && (
        <ModalDialog
          title="Restaurar avisos automáticos"
          titleId="reset-cues-modal-title"
          closeVariant="compact"
          onClose={() => setShowResetCuesConfirmModal(false)}
          footer={
            <>
              <button
                ref={resetCancelBtnRef}
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowResetCuesConfirmModal(false)}
                title={withShortcut("Cancelar", "escape")}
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
            </>
          }
        >
          <p style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
            Isso substituirá todos os avisos manuais de <strong>{activeProject.title}</strong>{" "}
            pelos avisos detectados automaticamente a partir das partes atuais. A voz e as opções
            da regência serão preservadas, e você poderá desfazer com <code>Ctrl+Z</code>.
          </p>
        </ModalDialog>
      )}

      {showDeleteProjectModal && activeProject && (
        <ModalDialog
          title="Excluir música"
          titleId="delete-project-modal-title"
          closeVariant="compact"
          closeDisabled={isDeletingProject}
          onClose={() => setShowDeleteProjectModal(false)}
          footer={
            <>
              <button
                ref={deleteCancelBtnRef}
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowDeleteProjectModal(false)}
                disabled={isDeletingProject}
                title={withShortcut("Cancelar", "escape")}
              >
                Cancelar
              </button>
              <button
                id="btn-confirm-delete-song"
                type="button"
                className="btn btn-danger"
                onClick={() => void handleConfirmDeleteProject()}
                disabled={isDeletingProject}
              >
                {isDeletingProject ? "Excluindo..." : "Excluir música"}
              </button>
            </>
          }
        >
          <p style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
            Tem certeza que deseja excluir <strong>{activeProject.title}</strong> da sua
            biblioteca? Todos os arquivos e ajustes desta música serão removidos permanentemente.
          </p>
          {showMode.shows.some((s) =>
            s.items.some((it) => it.type === "song" && it.project_id === activeProject.project_id)
          ) && (
            <p style={{ fontSize: 11.5, color: "#fbbf24", lineHeight: 1.45 }}>
              Esta música também faz parte de um ou mais repertórios de show e ficará marcada como
              indisponível neles.
            </p>
          )}
        </ModalDialog>
      )}

      {showDeleteShowModal && showMode.activeShow && (
        <ModalDialog
          title="Excluir plano de show"
          titleId="delete-show-modal-title"
          closeVariant="compact"
          closeDisabled={isDeletingShow}
          onClose={() => setShowDeleteShowModal(false)}
          footer={
            <>
              <button
                ref={deleteShowCancelBtnRef}
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowDeleteShowModal(false)}
                disabled={isDeletingShow}
                title={withShortcut("Cancelar", "escape")}
              >
                Cancelar
              </button>
              <button
                id="btn-confirm-delete-show"
                type="button"
                className="btn btn-danger"
                onClick={() => void handleConfirmDeleteShow()}
                disabled={isDeletingShow}
              >
                {isDeletingShow ? "Excluindo..." : "Excluir plano de show"}
              </button>
            </>
          }
        >
          <p style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
            Tem certeza que deseja excluir o plano de show{" "}
            <strong>{showMode.activeShow.name}</strong>? A ordem, os divisores e os ajustes de
            mixagem deste show serão removidos permanentemente. Suas músicas permanecerão na
            biblioteca.
          </p>
        </ModalDialog>
      )}

      {showShortcutsModal && (
        <Suspense fallback={null}>
          <ShortcutsModal onClose={() => setShowShortcutsModal(false)} />
        </Suspense>
      )}

      {stageSettingsOpen && (
        <Suspense fallback={null}>
          <StageSettingsModal
            open={stageSettingsOpen}
            onClose={() => setStageSettingsOpen(false)}
            audioSupported={Boolean(engineRef.current?.isOutputSelectionSupported())}
            selectedOutputId={selectedOutputId}
            outputs={audioOutputs}
            guideVolume={guideVolume}
            fallbackNotice={audioFallbackNotice}
            onRefreshOutputs={() => void refreshAudioOutputs()}
            onChangeOutputId={(id) => {
              setAudioFallbackNotice(null);
              void engineRef.current?.setOutputDeviceId(id).then((ok) => {
                if (ok) setSelectedOutputId(id);
              });
            }}
            onChangeGuideVolume={(v) => {
              setGuideVolume(v);
              engineRef.current?.setGuideVolume(v);
            }}
            midiSupported={Boolean(midiControllerRef.current?.isSupported())}
            midiMappings={midiMappings}
            midiDevices={midiDevices}
            learningAction={midiLearningAction}
            onStartLearn={(act) => {
              midiControllerRef.current?.startLearn(act);
              setMidiLearningAction(act);
            }}
            onCancelLearn={() => {
              midiControllerRef.current?.cancelLearn();
              setMidiLearningAction(null);
            }}
            onClearMapping={(act) => {
              if (midiControllerRef.current) {
                setMidiMappings(midiControllerRef.current.clearMapping(act));
              }
            }}
            onChangeTriggerMode={(act, mode) => {
              if (midiControllerRef.current) {
                setMidiMappings(midiControllerRef.current.updateMappingTriggerMode(act, mode));
              }
            }}
          />
        </Suspense>
      )}

      <input
        ref={backupFileInputRef}
        type="file"
        accept=".zip"
        style={{ display: "none" }}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void handleImportShowBackup(f);
        }}
      />

      {appMode === "studio" && activeProject && activeDspTrackId && (
        <Suspense fallback={null}>
          <TrackTreatmentDrawer
            trackId={activeDspTrackId}
            trackName={activeProject.tracks.find((t) => t.id === activeDspTrackId)?.name}
            settings={trackDspMap[activeDspTrackId]}
            engine={engineRef.current}
            readOnly={isActiveProjectLocked}
            onChange={handleChangeTrackDsp}
            onGestureStart={(tid) =>
              studioHistoryRef.current.beginTrackDspGesture(
                `dsp:${tid}`,
                trackDspMapRef.current
              )
            }
            onGestureEnd={(tid, label) =>
              studioHistoryRef.current.commitTrackDspGesture(
                `dsp:${tid}`,
                label,
                trackDspMapRef.current
              )
            }
            onGestureCancel={(tid) => {
              const canceled = studioHistoryRef.current.cancelGesture(`dsp:${tid}`);
              if (canceled && canceled.domain === "track_dsp") {
                applyRestoredStudioState(canceled, "Desfeito", "Tratamento da faixa");
              }
            }}
            onClose={() => setActiveDspTrackId(null)}
          />
        </Suspense>
      )}

      {showMasterModalOpen && showMode.activeShow && (() => {
        const activeEffLoudness = resolveProjectEffectiveLoudness(activeProject);
        return (
          <Suspense fallback={null}>
            <ShowMasterModal
              show={showMode.activeShow}
              engine={engineRef.current}
              locked={appMode === "show" && stageLocked}
              studioMode={appMode === "studio"}
              activeLoudnessLufs={activeEffLoudness.loudnessLufs}
              activeTruePeakDb={activeEffLoudness.truePeakDb}
              activeManualTrimDb={appMode === "show" ? (showMode.activeItem?.manual_trim_db ?? 0) : 0}
              onUpdateShow={(patch, label, coalesceKey, skipHistory) =>
                showMode.updateShowSettings(patch, label, coalesceKey, skipHistory)
              }
              onGestureStart={(key) => {
                showGestureActiveRef.current = true;
                showModeRef.current.beginShowGesture(
                  key,
                  extractSoloMap(mixStatesRef.current),
                  masterVolumeRef.current
                );
              }}
              onGestureEnd={(key, label) => {
                showGestureActiveRef.current = false;
                showModeRef.current.commitShowGesture(
                  key,
                  label,
                  extractSoloMap(mixStatesRef.current),
                  masterVolumeRef.current
                );
              }}
              onGestureCancel={(key) => {
                showGestureActiveRef.current = false;
                const canceled = showModeRef.current.cancelShowGesture(key);
                if (canceled) {
                  applyRestoredShowSnapshot(canceled, "Desfeito", "Master do Show");
                }
              }}
              onClose={() => setShowMasterModalOpen(false)}
            />
          </Suspense>
        );
      })()}

      {toast && (
        <div className={`toast-banner ${toast.error ? "error" : ""}`} role="status" aria-live="polite">
          <span>{toast.msg}</span>
        </div>
      )}
    </div>
  );
};
