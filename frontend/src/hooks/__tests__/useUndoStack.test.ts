import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UndoStackStore } from "../useUndoStack";

describe("UndoStackStore", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("supports push, undo, redo, and truncates future branch on new push", () => {
    const store = new UndoStackStore<number>(100);
    store.setScope("proj_a");
    expect(store.getSnapshot().canUndo).toBe(false);
    expect(store.getSnapshot().canRedo).toBe(false);

    store.push({ label: "Step 1", before: 0, after: 1 });
    store.push({ label: "Step 2", before: 1, after: 2 });
    expect(store.getSnapshot().canUndo).toBe(true);
    expect(store.getSnapshot().undoLabel).toBe("Step 2");

    const undone = store.undo();
    expect(undone).toEqual({ label: "Step 2", before: 1, after: 2 });
    expect(store.getSnapshot().canRedo).toBe(true);
    expect(store.getSnapshot().redoLabel).toBe("Step 2");

    store.push({ label: "Step 3", before: 1, after: 3 });
    expect(store.getSnapshot().canRedo).toBe(false);
    expect(store.getSnapshot().undoLabel).toBe("Step 3");
  });

  it("isolates scopes and caps history at maxDepth", () => {
    const store = new UndoStackStore<number>(3);
    store.setScope("proj_a");
    store.push({ label: "A1", before: 0, after: 1 });
    store.push({ label: "A2", before: 1, after: 2 });
    store.push({ label: "A3", before: 2, after: 3 });
    store.push({ label: "A4", before: 3, after: 4 });

    store.setScope("proj_b");
    expect(store.getSnapshot().canUndo).toBe(false);

    store.setScope("proj_a");
    let count = 0;
    while (store.undo()) count += 1;
    expect(count).toBe(3);
  });

  it("coalesces pointer gestures and supports cancelGesture", () => {
    const store = new UndoStackStore<number>(100);
    store.setScope("proj_g");

    store.beginGesture("drums:volume", 0.8);
    store.commitGesture("drums:volume", 0.4, "Ajustar volume (Bateria)");
    expect(store.getSnapshot().undoLabel).toBe("Ajustar volume (Bateria)");

    store.beginGesture("bass:volume", 0.9);
    expect(store.hasActiveGesture()).toBe(true);
    expect(store.cancelGesture()).toBe(0.9);
    expect(store.hasActiveGesture()).toBe(false);
  });

  it("coalesces rapid edits into one 400ms bucket and flushes on undo", () => {
    const store = new UndoStackStore<string>(100);
    store.setScope("proj_b");

    store.recordCoalesced("cue:1:text", "A", "AB", "Editar texto", 400);
    vi.advanceTimersByTime(200);
    store.recordCoalesced("cue:1:text", "AB", "ABC", "Editar texto", 400);
    expect(store.getSnapshot().canUndo).toBe(true);

    const entry = store.undo();
    expect(entry).toEqual({ label: "Editar texto", before: "A", after: "ABC" });
    expect(store.getSnapshot().canUndo).toBe(false);
    expect(store.getSnapshot().canRedo).toBe(true);
  });
});
