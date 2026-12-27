import React from "react";
import type { StemTrackInfo, TrackMixState } from "../types";

interface TrackHeaderProps {
  track: StemTrackInfo;
  mix: TrackMixState;
  onChangeMix: (trackId: string, patch: Partial<TrackMixState>) => void;
}

function formatPan(pan: number): string {
  if (Math.abs(pan) < 0.06) return "C";
  const pct = Math.round(Math.abs(pan) * 100);
  return pan < 0 ? `L${pct}` : `R${pct}`;
}

export const TrackHeader: React.FC<TrackHeaderProps> = ({ track, mix, onChangeMix }) => {
  return (
    <div className="track-header-card">
      <div className="track-color-bar" style={{ background: track.color }} />

      <div className="track-header-top">
        <div className="track-name-wrap">
          <span className="track-name" title={track.name}>
            {track.name}
          </span>
          <span className="track-tag">{track.category === "guide" ? "GUIA" : "STEM"}</span>
        </div>

        <div className="ms-group">
          <button
            className={`ms-btn ${mix.muted ? "mute-on" : ""}`}
            onClick={() => onChangeMix(track.id, { muted: !mix.muted })}
            title="Silenciar faixa (Mute)"
          >
            M
          </button>
          <button
            className={`ms-btn ${mix.solo ? "solo-on" : ""}`}
            onClick={() => onChangeMix(track.id, { solo: !mix.solo })}
            title="Isolar faixa (Solo)"
          >
            S
          </button>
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
            onChange={(e) => onChangeMix(track.id, { volume: parseFloat(e.target.value) })}
          />
          <span className="mini-label">{Math.round(mix.volume * 100)}</span>
        </div>

        <div className="pan-wrap" title={`Pan Estéreo: ${formatPan(mix.pan)}`}>
          <input
            type="range"
            className="studio-slider"
            min={-1}
            max={1}
            step={0.1}
            value={mix.pan}
            onChange={(e) => onChangeMix(track.id, { pan: parseFloat(e.target.value) })}
          />
          <span className="mini-label">{formatPan(mix.pan)}</span>
        </div>
      </div>
    </div>
  );
};
