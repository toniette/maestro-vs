import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MultitrackAudioEngine } from "../MultitrackAudioEngine";
import type { StemTrackInfo } from "../../types";

interface ScheduledOp {
  type: "set" | "linear" | "exp" | "target" | "cancel";
  value?: number;
  time: number;
}

class MockAudioParam {
  value: number;
  ops: ScheduledOp[] = [];
  constructor(initial = 0) {
    this.value = initial;
  }
  cancelScheduledValues(t: number) {
    this.ops.push({ type: "cancel", time: t });
  }
  setValueAtTime(v: number, t: number) {
    this.value = v;
    this.ops.push({ type: "set", value: v, time: t });
  }
  linearRampToValueAtTime(v: number, t: number) {
    this.value = v;
    this.ops.push({ type: "linear", value: v, time: t });
  }
  exponentialRampToValueAtTime(v: number, t: number) {
    if (v <= 0) throw new RangeError("exponentialRampToValueAtTime cannot target <= 0");
    this.value = v;
    this.ops.push({ type: "exp", value: v, time: t });
  }
  setTargetAtTime(v: number, t: number) {
    this.value = v;
    this.ops.push({ type: "target", value: v, time: t });
  }
}

class MockNode {
  connections: Array<{ target: MockNode; output?: number; input?: number }> = [];
  disconnected = false;
  connect(target: MockNode, output?: number, input?: number) {
    this.connections.push({ target, output, input });
    return target;
  }
  disconnect() {
    this.disconnected = true;
    this.connections = [];
  }
}

class MockGainNode extends MockNode {
  gain = new MockAudioParam(1);
  channelCount = 2;
  channelCountMode = "max";
  channelInterpretation = "speakers";
}

class MockCompressorNode extends MockNode {
  threshold = new MockAudioParam(-24);
  knee = new MockAudioParam(30);
  ratio = new MockAudioParam(12);
  attack = new MockAudioParam(0.003);
  release = new MockAudioParam(0.25);
}

class MockBufferSourceNode extends MockNode {
  buffer: MockAudioBuffer | null = null;
  onended: (() => void) | null = null;
  startedAt: number | null = null;
  stoppedAt: number | null = null;
  start(when = 0) {
    this.startedAt = when;
  }
  stop(when?: number) {
    this.stoppedAt = when ?? 0;
  }
}

class MockAudioBuffer {
  numberOfChannels: number;
  length: number;
  sampleRate: number;
  duration: number;
  private channels: Float32Array[];

  constructor(numberOfChannels: number, length: number, sampleRate = 44100) {
    this.numberOfChannels = numberOfChannels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this.channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }

  getChannelData(c: number): Float32Array {
    return this.channels[c];
  }
}

let lastCtx: MockAudioContext | null = null;
let decodeQueue: MockAudioBuffer[] = [];
let shouldFailDecode = false;

class MockAudioContext {
  state: AudioContextState = "running";
  currentTime = 0;
  destination = new MockNode();
  onstatechange: (() => void) | null = null;
  compressors: MockCompressorNode[] = [];
  sources: MockBufferSourceNode[] = [];
  gains: MockGainNode[] = [];
  closed = false;

  constructor() {
    lastCtx = this;
  }

  createGain() {
    const g = new MockGainNode();
    this.gains.push(g);
    return g;
  }
  createDynamicsCompressor() {
    const c = new MockCompressorNode();
    this.compressors.push(c);
    return c;
  }
  createChannelSplitter() {
    return new MockNode();
  }
  createChannelMerger() {
    return new MockNode();
  }
  createAnalyser() {
    const n = new MockNode() as MockNode & {
      fftSize: number;
      frequencyBinCount: number;
      smoothingTimeConstant: number;
      minDecibels: number;
      maxDecibels: number;
      getFloatTimeDomainData: (b: Float32Array) => void;
      getFloatFrequencyData: (b: Float32Array) => void;
    };
    n.fftSize = 256;
    Object.defineProperty(n, "frequencyBinCount", {
      get: () => n.fftSize / 2,
    });
    n.smoothingTimeConstant = 0.8;
    n.minDecibels = -100;
    n.maxDecibels = -30;
    n.getFloatTimeDomainData = () => {};
    n.getFloatFrequencyData = (b: Float32Array) => {
      b.fill(-36);
    };
    return n;
  }
  createBuffer(channels: number, length: number, sampleRate: number) {
    return new MockAudioBuffer(channels, length, sampleRate);
  }
  createBufferSource() {
    const s = new MockBufferSourceNode();
    this.sources.push(s);
    return s;
  }
  async decodeAudioData() {
    if (shouldFailDecode) throw new Error("decode failed");
    return decodeQueue.shift() ?? new MockAudioBuffer(2, 44100 * 2, 44100);
  }
  async resume() {
    this.state = "running";
  }
  async close() {
    this.closed = true;
    this.state = "closed";
  }
}

function makeTrack(id: string): StemTrackInfo {
  return {
    id,
    name: id,
    filename: `${id}.wav`,
    category: id === "click" || id === "regencia" ? "guide" : "stem",
    color: "#ffffff",
    default_volume: 1.0,
    default_pan: 0.0,
    muted: false,
    solo: false,
    duration_sec: 2.0,
    peaks: [],
  };
}

describe("MultitrackAudioEngine live safety & memory hygiene", () => {
  const origAudioContext = globalThis.AudioContext;
  const origFetch = globalThis.fetch;
  const origRAF = globalThis.requestAnimationFrame;
  const origCAF = globalThis.cancelAnimationFrame;
  const origLocalStorage = globalThis.localStorage;
  const origWindow = globalThis.window;

  beforeEach(() => {
    vi.useFakeTimers();
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => store.clear(),
    } as unknown as Storage;
    Object.defineProperty(globalThis, "localStorage", { value: fakeStorage, configurable: true });
    if (typeof globalThis.window === "undefined") {
      Object.defineProperty(globalThis, "window", { value: globalThis, configurable: true });
    }
    decodeQueue = [];
    shouldFailDecode = false;
    lastCtx = null;
    globalThis.AudioContext = MockAudioContext as unknown as typeof AudioContext;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
      setTimeout(() => cb(performance.now()), 16) as unknown as number) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as typeof cancelAnimationFrame;
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(16),
    })) as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.AudioContext = origAudioContext;
    globalThis.fetch = origFetch;
    globalThis.requestAnimationFrame = origRAF;
    globalThis.cancelAnimationFrame = origCAF;
    Object.defineProperty(globalThis, "localStorage", { value: origLocalStorage, configurable: true });
    if (origWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    }
  });

  it("isolates guide bus with independent safety limiter and default guideVolume 0.501 (-6 dB)", async () => {
    const engine = new MultitrackAudioEngine();
    expect(engine.getGuideVolume()).toBeCloseTo(0.501, 3);

    await engine.loadProjectTracks(
      "vs_1",
      [makeTrack("click"), makeTrack("drums")],
      {
        click: { volume: 1.0, pan: -1, muted: false, solo: false },
        drums: { volume: 1.0, pan: 1, muted: false, solo: false },
      },
      "v1",
      undefined,
      "v1"
    );

    expect(lastCtx).not.toBeNull();
    // Phase 2 removes Chromium DynamicsCompressorNode safety limiters (6 ms lookahead)
    // and routes both buses into StageOutputRouter -> ctx.destination
    expect(lastCtx!.compressors.length).toBe(0);

    // Changing masterVolume, globalTrackTrimDb, and songLoudnessTrimDb must NOT affect either
    // guide track gainNode or musical track gainNode (gain staging moved to musicBusGain / musicGlobalTrimGain)
    const internal = engine as unknown as {
      tracks: Map<string, { gainNode: MockGainNode }>;
      musicBusGain: MockGainNode;
      musicGlobalTrimGain: MockGainNode;
    };
    const clickGain = internal.tracks.get("click")!.gainNode;
    const drumsGain = internal.tracks.get("drums")!.gainNode;

    engine.setMasterVolume(0.1);
    engine.setGlobalTrackTrimDb(-12);
    engine.setSongLoudnessTrimDb(-6);

    expect(clickGain.gain.value).toBeCloseTo(1.0, 4);
    expect(drumsGain.gain.value).toBeCloseTo(1.0, 4);
    expect(internal.musicBusGain.gain.value).toBeCloseTo(Math.pow(10, -6 / 20), 4);
    expect(internal.musicGlobalTrimGain.gain.value).toBeCloseTo(Math.pow(10, -12 / 20), 4);

    engine.setSongLoudnessTrimDb(5.4);
    expect(internal.musicBusGain.gain.value).toBeCloseTo(Math.pow(10, 5.4 / 20), 4);
    expect(engine.getSongLoudnessTrimDb()).toBeCloseTo(5.4, 4);

    engine.dispose();
    expect(lastCtx!.closed).toBe(true);
    expect(lastCtx!.onstatechange).toBeNull();
  });

  it("executes two-stage panic fade with linear ramps, keepGuides isolation, and reset on play/stop", async () => {
    const states: boolean[] = [];
    const engine = new MultitrackAudioEngine();
    engine.setPanicStateListener((active) => states.push(active));

    await engine.loadProjectTracks(
      "vs_1",
      [makeTrack("click"), makeTrack("drums")],
      {
        click: { volume: 1.0, pan: -1, muted: false, solo: false },
        drums: { volume: 1.0, pan: 1, muted: false, solo: false },
      },
      "v1",
      undefined,
      "v1"
    );

    await engine.play(0);
    const priv = engine as unknown as {
      musicPanicGain: MockGainNode;
      guidePanicGain: MockGainNode;
      panicGen: number;
    };
    const genBefore = priv.panicGen;

    // Stage 1: smooth fade leaving guides audible
    engine.triggerPanicFade(2.5, true);
    expect(engine.isPanicActive()).toBe(true);
    expect(priv.panicGen).toBe(genBefore + 1);
    expect(priv.musicPanicGain.gain.ops.some((o) => o.type === "linear" && o.value === 0)).toBe(true);
    expect(priv.musicPanicGain.gain.ops.some((o) => o.type === "exp")).toBe(false);
    expect(priv.guidePanicGain.gain.value).toBe(1.0);

    // Stage 2: second press mid-fade hard-cuts with 10ms linear ramp and resets panic gains
    engine.triggerPanicFade(2.5, true);
    expect(engine.isPanicActive()).toBe(false);
    expect(engine.getPlaying()).toBe(false);
    expect(priv.musicPanicGain.gain.value).toBe(1.0);
    expect(priv.guidePanicGain.gain.value).toBe(1.0);
    expect(states).toContain(true);
    expect(states[states.length - 1]).toBe(false);

    // Also verify keepGuides=false ramps guidePanicGain linearly to 0
    await engine.play(0);
    engine.triggerPanicFade(1.5, false);
    expect(priv.guidePanicGain.gain.ops.some((o) => o.type === "linear" && o.value === 0)).toBe(true);
    engine.stop();
    expect(priv.guidePanicGain.gain.value).toBe(1.0);
    engine.dispose();
  });

  it("downmixes click to mono, skips regencia.wav fetch in sparse mode while playing sparse clips, and preserves active tracks on decode failure", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(16),
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const engine = new MultitrackAudioEngine();
    const clipBuf = new MockAudioBuffer(1, 44100 / 2, 44100) as unknown as AudioBuffer;
    engine.setRegenciaClipBuffer("+12%|um", clipBuf);
    engine.setRegenciaSchedule(
      [
        {
          phrase_key: "+12%|um",
          text: "Um",
          rate: "+12%",
          start_sec: 0.05,
          max_duration_sec: 0.4,
          gain: 0.95,
          cue_id: "cue_1",
          cue_kind: "count_in",
        },
      ],
      1.0,
      true
    );

    decodeQueue.push(new MockAudioBuffer(2, 44100 * 2, 44100)); // click (stereo -> downmixed mono)
    decodeQueue.push(new MockAudioBuffer(2, 44100 * 2, 44100)); // drums

    await engine.loadProjectTracks(
      "vs_1",
      [makeTrack("click"), makeTrack("regencia"), makeTrack("drums")],
      {},
      "v1",
      undefined,
      "v1"
    );

    // Must NOT fetch bulky regencia.wav in sparse mode
    const fetchedUrls = fetchMock.mock.calls.map((c) => String((c as unknown[])[0]));
    expect(fetchedUrls.some((u) => u.includes("/regencia.wav"))).toBe(false);

    const internalTracks = (
      engine as unknown as {
        tracks: Map<string, { buffer: MockAudioBuffer; gainNode: MockGainNode; isSparsePlaceholder?: boolean }>;
      }
    ).tracks;
    expect(internalTracks.get("click")!.buffer.numberOfChannels).toBe(1);
    expect(internalTracks.has("regencia")).toBe(true);
    expect(internalTracks.get("regencia")!.buffer.length).toBe(1);
    expect(internalTracks.get("regencia")!.isSparsePlaceholder).toBe(true);
    expect(internalTracks.get("drums")!.buffer.numberOfChannels).toBe(2);

    // Play and advance through lookahead: sparse Regência clip source must start & route to regencia.gainNode
    const sourcesBeforePlay = lastCtx!.sources.length;
    await engine.play(0);
    vi.advanceTimersByTime(30);
    const createdSources = lastCtx!.sources.slice(sourcesBeforePlay);
    const sparseClipSrc = createdSources.find((s) => s.buffer === (clipBuf as unknown as MockAudioBuffer));
    expect(sparseClipSrc).toBeDefined();
    expect(sparseClipSrc!.startedAt).not.toBeNull();
    const clipGainNode = sparseClipSrc!.connections[0]?.target as MockGainNode;
    expect(clipGainNode?.connections[0]?.target).toBe(internalTracks.get("regencia")!.gainNode);
    engine.stop();

    // Failed incoming load must NOT dispose currently installed tracks (decode-before-dispose)
    shouldFailDecode = true;
    await expect(
      engine.loadProjectTracks("vs_bad", [makeTrack("drums")], {}, "v1", undefined, "v1")
    ).rejects.toThrow();
    expect(internalTracks.has("drums")).toBe(true);
    expect(internalTracks.has("click")).toBe(true);

    engine.dispose();
  });

  it("enforces 1.4 GiB preload cap and 256-entry regenciaClipBuffers LRU cap preserving pinned keys", async () => {
    const engine = new MultitrackAudioEngine();
    // Simulate active song occupying 1.39 GiB
    (engine as unknown as { activeBytes: number }).activeBytes = 1.39 * 1024 * 1024 * 1024;
    // Huge buffer (~64 MiB stereo float32) would exceed 1.4 GiB
    decodeQueue.push(new MockAudioBuffer(2, 8 * 1024 * 1024, 44100));

    const promise = engine.preloadNextTrackSet("vs_big", [makeTrack("drums")], "v1", "v1");
    await vi.runAllTimersAsync();
    await promise;
    expect((engine as unknown as { preloaded: unknown }).preloaded).toBeNull();

    // 256-entry LRU cap with pinned preview key
    engine.pinRegenciaClipKeys(["pinned_key"]);
    engine.setRegenciaClipBuffer("pinned_key", new MockAudioBuffer(1, 100) as unknown as AudioBuffer);
    for (let i = 0; i < 270; i++) {
      engine.setRegenciaClipBuffer(`k_${i}`, new MockAudioBuffer(1, 100) as unknown as AudioBuffer);
    }
    expect(engine.hasRegenciaClipBuffer("pinned_key")).toBe(true);
    expect(engine.hasRegenciaClipBuffer("k_0")).toBe(false);
    expect(engine.hasRegenciaClipBuffer("k_269")).toBe(true);
    expect((engine as unknown as { regenciaClipBuffers: Map<string, unknown> }).regenciaClipBuffers.size).toBe(256);

    engine.dispose();
  });

  it("handles lookahead queueSectionJump without firing natural-end onended", async () => {
    const onEnded = vi.fn();
    const engine = new MultitrackAudioEngine(undefined, onEnded);
    await engine.loadProjectTracks(
      "vs_jump",
      [makeTrack("click"), makeTrack("drums")],
      {
        click: { volume: 1, pan: 0, muted: false, solo: false },
        drums: { volume: 1, pan: 0, muted: false, solo: false },
      },
      "v1",
      undefined,
      "v1"
    );

    await engine.play(0);
    const oldAuthSrc = lastCtx!.sources.find((s) => s.onended !== null);
    expect(oldAuthSrc).toBeDefined();

    engine.queueSectionJump(1.0, "bar", [0.5, 1.0, 1.5]);
    expect(engine.getQueuedJumpTarget()).toBe(1.0);

    // Advance context time near the 0.5s boundary so 25ms lookahead fires splice
    lastCtx!.currentTime = 0.42;
    vi.advanceTimersByTime(30);

    // Old source retired cleanly and natural-end callback must NOT have fired
    expect(engine.getQueuedJumpTarget()).toBeNull();
    expect(onEnded).not.toHaveBeenCalled();
    expect(oldAuthSrc!.stoppedAt).not.toBeNull();
    engine.dispose();
  });

  it("swaps musical stems atomically when stopped and refuses while playing", async () => {
    const engine = new MultitrackAudioEngine();
    await engine.loadProjectTracks(
      "vs_swap",
      [makeTrack("click"), makeTrack("piano")],
      {},
      "v1",
      undefined,
      "v1"
    );

    const internalTracks = (engine as unknown as { tracks: Map<string, { buffer: MockAudioBuffer }> }).tracks;
    const origClick = internalTracks.get("click")!.buffer;
    const newPiano = new MockAudioBuffer(2, 44100 * 2, 44100);
    const newClickAttempt = new MockAudioBuffer(1, 44100 * 2, 44100);
    const batch = new Map<string, AudioBuffer>([
      ["piano", newPiano as unknown as AudioBuffer],
      ["click", newClickAttempt as unknown as AudioBuffer],
    ]);

    // Refuse while playing
    await engine.play(0);
    expect(engine.swapMusicalStemsBatch(batch, "v2", -2)).toBe(false);
    engine.stop();

    // Swap succeeds when stopped and preserves guide track click
    expect(engine.swapMusicalStemsBatch(batch, "v2", -2)).toBe(true);
    expect(internalTracks.get("piano")!.buffer).toBe(newPiano);
    expect(internalTracks.get("click")!.buffer).toBe(origClick);
    expect(engine.getActiveTransposeSemitones()).toBe(-2);
    engine.dispose();
  });

  it("supports setSinkId and falls back cleanly on error with notification", async () => {
    const fallbacks: string[] = [];
    const engine = new MultitrackAudioEngine();
    engine.setOutputDeviceFallbackListener((msg) => fallbacks.push(msg));
    await engine.loadProjectTracks("vs_sink", [makeTrack("click")], {}, "v1", undefined, "v1");

    const setSinkMock = vi.fn(async (id: string) => {
      if (id === "broken_dev") throw new Error("NotFoundError");
    });
    const sinkCtx = lastCtx as unknown as {
      setSinkId: (id: string) => Promise<void>;
      addEventListener: () => void;
      removeEventListener: () => void;
    };
    sinkCtx.setSinkId = setSinkMock;
    sinkCtx.addEventListener = () => {};
    sinkCtx.removeEventListener = () => {};

    expect(await engine.setOutputDeviceId("usb_dac")).toBe(true);
    expect(engine.getOutputDeviceId()).toBe("usb_dac");

    expect(await engine.setOutputDeviceId("broken_dev")).toBe(false);
    expect(engine.getOutputDeviceId()).toBe("");
    expect(fallbacks.length).toBe(1);
    expect(fallbacks[0]).toContain("saída padrão");
    engine.dispose();
  });

  it("does not re-fire past sparse Regência clips or stutter active clips when editing schedule during playback", async () => {
    const engine = new MultitrackAudioEngine();
    const clipBuf = new MockAudioBuffer(1, Math.round(44100 * 0.6), 44100) as unknown as AudioBuffer;
    const makeClip = (id: string, startSec: number) => ({
      phrase_key: "+10%|refrão",
      text: "Refrão",
      rate: "+10%",
      start_sec: startSec,
      max_duration_sec: 0.6,
      gain: 0.95,
      cue_id: id,
      cue_kind: "spoken" as const,
    });

    engine.setRegenciaClipBuffer("+10%|refrão", clipBuf);
    engine.setRegenciaSchedule(
      [
        makeClip("c_05", 0.5),
        makeClip("c_20", 2.0),
        makeClip("c_50", 5.0),
        makeClip("c_120", 12.0),
        makeClip("c_200", 20.0),
      ],
      1.0,
      true
    );

    decodeQueue.push(new MockAudioBuffer(2, 44100 * 30, 44100)); // drums (30s)
    await engine.loadProjectTracks(
      "vs_reg_burst",
      [makeTrack("drums"), makeTrack("regencia")],
      {},
      "v1",
      undefined,
      "v1"
    );

    lastCtx!.currentTime = 10.0;
    await engine.play(0);

    // Jump to song t = 10.0s (ctx = 20.025) and tick lookahead
    lastCtx!.currentTime = 20.025;
    vi.advanceTimersByTime(30);
    const sourcesBeforeEdit = lastCtx!.sources.length;
    const checkStartTimesAfter = (fromIdx: number, minCtxTime: number) => {
      for (const s of lastCtx!.sources.slice(fromIdx)) {
        expect(s.startedAt).not.toBeNull();
        expect(s.startedAt!).toBeGreaterThanOrEqual(minCtxTime - 1e-6);
      }
    };

    // Edit schedule during playback: move 20.0s clip to 22.0s and insert a past clip at 3.0s
    engine.setRegenciaSchedule(
      [
        makeClip("c_05", 0.5),
        makeClip("c_20", 2.0),
        makeClip("c_30_past", 3.0),
        makeClip("c_50", 5.0),
        makeClip("c_120", 12.0),
        makeClip("c_200", 22.0),
      ],
      1.0,
      true
    );
    vi.advanceTimersByTime(100); // 4 loop ticks
    // Zero new sources must be spawned for past clips or far-future clips
    expect(lastCtx!.sources.length).toBe(sourcesBeforeEdit);
    checkStartTimesAfter(sourcesBeforeEdit, lastCtx!.currentTime);

    // Advance to song t = 11.95s (ctx = 21.975) so the 12.0s clip enters lookahead
    lastCtx!.currentTime = 21.975;
    vi.advanceTimersByTime(30);
    expect(lastCtx!.sources.length).toBe(sourcesBeforeEdit + 1);
    const activeClipSrc = lastCtx!.sources[sourcesBeforeEdit];
    expect(activeClipSrc.buffer).toBe(clipBuf as unknown as MockAudioBuffer);
    expect(activeClipSrc.startedAt!).toBeCloseTo(22.025, 3);
    expect(activeClipSrc.startedAt!).toBeGreaterThanOrEqual(lastCtx!.currentTime - 1e-6);

    // While the 12.0s clip is mid-flight (song t = 12.1s), edit the unrelated 22.0s clip to 24.0s
    lastCtx!.currentTime = 22.125;
    engine.setRegenciaSchedule(
      [
        makeClip("c_05", 0.5),
        makeClip("c_20", 2.0),
        makeClip("c_30_past", 3.0),
        makeClip("c_50", 5.0),
        makeClip("c_120", 12.0),
        makeClip("c_200", 24.0),
      ],
      1.0,
      true
    );
    vi.advanceTimersByTime(50);
    // Active 12.0s clip MUST stay alive (not stopped, not duplicated)
    expect(activeClipSrc.stoppedAt).toBeNull();
    expect(lastCtx!.sources.length).toBe(sourcesBeforeEdit + 1);

    engine.dispose();
  });

  it("enforces Split L/R StageOutputMode unity (pan=0 override), mono fold, zero startup bleed, and explicit 2ch buses", async () => {
    const engine = new MultitrackAudioEngine();
    await engine.loadProjectTracks(
      "vs_split",
      [makeTrack("click"), makeTrack("drums"), makeTrack("guitar")],
      {
        click: { volume: 1.0, pan: -1, muted: false, solo: false },
        drums: { volume: 1.0, pan: 1, muted: false, solo: false },
        guitar: { volume: 1.0, pan: -1, muted: false, solo: false, mono: true },
      },
      "v1",
      undefined,
      "v1"
    );

    const priv = engine as unknown as {
      musicBusGain: MockGainNode;
      guideBusGain: MockGainNode;
      stageRouter: {
        mLL: MockGainNode; mRL: MockGainNode; mLR: MockGainNode; mRR: MockGainNode;
        gLL: MockGainNode; gRL: MockGainNode; gLR: MockGainNode; gRR: MockGainNode;
      };
      tracks: Map<string, { pan: { gainLL: MockGainNode; gainRL: MockGainNode; gainLR: MockGainNode; gainRR: MockGainNode } }>;
    };

    // Explicit 2-channel stereo configuration on musicBusGain and guideBusGain
    expect(priv.musicBusGain.channelCount).toBe(2);
    expect(priv.musicBusGain.channelCountMode).toBe("explicit");
    expect(priv.guideBusGain.channelCount).toBe(2);
    expect(priv.guideBusGain.channelCountMode).toBe("explicit");

    // StageOutputRouter initialized directly with zero cross-bleed (no setTargetAtTime startup ramp from 1.0)
    expect(priv.stageRouter.mRL.gain.value).toBe(0);
    expect(priv.stageRouter.mLR.gain.value).toBe(0);
    expect(priv.stageRouter.gRL.gain.value).toBe(0);
    expect(priv.stageRouter.gLR.gain.value).toBe(0);

    // In stereo mode, panned tracks keep their stereo pan matrix
    expect(priv.tracks.get("drums")!.pan.gainLL.gain.value).toBeCloseTo(0, 6);
    expect(priv.tracks.get("drums")!.pan.gainRR.gain.value).toBeCloseTo(0.5, 6);

    // Switch to Split L/R (Guides Left, Music Right): effective pan MUST be forced to 0 for unity!
    engine.setStageOutputMode("split_lr_guides_left");
    // Router isolates guides -> L (0.5/0.5) and music -> R (0.5/0.5)
    expect(priv.stageRouter.gLL.gain.value).toBeCloseTo(0.5, 6);
    expect(priv.stageRouter.gRL.gain.value).toBeCloseTo(0.5, 6);
    expect(priv.stageRouter.gLR.gain.value).toBe(0);
    expect(priv.stageRouter.gRR.gain.value).toBe(0);
    expect(priv.stageRouter.mLL.gain.value).toBe(0);
    expect(priv.stageRouter.mRL.gain.value).toBe(0);
    expect(priv.stageRouter.mLR.gain.value).toBeCloseTo(0.5, 6);
    expect(priv.stageRouter.mRR.gain.value).toBeCloseTo(0.5, 6);

    // Panned click (-1) and drums (+1) get pan=0 -> (ll=1, rl=0, lr=0, rr=1) => 0 dB unity after 0.5*(L+R) fold
    const clickPan = priv.tracks.get("click")!.pan;
    expect(clickPan.gainLL.gain.value).toBe(1);
    expect(clickPan.gainRR.gain.value).toBe(1);
    const drumsPan = priv.tracks.get("drums")!.pan;
    expect(drumsPan.gainLL.gain.value).toBe(1);
    expect(drumsPan.gainRR.gain.value).toBe(1);
    // Mono guitar with pan=-1 gets pan=0 + mono=true -> (0.5, 0.5, 0.5, 0.5) => 0 dB unity after 0.5*(L+R) fold
    const guitarPan = priv.tracks.get("guitar")!.pan;
    expect(guitarPan.gainLL.gain.value).toBeCloseTo(0.5, 6);
    expect(guitarPan.gainRL.gain.value).toBeCloseTo(0.5, 6);
    expect(guitarPan.gainLR.gain.value).toBeCloseTo(0.5, 6);
    expect(guitarPan.gainRR.gain.value).toBeCloseTo(0.5, 6);

    engine.dispose();
  });

  it("holds panic gain attenuated until after 10ms fade-out stops (no 100% burst) on 2nd press, pause, stop, and timer completion", async () => {
    const engine = new MultitrackAudioEngine();
    await engine.loadProjectTracks(
      "vs_panic_safe",
      [makeTrack("click"), makeTrack("drums")],
      {},
      "v1",
      undefined,
      "v1"
    );

    const priv = engine as unknown as {
      musicPanicGain: MockGainNode;
      guidePanicGain: MockGainNode;
      playbackGen: number;
      outgoingSources: Set<MockBufferSourceNode>;
      dspMasterNode: { port: { postMessage: ReturnType<typeof vi.fn> } } | null;
    };
    const masterPost = vi.fn();
    priv.dspMasterNode = { port: { postMessage: masterPost } };

    // 1) 2nd panic press: must NOT schedule 1.0 at now (must hold attenuated at now and restore at >= now + 0.015),
    // must increment playbackGen, update currentTimeSec, and clear outgoingSources
    lastCtx!.currentTime = 1.0;
    await engine.play(0);
    lastCtx!.currentTime = 1.525; // song t = 0.5s
    const fakeOutgoing = new MockBufferSourceNode();
    priv.outgoingSources.add(fakeOutgoing);
    const genBefore = priv.playbackGen;

    engine.triggerPanicFade(2.0, true);
    priv.musicPanicGain.gain.ops.length = 0;
    priv.musicPanicGain.gain.value = 0.4; // simulate mid-fade attenuated gain

    engine.triggerPanicFade(2.0, true);
    expect(priv.playbackGen).toBe(genBefore + 1);
    expect(engine.getCurrentTime()).toBeCloseTo(0.5, 2);
    expect(priv.outgoingSources.size).toBe(0);
    expect(fakeOutgoing.stoppedAt).not.toBeNull();

    const ops2nd = priv.musicPanicGain.gain.ops;
    const holdOp = ops2nd.find((o) => o.type === "set" && o.time === 1.525);
    const restoreOp = ops2nd.find((o) => o.type === "set" && o.value === 1.0);
    expect(holdOp?.value).toBeCloseTo(0.4, 4);
    expect(restoreOp).toBeDefined();
    expect(restoreOp!.time).toBeGreaterThanOrEqual(1.525 + 0.015 - 1e-6);

    // 2) Timer completion: stops immediately, resets dspMasterNode, and restores gain only at >= now + 0.015
    lastCtx!.currentTime = 2.0;
    await engine.play(0);
    engine.triggerPanicFade(0.2, false);
    priv.musicPanicGain.gain.ops.length = 0;
    masterPost.mockClear();
    lastCtx!.currentTime = 2.25;
    vi.advanceTimersByTime(300);

    expect(engine.getPlaying()).toBe(false);
    expect(engine.isPanicActive()).toBe(false);
    expect(masterPost).toHaveBeenCalledWith({ type: "reset" });
    const restoreAfterTimer = priv.musicPanicGain.gain.ops.find((o) => o.type === "set" && o.value === 1.0);
    expect(restoreAfterTimer).toBeDefined();
    expect(restoreAfterTimer!.time).toBeGreaterThanOrEqual(2.25 + 0.015 - 1e-6);

    // Clear mock node before dispose so dispose doesn't call disconnect on plain object
    priv.dspMasterNode = null;
    engine.dispose();
  });

  it("handles seek-while-playing via 7ms crossfade splice, pauses on suspended/interrupted statechange, and emits initial state", async () => {
    const states: AudioContextState[] = [];
    const engine = new MultitrackAudioEngine(undefined, undefined, (st) => states.push(st));
    await engine.loadProjectTracks(
      "vs_seek_ctx",
      [makeTrack("drums")],
      {},
      "v1",
      undefined,
      "v1"
    );
    // Initial AudioContext state emitted in ensureContext()
    expect(states).toContain("running");

    lastCtx!.currentTime = 0.0;
    await engine.play(0);
    const initialSrc = lastCtx!.sources[lastCtx!.sources.length - 1];

    // Seek while playing uses performQuantizedSplice (7ms crossfade, not 0ms hard cut)
    lastCtx!.currentTime = 0.2;
    engine.seek(1.0);
    expect(engine.getPlaying()).toBe(true);
    expect(initialSrc.stoppedAt).toBeCloseTo(0.2 + 0.005 + 0.007 + 0.002, 4);

    // Unexpected suspension mid-playback pauses cleanly
    lastCtx!.state = "suspended";
    lastCtx!.onstatechange?.();
    expect(engine.getPlaying()).toBe(false);
    expect(states[states.length - 1]).toBe("suspended");

    engine.dispose();
  });

  it("attaches and detaches lazy RTA analyser for master and individual tracks without affecting gain staging", async () => {
    const engine = new MultitrackAudioEngine();
    await engine.loadProjectTracks(
      "vs_rta",
      [makeTrack("drums"), makeTrack("bass")],
      {
        drums: { volume: 0.8, pan: 0, muted: false, solo: false },
        bass: { volume: 1.0, pan: 0, muted: false, solo: false },
      },
      "v1",
      undefined,
      "v1"
    );

    const out = new Float32Array(2048);
    expect(engine.readRtaSpectrum(out).active).toBe(false);

    const detachDrums = engine.attachRta("drums");
    expect(engine.readRtaSpectrum(out).active).toBe(false); // paused

    await engine.play(0);
    const drumRead = engine.readRtaSpectrum(out);
    expect(drumRead.active).toBe(true);
    expect(drumRead.binCount).toBe(2048);
    expect(out[10]).toBeCloseTo(-36, 4);

    // Switch to master while playing
    const detachMaster = engine.attachRta("master");
    // Stale drums cleanup must not detach active master tap
    detachDrums();
    const masterRead = engine.readRtaSpectrum(out);
    expect(masterRead.active).toBe(true);
    expect(masterRead.binCount).toBe(2048);

    detachMaster();
    expect(engine.readRtaSpectrum(out).active).toBe(false);

    engine.dispose();
  });
});
