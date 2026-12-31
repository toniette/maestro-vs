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
    const n = new MockNode() as MockNode & { fftSize: number; getFloatTimeDomainData: (b: Float32Array) => void };
    n.fftSize = 256;
    n.getFloatTimeDomainData = () => {};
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
});
