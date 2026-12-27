import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download, Layers, Mic } from "lucide-react";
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
import { TimelineWorkspace } from "./components/TimelineWorkspace";
import { TopTransportBar } from "./components/TopTransportBar";
import type {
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
  TempoRegion,
  TrackMixState,
  TrimSettings,
} from "./types";

const DEFAULT_TRIM_OFF: TrimSettings = {
  enabled: false,
  mode: "auto",
  start_sample: 0,
  end_sample: null,
  tail_fade_out_ms: 0,
};

type InspectorTab = "regions" | "cues" | "export";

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
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [projects, setProjects] = useState<ProjectMap[]>([]);
  const [activeProject, setActiveProject] = useState<ProjectMap | null>(null);
  const [showImportModal, setShowImportModal] = useState(false);

  // Active processing job
  const [activeJob, setActiveJob] = useState<JobProgress | null>(null);
  const [activeJobIsReseparation, setActiveJobIsReseparation] = useState(false);
  const [showReseparateModal, setShowReseparateModal] = useState(false);
  const [resepEngine, setResepEngine] = useState<SeparationEngine>("bs_roformer_cascade");
  const pollFailuresRef = useRef(0);

  // Playback & Mixer state
  const engineRef = useRef<MultitrackAudioEngine | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoadingAudio, setIsLoadingAudio] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [masterVolume, setMasterVolume] = useState(0.9);
  const [loopRegion, setLoopRegion] = useState(false);
  const [zoomPps, setZoomPps] = useState(26);
  const [mixStates, setMixStates] = useState<Record<string, TrackMixState>>({});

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

  // Initialize Web Audio Engine once
  useEffect(() => {
    const audioEngine = new MultitrackAudioEngine((t, playing) => {
      setCurrentTime(t);
      setIsPlaying(playing);
    });
    engineRef.current = audioEngine;
    return () => {
      audioEngine.dispose();
    };
  }, []);

  const openProjectIntoStudio = useCallback(
    async (proj: ProjectMap, cacheBust = Date.now(), preserveMix = false) => {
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

      let targetMix = defaultMixStates(proj);
      if (preserveMix) {
        setMixStates((prev) => {
          const merged = { ...defaultMixStates(proj) };
          for (const tr of proj.tracks) {
            if (prev[tr.id]) merged[tr.id] = prev[tr.id];
          }
          targetMix = merged;
          return merged;
        });
      } else {
        setMixStates(targetMix);
      }

      if (engineRef.current) {
        setIsLoadingAudio(true);
        try {
          await engineRef.current.loadProjectTracks(proj.project_id, proj.tracks, targetMix, cacheBust);
        } catch (err) {
          console.error(err);
        } finally {
          setIsLoadingAudio(false);
        }
      }
    },
    []
  );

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
        console.error("Erro ao conectar ao motor Python:", err);
      }
    })();
    return () => {
      alive = false;
    };
  }, [openProjectIntoStudio]);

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
          setProjects(allProjs);
          setActiveJob(null);
          setShowImportModal(false);
          const wasResep = activeJobIsReseparation;
          setActiveJobIsReseparation(false);
          await openProjectIntoStudio(proj, Date.now(), wasResep);
          showToast(
            wasResep
              ? `Stems re-separados com ${proj.separation_engine_used} (regiões e cues preservados)!`
              : `VS "${proj.title}" gerado com sucesso!`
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
                  stage: "Conexão perdida com o motor Python",
                  error:
                    err instanceof Error
                      ? err.message
                      : "O servidor pode ter sido reiniciado durante o processamento.",
                  cancellable: false,
                }
              : null
          );
        }
      }
    }, 650);
    return () => window.clearInterval(timer);
  }, [activeJob, activeJobIsReseparation, openProjectIntoStudio, showToast]);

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
    if (selectedRegionId) {
      const sel = activeProject.regions.find((r) => r.id === selectedRegionId);
      if (sel && !isPlaying) return sel;
    }
    return (
      activeProject.regions.find(
        (r) => currentTime >= r.start_time_quant - 0.01 && currentTime < r.end_time_quant
      ) ?? activeProject.regions[0] ?? null
    );
  }, [activeProject, currentTime, isPlaying, selectedRegionId]);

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

  // Sync loop region to Web Audio Engine
  useEffect(() => {
    if (!engineRef.current || !activeProject) return;
    const targetReg =
      activeProject.regions.find((r) => r.id === selectedRegionId) ?? activeProject.regions[0];
    if (loopRegion && targetReg) {
      engineRef.current.setLoop(true, targetReg.start_time_quant, targetReg.end_time_quant);
    } else {
      engineRef.current.setLoop(false, 0, 0);
    }
  }, [loopRegion, selectedRegionId, activeProject]);

  // Keyboard shortcut: Spacebar to Play/Pause
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Space" && activeProject && !showImportModal && !activeJob) {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
        e.preventDefault();
        if (engineRef.current?.getPlaying()) {
          engineRef.current.pause();
        } else {
          void engineRef.current?.play();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeProject, showImportModal, activeJob]);

  const handleChangeMix = useCallback((trackId: string, patch: Partial<TrackMixState>) => {
    setMixStates((prev) => {
      const next = {
        ...prev,
        [trackId]: {
          ...(prev[trackId] ?? { volume: 0.85, pan: 0, muted: false, solo: false }),
          ...patch,
        },
      };
      engineRef.current?.setMixStates(next);
      return next;
    });
  }, []);

  const handleApplyStageSplit = () => {
    if (!activeProject) return;
    const next: Record<string, TrackMixState> = { ...mixStates };
    activeProject.tracks.forEach((tr) => {
      const cur = next[tr.id] ?? { volume: tr.default_volume, pan: 0, muted: false, solo: false };
      next[tr.id] = { ...cur, pan: tr.category === "guide" ? -1.0 : 1.0 };
    });
    setMixStates(next);
    engineRef.current?.setMixStates(next);
    showToast("Pan de palco aplicado: Click + Regência em L, Stems VS em R.");
  };

  const handleResetStereoPan = () => {
    if (!activeProject) return;
    const next: Record<string, TrackMixState> = { ...mixStates };
    activeProject.tracks.forEach((tr) => {
      const cur = next[tr.id] ?? { volume: tr.default_volume, pan: 0, muted: false, solo: false };
      next[tr.id] = { ...cur, pan: 0.0 };
    });
    setMixStates(next);
    engineRef.current?.setMixStates(next);
    showToast("Pan centralizado (estéreo padrão).");
  };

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
        device: config.separation_engine === "fast_dsp" ? "cpu" : health?.device ?? "cpu",
        cancellable: true,
        started_at: new Date().toISOString(),
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Erro ao enviar música", true);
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
        stage: "Sintetizando música demo Multi-BPM...",
        sub_stage: "starting",
        progress: 6,
        detail: title,
        device: "cpu",
        cancellable: true,
        started_at: new Date().toISOString(),
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Erro ao gerar demo", true);
    }
  };

  const handleStartReseparate = async () => {
    if (!activeProject) return;
    if (regionsDirty || cuesDirty || trimDirty || clickDirty) {
      showToast("Salve suas alterações pendentes antes de re-separar os stems.", true);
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
        stage: `Re-separação (${resepEngine}) na fila...`,
        sub_stage: "queued",
        progress: 3,
        detail: activeProject.title,
        device: resepEngine === "fast_dsp" ? "cpu" : health?.device ?? "cpu",
        cancellable: true,
        started_at: new Date().toISOString(),
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Erro ao iniciar re-separação", true);
    }
  };

  const handleCancelActiveJob = async () => {
    if (!activeJob) return;
    try {
      const updated = await cancelJob(activeJob.job_id);
      setActiveJob(updated);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Erro ao cancelar job", true);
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
      await openProjectIntoStudio(updated, Date.now(), true);
      showToast("Stems re-quantizados e sincronizados ao novo mapa de regiões!");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Erro ao re-quantizar regiões", true);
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
      const geometryChanged =
        Math.abs(updated.total_duration_sec - prevDur) > 0.001 ||
        Math.abs(updated.count_in_duration_sec - prevLead) > 0.001 ||
        (updated.lead_in_bars ?? updated.count_in_bars) !==
          (activeProject.lead_in_bars ?? activeProject.count_in_bars);
      if (geometryChanged) {
        await openProjectIntoStudio(updated, Date.now(), true);
        showToast("Regência e pré-roll atualizados (todas as faixas re-alinhadas)!");
      } else {
        setActiveProject(updated);
        setDraftCues(updated.cues);
        setDraftRegencia(updated.config.regencia);
        setCuesDirty(false);
        await engineRef.current?.reloadSingleTrack(updated.project_id, "regencia", Date.now());
        showToast("Faixa de Regência atualizada em PT-BR!");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Erro ao atualizar regência", true);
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
      showToast(err instanceof Error ? err.message : "Erro ao atualizar click", true);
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
      await openProjectIntoStudio(updated, Date.now(), true);
      showToast("Corte de silêncio aplicado sem re-separar os stems!");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Erro ao aplicar corte de silêncio", true);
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
      showToast(err instanceof Error ? err.message : "Falha na prévia de voz", true);
    }
  };

  const handleExport = async (req: ExportRequest) => {
    if (!activeProject) return;
    setIsExporting(true);
    try {
      const res = await exportMultitrack(activeProject.project_id, req);
      setLastExport(res);
      showToast(`Exportação concluída (${res.files.length} arquivos WAV sincronizados)!`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Erro na exportação WAV", true);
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
        projects={projects}
        activeProject={activeProject}
        onSelectProject={async (id) => {
          const proj = await fetchProject(id);
          await openProjectIntoStudio(proj, Date.now());
        }}
        onOpenImport={() => setShowImportModal(true)}
        onOpenReseparate={() => setShowReseparateModal(true)}
        onOpenExportTab={() => setInspectorTab("export")}
        isPlaying={isPlaying}
        isLoadingAudio={isLoadingAudio}
        currentTime={currentTime}
        currentBarBeat={currentBarBeat}
        activeRegion={activeRegion}
        upcomingCue={upcomingCue}
        loopRegion={loopRegion}
        onTogglePlay={() => {
          if (isPlaying) engineRef.current?.pause();
          else void engineRef.current?.play();
        }}
        onStop={() => engineRef.current?.stop()}
        onToggleLoop={() => setLoopRegion((v) => !v)}
        masterVolume={masterVolume}
        onMasterVolumeChange={(v) => {
          setMasterVolume(v);
          engineRef.current?.setMasterVolume(v);
        }}
      />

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
            project={projectWithDrafts}
            mixStates={mixStates}
            onChangeMix={handleChangeMix}
            onApplyStageSplit={handleApplyStageSplit}
            onResetStereoPan={handleResetStereoPan}
            currentTime={currentTime}
            zoomPps={zoomPps}
            onZoomChange={setZoomPps}
            selectedRegionId={selectedRegionId}
            onSelectRegion={(id) => {
              setSelectedRegionId(id);
              setInspectorTab("regions");
            }}
            selectedCueId={selectedCueId}
            onSelectCue={(id) => {
              setSelectedCueId(id);
              setInspectorTab("cues");
            }}
            onSeek={(sec) => engineRef.current?.seek(sec)}
            isLoadingAudio={isLoadingAudio}
          />

          <aside className="inspector-panel">
            <div className="inspector-tabs">
              <button
                id="tab-regions"
                className={`inspector-tab ${inspectorTab === "regions" ? "active" : ""}`}
                onClick={() => setInspectorTab("regions")}
              >
                <Layers size={13} /> Regiões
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
                <Download size={13} /> Click & WAV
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
        </main>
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
            <h2 style={{ fontSize: 16, fontWeight: 700 }}>Re-separar Stems</h2>
            <p style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
              Re-separa <strong>{activeProject.title}</strong> a partir do áudio original preservando
              todas as regiões de andamento, cues de regência, click e controles do mixer.
            </p>
            <div className="field">
              <label>Novo Perfil de Separação</label>
              <select
                className="select"
                value={resepEngine}
                onChange={(e) => setResepEngine(e.target.value as SeparationEngine)}
              >
                <option value="bs_roformer_cascade" disabled={!health?.audio_separator_available}>
                  Estúdio SOTA — 2 Estágios (BS-RoFormer)
                </option>
                <option value="bs_roformer_sw" disabled={!health?.audio_separator_available}>
                  SOTA 6 Stems Rápido (BS-RoFormer-SW)
                </option>
                <option value="htdemucs_6s" disabled={!health?.demucs_available}>
                  Legado (Demucs 6 Stems)
                </option>
                <option value="fast_dsp">Preview Rápido (DSP)</option>
              </select>
            </div>
            {(regionsDirty || cuesDirty || trimDirty || clickDirty) && (
              <p style={{ fontSize: 11.5, color: "#fbbf24" }}>
                Atenção: salve alterações pendentes antes de re-separar os stems.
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
                disabled={regionsDirty || cuesDirty || trimDirty || clickDirty}
              >
                Iniciar Re-separação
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
