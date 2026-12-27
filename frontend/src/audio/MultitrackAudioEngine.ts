import type { StemTrackInfo, TrackMixState } from "../types";
import { trackWavUrl } from "../api";

interface LoadedTrack {
  buffer: AudioBuffer;
  gainNode: GainNode;
  panNode: StereoPannerNode;
  source?: AudioBufferSourceNode;
}

/**
 * Sample-accurate Web Audio API multitrack playback engine for MaestroVS.
 * Synchronizes Click, Regência, and all 6 quantized Stems with instant Solo/Mute/Gain/Pan,
 * loop-region playback, and 60fps playhead tracking.
 */
export class MultitrackAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private tracks: Map<string, LoadedTrack> = new Map();
  private mixStates: Record<string, TrackMixState> = {};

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

  constructor(onTimeUpdate?: (timeSec: number, playing: boolean) => void) {
    this.onTimeUpdate = onTimeUpdate;
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: "interactive" });
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.masterVolume;
      this.masterGain.connect(this.ctx.destination);
    }
    return this.ctx;
  }

  async loadProjectTracks(
    projectId: string,
    trackInfos: StemTrackInfo[],
    mixStates: Record<string, TrackMixState>,
    cacheBust: number,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<void> {
    this.stop();
    const ctx = this.ensureContext();
    this.mixStates = { ...mixStates };

    // Disconnect & drop old AudioBuffer references before decoding new ones
    for (const tr of this.tracks.values()) {
      try {
        tr.gainNode.disconnect();
        tr.panNode.disconnect();
        if (tr.source) {
          tr.source.buffer = null;
          tr.source.disconnect();
        }
      } catch {
        // ignore
      }
    }
    this.tracks.clear();

    let loadedCount = 0;
    let maxDur = 0;

    await Promise.all(
      trackInfos.map(async (info) => {
        const res = await fetch(trackWavUrl(projectId, info.id, cacheBust));
        if (!res.ok) return;
        const arrBuf = await res.arrayBuffer();
        const audioBuf = await ctx.decodeAudioData(arrBuf);
        maxDur = Math.max(maxDur, audioBuf.duration);

        const gainNode = ctx.createGain();
        const panNode = ctx.createStereoPanner();
        gainNode.connect(panNode);
        panNode.connect(this.masterGain!);

        this.tracks.set(info.id, { buffer: audioBuf, gainNode, panNode });
        loadedCount += 1;
        onProgress?.(loadedCount, trackInfos.length);
      })
    );

    this.durationSec = maxDur;
    this.applyAllMixStates();
  }

  async reloadSingleTrack(projectId: string, trackId: string, cacheBust: number): Promise<void> {
    const wasPlaying = this.isPlaying;
    const pos = this.getCurrentTime();
    if (wasPlaying) this.pause();

    const ctx = this.ensureContext();
    const res = await fetch(trackWavUrl(projectId, trackId, cacheBust));
    if (!res.ok) return;
    const arrBuf = await res.arrayBuffer();
    const audioBuf = await ctx.decodeAudioData(arrBuf);

    const existing = this.tracks.get(trackId);
    if (existing) {
      existing.buffer = audioBuf;
    } else {
      const gainNode = ctx.createGain();
      const panNode = ctx.createStereoPanner();
      gainNode.connect(panNode);
      panNode.connect(this.masterGain!);
      this.tracks.set(trackId, { buffer: audioBuf, gainNode, panNode });
    }
    let maxDur = 0;
    for (const tr of this.tracks.values()) {
      maxDur = Math.max(maxDur, tr.buffer.duration);
    }
    this.durationSec = maxDur || audioBuf.duration;
    this.applyAllMixStates();
    if (wasPlaying) this.play(Math.min(pos, this.durationSec));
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
      this.masterGain.gain.setTargetAtTime(vol, this.ctx.currentTime, 0.015);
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
    const now = ctx.currentTime;

    for (const [id, tr] of this.tracks.entries()) {
      const st = this.mixStates[id] ?? { volume: 0.85, pan: 0, muted: false, solo: false };
      const audible = !st.muted && (!anySolo || st.solo);
      tr.gainNode.gain.setTargetAtTime(audible ? st.volume : 0.0, now, 0.012);
      tr.panNode.pan.setTargetAtTime(Math.max(-1, Math.min(1, st.pan)), now, 0.012);
    }
  }

  async play(fromSec?: number): Promise<void> {
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") {
      await ctx.resume();
    }
    this.stopSourcesOnly();

    const offset = Math.max(
      0,
      Math.min(this.durationSec - 0.02, fromSec !== undefined ? fromSec : this.currentTimeSec)
    );

    const scheduleAt = ctx.currentTime + 0.025;
    for (const tr of this.tracks.values()) {
      const src = ctx.createBufferSource();
      src.buffer = tr.buffer;
      src.connect(tr.gainNode);
      if (offset < tr.buffer.duration) {
        src.start(scheduleAt, offset);
      }
      tr.source = src;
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
    this.currentTimeSec = this.getCurrentTime();
    this.stopSourcesOnly();
    this.isPlaying = false;
    this.stopLoopTicker();
    this.onTimeUpdate?.(this.currentTimeSec, false);
  }

  stop(): void {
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
          tr.source.stop();
          tr.source.disconnect();
        } catch {
          // already stopped
        }
        tr.source = undefined;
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
      if (t >= this.durationSec - 0.03) {
        this.stop();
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
    this.stop();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }
}
