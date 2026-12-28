import { describe, expect, it } from "vitest";
import type { ShowItem, StemTrackInfo } from "../types";
import {
  computeTrackOverridePatch,
  findNextPlayableSongIndex,
  findPrevPlayableSongIndex,
  resolveShowTrackMix,
} from "../utils/showMix";

const TRACKS: StemTrackInfo[] = [
  {
    id: "click",
    name: "Click",
    filename: "click.wav",
    category: "guide",
    color: "#f59e0b",
    default_volume: 0.9,
    default_pan: -1.0,
    muted: false,
    solo: false,
    duration_sec: 120,
    peaks: [],
  },
  {
    id: "drums",
    name: "Bateria",
    filename: "drums.wav",
    category: "stem",
    color: "#ef4444",
    default_volume: 0.85,
    default_pan: 0.0,
    muted: false,
    solo: true, // should still resolve solo=false in Show Mode
    duration_sec: 120,
    peaks: [],
  },
  {
    id: "vocals",
    name: "Voz",
    filename: "vocals.wav",
    category: "stem",
    color: "#38bdf8",
    default_volume: 0.8,
    default_pan: 0.0,
    muted: false,
    solo: false,
    duration_sec: 120,
    peaks: [],
  },
];

describe("showMix", () => {
  it("resolves 3-tier mix precedence (project -> show default -> item override) and forces solo=false", () => {
    const resolved = resolveShowTrackMix(
      TRACKS,
      {
        drums: { volume: 0.5, pan: 0.25, muted: true },
        vocals: { volume: 0.7, pan: 0.0, muted: true },
      },
      {
        drums: { muted: false }, // partial override keeps show volume=0.5 & pan=0.25
        vocals: { volume: 0.95 },
      }
    );

    expect(resolved.click).toEqual({ volume: 0.9, pan: -1.0, muted: false, solo: false });
    expect(resolved.drums).toEqual({ volume: 0.5, pan: 0.25, muted: false, solo: false });
    expect(resolved.vocals).toEqual({ volume: 0.95, pan: 0.0, muted: true, solo: false });
  });

  it("computes sparse override patches, prunes values matching base default, and ignores solo", () => {
    const base = { volume: 0.8, pan: 0.0, muted: false };
    const p1 = computeTrackOverridePatch(undefined, { muted: true, solo: true }, base);
    expect(p1).toEqual({ muted: true });

    const p2 = computeTrackOverridePatch(p1, { volume: 0.5 }, base);
    expect(p2).toEqual({ muted: true, volume: 0.5 });

    // Reverting muted back to default prunes only muted
    const p3 = computeTrackOverridePatch(p2, { muted: false }, base);
    expect(p3).toEqual({ volume: 0.5 });

    // Reverting volume back to default prunes entire override
    const p4 = computeTrackOverridePatch(p3, { volume: 0.801 }, base);
    expect(p4).toBeUndefined();
  });

  it("skips dividers and missing songs while reporting the crossed divider label", () => {
    const items: ShowItem[] = [
      { id: "s1", type: "song", project_id: "p1", cached_title: "Música 1", notes: "", mix_overrides: {} },
      { id: "d1", type: "divider", divider_kind: "break", label: "Intervalo", notes: "" },
      { id: "s_missing", type: "song", project_id: "deleted_proj", cached_title: "Removida", notes: "", mix_overrides: {} },
      { id: "d2", type: "divider", divider_kind: "section", label: "Bloco 2", notes: "" },
      { id: "s2", type: "song", project_id: "p2", cached_title: "Música 2", notes: "", mix_overrides: {} },
    ];
    const available = new Set(["p1", "p2"]);

    expect(findNextPlayableSongIndex(items, 0, available)).toEqual({
      index: 4,
      crossedDividerLabel: "Bloco 2",
      crossedBreak: true,
    });
    expect(findNextPlayableSongIndex(items, 4, available)).toEqual({
      index: -1,
      crossedDividerLabel: null,
      crossedBreak: false,
    });
    expect(findPrevPlayableSongIndex(items, 4, available)).toBe(0);
    expect(findPrevPlayableSongIndex(items, 0, available)).toBe(-1);
  });
});
