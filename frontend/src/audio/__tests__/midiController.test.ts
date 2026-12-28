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
});
