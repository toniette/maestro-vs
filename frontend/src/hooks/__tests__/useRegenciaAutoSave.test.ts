import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../../api";
import type { CueEvent, ProjectMap, RegenciaSettings } from "../../types";
import { RegenciaAutoSaveController } from "../useRegenciaAutoSave";

function makeProject(id = "p1"): ProjectMap {
  return {
    project_id: id,
    title: "Song",
    source_filename: "song.mp3",
    separation_engine_used: "fast_dsp",
    created_at: "2026-12-27T00:00:00Z",
    sample_rate: 44100,
    total_bars: 8,
    total_duration_sec: 16,
    total_num_samples: 44100 * 16,
    count_in_bars: 1,
    lead_in_bars: 1,
    count_in_duration_sec: 2,
    average_bpm: 120,
    beat_times_orig: [],
    beat_times_quant: [],
    bar_start_times_quant: [],
    regions: [],
    cues: [],
    bpm_curve: [],
    tracks: [],
    config: {
      separation_engine: "fast_dsp",
      sample_rate: 44100,
      tempo_change_sensitivity: 0.5,
      click: {
        preset: "ableton_wood",
        subdivision: "1/4",
        accent_downbeat: true,
        count_in_bars: 1,
        volume: 0.85,
        stop_before_tail: false,
      },
      regencia: {
        voice: "pt-BR-AntonioNeural",
        speech_rate: "+12%",
        volume: 0.95,
        include_count_in: true,
        include_structure: true,
        include_entrances: true,
        include_solos: true,
        include_fills: true,
        include_phrases: true,
        include_tempo_changes: true,
        include_breaks: true,
        announce_track_name: false,
        track_name_text: "",
      },
    },
  };
}

function makeCue(bar: number, text = "Refrão"): CueEvent {
  return {
    id: "c1",
    text,
    display_label: text,
    category: "estrutura",
    event_bar: bar,
    event_beat: 1,
    lead_beats: 2,
    time_quant: bar * 2,
    speak_time_quant: Math.max(0, bar * 2 - 1),
    enabled: true,
    auto_detected: false,
    confidence: 1,
  };
}

describe("RegenciaAutoSaveController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("coalesces rapid 0ms saves into single-flight latest-wins queue", async () => {
    const p1 = makeProject("p1");
    let resolveFirst!: (val: ProjectMap) => void;
    const firstPromise = new Promise<ProjectMap>((r) => {
      resolveFirst = r;
    });
    const updateSpy = vi
      .spyOn(api, "updateCues")
      .mockImplementationOnce(() => firstPromise)
      .mockImplementationOnce(async (_id, cues) => ({ ...p1, cues }));

    const committed: Array<{ updated: ProjectMap; kind: "update" | "reset" }> = [];
    const ctrl = new RegenciaAutoSaveController({
      getActiveProjectId: () => "p1",
      getCommittedProject: () => p1,
      onProjectMetadataReceived: () => {},
      onCommitNonGeometry: async (updated, _prev, kind) => {
        committed.push({ updated, kind });
      },
      onCommitGeometry: async () => {},
    });

    const reg: RegenciaSettings = p1.config.regencia;
    ctrl.scheduleSave("p1", [makeCue(2)], reg, 0);
    ctrl.scheduleSave("p1", [makeCue(3)], reg, 0);
    ctrl.scheduleSave("p1", [makeCue(4)], reg, 0);

    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenNthCalledWith(1, "p1", [makeCue(2)], reg);

    resolveFirst({ ...p1, cues: [makeCue(2)] });
    await ctrl.flush();

    expect(updateSpy).toHaveBeenCalledTimes(2);
    expect(updateSpy).toHaveBeenNthCalledWith(2, "p1", [makeCue(4)], reg);
    expect(committed.length).toBe(1);
    expect(committed[0].updated.cues[0].event_bar).toBe(4);
    ctrl.dispose();
  });

  it("holds save when cue text is blank", async () => {
    const p1 = makeProject("p1");
    const updateSpy = vi.spyOn(api, "updateCues").mockResolvedValue(p1);
    const ctrl = new RegenciaAutoSaveController({
      getActiveProjectId: () => "p1",
      getCommittedProject: () => p1,
      onProjectMetadataReceived: () => {},
      onCommitNonGeometry: async () => {},
      onCommitGeometry: async () => {},
    });

    ctrl.scheduleSave("p1", [makeCue(2, "   ")], p1.config.regencia, 450);
    vi.advanceTimersByTime(600);
    expect(updateSpy).not.toHaveBeenCalled();
    ctrl.dispose();
  });

  it("fences audio updates when active project changes before response arrives", async () => {
    const p1 = makeProject("p1");
    let activeId = "p1";
    let resolveReq!: (val: ProjectMap) => void;
    vi.spyOn(api, "updateCues").mockImplementation(
      () => new Promise<ProjectMap>((r) => { resolveReq = r; })
    );
    const onNonGeom = vi.fn(async () => {});
    const onMeta = vi.fn();

    const ctrl = new RegenciaAutoSaveController({
      getActiveProjectId: () => activeId,
      getCommittedProject: () => p1,
      onProjectMetadataReceived: onMeta,
      onCommitNonGeometry: onNonGeom,
      onCommitGeometry: async () => {},
    });

    ctrl.scheduleSave("p1", [makeCue(3)], p1.config.regencia, 0);
    activeId = "p2";
    resolveReq({ ...p1, cues: [makeCue(3)] });
    await ctrl.flush();

    expect(onMeta).toHaveBeenCalledTimes(1);
    expect(onNonGeom).not.toHaveBeenCalled();
    ctrl.dispose();
  });

  it("serializes resetCues and returns ProjectMap", async () => {
    const p1 = makeProject("p1");
    const resetProj = { ...p1, cues: [makeCue(1, "Intro")] };
    vi.spyOn(api, "resetProjectCues").mockResolvedValue(resetProj);
    const committed: Array<"update" | "reset"> = [];

    const ctrl = new RegenciaAutoSaveController({
      getActiveProjectId: () => "p1",
      getCommittedProject: () => p1,
      onProjectMetadataReceived: () => {},
      onCommitNonGeometry: async (_u, _p, kind) => {
        committed.push(kind);
      },
      onCommitGeometry: async () => {},
    });

    const returned = await ctrl.resetCues("p1", p1.config.regencia);
    expect(returned?.cues[0].text).toBe("Intro");
    expect(committed).toEqual(["reset"]);
    ctrl.dispose();
  });
});
