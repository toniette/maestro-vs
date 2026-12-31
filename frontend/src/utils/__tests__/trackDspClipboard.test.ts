import { describe, expect, it, vi } from "vitest";
import { createDefaultTrackDsp } from "../dspParams";
import {
  clearTrackDspClipboard,
  copyTrackDsp,
  getTrackDspClipboard,
  pasteTrackDspNormalized,
  subscribeTrackDspClipboard,
} from "../trackDspClipboard";

describe("trackDspClipboard", () => {
  it("stores deep-cloned normalized snapshots isolated from source mutations", () => {
    clearTrackDspClipboard();
    const listener = vi.fn();
    const unsub = subscribeTrackDspClipboard(listener);

    const src = createDefaultTrackDsp();
    src.enabled = true;
    src.eq.enabled = true;
    src.eq.bands[0].gain_db = 4.5;
    src.polish.tune_hz = 0; // keep auto stem-tuning

    copyTrackDsp("Vocal", src);
    expect(listener).toHaveBeenCalledTimes(1);

    // Mutating original source must not affect clipboard
    src.eq.bands[0].gain_db = -9;
    const entry = getTrackDspClipboard();
    expect(entry?.sourceName).toBe("Vocal");
    expect(entry?.settings.eq.bands[0].gain_db).toBe(4.5);

    // Mutating pasted snapshot must not affect clipboard
    const pasted = pasteTrackDspNormalized();
    expect(pasted?.settings.polish.tune_hz).toBe(0);
    pasted!.settings.eq.bands[0].gain_db = 12;
    expect(getTrackDspClipboard()?.settings.eq.bands[0].gain_db).toBe(4.5);

    clearTrackDspClipboard();
    expect(getTrackDspClipboard()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
    unsub();
  });
});
