import type { StemTrackInfo, TrackMixState } from "../types";
import { trackWavUrl } from "../api";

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
  private tracks: Map<string, LoadedTrack> = new Map();
  private mixStates: Record<string, TrackMixState> = {};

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
      this.masterGain.connect(this.ctx.destination);
    }
    return this.ctx;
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

  private disposeActiveTracks(): void {
    this.abortAllHotSwaps();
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
      this.tracks.set(id, { buffer: audioBuf, gainNode, pan });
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
      existing = { buffer: audioBuf, gainNode, pan };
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

  setLoop(enabled: boolean, startSec: number, endSec: number): void {
    this.loopEnabled = enabled;
    this.loopStartSec = Math.max(0, startSec);
    this.loopEndSec = Math.max(this.loopStartSec + 0.5, endSec);
  }

  private applyAllMixStates(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const anySolo = Object.values(this.mixStates).some((m) => m.solo);

    for (const [id, tr] of this.tracks.entries()) {
      const st = this.mixStates[id] ?? { volume: 0.85, pan: 0, muted: false, solo: false };
      const audible = !st.muted && (!anySolo || st.solo);
      setParamSmooth(tr.gainNode.gain, audible ? st.volume : 0.0, ctx, 0.012);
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
    this.disposeActiveTracks();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }
}
