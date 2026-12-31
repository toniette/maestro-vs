import React from "react";
import {
  Download,
  FolderPlus,
  Keyboard,
  ListMusic,
  Lock,
  OctagonAlert,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Repeat,
  SlidersHorizontal,
  Square,
  Trash2,
  Unlock,
  Volume2,
  Waves,
} from "lucide-react";
import type { MultitrackAudioEngine } from "../audio/MultitrackAudioEngine";
import type { AppMode, CueEvent, ProjectMap, TempoRegion } from "../types";
import { EditableSlider, parsePercentInput } from "./EditableSlider";
import { MasterLevelMeter } from "./LevelMeter";

interface TopTransportBarProps {
  mode: AppMode;
  modeSwitchDisabled?: boolean;
  onChangeMode: (mode: AppMode) => void;
  projects: ProjectMap[];
  activeProject: ProjectMap | null;
  onSelectProject: (id: string) => void;
  onRequestDeleteProject?: () => void;
  isDeletingProject?: boolean;
  onOpenImport: () => void;
  onOpenReseparate: () => void;
  onOpenExportTab: () => void;
  onOpenShortcuts?: () => void;
  isPlaying: boolean;
  isLoadingAudio: boolean;
  audioLoadProgress?: { loaded: number; total: number } | null;
  isActiveProjectLocked?: boolean;
  jobsPopoverSlot?: React.ReactNode;
  currentTime: number;
  currentBarBeat: { bar: number; beat: number; isCountIn: boolean };
  activeRegion: TempoRegion | null;
  upcomingCue: CueEvent | null;
  loopRegion: boolean;
  stageLocked?: boolean;
  panicActive?: boolean;
  onTogglePlay: () => void;
  onStop: () => void;
  onPanicFade?: () => void;
  onToggleStageLock?: () => void;
  onToggleLoop: () => void;
  masterVolume: number;
  masterRackEnabled?: boolean;
  onOpenMasterRack?: () => void;
  engine?: MultitrackAudioEngine | null;
  onMasterVolumeChange: (val: number) => void;
  onMasterGestureStart?: () => void;
  onMasterGestureEnd?: () => void;
}

function formatTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const ds = Math.floor((sec % 1) * 10);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${ds}`;
}

export const TopTransportBar: React.FC<TopTransportBarProps> = ({
  mode,
  modeSwitchDisabled = false,
  onChangeMode,
  projects,
  activeProject,
  onSelectProject,
  onRequestDeleteProject,
  isDeletingProject = false,
  onOpenImport,
  onOpenReseparate,
  onOpenExportTab,
  onOpenShortcuts,
  isPlaying,
  isLoadingAudio,
  audioLoadProgress = null,
  isActiveProjectLocked = false,
  jobsPopoverSlot = null,
  currentTime,
  currentBarBeat,
  activeRegion,
  upcomingCue,
  loopRegion,
  stageLocked = false,
  panicActive = false,
  onTogglePlay,
  onStop,
  onPanicFade,
  onToggleStageLock,
  onToggleLoop,
  masterVolume,
  masterRackEnabled = false,
  onOpenMasterRack,
  engine = null,
  onMasterVolumeChange,
  onMasterGestureStart,
  onMasterGestureEnd,
}) => {
  const isShow = mode === "show";
  const [stopArmed, setStopArmed] = React.useState(false);
  const stopArmTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(() => {
    if (!isPlaying && stopArmed) setStopArmed(false);
    return () => {
      if (stopArmTimerRef.current !== null) clearTimeout(stopArmTimerRef.current);
    };
  }, [isPlaying, stopArmed]);
  const handleStopClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.blur();
    if (isPlaying && (isShow || stageLocked)) {
      if (stopArmed) {
        if (stopArmTimerRef.current !== null) clearTimeout(stopArmTimerRef.current);
        setStopArmed(false);
        onStop();
        return;
      }
      setStopArmed(true);
      if (stopArmTimerRef.current !== null) clearTimeout(stopArmTimerRef.current);
      stopArmTimerRef.current = setTimeout(() => setStopArmed(false), 1800);
      return;
    }
    onStop();
  };
  const barStr = currentBarBeat.isCountIn
    ? String(currentBarBeat.bar)
    : String(currentBarBeat.bar).padStart(3, "0");

  return (
    <header className={`transport-bar ${isShow ? "show-mode" : ""}`}>
      <div className="transport-left">
        <div className="brand-mark" title="MaestroVS">
          <div className="brand-emblem" aria-hidden="true">
            <Waves size={17} strokeWidth={2.4} />
          </div>
          <div className="brand-title">MaestroVS</div>
        </div>

        {/* Mode Toggle */}
        {activeProject && (
          <div className="mode-switcher" role="group" aria-label="Modo de uso">
            <button
              id="btn-mode-studio"
              type="button"
              className={`mode-btn ${!isShow ? "active" : ""}`}
              disabled={modeSwitchDisabled}
              title="Estúdio de edição"
              onClick={(e) => {
                e.currentTarget.blur();
                onChangeMode("studio");
              }}
            >
              <SlidersHorizontal size={13} /> Estúdio
            </button>
            <button
              id="btn-mode-show"
              type="button"
              className={`mode-btn show ${isShow ? "active" : ""}`}
              disabled={modeSwitchDisabled}
              title="Alternar para Modo Show"
              onClick={(e) => {
                e.currentTarget.blur();
                onChangeMode("show");
              }}
            >
              <ListMusic size={13} /> Show
            </button>
          </div>
        )}

        {!isShow && (
          <div className="project-selector">
            {projects.length > 0 && (
              <select
                id="project-switcher"
                className="project-select"
                value={activeProject?.project_id ?? ""}
                onChange={(e) => onSelectProject(e.target.value)}
                title="Trocar música"
              >
                {projects.map((p) => (
                  <option key={p.project_id} value={p.project_id}>
                    {p.title}
                  </option>
                ))}
              </select>
            )}
            {activeProject && onRequestDeleteProject && (
              <button
                id="btn-delete-song"
                type="button"
                className="btn btn-secondary btn-sm btn-icon-danger"
                onClick={(e) => {
                  e.currentTarget.blur();
                  onRequestDeleteProject();
                }}
                disabled={isActiveProjectLocked || isDeletingProject || isLoadingAudio}
                title={
                  isActiveProjectLocked
                    ? "Aguarde o processamento desta música terminar para excluí-la"
                    : `Excluir "${activeProject.title}"`
                }
                aria-label={`Excluir música ${activeProject.title}`}
              >
                <Trash2 size={14} />
              </button>
            )}
            <button
              id="btn-new-song"
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onOpenImport}
              title="Adicionar nova música"
            >
              <FolderPlus size={14} />
              <span className="btn-label-md">Nova</span>
            </button>
          </div>
        )}
      </div>

      {activeProject && (
        <div className="transport-center">
          <div className="transport-controls">
            <button
              id="btn-transport-play"
              type="button"
              className={`transport-btn ${isShow ? "stage-lg" : ""} ${isPlaying ? "play-active" : ""}`}
              onClick={(e) => {
                e.currentTarget.blur();
                onTogglePlay();
              }}
              disabled={isLoadingAudio}
              title="Reproduzir / Pausar (Espaço)"
            >
              {isPlaying ? <Pause size={isShow ? 18 : 16} /> : <Play size={isShow ? 18 : 16} />}
            </button>
            <button
              id="btn-transport-stop"
              type="button"
              className={`transport-btn ${isShow ? "stage-lg" : ""} ${stopArmed ? "stop-armed" : ""}`}
              onClick={handleStopClick}
              disabled={isLoadingAudio}
              title={
                stopArmed
                  ? "Clique novamente para parar"
                  : isShow && isPlaying
                    ? "Clique duas vezes para parar durante o show"
                    : "Parar e voltar ao início"
              }
            >
              <Square size={isShow ? 16 : 14} />
            </button>
            {onPanicFade && (
              <button
                id="btn-transport-panic"
                type="button"
                className={`btn btn-sm transport-panic-btn ${panicActive ? "pulsing" : ""}`}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onPanicFade();
                }}
                disabled={!isPlaying && !panicActive}
                title="Pânico: fade de emergência (Shift + Esc)"
                aria-label="Pânico (fade de emergência)"
              >
                <OctagonAlert size={13} />
                <span>{panicActive ? "Parar agora" : "Pânico"}</span>
              </button>
            )}
            {isShow && onToggleStageLock && (
              <button
                id="btn-stage-lock"
                type="button"
                className={`btn btn-sm stage-lock-btn ${stageLocked ? "locked" : "btn-secondary"}`}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onToggleStageLock();
                }}
                title={stageLocked ? "Destravar controles de palco" : "Travar controles durante o show"}
                aria-label={stageLocked ? "Palco Travado" : "Travar Palco"}
              >
                {stageLocked ? <Lock size={13} /> : <Unlock size={13} />}
                <span>{stageLocked ? "Palco Travado" : "Travar Palco"}</span>
              </button>
            )}
            {isLoadingAudio && audioLoadProgress && (
              <span className="status-pill warn" style={{ whiteSpace: "nowrap" }}>
                Áudio {audioLoadProgress.loaded}/{audioLoadProgress.total}
              </span>
            )}
            {!isShow && (
              <button
                id="btn-transport-loop"
                type="button"
                className={`transport-btn ${loopRegion ? "loop-active" : ""}`}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onToggleLoop();
                }}
                disabled={isLoadingAudio || !activeRegion}
                title="Repetir parte selecionada"
              >
                <Repeat size={15} />
              </button>
            )}
          </div>

          <div className="lcd-display">
            <div className="lcd-cell">
              <span className="lcd-label">Compasso</span>
              <span className="lcd-value amber">
                {barStr}:{currentBarBeat.beat}
              </span>
            </div>
            <div className="lcd-divider" />
            <div className="lcd-cell">
              <span className="lcd-label">Tempo</span>
              <span className="lcd-value">{formatTime(currentTime)}</span>
            </div>
            <div className="lcd-divider" />
            <div className="lcd-cell">
              <span className="lcd-label">Andamento</span>
              <span className="lcd-value emerald">
                {activeRegion
                  ? Number.isInteger(activeRegion.target_bpm)
                    ? activeRegion.target_bpm.toFixed(0)
                    : Math.round(activeRegion.target_bpm).toFixed(0)
                  : Number.isInteger(activeProject.average_bpm)
                    ? activeProject.average_bpm.toFixed(0)
                    : Math.round(activeProject.average_bpm).toFixed(0)}
              </span>
            </div>
            <div className="lcd-divider lcd-divider-timesig" />
            <div className="lcd-cell lcd-cell-timesig">
              <span className="lcd-label">Fórmula</span>
              <span className="lcd-value sky">
                {activeRegion
                  ? `${activeRegion.time_signature_num}/${activeRegion.time_signature_den}`
                  : "4/4"}
              </span>
            </div>
          </div>

          {upcomingCue && (
            <div className={`live-cue-banner ${isShow ? "stage" : ""}`} title={`Próximo aviso: ${upcomingCue.text}`}>
              <Radio size={13} />
              <span>{upcomingCue.display_label}</span>
            </div>
          )}
        </div>
      )}

      <div className="transport-right">
        {onOpenShortcuts && (
          <button
            id="btn-shortcuts-help"
            type="button"
            className="btn btn-secondary btn-icon"
            style={{ width: 32, height: 32 }}
            onClick={(e) => {
              e.currentTarget.blur();
              onOpenShortcuts();
            }}
            title="Atalhos de teclado (? ou F1)"
            aria-label="Atalhos de teclado"
          >
            <Keyboard size={14} />
          </button>
        )}
        {jobsPopoverSlot}
        {activeProject && (
          <>
            <div className="master-volume" title="Volume Geral">
              <Volume2 size={14} color="#a2adbe" style={{ flexShrink: 0 }} />
              <EditableSlider
                className="master-slider-wrap"
                sliderClassName="studio-slider amber"
                sliderStyle={{ width: 64 }}
                labelClassName="mini-label master-vol-label"
                min={0}
                max={1.2}
                step={0.01}
                value={masterVolume}
                defaultValue={0.9}
                ariaLabel="Volume Geral"
                title={`Volume Geral: ${Math.round(masterVolume * 100)}%`}
                formatDisplay={(v) => `${Math.round(v * 100)}%`}
                formatEditInitial={(v) => String(Math.round(v * 100))}
                parseInput={(raw) => parsePercentInput(raw, 0, 1.2)}
                onGestureStart={() => onMasterGestureStart?.()}
                onGestureEnd={() => onMasterGestureEnd?.()}
                onChange={onMasterVolumeChange}
              />
              <MasterLevelMeter engine={engine} />
            </div>
            {onOpenMasterRack && (
              <button
                id="btn-master-rack-header"
                type="button"
                className={`btn btn-secondary btn-sm master-rack-btn ${masterRackEnabled ? "is-active" : ""}`}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onOpenMasterRack();
                }}
                title={
                  masterRackEnabled
                    ? "Master do Show (Ativo) — clique para abrir o rack de Master / Mix Bus"
                    : "Abrir rack de Master / Mix Bus (Tape, EQ, Bus Comp, Multibanda, Limiter)"
                }
                aria-label="Abrir Master"
              >
                <span className={`rack-led mini ${masterRackEnabled ? "on" : ""}`} aria-hidden="true" />
                <SlidersHorizontal size={13} />
                <span className="btn-label-md">Master</span>
              </button>
            )}
            {!isShow && (
              <>
                <button
                  id="btn-reseparate-header"
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={onOpenReseparate}
                  disabled={isActiveProjectLocked || activeProject?.import_mode === "multitrack"}
                  title={
                    activeProject?.import_mode === "multitrack"
                      ? "VS importado já em faixas separadas"
                      : isActiveProjectLocked
                        ? "Aguarde a atualização dos instrumentos concluir"
                        : activeProject?.import_mode === "single_unseparated"
                          ? "Separar instrumentos desta música"
                          : "Refazer separação dos instrumentos"
                  }
                >
                  <RefreshCw size={13} />
                  <span className="btn-label-md">Separar</span>
                </button>
                <button
                  id="btn-export-header"
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={onOpenExportTab}
                  disabled={isActiveProjectLocked}
                  title={
                    isActiveProjectLocked
                      ? "Aguarde a atualização dos instrumentos concluir"
                      : "Exportar arquivos de áudio"
                  }
                >
                  <Download size={14} />
                  <span className="btn-label-md">Exportar</span>
                </button>
              </>
            )}
          </>
        )}
      </div>
    </header>
  );
};
