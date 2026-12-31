/**
 * Exact TS mirror of engine/maestro_engine/loudness.py:compute_show_trim_db.
 */
export function computeShowTrimDb(
  loudnessLufs: number | null | undefined,
  truePeakDb: number | null | undefined,
  targetLufs: number | null | undefined,
  manualTrimDb = 0.0,
  ceilingDbtp = -1.0,
  limiterActive = false,
  maxBoostDb = 6.0
): number {
  const manual = Number.isFinite(manualTrimDb) ? manualTrimDb : 0.0;
  let rawDb: number;
  if (
    targetLufs === null ||
    targetLufs === undefined ||
    !Number.isFinite(targetLufs) ||
    loudnessLufs === null ||
    loudnessLufs === undefined ||
    !Number.isFinite(loudnessLufs)
  ) {
    rawDb = manual;
  } else {
    rawDb = targetLufs - loudnessLufs + manual;
  }

  let clamped = Math.max(-18.0, Math.min(12.0, rawDb));
  if (limiterActive) {
    clamped = Math.min(clamped, Math.max(0.0, Number.isFinite(maxBoostDb) ? maxBoostDb : 6.0));
  } else if (truePeakDb !== null && truePeakDb !== undefined && Number.isFinite(truePeakDb)) {
    const maxSafe = ceilingDbtp - truePeakDb;
    clamped = Math.min(clamped, maxSafe);
  }
  return Math.round(clamped * 100) / 100;
}

export function formatTrimDb(db: number): string {
  const rounded = Math.round(db * 10) / 10;
  const formatted = rounded.toFixed(1).replace(".", ",");
  return rounded > 0 ? `+${formatted} dB` : `${formatted} dB`;
}

export function formatLufsBadge(
  loudnessLufs: number | null | undefined,
  trimDb?: number | null
): string {
  if (loudnessLufs === null || loudnessLufs === undefined || !Number.isFinite(loudnessLufs)) {
    return "Análise pendente";
  }
  const lufsStr = loudnessLufs.toFixed(1).replace(".", ",");
  if (trimDb !== null && trimDb !== undefined && Number.isFinite(trimDb)) {
    return `${lufsStr} LUFS · ${formatTrimDb(trimDb)}`;
  }
  return `${lufsStr} LUFS`;
}

export interface EffectiveLoudness {
  loudnessLufs: number | null;
  truePeakDb: number | null;
}

/**
 * Resolves the best available integrated loudness & true peak for a project:
 * 1. Fresh post-DSP measurement (`!processed_loudness_dirty && processed_loudness_lufs != null`).
 * 2. Raw project measurement (`loudness_lufs`).
 * 3. Last-known post-DSP measurement if raw is missing, preventing trim drop to 0 dB while refreshing.
 */
export function resolveProjectEffectiveLoudness(
  project:
    | {
        loudness_lufs?: number | null;
        true_peak_db?: number | null;
        processed_loudness_lufs?: number | null;
        processed_true_peak_db?: number | null;
        processed_loudness_dirty?: boolean;
      }
    | null
    | undefined
): EffectiveLoudness {
  if (!project) {
    return { loudnessLufs: null, truePeakDb: null };
  }
  const hasProc =
    project.processed_loudness_lufs !== null &&
    project.processed_loudness_lufs !== undefined &&
    Number.isFinite(project.processed_loudness_lufs);
  const procPeak =
    project.processed_true_peak_db !== null &&
    project.processed_true_peak_db !== undefined &&
    Number.isFinite(project.processed_true_peak_db)
      ? project.processed_true_peak_db
      : null;
  const rawLufs =
    project.loudness_lufs !== null &&
    project.loudness_lufs !== undefined &&
    Number.isFinite(project.loudness_lufs)
      ? project.loudness_lufs
      : null;
  const rawPeak =
    project.true_peak_db !== null &&
    project.true_peak_db !== undefined &&
    Number.isFinite(project.true_peak_db)
      ? project.true_peak_db
      : null;

  if (!project.processed_loudness_dirty && hasProc) {
    return {
      loudnessLufs: project.processed_loudness_lufs as number,
      truePeakDb: procPeak ?? rawPeak,
    };
  }
  if (rawLufs !== null) {
    return { loudnessLufs: rawLufs, truePeakDb: rawPeak };
  }
  if (hasProc) {
    return {
      loudnessLufs: project.processed_loudness_lufs as number,
      truePeakDb: procPeak ?? rawPeak,
    };
  }
  return { loudnessLufs: null, truePeakDb: null };
}
