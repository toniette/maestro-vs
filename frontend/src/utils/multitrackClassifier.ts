import type { MultitrackRole } from "../types";

export interface ClassificationResult {
  role: MultitrackRole;
  confidence: number;
  needsReview: boolean;
}

const CLICK_TOKENS = new Set(["click", "klik", "clik", "metronome", "metronomo", "tick", "metron"]);
const CLICK_PHRASES = ["click track", "clicktrack", "bpm click", "temp click", "tick tack"];

const REGENCIA_PHRASES = [
  "voz guia",
  "voice guide",
  "guide track",
  "guia voz",
  "guia falada",
  "regencia original",
  "direcao musical",
  "cues track",
  "cue track",
];

const REGENCIA_TOKENS = new Set([
  "regencia",
  "guia",
  "guide",
  "md",
  "cue",
  "cues",
  "locucao",
  "direcao",
  "talkback",
  "countin",
  "contagem",
]);

const DRUMS_TOKENS = new Set([
  "drum",
  "drums",
  "bateria",
  "batera",
  "kick",
  "bumbo",
  "snare",
  "caixa",
  "hat",
  "hats",
  "hihat",
  "chimbal",
  "tom",
  "toms",
  "surdo",
  "overhead",
  "overheads",
  "oh",
  "cymbal",
  "cymbals",
  "prato",
  "pratos",
  "ride",
  "crash",
  "room",
  "perc",
  "percussion",
  "percussao",
  "conga",
  "bongo",
  "shaker",
  "pandeiro",
  "zabumba",
  "triangulo",
  "loop",
  "loops",
  "clap",
  "claps",
  "808",
  "kit",
]);

const BASS_TOKENS = new Set([
  "bass",
  "baixo",
  "sub",
  "subbass",
  "contrabaixo",
  "synthbass",
  "baixon",
  "bx",
]);

const GUITAR_TOKENS = new Set([
  "guitar",
  "guitars",
  "guitarra",
  "guitarras",
  "guita",
  "gtr",
  "gtrs",
  "violao",
  "violoes",
  "acoustic",
  "acustico",
  "acustica",
  "egtr",
  "agtr",
  "eletrica",
  "rhythm",
  "base",
  "leadgtr",
  "cavaquinho",
  "cavaco",
  "viola",
  "ukulele",
  "banjo",
  "bandolim",
  "dobro",
]);

const PIANO_TOKENS = new Set([
  "piano",
  "keys",
  "key",
  "keyboard",
  "keyboards",
  "teclado",
  "teclados",
  "tec",
  "kbd",
  "rhodes",
  "wurli",
  "wurlitzer",
  "organ",
  "orgao",
  "hammond",
  "clav",
  "clavinet",
  "nord",
  "sanfona",
  "acordeon",
  "acordeao",
  "accordion",
  "epiano",
  "ep",
]);

const VOCAL_TOKENS = new Set([
  "vocal",
  "vocals",
  "voz",
  "vozes",
  "vox",
  "lead",
  "cantor",
  "cantora",
  "coro",
  "backing",
  "backings",
  "bv",
  "bvs",
  "choir",
  "harmony",
  "harmonia",
  "segunda",
  "dupla",
  "vocalista",
  "acapella",
]);

const OTHER_EXPLICIT_TOKENS = new Set([
  "synth",
  "synths",
  "sintetizador",
  "pad",
  "pads",
  "string",
  "strings",
  "cordas",
  "violino",
  "violin",
  "cello",
  "brass",
  "metais",
  "horn",
  "horns",
  "sax",
  "saxofone",
  "trumpet",
  "trompete",
  "trombone",
  "flute",
  "flauta",
  "fx",
  "sfx",
  "effect",
  "effects",
  "efeito",
  "efeitos",
  "riser",
  "sweep",
  "ambient",
  "ambience",
  "atmosfera",
  "texture",
  "arp",
  "arpeggio",
  "arppeggio",
  "orchestra",
  "orquestra",
  "harp",
  "harpa",
  "bell",
  "bells",
  "chime",
  "pluck",
  "drone",
  "other",
  "outros",
  "outro",
  "extras",
  "extra",
  "misc",
]);

function normalizeStem(filename: string): { cleaned: string; tokens: Set<string> } {
  const base = filename.split(/[/\\]/).pop() ?? filename;
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ascii = stem.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  const spaced = ascii.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  const cleaned = spaced.replace(/[^a-z0-9]+/g, " ").trim();
  const tokens = new Set(cleaned ? cleaned.split(" ").filter(Boolean) : []);
  return { cleaned, tokens };
}

function hasAny(tokens: Set<string>, dict: Set<string>): boolean {
  for (const t of tokens) {
    if (dict.has(t)) return true;
  }
  return false;
}

export function classifyMultitrackFilename(filename: string): ClassificationResult {
  const { cleaned, tokens } = normalizeStem(filename);
  if (tokens.size === 0) {
    return { role: "other", confidence: 0.2, needsReview: true };
  }

  // 1) Click / Metronome
  if (hasAny(tokens, CLICK_TOKENS) || CLICK_PHRASES.some((p) => cleaned.includes(p))) {
    return { role: "discard_click", confidence: 0.98, needsReview: false };
  }

  // 2) Original Regência / Guide
  if (REGENCIA_PHRASES.some((p) => cleaned.includes(p)) || hasAny(tokens, REGENCIA_TOKENS)) {
    return { role: "regencia_original", confidence: 0.95, needsReview: false };
  }

  // 3) Lead guitar before vocal lead
  if (
    tokens.has("guitar") ||
    tokens.has("guitarra") ||
    tokens.has("gtr") ||
    tokens.has("violao")
  ) {
    return { role: "guitar", confidence: 0.93, needsReview: false };
  }

  if (hasAny(tokens, DRUMS_TOKENS)) {
    if (tokens.has("bass") || tokens.has("baixo")) {
      return { role: "bass", confidence: 0.9, needsReview: false };
    }
    return { role: "drums", confidence: 0.93, needsReview: false };
  }

  if (hasAny(tokens, BASS_TOKENS)) {
    return { role: "bass", confidence: 0.93, needsReview: false };
  }

  if (hasAny(tokens, GUITAR_TOKENS)) {
    return { role: "guitar", confidence: 0.9, needsReview: false };
  }

  if (hasAny(tokens, PIANO_TOKENS)) {
    return { role: "piano", confidence: 0.91, needsReview: false };
  }

  if (hasAny(tokens, VOCAL_TOKENS)) {
    if (tokens.size === 1 && tokens.has("lead")) {
      return { role: "other", confidence: 0.35, needsReview: true };
    }
    return { role: "vocals", confidence: 0.9, needsReview: false };
  }

  if (hasAny(tokens, OTHER_EXPLICIT_TOKENS)) {
    return { role: "other", confidence: 0.86, needsReview: false };
  }

  return { role: "other", confidence: 0.25, needsReview: true };
}
