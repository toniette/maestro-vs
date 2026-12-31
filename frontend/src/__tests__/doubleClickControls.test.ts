import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC_ROOT = path.resolve(__dirname, "..");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === "__tests__") continue;
      out.push(...walk(full));
    } else if (ent.name.endsWith(".tsx") || ent.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("System-wide double-click numeric entry guard", () => {
  it("forbids raw <input type=\"range\"> outside EditableSlider.tsx", () => {
    const offenders: string[] = [];
    for (const file of walk(SRC_ROOT)) {
      if (file.endsWith("EditableSlider.tsx")) continue;
      const content = fs.readFileSync(file, "utf8");
      if (/type\s*=\s*["']range["']/.test(content)) {
        offenders.push(path.relative(SRC_ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });
});
