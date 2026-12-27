import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FORBIDDEN_UI_TERMS } from "../uiLabels";

function collectSourceFiles(): string[] {
  const srcDir = path.resolve(__dirname, "..");
  const compDir = path.join(srcDir, "components");
  const components = fs
    .readdirSync(compDir)
    .filter((f) => f.endsWith(".tsx"))
    .map((f) => path.join(compDir, f));
  return [path.join(srcDir, "App.tsx"), ...components];
}

function stripNonVisibleCode(content: string): string {
  // Remove block & line comments, import lines, console.* calls, and string enum values used in comparisons/keys
  return content
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/^\s*import\s+[\s\S]*?;$/gm, "")
    .replace(/console\.(log|error|warn|info)\([\s\S]*?\);/g, "");
}

function extractVisibleTextFragments(filePath: string): Array<{ line: number; text: string }> {
  const raw = fs.readFileSync(filePath, "utf8");
  const cleaned = stripNonVisibleCode(raw);
  const fragments: Array<{ line: number; text: string }> = [];

  const lines = cleaned.split(/\r?\n/);
  lines.forEach((lineText, idx) => {
    const trimmed = lineText.trim();
    // Skip attribute/enum keys like value="bs_roformer_cascade" or === "fast_dsp" or getEngineLabel("...")
    if (/^(value=|case |if\s*\(|return\s+["']|.*===\s*["']|.*!==\s*["']|getEngineLabel\(|resepEngine|setResepEngine)/.test(trimmed)) {
      return;
    }
    if (/^["']?(bs_roformer_cascade|bs_roformer_sw|htdemucs_6s|htdemucs|fast_dsp|bypass_identity|rubberband_r3|librosa_fallback|offline-espeak-pt-br)["']?/.test(trimmed)) {
      return;
    }

    // Extract JSX text between > and < (ignoring pure JS expressions)
    const jsxMatches = lineText.matchAll(/>([^<>{}]+)</g);
    for (const m of jsxMatches) {
      const txt = m[1].trim();
      if (txt) fragments.push({ line: idx + 1, text: txt });
    }

    // Extract user-facing string attributes: title=, placeholder=, aria-label=, label=
    const attrMatches = lineText.matchAll(/(?:title|placeholder|aria-label|label)=["']([^"']+)["']/g);
    for (const m of attrMatches) {
      const txt = m[1].trim();
      if (txt) fragments.push({ line: idx + 1, text: txt });
    }

    // Extract toast / message string literals
    if (/(showToast|stage:|error:|label:)\s*/.test(lineText)) {
      const strMatches = lineText.matchAll(/["'`]([^"'`]+)["'`]/g);
      for (const m of strMatches) {
        const txt = m[1].trim();
        if (txt && !/^(bs_roformer|htdemucs|fast_dsp)/.test(txt)) {
          fragments.push({ line: idx + 1, text: txt });
        }
      }
    }
  });

  return fragments;
}

describe("UI de-jargonization audit", () => {
  it("contains zero forbidden technical terms in visible UI labels", () => {
    const violations: string[] = [];

    // 1. Check all exported display strings inside uiLabels.ts (excluding FORBIDDEN_UI_TERMS itself)
    const uiLabelsRaw = fs.readFileSync(path.resolve(__dirname, "../uiLabels.ts"), "utf8");
    const afterForbidden = uiLabelsRaw.slice(uiLabelsRaw.indexOf("const ENGINE_LABELS"));
    const labelStrings = [...afterForbidden.matchAll(/:\s*"([^"]+)"/g)].map((m) => m[1]);
    for (const val of labelStrings) {
      const low = val.toLowerCase();
      for (const term of FORBIDDEN_UI_TERMS) {
        const rx = new RegExp(`(^|[^a-záéíóúâêôãõç])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-záéíóúâêôãõç]|$)`, "i");
        if (rx.test(low)) {
          violations.push(`uiLabels.ts: "${val}" matched "${term}"`);
        }
      }
    }

    // 2. Check App.tsx and all components/*.tsx
    for (const filePath of collectSourceFiles()) {
      const base = path.basename(filePath);
      const frags = extractVisibleTextFragments(filePath);
      for (const frag of frags) {
        const low = frag.text.toLowerCase();
        for (const term of FORBIDDEN_UI_TERMS) {
          const rx = new RegExp(`(^|[^a-záéíóúâêôãõç])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-záéíóúâêôãõç]|$)`, "i");
          if (rx.test(low)) {
            violations.push(`${base}:${frag.line}: "${frag.text}" matched "${term}"`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
