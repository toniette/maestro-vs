import React from "react";
import type { AppMode, StemTrackInfo, TrackMixState } from "../types";
import { formatPanLabel } from "../uiLabels";

interface TrackHeaderProps {
  mode: AppMode;
  isPlaying: boolean;
  track: StemTrackInfo;
  mix: TrackMixState;
  hasOverride?: boolean;
  onChangeMix: (trackId: string, patch: Partial<TrackMixState>) => void;
  onMixGestureStart?: (key: string) => void;
  onMixGestureEnd?: (key: string, label: string) => void;
}

export const TrackHeader: React.FC<TrackHeaderProps> = ({
  mode,
  isPlaying,
  track,
  mix,
  hasOverride = false,
  onChangeMix,
  onMixGestureStart,
  onMixGestureEnd,
}) => {
  const isShow = mode === "show";
  const hideSolo = isShow && isPlaying;

  return (
    <div className={`track-header-card ${isShow ? "show-mode" : ""}`}>
      <div className="track-color-bar" style={{ background: track.color }} />

      <div className="track-header-top">
        <div className="track-name-wrap">
          <span className="track-name" title={track.name}>
            {track.name}
          </span>
          {hasOverride && <span className="override-dot" title="Ajuste próprio desta música" />}
          <span className="track-tag">{track.category === "guide" ? "GUIA" : "FAIXA"}</span>
        </div>

        <div className="ms-group">
          <button
            type="button"
            className={`ms-btn ${isShow ? "stage-mute" : ""} ${mix.muted ? "mute-on" : ""}`}
            onClick={(e) => {
              e.currentTarget.blur();
              onChangeMix(track.id, { muted: !mix.muted });
            }}
            title="Silenciar faixa (Mute)"
          >
            M
          </button>
          {!hideSolo && (
            <button
              type="button"
              className={`ms-btn ${mix.solo ? "solo-on" : ""}`}
              onClick={(e) => {
                e.currentTarget.blur();
                onChangeMix(track.id, { solo: !mix.solo });
              }}
              title="Ouvir só esta faixa (Solo)"
            >
              S
            </button>
          )}
        </div>
      </div>

      <div className="track-controls-row">
        <div className="fader-wrap" title={`Volume: ${Math.round(mix.volume * 100)}%`}>
          <input
            type="range"
            className={`studio-slider ${track.category === "guide" ? "amber" : ""}`}
            min={0}
            max={1.3}
            step={0.02}
            value={mix.volume}
            onWheel={(e) => e.currentTarget.blur()}
            onPointerDown={() => onMixGestureStart?.(`${track.id}:volume`)}
            onPointerUp={() => onMixGestureEnd?.(`${track.id}:volume`, `Ajustar volume (${track.name})`)}
            onPointerCancel={() => onMixGestureEnd?.(`${track.id}:volume`, `Ajustar volume (${track.name})`)}
            onChange={(e) => onChangeMix(track.id, { volume: parseFloat(e.target.value) })}
          />
          <span className="mini-label">{Math.round(mix.volume * 100)}</span>
        </div>

        <div className="pan-wrap" title={`Balanço E/D: ${formatPanLabel(mix.pan)}`}>
          <input
            type="range"
            className="studio-slider"
            min={-1}
            max={1}
            step={0.1}
            value={mix.pan}
            onWheel={(e) => e.currentTarget.blur()}
            onPointerDown={() => onMixGestureStart?.(`${track.id}:pan`)}
            onPointerUp={() => onMixGestureEnd?.(`${track.id}:pan`, `Ajustar balanço (${track.name})`)}
            onPointerCancel={() => onMixGestureEnd?.(`${track.id}:pan`, `Ajustar balanço (${track.name})`)}
            onChange={(e) => onChangeMix(track.id, { pan: parseFloat(e.target.value) })}
          />
          <span className="mini-label">{formatPanLabel(mix.pan)}</span>
        </div>
      </div>
    </div>
  );
};
