import React from "react";
import {
  Download,
  FolderPlus,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Repeat,
  Square,
  Volume2,
  Waves,
} from "lucide-react";
import type { CueEvent, ProjectMap, TempoRegion } from "../types";

interface TopTransportBarProps {
  projects: ProjectMap[];
  activeProject: ProjectMap | null;
  onSelectProject: (id: string) => void;
  onOpenImport: () => void;
  onOpenReseparate: () => void;
  onOpenExportTab: () => void;
  isPlaying: boolean;
  isLoadingAudio: boolean;
  currentTime: number;
  currentBarBeat: { bar: number; beat: number; isCountIn: boolean };
  activeRegion: TempoRegion | null;
  upcomingCue: CueEvent | null;
  loopRegion: boolean;
  onTogglePlay: () => void;
  onStop: () => void;
  onToggleLoop: () => void;
  masterVolume: number;
  onMasterVolumeChange: (val: number) => void;
}

function formatTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const ds = Math.floor((sec % 1) * 10);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${ds}`;
}

export const TopTransportBar: React.FC<TopTransportBarProps> = ({
  projects,
  activeProject,
  onSelectProject,
  onOpenImport,
  onOpenReseparate,
  onOpenExportTab,
  isPlaying,
  isLoadingAudio,
  currentTime,
  currentBarBeat,
  activeRegion,
  upcomingCue,
  loopRegion,
  onTogglePlay,
  onStop,
  onToggleLoop,
  masterVolume,
  onMasterVolumeChange,
}) => {
  const barStr = currentBarBeat.isCountIn
    ? String(currentBarBeat.bar) // e.g., -2, -1
    : String(currentBarBeat.bar).padStart(3, "0");

  return (
    <header className="transport-bar">
      <div className="transport-left">
        <div className="brand-mark">
          <div className="brand-emblem" aria-hidden="true">
            <Waves size={19} strokeWidth={2.4} />
          </div>
          <div>
            <div className="brand-title">MaestroVS</div>
            <div className="brand-sub">Estúdio Multipista</div>
          </div>
        </div>

        <div className="project-selector">
          {projects.length > 0 && (
            <select
              id="project-switcher"
              className="project-select"
              value={activeProject?.project_id ?? ""}
              onChange={(e) => onSelectProject(e.target.value)}
              title="Trocar projeto VS"
            >
              {projects.map((p) => (
                <option key={p.project_id} value={p.project_id}>
                  {p.title}
                </option>
              ))}
            </select>
          )}
          <button
            id="btn-new-song"
            className="btn btn-secondary btn-sm"
            onClick={onOpenImport}
            title="Importar nova música ou gerar demo"
          >
            <FolderPlus size={14} />
            Nova Música
          </button>
        </div>
      </div>

      {activeProject && (
        <div className="transport-center">
          <div className="transport-controls">
            <button
              id="btn-transport-play"
              className={`transport-btn ${isPlaying ? "play-active" : ""}`}
              onClick={onTogglePlay}
              disabled={isLoadingAudio}
              title="Reproduzir / Pausar (Espaço)"
            >
              {isPlaying ? <Pause size={16} /> : <Play size={16} />}
            </button>
            <button
              id="btn-transport-stop"
              className="transport-btn"
              onClick={onStop}
              disabled={isLoadingAudio}
              title="Parar e voltar ao início"
            >
              <Square size={14} />
            </button>
            <button
              id="btn-transport-loop"
              className={`transport-btn ${loopRegion ? "loop-active" : ""}`}
              onClick={onToggleLoop}
              disabled={isLoadingAudio || !activeRegion}
              title="Repetir região selecionada em loop"
            >
              <Repeat size={15} />
            </button>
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
              <span className="lcd-label">Região BPM</span>
              <span className="lcd-value emerald">
                {activeRegion
                  ? Number.isInteger(activeRegion.target_bpm)
                    ? activeRegion.target_bpm.toFixed(0)
                    : activeRegion.target_bpm.toFixed(2).replace(/\.?0+$/, "")
                  : activeProject.average_bpm.toFixed(1)}
              </span>
            </div>
            <div className="lcd-divider" />
            <div className="lcd-cell">
              <span className="lcd-label">Fórmula</span>
              <span className="lcd-value sky">
                {activeRegion
                  ? `${activeRegion.time_signature_num}/${activeRegion.time_signature_den}`
                  : "4/4"}
              </span>
            </div>
          </div>

          {upcomingCue && (
            <div className="live-cue-banner" title={`Próxima regência: ${upcomingCue.text}`}>
              <Radio size={13} />
              <span>{upcomingCue.display_label}</span>
            </div>
          )}
        </div>
      )}

      <div className="transport-right">
        {activeProject && (
          <>
            <div className="master-volume" title="Volume Master">
              <Volume2 size={14} color="#a2adbe" />
              <input
                type="range"
                className="studio-slider amber"
                style={{ width: 72 }}
                min={0}
                max={1.2}
                step={0.02}
                value={masterVolume}
                onChange={(e) => onMasterVolumeChange(parseFloat(e.target.value))}
              />
            </div>
            <button
              id="btn-reseparate-header"
              className="btn btn-secondary btn-sm"
              onClick={onOpenReseparate}
              title={`Stems atuais: ${activeProject.separation_engine_used}. Re-separar preservando regiões e cues.`}
            >
              <RefreshCw size={13} />
              Re-separar ({activeProject.separation_engine_used})
            </button>
            <button
              id="btn-export-header"
              className="btn btn-primary btn-sm"
              onClick={onOpenExportTab}
            >
              <Download size={14} />
              Exportar WAVs
            </button>
          </>
        )}
      </div>
    </header>
  );
};
