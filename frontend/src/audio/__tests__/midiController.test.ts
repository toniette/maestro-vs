import { describe, expect, it, vi } from "vitest";
import { MidiController } from "../midiController";

describe("MidiController", () => {
  it("learns CC, filters Realtime 0xF8/0xFE, handles NoteOn vel=0 and 100ms bounce guard", () => {
    const fired: Array<{ action: string; edge: string }> = [];
    const captured: Array<{ control: number; replaced: string | null }> = [];
    const ctrl = new MidiController({
      onAction: (action, edge) => fired.push({ action, edge }),
      onLearnCaptured: (m, replaced) => captured.push({ control: m.control, replaced }),
    });

    ctrl.startLearn("play_pause");
    // Realtime clock / active sensing must be ignored during Learn
    ctrl.handleRawMessage("dev1", [0xf8]);
    ctrl.handleRawMessage("dev1", [0xfe]);
    expect(ctrl.getLearningAction()).toBe("play_pause");

    // Learn CC 64 rising edge
    ctrl.handleRawMessage("dev1", [0xb0, 64, 127], 1000);
    expect(ctrl.getLearningAction()).toBeNull();
    expect(captured).toEqual([{ control: 64, replaced: null }]);

    // CC fall then rapid double-tap within 100ms must debounce
    ctrl.handleRawMessage("dev1", [0xb0, 64, 0], 1020);
    ctrl.handleRawMessage("dev1", [0xb0, 64, 127], 1040);
    ctrl.handleRawMessage("dev1", [0xb0, 64, 0], 1050);
    ctrl.handleRawMessage("dev1", [0xb0, 64, 127], 1080); // within 100ms of 1040 -> ignored
    ctrl.handleRawMessage("dev1", [0xb0, 64, 0], 1100);
    ctrl.handleRawMessage("dev1", [0xb0, 64, 127], 1200); // >=100ms -> fires
    expect(fired).toEqual([
      { action: "play_pause", edge: "rising" },
      { action: "play_pause", edge: "rising" },
    ]);

    // Overwriting an already-assigned control replaces old binding
    ctrl.handleRawMessage("dev1", [0xb0, 64, 0], 1250);
    ctrl.startLearn("panic_fade");
    ctrl.handleRawMessage("dev1", [0xb0, 64, 127], 1300);
    expect(captured[1]).toEqual({ control: 64, replaced: "play_pause" });
    expect(ctrl.getMappings().some((m) => m.action === "play_pause")).toBe(false);
    expect(ctrl.getMappings().some((m) => m.action === "panic_fade")).toBe(true);
  });

  it("supports PC triggers and momentary NoteOff release only on toggle_section_loop", () => {
    const fired: Array<{ action: string; edge: string }> = [];
    const ctrl = new MidiController({
      onAction: (action, edge) => fired.push({ action, edge }),
    });

    ctrl.startLearn("next_song");
    ctrl.handleRawMessage("dev1", [0xc0, 5], 100);
    ctrl.handleRawMessage("dev1", [0xc0, 5], 300);

    ctrl.startLearn("toggle_section_loop");
    ctrl.handleRawMessage("dev1", [0x90, 36, 100], 400);
    ctrl.updateMappingTriggerMode("toggle_section_loop", "momentary");
    // Note On vel > 0 then Note On vel === 0 (Note Off)
    ctrl.handleRawMessage("dev1", [0x90, 36, 100], 600);
    ctrl.handleRawMessage("dev1", [0x90, 36, 0], 800);

    expect(fired).toEqual([
      { action: "next_song", edge: "rising" },
      { action: "toggle_section_loop", edge: "rising" },
      { action: "toggle_section_loop", edge: "falling" },
    ]);

    // Cancel learn
    ctrl.startLearn("prev_song");
    ctrl.cancelLearn();
    expect(ctrl.getLearningAction()).toBeNull();
    ctrl.dispose();
  });

  it("rebinds inputs cleanly on hotplug without duplicate listeners", () => {
    const onDevicesChanged = vi.fn();
    const ctrl = new MidiController({
      onAction: vi.fn(),
      onDevicesChanged,
    });
    const fakeInput = { id: "in1", name: "Pedal", onmidimessage: null as null | ((e: unknown) => void) };
    const fakeAccess = {
      inputs: new Map([["in1", fakeInput]]),
      onstatechange: null as null | (() => void),
    };
    ctrl.attachAccessForTest(fakeAccess);
    expect(onDevicesChanged).toHaveBeenCalledTimes(1);
    fakeAccess.onstatechange?.();
    expect(onDevicesChanged).toHaveBeenCalledTimes(2);
    ctrl.dispose();
    expect(fakeInput.onmidimessage).toBeNull();
  });

  it("validates localStorage mappings, handles async init/dispose race, releases momentary holds on disconnect, and ignores orphaned falling edges", async () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => store.clear(),
    } as unknown as Storage;
    const origStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", { value: fakeStorage, configurable: true });

    try {
      // Corrupt & mixed storage entries must be filtered safely without crashing handleRawMessage
      store.set(
        "maestro_midi_mappings_v1",
        JSON.stringify([
          null,
          42,
          { action: "invalid_action", deviceId: null, channel: 0, msgType: "cc", control: 64 },
          { action: "play_pause", deviceId: null, channel: 99, msgType: "cc", control: 64 },
          { action: "play_pause", deviceId: null, channel: 0, msgType: "bad", control: 64 },
          { action: "play_pause", deviceId: null, channel: 0, msgType: "cc", control: 200 },
          { action: "toggle_section_loop", deviceId: null, channel: 0, msgType: "cc", control: 64, triggerMode: "momentary" },
          { action: "next_song", deviceId: null, channel: 0, msgType: "cc", control: 65 },
        ])
      );

      const fired: Array<{ action: string; edge: string }> = [];
      const ctrl = new MidiController({
        onAction: (action, edge) => fired.push({ action, edge }),
      });
      expect(ctrl.getMappings()).toHaveLength(2);

      // Falling edge without an active momentary hold (e.g. bounce-suppressed rising) must NOT fire
      ctrl.handleRawMessage("dev1", [0xb0, 64, 127], 1000); // rising -> active
      ctrl.handleRawMessage("dev1", [0xb0, 64, 0], 1020);   // falling -> released
      ctrl.handleRawMessage("dev1", [0xb0, 64, 127], 1050); // <100ms bounce suppressed -> NOT active
      ctrl.handleRawMessage("dev1", [0xb0, 64, 0], 1080);   // must NOT fire falling!
      expect(fired).toEqual([
        { action: "toggle_section_loop", edge: "rising" },
        { action: "toggle_section_loop", edge: "falling" },
      ]);

      // CC=127-only pedal taps trigger again after 100ms bounce window without needing CC=0
      ctrl.handleRawMessage("dev1", [0xb0, 65, 127], 2000);
      ctrl.handleRawMessage("dev1", [0xb0, 65, 127], 2200);
      expect(fired.filter((f) => f.action === "next_song")).toHaveLength(2);

      // Disconnecting a device while momentary hold is active releases it & prunes ccPrevValues
      const fakeInput = {
        id: "dev1",
        name: "Pedal",
        state: "connected",
        onmidimessage: null as null | ((e: unknown) => void),
      };
      const fakeAccess = {
        inputs: new Map([["dev1", fakeInput]]),
        onstatechange: null as null | (() => void),
      };
      ctrl.attachAccessForTest(fakeAccess);
      ctrl.handleRawMessage("dev1", [0xb0, 64, 127], 3000); // hold active
      fakeInput.state = "disconnected";
      fakeAccess.onstatechange?.();
      expect(fired[fired.length - 1]).toEqual({ action: "toggle_section_loop", edge: "falling" });

      // Async init() race: dispose() before requestMIDIAccess resolves must leave zero zombie listeners
      let resolveAccess!: (acc: typeof fakeAccess) => void;
      const origNav = globalThis.navigator;
      Object.defineProperty(globalThis, "navigator", {
        value: {
          requestMIDIAccess: () =>
            new Promise((r) => {
              resolveAccess = r;
            }),
        },
        configurable: true,
      });
      try {
        const raceCtrl = new MidiController({ onAction: vi.fn() });
        const initPromise = raceCtrl.init();
        raceCtrl.dispose();
        const lateInput = { id: "late", name: "Late", state: "connected", onmidimessage: null };
        const lateAccess = {
          inputs: new Map([["late", lateInput]]),
          onstatechange: null,
        };
        resolveAccess(lateAccess as unknown as typeof fakeAccess);
        expect(await initPromise).toBe(false);
        expect(lateInput.onmidimessage).toBeNull();
        expect(lateAccess.onstatechange).toBeNull();
      } finally {
        Object.defineProperty(globalThis, "navigator", { value: origNav, configurable: true });
      }

      ctrl.dispose();
    } finally {
      Object.defineProperty(globalThis, "localStorage", { value: origStorage, configurable: true });
    }
  });
});
