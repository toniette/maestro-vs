import React, { useEffect, useRef } from "react";
import type {
  MasterDspMeters,
  MultitrackAudioEngine,
  TrackDspMeters,
} from "../../audio/MultitrackAudioEngine";

const fmtNegDb = (db: number) =>
  Math.abs(db) < 0.05 ? "0,0 dB" : `${db.toFixed(1).replace(".", ",")} dB`;

const q10 = (v: number) => (Number.isFinite(v) ? Math.round(v * 10) : 0);

// Single shared throttled rAF loop (~30 Hz smooth ballistics), auto-pauses when document is hidden
const METER_TICK_MS = 33;
const meterSubscribers = new Set<() => void>();
let meterRafId: number | null = null;
let meterLastTickMs = 0;
let visibilityAttached = false;

function stopMeterLoop() {
  if (meterRafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(meterRafId);
    meterRafId = null;
  }
}

function runMeterFrame(now: number) {
  meterRafId = null;
  if (meterSubscribers.size === 0) return;
  if (typeof document !== "undefined" && document.hidden) return;
  if (now - meterLastTickMs >= METER_TICK_MS) {
    meterLastTickMs = now;
    meterSubscribers.forEach((fn) => fn());
  }
  meterRafId = requestAnimationFrame(runMeterFrame);
}

function ensureMeterLoop() {
  if (meterRafId !== null || meterSubscribers.size === 0) return;
  if (typeof document !== "undefined" && document.hidden) return;
  if (typeof requestAnimationFrame !== "function") return;
  meterRafId = requestAnimationFrame(runMeterFrame);
}

function onVisibilityChange() {
  if (typeof document === "undefined") return;
  if (document.hidden) {
    stopMeterLoop();
  } else if (meterSubscribers.size > 0) {
    meterLastTickMs = 0;
    ensureMeterLoop();
  }
}

function subscribeMeterTick(cb: () => void): () => void {
  if (!visibilityAttached && typeof document !== "undefined") {
    visibilityAttached = true;
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  meterSubscribers.add(cb);
  ensureMeterLoop();
  return () => {
    meterSubscribers.delete(cb);
    if (meterSubscribers.size === 0) {
      stopMeterLoop();
      if (visibilityAttached && typeof document !== "undefined") {
        visibilityAttached = false;
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    }
  };
}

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

function computeLitMask(
  mode: "gr" | "level" | "drive",
  safeVal: number,
  peakLit: boolean
): number {
  const thresholds =
    mode === "gr" ? GR_THRESHOLDS : mode === "level" ? LEVEL_THRESHOLDS : DRIVE_THRESHOLDS;
  let mask = 0;
  for (let idx = 0; idx < thresholds.length; idx++) {
    const th = thresholds[idx];
    const lit =
      mode === "gr"
        ? safeVal <= th && safeVal < -0.15
        : mode === "level"
          ? safeVal >= th || (peakLit && idx === thresholds.length - 1)
          : safeVal >= th;
    if (lit) mask |= 1 << idx;
  }
  return mask;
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
  scaleMarks?: readonly string[];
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
    scaleMarks: scaleMarksProp,
    title,
  }) => {
    const safeVal = Number.isFinite(value) ? value : mode === "level" ? -96 : 0;
    const litMask = computeLitMask(mode, safeVal, peakLit);

    const scaleMarks =
      scaleMarksProp ??
      (mode === "gr"
        ? ["-20", "-10", "-6", "-3", "0"]
        : mode === "level"
          ? ["-24", "-12", "-6", "-3", "0"]
          : ["0", "25", "50", "75", "100"]);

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
          {Array.from({ length: 12 }, (_, idx) => {
            const lit = (litMask & (1 << idx)) !== 0;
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

interface DirectLedFrame {
  value: number;
  readout: string;
  peakLit?: boolean;
  statusLed?: "on" | "off" | "amber" | "red";
  statusText?: string;
}

const SEG_TONES_GR = Array.from({ length: 12 }, (_, i) => ledToneForSegment("gr", i, "copper"));
const SEG_TONES_LEVEL = Array.from({ length: 12 }, (_, i) => ledToneForSegment("level", i, "copper"));

/**
 * Zero-React-render live LED meter driven directly through DOM refs inside subscribeMeterTick.
 */
const DirectLedMeter: React.FC<{
  mode: "gr" | "level";
  label: string;
  compact: boolean;
  hasStatusLed: boolean;
  initialReadout: string;
  initialStatusLed?: "on" | "off" | "amber" | "red";
  initialStatusText?: string;
  title?: string;
  readFrame: () => DirectLedFrame;
  depKey: string;
  engine: MultitrackAudioEngine | null;
}> = React.memo(
  ({
    mode,
    label,
    compact,
    hasStatusLed,
    initialReadout,
    initialStatusLed,
    initialStatusText,
    title,
    readFrame,
    depKey,
    engine,
  }) => {
    const segRefs = useRef<Array<HTMLSpanElement | null>>([]);
    const readoutRef = useRef<HTMLSpanElement | null>(null);
    const statusLedRef = useRef<HTMLSpanElement | null>(null);
    const statusTextRef = useRef<HTMLSpanElement | null>(null);
    const readFrameRef = useRef(readFrame);
    readFrameRef.current = readFrame;

    const tones = mode === "gr" ? SEG_TONES_GR : SEG_TONES_LEVEL;
    const scaleMarks =
      mode === "gr" ? ["-20", "-10", "-6", "-3", "0"] : ["-24", "-12", "-6", "-3", "0"];

    useEffect(() => {
      let lastMask = 0;
      let lastReadout = initialReadout;
      let lastStatusLed = initialStatusLed ?? "";
      let lastStatusText = initialStatusText ?? label;

      const apply = (frame: DirectLedFrame) => {
        const safeVal = Number.isFinite(frame.value)
          ? frame.value
          : mode === "level"
            ? -96
            : 0;
        const mask = computeLitMask(mode, safeVal, Boolean(frame.peakLit));
        if (mask !== lastMask) {
          const diff = mask ^ lastMask;
          for (let i = 0; i < 12; i++) {
            if ((diff & (1 << i)) === 0) continue;
            const el = segRefs.current[i];
            if (!el) continue;
            const lit = (mask & (1 << i)) !== 0;
            el.className = lit ? `rack-led-seg lit ${tones[i]}` : "rack-led-seg off";
          }
          lastMask = mask;
        }
        if (frame.readout !== lastReadout && readoutRef.current) {
          readoutRef.current.textContent = frame.readout;
          lastReadout = frame.readout;
        }
        if (hasStatusLed && frame.statusLed !== undefined && frame.statusLed !== lastStatusLed) {
          if (statusLedRef.current) {
            statusLedRef.current.className = `rack-led mini ${frame.statusLed}`;
          }
          lastStatusLed = frame.statusLed;
        }
        if (frame.statusText !== undefined && frame.statusText !== lastStatusText) {
          if (statusTextRef.current) {
            statusTextRef.current.textContent = frame.statusText;
          }
          lastStatusText = frame.statusText;
        }
      };

      // Reset to baseline whenever engine / target key changes
      apply({
        value: mode === "level" ? -96 : 0,
        readout: initialReadout,
        peakLit: false,
        statusLed: initialStatusLed,
        statusText: initialStatusText ?? label,
      });

      if (!engine) return;
      return subscribeMeterTick(() => {
        apply(readFrameRef.current());
      });
    }, [engine, depKey, mode, tones, hasStatusLed, initialReadout, initialStatusLed, initialStatusText, label]);

    return (
      <div className={`rack-led-meter ${compact ? "compact" : ""}`} title={title}>
        <div className="rack-led-meter-head">
          <span className="rack-led-meter-label">
            {hasStatusLed && (
              <span
                ref={statusLedRef}
                className={`rack-led mini ${initialStatusLed ?? "off"}`}
              />
            )}
            <span ref={statusTextRef}>{initialStatusText ?? label}</span>
          </span>
          <span ref={readoutRef} className="rack-led-meter-readout">
            {initialReadout}
          </span>
        </div>

        <div className={`rack-led-trough ${mode}`} aria-hidden="true">
          {Array.from({ length: 12 }, (_, idx) => (
            <span
              key={idx}
              ref={(el) => {
                segRefs.current[idx] = el;
              }}
              className="rack-led-seg off"
            />
          ))}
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

DirectLedMeter.displayName = "DirectLedMeter";

export const TrackGrMeter: React.FC<{
  engine: MultitrackAudioEngine | null;
  trackId: string;
  kind: "gate" | "comp";
  compact?: boolean;
}> = React.memo(({ engine, trackId, kind, compact = false }) => {
  const isGate = kind === "gate";
  const lastQRef = useRef<{ open: boolean; dbQ: number } | null>(null);
  return (
    <DirectLedMeter
      mode="gr"
      label={isGate ? "GATE" : "GR"}
      compact={compact}
      hasStatusLed={isGate}
      initialReadout="0,0 dB"
      initialStatusLed={isGate ? "on" : undefined}
      initialStatusText={isGate ? "Aberto" : undefined}
      title={isGate ? "Redução de vazamento" : "Redução de pico"}
      engine={engine}
      depKey={`${trackId}:${kind}`}
      readFrame={() => {
        const m: TrackDspMeters = engine!.getTrackDspMeters(trackId);
        const grDb = isGate ? m.gateGrDb : m.compGrDb;
        const open = m.gateOpen > 0.5;
        const dbQ = q10(grDb);
        const prev = lastQRef.current;
        if (prev && prev.open === open && prev.dbQ === dbQ) {
          return {
            value: grDb,
            readout: fmtNegDb(grDb),
            statusLed: isGate ? (open ? "on" : "amber") : undefined,
            statusText: isGate ? (open ? "Aberto" : "Fechado") : undefined,
          };
        }
        lastQRef.current = { open, dbQ };
        return {
          value: grDb,
          readout: fmtNegDb(grDb),
          statusLed: isGate ? (open ? "on" : "amber") : undefined,
          statusText: isGate ? (open ? "Aberto" : "Fechado") : undefined,
        };
      }}
    />
  );
});

TrackGrMeter.displayName = "TrackGrMeter";

export const MasterBandGrMeter: React.FC<{
  engine: MultitrackAudioEngine | null;
  band: "low" | "low_mid" | "mid" | "high_mid" | "high" | "buscomp" | "limiter";
  label: string;
  compact?: boolean;
}> = React.memo(({ engine, band, label, compact = true }) => (
  <DirectLedMeter
    mode="gr"
    label={label}
    compact={compact}
    hasStatusLed={false}
    initialReadout="0,0 dB"
    engine={engine}
    depKey={`master:${band}`}
    readFrame={() => {
      const m: MasterDspMeters = engine!.getMasterDspMeters();
      const next =
        band === "low"
          ? m.lowGrDb
          : band === "low_mid" || band === "mid"
            ? m.midGrDb
            : band === "high_mid"
              ? m.highMidGrDb
              : band === "high"
                ? m.highGrDb
                : band === "buscomp"
                  ? m.busCompGrDb
                  : m.limiterGrDb;
      return { value: next, readout: fmtNegDb(next) };
    }}
  />
));

MasterBandGrMeter.displayName = "MasterBandGrMeter";

export const MasterTruePeakMeter: React.FC<{
  engine: MultitrackAudioEngine | null;
  ceilingDbtp: number;
  compact?: boolean;
}> = React.memo(({ engine, ceilingDbtp, compact = true }) => {
  const ceilRef = useRef(ceilingDbtp);
  ceilRef.current = ceilingDbtp;
  return (
    <DirectLedMeter
      mode="level"
      label="OUTPUT"
      compact={compact}
      hasStatusLed
      initialReadout="-∞ dBTP"
      initialStatusLed="off"
      title="Pico real de saída"
      engine={engine}
      depKey="master:tp"
      readFrame={() => {
        const tp = engine!.getMasterDspMeters().outputTpDbtp;
        const nearCeiling = tp >= ceilRef.current - 0.3 && tp > -60;
        const readout = tp <= -60 ? "-∞ dBTP" : `${tp.toFixed(1).replace(".", ",")} dBTP`;
        return {
          value: tp,
          readout,
          peakLit: nearCeiling,
          statusLed: nearCeiling ? "red" : tp > -40 ? "on" : "off",
        };
      }}
    />
  );
});

MasterTruePeakMeter.displayName = "MasterTruePeakMeter";

export const ShowMasterMiniMeter: React.FC<{
  engine: MultitrackAudioEngine | null;
}> = React.memo(({ engine }) => {
  const fillRef = useRef<HTMLDivElement | null>(null);
  const textRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    let lastGrQ = 0;
    let lastTpQ = -960;
    const apply = (grDb: number, tp: number) => {
      const grQ = q10(grDb);
      const tpQ = q10(tp);
      if (grQ !== lastGrQ && fillRef.current) {
        const pct = Math.min(100, Math.max(0, Math.abs(grDb) * 6));
        fillRef.current.style.width = `${pct.toFixed(1)}%`;
        lastGrQ = grQ;
      }
      if (tpQ !== lastTpQ && textRef.current) {
        const tpText = tp <= -60 ? "-∞" : tp.toFixed(1).replace(".", ",");
        textRef.current.textContent = `${tpText} dBTP`;
        lastTpQ = tpQ;
      }
    };

    apply(0, -96);
    if (!engine) return;
    return subscribeMeterTick(() => {
      const next = engine.getMasterDspMeters();
      apply(next.limiterGrDb, next.outputTpDbtp);
    });
  }, [engine]);

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, width: "100%" }}>
      <div className="rack-gr-track" style={{ flex: 1 }} title="Redução do limitador final">
        <div ref={fillRef} className="rack-gr-fill amber" style={{ width: "0%" }} />
      </div>
      <span
        ref={textRef}
        style={{
          fontFamily: "var(--font-mono)",
          fontSize: 9.5,
          color: "#d6c39d",
          whiteSpace: "nowrap",
        }}
      >
        -∞ dBTP
      </span>
    </div>
  );
});

ShowMasterMiniMeter.displayName = "ShowMasterMiniMeter";
