import React from "react";
import { SlidersHorizontal } from "lucide-react";
import type { MultitrackAudioEngine } from "../audio/MultitrackAudioEngine";
import type { AppMode, RegenciaSourceMode, StemTrackInfo, TrackMixState } from "../types";
import { formatPanLabel, getShortTrackName } from "../uiLabels";
import { withShortcut } from "../utils/shortcuts";
import {
  EditableSlider,
  formatTrackDb,
  linearToTrackDb,
  parsePanInput,
  parseTrackDbInput,
  snapTrackDb,
  TRACK_VOLUME_MAX_DB,
  TRACK_VOLUME_MIN_DB,
  TRACK_VOLUME_STEP_DB,
  trackDbToLinear,
} from "./EditableSlider";
import { TrackLevelMeter } from "./LevelMeter";

interface TrackHeaderProps {
  mode: AppMode;
  isPlaying: boolean;
  track: StemTrackInfo;
  mix: TrackMixState;
  engine?: MultitrackAudioEngine | null;
  hasOverride?: boolean;
  hasTreatmentActive?: boolean;
  onOpenTreatment?: (trackId: string) => void;
  hasOriginalRegencia?: boolean;
  activeRegenciaSource?: RegenciaSourceMode;
  onChangeRegenciaSource?: (source: RegenciaSourceMode) => void;
  onChangeMix: (trackId: string, patch: Partial<TrackMixState>) => void;
  onMixGestureStart?: (key: string) => void;
  onMixGestureEnd?: (key: string, label: string) => void;
}

export const TrackHeader: React.FC<TrackHeaderProps> = React.memo(({
  mode,
  isPlaying,
  track,
  mix,
  engine = null,
  hasOverride = false,
  hasTreatmentActive = false,
  onOpenTreatment,
  hasOriginalRegencia = false,
  activeRegenciaSource = "generated",
  onChangeRegenciaSource,
  onChangeMix,
  onMixGestureStart,
  onMixGestureEnd,
}) => {
  const isShow = mode === "show";
  const hideSolo = isShow && isPlaying;
  const displayName = getShortTrackName(track.id, track.name);
  const volumeDb = linearToTrackDb(mix.volume);
  const isGuide =
    track.category === "guide" ||
    track.id === "click" ||
    track.id === "regencia" ||
    track.id === "regencia_original";
  const isMono = !isGuide && Boolean(mix.mono);
  const muteShortcutId =
    track.id === "click"
      ? "mute_click"
      : track.id === "regencia"
        ? "mute_regencia"
        : track.id === "vocals"
          ? "mute_vocals"
          : null;
  const muteTitle = muteShortcutId
    ? withShortcut(`Silenciar / Ativar ${displayName}`, muteShortcutId)
    : "Silenciar faixa";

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
            {isShow && track.category !== "guide" && hasTreatmentActive && (
              <span className="track-tag active" title="Tratamento ativo nesta faixa">
                Tratado
              </span>
            )}
            {track.id === "regencia" && hasOriginalRegencia && onChangeRegenciaSource ? (
              <div className="regencia-source-toggle" role="group" aria-label="Origem da Regência">
                <button
                  type="button"
                  className={activeRegenciaSource === "original" ? "active" : ""}
                  aria-pressed={activeRegenciaSource === "original"}
                  onClick={() => onChangeRegenciaSource("original")}
                  title="Ouvir a Regência original importada"
                >
                  Original
                </button>
                <button
                  type="button"
                  className={activeRegenciaSource === "generated" ? "active" : ""}
                  aria-pressed={activeRegenciaSource === "generated"}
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
            {!isShow && track.category !== "guide" && onOpenTreatment && (
              <button
                type="button"
                className={`ms-btn ${hasTreatmentActive ? "fx-on" : ""}`}
                aria-haspopup="dialog"
                onClick={(e) => {
                  if (e.detail > 0) e.currentTarget.blur();
                  onOpenTreatment(track.id);
                }}
                title={`Tratamento da faixa (${displayName}) — ${hasTreatmentActive ? "(Ativo)" : "(Inativo)"}`}
                aria-label={`Tratamento da faixa (${displayName})`}
              >
                <SlidersHorizontal size={11} />
              </button>
            )}
            <button
              type="button"
              className={`ms-btn ${isShow ? "stage-mute" : ""} ${mix.muted ? "mute-on" : ""}`}
              aria-pressed={mix.muted}
              aria-label={`Silenciar ${displayName}`}
              onClick={(e) => {
                if (e.detail > 0) e.currentTarget.blur();
                onChangeMix(track.id, { muted: !mix.muted });
              }}
              title={muteTitle}
            >
              M
            </button>
            {!hideSolo && (
              <button
                type="button"
                className={`ms-btn ${mix.solo ? "solo-on" : ""}`}
                aria-pressed={mix.solo}
                aria-label={`Solo ${displayName}`}
                onClick={(e) => {
                  if (e.detail > 0) e.currentTarget.blur();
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
            min={TRACK_VOLUME_MIN_DB}
            max={TRACK_VOLUME_MAX_DB}
            step={TRACK_VOLUME_STEP_DB}
            value={volumeDb}
            defaultValue={0}
            ariaLabel={`Volume de ${displayName}`}
            title={`Volume: ${formatTrackDb(volumeDb)}`}
            formatDisplay={formatTrackDb}
            formatEditInitial={(db) => (db <= TRACK_VOLUME_MIN_DB ? "-∞" : String(snapTrackDb(db)))}
            parseInput={parseTrackDbInput}
            onGestureStart={() => onMixGestureStart?.(`${track.id}:volume`)}
            onGestureEnd={() => onMixGestureEnd?.(`${track.id}:volume`, `Ajustar volume (${displayName})`)}
            onChange={(db) => onChangeMix(track.id, { volume: trackDbToLinear(db) })}
          />

          <EditableSlider
            className="pan-wrap"
            sliderClassName="studio-slider"
            labelClassName="mini-label"
            min={-1}
            max={1}
            step={0.01}
            value={mix.pan}
            defaultValue={0}
            ariaLabel={`Balanço de ${displayName}`}
            title={`Balanço E/D: ${formatPanLabel(mix.pan)}`}
            formatDisplay={formatPanLabel}
            formatEditInitial={formatPanLabel}
            parseInput={parsePanInput}
            onGestureStart={() => onMixGestureStart?.(`${track.id}:pan`)}
            onGestureEnd={() => onMixGestureEnd?.(`${track.id}:pan`, `Ajustar balanço (${displayName})`)}
            onChange={(val) => onChangeMix(track.id, { pan: val })}
          />

          {!isGuide ? (
            <button
              type="button"
              className={`track-mono-btn ${isMono ? "mono-on" : ""}`}
              aria-pressed={isMono}
              aria-label={`Canal de ${displayName}: ${isMono ? "Mono" : "Estéreo"}`}
              title={
                isMono
                  ? "Faixa em Mono — clique para voltar para Estéreo"
                  : "Faixa em Estéreo — clique para somar em Mono"
              }
              onClick={(e) => {
                if (e.detail > 0) e.currentTarget.blur();
                onChangeMix(track.id, { mono: !isMono });
              }}
            >
              {isMono ? "MONO" : "ST"}
            </button>
          ) : (
            <span className="track-mono-spacer" aria-hidden="true" />
          )}
        </div>
      </div>

      <TrackLevelMeter trackId={track.id} engine={engine} />
    </div>
  );
});
TrackHeader.displayName = "TrackHeader";
