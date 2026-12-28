import React from "react";
import type { MultitrackAudioEngine } from "../audio/MultitrackAudioEngine";
import type { AppMode, RegenciaSourceMode, StemTrackInfo, TrackMixState } from "../types";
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
  hasOriginalRegencia?: boolean;
  activeRegenciaSource?: RegenciaSourceMode;
  onChangeRegenciaSource?: (source: RegenciaSourceMode) => void;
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
  hasOriginalRegencia = false,
  activeRegenciaSource = "generated",
  onChangeRegenciaSource,
  onChangeMix,
  onMixGestureStart,
  onMixGestureEnd,
}) => {
  const isShow = mode === "show";
  const hideSolo = isShow && isPlaying;
  const disableInlineEdit = isShow && isPlaying;
  const displayName = track.id === "other" && /synths/i.test(track.name) ? "Outros" : track.name;

  return (
    <div className={`track-header-card ${isShow ? "show-mode" : ""}`}>
      <div className="track-color-bar" style={{ background: track.color }} />

      <div className="track-header-main">
        <div className="track-header-top">
          <div className="track-name-wrap">
            <span className="track-name" title={displayName}>
              {displayName}
            </span>
            {hasOverride && <span className="override-dot" title="Ajuste próprio desta música" />}
            {track.id === "regencia" && hasOriginalRegencia && onChangeRegenciaSource ? (
              <div className="regencia-source-toggle" role="group" aria-label="Origem da Regência">
                <button
                  type="button"
                  className={activeRegenciaSource === "original" ? "active" : ""}
                  onClick={() => onChangeRegenciaSource("original")}
                  title="Ouvir a Regência original importada"
                >
                  Original
                </button>
                <button
                  type="button"
                  className={activeRegenciaSource === "generated" ? "active" : ""}
                  onClick={() => onChangeRegenciaSource("generated")}
                  title="Ouvir a Regência gerada pelo app"
                >
                  Gerada
                </button>
              </div>
            ) : (
              <span className="track-tag">{track.category === "guide" ? "GUIA" : "FAIXA"}</span>
            )}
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
            ariaLabel={`Volume de ${displayName}`}
            title={`Volume: ${Math.round(mix.volume * 100)}%`}
            formatDisplay={(v) => String(Math.round(v * 100))}
            formatEditInitial={(v) => String(Math.round(v * 100))}
            parseInput={(raw) => parsePercentInput(raw, 0, 1.3)}
            onGestureStart={() => onMixGestureStart?.(`${track.id}:volume`)}
            onGestureEnd={() => onMixGestureEnd?.(`${track.id}:volume`, `Ajustar volume (${displayName})`)}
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
            ariaLabel={`Balanço de ${displayName}`}
            title={`Balanço E/D: ${formatPanLabel(mix.pan)}`}
            formatDisplay={formatPanLabel}
            formatEditInitial={formatPanLabel}
            parseInput={parsePanInput}
            onGestureStart={() => onMixGestureStart?.(`${track.id}:pan`)}
            onGestureEnd={() => onMixGestureEnd?.(`${track.id}:pan`, `Ajustar balanço (${displayName})`)}
            onChange={(val) => onChangeMix(track.id, { pan: val })}
          />
        </div>
      </div>

      <TrackLevelMeter trackId={track.id} engine={engine} />
    </div>
  );
};
