import { describe, expect, it } from "vitest";
import type { ShowItem, StemTrackInfo } from "../types";
import {
  computeTrackOverridePatch,
  computeVsMuteToggle,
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

    expect(resolved.click).toEqual({ volume: 0.9, pan: -1.0, muted: false, solo: false, mono: false });
    expect(resolved.drums).toEqual({ volume: 0.5, pan: 0.25, muted: false, solo: false, mono: false });
    expect(resolved.vocals).toEqual({ volume: 0.95, pan: 0.0, muted: true, solo: false, mono: false });
  });

  it("handles mono 3-tier resolution, sparse override pruning, and keeps guides stereo/unfolded", () => {
    const resolved = resolveShowTrackMix(
      TRACKS,
      {
        click: { volume: 0.9, pan: 0, muted: false, mono: true },
        drums: { volume: 0.85, pan: 0, muted: false, mono: true },
        vocals: { volume: 0.8, pan: 0, muted: false, mono: false },
      },
      {
        click: { mono: true },
        vocals: { mono: true },
      }
    );
    expect(resolved.click.mono).toBe(false);
    expect(resolved.drums.mono).toBe(true);
    expect(resolved.vocals.mono).toBe(true);

    const base = { volume: 0.85, pan: 0, muted: false, mono: false };
    const p1 = computeTrackOverridePatch(undefined, { mono: true }, base);
    expect(p1).toEqual({ mono: true });
    expect(computeTrackOverridePatch(p1, { mono: false }, base)).toBeUndefined();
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

  it("atomically mutes all non-guide VS tracks and restores previous per-track mute snapshot", () => {
    const stageTracks: StemTrackInfo[] = [
      ...TRACKS,
      {
        id: "regencia",
        name: "Regência",
        filename: "regencia.wav",
        category: "guide",
        color: "#06b6d4",
        default_volume: 0.9,
        default_pan: -1.0,
        muted: false,
        solo: false,
        duration_sec: 120,
        peaks: [],
      },
      {
        id: "bass",
        name: "Baixo",
        filename: "bass.wav",
        category: "stem",
        color: "#a855f7",
        default_volume: 0.85,
        default_pan: 0.0,
        muted: false,
        solo: false,
        duration_sec: 120,
        peaks: [],
      },
      {
        id: "guitar",
        name: "Guitarra",
        filename: "guitar.wav",
        category: "stem",
        color: "#22c55e",
        default_volume: 0.85,
        default_pan: 0.0,
        muted: false,
        solo: false,
        duration_sec: 120,
        peaks: [],
      },
      {
        id: "piano",
        name: "Teclado",
        filename: "piano.wav",
        category: "stem",
        color: "#eab308",
        default_volume: 0.85,
        default_pan: 0.0,
        muted: false,
        solo: false,
        duration_sec: 120,
        peaks: [],
      },
      {
        id: "other",
        name: "Outros",
        filename: "other.wav",
        category: "stem",
        color: "#94a3b8",
        default_volume: 0.85,
        default_pan: 0.0,
        muted: false,
        solo: false,
        duration_sec: 120,
        peaks: [],
      },
    ];

    const initialMix = {
      click: { volume: 0.9, pan: -1, muted: false, solo: false },
      regencia: { volume: 0.9, pan: -1, muted: false, solo: false },
      vocals: { volume: 0.8, pan: 0, muted: true, solo: false },
      drums: { volume: 0.85, pan: 0, muted: true, solo: false },
      bass: { volume: 0.85, pan: 0, muted: true, solo: false },
      guitar: { volume: 0.85, pan: 0, muted: false, solo: false },
      piano: { volume: 0.85, pan: 0, muted: false, solo: false },
      other: { volume: 0.85, pan: 0, muted: false, solo: false },
    };

    // 1) Mute VS: all non-guide tracks muted, guides untouched, snapshot captured
    const muted = computeVsMuteToggle(stageTracks, initialMix, null);
    expect(muted.muting).toBe(true);
    expect(muted.nextMix.click.muted).toBe(false);
    expect(muted.nextMix.regencia.muted).toBe(false);
    expect(muted.nextMix.vocals.muted).toBe(true);
    expect(muted.nextMix.drums.muted).toBe(true);
    expect(muted.nextMix.bass.muted).toBe(true);
    expect(muted.nextMix.guitar.muted).toBe(true);
    expect(muted.nextMix.piano.muted).toBe(true);
    expect(muted.nextMix.other.muted).toBe(true);
    expect(muted.mutesByTrackId).toEqual({
      drums: true,
      vocals: true,
      bass: true,
      guitar: true,
      piano: true,
      other: true,
    });
    expect(muted.nextSnapshot).toEqual({
      drums: true,
      vocals: true,
      bass: true,
      guitar: false,
      piano: false,
      other: false,
    });

    // 2) Unmute VS with snapshot: keeps vocals/drums/bass muted, reopens guitar/piano/other
    const restored = computeVsMuteToggle(stageTracks, muted.nextMix, muted.nextSnapshot);
    expect(restored.muting).toBe(false);
    expect(restored.nextSnapshot).toBeNull();
    expect(restored.nextMix.vocals.muted).toBe(true);
    expect(restored.nextMix.drums.muted).toBe(true);
    expect(restored.nextMix.bass.muted).toBe(true);
    expect(restored.nextMix.guitar.muted).toBe(false);
    expect(restored.nextMix.piano.muted).toBe(false);
    expect(restored.nextMix.other.muted).toBe(false);
    expect(restored.nextMix.click.muted).toBe(false);
    expect(restored.nextMix.regencia.muted).toBe(false);

    // 3) All VS muted with no snapshot: opens all VS tracks cleanly
    const openedAll = computeVsMuteToggle(stageTracks, muted.nextMix, null);
    expect(openedAll.muting).toBe(false);
    expect(openedAll.nextSnapshot).toBeNull();
    expect(openedAll.nextMix.vocals.muted).toBe(false);
    expect(openedAll.nextMix.drums.muted).toBe(false);
    expect(openedAll.nextMix.bass.muted).toBe(false);
    expect(openedAll.nextMix.guitar.muted).toBe(false);
    expect(openedAll.nextMix.piano.muted).toBe(false);
    expect(openedAll.nextMix.other.muted).toBe(false);
  });

  it("computeVsMuteToggle preserves mono flags and defaults fallback mono to false", () => {
    const tracks = [
      {
        id: "bass",
        name: "Baixo",
        filename: "bass.wav",
        color: "#10b981",
        category: "stem" as const,
        default_volume: 1,
        default_pan: 0,
        muted: false,
        solo: false,
        duration_sec: 120,
        peaks: [],
      },
      {
        id: "guitar",
        name: "Guitarra",
        filename: "guitar.wav",
        color: "#38bdf8",
        category: "stem" as const,
        default_volume: 1,
        default_pan: 0,
        muted: false,
        solo: false,
        duration_sec: 120,
        peaks: [],
      },
    ];
    const muted = computeVsMuteToggle(
      tracks,
      { bass: { volume: 1, pan: 0, muted: false, solo: false, mono: true } },
      null
    );
    expect(muted.nextMix.bass.mono).toBe(true);
    expect(muted.nextMix.guitar.mono).toBe(false);

    const restored = computeVsMuteToggle(tracks, muted.nextMix, muted.nextSnapshot);
    expect(restored.nextMix.bass.mono).toBe(true);
    expect(restored.nextMix.guitar.mono).toBe(false);
  });
});
