import { describe, expect, it } from "vitest";
import type { JobProgress } from "../types";
import {
  MAX_NOTIFIED_JOB_IDS,
  detectTerminalTransitions,
  disambiguateBatchTitles,
  filterBatchAudioFiles,
  formatJobElapsed,
  getJobCompletionCta,
  getJobKindLabel,
  pruneNotifiedIds,
} from "../utils/jobHelpers";

function makeJob(overrides: Partial<JobProgress>): JobProgress {
  return {
    job_id: "j1",
    project_id: "p1",
    title: "Música Teste",
    kind: "import",
    status: "queued",
    stage: "Na fila",
    progress: 0,
    detail: "",
    ...overrides,
  };
}

describe("jobHelpers", () => {
  it("detects fresh terminal transitions and skips already-notified jobs", () => {
    const prev = [
      makeJob({ job_id: "j_run", status: "running" }),
      makeJob({ job_id: "j_old", status: "completed" }),
    ];
    const next = [
      makeJob({ job_id: "j_run", status: "completed" }),
      makeJob({ job_id: "j_fast", status: "completed" }), // fast demo completed before poll saw running
      makeJob({ job_id: "j_old", status: "completed" }),
    ];
    const notified = new Set(["j_old"]);

    const fresh = detectTerminalTransitions(prev, next, notified);
    expect(fresh.map((j) => j.job_id)).toEqual(["j_run", "j_fast"]);
  });

  it("prunes stale notified IDs absent from latest server snapshot", () => {
    const kept = pruneNotifiedIds(
      new Set(["j_stale", "j_keep"]),
      [makeJob({ job_id: "j_keep", status: "completed" })]
    );
    expect([...kept]).toEqual(["j_keep"]);
  });

  it("returns context-aware completion CTAs and kind labels", () => {
    const imp = makeJob({ kind: "import", project_id: "p_new", status: "completed" });
    const resepOther = makeJob({ kind: "reseparate", project_id: "p_other", status: "completed" });
    const resepSame = makeJob({ kind: "reseparate", project_id: "p_cur", status: "completed" });

    expect(getJobKindLabel(imp.kind)).toBe("Nova música");
    expect(getJobKindLabel(resepSame.kind)).toBe("Atualização de instrumentos");
    expect(getJobCompletionCta(imp, "p_cur")).toBe("Abrir música");
    expect(getJobCompletionCta(resepOther, "p_cur")).toBe("Abrir música atualizada");
    expect(getJobCompletionCta(resepSame, "p_cur")).toBe("Aplicar novos instrumentos");
  });

  it("formats elapsed duration cleanly from started_at and finished_at", () => {
    expect(
      formatJobElapsed("2026-12-27T10:00:00.000Z", "2026-12-27T10:02:05.000Z")
    ).toBe("02:05");
    expect(formatJobElapsed(null, null)).toBe("00:00");
  });

  it("shares MAX_NOTIFIED_JOB_IDS=150 and emits no terminal toast on atomic requeue", () => {
    expect(MAX_NOTIFIED_JOB_IDS).toBe(150);
    const prev = [makeJob({ job_id: "j_requeue", status: "running", attempt: 1 })];
    const next = [makeJob({ job_id: "j_requeue", status: "queued", attempt: 2, max_attempts: 3 })];
    expect(detectTerminalTransitions(prev, next, new Set())).toEqual([]);
  });

  it("disambiguates duplicate batch titles case-insensitively and filters unsupported files", () => {
    expect(disambiguateBatchTitles(["Song.mp3", "song.wav", "SONG.flac", "Other.m4a"])).toEqual([
      "Song",
      "song (2)",
      "SONG (3)",
      "Other",
    ]);
    const filtered = filterBatchAudioFiles([
      { name: "track1.wav" },
      { name: "notes.txt" },
      { name: "track2.MP3" },
      { name: "cover.png" },
    ]);
    expect(filtered.accepted.map((f) => f.name)).toEqual(["track1.wav", "track2.MP3"]);
    expect(filtered.ignoredCount).toBe(2);
  });
});
