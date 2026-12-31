import React, { useMemo, useRef } from "react";
import { Maximize2 } from "lucide-react";
import type { EqParams, MasterEqParams } from "../../types";
import { EQ_BAND_META } from "../../utils/dspParams";
import { computeEqResponse } from "../../utils/eqResponse";
import { EQ_MAX_HZ, EQ_MIN_HZ, dbToNormY, hzToNormX } from "./eqGraphMath";

export interface EqCurvePreviewProps {
  eq: EqParams | MasterEqParams;
  enabled?: boolean;
  sampleRate?: number;
  paused?: boolean;
  onExpand?: () => void;
}

const VIEW_W = 360;
const VIEW_H = 56;
const PAD_X = 6;
const PAD_Y = 5;

function hzToX(hz: number): number {
  return PAD_X + hzToNormX(hz) * (VIEW_W - PAD_X * 2);
}

function dbToY(db: number): number {
  return PAD_Y + dbToNormY(db) * (VIEW_H - PAD_Y * 2);
}

const FREQ_GRID = [100, 1000, 10000] as const;
const DB_GRID = [18, 0, -18] as const;

export const EqCurvePreview: React.FC<EqCurvePreviewProps> = React.memo(
  ({ eq, enabled = true, sampleRate = 48000, paused = false, onExpand }) => {
    const lastGeoRef = useRef<{
      linePath: string;
      fillPath: string;
      nodes: Array<{ key: string; x: number; y: number; color: string; isNotch: boolean }>;
    } | null>(null);

    const { linePath, fillPath, nodes } = useMemo(() => {
      if (paused && lastGeoRef.current) {
        return lastGeoRef.current;
      }
      const curve = computeEqResponse(eq, {
        sampleRate,
        numPoints: 110,
        minHz: EQ_MIN_HZ,
        maxHz: EQ_MAX_HZ,
      });
      const zeroY = dbToY(0);
      let dLine = "";
      let firstX = PAD_X;
      let lastX = VIEW_W - PAD_X;

      for (let i = 0; i < curve.freqs.length; i++) {
        const x = hzToX(curve.freqs[i]);
        const y = dbToY(curve.db[i]);
        if (i === 0) {
          firstX = x;
          dLine = `M ${x.toFixed(1)} ${y.toFixed(1)}`;
        } else {
          dLine += ` L ${x.toFixed(1)} ${y.toFixed(1)}`;
        }
        lastX = x;
      }

      const dFill = `${dLine} L ${lastX.toFixed(1)} ${zeroY.toFixed(1)} L ${firstX.toFixed(1)} ${zeroY.toFixed(1)} Z`;

      const mappedNodes = curve.bandNodes.map((bn, idx) => {
        const meta = EQ_BAND_META[idx];
        const isNotch = bn.filterType === "notch";
        return {
          key: meta?.key ?? `b${idx}`,
          x: hzToX(bn.hz),
          y: isNotch ? VIEW_H - PAD_Y - 1.5 : dbToY(bn.db),
          color: meta?.color ?? "#d8a048",
          isNotch,
        };
      });

      const computed = { linePath: dLine, fillPath: dFill, nodes: mappedNodes };
      lastGeoRef.current = computed;
      return computed;
    }, [eq, sampleRate, paused]);

    const strokeColor = "#7dc4f5";
    const fillColor = "rgba(125, 196, 245, 0.16)";

    return (
      <div
        className={`rack-eq-curve-preview ${enabled ? "" : "is-bypassed"} ${onExpand ? "is-expandable" : ""}`}
        aria-label="Curva de equalização"
        onClick={onExpand}
      >
        <svg
          viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
          preserveAspectRatio="none"
          width="100%"
          height="100%"
          aria-hidden="true"
        >
          {FREQ_GRID.map((hz) => {
            const x = hzToX(hz);
            return (
              <line
                key={hz}
                x1={x}
                y1={PAD_Y}
                x2={x}
                y2={VIEW_H - PAD_Y}
                stroke="rgba(255,255,255,0.08)"
                strokeWidth={0.8}
              />
            );
          })}
          {DB_GRID.map((dbVal) => {
            const y = dbToY(dbVal);
            return (
              <line
                key={dbVal}
                x1={PAD_X}
                y1={y}
                x2={VIEW_W - PAD_X}
                y2={y}
                stroke={dbVal === 0 ? "rgba(255,255,255,0.24)" : "rgba(255,255,255,0.08)"}
                strokeWidth={dbVal === 0 ? 1 : 0.75}
                strokeDasharray={dbVal === 0 ? undefined : "2 3"}
              />
            );
          })}

          {enabled && <path d={fillPath} fill={fillColor} />}

          <path
            d={linePath}
            fill="none"
            stroke={enabled ? strokeColor : "rgba(220,224,230,0.42)"}
            strokeWidth={enabled ? 1.9 : 1.25}
            strokeDasharray={enabled ? undefined : "4 3"}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        </svg>
        <div className="rack-eq-curve-dots" aria-hidden="true">
          {nodes.map((n) => (
            <span
              key={n.key}
              className={`rack-eq-curve-dot ${n.isNotch ? "is-notch" : ""}`}
              style={{
                left: `${(n.x / VIEW_W) * 100}%`,
                top: `${(n.y / VIEW_H) * 100}%`,
                backgroundColor: enabled ? n.color : "#6e747a",
              }}
            />
          ))}
        </div>
        <div className="rack-eq-curve-labels" aria-hidden="true">
          <span>100 Hz</span>
          <span>1 kHz</span>
          <span>10 kHz</span>
        </div>
        {onExpand && (
          <button
            type="button"
            className="rack-eq-curve-expand-btn"
            aria-label="Expandir gráfico de equalização"
            title="Expandir gráfico interativo de EQ"
            onClick={(e) => {
              e.stopPropagation();
              onExpand();
            }}
          >
            <Maximize2 size={11} />
          </button>
        )}
      </div>
    );
  }
);

EqCurvePreview.displayName = "EqCurvePreview";
