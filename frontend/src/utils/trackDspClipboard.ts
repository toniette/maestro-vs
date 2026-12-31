import type { TrackDspSettings } from "../types";
import { normalizeTrackDsp } from "./dspParams";

export interface TrackDspClipboardEntry {
  sourceName: string;
  settings: TrackDspSettings;
  copiedAt: number;
}

let clipboardEntry: TrackDspClipboardEntry | null = null;
const listeners = new Set<() => void>();

function notifyListeners() {
  for (const fn of listeners) fn();
}

export function copyTrackDsp(
  sourceName: string,
  settings: TrackDspSettings
): TrackDspClipboardEntry {
  const cloned = normalizeTrackDsp(settings);
  clipboardEntry = {
    sourceName,
    settings: cloned,
    copiedAt: Date.now(),
  };
  notifyListeners();
  return {
    sourceName: clipboardEntry.sourceName,
    settings: normalizeTrackDsp(clipboardEntry.settings),
    copiedAt: clipboardEntry.copiedAt,
  };
}

export function getTrackDspClipboard(): TrackDspClipboardEntry | null {
  if (!clipboardEntry) return null;
  return {
    sourceName: clipboardEntry.sourceName,
    settings: normalizeTrackDsp(clipboardEntry.settings),
    copiedAt: clipboardEntry.copiedAt,
  };
}

export function pasteTrackDspNormalized(): { sourceName: string; settings: TrackDspSettings } | null {
  if (!clipboardEntry) return null;
  return {
    sourceName: clipboardEntry.sourceName,
    settings: normalizeTrackDsp(clipboardEntry.settings),
  };
}

export function clearTrackDspClipboard(): void {
  if (!clipboardEntry) return;
  clipboardEntry = null;
  notifyListeners();
}

export function subscribeTrackDspClipboard(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
