import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FORBIDDEN_UI_TERMS } from "../uiLabels";

const IGNORED_DIRS = new Set(["__tests__", "fixtures", "node_modules"]);
const SCAN_SUBDIRS = ["components", "data", "utils", "hooks", "audio"];

function walkSourceFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(full));
    } else if (
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) &&
      !entry.name.includes(".test.")
    ) {
      results.push(full);
    }
  }
  return results;
}

function collectSourceFiles(): string[] {
  const srcDir = path.resolve(__dirname, "..");
  const topFiles = [path.join(srcDir, "App.tsx")].filter((p) => fs.existsSync(p));
  const nested = SCAN_SUBDIRS.flatMap((sub) => walkSourceFiles(path.join(srcDir, sub)));
  return [...topFiles, ...nested];
}

function stripNonVisibleCode(content: string): string {
  return content
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/^\s*import\s+[\s\S]*?;$/gm, "")
    .replace(/console\.(log|error|warn|info)\([\s\S]*?\);/g, "");
}

const KNOWN_INTERNAL_IDS =
  /^(bs_roformer_cascade|bs_roformer_sw|htdemucs_6s|htdemucs|fast_dsp|bypass_identity|rubberband_r3|librosa_fallback|offline-espeak-pt-br|offline-espeak-pt-br-v2|maestro_|\/api\/)/;

function extractVisibleTextFragments(filePath: string): Array<{ line: number; text: string }> {
  const raw = fs.readFileSync(filePath, "utf8");
  const cleaned = stripNonVisibleCode(raw);
  const fragments: Array<{ line: number; text: string }> = [];

  const lines = cleaned.split(/\r?\n/);
  lines.forEach((lineText, idx) => {
    const trimmed = lineText.trim();
    if (
      /^(value=|case |if\s*\(|.*===\s*["']|.*!==\s*["']|getEngineLabel\(|resepEngine|setResepEngine)/.test(
        trimmed
      )
    ) {
      return;
    }
    if (KNOWN_INTERNAL_IDS.test(trimmed)) return;

    // 1. JSX text between > and <
    for (const m of lineText.matchAll(/>([^<>{}]+)</g)) {
      const txt = m[1].trim();
      if (txt) fragments.push({ line: idx + 1, text: txt });
    }

    // 2. JSX string expressions {"..."}
    for (const m of lineText.matchAll(/\{\s*["'`]([^"'`]+)["'`]\s*\}/g)) {
      const txt = m[1].trim();
      if (txt && !KNOWN_INTERNAL_IDS.test(txt)) fragments.push({ line: idx + 1, text: txt });
    }

    // 3. User-facing JSX attributes
    for (const m of lineText.matchAll(
      /(?:title|placeholder|aria-label|label)=["']([^"']+)["']/g
    )) {
      const txt = m[1].trim();
      if (txt) fragments.push({ line: idx + 1, text: txt });
    }

    // 4. User-facing object properties & toast/error strings
    const propRegex =
      /\b(text|display_label|description|hint|subtitle|tooltip|message|warning|name|group|label|stage|error|detail)\s*:\s*["'`]([^"'`]+)["'`]/g;
    for (const m of lineText.matchAll(propRegex)) {
      const txt = m[2].trim();
      if (txt && !KNOWN_INTERNAL_IDS.test(txt) && !/^[a-z0-9_.-]+$/i.test(txt)) {
        fragments.push({ line: idx + 1, text: txt });
      }
    }

    if (/(showToast|toast|setError)\s*\(/.test(lineText)) {
      for (const m of lineText.matchAll(/["'`]([^"'`]+)["'`]/g)) {
        const txt = m[1].trim();
        if (txt && !KNOWN_INTERNAL_IDS.test(txt)) fragments.push({ line: idx + 1, text: txt });
      }
    }

    // 5. Display-helper return "..." statements containing spaces or non-ASCII PT-BR characters
    const retMatch = lineText.match(/^\s*return\s+["'`]([^"'`]+)["'`]\s*;?\s*$/);
    if (retMatch) {
      const txt = retMatch[1].trim();
      if (txt && (txt.includes(" ") || /[áéíóúâêôãõç]/i.test(txt)) && !KNOWN_INTERNAL_IDS.test(txt)) {
        fragments.push({ line: idx + 1, text: txt });
      }
    }
  });

  return fragments;
}

describe("UI de-jargonization audit", () => {
  it("contains zero forbidden technical terms in visible UI labels", () => {
    const violations: string[] = [];
    const srcRoot = path.resolve(__dirname, "..");

    // 1. Check all exported display strings AND return "..." statements inside uiLabels.ts
    //    (excluding FORBIDDEN_UI_TERMS itself). Note: "Google", "Google Drive", and "Google Colab"
    //    are explicitly allowlisted strictly inside CloudSettingsCard.tsx onboarding/disclosure copy.
    const uiLabelsRaw = fs.readFileSync(path.join(srcRoot, "uiLabels.ts"), "utf8");
    const afterForbidden = uiLabelsRaw.slice(uiLabelsRaw.indexOf("const ENGINE_LABELS"));
    const labelStrings = [
      ...[...afterForbidden.matchAll(/:\s*"([^"]+)"/g)].map((m) => m[1]),
      ...[...afterForbidden.matchAll(/return\s+"([^"]+)"/g)].map((m) => m[1]),
    ];
    for (const val of labelStrings) {
      const low = val.toLowerCase();
      for (const term of FORBIDDEN_UI_TERMS) {
        const rx = new RegExp(
          `(^|[^a-záéíóúâêôãõç])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-záéíóúâêôãõç]|$)`,
          "i"
        );
        if (rx.test(low)) {
          violations.push(`uiLabels.ts: "${val}" matched "${term}"`);
        }
      }
    }

    // 2. Recursively check App.tsx, components/, data/, utils/, hooks/, audio/
    for (const filePath of collectSourceFiles()) {
      const rel = path.relative(srcRoot, filePath);
      const frags = extractVisibleTextFragments(filePath);
      for (const frag of frags) {
        const low = frag.text.toLowerCase();
        for (const term of FORBIDDEN_UI_TERMS) {
          const rx = new RegExp(
            `(^|[^a-záéíóúâêôãõç])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-záéíóúâêôãõç]|$)`,
            "i"
          );
          if (rx.test(low)) {
            violations.push(`${rel}:${frag.line}: "${frag.text}" matched "${term}"`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
