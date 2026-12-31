import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computePanMatrix, linearToDb, MultitrackAudioEngine } from "../MultitrackAudioEngine";
import type { StemTrackInfo, TrackMixState } from "../../types";

class FakeParam {
  value = 1;
  setValueAtTime = vi.fn((v: number) => {
    this.value = v;
  });
  linearRampToValueAtTime = vi.fn((v: number) => {
    this.value = v;
  });
  setTargetAtTime = vi.fn((v: number) => {
    this.value = v;
  });
  cancelScheduledValues = vi.fn();
}

class FakeGainNode {
  gain = new FakeParam();
  channelCount = 2;
  channelCountMode = "max";
  channelInterpretation = "speakers";
  connect = vi.fn();
  disconnect = vi.fn();
}

const createdGains: FakeGainNode[] = [];

class FakePannerNode {
  pan = new FakeParam();
  connect = vi.fn();
  disconnect = vi.fn();
}

class FakeSourceNode {
  buffer: AudioBuffer | null = null;
  onended: (() => void) | null = null;
  connect = vi.fn();
  disconnect = vi.fn();
  start = vi.fn();
  stop = vi.fn();
}

const createdSources: FakeSourceNode[] = [];

class FakeMatrixNode {
  connect = vi.fn();
  disconnect = vi.fn();
}

class FakeAudioContext {
  currentTime = 1.0;
  state: AudioContextState = "running";
  destination = {};
  onstatechange: (() => void) | null = null;
  createGain = () => {
    const g = new FakeGainNode();
    createdGains.push(g);
    return g;
  };
  createStereoPanner = () => new FakePannerNode();
  createChannelSplitter = () => new FakeMatrixNode();
  createChannelMerger = () => new FakeMatrixNode();
  createBufferSource = () => {
    const s = new FakeSourceNode();
    createdSources.push(s);
    return s;
  };
  decodeAudioData = vi.fn(async () => ({
    duration: 30,
    numberOfChannels: 2,
    length: 30 * 44100,
  }));
  resume = vi.fn(async () => {});
  close = vi.fn(async () => {});
}

describe("MultitrackAudioEngine hotSwapTrack & authKey", () => {
  beforeEach(() => {
    createdSources.length = 0;
    createdGains.length = 0;
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        arrayBuffer: async () => new ArrayBuffer(16),
      }))
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("hot-swaps regencia during playback without pausing drums and avoids regencia as authKey", async () => {
    const endedCb = vi.fn();
    const engine = new MultitrackAudioEngine(undefined, endedCb);

    const tracks: StemTrackInfo[] = [
      { id: "drums", name: "Bateria", category: "stem", color: "#fff", filename: "drums.wav", duration_sec: 30, default_volume: 1, default_pan: 0, muted: false, solo: false, peaks: [] },
      { id: "regencia", name: "Regência", category: "guide", color: "#0ff", filename: "regencia.wav", duration_sec: 30, default_volume: 1, default_pan: 0, muted: false, solo: false, peaks: [] },
    ];
    const mix: Record<string, TrackMixState> = {
      drums: { volume: 1, pan: 0, muted: false, solo: false },
      regencia: { volume: 1, pan: 0, muted: false, solo: false },
    };

    await engine.loadProjectTracks("p1", tracks, mix, 1, undefined, "v1");
    await engine.play(0);

    expect(createdSources.length).toBe(2);
    const drumsSrc = createdSources[0];
    const regSrc = createdSources[1];
    // authKey MUST be attached to drums, NOT regencia
    expect(drumsSrc.onended).toBeTypeOf("function");
    expect(regSrc.onended).toBeNull();

    await engine.hotSwapTrack("p1", "regencia", 2, "v2");

    // Band playback MUST stay running and drums source MUST NOT be stopped
    expect(engine.getPlaying()).toBe(true);
    expect(drumsSrc.stop).not.toHaveBeenCalled();
    // Old regencia source stopped cleanly after 5ms crossfade; new source started
    expect(regSrc.stop).toHaveBeenCalledTimes(1);
    expect(createdSources.length).toBe(3);
  });

  it("ignores stale hotSwapTrack completion after project switch", async () => {
    const engine = new MultitrackAudioEngine();
    const tracks: StemTrackInfo[] = [
      { id: "drums", name: "Bateria", category: "stem", color: "#fff", filename: "drums.wav", duration_sec: 30, default_volume: 1, default_pan: 0, muted: false, solo: false, peaks: [] },
      { id: "regencia", name: "Regência", category: "guide", color: "#0ff", filename: "regencia.wav", duration_sec: 30, default_volume: 1, default_pan: 0, muted: false, solo: false, peaks: [] },
    ];
    const mix: Record<string, TrackMixState> = {
      drums: { volume: 1, pan: 0, muted: false, solo: false },
      regencia: { volume: 1, pan: 0, muted: false, solo: false },
    };
    await engine.loadProjectTracks("p1", tracks, mix, 1, undefined, "v1");

    let resolveSwap!: (res: { ok: boolean; arrayBuffer: () => Promise<ArrayBuffer> }) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise((r) => {
            resolveSwap = r;
          })
      )
    );

    const swapPromise = engine.hotSwapTrack("p1", "regencia", 2, "v2");

    // Switch to project p2 while p1 swap is in flight
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(16) }))
    );
    await engine.loadProjectTracks("p2", tracks, mix, 3, undefined, "v1");

    resolveSwap({ ok: true, arrayBuffer: async () => new ArrayBuffer(16) });
    await swapPromise;

    expect(engine.getPlaying()).toBe(false);
    expect(createdSources.length).toBe(0);
  });

  it("computePanMatrix preserves unity (0 dB) on dual-mono hard pan without +6 dB boost", () => {
    // Dual-mono input: L = 1, R = 1
    const hardLeft = computePanMatrix(-1);
    expect(hardLeft.ll + hardLeft.rl).toBeCloseTo(1.0, 6);
    expect(hardLeft.lr + hardLeft.rr).toBeCloseTo(0.0, 6);

    const center = computePanMatrix(0);
    expect(center).toEqual({ ll: 1, rl: 0, lr: 0, rr: 1 });

    const hardRight = computePanMatrix(1);
    expect(hardRight.ll + hardRight.rl).toBeCloseTo(0.0, 6);
    expect(hardRight.lr + hardRight.rr).toBeCloseTo(1.0, 6);

    // Mono folding preserves 0 dB unity across pan positions
    expect(computePanMatrix(0, true)).toEqual({ ll: 0.5, rl: 0.5, lr: 0.5, rr: 0.5 });
    expect(computePanMatrix(-1, true)).toEqual({ ll: 0.5, rl: 0.5, lr: 0, rr: 0 });
    expect(computePanMatrix(1, true)).toEqual({ ll: 0, rl: 0, lr: 0.5, rr: 0.5 });
  });

  it("forces explicit 2-channel stereo upmix on track gainNodes and manages meter loop lifecycle", async () => {
    const engine = new MultitrackAudioEngine();
    const tracks: StemTrackInfo[] = [
      { id: "music", name: "Música", category: "stem", color: "#fff", filename: "music.wav", duration_sec: 10, default_volume: 1, default_pan: 0, muted: false, solo: false, peaks: [] },
    ];
    const mix: Record<string, TrackMixState> = {
      music: { volume: 1, pan: 0, muted: false, solo: false },
    };

    expect(linearToDb(0)).toBe(-60);
    expect(linearToDb(1)).toBeCloseTo(0, 4);
    expect(linearToDb(0.5)).toBeCloseTo(-6.0206, 2);

    await engine.loadProjectTracks("p_mono", tracks, mix, 1, undefined, "v1");
    expect(
      createdGains.some(
        (g) => g.channelCount === 2 && g.channelCountMode === "explicit" && g.channelInterpretation === "speakers"
      )
    ).toBe(true);

    const readings: number[] = [];
    const unsub = engine.subscribeMeter("music", (r) => readings.push(r.dbL));
    expect(readings.length).toBeGreaterThanOrEqual(1);
    expect(engine.isMeterLoopActive()).toBe(false);

    engine.clearMeterClip("music");
    unsub();
    engine.dispose();
    expect(engine.isMeterLoopActive()).toBe(false);
  });

  it("schedules sparse Regência clips with mid-clip seek and live reschedule without stopping drums", async () => {
    const engine = new MultitrackAudioEngine();
    const tracks: StemTrackInfo[] = [
      { id: "drums", name: "Bateria", category: "stem", color: "#fff", filename: "drums.wav", duration_sec: 30, default_volume: 1, default_pan: 0, muted: false, solo: false, peaks: [] },
      { id: "regencia", name: "Regência", category: "guide", color: "#0ff", filename: "regencia.wav", duration_sec: 30, default_volume: 1, default_pan: 0, muted: false, solo: false, peaks: [] },
    ];
    const mix: Record<string, TrackMixState> = {
      drums: { volume: 1, pan: 0, muted: false, solo: false },
      regencia: { volume: 1, pan: 0, muted: false, solo: false },
    };

    await engine.loadProjectTracks("p_sparse", tracks, mix, 1, undefined, "v1");
    engine.setRegenciaClipBuffer("+10%|refrão", { duration: 1.0, numberOfChannels: 1, length: 44100 } as AudioBuffer);
    engine.setRegenciaSchedule(
      [{ phrase_key: "+10%|refrão", text: "Refrão", rate: "+10%", start_sec: 4.5, max_duration_sec: 5.0, gain: 1.0 }],
      0.9,
      true
    );

    // Seek mid-clip (5.0 is inside [4.5, 5.5])
    await engine.play(5.0);
    expect(createdSources.length).toBe(2); // 1 drums + 1 sparse clip (no monolithic regencia buffer)
    const drumsSrc = createdSources[0];
    const firstClipSrc = createdSources[1];
    expect(firstClipSrc.start).toHaveBeenCalledWith(expect.any(Number), 0.5, 0.5);

    // Live reschedule moves clip to 8.0s — drums MUST keep running undisturbed,
    // old active clip stops once, and 8.0s is NOT eagerly scheduled outside lookahead
    engine.setRegenciaSchedule(
      [{ phrase_key: "+10%|refrão", text: "Refrão", rate: "+10%", start_sec: 8.0, max_duration_sec: 5.0, gain: 1.0 }],
      0.9,
      true
    );
    expect(drumsSrc.stop).not.toHaveBeenCalled();
    expect(firstClipSrc.stop).toHaveBeenCalledTimes(1);
    expect(createdSources.length).toBe(2);

    // Moving a clip into the active lookahead window (5.08s) schedules it immediately
    engine.setRegenciaSchedule(
      [{ phrase_key: "+10%|refrão", text: "Refrão", rate: "+10%", start_sec: 5.08, max_duration_sec: 5.0, gain: 1.0 }],
      0.9,
      true
    );
    expect(drumsSrc.stop).not.toHaveBeenCalled();
    expect(createdSources.length).toBe(3);
    engine.dispose();
  });

  it("reattaches authoritative onended on authKey swap, guards regencia in sparse/original modes, downmixes click, and aborts hot-swaps on batch swap", async () => {
    const endedCb = vi.fn();
    const engine = new MultitrackAudioEngine(undefined, endedCb);
    const tracks: StemTrackInfo[] = [
      { id: "drums", name: "Bateria", category: "stem", color: "#fff", filename: "drums.wav", duration_sec: 30, default_volume: 1, default_pan: 0, muted: false, solo: false, peaks: [] },
      { id: "click", name: "Click", category: "guide", color: "#ff0", filename: "click.wav", duration_sec: 30, default_volume: 1, default_pan: 0, muted: false, solo: false, peaks: [] },
      { id: "regencia", name: "Regência", category: "guide", color: "#0ff", filename: "regencia.wav", duration_sec: 30, default_volume: 1, default_pan: 0, muted: false, solo: false, peaks: [] },
    ];
    const mix: Record<string, TrackMixState> = {
      drums: { volume: 1, pan: 0, muted: false, solo: false },
      click: { volume: 1, pan: 0, muted: false, solo: false },
      regencia: { volume: 1, pan: 0, muted: false, solo: false },
    };

    class StereoFakeAudioContext extends FakeAudioContext {
      createBuffer = (channels: number, length: number, sr: number) => {
        const data = Array.from({ length: channels }, () => new Float32Array(length));
        return {
          numberOfChannels: channels,
          length,
          sampleRate: sr,
          duration: length / sr,
          getChannelData: (c: number) => data[c],
        };
      };
      override decodeAudioData = vi.fn(async () => {
        const ch0 = new Float32Array(100).fill(0.4);
        const ch1 = new Float32Array(100).fill(0.8);
        return {
          duration: 30,
          numberOfChannels: 2,
          length: 100,
          sampleRate: 44100,
          getChannelData: (c: number) => (c === 0 ? ch0 : ch1),
        };
      });
    }
    vi.stubGlobal("AudioContext", StereoFakeAudioContext);

    try {
      await engine.loadProjectTracks("p_auth", tracks, mix, 1, undefined, "v1");
      await engine.play(0);

      // 1) Hot-swap authKey ("drums"): newSrc MUST inherit onended and trigger onPlaybackEnded
      const beforeDrumsSwap = createdSources.length;
      await engine.hotSwapTrack("p_auth", "drums", 2, "v2");
      const newDrumsSrc = createdSources[beforeDrumsSwap];
      expect(newDrumsSrc.onended).toBeTypeOf("function");

      // 2) Hot-swap "click": downmixed to 1ch mono buffer
      await engine.hotSwapTrack("p_auth", "click", 3, "v3");
      const internalTracks = (engine as unknown as { tracks: Map<string, { buffer: AudioBuffer }> }).tracks;
      expect(internalTracks.get("click")!.buffer.numberOfChannels).toBe(1);

      // 3) Hot-swap "regencia" while sparse enabled: MUST NOT spawn overlapping monolithic source
      engine.setRegenciaSchedule([], 1.0, true);
      const sourcesBeforeRegSwap = createdSources.length;
      await engine.hotSwapTrack("p_auth", "regencia", 4, "v4");
      expect(createdSources.length).toBe(sourcesBeforeRegSwap);

      // Verify newDrumsSrc.onended still fires end-of-song cleanly
      newDrumsSrc.onended?.();
      expect(endedCb).toHaveBeenCalledTimes(1);

      // 4) swapMusicalStemsBatch aborts an in-flight hotSwapTrack so stale audio cannot overwrite
      let resolveStale!: (res: { ok: boolean; arrayBuffer: () => Promise<ArrayBuffer> }) => void;
      vi.stubGlobal(
        "fetch",
        vi.fn(
          () =>
            new Promise((r) => {
              resolveStale = r;
            })
        )
      );
      const staleSwap = engine.hotSwapTrack("p_auth", "drums", 5, "v5");
      const transposedBuf = {
        duration: 30,
        numberOfChannels: 2,
        length: 100,
        sampleRate: 44100,
      } as AudioBuffer;
      expect(engine.swapMusicalStemsBatch(new Map([["drums", transposedBuf]]), "v6", 2)).toBe(true);
      resolveStale({ ok: true, arrayBuffer: async () => new ArrayBuffer(16) });
      await staleSwap;
      expect(internalTracks.get("drums")!.buffer).toBe(transposedBuf);
    } finally {
      engine.dispose();
    }
  });
});
