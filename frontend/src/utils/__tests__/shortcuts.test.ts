import { describe, expect, it } from "vitest";
import { findShortcutConflicts, SHORTCUT_GROUPS } from "../shortcuts";

describe("shortcuts map", () => {
  it("contains all main shortcut categories with actions", () => {
    expect(SHORTCUT_GROUPS.length).toBe(4);
    for (const group of SHORTCUT_GROUPS) {
      expect(group.items.length).toBeGreaterThan(0);
      for (const item of group.items) {
        expect(item.keys.trim().length).toBeGreaterThan(0);
        expect(item.label.trim().length).toBeGreaterThan(0);
        expect(item.comboIds.length).toBeGreaterThan(0);
      }
    }
  });

  it("has zero conflicting key combinations across overlapping scopes", () => {
    expect(findShortcutConflicts(SHORTCUT_GROUPS)).toEqual([]);
  });
});
