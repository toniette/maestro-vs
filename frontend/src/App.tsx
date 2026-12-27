import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download, Layers, Mic } from "lucide-react";
import {
  createDemoProject,
  exportMultitrack,
  fetchHealth,
  fetchJob,
  fetchProject,
  fetchProjects,
  initApiBase,
  previewVoiceCue,
  updateClick,
  updateCues,
  updateRegions,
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
  TempoRegion,
  TrackMixState,
} from "./types";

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

  const [isSavingRegions, setIsSavingRegions] = useState(false);
  const [isSavingCues, setIsSavingCues] = useState(false);
  const [isSavingClick, setIsSavingClick] = useState(false);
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

  const openProjectIntoStudio = useCallback(async (proj: ProjectMap, cacheBust = Date.now()) => {
    setActiveProject(proj);
    setDraftRegions(proj.regions);
    setRegionsDirty(false);
    setDraftCues(proj.cues);
    setDraftRegencia(proj.config.regencia);
    setCuesDirty(false);
    setDraftClick(proj.config.click);
    setSelectedRegionId(proj.regions[0]?.id ?? null);
    setSelectedCueId(proj.cues[0]?.id ?? null);
    setLastExport(null);

    const initialMix = defaultMixStates(proj);
    setMixStates(initialMix);

    if (engineRef.current) {
      setIsLoadingAudio(true);
      try {
        await engineRef.current.loadProjectTracks(proj.project_id, proj.tracks, initialMix, cacheBust);
      } catch (err) {
        console.error(err);
      } finally {
        setIsLoadingAudio(false);
      }
    }
  }, []);

  // Boot: discover API base, health, and saved projects
  useEffect(() => {
    let alive = true;
    (async () => {
      await initApiBase();
      try {
        const [h, projs] = await Promise.all([fetchHealth(), fetchProjects()]);
        if (!alive) return;
        setHealth(h);
        setProjects(projs);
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

  // Poll active background processing job
  useEffect(() => {
    if (!activeJob || activeJob.status === "completed" || activeJob.status === "failed") return;
    const timer = window.setInterval(async () => {
      try {
        const updated = await fetchJob(activeJob.job_id);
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
          await openProjectIntoStudio(proj, Date.now());
          showToast(`VS "${proj.title}" gerado com sucesso!`);
        } else if (updated.status === "failed") {
          window.clearInterval(timer);
        }
      } catch {
        // ignore transient poll hiccup
      }
    }, 650);
    return () => window.clearInterval(timer);
  }, [activeJob, openProjectIntoStudio, showToast]);

  // Compute current bar, beat, and active region from currentTime
  const currentBarBeat = useMemo(() => {
    if (!activeProject) return { bar: 1, beat: 1, isCountIn: false };
    if (currentTime < activeProject.count_in_duration_sec - 0.01) {
      const firstReg = activeProject.regions[0];
      const beatDur = 60 / (firstReg?.target_bpm ?? 120);
      const beat = Math.floor(currentTime / beatDur) + 1;
      return { bar: 0, beat: Math.max(1, beat), isCountIn: true };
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
      setActiveJob({
        job_id,
        project_id,
        status: "running",
        stage: "Enviando música...",
        progress: 4,
        detail: file.name,
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Erro ao enviar música", true);
    }
  };

  const handleCreateDemo = async (title: string, config: ProcessingConfig) => {
    try {
      const { job_id, project_id } = await createDemoProject(title, config);
      setActiveJob({
        job_id,
        project_id,
        status: "running",
        stage: "Sintetizando música demo Multi-BPM...",
        progress: 6,
        detail: title,
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Erro ao gerar demo", true);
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
      await openProjectIntoStudio(updated, Date.now());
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
      const updated = await updateCues(
        activeProject.project_id,
        draftCues,
        draftRegencia ?? undefined
      );
      setActiveProject(updated);
      setDraftCues(updated.cues);
      setCuesDirty(false);
      await engineRef.current?.reloadSingleTrack(updated.project_id, "regencia", Date.now());
      showToast("Faixa de Regência atualizada em PT-BR!");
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
      const countInChanged = draftClick.count_in_bars !== activeProject.count_in_bars;
      const updated = await updateClick(activeProject.project_id, draftClick);
      if (countInChanged) {
        await openProjectIntoStudio(updated, Date.now());
      } else {
        setActiveProject(updated);
        await engineRef.current?.reloadSingleTrack(updated.project_id, "click", Date.now());
      }
      showToast("Faixa de Click atualizada!");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Erro ao atualizar click", true);
    } finally {
      setIsSavingClick(false);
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
                  mixStates={mixStates}
                  isSavingClick={isSavingClick}
                  isExporting={isExporting}
                  lastExport={lastExport}
                  onChangeClickSettings={setDraftClick}
                  onApplyClick={() => void handleApplyClick()}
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

      {activeJob && (
        <ProcessingView job={activeJob} onDismissError={() => setActiveJob(null)} />
      )}

      {toast && (
        <div className={`toast-banner ${toast.error ? "error" : ""}`}>
          <span>{toast.msg}</span>
        </div>
      )}
    </div>
  );
};
