import type { StemTrackInfo, TrackMixState } from "../types";
import { trackWavUrl } from "../api";
import { createMeterWorkletBlobUrl, METER_PROCESSOR_NAME } from "./meterWorklet";
import type { ScheduledRegenciaClip } from "./regenciaScheduler";

export interface MeterReading {
  peakL: number;
  peakR: number;
  rmsL: number;
  rmsR: number;
  holdL: number;
  holdR: number;
  clippedL: boolean;
  clippedR: boolean;
  dbL: number;
  dbR: number;
  holdDbL: number;
  holdDbR: number;
}

export function linearToDb(linear: number): number {
  if (!Number.isFinite(linear) || linear <= 1e-4) return -60;
  return Math.max(-60, 20 * Math.log10(linear));
}

function dbToLinear(db: number): number {
  if (db <= -60) return 0;
  return Math.pow(10, db / 20);
}

const CLIP_THRESHOLD_LINEAR = 0.9885; // ~-0.1 dBFS
const BAR_FALL_DB_PER_SEC = 24;
const HOLD_DURATION_MS = 1200;
const HOLD_FALL_DB_PER_SEC = 18;
const IDLE_FLOOR_DB = -59.8;
const ANALYSER_FFT_SIZE = 256;

interface MeterTap {
  sourceNode: AudioNode;
  workletNode?: AudioWorkletNode;
  splitter?: ChannelSplitterNode;
  analyserL?: AnalyserNode;
  analyserR?: AnalyserNode;
  latestPeakL: number;
  latestPeakR: number;
  latestRmsL: number;
  latestRmsR: number;
}

interface MeterChannelState {
  dbL: number;
  dbR: number;
  rmsL: number;
  rmsR: number;
  holdDbL: number;
  holdDbR: number;
  holdUntilL: number;
  holdUntilR: number;
  clippedL: boolean;
  clippedR: boolean;
}

function createEmptyMeterState(): MeterChannelState {
  return {
    dbL: -60,
    dbR: -60,
    rmsL: 0,
    rmsR: 0,
    holdDbL: -60,
    holdDbR: -60,
    holdUntilL: 0,
    holdUntilR: 0,
    clippedL: false,
    clippedR: false,
  };
}

function toMeterReading(st: MeterChannelState): MeterReading {
  return {
    peakL: dbToLinear(st.dbL),
    peakR: dbToLinear(st.dbR),
    rmsL: st.rmsL,
    rmsR: st.rmsR,
    holdL: dbToLinear(st.holdDbL),
    holdR: dbToLinear(st.holdDbR),
    clippedL: st.clippedL,
    clippedR: st.clippedR,
    dbL: st.dbL,
    dbR: st.dbR,
    holdDbL: st.holdDbL,
    holdDbR: st.holdDbR,
  };
}

export interface PanMatrixGains {
  ll: number;
  rl: number;
  lr: number;
  rr: number;
}

/**
 * Unity-preserving stereo balance matrix:
 * - pan = 0  -> bit-exact stereo passthrough (ll=1, rr=1)
 * - pan = -1 -> folds (L+R)/2 into Left and silences Right (0 dB on dual-mono guides, zero +6 dB clip)
 * - pan = +1 -> folds (L+R)/2 into Right and silences Left
 */
export function computePanMatrix(pan: number): PanMatrixGains {
  const p = Math.max(-1, Math.min(1, Number.isFinite(pan) ? pan : 0));
  if (p === 0) {
    return { ll: 1, rl: 0, lr: 0, rr: 1 };
  }
  if (p < 0) {
    const a = -p;
    return { ll: 1 - 0.5 * a, rl: 0.5 * a, lr: 0, rr: 1 - a };
  }
  const a = p;
  return { ll: 1 - a, rl: 0, lr: 0.5 * a, rr: 1 - 0.5 * a };
}

function setParamSmooth(
  param: AudioParam,
  value: number,
  ctx: AudioContext,
  tc = 0.012
): void {
  const now = ctx.currentTime;
  param.cancelScheduledValues(now);
  if (ctx.state === "running") {
    param.setTargetAtTime(value, now, tc);
  } else {
    param.setValueAtTime(value, now);
    param.value = value;
  }
}

interface PanMatrixNodes {
  splitter: ChannelSplitterNode;
  gainLL: GainNode;
  gainRL: GainNode;
  gainLR: GainNode;
  gainRR: GainNode;
  merger: ChannelMergerNode;
}

interface LoadedTrack {
  buffer: AudioBuffer;
  gainNode: GainNode;
  pan: PanMatrixNodes;
  meterTap?: MeterTap;
  source?: AudioBufferSourceNode;
  fadeGain?: GainNode;
}

interface PreloadedSlot {
  projectId: string;
  versionKey: string;
  buffers: Map<string, AudioBuffer>;
  durationSec: number;
  byteSize: number;
}

const MAX_PRELOAD_TOTAL_BYTES = 1.6 * 1024 * 1024 * 1024; // 1.6 GiB cap across active + next

function estimateBufferBytes(buf: AudioBuffer): number {
  return buf.numberOfChannels * buf.length * 4;
}

/**
 * Sample-accurate Web Audio API multitrack playback engine for MaestroVS.
 * - Authoritative natural end-of-song via AudioBufferSourceNode.onended (immune to rAF throttling).
 * - Strict 1-slot sequential lookahead preload cache (OQ3 = A) with AbortController & RAM cap.
 * - Race-safe loadGen guard and explicit per-track load error reporting.
 */
export class MultitrackAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private previewFadeGain: GainNode | null = null;
  private masterSafetyLimiter: DynamicsCompressorNode | null = null;
  private previewStartSec: number | null = null;
  private previewEndSec: number | null = null;
  private previewTailFadeSec = 0;
  private silentSinkGain: GainNode | null = null;
  private masterMeterTap: MeterTap | null = null;
  private meterWorkletReady = false;
  private meterWorkletLoading = false;
  private meterWorkletBlobUrl: string | null = null;
  private meterScratch = new Float32Array(ANALYSER_FFT_SIZE);
  private meterSubscribers: Map<string, Set<(r: MeterReading) => void>> = new Map();
  private meterStates: Map<string, MeterChannelState> = new Map();
  private meterRafId: number | null = null;
  private meterLastTickMs = 0;

  private tracks: Map<string, LoadedTrack> = new Map();
  private mixStates: Record<string, TrackMixState> = {};

  // Sparse Regência clip-pool playback (eliminates 50-80 MB regencia.wav roundtrips)
  private regenciaClipBuffers: Map<string, AudioBuffer> = new Map();
  private regenciaSchedule: ScheduledRegenciaClip[] = [];
  private regenciaVolumeScale = 1.0;
  private regenciaSparseEnabled = false;
  private regenciaSourceMode: "generated" | "original" = "generated";
  private regenciaOriginalBuffer: AudioBuffer | null = null;
  private activeRegenciaClipNodes: Array<{ src: AudioBufferSourceNode; gain: GainNode }> = [];

  private activeProjectId: string | null = null;
  private activeVersionKey = "";
  private activeBytes = 0;

  private preloaded: PreloadedSlot | null = null;
  private preloadAbort: AbortController | null = null;
  private preloadGen = 0;

  private loadAbort: AbortController | null = null;
  private loadGen = 0;
  private playbackGen = 0;

  private hotSwapAborts: Map<string, AbortController> = new Map();
  private hotSwapGens: Map<string, number> = new Map();

  private isPlaying = false;
  private startCtxTime = 0;
  private startOffsetSec = 0;
  private currentTimeSec = 0;
  private durationSec = 0;
  private masterVolume = 0.9;
  private globalTrackTrimDb = -6;
  private globalTrackTrimLinear = Math.pow(10, -6 / 20);

  private loopEnabled = false;
  private loopStartSec = 0;
  private loopEndSec = 0;

  private rafId: number | null = null;
  private onTimeUpdate?: (timeSec: number, playing: boolean) => void;
  private onPlaybackEnded?: () => void;
  private onAudioStateChange?: (state: AudioContextState) => void;

  constructor(
    onTimeUpdate?: (timeSec: number, playing: boolean) => void,
    onPlaybackEnded?: () => void,
    onAudioStateChange?: (state: AudioContextState) => void
  ) {
    this.onTimeUpdate = onTimeUpdate;
    this.onPlaybackEnded = onPlaybackEnded;
    this.onAudioStateChange = onAudioStateChange;
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: "playback" });
      this.ctx.onstatechange = () => {
        if (this.ctx) this.onAudioStateChange?.(this.ctx.state);
      };
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.masterVolume;

      const previewGain = this.ctx.createGain();
      previewGain.gain.value = 1.0;
      this.masterGain.connect(previewGain);
      this.previewFadeGain = previewGain;

      if (typeof this.ctx.createDynamicsCompressor === "function") {
        const limiter = this.ctx.createDynamicsCompressor();
        limiter.threshold.value = -0.5;
        limiter.knee.value = 0;
        limiter.ratio.value = 20;
        limiter.attack.value = 0.001;
        limiter.release.value = 0.05;
        previewGain.connect(limiter);
        limiter.connect(this.ctx.destination);
        this.masterSafetyLimiter = limiter;
      } else {
        previewGain.connect(this.ctx.destination);
      }

      this.silentSinkGain = this.ctx.createGain();
      this.silentSinkGain.gain.value = 0;
      this.silentSinkGain.connect(this.ctx.destination);

      this.masterMeterTap = this.createMeterTap(this.ctx, this.masterGain, true);
      void this.initMeterWorklet(this.ctx);
    }
    return this.ctx;
  }

  private async initMeterWorklet(ctx: AudioContext): Promise<void> {
    if (this.meterWorkletReady || this.meterWorkletLoading) return;
    if (
      typeof AudioWorkletNode === "undefined" ||
      !ctx.audioWorklet ||
      typeof ctx.audioWorklet.addModule !== "function"
    ) {
      return;
    }
    this.meterWorkletLoading = true;
    try {
      if (!this.meterWorkletBlobUrl) {
        this.meterWorkletBlobUrl = createMeterWorkletBlobUrl();
      }
      await ctx.audioWorklet.addModule(this.meterWorkletBlobUrl);
      if (this.ctx !== ctx) return;
      this.meterWorkletReady = true;

      if (this.masterMeterTap && this.masterGain) {
        this.upgradeTapToWorklet(ctx, this.masterMeterTap);
      }
      for (const tr of this.tracks.values()) {
        if (tr.meterTap) {
          this.upgradeTapToWorklet(ctx, tr.meterTap);
        }
      }
    } catch {
      // Fallback AnalyserNode remains active
    } finally {
      this.meterWorkletLoading = false;
    }
  }

  private createMeterTap(ctx: AudioContext, sourceNode: AudioNode, stereo: boolean): MeterTap {
    const tap: MeterTap = {
      sourceNode,
      latestPeakL: 0,
      latestPeakR: 0,
      latestRmsL: 0,
      latestRmsR: 0,
    };
    if (this.meterWorkletReady && typeof AudioWorkletNode !== "undefined" && this.silentSinkGain) {
      this.attachWorkletNode(ctx, tap);
      return tap;
    }
    if (typeof ctx.createAnalyser === "function") {
      if (stereo && typeof ctx.createChannelSplitter === "function") {
        const splitter = ctx.createChannelSplitter(2);
        const aL = ctx.createAnalyser();
        const aR = ctx.createAnalyser();
        aL.fftSize = ANALYSER_FFT_SIZE;
        aR.fftSize = ANALYSER_FFT_SIZE;
        sourceNode.connect(splitter);
        splitter.connect(aL, 0);
        splitter.connect(aR, 1);
        tap.splitter = splitter;
        tap.analyserL = aL;
        tap.analyserR = aR;
      } else {
        const aL = ctx.createAnalyser();
        aL.fftSize = ANALYSER_FFT_SIZE;
        sourceNode.connect(aL);
        tap.analyserL = aL;
      }
    }
    return tap;
  }

  private attachWorkletNode(ctx: AudioContext, tap: MeterTap): void {
    if (!this.silentSinkGain) return;
    const node = new AudioWorkletNode(ctx, METER_PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    node.port.onmessage = (evt: MessageEvent<{ peakL: number; peakR: number; rmsL: number; rmsR: number }>) => {
      const d = evt.data;
      if (!d) return;
      if (d.peakL > tap.latestPeakL) tap.latestPeakL = d.peakL;
      if (d.peakR > tap.latestPeakR) tap.latestPeakR = d.peakR;
      tap.latestRmsL = d.rmsL;
      tap.latestRmsR = d.rmsR;
    };
    tap.sourceNode.connect(node);
    node.connect(this.silentSinkGain);
    tap.workletNode = node;
  }

  private upgradeTapToWorklet(ctx: AudioContext, tap: MeterTap): void {
    if (tap.workletNode) return;
    try {
      this.attachWorkletNode(ctx, tap);
      this.disconnectTapFallback(tap);
    } catch {
      // Keep fallback analyser active if worklet instantiation fails
    }
  }

  private disconnectTapFallback(tap: MeterTap): void {
    try {
      if (tap.splitter) {
        tap.sourceNode.disconnect(tap.splitter);
        tap.splitter.disconnect();
        tap.splitter = undefined;
      } else if (tap.analyserL) {
        tap.sourceNode.disconnect(tap.analyserL);
      }
      if (tap.analyserL) {
        tap.analyserL.disconnect();
        tap.analyserL = undefined;
      }
      if (tap.analyserR) {
        tap.analyserR.disconnect();
        tap.analyserR = undefined;
      }
    } catch {
      // ignore
    }
  }

  private disposeMeterTap(tap?: MeterTap | null): void {
    if (!tap) return;
    this.disconnectTapFallback(tap);
    if (tap.workletNode) {
      try {
        tap.workletNode.port.onmessage = null;
        tap.sourceNode.disconnect(tap.workletNode);
        tap.workletNode.disconnect();
      } catch {
        // ignore
      }
      tap.workletNode = undefined;
    }
  }

  private readRawTap(tap: MeterTap): { peakL: number; peakR: number; rmsL: number; rmsR: number } {
    if (tap.workletNode) {
      const res = {
        peakL: tap.latestPeakL,
        peakR: tap.latestPeakR,
        rmsL: tap.latestRmsL,
        rmsR: tap.latestRmsR,
      };
      tap.latestPeakL = 0;
      tap.latestPeakR = 0;
      return res;
    }
    const readAnalyser = (node?: AnalyserNode): { peak: number; rms: number } => {
      if (!node || typeof node.getFloatTimeDomainData !== "function") {
        return { peak: 0, rms: 0 };
      }
      const buf = this.meterScratch;
      node.getFloatTimeDomainData(buf);
      let peak = 0;
      let sumSq = 0;
      for (let i = 0; i < buf.length; i++) {
        const s = buf[i];
        const a = s < 0 ? -s : s;
        if (a > peak) peak = a;
        sumSq += s * s;
      }
      return { peak, rms: Math.sqrt(sumSq / buf.length) };
    };
    const l = readAnalyser(tap.analyserL);
    const r = tap.analyserR ? readAnalyser(tap.analyserR) : l;
    return { peakL: l.peak, peakR: r.peak, rmsL: l.rms, rmsR: r.rms };
  }

  subscribeMeter(id: string, cb: (reading: MeterReading) => void): () => void {
    let set = this.meterSubscribers.get(id);
    if (!set) {
      set = new Set();
      this.meterSubscribers.set(id, set);
    }
    set.add(cb);
    const st = this.meterStates.get(id) ?? createEmptyMeterState();
    this.meterStates.set(id, st);
    cb(toMeterReading(st));
    if (this.isPlaying) {
      this.startMeterLoop();
    }
    return () => {
      const cur = this.meterSubscribers.get(id);
      if (!cur) return;
      cur.delete(cb);
      if (cur.size === 0) {
        this.meterSubscribers.delete(id);
      }
    };
  }

  clearMeterClip(id: string): void {
    const st = this.meterStates.get(id);
    if (!st) return;
    st.clippedL = false;
    st.clippedR = false;
    const subs = this.meterSubscribers.get(id);
    if (subs) {
      const reading = toMeterReading(st);
      for (const cb of subs) cb(reading);
    }
  }

  isMeterLoopActive(): boolean {
    return this.meterRafId !== null;
  }

  private startMeterLoop(): void {
    if (this.meterRafId !== null || this.meterSubscribers.size === 0) return;
    this.meterLastTickMs = performance.now();
    const tick = (nowMs: number) => {
      const dtSec = Math.min(0.1, Math.max(0.001, (nowMs - this.meterLastTickMs) / 1000));
      this.meterLastTickMs = nowMs;
      let anyAboveFloor = false;

      for (const [id, subs] of this.meterSubscribers.entries()) {
        if (subs.size === 0) continue;
        let st = this.meterStates.get(id);
        if (!st) {
          st = createEmptyMeterState();
          this.meterStates.set(id, st);
        }
        const tap = id === "master" ? this.masterMeterTap : this.tracks.get(id)?.meterTap;
        const raw = this.isPlaying && tap ? this.readRawTap(tap) : { peakL: 0, peakR: 0, rmsL: 0, rmsR: 0 };

        if (raw.peakL >= CLIP_THRESHOLD_LINEAR) st.clippedL = true;
        if (raw.peakR >= CLIP_THRESHOLD_LINEAR) st.clippedR = true;

        const inDbL = linearToDb(raw.peakL);
        const inDbR = linearToDb(raw.peakR);

        st.dbL = inDbL >= st.dbL ? inDbL : Math.max(-60, st.dbL - BAR_FALL_DB_PER_SEC * dtSec);
        st.dbR = inDbR >= st.dbR ? inDbR : Math.max(-60, st.dbR - BAR_FALL_DB_PER_SEC * dtSec);
        st.rmsL = raw.rmsL;
        st.rmsR = raw.rmsR;

        if (st.dbL >= st.holdDbL) {
          st.holdDbL = st.dbL;
          st.holdUntilL = nowMs + HOLD_DURATION_MS;
        } else if (nowMs >= st.holdUntilL) {
          st.holdDbL = Math.max(-60, st.holdDbL - HOLD_FALL_DB_PER_SEC * dtSec);
        }

        if (st.dbR >= st.holdDbR) {
          st.holdDbR = st.dbR;
          st.holdUntilR = nowMs + HOLD_DURATION_MS;
        } else if (nowMs >= st.holdUntilR) {
          st.holdDbR = Math.max(-60, st.holdDbR - HOLD_FALL_DB_PER_SEC * dtSec);
        }

        if (
          st.dbL > IDLE_FLOOR_DB ||
          st.dbR > IDLE_FLOOR_DB ||
          st.holdDbL > IDLE_FLOOR_DB ||
          st.holdDbR > IDLE_FLOOR_DB
        ) {
          anyAboveFloor = true;
        }

        const reading = toMeterReading(st);
        for (const cb of subs) cb(reading);
      }

      if (!this.isPlaying && !anyAboveFloor) {
        // Emit final settled -60 dB floor and stop rAF loop completely (0% idle CPU)
        for (const [id, subs] of this.meterSubscribers.entries()) {
          const st = this.meterStates.get(id);
          if (!st) continue;
          st.dbL = -60;
          st.dbR = -60;
          st.rmsL = 0;
          st.rmsR = 0;
          st.holdDbL = -60;
          st.holdDbR = -60;
          const reading = toMeterReading(st);
          for (const cb of subs) cb(reading);
        }
        this.meterRafId = null;
        return;
      }

      this.meterRafId = requestAnimationFrame(tick);
    };
    this.meterRafId = requestAnimationFrame(tick);
  }

  private stopMeterLoop(): void {
    if (this.meterRafId !== null) {
      cancelAnimationFrame(this.meterRafId);
      this.meterRafId = null;
    }
  }

  private abortAllHotSwaps(): void {
    for (const ab of this.hotSwapAborts.values()) {
      ab.abort();
    }
    this.hotSwapAborts.clear();
    for (const [k, v] of this.hotSwapGens.entries()) {
      this.hotSwapGens.set(k, v + 1);
    }
  }

  private createPanMatrix(ctx: AudioContext, gainNode: GainNode): PanMatrixNodes {
    // Force explicit 2-channel stereo upmix so 1-channel mono buffers center evenly in both ears
    gainNode.channelCount = 2;
    gainNode.channelCountMode = "explicit";
    gainNode.channelInterpretation = "speakers";

    const splitter = ctx.createChannelSplitter(2);
    const gainLL = ctx.createGain();
    const gainRL = ctx.createGain();
    const gainLR = ctx.createGain();
    const gainRR = ctx.createGain();
    const merger = ctx.createChannelMerger(2);

    gainNode.connect(splitter);
    splitter.connect(gainLL, 0);
    splitter.connect(gainRL, 1);
    splitter.connect(gainLR, 0);
    splitter.connect(gainRR, 1);
    gainLL.connect(merger, 0, 0);
    gainRL.connect(merger, 0, 0);
    gainLR.connect(merger, 0, 1);
    gainRR.connect(merger, 0, 1);
    merger.connect(this.masterGain!);

    return { splitter, gainLL, gainRL, gainLR, gainRR, merger };
  }

  private disposePanMatrix(pan: PanMatrixNodes): void {
    pan.splitter.disconnect();
    pan.gainLL.disconnect();
    pan.gainRL.disconnect();
    pan.gainLR.disconnect();
    pan.gainRR.disconnect();
    pan.merger.disconnect();
  }

  setRegenciaClipBuffer(phraseKey: string, buffer: AudioBuffer): void {
    this.regenciaClipBuffers.set(phraseKey, buffer);
  }

  hasRegenciaClipBuffer(phraseKey: string): boolean {
    return this.regenciaClipBuffers.has(phraseKey);
  }

  async decodeAudioBytes(wavBytes: ArrayBuffer): Promise<AudioBuffer> {
    const ctx = this.ensureContext();
    return ctx.decodeAudioData(wavBytes.slice(0));
  }

  setRegenciaOriginalBuffer(buf: AudioBuffer | null): void {
    this.regenciaOriginalBuffer = buf;
    if (this.regenciaSourceMode === "original" && this.isPlaying) {
      this.applyActiveRegenciaSourceLive();
    }
  }

  setRegenciaSourceMode(mode: "generated" | "original"): void {
    if (this.regenciaSourceMode === mode) return;
    this.regenciaSourceMode = mode;
    if (this.isPlaying) {
      this.applyActiveRegenciaSourceLive();
    }
  }

  private applyActiveRegenciaSourceLive(): void {
    if (!this.ctx) return;
    const regTrack = this.tracks.get("regencia");
    if (!regTrack) return;

    const now = this.ctx.currentTime;
    const swapAt = Math.max(now + 0.005, this.startCtxTime);
    const offsetAtSwap = this.startOffsetSec + Math.max(0, swapAt - this.startCtxTime);

    // Fade out monolithic regencia source if playing
    if (regTrack.source) {
      const oldSrc = regTrack.source;
      const oldFade = regTrack.fadeGain;
      try {
        oldSrc.onended = () => {
          try {
            oldSrc.disconnect();
            oldFade?.disconnect();
          } catch {
            // ignore
          }
        };
        if (oldFade) {
          oldFade.gain.cancelScheduledValues(swapAt);
          oldFade.gain.setValueAtTime(oldFade.gain.value, swapAt);
          oldFade.gain.linearRampToValueAtTime(0.0, swapAt + 0.005);
        }
        oldSrc.stop(swapAt + 0.006);
      } catch {
        // ignore
      }
      regTrack.source = undefined;
      regTrack.fadeGain = undefined;
    }
    this.fadeOutActiveRegenciaClips(swapAt);

    if (this.regenciaSourceMode === "original" && this.regenciaOriginalBuffer) {
      if (offsetAtSwap >= this.regenciaOriginalBuffer.duration) return;
      const src = this.ctx.createBufferSource();
      src.buffer = this.regenciaOriginalBuffer;
      const fadeGain = this.ctx.createGain();
      fadeGain.gain.setValueAtTime(0.0, swapAt);
      fadeGain.gain.linearRampToValueAtTime(1.0, swapAt + 0.006);
      src.connect(fadeGain);
      fadeGain.connect(regTrack.gainNode);
      src.start(swapAt, offsetAtSwap);
      regTrack.source = src;
      regTrack.fadeGain = fadeGain;
    } else if (this.regenciaSparseEnabled) {
      this.scheduleSparseRegenciaFrom(this.ctx, swapAt, offsetAtSwap);
    } else {
      if (offsetAtSwap >= regTrack.buffer.duration) return;
      const src = this.ctx.createBufferSource();
      src.buffer = regTrack.buffer;
      const fadeGain = this.ctx.createGain();
      fadeGain.gain.setValueAtTime(0.0, swapAt);
      fadeGain.gain.linearRampToValueAtTime(1.0, swapAt + 0.006);
      src.connect(fadeGain);
      fadeGain.connect(regTrack.gainNode);
      src.start(swapAt, offsetAtSwap);
      regTrack.source = src;
      regTrack.fadeGain = fadeGain;
    }
  }

  setRegenciaSchedule(
    schedule: ScheduledRegenciaClip[],
    volumeScale: number,
    enabled: boolean
  ): void {
    this.regenciaSchedule = schedule;
    this.regenciaVolumeScale = Math.max(0, volumeScale);
    this.regenciaSparseEnabled = enabled;

    if (!this.isPlaying || !this.ctx || !enabled) return;
    if (this.regenciaSourceMode === "original") return;
    const regTrack = this.tracks.get("regencia");
    if (!regTrack) return;

    const now = this.ctx.currentTime;
    const swapAt = Math.max(now + 0.005, this.startCtxTime);
    const offsetAtSwap = this.startOffsetSec + Math.max(0, swapAt - this.startCtxTime);

    // Fade out any monolithic regencia source
    if (regTrack.source) {
      const oldSrc = regTrack.source;
      const oldFade = regTrack.fadeGain;
      try {
        oldSrc.onended = () => {
          try {
            oldSrc.disconnect();
            oldFade?.disconnect();
          } catch {
            // ignore
          }
        };
        if (oldFade) {
          oldFade.gain.cancelScheduledValues(swapAt);
          oldFade.gain.setValueAtTime(oldFade.gain.value, swapAt);
          oldFade.gain.linearRampToValueAtTime(0.0, swapAt + 0.005);
        }
        oldSrc.stop(swapAt + 0.006);
      } catch {
        // ignore
      }
      regTrack.source = undefined;
      regTrack.fadeGain = undefined;
    }

    // Fade out previously scheduled sparse clips and reschedule cleanly
    this.fadeOutActiveRegenciaClips(swapAt);
    this.scheduleSparseRegenciaFrom(this.ctx, swapAt, offsetAtSwap);
  }

  private fadeOutActiveRegenciaClips(atTime: number): void {
    const prev = this.activeRegenciaClipNodes.splice(0, this.activeRegenciaClipNodes.length);
    for (const node of prev) {
      try {
        node.src.onended = () => {
          try {
            node.src.disconnect();
            node.gain.disconnect();
          } catch {
            // ignore
          }
        };
        node.gain.gain.cancelScheduledValues(atTime);
        node.gain.gain.setValueAtTime(node.gain.gain.value, atTime);
        node.gain.gain.linearRampToValueAtTime(0.0, atTime + 0.005);
        node.src.stop(atTime + 0.006);
      } catch {
        try {
          node.src.disconnect();
          node.gain.disconnect();
        } catch {
          // ignore
        }
      }
    }
  }

  private scheduleSparseRegenciaFrom(
    ctx: AudioContext,
    scheduleAt: number,
    offset: number
  ): void {
    const regTrack = this.tracks.get("regencia");
    if (!regTrack) return;
    for (const clip of this.regenciaSchedule) {
      const buf = this.regenciaClipBuffers.get(clip.phrase_key);
      if (!buf) continue;
      const clipDur = Math.min(buf.duration, clip.max_duration_sec);
      if (clipDur <= 0.005) continue;
      const clipEnd = clip.start_sec + clipDur;
      if (clipEnd <= offset + 0.005) continue;

      const gain = ctx.createGain();
      gain.gain.value = Math.min(1.2, clip.gain * this.regenciaVolumeScale);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(gain);
      gain.connect(regTrack.gainNode);

      const entry = { src, gain };
      src.onended = () => {
        const idx = this.activeRegenciaClipNodes.indexOf(entry);
        if (idx >= 0) this.activeRegenciaClipNodes.splice(idx, 1);
        try {
          src.disconnect();
          gain.disconnect();
        } catch {
          // ignore
        }
      };

      if (clip.start_sec < offset) {
        src.start(scheduleAt, offset - clip.start_sec, clipEnd - offset);
      } else {
        src.start(scheduleAt + (clip.start_sec - offset), 0, clipDur);
      }
      this.activeRegenciaClipNodes.push(entry);
    }
  }

  private stopRegenciaClipNodesImmediate(): void {
    const prev = this.activeRegenciaClipNodes.splice(0, this.activeRegenciaClipNodes.length);
    for (const node of prev) {
      try {
        node.src.onended = null;
        node.src.stop();
        node.src.disconnect();
        node.gain.disconnect();
      } catch {
        // ignore
      }
    }
  }

  private disposeActiveTracks(): void {
    this.abortAllHotSwaps();
    this.stopRegenciaClipNodesImmediate();
    for (const tr of this.tracks.values()) {
      try {
        if (tr.source) {
          tr.source.onended = null;
          tr.source.stop();
          tr.source.buffer = null;
          tr.source.disconnect();
        }
        if (tr.fadeGain) {
          tr.fadeGain.disconnect();
          tr.fadeGain = undefined;
        }
        this.disposeMeterTap(tr.meterTap);
        tr.meterTap = undefined;
        tr.gainNode.disconnect();
        this.disposePanMatrix(tr.pan);
      } catch {
        // ignore already disposed nodes
      }
    }
    this.tracks.clear();
    this.activeBytes = 0;
    this.activeProjectId = null;
    this.activeVersionKey = "";
  }

  private installBuffers(
    projectId: string,
    versionKey: string,
    buffers: Map<string, AudioBuffer>,
    durationSec: number,
    mixStates: Record<string, TrackMixState>
  ): void {
    const ctx = this.ensureContext();
    this.disposeActiveTracks();
    this.mixStates = { ...mixStates };
    let totalBytes = 0;
    for (const [id, audioBuf] of buffers.entries()) {
      const gainNode = ctx.createGain();
      const pan = this.createPanMatrix(ctx, gainNode);
      const meterTap = this.createMeterTap(ctx, gainNode, false);
      this.tracks.set(id, { buffer: audioBuf, gainNode, pan, meterTap });
      totalBytes += estimateBufferBytes(audioBuf);
    }
    this.activeProjectId = projectId;
    this.activeVersionKey = versionKey;
    this.activeBytes = totalBytes;
    this.durationSec = durationSec;
    this.currentTimeSec = 0;
    this.startOffsetSec = 0;
    this.applyAllMixStates();
    this.onTimeUpdate?.(0, false);
  }

  invalidateCache(projectId?: string): void {
    if (!projectId || this.preloaded?.projectId === projectId) {
      this.preloadGen += 1;
      this.preloadAbort?.abort();
      this.preloadAbort = null;
      this.preloaded?.buffers.clear();
      this.preloaded = null;
    }
  }

  activatePreloaded(
    projectId: string,
    versionKey: string,
    mixStates: Record<string, TrackMixState>
  ): boolean {
    if (
      !this.preloaded ||
      this.preloaded.projectId !== projectId ||
      this.preloaded.versionKey !== versionKey
    ) {
      return false;
    }
    this.stop();
    this.loadGen += 1;
    this.loadAbort?.abort();
    const slot = this.preloaded;
    this.preloaded = null;
    this.installBuffers(projectId, versionKey, slot.buffers, slot.durationSec, mixStates);
    return true;
  }

  async preloadNextTrackSet(
    projectId: string,
    trackInfos: StemTrackInfo[],
    versionKey: string,
    cacheBust: number
  ): Promise<void> {
    if (
      this.preloaded &&
      this.preloaded.projectId === projectId &&
      this.preloaded.versionKey === versionKey
    ) {
      return;
    }
    if (this.activeProjectId === projectId && this.activeVersionKey === versionKey) {
      return;
    }

    // Cancel any previous preload and free memory before decoding new song
    this.invalidateCache();
    const myGen = ++this.preloadGen;
    const abort = new AbortController();
    this.preloadAbort = abort;

    const ctx = this.ensureContext();
    const buffers = new Map<string, AudioBuffer>();
    let maxDur = 0;
    let totalBytes = 0;

    try {
      // Sequential decode (1 track at a time) avoids CPU spikes & dropouts during live playback
      for (const info of trackInfos) {
        if (myGen !== this.preloadGen || abort.signal.aborted) {
          buffers.clear();
          return;
        }
        const res = await fetch(trackWavUrl(projectId, info.id, cacheBust), {
          signal: abort.signal,
        });
        if (!res.ok) {
          buffers.clear();
          return;
        }
        const arrBuf = await res.arrayBuffer();
        if (myGen !== this.preloadGen || abort.signal.aborted) {
          buffers.clear();
          return;
        }
        const audioBuf = await ctx.decodeAudioData(arrBuf);
        totalBytes += estimateBufferBytes(audioBuf);
        if (this.activeBytes + totalBytes > MAX_PRELOAD_TOTAL_BYTES) {
          buffers.clear();
          return;
        }
        buffers.set(info.id, audioBuf);
        maxDur = Math.max(maxDur, audioBuf.duration);
        // Yield briefly to keep UI & audio callbacks smooth
        await new Promise((r) => window.setTimeout(r, 12));
      }
      if (myGen !== this.preloadGen || abort.signal.aborted) {
        buffers.clear();
        return;
      }
      this.preloaded = { projectId, versionKey, buffers, durationSec: maxDur, byteSize: totalBytes };
    } catch {
      buffers.clear();
    } finally {
      if (this.preloadAbort === abort) {
        this.preloadAbort = null;
      }
    }
  }

  async loadProjectTracks(
    projectId: string,
    trackInfos: StemTrackInfo[],
    mixStates: Record<string, TrackMixState>,
    cacheBust: number,
    onProgress?: (loaded: number, total: number) => void,
    versionKey = ""
  ): Promise<void> {
    this.stop();
    this.loadAbort?.abort();
    const abort = new AbortController();
    this.loadAbort = abort;
    const myGen = ++this.loadGen;

    const ctx = this.ensureContext();
    const buffers = new Map<string, AudioBuffer>();
    const failed: string[] = [];
    let loadedCount = 0;
    let maxDur = 0;

    // Fetch & decode tracks sequentially to keep transient memory low
    for (const info of trackInfos) {
      if (myGen !== this.loadGen || abort.signal.aborted) return;
      try {
        const res = await fetch(trackWavUrl(projectId, info.id, cacheBust), {
          signal: abort.signal,
        });
        if (!res.ok) {
          failed.push(info.name || info.id);
          continue;
        }
        const arrBuf = await res.arrayBuffer();
        if (myGen !== this.loadGen || abort.signal.aborted) return;
        const audioBuf = await ctx.decodeAudioData(arrBuf);
        buffers.set(info.id, audioBuf);
        maxDur = Math.max(maxDur, audioBuf.duration);
        loadedCount += 1;
        onProgress?.(loadedCount, trackInfos.length);
      } catch (err) {
        if (abort.signal.aborted || myGen !== this.loadGen) return;
        failed.push(info.name || info.id);
      }
    }

    if (myGen !== this.loadGen || abort.signal.aborted) return;
    if (buffers.size === 0) {
      throw new Error("Não foi possível carregar os áudios desta música.");
    }
    this.installBuffers(projectId, versionKey, buffers, maxDur, mixStates);
    if (failed.length > 0) {
      throw new Error(`Algumas faixas não puderam ser carregadas: ${failed.join(", ")}.`);
    }
  }

  async hotSwapTrack(
    projectId: string,
    trackId: string,
    cacheBust: number,
    versionKey?: string
  ): Promise<void> {
    this.hotSwapAborts.get(trackId)?.abort();
    const abort = new AbortController();
    this.hotSwapAborts.set(trackId, abort);
    const mySwapGen = (this.hotSwapGens.get(trackId) ?? 0) + 1;
    this.hotSwapGens.set(trackId, mySwapGen);
    const expectedLoadGen = this.loadGen;

    const ctx = this.ensureContext();
    let audioBuf: AudioBuffer;
    try {
      const res = await fetch(trackWavUrl(projectId, trackId, cacheBust), {
        signal: abort.signal,
      });
      if (!res.ok) {
        throw new Error("Não foi possível atualizar a faixa de áudio.");
      }
      const arrBuf = await res.arrayBuffer();
      if (
        abort.signal.aborted ||
        mySwapGen !== this.hotSwapGens.get(trackId) ||
        expectedLoadGen !== this.loadGen ||
        this.activeProjectId !== projectId
      ) {
        return;
      }
      audioBuf = await ctx.decodeAudioData(arrBuf);
    } catch (err) {
      if (abort.signal.aborted || mySwapGen !== this.hotSwapGens.get(trackId)) return;
      throw err;
    } finally {
      if (this.hotSwapAborts.get(trackId) === abort) {
        this.hotSwapAborts.delete(trackId);
      }
    }

    if (
      abort.signal.aborted ||
      mySwapGen !== this.hotSwapGens.get(trackId) ||
      expectedLoadGen !== this.loadGen ||
      this.activeProjectId !== projectId
    ) {
      return;
    }

    let existing = this.tracks.get(trackId);
    if (existing) {
      existing.buffer = audioBuf;
    } else {
      const gainNode = ctx.createGain();
      const pan = this.createPanMatrix(ctx, gainNode);
      const meterTap = this.createMeterTap(ctx, gainNode, false);
      existing = { buffer: audioBuf, gainNode, pan, meterTap };
      this.tracks.set(trackId, existing);
    }

    let maxDur = 0;
    let totalBytes = 0;
    for (const tr of this.tracks.values()) {
      maxDur = Math.max(maxDur, tr.buffer.duration);
      totalBytes += estimateBufferBytes(tr.buffer);
    }
    this.durationSec = maxDur || audioBuf.duration;
    this.activeBytes = totalBytes;
    if (versionKey !== undefined) {
      this.activeVersionKey = versionKey;
    }
    this.invalidateCache(projectId);
    this.applyAllMixStates();

    if (!this.isPlaying) return;

    // Crossfade only this track's source over 5ms without pausing the rest of the band
    const swapAt = Math.max(ctx.currentTime + 0.02, this.startCtxTime);
    const offsetAtSwap = this.startOffsetSec + Math.max(0, swapAt - this.startCtxTime);

    const oldSrc = existing.source;
    const oldFade = existing.fadeGain;
    if (oldSrc) {
      try {
        oldSrc.onended = () => {
          try {
            oldSrc.disconnect();
            oldFade?.disconnect();
          } catch {
            // already disconnected
          }
        };
        if (oldFade) {
          oldFade.gain.cancelScheduledValues(swapAt);
          oldFade.gain.setValueAtTime(1.0, swapAt);
          oldFade.gain.linearRampToValueAtTime(0.0, swapAt + 0.005);
        }
        oldSrc.stop(swapAt + 0.006);
      } catch {
        try {
          oldSrc.disconnect();
          oldFade?.disconnect();
        } catch {
          // ignore
        }
      }
      existing.source = undefined;
      existing.fadeGain = undefined;
    }

    if (offsetAtSwap < audioBuf.duration - 0.01) {
      const newSrc = ctx.createBufferSource();
      newSrc.buffer = audioBuf;
      const newFade = ctx.createGain();
      newFade.gain.setValueAtTime(0.0, swapAt);
      newFade.gain.linearRampToValueAtTime(1.0, swapAt + 0.005);
      newSrc.connect(newFade);
      newFade.connect(existing.gainNode);
      newSrc.start(swapAt, offsetAtSwap);
      existing.source = newSrc;
      existing.fadeGain = newFade;
    }
  }

  async reloadSingleTrack(
    projectId: string,
    trackId: string,
    cacheBust: number,
    versionKey?: string
  ): Promise<void> {
    await this.hotSwapTrack(projectId, trackId, cacheBust, versionKey);
  }

  async playVoicePreview(wavBytes: ArrayBuffer): Promise<void> {
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") await ctx.resume();
    const buf = await ctx.decodeAudioData(wavBytes.slice(0));
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.masterGain!);
    src.start();
  }

  setMixStates(mixStates: Record<string, TrackMixState>): void {
    this.mixStates = mixStates;
    this.applyAllMixStates();
  }

  setMasterVolume(vol: number): void {
    this.masterVolume = vol;
    if (this.masterGain && this.ctx) {
      setParamSmooth(this.masterGain.gain, vol, this.ctx, 0.015);
    }
  }

  setGlobalTrackTrimDb(db: number): void {
    const clamped = Math.max(-24, Math.min(0, Math.round((Number.isFinite(db) ? db : -6) / 3) * 3));
    this.globalTrackTrimDb = clamped === 0 ? 0 : clamped;
    this.globalTrackTrimLinear = this.globalTrackTrimDb === 0 ? 1.0 : Math.pow(10, this.globalTrackTrimDb / 20);
    this.applyAllMixStates();
  }

  getGlobalTrackTrimDb(): number {
    return this.globalTrackTrimDb;
  }

  setLoop(enabled: boolean, startSec: number, endSec: number): void {
    this.loopEnabled = enabled;
    this.loopStartSec = Math.max(0, startSec);
    this.loopEndSec = Math.max(this.loopStartSec + 0.5, endSec);
  }

  setPreviewTrimWindow(
    startSec: number | null,
    endSec: number | null,
    tailFadeOutMs = 0
  ): void {
    this.previewStartSec = startSec !== null && Number.isFinite(startSec) ? Math.max(0, startSec) : null;
    this.previewEndSec = endSec !== null && Number.isFinite(endSec) ? Math.max(0, endSec) : null;
    this.previewTailFadeSec = Math.max(0, tailFadeOutMs) / 1000;
    if (this.previewStartSec === null && this.previewEndSec === null && this.previewFadeGain && this.ctx) {
      setParamSmooth(this.previewFadeGain.gain, 1.0, this.ctx, 0.01);
    }
  }

  private applyAllMixStates(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const anySolo = Object.values(this.mixStates).some((m) => m.solo);

    for (const [id, tr] of this.tracks.entries()) {
      const st = this.mixStates[id] ?? { volume: 1.0, pan: 0, muted: false, solo: false };
      const audible = !st.muted && (!anySolo || st.solo);
      setParamSmooth(tr.gainNode.gain, audible ? st.volume * this.globalTrackTrimLinear : 0.0, ctx, 0.012);
      const m = computePanMatrix(st.pan);
      setParamSmooth(tr.pan.gainLL.gain, m.ll, ctx, 0.012);
      setParamSmooth(tr.pan.gainRL.gain, m.rl, ctx, 0.012);
      setParamSmooth(tr.pan.gainLR.gain, m.lr, ctx, 0.012);
      setParamSmooth(tr.pan.gainRR.gain, m.rr, ctx, 0.012);
    }
  }

  async play(fromSec?: number): Promise<void> {
    if (this.tracks.size === 0 || this.durationSec <= 0.05) return;
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") {
      await ctx.resume();
    }
    this.applyAllMixStates();
    this.stopSourcesOnly();
    const myPlayGen = ++this.playbackGen;

    const offset = Math.max(
      0,
      Math.min(this.durationSec - 0.02, fromSec !== undefined ? fromSec : this.currentTimeSec)
    );

    // Prefer longest non-"regencia" track as authoritative natural-end trigger so hot-swapping
    // regencia never orphans onended; fall back to "regencia" only if it is the sole track.
    let authKey: string | null = null;
    let authDur = -1;
    let hasNonRegencia = false;
    for (const id of this.tracks.keys()) {
      if (id !== "regencia") {
        hasNonRegencia = true;
        break;
      }
    }
    for (const [id, tr] of this.tracks.entries()) {
      if (hasNonRegencia && id === "regencia") continue;
      if (tr.buffer.duration > authDur) {
        authDur = tr.buffer.duration;
        authKey = id;
      }
    }

    const scheduleAt = ctx.currentTime + 0.025;
    for (const [id, tr] of this.tracks.entries()) {
      if (id === "regencia") {
        if (this.regenciaSourceMode === "original" && this.regenciaOriginalBuffer) {
          if (offset < this.regenciaOriginalBuffer.duration) {
            const src = ctx.createBufferSource();
            src.buffer = this.regenciaOriginalBuffer;
            const fadeGain = ctx.createGain();
            fadeGain.gain.setValueAtTime(1.0, scheduleAt);
            src.connect(fadeGain);
            fadeGain.connect(tr.gainNode);
            src.start(scheduleAt, offset);
            tr.source = src;
            tr.fadeGain = fadeGain;
          }
          continue;
        }
        if (this.regenciaSparseEnabled) {
          this.scheduleSparseRegenciaFrom(ctx, scheduleAt, offset);
          continue;
        }
      }
      const src = ctx.createBufferSource();
      src.buffer = tr.buffer;
      const fadeGain = ctx.createGain();
      fadeGain.gain.value = 1.0;
      src.connect(fadeGain);
      fadeGain.connect(tr.gainNode);
      if (id === authKey) {
        src.onended = () => {
          if (myPlayGen !== this.playbackGen || !this.isPlaying || this.loopEnabled) return;
          this.stop();
          this.onPlaybackEnded?.();
        };
      }
      if (offset < tr.buffer.duration) {
        src.start(scheduleAt, offset);
      }
      tr.source = src;
      tr.fadeGain = fadeGain;
    }

    this.startCtxTime = scheduleAt;
    this.startOffsetSec = offset;
    this.currentTimeSec = offset;
    this.isPlaying = true;
    this.startLoopTicker();
    this.startMeterLoop();
    this.onTimeUpdate?.(this.currentTimeSec, true);
  }

  pause(): void {
    if (!this.isPlaying) return;
    this.playbackGen += 1;
    this.currentTimeSec = this.getCurrentTime();
    this.stopSourcesOnly();
    this.isPlaying = false;
    this.stopLoopTicker();
    this.onTimeUpdate?.(this.currentTimeSec, false);
  }

  stop(): void {
    this.playbackGen += 1;
    this.stopSourcesOnly();
    this.isPlaying = false;
    this.currentTimeSec = 0;
    this.startOffsetSec = 0;
    if (this.previewFadeGain && this.ctx) {
      setParamSmooth(this.previewFadeGain.gain, 1.0, this.ctx, 0.01);
    }
    this.stopLoopTicker();
    this.onTimeUpdate?.(0, false);
  }

  seek(sec: number): void {
    const clamped = Math.max(0, Math.min(this.durationSec, sec));
    this.currentTimeSec = clamped;
    if (this.isPlaying) {
      void this.play(clamped);
    } else {
      this.onTimeUpdate?.(clamped, false);
    }
  }

  getCurrentTime(): number {
    if (!this.isPlaying || !this.ctx) return this.currentTimeSec;
    const elapsed = Math.max(0, this.ctx.currentTime - this.startCtxTime);
    return Math.min(this.durationSec, this.startOffsetSec + elapsed);
  }

  getPlaying(): boolean {
    return this.isPlaying;
  }

  private stopSourcesOnly(): void {
    this.stopRegenciaClipNodesImmediate();
    for (const tr of this.tracks.values()) {
      if (tr.source) {
        try {
          tr.source.onended = null;
          tr.source.stop();
          tr.source.disconnect();
        } catch {
          // already stopped
        }
        tr.source = undefined;
      }
      if (tr.fadeGain) {
        try {
          tr.fadeGain.disconnect();
        } catch {
          // already disconnected
        }
        tr.fadeGain = undefined;
      }
    }
  }

  private startLoopTicker(): void {
    this.stopLoopTicker();
    const tick = () => {
      if (!this.isPlaying) return;
      const t = this.getCurrentTime();
      if (this.previewEndSec !== null) {
        if (t >= this.previewEndSec) {
          if (this.loopEnabled) {
            void this.play(this.previewStartSec ?? 0);
            return;
          }
          this.stop();
          this.onPlaybackEnded?.();
          return;
        }
        if (this.previewFadeGain && this.ctx) {
          const fadeStart = this.previewEndSec - this.previewTailFadeSec;
          if (this.previewTailFadeSec > 0.01 && t >= fadeStart) {
            const frac = Math.max(0, Math.min(1, (this.previewEndSec - t) / this.previewTailFadeSec));
            this.previewFadeGain.gain.value = Math.cos((1 - frac) * 0.5 * Math.PI);
          } else {
            this.previewFadeGain.gain.value = 1.0;
          }
        }
      }
      if (this.loopEnabled && this.loopEndSec > this.loopStartSec && t >= this.loopEndSec) {
        void this.play(this.loopStartSec);
        return;
      }
      if (t >= this.durationSec - 0.02 && !this.loopEnabled) {
        this.stop();
        this.onPlaybackEnded?.();
        return;
      }
      this.currentTimeSec = t;
      this.onTimeUpdate?.(t, true);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stopLoopTicker(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  dispose(): void {
    this.invalidateCache();
    this.loadAbort?.abort();
    this.stop();
    this.stopMeterLoop();
    this.disposeActiveTracks();
    this.disposeMeterTap(this.masterMeterTap);
    this.masterMeterTap = null;
    if (this.masterSafetyLimiter) {
      try {
        this.masterSafetyLimiter.disconnect();
      } catch {
        // ignore
      }
      this.masterSafetyLimiter = null;
    }
    if (this.silentSinkGain) {
      try {
        this.silentSinkGain.disconnect();
      } catch {
        // ignore
      }
      this.silentSinkGain = null;
    }
    if (this.meterWorkletBlobUrl) {
      try {
        URL.revokeObjectURL(this.meterWorkletBlobUrl);
      } catch {
        // ignore
      }
      this.meterWorkletBlobUrl = null;
    }
    this.meterWorkletReady = false;
    this.meterSubscribers.clear();
    this.meterStates.clear();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }
}
