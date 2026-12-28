import { describe, expect, it } from "vitest";
import { findShortcutConflicts, SHORTCUT_GROUPS } from "../utils/shortcuts";

describe("shortcuts conflict audit (Wave 2/3)", () => {
  it("has zero overlapping shortcut conflicts including Shift+Esc Panic and global L loop", () => {
    expect(findShortcutConflicts(SHORTCUT_GROUPS)).toEqual([]);
  });

  it("exposes panic_fade on Shift+Esc", () => {
    const all = SHORTCUT_GROUPS.flatMap((g) => g.items);
    const panic = all.find((i) => i.id === "panic_fade");
    expect(panic?.comboIds).toContain("shift+escape");
    expect(panic?.scope).toBe("global");
  });
});
