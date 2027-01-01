import type { MasterChainSettings, StageOutputMode, StemTrackInfo, TrackDspSettings, TrackMixState } from "../types";
import { trackWavUrl } from "../api";
import { DSP_ABI_VERSION } from "../generated/dspContract";
import {
  computeTrackReverbSendLinear,
  masterChainToFloat64Array,
  MUSICAL_DSP_TRACK_IDS,
  trackDspToFloat64Array,
} from "../utils/dspParams";
import { CHANNEL_STRIP_PROCESSOR_NAME } from "./channelStripWorklet";
import { loadDspWorklets, type DspWorkletLoadResult } from "./dspWorklets";
import { INTEGER_DELAY_PROCESSOR_NAME } from "./integerDelayWorklet";
import { MASTER_BUS_PROCESSOR_NAME } from "./masterBusWorklet";
import { createMeterWorkletBlobUrl, METER_PROCESSOR_NAME } from "./meterWorklet";
import type { ScheduledRegenciaClip } from "./regenciaScheduler";

export interface TrackDspMeters {
  gateOpen: number;
  gateGrDb: number;
  compGrDb: number;
  reverbSend: number;
}

export interface MasterDspMeters {
  lowGrDb: number;
  midGrDb: number;
  highMidGrDb: number;
  highGrDb: number;
  limiterGrDb: number;
  outputTpDbtp: number;
  busCompGrDb: number;
}

interface StageRouterNodes {
  mSplit: ChannelSplitterNode;
  mLL: GainNode;
  mRL: GainNode;
  mLR: GainNode;
  mRR: GainNode;
  gSplit: ChannelSplitterNode;
  gLL: GainNode;
  gRL: GainNode;
  gLR: GainNode;
  gRR: GainNode;
  merger: ChannelMergerNode;
}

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
export const RTA_FFT_SIZE = 4096;
export type RtaTarget = "master" | string;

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
export function computeStageRouterMatrix(mode: StageOutputMode): {
  music: PanMatrixGains;
  guide: PanMatrixGains;
} {
  if (mode === "split_lr_guides_left") {
    return {
      guide: { ll: 0.5, rl: 0.5, lr: 0, rr: 0 },
      music: { ll: 0, rl: 0, lr: 0.5, rr: 0.5 },
    };
  }
  if (mode === "split_lr_guides_right") {
    return {
      music: { ll: 0.5, rl: 0.5, lr: 0, rr: 0 },
      guide: { ll: 0, rl: 0, lr: 0.5, rr: 0.5 },
    };
  }
  return {
    music: { ll: 1, rl: 0, lr: 0, rr: 1 },
    guide: { ll: 1, rl: 0, lr: 0, rr: 1 },
  };
}

export function computePanMatrix(pan: number, mono = false): PanMatrixGains {
  const p = Math.max(-1, Math.min(1, Number.isFinite(pan) ? pan : 0));
  if (mono) {
    const leftWeight = p > 0 ? 1 - p : 1;
    const rightWeight = p < 0 ? 1 + p : 1;
    return {
      ll: 0.5 * leftWeight,
      rl: 0.5 * leftWeight,
      lr: 0.5 * rightWeight,
      rr: 0.5 * rightWeight,
    };
  }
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
  inputNode?: AudioNode;
  roomSendGain?: GainNode;
  pan: PanMatrixNodes;
  meterTap?: MeterTap;
  source?: AudioBufferSourceNode;
  fadeGain?: GainNode;
  isSparsePlaceholder?: boolean;
}

interface PreloadedSlot {
  projectId: string;
  versionKey: string;
  buffers: Map<string, AudioBuffer>;
  durationSec: number;
  byteSize: number;
}

const MAX_PRELOAD_TOTAL_BYTES = 1.4 * 1024 * 1024 * 1024; // 1.4 GiB cap across active + next
const GUIDE_TRACK_IDS = new Set(["click", "regencia", "regencia_original"]);
const GUIDE_VOLUME_STORAGE_KEY = "maestro_guide_volume_v1";
const AUDIO_OUTPUT_STORAGE_KEY = "maestro_audio_output_id";
const DEFAULT_GUIDE_VOLUME = 0.501; // -6.0 dB preserves legacy balance against globalTrackTrimDb=-6
const SCHEDULER_INTERVAL_MS = 25;
const LOOKAHEAD_SEC = 0.12;
const CROSSFADE_SEC = 0.007;
const LATE_ARM_CUTOFF_SEC = 0.015;

export interface SinkableAudioContext extends AudioContext {
  sinkId?: string;
  setSinkId?: (id: string) => Promise<void>;
  addEventListener(type: "sinkchange", listener: EventListener): void;
  removeEventListener(type: "sinkchange", listener: EventListener): void;
}

export interface AudioOutputDevice {
  deviceId: string;
  label: string;
}

function isGuideTrack(trackId: string): boolean {
  return GUIDE_TRACK_IDS.has(trackId);
}

function readStoredGuideVolume(): number {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(GUIDE_VOLUME_STORAGE_KEY) : null;
    if (raw === null) return DEFAULT_GUIDE_VOLUME;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1.5) return parsed;
  } catch {
    // ignore storage errors
  }
  return DEFAULT_GUIDE_VOLUME;
}

function estimateBufferBytes(buf: AudioBuffer): number {
  return buf.numberOfChannels * buf.length * 4;
}

function downmixToMonoBuffer(ctx: AudioContext, buf: AudioBuffer): AudioBuffer {
  if (buf.numberOfChannels <= 1) return buf;
  const mono = ctx.createBuffer(1, buf.length, buf.sampleRate);
  const dst = mono.getChannelData(0);
  const chCount = buf.numberOfChannels;
  for (let c = 0; c < chCount; c++) {
    const src = buf.getChannelData(c);
    const scale = 1 / chCount;
    for (let i = 0; i < buf.length; i++) dst[i] += src[i] * scale;
  }
  return mono;
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;
  const runners: Promise<void>[] = [];
  for (let i = 0; i < limit; i++) {
    runners.push(
      (async () => {
        while (cursor < items.length) {
          const idx = cursor++;
          await worker(items[idx]);
        }
      })()
    );
  }
  await Promise.all(runners);
}

/**
 * Sample-accurate Web Audio API multitrack playback engine for MaestroVS.
 * - Authoritative natural end-of-song via AudioBufferSourceNode.onended (immune to rAF throttling).
 * - Strict 1-slot sequential lookahead preload cache (OQ3 = A) with AbortController & RAM cap.
 * - Race-safe loadGen guard and explicit per-track load error reporting.
 */
export class MultitrackAudioEngine {
  private ctx: AudioContext | null = null;
  private musicBusGain: GainNode | null = null;
  private musicGlobalTrimGain: GainNode | null = null;
  private musicPanicGain: GainNode | null = null;
  private masterGain: GainNode | null = null;
  private previewFadeGain: GainNode | null = null;
  private guideBusGain: GainNode | null = null;
  private guidePanicGain: GainNode | null = null;
  private stageRouter: StageRouterNodes | null = null;
  private stageOutputMode: StageOutputMode = "stereo";

  // Persistent Phase 2 DSP pool (7 musical strips, 1 master bus, 1 integer guide delay, 1 shared room bus)
  private dspInitPromise: Promise<void> | null = null;
  private dspReady = false;
  private dspMetersActive = true;
  private dspWasmBytes: ArrayBuffer | null = null;
  private dspRoomIr: { left: Float32Array; right: Float32Array } | null = null;
  private dspLatencySamples = 132;
  private dspStripPool: Map<string, AudioWorkletNode> = new Map();
  private dspMasterNode: AudioWorkletNode | null = null;
  private guideDelayNode: AudioWorkletNode | null = null;
  private sharedRoomInput: GainNode | null = null;
  private sharedRoomConvolver: ConvolverNode | null = null;
  private trackDspMap: Record<string, TrackDspSettings> = {};
  private masterChain: MasterChainSettings | null = null;
  private trackDspMeters: Map<string, TrackDspMeters> = new Map();
  private masterDspMeters: MasterDspMeters = {
    lowGrDb: 0,
    midGrDb: 0,
    highMidGrDb: 0,
    highGrDb: 0,
    limiterGrDb: 0,
    outputTpDbtp: -96,
    busCompGrDb: 0,
  };
  private guideVolume = readStoredGuideVolume();
  private songLoudnessTrimDb = 0;
  private songLoudnessTrimLinear = 1.0;
  private panicGen = 0;
  private panicActive = false;
  private panicTimer: ReturnType<typeof setTimeout> | null = null;
  private onPanicStateChange?: (active: boolean) => void;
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

  private rtaTarget: RtaTarget | null = null;
  private rtaAnalyser: AnalyserNode | null = null;
  private rtaSourceNode: AudioNode | null = null;

  private tracks: Map<string, LoadedTrack> = new Map();
  private mixStates: Record<string, TrackMixState> = {};

  // Sparse Regência clip-pool playback (eliminates 50-80 MB regencia.wav roundtrips)
  private regenciaClipBuffers: Map<string, AudioBuffer> = new Map();
  private regenciaPinnedKeys: Set<string> = new Set();
  private regenciaSchedule: ScheduledRegenciaClip[] = [];
  private regenciaVolumeScale = 1.0;
  private regenciaSparseEnabled = false;
  private regenciaSourceMode: "generated" | "original" = "generated";
  private regenciaOriginalBuffer: AudioBuffer | null = null;
  private activeRegenciaClipNodes: Array<{
    src: AudioBufferSourceNode;
    gain: GainNode;
    dedupKey: string;
    clipSig: string;
    targetGain: number;
    startWhen: number;
  }> = [];
  private activePreviewNodes: Array<{ src: AudioBufferSourceNode; gain: GainNode }> = [];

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
  private loopExiting = false;
  private loopExitBoundaries: number[] = [];
  private queuedJump: { targetSec: number; boundarySec: number } | null = null;
  private queuedJumpListener?: (targetSec: number | null) => void;
  private outgoingSources: Set<AudioBufferSourceNode> = new Set();
  private scheduledClipKeys: Set<string> = new Set();
  private lastSpliceKey = "";

  private loopTimerId: ReturnType<typeof setInterval> | null = null;
  private pendingTrackDspPosts = new Map<string, TrackDspSettings>();
  private trackDspSentThisFrame = new Set<string>();
  private trackDspRafId: number | null = null;
  private pendingMasterDspPost: MasterChainSettings | null | undefined = undefined;
  private masterDspSentThisFrame = false;
  private masterDspRafId: number | null = null;
  private outputDeviceId = "";
  private onOutputDeviceFallback?: (message: string) => void;
  private deviceChangeHandler: (() => void) | null = null;
  private sinkChangeHandler: (() => void) | null = null;
  private activeTransposeSemitones = 0;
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
        if (!this.ctx) return;
        const st = this.ctx.state;
        if (this.isPlaying && (st === "suspended" || (st as string) === "interrupted")) {
          this.pause();
        }
        this.onAudioStateChange?.(st);
      };

      const musicBus = this.ctx.createGain();
      musicBus.gain.value = this.songLoudnessTrimLinear;
      musicBus.channelCount = 2;
      musicBus.channelCountMode = "explicit";
      musicBus.channelInterpretation = "speakers";
      const musicGlobalTrim = this.ctx.createGain();
      musicGlobalTrim.gain.value = this.globalTrackTrimLinear;
      const musicPanic = this.ctx.createGain();
      musicPanic.gain.value = 1.0;
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.masterVolume;

      const previewGain = this.ctx.createGain();
      previewGain.gain.value = 1.0;
      // musicBus (songLoudnessTrim) -> [MasterBusWorklet spliced on init] -> musicGlobalTrim -> musicPanic -> masterGain -> previewGain
      musicBus.connect(musicGlobalTrim);
      musicGlobalTrim.connect(musicPanic);
      musicPanic.connect(this.masterGain);
      this.masterGain.connect(previewGain);
      this.musicBusGain = musicBus;
      this.musicGlobalTrimGain = musicGlobalTrim;
      this.musicPanicGain = musicPanic;
      this.previewFadeGain = previewGain;

      const sharedRoom = this.ctx.createGain();
      sharedRoom.gain.value = 1.0;
      sharedRoom.channelCount = 2;
      sharedRoom.channelCountMode = "explicit";
      sharedRoom.channelInterpretation = "speakers";
      this.sharedRoomInput = sharedRoom;

      const guideBus = this.ctx.createGain();
      guideBus.gain.value = this.guideVolume;
      guideBus.channelCount = 2;
      guideBus.channelCountMode = "explicit";
      guideBus.channelInterpretation = "speakers";
      const guidePanic = this.ctx.createGain();
      guidePanic.gain.value = 1.0;
      // guideBus -> [IntegerDelayWorklet(L_master, zero-lookahead clamp) spliced on init] -> guidePanic
      guideBus.connect(guidePanic);
      this.guideBusGain = guideBus;
      this.guidePanicGain = guidePanic;

      this.stageRouter = this.createStageOutputRouter(this.ctx, previewGain, guidePanic);

      this.silentSinkGain = this.ctx.createGain();
      this.silentSinkGain.gain.value = 0;
      this.silentSinkGain.connect(this.ctx.destination);

      this.masterMeterTap = this.createMeterTap(this.ctx, this.masterGain, true);
      void this.initMeterWorklet(this.ctx);
      this.dspInitPromise = this.initDspPool(this.ctx);
      this.onAudioStateChange?.(this.ctx.state);

      try {
        const storedOut = typeof localStorage !== "undefined" ? localStorage.getItem(AUDIO_OUTPUT_STORAGE_KEY) : null;
        if (storedOut) {
          this.outputDeviceId = storedOut;
          const sinkCtx = this.ctx as SinkableAudioContext;
          if (typeof sinkCtx.setSinkId === "function") {
            void sinkCtx.setSinkId(storedOut).catch(() => {
              this.handleOutputFallback("Dispositivo desconectado — voltando para a saída padrão");
            });
          }
        }
      } catch {
        // ignore storage errors
      }
      this.attachOutputDeviceListeners(this.ctx as SinkableAudioContext);
      this.reconnectRtaTap();
    }
    return this.ctx;
  }

  private attachOutputDeviceListeners(ctx: SinkableAudioContext): void {
    if (!this.sinkChangeHandler && typeof ctx.addEventListener === "function") {
      this.sinkChangeHandler = () => {
        if (!this.outputDeviceId) return;
        const sinkCtx = this.ctx as SinkableAudioContext | null;
        if (sinkCtx && sinkCtx.sinkId !== undefined && sinkCtx.sinkId !== this.outputDeviceId) {
          this.handleOutputFallback("Dispositivo desconectado — voltando para a saída padrão");
        }
      };
      ctx.addEventListener("sinkchange", this.sinkChangeHandler);
    }
    if (
      !this.deviceChangeHandler &&
      typeof navigator !== "undefined" &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.addEventListener === "function"
    ) {
      this.deviceChangeHandler = () => {
        if (!this.outputDeviceId) return;
        void navigator.mediaDevices.enumerateDevices().then((devices) => {
          const stillPresent = devices.some(
            (d) => d.kind === "audiooutput" && d.deviceId === this.outputDeviceId
          );
          if (!stillPresent) {
            this.handleOutputFallback("Dispositivo desconectado — voltando para a saída padrão");
          }
        }).catch(() => {});
      };
      navigator.mediaDevices.addEventListener("devicechange", this.deviceChangeHandler);
    }
  }

  private handleOutputFallback(msg: string): void {
    this.outputDeviceId = "";
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem(AUDIO_OUTPUT_STORAGE_KEY);
      }
    } catch {
      // ignore
    }
    const sinkCtx = this.ctx as SinkableAudioContext | null;
    if (sinkCtx && typeof sinkCtx.setSinkId === "function") {
      void sinkCtx.setSinkId("").catch(() => {});
    }
    this.onOutputDeviceFallback?.(msg);
  }

  setOutputDeviceFallbackListener(cb?: (message: string) => void): void {
    this.onOutputDeviceFallback = cb;
  }

  getOutputDeviceId(): string {
    return this.outputDeviceId;
  }

  isOutputSelectionSupported(): boolean {
    const sinkCtx = this.ctx as SinkableAudioContext | null;
    if (sinkCtx) return typeof sinkCtx.setSinkId === "function";
    return typeof AudioContext !== "undefined" && typeof (AudioContext.prototype as unknown as SinkableAudioContext).setSinkId === "function";
  }

  async enumerateAudioOutputs(): Promise<AudioOutputDevice[]> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
      return [{ deviceId: "", label: "Saída padrão do sistema" }];
    }
    let stream: MediaStream | null = null;
    try {
      if (typeof navigator.mediaDevices.getUserMedia === "function") {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      }
    } catch {
      // Output-only stage rigs or denied permission still enumerate devices below
    } finally {
      if (stream) {
        for (const t of stream.getTracks()) {
          try {
            t.stop();
          } catch {
            // ignore
          }
        }
      }
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const outputs = devices.filter((d) => d.kind === "audiooutput");
      const list: AudioOutputDevice[] = [{ deviceId: "", label: "Saída padrão do sistema" }];
      let numbered = 1;
      for (const d of outputs) {
        if (!d.deviceId || d.deviceId === "default") continue;
        const lbl = d.label && d.label.trim() ? d.label.trim() : `Saída ${numbered++}`;
        list.push({ deviceId: d.deviceId, label: lbl });
      }
      return list;
    } catch {
      return [{ deviceId: "", label: "Saída padrão do sistema" }];
    }
  }

  async setOutputDeviceId(deviceId: string): Promise<boolean> {
    const ctx = this.ensureContext() as SinkableAudioContext;
    if (typeof ctx.setSinkId !== "function") {
      return false;
    }
    try {
      await ctx.setSinkId(deviceId);
      this.outputDeviceId = deviceId;
      try {
        if (typeof localStorage !== "undefined") {
          if (deviceId) localStorage.setItem(AUDIO_OUTPUT_STORAGE_KEY, deviceId);
          else localStorage.removeItem(AUDIO_OUTPUT_STORAGE_KEY);
        }
      } catch {
        // ignore
      }
      return true;
    } catch {
      this.handleOutputFallback("Dispositivo desconectado — voltando para a saída padrão");
      return false;
    }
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
        tap.workletNode.port.postMessage({ type: "dispose" });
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
      if (this.meterSubscribers.size === 0) {
        this.stopMeterLoop();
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
      if (this.meterSubscribers.size === 0) {
        this.meterRafId = null;
        return;
      }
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

  private createPanMatrix(ctx: AudioContext, gainNode: GainNode, trackId = ""): PanMatrixNodes {
    gainNode.channelCount = 2;
    gainNode.channelCountMode = "explicit";
    gainNode.channelInterpretation = "speakers";

    const splitter = ctx.createChannelSplitter(2);
    const gainLL = ctx.createGain();
    const gainRL = ctx.createGain();
    const gainLR = ctx.createGain();
    const gainRR = ctx.createGain();
    const merger = ctx.createChannelMerger(2);

    const st = this.mixStates[trackId];
    const isMono = !GUIDE_TRACK_IDS.has(trackId) && Boolean(st?.mono);
    const effectivePan = this.stageOutputMode === "stereo" ? (st?.pan ?? 0) : 0;
    const m = computePanMatrix(effectivePan, isMono);
    gainLL.gain.value = m.ll;
    gainRL.gain.value = m.rl;
    gainLR.gain.value = m.lr;
    gainRR.gain.value = m.rr;

    gainNode.connect(splitter);
    splitter.connect(gainLL, 0);
    splitter.connect(gainRL, 1);
    splitter.connect(gainLR, 0);
    splitter.connect(gainRR, 1);
    gainLL.connect(merger, 0, 0);
    gainRL.connect(merger, 0, 0);
    gainLR.connect(merger, 0, 1);
    gainRR.connect(merger, 0, 1);
    const targetBus = isGuideTrack(trackId)
      ? (this.guideBusGain ?? this.masterGain!)
      : (this.musicBusGain ?? this.masterGain!);
    merger.connect(targetBus);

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
    this.regenciaClipBuffers.delete(phraseKey);
    this.regenciaClipBuffers.set(phraseKey, buffer);
    while (this.regenciaClipBuffers.size > 256) {
      let evicted = false;
      for (const k of this.regenciaClipBuffers.keys()) {
        if (!this.regenciaPinnedKeys.has(k)) {
          this.regenciaClipBuffers.delete(k);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  }

  hasRegenciaClipBuffer(phraseKey: string): boolean {
    const hit = this.regenciaClipBuffers.get(phraseKey);
    if (!hit) return false;
    this.regenciaClipBuffers.delete(phraseKey);
    this.regenciaClipBuffers.set(phraseKey, hit);
    return true;
  }

  getRegenciaClipBuffer(phraseKey: string): AudioBuffer | undefined {
    const hit = this.regenciaClipBuffers.get(phraseKey);
    if (!hit) return undefined;
    this.regenciaClipBuffers.delete(phraseKey);
    this.regenciaClipBuffers.set(phraseKey, hit);
    return hit;
  }

  pinRegenciaClipKeys(keys: string[]): void {
    this.regenciaPinnedKeys = new Set(keys);
  }

  async decodeAudioBytes(wavBytes: ArrayBuffer): Promise<AudioBuffer> {
    const ctx = this.ensureContext();
    return ctx.decodeAudioData(wavBytes.slice(0));
  }

  setRegenciaOriginalBuffer(buf: AudioBuffer | null): void {
    if (this.regenciaOriginalBuffer) {
      this.activeBytes = Math.max(0, this.activeBytes - estimateBufferBytes(this.regenciaOriginalBuffer));
    }
    this.regenciaOriginalBuffer = buf;
    if (buf) {
      this.activeBytes += estimateBufferBytes(buf);
    }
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

  private ensureRegenciaTrackNode(ctx: AudioContext): LoadedTrack {
    const existing = this.tracks.get("regencia");
    if (existing) return existing;
    const placeholder = ctx.createBuffer(1, 1, ctx.sampleRate || 44100);
    const gainNode = ctx.createGain();
    const pan = this.createPanMatrix(ctx, gainNode, "regencia");
    const meterTap = this.createMeterTap(ctx, gainNode, false);
    const created: LoadedTrack = {
      buffer: placeholder,
      gainNode,
      pan,
      meterTap,
      isSparsePlaceholder: true,
    };
    this.tracks.set("regencia", created);
    this.applyAllMixStates();
    return created;
  }

  private applyActiveRegenciaSourceLive(): void {
    if (!this.ctx) return;
    const regTrack = this.ensureRegenciaTrackNode(this.ctx);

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
      this.scheduleSparseRegenciaFrom(this.ctx, swapAt, offsetAtSwap, offsetAtSwap + LOOKAHEAD_SEC);
    } else {
      if (regTrack.isSparsePlaceholder || offsetAtSwap >= regTrack.buffer.duration) return;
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

  private getRegenciaClipKeys(
    clip: ScheduledRegenciaClip,
    volumeScale = this.regenciaVolumeScale
  ): { dedupKey: string; clipSig: string } {
    const dedupKey = `${clip.phrase_key}@${clip.start_sec.toFixed(4)}@${clip.cue_id ?? ""}`;
    const targetGain = Math.min(1.2, clip.gain * volumeScale);
    const clipSig = `${dedupKey}@${clip.max_duration_sec.toFixed(4)}@${targetGain.toFixed(4)}`;
    return { dedupKey, clipSig };
  }

  private fadeOutSingleRegenciaClip(
    node: { src: AudioBufferSourceNode; gain: GainNode; targetGain: number; startWhen: number },
    atTime: number
  ): void {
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
      if (atTime < node.startWhen) {
        node.gain.gain.setValueAtTime(0.0, atTime);
        node.src.stop(atTime);
      } else {
        const curVal = Number.isFinite(node.gain.gain.value)
          ? Math.min(node.targetGain, Math.max(0, node.gain.gain.value))
          : node.targetGain;
        node.gain.gain.setValueAtTime(curVal, atTime);
        node.gain.gain.linearRampToValueAtTime(0.0, atTime + 0.005);
        node.src.stop(atTime + 0.006);
      }
    } catch {
      try {
        node.src.disconnect();
        node.gain.disconnect();
      } catch {
        // ignore
      }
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

    if (!enabled) {
      const regTrack = this.tracks.get("regencia");
      if (this.isPlaying && this.ctx) {
        const now = this.ctx.currentTime;
        const swapAt = Math.max(now + 0.005, this.startCtxTime);
        const offsetAtSwap = this.startOffsetSec + Math.max(0, swapAt - this.startCtxTime);
        this.fadeOutActiveRegenciaClips(swapAt);
        if (
          this.regenciaSourceMode !== "original" &&
          regTrack &&
          !regTrack.isSparsePlaceholder &&
          !regTrack.source &&
          offsetAtSwap < regTrack.buffer.duration
        ) {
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
      } else {
        this.stopRegenciaClipNodesImmediate();
      }
      if (regTrack?.isSparsePlaceholder && this.activeProjectId) {
        void this.hotSwapTrack(
          this.activeProjectId,
          "regencia",
          this.activeVersionKey || Date.now()
        ).catch(() => {});
      }
      return;
    }

    if (!this.isPlaying || !this.ctx) return;
    if (this.regenciaSourceMode === "original") return;
    const regTrack = this.ensureRegenciaTrackNode(this.ctx);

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

    // Reconcile active sparse clips: keep unchanged in-flight clips, fade out only removed/changed ones
    const nextSigs = new Set(
      schedule.map((clip) => this.getRegenciaClipKeys(clip, this.regenciaVolumeScale).clipSig)
    );
    const prev = this.activeRegenciaClipNodes.splice(0, this.activeRegenciaClipNodes.length);
    this.scheduledClipKeys.clear();
    for (const node of prev) {
      if (nextSigs.has(node.clipSig)) {
        this.activeRegenciaClipNodes.push(node);
        this.scheduledClipKeys.add(node.dedupKey);
      } else {
        this.fadeOutSingleRegenciaClip(node, swapAt);
      }
    }

    this.scheduleSparseRegenciaFrom(this.ctx, swapAt, offsetAtSwap, offsetAtSwap + LOOKAHEAD_SEC);
  }

  private fadeOutActiveRegenciaClips(atTime: number): void {
    this.scheduledClipKeys.clear();
    const prev = this.activeRegenciaClipNodes.splice(0, this.activeRegenciaClipNodes.length);
    for (const node of prev) {
      this.fadeOutSingleRegenciaClip(node, atTime);
    }
  }

  private scheduleSparseRegenciaFrom(
    ctx: AudioContext,
    scheduleAt: number,
    offset: number,
    windowEndOffset?: number
  ): void {
    const regTrack = this.ensureRegenciaTrackNode(ctx);
    const effectiveScheduleAt = Math.max(scheduleAt, ctx.currentTime);
    const effectiveOffset = offset + (effectiveScheduleAt - scheduleAt);
    const endLimit = windowEndOffset !== undefined ? windowEndOffset : Number.POSITIVE_INFINITY;
    const loopCap = this.loopEnabled && !this.loopExiting && this.loopEndSec > this.loopStartSec
      ? this.loopEndSec - 0.01
      : Number.POSITIVE_INFINITY;
    for (const clip of this.regenciaSchedule) {
      const { dedupKey, clipSig } = this.getRegenciaClipKeys(clip);
      if (this.scheduledClipKeys.has(dedupKey)) continue;
      if (clip.start_sec >= endLimit) continue;
      if (clip.start_sec >= loopCap) continue;
      const buf = this.regenciaClipBuffers.get(clip.phrase_key);
      if (!buf) continue;
      const clipDur = Math.min(buf.duration, clip.max_duration_sec);
      if (clipDur <= 0.005) continue;
      const clipEnd = Math.min(clip.start_sec + clipDur, loopCap);
      if (clipEnd <= effectiveOffset + 0.005) continue;

      this.scheduledClipKeys.add(dedupKey);
      const gain = ctx.createGain();
      const targetGain = Math.min(1.2, clip.gain * this.regenciaVolumeScale);
      const truncated = clipEnd < clip.start_sec + buf.duration - 0.002;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(gain);
      gain.connect(regTrack.gainNode);

      const isMidClipStart = clip.start_sec < effectiveOffset;
      const startWhen = isMidClipStart
        ? effectiveScheduleAt
        : effectiveScheduleAt + (clip.start_sec - effectiveOffset);
      const playOffset = isMidClipStart ? effectiveOffset - clip.start_sec : 0;
      const playDur = Math.max(
        0.001,
        isMidClipStart ? clipEnd - effectiveOffset : clipEnd - clip.start_sec
      );

      const entry = { src, gain, dedupKey, clipSig, targetGain, startWhen };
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

      const fadeInSec = isMidClipStart && playDur > 0.006 ? Math.min(0.005, playDur * 0.25) : 0;
      if (fadeInSec > 0) {
        gain.gain.setValueAtTime(0.0, startWhen);
        gain.gain.linearRampToValueAtTime(targetGain, startWhen + fadeInSec);
      } else {
        gain.gain.setValueAtTime(targetGain, startWhen);
      }
      if (truncated && playDur > 0.004) {
        const fadeSec = Math.min(0.010, playDur * 0.4);
        const fadeStart = Math.max(startWhen + fadeInSec, startWhen + playDur - fadeSec);
        gain.gain.setValueAtTime(targetGain, fadeStart);
        gain.gain.linearRampToValueAtTime(0.0, startWhen + playDur);
      }
      src.start(startWhen, playOffset, playDur);
      this.activeRegenciaClipNodes.push(entry);
    }
  }

  private stopRegenciaClipNodesImmediate(): void {
    this.scheduledClipKeys.clear();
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

  private createStageOutputRouter(
    ctx: AudioContext,
    musicSrc: AudioNode,
    guideSrc: AudioNode
  ): StageRouterNodes {
    const mSplit = ctx.createChannelSplitter(2);
    const mLL = ctx.createGain();
    const mRL = ctx.createGain();
    const mLR = ctx.createGain();
    const mRR = ctx.createGain();
    const gSplit = ctx.createChannelSplitter(2);
    const gLL = ctx.createGain();
    const gRL = ctx.createGain();
    const gLR = ctx.createGain();
    const gRR = ctx.createGain();
    const merger = ctx.createChannelMerger(2);

    const m = computeStageRouterMatrix(this.stageOutputMode);
    mLL.gain.value = m.music.ll;
    mRL.gain.value = m.music.rl;
    mLR.gain.value = m.music.lr;
    mRR.gain.value = m.music.rr;
    gLL.gain.value = m.guide.ll;
    gRL.gain.value = m.guide.rl;
    gLR.gain.value = m.guide.lr;
    gRR.gain.value = m.guide.rr;

    musicSrc.connect(mSplit);
    mSplit.connect(mLL, 0);
    mSplit.connect(mRL, 1);
    mSplit.connect(mLR, 0);
    mSplit.connect(mRR, 1);
    mLL.connect(merger, 0, 0);
    mRL.connect(merger, 0, 0);
    mLR.connect(merger, 0, 1);
    mRR.connect(merger, 0, 1);

    guideSrc.connect(gSplit);
    gSplit.connect(gLL, 0);
    gSplit.connect(gRL, 1);
    gSplit.connect(gLR, 0);
    gSplit.connect(gRR, 1);
    gLL.connect(merger, 0, 0);
    gRL.connect(merger, 0, 0);
    gLR.connect(merger, 0, 1);
    gRR.connect(merger, 0, 1);

    merger.connect(ctx.destination);
    return { mSplit, mLL, mRL, mLR, mRR, gSplit, gLL, gRL, gLR, gRR, merger };
  }

  private applyStageOutputMode(): void {
    const r = this.stageRouter;
    const ctx = this.ctx;
    if (!r || !ctx) return;
    const m = computeStageRouterMatrix(this.stageOutputMode);
    setParamSmooth(r.mLL.gain, m.music.ll, ctx, 0.008);
    setParamSmooth(r.mRL.gain, m.music.rl, ctx, 0.008);
    setParamSmooth(r.mLR.gain, m.music.lr, ctx, 0.008);
    setParamSmooth(r.mRR.gain, m.music.rr, ctx, 0.008);
    setParamSmooth(r.gLL.gain, m.guide.ll, ctx, 0.008);
    setParamSmooth(r.gRL.gain, m.guide.rl, ctx, 0.008);
    setParamSmooth(r.gLR.gain, m.guide.lr, ctx, 0.008);
    setParamSmooth(r.gRR.gain, m.guide.rr, ctx, 0.008);
  }

  private postInitWasm(
    node: AudioWorkletNode,
    wasmBytes: ArrayBuffer,
    wasmModule?: WebAssembly.Module | null
  ): void {
    if (wasmModule) {
      try {
        node.port.postMessage({
          type: "init-wasm",
          wasmModule,
          abiVersion: DSP_ABI_VERSION,
        });
        return;
      } catch {
        // Fallback to cloning ArrayBuffer bytes if environment disallows structured-cloning Module
      }
    }
    const copy = wasmBytes.slice(0);
    node.port.postMessage(
      { type: "init-wasm", wasmBytes: copy, abiVersion: DSP_ABI_VERSION },
      [copy]
    );
  }

  private async initDspPool(ctx: AudioContext): Promise<void> {
    const res: DspWorkletLoadResult = await loadDspWorklets(ctx);
    if (!res.ready || !res.wasmBytes || this.ctx !== ctx) return;
    this.dspWasmBytes = res.wasmBytes;
    this.dspRoomIr = res.roomIr;
    this.dspLatencySamples = res.latencySamples;

    const createdStrips = new Map<string, AudioWorkletNode>();
    let masterNode: AudioWorkletNode | null = null;
    let delayNode: AudioWorkletNode | null = null;
    let readyTimeoutId: ReturnType<typeof setTimeout> | null = null;

    const disposeNode = (node: AudioWorkletNode | null | undefined) => {
      if (!node) return;
      try {
        node.port.postMessage({ type: "dispose" });
        node.port.onmessage = null;
        node.disconnect();
      } catch {
        // ignore
      }
    };

    try {
      const readyPromises: Promise<void>[] = [];
      let masterLatency = res.latencySamples;

      // 1) Persistent 7 musical WASM channel strips (guides never allocate WASM strips)
      for (const id of MUSICAL_DSP_TRACK_IDS) {
        const node = new AudioWorkletNode(ctx, CHANNEL_STRIP_PROCESSOR_NAME, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          channelCount: 2,
          channelCountMode: "explicit",
        });
        let settled = false;
        let resolveReady!: () => void;
        let rejectReady!: (err: Error) => void;
        readyPromises.push(
          new Promise<void>((resolve, reject) => {
            resolveReady = resolve;
            rejectReady = reject;
          })
        );
        node.port.onmessage = (ev) => {
          const msg = ev.data;
          if (!msg) return;
          if (msg.type === "ready") {
            if (!settled) {
              settled = true;
              resolveReady();
            }
          } else if (msg.type === "meters") {
            this.trackDspMeters.set(id, {
              gateOpen: Number(msg.gateOpen ?? 1),
              gateGrDb: Number(msg.gateGrDb ?? 0),
              compGrDb: Number(msg.compGrDb ?? 0),
              reverbSend: Number(msg.reverbSend ?? 0),
            });
          } else if (msg.type === "error") {
            console.error(`[AudioWorklet:${id}]`, msg.message, msg.code ?? "");
            if (!settled) {
              settled = true;
              rejectReady(new Error(String(msg.message ?? "strip init error")));
            }
          }
        };
        this.postInitWasm(node, res.wasmBytes, res.wasmModule);
        node.port.postMessage({ type: "set-params", params: trackDspToFloat64Array(this.trackDspMap[id], id) });
        node.port.postMessage({ type: "set-meters-active", active: this.dspMetersActive });
        createdStrips.set(id, node);
      }

      // 2) MasterBusWorklet (wait for ready before splicing into audio graph)
      masterNode = new AudioWorkletNode(ctx, MASTER_BUS_PROCESSOR_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: "explicit",
      });
      let masterSettled = false;
      let resolveMaster!: () => void;
      let rejectMaster!: (err: Error) => void;
      readyPromises.push(
        new Promise<void>((resolve, reject) => {
          resolveMaster = resolve;
          rejectMaster = reject;
        })
      );
      masterNode.port.onmessage = (ev) => {
        const msg = ev.data;
        if (!msg) return;
        if (msg.type === "ready") {
          if (typeof msg.latencySamples === "number" && msg.latencySamples > 0) {
            masterLatency = msg.latencySamples;
            this.dspLatencySamples = msg.latencySamples;
            this.guideDelayNode?.port.postMessage({
              type: "set-delay",
              delaySamples: msg.latencySamples,
            });
          }
          if (!masterSettled) {
            masterSettled = true;
            resolveMaster();
          }
        } else if (msg.type === "meters") {
          this.masterDspMeters = {
            lowGrDb: Number(msg.lowGrDb ?? 0),
            midGrDb: Number(msg.midGrDb ?? 0),
            highMidGrDb: Number(msg.highMidGrDb ?? 0),
            highGrDb: Number(msg.highGrDb ?? 0),
            limiterGrDb: Number(msg.limiterGrDb ?? 0),
            outputTpDbtp: Number(msg.outputTpDbtp ?? -96),
            busCompGrDb: Number(msg.busCompGrDb ?? 0),
          };
        } else if (msg.type === "error") {
          console.error("[AudioWorklet:master]", msg.message, msg.code ?? "");
          if (!masterSettled) {
            masterSettled = true;
            rejectMaster(new Error(String(msg.message ?? "master init error")));
          }
        }
      };
      this.postInitWasm(masterNode, res.wasmBytes, res.wasmModule);
      masterNode.port.postMessage({ type: "set-params", params: masterChainToFloat64Array(this.masterChain) });
      masterNode.port.postMessage({ type: "set-meters-active", active: this.dspMetersActive });

      // Wait for all WASM worklets to finish initializing before splicing the graph
      await Promise.race([
        Promise.all(readyPromises),
        new Promise<never>((_, reject) => {
          readyTimeoutId = setTimeout(() => reject(new Error("DSP worklet ready timeout")), 5000);
        }),
      ]);
      if (readyTimeoutId !== null) {
        clearTimeout(readyTimeoutId);
        readyTimeoutId = null;
      }

      if (this.ctx !== ctx) {
        for (const node of createdStrips.values()) disposeNode(node);
        disposeNode(masterNode);
        return;
      }

      this.dspLatencySamples = masterLatency;

      // 3) IntegerDelayWorklet(L_master, zero-lookahead clamp) synced to master's actual latencySamples
      delayNode = new AudioWorkletNode(ctx, INTEGER_DELAY_PROCESSOR_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: "explicit",
        processorOptions: { delaySamples: this.dspLatencySamples, clamp: true, ceiling: 0.995 },
      });

      // Commit pool and splice atomically now that every worklet is ready
      for (const [id, node] of createdStrips.entries()) {
        this.dspStripPool.set(id, node);
      }
      this.dspMasterNode = masterNode;
      this.guideDelayNode = delayNode;

      if (this.musicBusGain && this.musicGlobalTrimGain) {
        try { this.musicBusGain.disconnect(this.musicGlobalTrimGain); } catch { /* ignore */ }
        this.musicBusGain.connect(masterNode);
        masterNode.connect(this.musicGlobalTrimGain);
      }
      if (this.guideBusGain && this.guidePanicGain) {
        try { this.guideBusGain.disconnect(this.guidePanicGain); } catch { /* ignore */ }
        this.guideBusGain.connect(delayNode);
        delayNode.connect(this.guidePanicGain);
      }

      // 4) Shared deterministic stereo room bus (normalize = false)
      this.rebuildRoomConvolver(ctx);

      // 5) Rewire any already-loaded musical tracks through their pooled strip
      for (const [id, tr] of this.tracks.entries()) {
        if (isGuideTrack(id)) continue;
        const strip = this.dspStripPool.get(id);
        if (strip) {
          try { strip.disconnect(); } catch { /* ignore */ }
          strip.connect(tr.gainNode);
          tr.inputNode = strip;
        }
      }

      this.dspReady = true;
      this.applyAllMixStates();
    } catch {
      if (readyTimeoutId !== null) {
        clearTimeout(readyTimeoutId);
        readyTimeoutId = null;
      }
      for (const node of createdStrips.values()) disposeNode(node);
      for (const node of this.dspStripPool.values()) disposeNode(node);
      this.dspStripPool.clear();
      disposeNode(masterNode);
      if (this.dspMasterNode && this.dspMasterNode !== masterNode) disposeNode(this.dspMasterNode);
      this.dspMasterNode = null;
      disposeNode(delayNode);
      if (this.guideDelayNode && this.guideDelayNode !== delayNode) disposeNode(this.guideDelayNode);
      this.guideDelayNode = null;

      // Restore direct bypass connections so audio graph is never left severed
      if (this.ctx === ctx) {
        if (this.musicBusGain && this.musicGlobalTrimGain) {
          try { this.musicBusGain.disconnect(); } catch { /* ignore */ }
          this.musicBusGain.connect(this.musicGlobalTrimGain);
        }
        if (this.guideBusGain && this.guidePanicGain) {
          try { this.guideBusGain.disconnect(); } catch { /* ignore */ }
          this.guideBusGain.connect(this.guidePanicGain);
        }
        for (const tr of this.tracks.values()) {
          tr.inputNode = undefined;
        }
      }
      this.dspReady = false;
    }
  }

  private rebuildRoomConvolver(ctx: AudioContext): void {
    if (!this.sharedRoomInput || !this.musicBusGain || !this.dspRoomIr) return;
    if (typeof ctx.createConvolver !== "function") return;
    if (this.sharedRoomConvolver) {
      try { this.sharedRoomInput.disconnect(this.sharedRoomConvolver); } catch { /* ignore */ }
      try { this.sharedRoomConvolver.disconnect(); } catch { /* ignore */ }
      this.sharedRoomConvolver = null;
    }
    const ir = this.dspRoomIr;
    const irBuf = ctx.createBuffer(2, ir.left.length, ctx.sampleRate || 44100);
    irBuf.getChannelData(0).set(ir.left);
    irBuf.getChannelData(1).set(ir.right);
    const conv = ctx.createConvolver();
    conv.normalize = false;
    conv.buffer = irBuf;
    this.sharedRoomInput.connect(conv);
    conv.connect(this.musicBusGain);
    this.sharedRoomConvolver = conv;
  }

  async awaitDspReady(): Promise<void> {
    if (this.dspInitPromise) {
      await this.dspInitPromise;
    }
  }

  setStageOutputMode(mode: StageOutputMode): void {
    this.stageOutputMode = mode;
    this.applyStageOutputMode();
    this.applyAllMixStates();
  }

  getStageOutputMode(): StageOutputMode {
    return this.stageOutputMode;
  }

  setDspMetersActive(active: boolean): void {
    this.dspMetersActive = Boolean(active);
    for (const strip of this.dspStripPool.values()) {
      try {
        strip.port.postMessage({ type: "set-meters-active", active: this.dspMetersActive });
      } catch {
        // ignore
      }
    }
    if (this.dspMasterNode) {
      try {
        this.dspMasterNode.port.postMessage({ type: "set-meters-active", active: this.dspMetersActive });
      } catch {
        // ignore
      }
    }
  }

  setTrackDspMap(trackDsp: Record<string, TrackDspSettings>): void {
    this.trackDspMap = { ...trackDsp };
    for (const id of MUSICAL_DSP_TRACK_IDS) {
      const strip = this.dspStripPool.get(id);
      if (strip) {
        strip.port.postMessage({ type: "set-params", params: trackDspToFloat64Array(this.trackDspMap[id], id) });
      }
      const tr = this.tracks.get(id);
      if (tr?.roomSendGain && this.ctx) {
        setParamSmooth(tr.roomSendGain.gain, computeTrackReverbSendLinear(this.trackDspMap[id], id), this.ctx, 0.012);
      }
    }
  }

  private cancelDspCoalescers(): void {
    if (this.trackDspRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.trackDspRafId);
      this.trackDspRafId = null;
    }
    this.pendingTrackDspPosts.clear();
    this.trackDspSentThisFrame.clear();
    if (this.masterDspRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.masterDspRafId);
      this.masterDspRafId = null;
    }
    this.pendingMasterDspPost = undefined;
    this.masterDspSentThisFrame = false;
  }

  private postTrackDspNow(trackId: string, cfg: TrackDspSettings): void {
    const strip = this.dspStripPool.get(trackId);
    if (strip) {
      strip.port.postMessage({ type: "set-params", params: trackDspToFloat64Array(cfg, trackId) });
    }
    const tr = this.tracks.get(trackId);
    if (tr?.roomSendGain && this.ctx) {
      setParamSmooth(tr.roomSendGain.gain, computeTrackReverbSendLinear(cfg, trackId), this.ctx, 0.012);
    }
  }

  private postMasterDspNow(cfg: MasterChainSettings | null): void {
    if (this.dspMasterNode) {
      this.dspMasterNode.port.postMessage({ type: "set-params", params: masterChainToFloat64Array(cfg) });
    }
  }

  setTrackDsp(trackId: string, cfg: TrackDspSettings): void {
    if (isGuideTrack(trackId)) return;
    this.trackDspMap = { ...this.trackDspMap, [trackId]: cfg };
    if (typeof requestAnimationFrame !== "function") {
      this.postTrackDspNow(trackId, cfg);
      return;
    }
    if (!this.trackDspSentThisFrame.has(trackId)) {
      this.trackDspSentThisFrame.add(trackId);
      this.postTrackDspNow(trackId, cfg);
    } else {
      this.pendingTrackDspPosts.set(trackId, cfg);
    }
    if (this.trackDspRafId === null) {
      this.trackDspRafId = requestAnimationFrame(() => {
        this.trackDspRafId = null;
        this.trackDspSentThisFrame.clear();
        if (this.pendingTrackDspPosts.size > 0) {
          const batch = Array.from(this.pendingTrackDspPosts.entries());
          this.pendingTrackDspPosts.clear();
          for (const [id, pendingCfg] of batch) {
            this.postTrackDspNow(id, pendingCfg);
          }
        }
      });
    }
  }

  setMasterChain(cfg: MasterChainSettings | null): void {
    this.masterChain = cfg;
    if (typeof requestAnimationFrame !== "function") {
      this.postMasterDspNow(cfg);
      return;
    }
    if (!this.masterDspSentThisFrame) {
      this.masterDspSentThisFrame = true;
      this.postMasterDspNow(cfg);
    } else {
      this.pendingMasterDspPost = cfg;
    }
    if (this.masterDspRafId === null) {
      this.masterDspRafId = requestAnimationFrame(() => {
        this.masterDspRafId = null;
        this.masterDspSentThisFrame = false;
        if (this.pendingMasterDspPost !== undefined) {
          const pending = this.pendingMasterDspPost;
          this.pendingMasterDspPost = undefined;
          this.postMasterDspNow(pending);
        }
      });
    }
  }

  getTrackDspMeters(trackId: string): TrackDspMeters {
    return (
      this.trackDspMeters.get(trackId) ?? {
        gateOpen: 1,
        gateGrDb: 0,
        compGrDb: 0,
        reverbSend: 0,
      }
    );
  }

  getMasterDspMeters(): MasterDspMeters {
    return { ...this.masterDspMeters };
  }

  private wireTrackDspNodes(ctx: AudioContext, trackId: string, gainNode: GainNode): { inputNode?: AudioNode; roomSendGain?: GainNode } {
    if (isGuideTrack(trackId)) {
      return {};
    }
    let inputNode: AudioNode | undefined;
    const strip = this.dspStripPool.get(trackId);
    if (strip) {
      try { strip.disconnect(); } catch { /* ignore */ }
      strip.connect(gainNode);
      inputNode = strip;
    }
    // Post-fader room send (taps after tr.gainNode so muted/non-soloed stems send 0.0!)
    let roomSendGain: GainNode | undefined;
    if (this.sharedRoomInput) {
      roomSendGain = ctx.createGain();
      roomSendGain.gain.value = computeTrackReverbSendLinear(this.trackDspMap[trackId], trackId);
      gainNode.connect(roomSendGain);
      roomSendGain.connect(this.sharedRoomInput);
    }
    return { inputNode, roomSendGain };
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
        if (tr.roomSendGain) {
          tr.roomSendGain.disconnect();
          tr.roomSendGain = undefined;
        }
        tr.gainNode.disconnect();
        this.disposePanMatrix(tr.pan);
      } catch {
        // ignore already disposed nodes
      }
    }
    for (const strip of this.dspStripPool.values()) {
      try { strip.disconnect(); } catch { /* ignore */ }
      strip.port.postMessage({ type: "reset" });
    }
    this.dspMasterNode?.port.postMessage({ type: "reset" });
    this.guideDelayNode?.port.postMessage({ type: "reset" });
    this.tracks.clear();
    this.activeBytes = 0;
    this.activeProjectId = null;
    this.activeVersionKey = "";
  }

  private retireSourceWithFade(
    src: AudioBufferSourceNode,
    fadeGain: GainNode | undefined,
    atTime: number,
    fadeSec = 0.010
  ): void {
    try {
      src.onended = () => {
        try {
          src.disconnect();
          fadeGain?.disconnect();
        } catch {
          // already disconnected
        }
      };
      if (fadeGain) {
        const curVal = Number.isFinite(fadeGain.gain.value) ? fadeGain.gain.value : 1.0;
        fadeGain.gain.cancelScheduledValues(atTime);
        fadeGain.gain.setValueAtTime(curVal, atTime);
        fadeGain.gain.linearRampToValueAtTime(0.0, atTime + fadeSec);
      }
      src.stop(atTime + fadeSec + 0.002);
    } catch {
      try {
        src.onended = null;
        src.buffer = null;
        src.disconnect();
        fadeGain?.disconnect();
      } catch {
        // ignore
      }
    }
  }

  private resetPanicState(restoreDelaySec = 0): void {
    this.panicGen += 1;
    if (this.panicTimer !== null) {
      clearTimeout(this.panicTimer);
      this.panicTimer = null;
    }
    this.panicActive = false;
    this.onPanicStateChange?.(false);
    const now = this.ctx?.currentTime ?? 0;
    const delay = Math.max(0, restoreDelaySec);
    if (this.musicPanicGain) {
      const cur = Number.isFinite(this.musicPanicGain.gain.value) ? this.musicPanicGain.gain.value : 1.0;
      this.musicPanicGain.gain.cancelScheduledValues(now);
      if (delay > 0) {
        this.musicPanicGain.gain.setValueAtTime(cur, now);
        this.musicPanicGain.gain.setValueAtTime(1.0, now + delay);
      } else {
        this.musicPanicGain.gain.setValueAtTime(1.0, now);
      }
    }
    if (this.guidePanicGain) {
      const cur = Number.isFinite(this.guidePanicGain.gain.value) ? this.guidePanicGain.gain.value : 1.0;
      this.guidePanicGain.gain.cancelScheduledValues(now);
      if (delay > 0) {
        this.guidePanicGain.gain.setValueAtTime(cur, now);
        this.guidePanicGain.gain.setValueAtTime(1.0, now + delay);
      } else {
        this.guidePanicGain.gain.setValueAtTime(1.0, now);
      }
    }
  }

  private stopOutgoingSourcesImmediate(): void {
    for (const oldSrc of this.outgoingSources) {
      try {
        oldSrc.onended = null;
        oldSrc.stop();
        oldSrc.buffer = null;
        oldSrc.disconnect();
      } catch {
        // ignore
      }
    }
    this.outgoingSources.clear();
  }

  private getAuthoritativeTrackId(): string | null {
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
    return authKey;
  }

  setPanicStateListener(cb?: (active: boolean) => void): void {
    this.onPanicStateChange = cb;
  }

  isPanicActive(): boolean {
    return this.panicActive;
  }

  triggerPanicFade(durationSec = 2.5, keepGuides = true): void {
    if (!this.isPlaying || !this.ctx) return;
    const now = this.ctx.currentTime;
    if (this.panicActive) {
      this.playbackGen += 1;
      this.currentTimeSec = this.getCurrentTime();
      this.stopOutgoingSourcesImmediate();
      for (const tr of this.tracks.values()) {
        if (tr.source) this.retireSourceWithFade(tr.source, tr.fadeGain, now, 0.010);
        tr.source = undefined;
        tr.fadeGain = undefined;
      }
      this.stopRegenciaClipNodesImmediate();
      this.isPlaying = false;
      this.stopLoopTicker();
      this.resetPanicState(0.015);
      this.onTimeUpdate?.(this.currentTimeSec, false);
      return;
    }

    const myPanicGen = ++this.panicGen;
    this.panicActive = true;
    this.onPanicStateChange?.(true);
    const rampDur = Math.max(0.1, durationSec);

    if (this.musicPanicGain) {
      this.musicPanicGain.gain.cancelScheduledValues(now);
      this.musicPanicGain.gain.setValueAtTime(this.musicPanicGain.gain.value, now);
      this.musicPanicGain.gain.linearRampToValueAtTime(0.0, now + rampDur);
    }
    if (!keepGuides && this.guidePanicGain) {
      this.guidePanicGain.gain.cancelScheduledValues(now);
      this.guidePanicGain.gain.setValueAtTime(this.guidePanicGain.gain.value, now);
      this.guidePanicGain.gain.linearRampToValueAtTime(0.0, now + rampDur);
    }

    this.panicTimer = setTimeout(() => {
      if (this.panicGen !== myPanicGen) return;
      this.panicTimer = null;
      this.playbackGen += 1;
      this.stopSourcesOnly();
      this.dspMasterNode?.port.postMessage({ type: "reset" });
      if (this.ctx && this.dspReady) {
        this.rebuildRoomConvolver(this.ctx);
      }
      this.isPlaying = false;
      this.currentTimeSec = 0;
      this.startOffsetSec = 0;
      if (this.previewFadeGain && this.ctx) {
        setParamSmooth(this.previewFadeGain.gain, 1.0, this.ctx, 0.01);
      }
      this.stopLoopTicker();
      this.resetPanicState(0.015);
      this.onTimeUpdate?.(0, false);
    }, Math.round((rampDur + 0.04) * 1000));
  }

  private installBuffers(
    projectId: string,
    versionKey: string,
    buffers: Map<string, AudioBuffer>,
    durationSec: number,
    mixStates: Record<string, TrackMixState>
  ): void {
    const ctx = this.ensureContext();
    const prevProjectId = this.activeProjectId;
    this.resetPanicState(0);
    this.disposeActiveTracks();
    this.queuedJump = null;
    this.queuedJumpListener?.(null);
    this.loopEnabled = false;
    this.loopStartSec = 0;
    this.loopEndSec = 0;
    this.loopExiting = false;
    this.loopExitBoundaries = [];
    this.activeTransposeSemitones = 0;
    this.lastSpliceKey = "";
    if (prevProjectId !== null && prevProjectId !== projectId) {
      this.regenciaSchedule = [];
    }
    if (this.dspReady) {
      this.rebuildRoomConvolver(ctx);
    }
    this.meterStates.clear();
    this.mixStates = { ...mixStates };
    let totalBytes = 0;
    for (const [id, audioBuf] of buffers.entries()) {
      const gainNode = ctx.createGain();
      const pan = this.createPanMatrix(ctx, gainNode, id);
      const { inputNode, roomSendGain } = this.wireTrackDspNodes(ctx, id, gainNode);
      const meterTap = this.createMeterTap(ctx, gainNode, false);
      const isSparsePlaceholder = id === "regencia" && audioBuf.length <= 1;
      this.tracks.set(id, { buffer: audioBuf, gainNode, inputNode, roomSendGain, pan, meterTap, isSparsePlaceholder });
      totalBytes += estimateBufferBytes(audioBuf);
    }
    if (this.regenciaOriginalBuffer) {
      totalBytes += estimateBufferBytes(this.regenciaOriginalBuffer);
    }
    this.activeProjectId = projectId;
    this.activeVersionKey = versionKey;
    this.activeBytes = totalBytes;
    this.durationSec = durationSec;
    this.currentTimeSec = 0;
    this.startOffsetSec = 0;
    this.applyAllMixStates();
    this.reconnectRtaTap();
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

  clearProject(projectId?: string): void {
    this.invalidateCache(projectId);
    if (!projectId || this.activeProjectId === projectId) {
      this.stop();
      this.loadGen += 1;
      this.loadAbort?.abort();
      this.loadAbort = null;
      this.disposeActiveTracks();
      this.regenciaOriginalBuffer = null;
      this.regenciaSchedule = [];
      this.durationSec = 0;
      this.currentTimeSec = 0;
      this.startOffsetSec = 0;
      this.onTimeUpdate?.(0, false);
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
    cacheBust: string | number,
    useSparseRegencia?: boolean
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

    this.invalidateCache();
    const myGen = ++this.preloadGen;
    const abort = new AbortController();
    this.preloadAbort = abort;

    const ctx = this.ensureContext();
    const sparseMode = useSparseRegencia !== undefined ? useSparseRegencia : this.regenciaSparseEnabled;
    const buffers = new Map<string, AudioBuffer>();
    let maxDur = 0;
    let totalBytes = 0;
    let aborted = false;

    try {
      await runWithConcurrency(trackInfos, 3, async (info) => {
        if (aborted || myGen !== this.preloadGen || abort.signal.aborted) return;
        if (info.id === "regencia" && sparseMode) {
          buffers.set("regencia", ctx.createBuffer(1, 1, ctx.sampleRate || 44100));
          return;
        }
        const res = await fetch(trackWavUrl(projectId, info.id, cacheBust), {
          signal: abort.signal,
        });
        if (!res.ok) {
          aborted = true;
          abort.abort();
          return;
        }
        const arrBuf = await res.arrayBuffer();
        if (aborted || myGen !== this.preloadGen || abort.signal.aborted) return;
        let audioBuf = await ctx.decodeAudioData(arrBuf);
        if (aborted || myGen !== this.preloadGen || abort.signal.aborted) return;
        if (info.id === "click" && audioBuf.numberOfChannels > 1) {
          audioBuf = downmixToMonoBuffer(ctx, audioBuf);
        }
        totalBytes += estimateBufferBytes(audioBuf);
        if (this.activeBytes + totalBytes > MAX_PRELOAD_TOTAL_BYTES) {
          aborted = true;
          abort.abort();
          buffers.clear();
          return;
        }
        buffers.set(info.id, audioBuf);
        maxDur = Math.max(maxDur, audioBuf.duration);
      });
      if (aborted || myGen !== this.preloadGen || abort.signal.aborted) {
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
    cacheBust: string | number,
    onProgress?: (loaded: number, total: number) => void,
    versionKey = ""
  ): Promise<void> {
    this.invalidateCache(projectId);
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

    try {
      await runWithConcurrency(trackInfos, 4, async (info) => {
        if (myGen !== this.loadGen || abort.signal.aborted) return;
        if (info.id === "regencia" && this.regenciaSparseEnabled) {
          buffers.set("regencia", ctx.createBuffer(1, 1, ctx.sampleRate || 44100));
          loadedCount += 1;
          onProgress?.(loadedCount, trackInfos.length);
          return;
        }
        try {
          const res = await fetch(trackWavUrl(projectId, info.id, cacheBust), {
            signal: abort.signal,
          });
          if (myGen !== this.loadGen || abort.signal.aborted) return;
          if (!res.ok) {
            failed.push(info.name || info.id);
            return;
          }
          const arrBuf = await res.arrayBuffer();
          if (myGen !== this.loadGen || abort.signal.aborted) return;
          let audioBuf = await ctx.decodeAudioData(arrBuf);
          if (myGen !== this.loadGen || abort.signal.aborted) return;
          if (info.id === "click" && audioBuf.numberOfChannels > 1) {
            audioBuf = downmixToMonoBuffer(ctx, audioBuf);
          }
          buffers.set(info.id, audioBuf);
          maxDur = Math.max(maxDur, audioBuf.duration);
          loadedCount += 1;
          onProgress?.(loadedCount, trackInfos.length);
        } catch {
          if (abort.signal.aborted || myGen !== this.loadGen) return;
          failed.push(info.name || info.id);
        }
      });
    } catch (err) {
      buffers.clear();
      throw err;
    }

    if (myGen !== this.loadGen || abort.signal.aborted) {
      buffers.clear();
      return;
    }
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
    cacheBust: string | number,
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
      if (trackId === "click" && audioBuf.numberOfChannels > 1) {
        audioBuf = downmixToMonoBuffer(ctx, audioBuf);
      }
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
      existing.isSparsePlaceholder = false;
    } else {
      const gainNode = ctx.createGain();
      const pan = this.createPanMatrix(ctx, gainNode, trackId);
      const { inputNode, roomSendGain } = this.wireTrackDspNodes(ctx, trackId, gainNode);
      const meterTap = this.createMeterTap(ctx, gainNode, false);
      existing = { buffer: audioBuf, gainNode, inputNode, roomSendGain, pan, meterTap };
      this.tracks.set(trackId, existing);
    }

    let maxDur = 0;
    let totalBytes = 0;
    for (const tr of this.tracks.values()) {
      maxDur = Math.max(maxDur, tr.buffer.duration);
      totalBytes += estimateBufferBytes(tr.buffer);
    }
    if (this.regenciaOriginalBuffer) {
      totalBytes += estimateBufferBytes(this.regenciaOriginalBuffer);
    }
    this.durationSec = maxDur || audioBuf.duration;
    this.activeBytes = totalBytes;
    if (versionKey !== undefined) {
      this.activeVersionKey = versionKey;
    }
    this.invalidateCache(projectId);
    this.applyAllMixStates();
    this.reconnectRtaTap();

    if (!this.isPlaying) return;
    if (trackId === "regencia" && (this.regenciaSourceMode === "original" || this.regenciaSparseEnabled)) {
      return;
    }

    // Crossfade only this track's source over 5ms without pausing the rest of the band
    const swapAt = Math.max(ctx.currentTime + 0.02, this.startCtxTime);
    const offsetAtSwap = this.startOffsetSec + Math.max(0, swapAt - this.startCtxTime);
    const isAuthTrack = Boolean(existing.source?.onended) || trackId === this.getAuthoritativeTrackId();
    const myPlayGen = this.playbackGen;

    const oldSrc = existing.source;
    const oldFade = existing.fadeGain;
    if (oldSrc) {
      this.retireSourceWithFade(oldSrc, oldFade, swapAt, 0.005);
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
      newFade.connect(existing.inputNode ?? existing.gainNode);
      if (isAuthTrack) {
        newSrc.onended = () => {
          if (myPlayGen !== this.playbackGen || !this.isPlaying || this.loopEnabled) return;
          this.stop();
          this.onPlaybackEnded?.();
        };
      }
      newSrc.start(swapAt, offsetAtSwap);
      existing.source = newSrc;
      existing.fadeGain = newFade;
    }
  }

  async reloadSingleTrack(
    projectId: string,
    trackId: string,
    cacheBust: string | number,
    versionKey?: string
  ): Promise<void> {
    await this.hotSwapTrack(projectId, trackId, cacheBust, versionKey);
  }

  /**
   * Atomically swap all musical stem buffers (e.g. after key transposition completes).
   * Guides (click/regencia/regencia_original) remain untouched. Refuses swap during playback.
   */
  swapMusicalStemsBatch(
    buffers: Map<string, AudioBuffer>,
    versionKey: string,
    semitones: number
  ): boolean {
    if (this.isPlaying) {
      return false;
    }
    this.abortAllHotSwaps();
    const ctx = this.ensureContext();
    let swapped = 0;
    for (const [id, buf] of buffers.entries()) {
      if (isGuideTrack(id)) continue;
      let existing = this.tracks.get(id);
      if (existing) {
        existing.buffer = buf;
      } else {
        const gainNode = ctx.createGain();
        const pan = this.createPanMatrix(ctx, gainNode, id);
        const { inputNode, roomSendGain } = this.wireTrackDspNodes(ctx, id, gainNode);
        const meterTap = this.createMeterTap(ctx, gainNode, false);
        existing = { buffer: buf, gainNode, inputNode, roomSendGain, pan, meterTap };
        this.tracks.set(id, existing);
      }
      swapped += 1;
    }
    if (swapped === 0) return false;
    let maxDur = 0;
    let totalBytes = 0;
    for (const tr of this.tracks.values()) {
      maxDur = Math.max(maxDur, tr.buffer.duration);
      totalBytes += estimateBufferBytes(tr.buffer);
    }
    if (this.regenciaOriginalBuffer) {
      totalBytes += estimateBufferBytes(this.regenciaOriginalBuffer);
    }
    this.durationSec = maxDur;
    this.activeBytes = totalBytes;
    this.activeVersionKey = versionKey;
    this.activeTransposeSemitones = semitones;
    this.invalidateCache(this.activeProjectId ?? undefined);
    this.applyAllMixStates();
    this.reconnectRtaTap();
    return true;
  }

  getActiveTransposeSemitones(): number {
    return this.activeTransposeSemitones;
  }

  stopPreviews(): void {
    const prev = this.activePreviewNodes.splice(0, this.activePreviewNodes.length);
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

  private async resumeContextBounded(ctx: AudioContext, timeoutMs = 1500): Promise<boolean> {
    if (ctx.state === "running") return true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        ctx.resume(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } catch {
      // resume rejected without user gesture
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    return (ctx.state as AudioContextState) === "running";
  }

  async playVoicePreview(wavBytes: ArrayBuffer): Promise<void> {
    this.stopPreviews();
    const ctx = this.ensureContext();
    if (!(await this.resumeContextBounded(ctx))) {
      this.onAudioStateChange?.(ctx.state);
      return;
    }
    const buf = await ctx.decodeAudioData(wavBytes.slice(0));
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(Math.min(1.2, this.regenciaVolumeScale), ctx.currentTime);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(gain);
    gain.connect(this.guideBusGain ?? this.masterGain!);
    const entry = { src, gain };
    src.onended = () => {
      const idx = this.activePreviewNodes.indexOf(entry);
      if (idx >= 0) this.activePreviewNodes.splice(idx, 1);
      try {
        src.disconnect();
        gain.disconnect();
      } catch {
        // ignore
      }
    };
    this.activePreviewNodes.push(entry);
    src.start();
  }

  async playCountInSequencePreview(
    steps: Array<{ phraseKey: string; offsetSec: number; maxDurSec: number }>
  ): Promise<number> {
    this.stopPreviews();
    const ctx = this.ensureContext();
    if (!(await this.resumeContextBounded(ctx))) {
      this.onAudioStateChange?.(ctx.state);
      return 0;
    }
    const now = ctx.currentTime + 0.02;
    let scheduled = 0;
    for (const step of steps) {
      const buf = this.getRegenciaClipBuffer(step.phraseKey);
      if (!buf) continue;
      const playDur = Math.min(buf.duration, step.maxDurSec);
      if (playDur <= 0.005) continue;
      const gain = ctx.createGain();
      const targetGain = Math.min(1.2, 0.95 * this.regenciaVolumeScale);
      const startAt = now + Math.max(0, step.offsetSec);
      gain.gain.setValueAtTime(targetGain, startAt);
      if (step.maxDurSec < buf.duration - 0.002) {
        const fadeSec = Math.min(0.010, playDur * 0.4);
        gain.gain.setValueAtTime(targetGain, Math.max(startAt, startAt + playDur - fadeSec));
        gain.gain.linearRampToValueAtTime(0.0, startAt + playDur);
      }
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(gain);
      gain.connect(this.guideBusGain ?? this.masterGain!);
      const entry = { src, gain };
      src.onended = () => {
        const idx = this.activePreviewNodes.indexOf(entry);
        if (idx >= 0) this.activePreviewNodes.splice(idx, 1);
        try {
          src.disconnect();
          gain.disconnect();
        } catch {
          // ignore
        }
      };
      this.activePreviewNodes.push(entry);
      src.start(startAt, 0, playDur);
      scheduled += 1;
    }
    return scheduled;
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
    if (!enabled) {
      this.loopExiting = false;
      this.loopExitBoundaries = [];
    }
  }

  setSectionLoop(
    enabled: boolean,
    startSec: number,
    endSec: number,
    _barBoundaries?: number[]
  ): void {
    this.setLoop(enabled, startSec, endSec);
    this.loopExiting = false;
    this.loopExitBoundaries = [];
  }

  exitSectionLoopAtBoundary(barBoundaries?: number[]): void {
    if (!this.loopEnabled) return;
    this.loopExiting = true;
    this.loopExitBoundaries = barBoundaries ? [...barBoundaries].sort((a, b) => a - b) : [];
  }

  isSectionLoopExiting(): boolean {
    return this.loopExiting;
  }

  setQueuedJumpListener(cb?: (targetSec: number | null) => void): void {
    this.queuedJumpListener = cb;
  }

  getQueuedJumpTarget(): number | null {
    return this.queuedJump?.targetSec ?? null;
  }

  clearQueuedJump(): void {
    this.queuedJump = null;
    this.queuedJumpListener?.(null);
  }

  queueSectionJump(
    targetSec: number,
    mode: "bar" | "immediate" = "bar",
    barBoundaries?: number[]
  ): number {
    const clampedTarget = Math.max(0, Math.min(this.durationSec, targetSec));
    if (!this.isPlaying || !this.ctx) {
      this.seek(clampedTarget);
      return clampedTarget;
    }
    const nowSongSec = this.getCurrentTime();
    let boundarySec = nowSongSec + 0.025;
    if (mode === "bar" && barBoundaries && barBoundaries.length > 0) {
      const candidates = barBoundaries.filter((b) => b > nowSongSec + LATE_ARM_CUTOFF_SEC);
      if (candidates.length > 0) {
        boundarySec = candidates[0];
        const boundaryCtx = this.startCtxTime + (boundarySec - this.startOffsetSec);
        if (boundaryCtx - this.ctx.currentTime < LATE_ARM_CUTOFF_SEC && candidates.length > 1) {
          boundarySec = candidates[1];
        }
      }
    }
    this.queuedJump = { targetSec: clampedTarget, boundarySec };
    this.queuedJumpListener?.(clampedTarget);
    return boundarySec;
  }

  private performQuantizedSplice(boundaryCtxTime: number, targetOffsetSec: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.isPlaying) return;
    const spliceAt = Math.max(ctx.currentTime + 0.002, boundaryCtxTime);
    const fadeDur = CROSSFADE_SEC;
    const myPlayGen = ++this.playbackGen;

    // Retire outgoing sources with equal-power fade and null oldSrc.onended so natural-end never fires
    for (const tr of this.tracks.values()) {
      const oldSrc = tr.source;
      const oldFade = tr.fadeGain;
      if (oldSrc) {
        oldSrc.onended = null;
        this.outgoingSources.add(oldSrc);
        try {
          if (oldFade) {
            const curVal = Number.isFinite(oldFade.gain.value) ? oldFade.gain.value : 1.0;
            oldFade.gain.cancelScheduledValues(spliceAt);
            oldFade.gain.setValueAtTime(curVal, spliceAt);
            oldFade.gain.linearRampToValueAtTime(0.0, spliceAt + fadeDur);
          }
          oldSrc.onended = () => {
            this.outgoingSources.delete(oldSrc);
            try {
              oldSrc.disconnect();
              oldFade?.disconnect();
            } catch {
              // ignore
            }
          };
          oldSrc.stop(spliceAt + fadeDur + 0.002);
        } catch {
          this.outgoingSources.delete(oldSrc);
        }
        tr.source = undefined;
        tr.fadeGain = undefined;
      }
    }
    this.fadeOutActiveRegenciaClips(spliceAt);

    // Choose authoritative end-of-song track
    const authKey = this.getAuthoritativeTrackId();

    for (const [id, tr] of this.tracks.entries()) {
      if (id === "regencia") {
        if (this.regenciaSourceMode === "original" && this.regenciaOriginalBuffer) {
          if (targetOffsetSec < this.regenciaOriginalBuffer.duration) {
            const src = ctx.createBufferSource();
            src.buffer = this.regenciaOriginalBuffer;
            const fg = ctx.createGain();
            fg.gain.setValueAtTime(0.0, spliceAt);
            fg.gain.linearRampToValueAtTime(1.0, spliceAt + fadeDur);
            src.connect(fg);
            fg.connect(tr.gainNode);
            src.start(spliceAt, targetOffsetSec);
            tr.source = src;
            tr.fadeGain = fg;
          }
          continue;
        }
        if (this.regenciaSparseEnabled) {
          this.scheduleSparseRegenciaFrom(ctx, spliceAt, targetOffsetSec, targetOffsetSec + LOOKAHEAD_SEC);
          continue;
        }
        if (tr.isSparsePlaceholder) {
          continue;
        }
      }
      if (targetOffsetSec < tr.buffer.duration) {
        const src = ctx.createBufferSource();
        src.buffer = tr.buffer;
        const fg = ctx.createGain();
        fg.gain.setValueAtTime(0.0, spliceAt);
        fg.gain.linearRampToValueAtTime(1.0, spliceAt + fadeDur);
        src.connect(fg);
        fg.connect(tr.inputNode ?? tr.gainNode);
        if (id === authKey) {
          src.onended = () => {
            if (myPlayGen !== this.playbackGen || !this.isPlaying || this.loopEnabled) return;
            this.stop();
            this.onPlaybackEnded?.();
          };
        }
        src.start(spliceAt, targetOffsetSec);
        tr.source = src;
        tr.fadeGain = fg;
      }
    }

    this.startCtxTime = spliceAt;
    this.startOffsetSec = targetOffsetSec;
    this.currentTimeSec = targetOffsetSec;
    this.lastSpliceKey = "";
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

  setGuideVolume(vol: number): void {
    const clamped = Math.max(0, Math.min(1.5, Number.isFinite(vol) ? vol : DEFAULT_GUIDE_VOLUME));
    this.guideVolume = clamped;
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(GUIDE_VOLUME_STORAGE_KEY, String(clamped));
      }
    } catch {
      // ignore storage errors
    }
    if (this.guideBusGain && this.ctx) {
      setParamSmooth(this.guideBusGain.gain, clamped, this.ctx, 0.015);
    }
  }

  getGuideVolume(): number {
    return this.guideVolume;
  }

  setSongLoudnessTrimDb(db: number): void {
    const clamped = Math.max(-18, Math.min(12, Number.isFinite(db) ? db : 0));
    this.songLoudnessTrimDb = clamped;
    this.songLoudnessTrimLinear = clamped === 0 ? 1.0 : Math.pow(10, clamped / 20);
    if (this.musicBusGain && this.ctx) {
      setParamSmooth(this.musicBusGain.gain, this.songLoudnessTrimLinear, this.ctx, 0.012);
    }
  }

  getSongLoudnessTrimDb(): number {
    return this.songLoudnessTrimDb;
  }

  private disconnectRtaTap(): void {
    if (this.rtaSourceNode && this.rtaAnalyser) {
      try {
        this.rtaSourceNode.disconnect(this.rtaAnalyser);
      } catch {
        // ignore if already disconnected
      }
    }
    this.rtaSourceNode = null;
  }

  private reconnectRtaTap(): void {
    this.disconnectRtaTap();
    if (!this.rtaTarget || !this.ctx || typeof this.ctx.createAnalyser !== "function") {
      return;
    }
    const sourceNode: AudioNode | null =
      this.rtaTarget === "master"
        ? this.musicGlobalTrimGain
        : (this.tracks.get(this.rtaTarget)?.gainNode ?? null);
    if (!sourceNode) return;

    if (!this.rtaAnalyser) {
      const analyser = this.ctx.createAnalyser();
      analyser.fftSize = RTA_FFT_SIZE;
      analyser.smoothingTimeConstant = 0.68;
      analyser.minDecibels = -96;
      analyser.maxDecibels = -6;
      this.rtaAnalyser = analyser;
    }
    sourceNode.connect(this.rtaAnalyser);
    this.rtaSourceNode = sourceNode;
  }

  attachRta(target: RtaTarget): () => void {
    this.rtaTarget = target;
    this.reconnectRtaTap();
    return () => {
      if (this.rtaTarget === target) {
        this.rtaTarget = null;
        this.disconnectRtaTap();
      }
    };
  }

  readRtaSpectrum(outDb: Float32Array): { active: boolean; sampleRate: number; binCount: number } {
    if (!this.rtaAnalyser || !this.rtaSourceNode || !this.ctx || !this.isPlaying) {
      return { active: false, sampleRate: 0, binCount: 0 };
    }
    const binCount = this.rtaAnalyser.frequencyBinCount;
    if (outDb.length < binCount) {
      return { active: false, sampleRate: 0, binCount: 0 };
    }
    this.rtaAnalyser.getFloatFrequencyData(outDb as Float32Array<ArrayBuffer>);
    return {
      active: true,
      sampleRate: this.ctx.sampleRate || 44100,
      binCount,
    };
  }

  private applyAllMixStates(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const anySolo = Object.values(this.mixStates).some((m) => m.solo);

    // Gain staging parity:
    // - songLoudnessTrimLinear sits on musicBusGain (pre-MasterBusWorklet)
    // - globalTrackTrimLinear sits on musicGlobalTrimGain (post-MasterBusWorklet)
    // - tr.gainNode carries pure fader/mute/solo so per-track thresholds never shift
    if (this.musicBusGain) {
      setParamSmooth(this.musicBusGain.gain, this.songLoudnessTrimLinear, ctx, 0.012);
    }
    if (this.musicGlobalTrimGain) {
      setParamSmooth(this.musicGlobalTrimGain.gain, this.globalTrackTrimLinear, ctx, 0.012);
    }

    for (const [id, tr] of this.tracks.entries()) {
      const st = this.mixStates[id] ?? { volume: 1.0, pan: 0, muted: false, solo: false };
      const audible = !st.muted && (!anySolo || st.solo);
      setParamSmooth(tr.gainNode.gain, audible ? st.volume : 0.0, ctx, 0.012);
      const isMono = !GUIDE_TRACK_IDS.has(id) && Boolean(st.mono);
      const effectivePan = this.stageOutputMode === "stereo" ? st.pan : 0;
      const m = computePanMatrix(effectivePan, isMono);
      setParamSmooth(tr.pan.gainLL.gain, m.ll, ctx, 0.012);
      setParamSmooth(tr.pan.gainRL.gain, m.rl, ctx, 0.012);
      setParamSmooth(tr.pan.gainLR.gain, m.lr, ctx, 0.012);
      setParamSmooth(tr.pan.gainRR.gain, m.rr, ctx, 0.012);
      if (tr.roomSendGain) {
        setParamSmooth(tr.roomSendGain.gain, computeTrackReverbSendLinear(this.trackDspMap[id], id), ctx, 0.012);
      }
    }
  }

  async play(fromSec?: number): Promise<void> {
    if (this.tracks.size === 0 || this.durationSec <= 0.05) return;
    const ctx = this.ensureContext();
    const myPlayGen = ++this.playbackGen;
    await this.awaitDspReady();
    if (myPlayGen !== this.playbackGen || this.ctx !== ctx || this.tracks.size === 0) {
      return;
    }
    if (ctx.state !== "running") {
      const running = await this.resumeContextBounded(ctx);
      if (myPlayGen !== this.playbackGen || this.ctx !== ctx || this.tracks.size === 0) {
        return;
      }
      if (!running) {
        this.onAudioStateChange?.(ctx.state);
        return;
      }
    }
    this.stopSourcesOnly();
    this.resetPanicState(0);
    this.stopPreviews();
    this.applyAllMixStates();

    const offset = Math.max(
      0,
      Math.min(this.durationSec - 0.02, fromSec !== undefined ? fromSec : this.currentTimeSec)
    );

    // Prefer longest non-"regencia" track as authoritative natural-end trigger so hot-swapping
    // regencia never orphans onended; fall back to "regencia" only if it is the sole track.
    const authKey = this.getAuthoritativeTrackId();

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
          this.scheduleSparseRegenciaFrom(ctx, scheduleAt, offset, offset + LOOKAHEAD_SEC);
          continue;
        }
        if (tr.isSparsePlaceholder) {
          continue;
        }
      }
      if (offset >= tr.buffer.duration) {
        continue;
      }
      const src = ctx.createBufferSource();
      src.buffer = tr.buffer;
      const fadeGain = ctx.createGain();
      fadeGain.gain.value = 1.0;
      src.connect(fadeGain);
      fadeGain.connect(tr.inputNode ?? tr.gainNode);
      if (id === authKey) {
        src.onended = () => {
          if (myPlayGen !== this.playbackGen || !this.isPlaying || this.loopEnabled) return;
          this.stop();
          this.onPlaybackEnded?.();
        };
      }
      src.start(scheduleAt, offset);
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
    const wasPanic = this.panicActive;
    this.playbackGen += 1;
    this.currentTimeSec = this.getCurrentTime();
    const now = this.ctx?.currentTime ?? 0;
    this.stopOutgoingSourcesImmediate();
    for (const tr of this.tracks.values()) {
      if (tr.source) {
        this.retireSourceWithFade(tr.source, tr.fadeGain, now, 0.010);
        tr.source = undefined;
        tr.fadeGain = undefined;
      }
    }
    this.stopRegenciaClipNodesImmediate();
    this.resetPanicState(wasPanic ? 0.015 : 0);
    this.isPlaying = false;
    this.stopLoopTicker();
    this.onTimeUpdate?.(this.currentTimeSec, false);
  }

  stop(): void {
    const wasPanic = this.panicActive;
    this.playbackGen += 1;
    const wasPlaying = this.isPlaying;
    const now = this.ctx?.currentTime ?? 0;
    if (wasPlaying && this.ctx) {
      this.stopOutgoingSourcesImmediate();
      for (const tr of this.tracks.values()) {
        if (tr.source) {
          this.retireSourceWithFade(tr.source, tr.fadeGain, now, 0.010);
          tr.source = undefined;
          tr.fadeGain = undefined;
        }
      }
      this.stopRegenciaClipNodesImmediate();
      this.resetPanicState(wasPanic ? 0.015 : 0);
    } else {
      this.stopSourcesOnly();
      this.resetPanicState(0);
    }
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
    if (this.isPlaying && this.ctx) {
      this.performQuantizedSplice(this.ctx.currentTime + 0.005, clamped);
      this.onTimeUpdate?.(clamped, true);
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
    this.stopOutgoingSourcesImmediate();
    this.lastSpliceKey = "";
    for (const tr of this.tracks.values()) {
      if (tr.source) {
        try {
          tr.source.onended = null;
          tr.source.stop();
          tr.source.buffer = null;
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
    this.loopTimerId = setInterval(() => {
      if (!this.isPlaying || !this.ctx) return;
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
        if (this.previewFadeGain) {
          const fadeStart = this.previewEndSec - this.previewTailFadeSec;
          if (this.previewTailFadeSec > 0.01 && t >= fadeStart) {
            const frac = Math.max(0, Math.min(1, (this.previewEndSec - t) / this.previewTailFadeSec));
            const target = Math.cos((1 - frac) * 0.5 * Math.PI);
            setParamSmooth(this.previewFadeGain.gain, target, this.ctx, 0.012);
          } else {
            setParamSmooth(this.previewFadeGain.gain, 1.0, this.ctx, 0.012);
          }
        }
      }

      // 1) Lookahead quantized Section Jump
      if (this.queuedJump) {
        const { targetSec, boundarySec } = this.queuedJump;
        const remaining = boundarySec - t;
        const boundaryCtx = this.startCtxTime + (boundarySec - this.startOffsetSec);
        if (remaining <= LOOKAHEAD_SEC) {
          const spliceKey = `jump:${boundarySec.toFixed(4)}:${targetSec.toFixed(4)}`;
          if (this.lastSpliceKey !== spliceKey) {
            this.lastSpliceKey = spliceKey;
            this.queuedJump = null;
            this.queuedJumpListener?.(null);
            if (boundaryCtx - this.ctx.currentTime < LATE_ARM_CUTOFF_SEC && t > boundarySec + 0.05) {
              this.performQuantizedSplice(this.ctx.currentTime + 0.005, targetSec);
            } else {
              this.performQuantizedSplice(boundaryCtx, targetSec);
            }
            this.onTimeUpdate?.(targetSec, true);
            return;
          }
        }
      }

      // 2) Lookahead Section Loop / Vamp exit check
      if (this.loopEnabled && this.loopEndSec > this.loopStartSec) {
        if (this.loopExiting) {
          const exitTarget = this.loopExitBoundaries.find((b) => b >= t - 0.005) ?? this.loopEndSec;
          if (t >= exitTarget - 0.01) {
            this.loopEnabled = false;
            this.loopExiting = false;
            this.loopExitBoundaries = [];
          }
        } else {
          const remainingToLoopEnd = this.loopEndSec - t;
          if (remainingToLoopEnd <= LOOKAHEAD_SEC && remainingToLoopEnd >= -0.05) {
            const spliceKey = `loop:${this.loopEndSec.toFixed(4)}:${this.loopStartSec.toFixed(4)}`;
            if (this.lastSpliceKey !== spliceKey) {
              this.lastSpliceKey = spliceKey;
              const boundaryCtx = this.startCtxTime + (this.loopEndSec - this.startOffsetSec);
              this.performQuantizedSplice(Math.max(this.ctx.currentTime + 0.002, boundaryCtx), this.loopStartSec);
              this.onTimeUpdate?.(this.loopStartSec, true);
              return;
            }
          }
        }
      }

      // 3) Lookahead sparse Regência scheduling inside [anchorOffset, anchorOffset + LOOKAHEAD_SEC]
      if (this.regenciaSparseEnabled && this.regenciaSourceMode !== "original") {
        const anchorCtx = Math.max(this.ctx.currentTime, this.startCtxTime);
        const anchorOffset = this.startOffsetSec + Math.max(0, anchorCtx - this.startCtxTime);
        this.scheduleSparseRegenciaFrom(this.ctx, anchorCtx, anchorOffset, anchorOffset + LOOKAHEAD_SEC);
      }

      if (t >= this.durationSec - 0.02 && !this.loopEnabled) {
        this.stop();
        this.onPlaybackEnded?.();
        return;
      }
      this.currentTimeSec = t;
      this.onTimeUpdate?.(t, true);
    }, SCHEDULER_INTERVAL_MS);
  }

  private stopLoopTicker(): void {
    if (this.loopTimerId !== null) {
      clearInterval(this.loopTimerId);
      this.loopTimerId = null;
    }
  }

  dispose(): void {
    this.invalidateCache();
    this.loadAbort?.abort();
    this.resetPanicState();
    this.stopPreviews();
    this.stop();
    this.stopMeterLoop();
    this.cancelDspCoalescers();
    this.disposeActiveTracks();
    this.disposeMeterTap(this.masterMeterTap);
    this.masterMeterTap = null;
    for (const worklet of [this.dspMasterNode, this.guideDelayNode, ...this.dspStripPool.values()]) {
      if (worklet) {
        try {
          worklet.port.postMessage({ type: "dispose" });
          worklet.port.onmessage = null;
        } catch {
          // ignore
        }
      }
    }
    for (const node of [
      this.musicBusGain,
      this.musicGlobalTrimGain,
      this.musicPanicGain,
      this.masterGain,
      this.previewFadeGain,
      this.guideBusGain,
      this.guidePanicGain,
      this.dspMasterNode,
      this.guideDelayNode,
      this.sharedRoomInput,
      this.sharedRoomConvolver,
      this.silentSinkGain,
      ...this.dspStripPool.values(),
      ...(this.stageRouter
        ? [
            this.stageRouter.mSplit,
            this.stageRouter.mLL,
            this.stageRouter.mRL,
            this.stageRouter.mLR,
            this.stageRouter.mRR,
            this.stageRouter.gSplit,
            this.stageRouter.gLL,
            this.stageRouter.gRL,
            this.stageRouter.gLR,
            this.stageRouter.gRR,
            this.stageRouter.merger,
          ]
        : []),
    ]) {
      if (node) {
        try {
          node.disconnect();
        } catch {
          // ignore
        }
      }
    }
    this.musicBusGain = null;
    this.musicGlobalTrimGain = null;
    this.musicPanicGain = null;
    this.masterGain = null;
    this.previewFadeGain = null;
    this.guideBusGain = null;
    this.guidePanicGain = null;
    this.stageRouter = null;
    this.dspMasterNode = null;
    this.guideDelayNode = null;
    this.sharedRoomInput = null;
    this.sharedRoomConvolver = null;
    this.dspStripPool.clear();
    this.dspReady = false;
    this.dspInitPromise = null;
    this.silentSinkGain = null;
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
    this.disconnectRtaTap();
    this.rtaTarget = null;
    if (this.rtaAnalyser) {
      try {
        this.rtaAnalyser.disconnect();
      } catch {
        // ignore
      }
      this.rtaAnalyser = null;
    }
    if (
      this.deviceChangeHandler &&
      typeof navigator !== "undefined" &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.removeEventListener === "function"
    ) {
      navigator.mediaDevices.removeEventListener("devicechange", this.deviceChangeHandler);
      this.deviceChangeHandler = null;
    }
    if (this.ctx) {
      const sinkCtx = this.ctx as SinkableAudioContext;
      if (this.sinkChangeHandler && typeof sinkCtx.removeEventListener === "function") {
        sinkCtx.removeEventListener("sinkchange", this.sinkChangeHandler);
        this.sinkChangeHandler = null;
      }
      this.ctx.onstatechange = null;
      void this.ctx.close();
      this.ctx = null;
    }
  }
}
