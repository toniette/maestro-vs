import type {
  PartialTrackMixOverride,
  ShowItem,
  ShowTrackMixDefaults,
  StemTrackInfo,
  TrackMixState,
} from "../types";

/**
 * Pure 3-tier mixer resolver (OQ1 = A):
 * project track defaults -> show default_mix -> item sparse mix_overrides.
 * Always forces transient `solo: false` when switching/resolving songs.
 */
export function resolveShowTrackMix(
  tracks: StemTrackInfo[],
  defaultMix: Record<string, ShowTrackMixDefaults>,
  itemOverrides?: Record<string, PartialTrackMixOverride>
): Record<string, TrackMixState> {
  const out: Record<string, TrackMixState> = {};
  for (const tr of tracks) {
    const def = defaultMix[tr.id];
    const ov = itemOverrides?.[tr.id];
    out[tr.id] = {
      volume: ov?.volume ?? def?.volume ?? tr.default_volume,
      pan: ov?.pan ?? def?.pan ?? tr.default_pan,
      muted: ov?.muted ?? def?.muted ?? tr.muted ?? false,
      solo: false,
      mono: !GUIDE_TRACK_IDS.has(tr.id) && Boolean(ov?.mono ?? def?.mono ?? false),
    };
  }
  return out;
}

/**
 * Compute minimal sparse override patch relative to the base default state.
 * Never persists transient `solo`.
 */
export function computeTrackOverridePatch(
  existing: PartialTrackMixOverride | undefined,
  patch: Partial<TrackMixState>,
  baseDefault: ShowTrackMixDefaults
): PartialTrackMixOverride | undefined {
  const next: PartialTrackMixOverride = { ...(existing ?? {}) };
  if (patch.volume !== undefined) {
    if (Math.abs(patch.volume - baseDefault.volume) < 0.005) {
      delete next.volume;
    } else {
      next.volume = Number(patch.volume.toFixed(3));
    }
  }
  if (patch.pan !== undefined) {
    if (Math.abs(patch.pan - baseDefault.pan) < 0.01) {
      delete next.pan;
    } else {
      next.pan = Number(patch.pan.toFixed(2));
    }
  }
  if (patch.muted !== undefined) {
    if (patch.muted === baseDefault.muted) {
      delete next.muted;
    } else {
      next.muted = patch.muted;
    }
  }
  if (patch.mono !== undefined) {
    if (Boolean(patch.mono) === Boolean(baseDefault.mono)) {
      delete next.mono;
    } else {
      next.mono = Boolean(patch.mono);
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export interface NextPlayableResult {
  index: number;
  crossedDividerLabel: string | null;
  crossedBreak: boolean;
}

/**
 * Find the next playable song index strictly after `fromIdx`, skipping section/break dividers
 * and missing/deleted projects while capturing the last divider label crossed and whether
 * any "break" divider was crossed (used by Auto-Advance to halt cleanly).
 */
export function findNextPlayableSongIndex(
  items: ShowItem[],
  fromIdx: number,
  availableProjectIds: Set<string>
): NextPlayableResult {
  let crossedDividerLabel: string | null = null;
  let crossedBreak = false;
  for (let i = Math.max(0, fromIdx + 1); i < items.length; i++) {
    const item = items[i];
    if (item.type === "divider") {
      crossedDividerLabel = item.label;
      if (item.divider_kind === "break") crossedBreak = true;
      continue;
    }
    if (availableProjectIds.has(item.project_id)) {
      return { index: i, crossedDividerLabel, crossedBreak };
    }
  }
  return { index: -1, crossedDividerLabel, crossedBreak };
}

export function findPrevPlayableSongIndex(
  items: ShowItem[],
  fromIdx: number,
  availableProjectIds: Set<string>
): number {
  for (let i = Math.min(items.length - 1, fromIdx - 1); i >= 0; i--) {
    const item = items[i];
    if (item.type === "song" && availableProjectIds.has(item.project_id)) {
      return i;
    }
  }
  return -1;
}

const GUIDE_TRACK_IDS = new Set(["click", "regencia", "regencia_original"]);

/**
 * Compute an atomic VS mute toggle across all non-guide tracks.
 * When muting, captures the previous per-track mute map so unmuting restores
 * channels that were intentionally kept muted (e.g. Voz, Bateria, Baixo).
 */
export function computeVsMuteToggle(
  tracks: StemTrackInfo[],
  currentMix: Record<string, TrackMixState>,
  prevSnapshot: Record<string, boolean> | null
): {
  nextMix: Record<string, TrackMixState>;
  mutesByTrackId: Record<string, boolean>;
  nextSnapshot: Record<string, boolean> | null;
  muting: boolean;
} {
  const vsTracks = tracks.filter((t) => !GUIDE_TRACK_IDS.has(t.id));
  if (vsTracks.length === 0) {
    return { nextMix: currentMix, mutesByTrackId: {}, nextSnapshot: null, muting: false };
  }
  const allMuted = vsTracks.every((t) => Boolean(currentMix[t.id]?.muted));
  const nextMix: Record<string, TrackMixState> = { ...currentMix };
  const mutesByTrackId: Record<string, boolean> = {};

  if (!allMuted) {
    const snapshot: Record<string, boolean> = {};
    for (const tr of vsTracks) {
      const cur = currentMix[tr.id] ?? {
        volume: tr.default_volume,
        pan: tr.default_pan,
        muted: tr.muted ?? false,
        solo: false,
        mono: false,
      };
      snapshot[tr.id] = Boolean(cur.muted);
      nextMix[tr.id] = { ...cur, muted: true };
      mutesByTrackId[tr.id] = true;
    }
    return { nextMix, mutesByTrackId, nextSnapshot: snapshot, muting: true };
  }

  const canRestoreSnapshot =
    prevSnapshot !== null && vsTracks.some((tr) => prevSnapshot[tr.id] === false);
  for (const tr of vsTracks) {
    const cur = currentMix[tr.id] ?? {
      volume: tr.default_volume,
      pan: tr.default_pan,
      muted: tr.muted ?? false,
      solo: false,
      mono: false,
    };
    const nextMuted = canRestoreSnapshot ? Boolean(prevSnapshot![tr.id]) : false;
    nextMix[tr.id] = { ...cur, muted: nextMuted };
    mutesByTrackId[tr.id] = nextMuted;
  }
  return { nextMix, mutesByTrackId, nextSnapshot: null, muting: false };
}
