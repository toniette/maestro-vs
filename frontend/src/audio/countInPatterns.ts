import type { CueEvent, TempoRegion } from "../types";

export const COUNT_WORDS_PT = ["Um", "Dois", "Três", "Quatro", "Cinco", "Seis"] as const;

export const COUNT_IN_PATTERN_IDS = [
  "bar_1",
  "bars_2_half",
  "half_bar_last",
  "spaced_2",
] as const;

export type CountInPatternId = (typeof COUNT_IN_PATTERN_IDS)[number];

export const DEFAULT_COUNT_IN_PATTERN: CountInPatternId = "bar_1";

export const PATTERN_LABELS_PT: Record<CountInPatternId, string> = {
  bar_1: "1 compasso",
  bars_2_half: "2 compassos",
  half_bar_last: "Meio compasso (final)",
  spaced_2: "Espaçado (2 pulsos)",
};

export interface CountInStep {
  beat_offset: number;
  word: string;
}

const PATTERN_MATRIX: Record<CountInPatternId, Record<number, CountInStep[]>> = {
  bar_1: {
    2: [
      { beat_offset: 0, word: "Um" },
      { beat_offset: 1, word: "Dois" },
    ],
    3: [
      { beat_offset: 0, word: "Um" },
      { beat_offset: 1, word: "Dois" },
      { beat_offset: 2, word: "Três" },
    ],
    4: [
      { beat_offset: 0, word: "Um" },
      { beat_offset: 1, word: "Dois" },
      { beat_offset: 2, word: "Três" },
      { beat_offset: 3, word: "Quatro" },
    ],
    5: [
      { beat_offset: 0, word: "Um" },
      { beat_offset: 1, word: "Dois" },
      { beat_offset: 2, word: "Três" },
      { beat_offset: 3, word: "Quatro" },
      { beat_offset: 4, word: "Cinco" },
    ],
    6: [
      { beat_offset: 0, word: "Um" },
      { beat_offset: 1, word: "Dois" },
      { beat_offset: 2, word: "Três" },
      { beat_offset: 3, word: "Quatro" },
      { beat_offset: 4, word: "Cinco" },
      { beat_offset: 5, word: "Seis" },
    ],
  },
  bars_2_half: {
    2: [
      { beat_offset: 0, word: "Um" },
      { beat_offset: 2, word: "Um" },
      { beat_offset: 3, word: "Dois" },
    ],
    3: [
      { beat_offset: 0, word: "Um" },
      { beat_offset: 3, word: "Um" },
      { beat_offset: 4, word: "Dois" },
      { beat_offset: 5, word: "Três" },
    ],
    4: [
      { beat_offset: 0, word: "Um" },
      { beat_offset: 2, word: "Dois" },
      { beat_offset: 4, word: "Um" },
      { beat_offset: 5, word: "Dois" },
      { beat_offset: 6, word: "Três" },
      { beat_offset: 7, word: "Quatro" },
    ],
    5: [
      { beat_offset: 0, word: "Um" },
      { beat_offset: 3, word: "Dois" },
      { beat_offset: 5, word: "Um" },
      { beat_offset: 6, word: "Dois" },
      { beat_offset: 7, word: "Três" },
      { beat_offset: 8, word: "Quatro" },
      { beat_offset: 9, word: "Cinco" },
    ],
    6: [
      { beat_offset: 0, word: "Um" },
      { beat_offset: 3, word: "Quatro" },
      { beat_offset: 6, word: "Um" },
      { beat_offset: 7, word: "Dois" },
      { beat_offset: 8, word: "Três" },
      { beat_offset: 9, word: "Quatro" },
      { beat_offset: 10, word: "Cinco" },
      { beat_offset: 11, word: "Seis" },
    ],
  },
  half_bar_last: {
    2: [
      { beat_offset: 0, word: "Um" },
      { beat_offset: 1, word: "Dois" },
    ],
    3: [
      { beat_offset: 0, word: "Dois" },
      { beat_offset: 1, word: "Três" },
    ],
    4: [
      { beat_offset: 0, word: "Três" },
      { beat_offset: 1, word: "Quatro" },
    ],
    5: [
      { beat_offset: 0, word: "Três" },
      { beat_offset: 1, word: "Quatro" },
      { beat_offset: 2, word: "Cinco" },
    ],
    6: [
      { beat_offset: 0, word: "Quatro" },
      { beat_offset: 1, word: "Cinco" },
      { beat_offset: 2, word: "Seis" },
    ],
  },
  spaced_2: {
    2: [
      { beat_offset: 0, word: "Um" },
      { beat_offset: 1, word: "Dois" },
    ],
    3: [
      { beat_offset: 0, word: "Um" },
      { beat_offset: 1.5, word: "Dois" },
    ],
    4: [
      { beat_offset: 0, word: "Um" },
      { beat_offset: 2, word: "Dois" },
    ],
    5: [
      { beat_offset: 0, word: "Um" },
      { beat_offset: 3, word: "Dois" },
    ],
    6: [
      { beat_offset: 0, word: "Um" },
      { beat_offset: 3, word: "Dois" },
    ],
  },
};

export function normalizeCountInPattern(patternId?: string | null): CountInPatternId {
  if (patternId && (COUNT_IN_PATTERN_IDS as readonly string[]).includes(patternId)) {
    return patternId as CountInPatternId;
  }
  return DEFAULT_COUNT_IN_PATTERN;
}

export function bpmToCountInRate(bpm: number): string {
  return bpm < 115 ? "+0%" : "+22%";
}

export function expandCountInSteps(
  patternId: string | null | undefined,
  timeSignatureNum: number
): CountInStep[] {
  const pid = normalizeCountInPattern(patternId);
  const n = Math.max(1, Math.min(6, Math.round(timeSignatureNum)));
  const found = PATTERN_MATRIX[pid][n];
  if (found) return found.map((s) => ({ ...s }));
  return Array.from({ length: n }, (_, i) => ({
    beat_offset: i,
    word: COUNT_WORDS_PT[i] ?? String(i + 1),
  }));
}

export function getCountInSpanBeats(
  patternId: string | null | undefined,
  timeSignatureNum: number
): number {
  const pid = normalizeCountInPattern(patternId);
  const n = Math.max(1, Math.round(timeSignatureNum));
  if (pid === "bars_2_half") return 2 * n;
  if (pid === "half_bar_last") {
    if (n === 2 || n === 3 || n === 4) return 2;
    if (n === 5 || n === 6) return 3;
    return Math.max(1, Math.floor(n / 2));
  }
  return n;
}

export function formatCountInCanonicalText(patternId?: string | null): string {
  const normalized = normalizeCountInPattern(patternId);
  return `Contagem ${PATTERN_LABELS_PT[normalized]}`;
}

export function formatCountInDisplayLabel(
  patternId: string | null | undefined,
  timeSignatureNum: number,
  timeSignatureDen = 4
): string {
  const pid = normalizeCountInPattern(patternId);
  const n = Math.max(1, Math.round(timeSignatureNum));
  const d = Math.max(1, Math.round(timeSignatureDen));
  if (pid === "bar_1") return `Contagem ${n}/${d}`;
  if (pid === "bars_2_half") return `Contagem 2c (${n}/${d})`;
  if (pid === "half_bar_last") return `Contagem curta (${n}/${d})`;
  if (pid === "spaced_2") return `Contagem espaçada (${n}/${d})`;
  return `Contagem ${n}/${d}`;
}

export function formatCountInCompactLabel(
  patternId: string | null | undefined,
  timeSignatureNum: number,
  pxWidth: number
): string {
  const steps = expandCountInSteps(patternId, timeSignatureNum);
  const spanBeats = getCountInSpanBeats(patternId, timeSignatureNum);
  if (pxWidth < 46) return `${spanBeats}t`;
  const wordToNum: Record<string, string> = {
    Um: "1",
    Dois: "2",
    Três: "3",
    Quatro: "4",
    Cinco: "5",
    Seis: "6",
  };
  return steps.map((s) => wordToNum[s.word] ?? s.word).join("·");
}

function regionForBar(bar: number, regions: TempoRegion[]): TempoRegion {
  for (const reg of regions) {
    if (bar >= reg.start_bar && bar < reg.end_bar) return reg;
  }
  return bar < regions[0].start_bar ? regions[0] : regions[regions.length - 1];
}

export function advanceClickBeats(
  startBar: number,
  startBeat: number,
  beatOffset: number,
  regions: TempoRegion[]
): { bar: number; beat: number } {
  if (regions.length === 0) {
    return { bar: startBar === 0 ? 1 : startBar, beat: startBeat + beatOffset };
  }
  let bar = startBar === 0 ? 1 : Math.trunc(startBar);
  let beat = startBeat;
  let remaining = beatOffset;
  const eps = 1e-9;

  if (remaining < -eps) {
    let remBack = -remaining;
    while (remBack > eps) {
      const toBarStart = beat - 1;
      if (remBack <= toBarStart + eps) {
        beat = Math.max(1, beat - remBack);
        remBack = 0;
      } else {
        remBack -= toBarStart;
        const prevBar = bar === 1 ? -1 : bar - 1;
        const prevReg = regionForBar(prevBar, regions);
        const prevN = Math.max(1, prevReg.time_signature_num);
        remBack -= 1;
        bar = prevBar;
        beat = prevN;
        if (remBack < 0) {
          beat = prevN + remBack;
          remBack = 0;
        }
      }
    }
    return { bar, beat: Number(beat.toFixed(6)) };
  }

  while (remaining > eps) {
    const reg = regionForBar(bar, regions);
    const nBeats = Math.max(1, reg.time_signature_num);
    const roomToNextBar = nBeats + 1 - beat;
    if (roomToNextBar <= eps) {
      bar = bar === -1 ? 1 : bar + 1;
      beat = 1;
      continue;
    }
    if (remaining < roomToNextBar - eps) {
      beat += remaining;
      remaining = 0;
    } else {
      remaining -= roomToNextBar;
      bar = bar === -1 ? 1 : bar + 1;
      beat = 1;
    }
  }

  if (Math.abs(beat - Math.round(beat)) < 1e-6) {
    beat = Math.round(beat);
  } else {
    beat = Number(beat.toFixed(6));
  }
  return { bar, beat };
}

export function getPatternBlockSpanSec(
  startBar: number,
  startBeat: number,
  patternId: string | null | undefined,
  regions: TempoRegion[],
  barBeatToTime: (bar: number, beat: number, regs: TempoRegion[]) => number
): { startSec: number; endSec: number; endBar: number; endBeat: number; spanBeats: number } {
  const startReg = regions.length > 0 ? regionForBar(startBar, regions) : null;
  const nBeats = startReg ? startReg.time_signature_num : 4;
  const spanBeats = getCountInSpanBeats(patternId, nBeats);
  const endPos = advanceClickBeats(startBar, startBeat, spanBeats, regions);
  const startSec = barBeatToTime(startBar, startBeat, regions);
  const endSec = barBeatToTime(endPos.bar, endPos.beat, regions);
  return {
    startSec,
    endSec: Math.max(startSec, endSec),
    endBar: endPos.bar,
    endBeat: endPos.beat,
    spanBeats,
  };
}

export function extractRequiredCountInTokens(
  cues: CueEvent[],
  regions: TempoRegion[]
): Array<{ rate: string; text: string }> {
  if (regions.length === 0) return [];
  const seen = new Set<string>();
  const out: Array<{ rate: string; text: string }> = [];
  for (const cue of cues) {
    if (!cue.enabled || cue.cue_kind !== "count_in") continue;
    if (cue.event_bar === 0) continue;
    const startReg = regionForBar(cue.event_bar, regions);
    const steps = expandCountInSteps(cue.count_in_pattern, startReg.time_signature_num);
    for (const step of steps) {
      const pos = advanceClickBeats(cue.event_bar, cue.event_beat, step.beat_offset, regions);
      const localReg = regionForBar(pos.bar, regions);
      const rate = bpmToCountInRate(localReg.target_bpm);
      const key = `${rate}|${step.word.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ rate, text: step.word });
      }
    }
  }
  return out;
}
