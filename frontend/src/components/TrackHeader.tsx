import React from "react";
import type { MultitrackAudioEngine } from "../audio/MultitrackAudioEngine";
import type { AppMode, StemTrackInfo, TrackMixState } from "../types";
import { formatPanLabel } from "../uiLabels";
import { EditableSlider, parsePanInput, parsePercentInput } from "./EditableSlider";
import { TrackLevelMeter } from "./LevelMeter";

interface TrackHeaderProps {
  mode: AppMode;
  isPlaying: boolean;
  track: StemTrackInfo;
  mix: TrackMixState;
  engine?: MultitrackAudioEngine | null;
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
  engine = null,
  hasOverride = false,
  onChangeMix,
  onMixGestureStart,
  onMixGestureEnd,
}) => {
  const isShow = mode === "show";
  const hideSolo = isShow && isPlaying;
  const disableInlineEdit = isShow && isPlaying;

  return (
    <div className={`track-header-card ${isShow ? "show-mode" : ""}`}>
      <div className="track-color-bar" style={{ background: track.color }} />

      <div className="track-header-main">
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
          <EditableSlider
            className="fader-wrap"
            sliderClassName={`studio-slider ${track.category === "guide" ? "amber" : ""}`}
            labelClassName="mini-label"
            min={0}
            max={1.3}
            step={0.01}
            value={mix.volume}
            defaultValue={track.default_volume}
            disableInlineEdit={disableInlineEdit}
            ariaLabel={`Volume de ${track.name}`}
            title={`Volume: ${Math.round(mix.volume * 100)}%`}
            formatDisplay={(v) => String(Math.round(v * 100))}
            formatEditInitial={(v) => String(Math.round(v * 100))}
            parseInput={(raw) => parsePercentInput(raw, 0, 1.3)}
            onGestureStart={() => onMixGestureStart?.(`${track.id}:volume`)}
            onGestureEnd={() => onMixGestureEnd?.(`${track.id}:volume`, `Ajustar volume (${track.name})`)}
            onChange={(val) => onChangeMix(track.id, { volume: val })}
          />

          <EditableSlider
            className="pan-wrap"
            sliderClassName="studio-slider"
            labelClassName="mini-label"
            min={-1}
            max={1}
            step={0.01}
            value={mix.pan}
            defaultValue={track.default_pan}
            disableInlineEdit={disableInlineEdit}
            ariaLabel={`Balanço de ${track.name}`}
            title={`Balanço E/D: ${formatPanLabel(mix.pan)}`}
            formatDisplay={formatPanLabel}
            formatEditInitial={formatPanLabel}
            parseInput={parsePanInput}
            onGestureStart={() => onMixGestureStart?.(`${track.id}:pan`)}
            onGestureEnd={() => onMixGestureEnd?.(`${track.id}:pan`, `Ajustar balanço (${track.name})`)}
            onChange={(val) => onChangeMix(track.id, { pan: val })}
          />
        </div>
      </div>

      <TrackLevelMeter trackId={track.id} engine={engine} />
    </div>
  );
};
