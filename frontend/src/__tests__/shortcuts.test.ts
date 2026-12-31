import { describe, expect, it } from "vitest";
import { findShortcutConflicts, getShortcutKeys, SHORTCUT_GROUPS, withShortcut } from "../utils/shortcuts";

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

  it("exposes toggle_master_rack on Shift+M", () => {
    const all = SHORTCUT_GROUPS.flatMap((g) => g.items);
    const master = all.find((i) => i.id === "toggle_master_rack");
    expect(master?.comboIds).toContain("shift+m");
    expect(master?.scope).toBe("global");
  });

  it("resolves tooltip shortcut labels for every defined shortcut", () => {
    for (const group of SHORTCUT_GROUPS) {
      for (const item of group.items) {
        const keys = getShortcutKeys(item.id);
        expect(keys.length).toBeGreaterThan(0);
        expect(withShortcut(item.label, item.id)).toBe(`${item.label} (${keys})`);
      }
    }
    expect(withShortcut("Ação sem atalho", "inexistente")).toBe("Ação sem atalho");
  });
});
