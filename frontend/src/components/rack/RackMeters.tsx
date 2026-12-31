import React, { useEffect, useState } from "react";
import type {
  MasterDspMeters,
  MultitrackAudioEngine,
  TrackDspMeters,
} from "../../audio/MultitrackAudioEngine";

const grPct = (db: number, scale = 5) => `${Math.min(100, Math.max(0, Math.abs(db) * scale))}%`;
const fmtNegDb = (db: number) =>
  Math.abs(db) < 0.05 ? "0,0 dB" : `${db.toFixed(1).replace(".", ",")} dB`;

const GR_THRESHOLDS = [-20, -15, -12, -10, -8, -6, -5, -4, -3, -2, -1, -0.4] as const;
const LEVEL_THRESHOLDS = [-36, -30, -24, -18, -14, -10, -8, -6, -4, -3, -1.5, -0.3] as const;
const DRIVE_THRESHOLDS = [4, 12, 20, 28, 36, 44, 52, 60, 68, 76, 86, 96] as const;

function ledToneForSegment(
  mode: "gr" | "level" | "drive",
  idx: number,
  driveTone: "copper" | "olive"
): string {
  if (mode === "gr") {
    if (idx <= 2) return "red";
    if (idx <= 6) return "orange";
    return "amber";
  }
  if (mode === "level") {
    if (idx >= 10) return "red";
    if (idx >= 7) return "amber";
    return "green";
  }
  return driveTone === "olive" ? "olive" : "copper";
}

export interface AnalogLedMeterProps {
  mode: "gr" | "level" | "drive";
  value: number;
  label: string;
  readout: string;
  driveTone?: "copper" | "olive";
  compact?: boolean;
  peakLit?: boolean;
  statusLed?: "on" | "off" | "amber" | "red";
  statusText?: string;
  title?: string;
}

export const AnalogLedMeter: React.FC<AnalogLedMeterProps> = React.memo(
  ({
    mode,
    value,
    label,
    readout,
    driveTone = "copper",
    compact = false,
    peakLit = false,
    statusLed,
    statusText,
    title,
  }) => {
    const safeVal = Number.isFinite(value) ? value : mode === "level" ? -96 : 0;
    const thresholds =
      mode === "gr" ? GR_THRESHOLDS : mode === "level" ? LEVEL_THRESHOLDS : DRIVE_THRESHOLDS;

    const scaleMarks =
      mode === "gr"
        ? ["-20", "-10", "-6", "-3", "0"]
        : mode === "level"
          ? ["-24", "-12", "-6", "-3", "0"]
          : ["0", "25", "50", "75", "100"];

    return (
      <div className={`rack-led-meter ${compact ? "compact" : ""}`} title={title}>
        <div className="rack-led-meter-head">
          <span className="rack-led-meter-label">
            {statusLed && <span className={`rack-led mini ${statusLed}`} />}
            <span>{statusText ?? label}</span>
          </span>
          <span className="rack-led-meter-readout">{readout}</span>
        </div>

        <div className={`rack-led-trough ${mode}`} aria-hidden="true">
          {thresholds.map((th, idx) => {
            const lit =
              mode === "gr"
                ? safeVal <= th && safeVal < -0.15
                : mode === "level"
                  ? safeVal >= th || (peakLit && idx === thresholds.length - 1)
                  : safeVal >= th;
            const tone = ledToneForSegment(mode, idx, driveTone);
            return (
              <span
                key={idx}
                className={`rack-led-seg ${lit ? `lit ${tone}` : "off"}`}
              />
            );
          })}
        </div>

        <div className="rack-led-scale" aria-hidden="true">
          {scaleMarks.map((m) => (
            <span key={m}>{m}</span>
          ))}
        </div>
      </div>
    );
  }
);

AnalogLedMeter.displayName = "AnalogLedMeter";

export const TrackGrMeter: React.FC<{
  engine: MultitrackAudioEngine | null;
  trackId: string;
  kind: "gate" | "comp";
  compact?: boolean;
}> = React.memo(({ engine, trackId, kind, compact = false }) => {
  const [meters, setMeters] = useState<TrackDspMeters>({
    gateOpen: 1,
    gateGrDb: 0,
    compGrDb: 0,
    reverbSend: 0,
  });

  useEffect(() => {
    if (!engine) return;
    const id = window.setInterval(() => {
      setMeters(engine.getTrackDspMeters(trackId));
    }, 66);
    return () => window.clearInterval(id);
  }, [engine, trackId]);

  const grDb = kind === "gate" ? meters.gateGrDb : meters.compGrDb;
  const isOpen = meters.gateOpen > 0.5;

  return (
    <AnalogLedMeter
      mode="gr"
      value={grDb}
      label={kind === "gate" ? "GATE" : "GR"}
      readout={fmtNegDb(grDb)}
      compact={compact}
      statusLed={kind === "gate" ? (isOpen ? "on" : "amber") : undefined}
      statusText={kind === "gate" ? (isOpen ? "Open" : "Closed") : undefined}
      title={kind === "gate" ? "Redução de vazamento" : "Redução de pico"}
    />
  );
});

TrackGrMeter.displayName = "TrackGrMeter";

export const MasterBandGrMeter: React.FC<{
  engine: MultitrackAudioEngine | null;
  band: "low" | "mid" | "high" | "buscomp" | "limiter";
  label: string;
  compact?: boolean;
}> = React.memo(({ engine, band, label, compact = true }) => {
  const [val, setVal] = useState(0);

  useEffect(() => {
    if (!engine) return;
    const id = window.setInterval(() => {
      const m: MasterDspMeters = engine.getMasterDspMeters();
      setVal(
        band === "low"
          ? m.lowGrDb
          : band === "mid"
            ? m.midGrDb
            : band === "high"
              ? m.highGrDb
              : band === "buscomp"
                ? m.busCompGrDb
                : m.limiterGrDb
      );
    }, 66);
    return () => window.clearInterval(id);
  }, [engine, band]);

  return (
    <AnalogLedMeter
      mode="gr"
      value={val}
      label={label}
      readout={fmtNegDb(val)}
      compact={compact}
    />
  );
});

MasterBandGrMeter.displayName = "MasterBandGrMeter";

export const MasterTruePeakMeter: React.FC<{
  engine: MultitrackAudioEngine | null;
  ceilingDbtp: number;
  compact?: boolean;
}> = React.memo(({ engine, ceilingDbtp, compact = true }) => {
  const [tp, setTp] = useState(-96);

  useEffect(() => {
    if (!engine) return;
    const id = window.setInterval(() => {
      setTp(engine.getMasterDspMeters().outputTpDbtp);
    }, 66);
    return () => window.clearInterval(id);
  }, [engine]);

  const nearCeiling = tp >= ceilingDbtp - 0.3 && tp > -60;
  const label = tp <= -60 ? "-∞ dBTP" : `${tp.toFixed(1).replace(".", ",")} dBTP`;

  return (
    <AnalogLedMeter
      mode="level"
      value={tp}
      label="OUTPUT"
      readout={label}
      compact={compact}
      peakLit={nearCeiling}
      statusLed={nearCeiling ? "red" : tp > -40 ? "on" : "off"}
      title="Pico real de saída"
    />
  );
});

MasterTruePeakMeter.displayName = "MasterTruePeakMeter";

export const ShowMasterMiniMeter: React.FC<{
  engine: MultitrackAudioEngine | null;
}> = React.memo(({ engine }) => {
  const [m, setM] = useState<MasterDspMeters>({
    lowGrDb: 0,
    midGrDb: 0,
    highGrDb: 0,
    limiterGrDb: 0,
    outputTpDbtp: -96,
    busCompGrDb: 0,
  });

  useEffect(() => {
    if (!engine) return;
    const id = window.setInterval(() => {
      setM(engine.getMasterDspMeters());
    }, 100);
    return () => window.clearInterval(id);
  }, [engine]);

  const tpText = m.outputTpDbtp <= -60 ? "-∞" : `${m.outputTpDbtp.toFixed(1).replace(".", ",")}`;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, width: "100%" }}>
      <div className="rack-gr-track" style={{ flex: 1 }} title="Redução do limitador final">
        <div className="rack-gr-fill amber" style={{ width: grPct(m.limiterGrDb, 6) }} />
      </div>
      <span
        style={{
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
          fontSize: 9.5,
          color: "#d6c39d",
          whiteSpace: "nowrap",
        }}
      >
        {tpText} dBTP
      </span>
    </div>
  );
});

ShowMasterMiniMeter.displayName = "ShowMasterMiniMeter";
