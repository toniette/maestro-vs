import { describe, expect, it } from "vitest";
import { clearShowOverrideKeys } from "../useShowMode";
import { computeTrackOverridePatch, resolveShowTrackMix } from "../../utils/showMix";
import type { ShowItem, StemTrackInfo } from "../../types";

describe("useShowMode helpers", () => {
  const tracks: StemTrackInfo[] = [
    {
      id: "click",
      name: "Click",
      filename: "click.wav",
      color: "#f59e0b",
      category: "guide",
      default_volume: 1,
      default_pan: -1,
      muted: false,
      solo: false,
      duration_sec: 120,
      peaks: [],
    },
    {
      id: "bass",
      name: "Baixo",
      filename: "bass.wav",
      color: "#10b981",
      category: "stem",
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
      category: "stem",
      default_volume: 1,
      default_pan: 0.2,
      muted: false,
      solo: false,
      duration_sec: 120,
      peaks: [],
    },
  ];

  it("clearShowOverrideKeys removes mono overrides alongside volume/pan/muted", () => {
    const items: ShowItem[] = [
      {
        id: "s1",
        type: "song",
        project_id: "p1",
        cached_title: "Song 1",
        notes: "",
        mix_overrides: {
          bass: { volume: 0.7, mono: true, muted: true },
          guitar: { mono: true, pan: -0.3 },
        },
      },
      {
        id: "d1",
        type: "divider",
        divider_kind: "section",
        label: "Bloco 2",
        notes: "",
      },
      {
        id: "s2",
        type: "song",
        project_id: "p2",
        cached_title: "Song 2",
        notes: "",
        mix_overrides: {
          bass: { mono: true },
        },
      },
    ];

    const cleared = clearShowOverrideKeys(items, ["bass"], ["volume", "pan", "muted", "mono"]);
    expect(cleared[0].type).toBe("song");
    if (cleared[0].type === "song") {
      expect(cleared[0].mix_overrides.bass).toBeUndefined();
      expect(cleared[0].mix_overrides.guitar).toEqual({ mono: true, pan: -0.3 });
    }
    expect(cleared[1]).toEqual(items[1]);
    if (cleared[2].type === "song") {
      expect(cleared[2].mix_overrides.bass).toBeUndefined();
    }
  });

  it("computeTrackOverridePatch persists mono diff and drops override matching default", () => {
    const base = { volume: 1, pan: 0, muted: false, mono: false };
    const patched = computeTrackOverridePatch(undefined, { mono: true }, base);
    expect(patched).toEqual({ mono: true });

    const reverted = computeTrackOverridePatch(patched, { mono: false }, base);
    expect(reverted).toBeUndefined();

    const monoBase = { volume: 1, pan: 0, muted: false, mono: true };
    const stereoOv = computeTrackOverridePatch(undefined, { mono: false }, monoBase);
    expect(stereoOv).toEqual({ mono: false });
  });

  it("resolveShowTrackMix masks mono on guide tracks and resolves mono on musical tracks", () => {
    const resolved = resolveShowTrackMix(
      tracks,
      {
        click: { volume: 1, pan: -1, muted: false, mono: true },
        bass: { volume: 0.9, pan: 0, muted: false, mono: true },
      },
      {
        guitar: { mono: true },
      }
    );
    expect(resolved.click.mono).toBe(false);
    expect(resolved.bass.mono).toBe(true);
    expect(resolved.guitar.mono).toBe(true);
  });
});
