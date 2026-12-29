const SHARP_PC = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const FLAT_PC = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];

const PC_MAP: Record<string, number> = {
  C: 0, "B#": 0,
  "C#": 1, DB: 1,
  D: 2,
  "D#": 3, EB: 3,
  E: 4, FB: 4,
  F: 5, "E#": 5,
  "F#": 6, GB: 6,
  G: 7,
  "G#": 8, AB: 8,
  A: 9,
  "A#": 10, BB: 10,
  B: 11, CB: 11,
};

export const MUSICAL_KEY_OPTIONS: string[] = [
  "C", "C#", "Db", "D", "Eb", "E", "F", "F#", "Gb", "G", "Ab", "A", "Bb", "B",
  "Cm", "C#m", "Dm", "Ebm", "Em", "Fm", "F#m", "Gm", "G#m", "Am", "Bbm", "Bm",
];

// Exact 24-key canonical subset emitted by engine/maestro_engine/key_detector.py
export const CANONICAL_DETECTED_KEYS: readonly string[] = [
  "C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B",
  "Cm", "C#m", "Dm", "Ebm", "Em", "Fm", "F#m", "Gm", "G#m", "Am", "Bbm", "Bm",
];

/**
 * Unified key display resolver across ShowSetlistPanel and StageHud:
 * - Manual show item key override wins when present.
 * - Otherwise inherits project original musical_key and applies active transpose_semitones.
 */
export function resolveDisplayKey(
  originalKey: string | null | undefined,
  showItemKey: string | null | undefined,
  transposeSemitones?: number | null
): string | null {
  const override = (showItemKey ?? "").trim();
  if (override) return override;
  if (!originalKey || !originalKey.trim()) return null;
  const st = typeof transposeSemitones === "number" && Number.isFinite(transposeSemitones)
    ? Math.trunc(transposeSemitones)
    : 0;
  return st === 0 ? originalKey.trim() : transposeKeyLabel(originalKey.trim(), st);
}

/**
 * Mirror of engine/maestro_engine/pitch_transposer.py transpose_key_label.
 */
export function transposeKeyLabel(musicalKey: string | null | undefined, semitones: number): string | null {
  if (!musicalKey) return null;
  const cleaned = musicalKey.trim();
  if (!cleaned) return null;

  let isMinor = false;
  let root = cleaned;
  const lower = cleaned.toLowerCase();
  if (cleaned.length >= 2 && cleaned.endsWith("m") && !lower.endsWith("maj")) {
    isMinor = true;
    root = cleaned.slice(0, -1).trim();
  } else if (lower.endsWith("min")) {
    isMinor = true;
    root = cleaned.slice(0, -3).trim();
  } else if (lower.endsWith("maj")) {
    root = cleaned.slice(0, -3).trim();
  }

  const pc = PC_MAP[root.toUpperCase()];
  if (pc === undefined) return cleaned;

  const preferFlat = root.includes("b") && !root.includes("#");
  const targetPc = ((pc + Math.trunc(semitones)) % 12 + 12) % 12;
  const name = preferFlat ? FLAT_PC[targetPc] : SHARP_PC[targetPc];
  return isMinor ? `${name}m` : name;
}

export function formatSemitoneShift(semitones: number): string {
  const s = Math.trunc(semitones);
  if (s === 0) return "0 st";
  return s > 0 ? `+${s} st` : `${s} st`;
}
