import type {
  ClickSettings,
  CueEvent,
  RegenciaSettings,
  TempoRegion,
  TrackDspSettings,
  TrackMixState,
  TrimSettings,
} from "../types";
import { computeCueTimes } from "../utils/timelineGrid";
import { historyDeepEqual, useUndoStack, type HistoryEntry } from "./useUndoStack";

export type StudioHistoryState =
  | { domain: "regencia"; cues: CueEvent[]; regencia: RegenciaSettings }
  | { domain: "regions"; regions: TempoRegion[] }
  | { domain: "click"; click: ClickSettings }
  | { domain: "trim"; trim: TrimSettings }
  | { domain: "mix"; mixStates: Record<string, TrackMixState>; masterVolume: number }
  | { domain: "track_dsp"; trackDsp: Record<string, TrackDspSettings> };

export function cloneStudioValue<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T;
}

export function studioValuesEqual(a: unknown, b: unknown): boolean {
  return historyDeepEqual(a, b);
}

/**
 * Re-projects stored cue musical coordinates (event_bar, event_beat, lead_beats)
 * onto the currently committed tempo regions when restoring undo/redo snapshots.
 */
export function recomputeCuesForRegions(
  cues: CueEvent[],
  regions: TempoRegion[]
): CueEvent[] {
  return cues.map((cue) => {
    const leadBeats = cue.cue_kind === "count_in" ? 0 : cue.lead_beats;
    const times = computeCueTimes(cue.event_bar, cue.event_beat, leadBeats, regions);
    return {
      ...cue,
      time_quant: times.time_quant,
      speak_time_quant: times.speak_time_quant,
    };
  });
}

export function useStudioHistory(activeProjectId: string | null) {
  const stack = useUndoStack<StudioHistoryState>(activeProjectId, 100);

  return {
    ...stack,
    pushRegencia: (
      label: string,
      before: { cues: CueEvent[]; regencia: RegenciaSettings },
      after: { cues: CueEvent[]; regencia: RegenciaSettings }
    ) => {
      stack.push({
        label,
        before: { domain: "regencia", cues: cloneStudioValue(before.cues), regencia: cloneStudioValue(before.regencia) },
        after: { domain: "regencia", cues: cloneStudioValue(after.cues), regencia: cloneStudioValue(after.regencia) },
      });
    },
    recordRegenciaCoalesced: (
      bucketKey: string,
      label: string,
      before: { cues: CueEvent[]; regencia: RegenciaSettings },
      after: { cues: CueEvent[]; regencia: RegenciaSettings },
      windowMs = 400
    ) => {
      stack.recordCoalesced(
        bucketKey,
        { domain: "regencia", cues: cloneStudioValue(before.cues), regencia: cloneStudioValue(before.regencia) },
        { domain: "regencia", cues: cloneStudioValue(after.cues), regencia: cloneStudioValue(after.regencia) },
        label,
        windowMs
      );
    },
    pushRegions: (label: string, before: TempoRegion[], after: TempoRegion[]) => {
      stack.push({
        label,
        before: { domain: "regions", regions: cloneStudioValue(before) },
        after: { domain: "regions", regions: cloneStudioValue(after) },
      });
    },
    recordRegionsCoalesced: (
      bucketKey: string,
      label: string,
      before: TempoRegion[],
      after: TempoRegion[]
    ) => {
      stack.recordCoalesced(
        bucketKey,
        { domain: "regions", regions: cloneStudioValue(before) },
        { domain: "regions", regions: cloneStudioValue(after) },
        label,
        400
      );
    },
    pushClick: (label: string, before: ClickSettings, after: ClickSettings) => {
      stack.push({
        label,
        before: { domain: "click", click: cloneStudioValue(before) },
        after: { domain: "click", click: cloneStudioValue(after) },
      });
    },
    beginClickGesture: (key: string, before: ClickSettings) => {
      stack.beginGesture(key, {
        domain: "click",
        click: cloneStudioValue(before),
      });
    },
    commitClickGesture: (key: string, label: string, after: ClickSettings) => {
      return stack.commitGesture(
        key,
        {
          domain: "click",
          click: cloneStudioValue(after),
        },
        label
      );
    },
    pushTrim: (label: string, before: TrimSettings, after: TrimSettings) => {
      stack.push({
        label,
        before: { domain: "trim", trim: cloneStudioValue(before) },
        after: { domain: "trim", trim: cloneStudioValue(after) },
      });
    },
    recordTrimCoalesced: (
      bucketKey: string,
      label: string,
      before: TrimSettings,
      after: TrimSettings
    ) => {
      stack.recordCoalesced(
        bucketKey,
        { domain: "trim", trim: cloneStudioValue(before) },
        { domain: "trim", trim: cloneStudioValue(after) },
        label,
        400
      );
    },
    beginTrimGesture: (key: string, before: TrimSettings) => {
      stack.beginGesture(key, {
        domain: "trim",
        trim: cloneStudioValue(before),
      });
    },
    commitTrimGesture: (key: string, label: string, after: TrimSettings) => {
      return stack.commitGesture(
        key,
        {
          domain: "trim",
          trim: cloneStudioValue(after),
        },
        label
      );
    },
    pushMix: (
      label: string,
      before: { mixStates: Record<string, TrackMixState>; masterVolume: number },
      after: { mixStates: Record<string, TrackMixState>; masterVolume: number }
    ) => {
      stack.push({
        label,
        before: {
          domain: "mix",
          mixStates: cloneStudioValue(before.mixStates),
          masterVolume: before.masterVolume,
        },
        after: {
          domain: "mix",
          mixStates: cloneStudioValue(after.mixStates),
          masterVolume: after.masterVolume,
        },
      });
    },
    recordMixCoalesced: (
      bucketKey: string,
      label: string,
      before: { mixStates: Record<string, TrackMixState>; masterVolume: number },
      after: { mixStates: Record<string, TrackMixState>; masterVolume: number }
    ) => {
      stack.recordCoalesced(
        bucketKey,
        {
          domain: "mix",
          mixStates: cloneStudioValue(before.mixStates),
          masterVolume: before.masterVolume,
        },
        {
          domain: "mix",
          mixStates: cloneStudioValue(after.mixStates),
          masterVolume: after.masterVolume,
        },
        label,
        400
      );
    },
    beginMixGesture: (
      key: string,
      before: { mixStates: Record<string, TrackMixState>; masterVolume: number }
    ) => {
      stack.beginGesture(key, {
        domain: "mix",
        mixStates: cloneStudioValue(before.mixStates),
        masterVolume: before.masterVolume,
      });
    },
    commitMixGesture: (
      key: string,
      label: string,
      after: { mixStates: Record<string, TrackMixState>; masterVolume: number }
    ) => {
      return stack.commitGesture(
        key,
        {
          domain: "mix",
          mixStates: cloneStudioValue(after.mixStates),
          masterVolume: after.masterVolume,
        },
        label
      );
    },
    pushTrackDsp: (
      label: string,
      before: Record<string, TrackDspSettings>,
      after: Record<string, TrackDspSettings>
    ) => {
      stack.push({
        label,
        before: { domain: "track_dsp", trackDsp: cloneStudioValue(before) },
        after: { domain: "track_dsp", trackDsp: cloneStudioValue(after) },
      });
    },
    recordTrackDspCoalesced: (
      bucketKey: string,
      label: string,
      before: Record<string, TrackDspSettings>,
      after: Record<string, TrackDspSettings>
    ) => {
      stack.recordCoalesced(
        bucketKey,
        { domain: "track_dsp", trackDsp: cloneStudioValue(before) },
        { domain: "track_dsp", trackDsp: cloneStudioValue(after) },
        label,
        400
      );
    },
    beginTrackDspGesture: (key: string, before: Record<string, TrackDspSettings>) => {
      stack.beginGesture(key, {
        domain: "track_dsp",
        trackDsp: cloneStudioValue(before),
      });
    },
    commitTrackDspGesture: (
      key: string,
      label: string,
      after: Record<string, TrackDspSettings>
    ) => {
      return stack.commitGesture(
        key,
        {
          domain: "track_dsp",
          trackDsp: cloneStudioValue(after),
        },
        label
      );
    },
  };
}

export type StudioUndoEntry = HistoryEntry<StudioHistoryState>;
