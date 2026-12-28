import type { CueEvent, RegenciaSettings, TempoRegion } from "../types";

export const COUNT_WORDS_PT = ["Um", "Dois", "Três", "Quatro", "Cinco", "Seis"] as const;

export interface ScheduledRegenciaClip {
  phrase_key: string;
  text: string;
  rate: string;
  start_sec: number;
  max_duration_sec: number;
  gain: number;
}

export interface RegenciaScheduleInput {
  cues: CueEvent[];
  regions: TempoRegion[];
  settings: RegenciaSettings;
  lead_in_bars: number;
  count_in_bars_config: number;
  announcement_active: boolean;
  announcement_text: string;
  count_in_start_sec: number;
  total_duration_sec: number;
  clip_durations: Record<string, number>;
  announcement_is_beep?: boolean;
  total_lead_in_beats?: number;
}

export function normalizePhraseKey(rate: string, text: string): string {
  return `${(rate || "+0%").trim()}|${(text || "").trim().toLowerCase()}`;
}

function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

/**
 * Pure deterministic mirror of engine/maestro_engine/regencia_scheduler.py:build_regencia_schedule.
 * Schedules adjacent cues sequentially (+0.06s gap) as individual cached clips — NO 0.55s merge.
 */
export function buildRegenciaSchedule(input: RegenciaScheduleInput): ScheduledRegenciaClip[] {
  const {
    cues,
    regions,
    settings,
    lead_in_bars,
    count_in_bars_config,
    announcement_active,
    announcement_text,
    count_in_start_sec,
    total_duration_sec,
    clip_durations,
    announcement_is_beep = false,
    total_lead_in_beats,
  } = input;

  const totalLimit = Math.max(0, total_duration_sec);
  if (totalLimit <= 0) return [];

  const schedule: ScheduledRegenciaClip[] = [];
  let announcementEndSec = 0;

  // 0) Optional Track Name Announcement
  const annClean = (announcement_text || "").trim();
  if (announcement_active && !announcement_is_beep && annClean) {
    const pKey = normalizePhraseKey(settings.speech_rate, annClean);
    const dur = clip_durations[pKey] ?? 0;
    const safeMaxEnd = regions.length > 0 ? Math.max(0.05, count_in_start_sec - 0.08) : totalLimit;
    const maxDur = Math.max(0, Math.min(totalLimit, safeMaxEnd) - 0.05);
    if (dur > 0 && maxDur > 0) {
      schedule.push({
        phrase_key: pKey,
        text: annClean,
        rate: settings.speech_rate,
        start_sec: 0.05,
        max_duration_sec: round6(maxDur),
        gain: 1.0,
      });
      announcementEndSec = 0.05 + Math.min(dur, maxDur);
    }
  }

  // 1) Beat-synced spoken Count-In during the final pre-Bar-1 bar (auto-activates when total >= 1 bar)
  let occupiedUntilSec = announcementEndSec;
  const nBeatsFirst = regions.length > 0 ? regions[0].time_signature_num : 4;
  const effLeadInBeats =
    total_lead_in_beats !== undefined && total_lead_in_beats !== null
      ? Math.max(0, Math.round(total_lead_in_beats))
      : lead_in_bars * nBeatsFirst;
  const hasSpokenCountIn =
    Boolean(settings.include_count_in) &&
    effLeadInBeats >= nBeatsFirst &&
    regions.length > 0;

  if (hasSpokenCountIn) {
    const firstReg = regions[0];
    const beatDur = 60 / Math.max(30, firstReg.target_bpm);
    const nBeats = firstReg.time_signature_num;
    const words = COUNT_WORDS_PT.slice(0, nBeats);
    const barStartSec = Math.max(0, count_in_start_sec);
    for (let bIdx = 0; bIdx < words.length; bIdx++) {
      const startSec = barStartSec + bIdx * beatDur;
      if (startSec >= totalLimit) continue;
      const word = words[bIdx];
      const pKey = normalizePhraseKey("+18%", word);
      const dur = clip_durations[pKey] ?? 0.25;
      const maxDur = Math.min(beatDur * 0.85, totalLimit - startSec);
      if (maxDur <= 0) continue;
      schedule.push({
        phrase_key: pKey,
        text: word,
        rate: "+18%",
        start_sec: round6(startSec),
        max_duration_sec: round6(maxDur),
        gain: 0.95,
      });
      occupiedUntilSec = Math.max(
        occupiedUntilSec,
        Math.min(totalLimit, startSec + Math.min(dur, maxDur))
      );
    }
  }

  // 2) Active Cues (sequential, individual clips, deterministic anti-overlap)
  const activeCues = cues
    .filter((c) => c.enabled && (c.text || "").trim().length > 0 && c.time_quant < totalLimit)
    .sort((a, b) => {
      if (a.speak_time_quant !== b.speak_time_quant) return a.speak_time_quant - b.speak_time_quant;
      if (a.event_bar !== b.event_bar) return a.event_bar - b.event_bar;
      return a.event_beat - b.event_beat;
    });

  const announceGuardSec = announcementEndSec > 0 ? announcementEndSec + 0.15 : 0;
  let lastEndSec = occupiedUntilSec;

  for (const cue of activeCues) {
    let tSpeak = cue.speak_time_quant;
    if (cue.event_bar === 1) {
      if (announcement_active && tSpeak < announceGuardSec) {
        const freeSlotEnd = hasSpokenCountIn
          ? count_in_start_sec - 0.15
          : regions.length > 0
            ? regions[0].start_time_quant - 0.15
            : 0;
        if (announceGuardSec + 0.35 <= freeSlotEnd) {
          tSpeak = announceGuardSec;
        } else {
          continue;
        }
      } else if (hasSpokenCountIn) {
        const freeBeforeCountIn = count_in_start_sec;
        if (freeBeforeCountIn < 0.45 && cue.category === "estrutura") {
          continue;
        }
        if (tSpeak < occupiedUntilSec) {
          if (freeBeforeCountIn >= 0.45 && !announcement_active) {
            tSpeak = 0.05;
          } else {
            continue;
          }
        }
      }
    }
    if (tSpeak >= totalLimit) continue;

    let startSec = tSpeak >= lastEndSec - 0.8 ? Math.max(tSpeak, lastEndSec + 0.06) : tSpeak;
    if (announcement_active && startSec < announceGuardSec) {
      startSec = announceGuardSec;
    }
    if (startSec >= totalLimit) continue;

    const cueText = cue.text.trim();
    const pKey = normalizePhraseKey(settings.speech_rate, cueText);
    const dur = clip_durations[pKey] ?? 0.5;
    const maxDur = Math.max(0, totalLimit - startSec);
    if (maxDur <= 0) continue;

    schedule.push({
      phrase_key: pKey,
      text: cueText,
      rate: settings.speech_rate,
      start_sec: round6(startSec),
      max_duration_sec: round6(maxDur),
      gain: 1.0,
    });
    lastEndSec = Math.max(lastEndSec, Math.min(totalLimit, startSec + Math.min(dur, maxDur)));
  }

  return schedule;
}

/**
 * Composite a 900-bin timeline waveform purely in memory from cached 30Hz per-clip mini_peaks (<1ms).
 */
export function composeRegenciaPeaks(
  schedule: ScheduledRegenciaClip[],
  miniPeaksByKey: Record<string, number[]>,
  totalDurationSec: number,
  volume = 1.0,
  numPoints = 900,
  binsPerSec = 30
): number[] {
  const nPts = Math.max(1, Math.round(numPoints));
  const peaks = new Array<number>(nPts).fill(0);
  const totalDur = Math.max(1e-6, totalDurationSec);
  const vol = Math.max(0, volume);

  for (const clip of schedule) {
    const mp = miniPeaksByKey[clip.phrase_key];
    if (!mp || mp.length === 0) continue;
    const clipDur = Math.min(mp.length / binsPerSec, clip.max_duration_sec);
    if (clipDur <= 0) continue;
    const nMp = Math.min(mp.length, Math.max(1, Math.round(clipDur * binsPerSec)));
    const scale = Math.min(1, clip.gain * vol);

    for (let i = 0; i < nMp; i++) {
      const val = mp[i] * scale;
      if (val <= 0) continue;
      const t0 = clip.start_sec + i / binsPerSec;
      const t1 = Math.min(clip.start_sec + clipDur, clip.start_sec + (i + 1) / binsPerSec);
      const idx0 = Math.max(0, Math.min(nPts - 1, Math.floor((t0 / totalDur) * nPts)));
      const idx1 = Math.max(idx0, Math.min(nPts - 1, Math.floor((t1 / totalDur) * nPts)));
      for (let j = idx0; j <= idx1; j++) {
        if (val > peaks[j]) peaks[j] = val;
      }
    }
  }

  return peaks.map((p) => Math.round(Math.min(1, p) * 10000) / 10000);
}
