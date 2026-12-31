import React, { useEffect, useRef } from "react";
import type { MeterReading, MultitrackAudioEngine } from "../audio/MultitrackAudioEngine";

function dbToNorm(db: number): number {
  if (!Number.isFinite(db) || db <= -60) return 0;
  return Math.max(0, Math.min(1, (db + 60) / 60));
}

interface TrackLevelMeterProps {
  trackId: string;
  engine: MultitrackAudioEngine | null;
}

/**
 * Slim vertical post-fader/post-mute meter pinned to the right edge of TrackHeader.
 * Mutates DOM refs directly inside the shared rAF subscriber (zero React re-renders).
 */
export const TrackLevelMeter: React.FC<TrackLevelMeterProps> = React.memo(
  ({ trackId, engine }) => {
    const fillRef = useRef<HTMLDivElement | null>(null);
    const holdRef = useRef<HTMLDivElement | null>(null);
    const clipRef = useRef<HTMLButtonElement | null>(null);

    useEffect(() => {
      const resetDom = () => {
        if (fillRef.current) fillRef.current.style.transform = "scaleY(0)";
        if (holdRef.current) {
          holdRef.current.style.bottom = "0%";
          holdRef.current.style.opacity = "0";
        }
        if (clipRef.current) clipRef.current.classList.remove("clipped");
      };

      if (!engine) {
        resetDom();
        return;
      }

      const applyReading = (r: MeterReading) => {
        const db = Math.max(r.dbL, r.dbR);
        const holdDb = Math.max(r.holdDbL, r.holdDbR);
        const norm = dbToNorm(db);
        const holdNorm = dbToNorm(holdDb);
        const clipped = r.clippedL || r.clippedR;

        if (fillRef.current) {
          fillRef.current.style.transform = `scaleY(${norm.toFixed(4)})`;
        }
        if (holdRef.current) {
          holdRef.current.style.bottom = `${(holdNorm * 100).toFixed(2)}%`;
          holdRef.current.style.opacity = holdNorm > 0.01 ? "1" : "0";
        }
        if (clipRef.current) {
          clipRef.current.classList.toggle("clipped", clipped);
        }
      };

      return engine.subscribeMeter(trackId, applyReading);
    }, [engine, trackId]);

    return (
      <div className="track-meter-v">
        <button
          ref={clipRef}
          type="button"
          className="track-meter-clip"
          tabIndex={-1}
          aria-label="Limpar aviso de sobrecarga da faixa"
          title="Sinal muito alto (clique para limpar)"
          onClick={(e) => {
            e.stopPropagation();
            engine?.clearMeterClip(trackId);
          }}
        />
        <div className="track-meter-groove" aria-hidden="true">
          <div ref={fillRef} className="track-meter-fill" />
          <div ref={holdRef} className="track-meter-hold" />
        </div>
      </div>
    );
  }
);

interface MasterLevelMeterProps {
  engine: MultitrackAudioEngine | null;
}

/**
 * Compact dual horizontal E / D Master meter with click-to-clear overload indicator.
 * Mutates DOM refs directly (zero React re-renders).
 */
export const MasterLevelMeter: React.FC<MasterLevelMeterProps> = React.memo(({ engine }) => {
  const fillLRef = useRef<HTMLDivElement | null>(null);
  const fillRRef = useRef<HTMLDivElement | null>(null);
  const holdLRef = useRef<HTMLDivElement | null>(null);
  const holdRRef = useRef<HTMLDivElement | null>(null);
  const clipRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!engine) {
      if (fillLRef.current) fillLRef.current.style.transform = "scaleX(0)";
      if (fillRRef.current) fillRRef.current.style.transform = "scaleX(0)";
      if (holdLRef.current) holdLRef.current.style.opacity = "0";
      if (holdRRef.current) holdRRef.current.style.opacity = "0";
      if (clipRef.current) clipRef.current.classList.remove("clipped");
      return;
    }

    const applyReading = (r: MeterReading) => {
      const nL = dbToNorm(r.dbL);
      const nR = dbToNorm(r.dbR);
      const hL = dbToNorm(r.holdDbL);
      const hR = dbToNorm(r.holdDbR);
      if (fillLRef.current) fillLRef.current.style.transform = `scaleX(${nL.toFixed(4)})`;
      if (fillRRef.current) fillRRef.current.style.transform = `scaleX(${nR.toFixed(4)})`;
      if (holdLRef.current) {
        holdLRef.current.style.left = `${(hL * 100).toFixed(2)}%`;
        holdLRef.current.style.opacity = hL > 0.01 ? "1" : "0";
      }
      if (holdRRef.current) {
        holdRRef.current.style.left = `${(hR * 100).toFixed(2)}%`;
        holdRRef.current.style.opacity = hR > 0.01 ? "1" : "0";
      }
      if (clipRef.current) {
        clipRef.current.classList.toggle("clipped", r.clippedL || r.clippedR);
      }
    };

    return engine.subscribeMeter("master", applyReading);
  }, [engine]);

  return (
    <div
      className="master-meter-ed"
      title="Nível geral E/D · Clique no ponto vermelho para limpar aviso de sobrecarga"
    >
      <div className="master-meter-rows">
        <div className="master-meter-row">
          <span className="master-meter-ch">E</span>
          <div className="master-meter-groove">
            <div ref={fillLRef} className="master-meter-fill" />
            <div ref={holdLRef} className="master-meter-hold" />
          </div>
        </div>
        <div className="master-meter-row">
          <span className="master-meter-ch">D</span>
          <div className="master-meter-groove">
            <div ref={fillRRef} className="master-meter-fill" />
            <div ref={holdRRef} className="master-meter-hold" />
          </div>
        </div>
      </div>
      <button
        ref={clipRef}
        type="button"
        className="master-meter-clip"
        tabIndex={-1}
        aria-label="Limpar aviso de sobrecarga do volume geral"
        title="Sinal muito alto (clique para limpar)"
        onClick={(e) => {
          e.stopPropagation();
          engine?.clearMeterClip("master");
        }}
      />
    </div>
  );
});
