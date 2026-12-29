import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  FastForward,
  Maximize2,
  Minimize2,
  Repeat,
  Sun,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import type { CueEvent, ProjectMap, ShowSongItem, TempoRegion, TrackMixState } from "../types";
import { resolveDisplayKey } from "../utils/musicalKey";

interface StageHudProps {
  project: ProjectMap;
  activeSongItem: ShowSongItem | null;
  nextSongTitle: string | null;
  currentTime: number;
  isPlaying: boolean;
  currentBar: number;
  currentBeat: number;
  timeSigNum: number;
  timeSigDen: number;
  currentBpm: number;
  currentRegion: TempoRegion | null;
  nextRegion: TempoRegion | null;
  upcomingCue: CueEvent | null;
  setlistRemainingSec: number;
  mixStates: Record<string, TrackMixState>;
  stageLocked: boolean;
  panicActive: boolean;
  suppressedCueCount?: number;
  loopRegionId?: string | null;
  loopExiting?: boolean;
  queuedRegionId?: string | null;
  autoAdvanceCountdown?: {
    secondsLeft: number;
    nextTitle: string;
    preparing: boolean;
  } | null;
  onToggleTrackMute: (trackId: string) => void;
  onToggleVsMute: () => void;
  onToggleLoopRegion?: () => void;
  onJumpToRegion?: (region: TempoRegion) => void;
  onCancelAutoAdvance?: () => void;
  onStartNextNow?: () => void;
  onOpenTimelineView?: () => void;
}

function formatClock(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export const StageHud: React.FC<StageHudProps> = ({
  project,
  activeSongItem,
  nextSongTitle,
  currentTime,
  isPlaying,
  currentBar,
  currentBeat,
  timeSigNum,
  timeSigDen,
  currentBpm,
  currentRegion,
  nextRegion,
  upcomingCue,
  setlistRemainingSec,
  mixStates,
  stageLocked,
  panicActive,
  suppressedCueCount = 0,
  loopRegionId = null,
  loopExiting = false,
  queuedRegionId = null,
  autoAdvanceCountdown = null,
  onToggleTrackMute,
  onToggleVsMute,
  onToggleLoopRegion,
  onJumpToRegion,
  onCancelAutoAdvance,
  onStartNextNow,
  onOpenTimelineView,
}) => {
  const [wakeLockActive, setWakeLockActive] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  const toggleWakeLock = async () => {
    try {
      const nav = navigator as Navigator & {
        wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> };
      };
      if (!nav.wakeLock) return;
      if (!wakeLockActive) {
        await nav.wakeLock.request("screen");
        setWakeLockActive(true);
      } else {
        setWakeLockActive(false);
      }
    } catch {
      setWakeLockActive(false);
    }
  };

  const toggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // ignore if unsupported
    }
  };

  const remainingSec = Math.max(0, project.total_duration_sec - currentTime);
  const progressPct =
    project.total_duration_sec > 0
      ? Math.max(0, Math.min(100, (currentTime / project.total_duration_sec) * 100))
      : 0;
  const displayKey = resolveDisplayKey(
    project.musical_key,
    activeSongItem?.key,
    activeSongItem?.transpose_semitones ?? project.transpose_semitones ?? 0
  );

  const clickMuted = Boolean(mixStates.click?.muted);
  const regMuted = Boolean(mixStates.regencia?.muted);
  const vocalsMuted = Boolean(mixStates.vocals?.muted);
  const hasVocals = project.tracks.some((t) => t.id === "vocals");
  const vsTrackIds = project.tracks
    .filter((t) => t.id !== "click" && t.id !== "regencia" && t.id !== "regencia_original")
    .map((t) => t.id);
  const vsAllMuted = vsTrackIds.length > 0 && vsTrackIds.every((id) => Boolean(mixStates[id]?.muted));

  return (
    <section className={`stage-hud ${panicActive ? "panic-active" : ""}`} aria-label="Modo Palco">
      {/* Band 1: 6-ft legible performance cockpit */}
      <div className="stage-hud-main">
        <div className="stage-hud-top">
          <div className="stage-hud-song">
            <div className="stage-hud-title-row">
              <h1 className="stage-hud-title">{project.title}</h1>
              {displayKey && <span className="stage-hud-key-badge">Tom {displayKey}</span>}
              <span className="stage-hud-meta-pill">
                {Math.round(currentBpm)} BPM · {timeSigNum}/{timeSigDen}
              </span>
            </div>
            <div className="stage-hud-section-row">
              <span className="stage-hud-section-now">
                {currentRegion ? currentRegion.name : "—"}
              </span>
              {nextRegion && (
                <span className="stage-hud-section-next">
                  → {nextRegion.name}
                </span>
              )}
              {suppressedCueCount > 0 && (
                <span className="stage-hud-conflict-badge" title="Aviso ocultado por contagem ativa">
                  <AlertTriangle size={14} /> {suppressedCueCount} aviso(s) ocultado(s)
                </span>
              )}
            </div>
          </div>

          <div className="stage-hud-clocks">
            <div className={`stage-hud-beat-block ${isPlaying ? "playing" : ""}`}>
              <span className="stage-hud-beat-label">Compasso</span>
              <span className="stage-hud-beat-val">
                {currentBar}:{currentBeat}
              </span>
            </div>
            <div className="stage-hud-timer-block">
              <span className="stage-hud-beat-label">Tempo restante</span>
              <span className="stage-hud-remaining">{formatClock(remainingSec)}</span>
              <span className="stage-hud-elapsed">
                Decorrido {formatClock(currentTime)} · Show {formatClock(setlistRemainingSec)}
              </span>
            </div>
          </div>
        </div>

        <div className="stage-hud-progress">
          <div className="stage-hud-progress-fill" style={{ width: `${progressPct}%` }} />
        </div>

        {/* Enlarged Regência Banner */}
        <div className={`stage-hud-cue-banner ${upcomingCue?.cue_kind === "count_in" ? "is-count-in" : ""}`}>
          <span className="stage-hud-cue-kicker">
            {upcomingCue?.cue_kind === "count_in" ? "Contagem" : "Próxima regência"}
          </span>
          <span className="stage-hud-cue-text">
            {upcomingCue ? upcomingCue.text : isPlaying ? "—" : "Pronto para iniciar"}
          </span>
        </div>

        {/* Quantized Section Jump Pills + Loop/Vamp */}
        {project.regions.length > 0 && (
          <div className="stage-hud-sections">
            <span className="stage-hud-cue-kicker">Ir para</span>
            <div className="stage-hud-pill-row">
              {project.regions.map((reg) => {
                const isCur = currentRegion?.id === reg.id;
                const isQueued = queuedRegionId === reg.id;
                const isLooping = loopRegionId === reg.id;
                return (
                  <button
                    key={reg.id}
                    type="button"
                    className={`stage-section-pill ${isCur ? "active" : ""} ${
                      isQueued ? "queued" : ""
                    } ${isLooping ? "looping" : ""}`}
                    onClick={(e) => {
                      e.currentTarget.blur();
                      onJumpToRegion?.(reg);
                    }}
                  >
                    {isQueued && "→ "}
                    {isLooping && "∞ "}
                    {reg.name}
                  </button>
                );
              })}
              {onToggleLoopRegion && currentRegion && (
                <button
                  type="button"
                  className={`stage-section-pill stage-vamp-btn ${loopRegionId ? "looping" : ""}`}
                  onClick={(e) => {
                    e.currentTarget.blur();
                    onToggleLoopRegion();
                  }}
                >
                  <Repeat size={14} />
                  {loopRegionId
                    ? loopExiting
                      ? "Saindo no fim do compasso..."
                      : "Sair no fim da parte"
                    : "Repetir parte"}
                </button>
              )}
            </div>
          </div>
        )}

        {nextSongTitle && (
          <div className="stage-hud-next-song">
            <span>Próxima música:</span>
            <strong>{nextSongTitle}</strong>
          </div>
        )}
      </div>

      {/* Footer: Quick Mutes + Stage Utilities */}
      <div className="stage-hud-footer">
        <div className="stage-hud-quick-mutes">
          <button
            type="button"
            className={`stage-mute-btn ${clickMuted ? "muted" : ""}`}
            onClick={(e) => {
              e.currentTarget.blur();
              onToggleTrackMute("click");
            }}
          >
            {clickMuted ? <VolumeX size={15} /> : <Volume2 size={15} />}
            Click
          </button>
          <button
            type="button"
            className={`stage-mute-btn ${regMuted ? "muted" : ""}`}
            onClick={(e) => {
              e.currentTarget.blur();
              onToggleTrackMute("regencia");
            }}
          >
            {regMuted ? <VolumeX size={15} /> : <Volume2 size={15} />}
            Regência
          </button>
          {hasVocals && (
            <button
              type="button"
              className={`stage-mute-btn ${vocalsMuted ? "muted" : ""}`}
              onClick={(e) => {
                e.currentTarget.blur();
                onToggleTrackMute("vocals");
              }}
            >
              {vocalsMuted ? <VolumeX size={15} /> : <Volume2 size={15} />}
              Voz
            </button>
          )}
          <button
            type="button"
            className={`stage-mute-btn ${vsAllMuted ? "muted" : ""}`}
            onClick={(e) => {
              e.currentTarget.blur();
              onToggleVsMute();
            }}
          >
            {vsAllMuted ? <VolumeX size={15} /> : <Volume2 size={15} />}
            VS
          </button>
        </div>

        <div className="stage-hud-utils">
          <button
            type="button"
            className={`stage-util-btn ${wakeLockActive ? "active" : ""}`}
            onClick={(e) => {
              e.currentTarget.blur();
              void toggleWakeLock();
            }}
            title="Manter tela acesa"
          >
            <Sun size={14} /> Manter tela acesa
          </button>
          <button
            type="button"
            className="stage-util-btn"
            onClick={(e) => {
              e.currentTarget.blur();
              void toggleFullscreen();
            }}
            title="Tela cheia"
          >
            {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            Tela cheia
          </button>
          {!stageLocked && !isPlaying && onOpenTimelineView && (
            <button
              type="button"
              className="stage-util-btn"
              onClick={(e) => {
                e.currentTarget.blur();
                onOpenTimelineView();
              }}
            >
              Linha do tempo
            </button>
          )}
        </div>
      </div>

      {/* Inter-Song Auto-Advance Countdown Overlay */}
      {autoAdvanceCountdown && (
        <div className="stage-countdown-overlay" role="dialog" aria-label="Avanço automático">
          <div className="stage-countdown-card">
            <div className="stage-countdown-kicker">
              {autoAdvanceCountdown.preparing
                ? "Preparando próxima música..."
                : `Próxima música em ${autoAdvanceCountdown.secondsLeft}s`}
            </div>
            <div className="stage-countdown-title">{autoAdvanceCountdown.nextTitle}</div>
            <div className="stage-countdown-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={onCancelAutoAdvance}
              >
                <X size={14} /> Cancelar
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={onStartNextNow}
              >
                <FastForward size={14} /> Começar agora
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
