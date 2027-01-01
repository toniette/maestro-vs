import React, { useEffect, useRef } from "react";
import {
  RTA_FFT_SIZE,
  type MultitrackAudioEngine,
  type RtaTarget,
} from "../../audio/MultitrackAudioEngine";
import {
  RTA_COLUMN_COUNT,
  RTA_FLOOR_DB,
  createRtaColumnFreqs,
  projectSpectrumToColumns,
  rtaDbToNormY,
  stepRtaBallistics,
} from "./rtaMath";

export interface EqRtaCanvasProps {
  engine?: MultitrackAudioEngine | null;
  rtaTarget?: RtaTarget;
  enabled: boolean;
}

const IDLE_POLL_MS = 120;

const EqRtaCanvasInner: React.FC<EqRtaCanvasProps> = ({
  engine = null,
  rtaTarget,
  enabled,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const colFreqsRef = useRef<Float64Array | null>(null);
  const fftBufRef = useRef<Float32Array<ArrayBuffer> | null>(null);
  const targetDbRef = useRef<Float32Array | null>(null);
  const displayDbRef = useRef<Float32Array | null>(null);
  const peakDbRef = useRef<Float32Array | null>(null);
  const sizeRef = useRef<{ w: number; h: number; dpr: number }>({ w: 0, h: 0, dpr: 1 });

  if (!colFreqsRef.current) {
    colFreqsRef.current = createRtaColumnFreqs(RTA_COLUMN_COUNT);
    fftBufRef.current = new Float32Array(new ArrayBuffer((RTA_FFT_SIZE / 2) * 4));
    targetDbRef.current = new Float32Array(RTA_COLUMN_COUNT);
    targetDbRef.current.fill(RTA_FLOOR_DB);
    displayDbRef.current = new Float32Array(RTA_COLUMN_COUNT);
    displayDbRef.current.fill(RTA_FLOOR_DB);
    peakDbRef.current = new Float32Array(RTA_COLUMN_COUNT);
    peakDbRef.current.fill(RTA_FLOOR_DB);
  }

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const syncSize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(0, rect.width);
      const h = Math.max(0, rect.height);
      const bw = Math.round(w * dpr);
      const bh = Math.round(h * dpr);
      if (canvas.width !== bw || canvas.height !== bh) {
        canvas.width = bw;
        canvas.height = bh;
      }
      sizeRef.current = { w, h, dpr };
    };
    syncSize();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncSize);
    ro.observe(canvas);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx2d = canvas.getContext("2d");
    const colFreqs = colFreqsRef.current!;
    const fftBuf = fftBufRef.current!;
    const targetDb = targetDbRef.current!;
    const displayDb = displayDbRef.current!;
    const peakDb = peakDbRef.current!;

    const clearCanvas = () => {
      if (!ctx2d) return;
      ctx2d.setTransform(1, 0, 0, 1, 0, 0);
      ctx2d.clearRect(0, 0, canvas.width, canvas.height);
    };

    if (!enabled || !engine || !rtaTarget || !ctx2d) {
      displayDb.fill(RTA_FLOOR_DB);
      peakDb.fill(RTA_FLOOR_DB);
      clearCanvas();
      return;
    }

    const detach = engine.attachRta(rtaTarget);
    let disposed = false;
    let rafId: number | null = null;
    let idleTimerId: number | null = null;
    let lastTimeMs = performance.now();

    const drawCurve = (vals: Float32Array, w: number, h: number, closeFill: boolean) => {
      const n = vals.length;
      const stepX = w / (n - 1);
      ctx2d.beginPath();
      const y0 = rtaDbToNormY(vals[0]) * h;
      ctx2d.moveTo(0, y0);
      for (let i = 1; i < n - 1; i++) {
        const xCurr = i * stepX;
        const yCurr = rtaDbToNormY(vals[i]) * h;
        const xNext = (i + 1) * stepX;
        const yNext = rtaDbToNormY(vals[i + 1]) * h;
        ctx2d.quadraticCurveTo(xCurr, yCurr, (xCurr + xNext) * 0.5, (yCurr + yNext) * 0.5);
      }
      const yLast = rtaDbToNormY(vals[n - 1]) * h;
      ctx2d.lineTo(w, yLast);
      if (closeFill) {
        ctx2d.lineTo(w, h);
        ctx2d.lineTo(0, h);
        ctx2d.closePath();
      }
    };

    const scheduleIdleCheck = () => {
      if (disposed || idleTimerId !== null) return;
      idleTimerId = window.setTimeout(() => {
        idleTimerId = null;
        if (disposed) return;
        const probe = engine.readRtaSpectrum(fftBuf);
        if (probe.active) {
          lastTimeMs = performance.now();
          rafId = requestAnimationFrame(renderFrame);
        } else {
          scheduleIdleCheck();
        }
      }, IDLE_POLL_MS);
    };

    const renderFrame = (nowMs: number) => {
      rafId = null;
      if (disposed) return;
      const dtSec = Math.max(0.001, (nowMs - lastTimeMs) / 1000);
      lastTimeMs = nowMs;

      const reading = engine.readRtaSpectrum(fftBuf);
      if (reading.active) {
        projectSpectrumToColumns(
          fftBuf,
          reading.binCount,
          reading.sampleRate,
          colFreqs,
          targetDb
        );
      }

      const keepAnimating = stepRtaBallistics(
        targetDb,
        reading.active,
        displayDb,
        peakDb,
        dtSec
      );

      const { w, h, dpr } = sizeRef.current;
      if (w > 0 && h > 0) {
        ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx2d.clearRect(0, 0, w, h);

        if (keepAnimating) {
          const grad = ctx2d.createLinearGradient(0, 0, 0, h);
          grad.addColorStop(0, "rgba(56, 212, 196, 0.22)");
          grad.addColorStop(0.65, "rgba(56, 212, 196, 0.08)");
          grad.addColorStop(1, "rgba(56, 212, 196, 0.015)");

          drawCurve(displayDb, w, h, true);
          ctx2d.fillStyle = grad;
          ctx2d.fill();

          drawCurve(peakDb, w, h, false);
          ctx2d.strokeStyle = "rgba(186, 245, 228, 0.30)";
          ctx2d.lineWidth = 1;
          ctx2d.stroke();

          drawCurve(displayDb, w, h, false);
          ctx2d.strokeStyle = "rgba(110, 231, 183, 0.62)";
          ctx2d.lineWidth = 1.35;
          ctx2d.stroke();
        }
      }

      if (keepAnimating) {
        rafId = requestAnimationFrame(renderFrame);
      } else {
        scheduleIdleCheck();
      }
    };

    rafId = requestAnimationFrame(renderFrame);

    return () => {
      disposed = true;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (idleTimerId !== null) {
        clearTimeout(idleTimerId);
        idleTimerId = null;
      }
      detach();
      clearCanvas();
    };
  }, [enabled, engine, rtaTarget]);

  return (
    <canvas
      ref={canvasRef}
      className="eq-graph-rta-canvas"
      aria-hidden="true"
    />
  );
};

export const EqRtaCanvas = React.memo(EqRtaCanvasInner);
EqRtaCanvas.displayName = "EqRtaCanvas";
