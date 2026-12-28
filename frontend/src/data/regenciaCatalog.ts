import type { CueCategory } from "../types";

export const CATEGORY_LABELS: Record<CueCategory, string> = {
  contagem: "Contagem",
  estrutura: "Estrutura",
  entrada: "Entradas",
  solo: "Solo e Frase",
  virada: "Viradas e Pausas",
  frase: "Frase",
  pausa: "Pausa",
  andamento: "Dinâmica",
  personalizado: "Personalizado",
};

export interface RegenciaPresetItem {
  label: string;
  text: string;
  category: CueCategory;
  lead_beats: number;
  group: string;
}

export interface RegenciaPresetGroup {
  id: string;
  label: string;
  items: RegenciaPresetItem[];
}

export const REGENCIA_PRESET_GROUPS: RegenciaPresetGroup[] = [
  {
    id: "estrutura",
    label: "Estrutura",
    items: [
      { label: "Intro", text: "Intro", category: "estrutura", lead_beats: 2, group: "estrutura" },
      { label: "Parte A", text: "Parte A", category: "estrutura", lead_beats: 2, group: "estrutura" },
      { label: "Parte B", text: "Parte B", category: "estrutura", lead_beats: 2, group: "estrutura" },
      { label: "Parte C", text: "Parte C", category: "estrutura", lead_beats: 2, group: "estrutura" },
      { label: "Pré-refrão", text: "Pré-refrão", category: "estrutura", lead_beats: 2, group: "estrutura" },
      { label: "Refrão", text: "Refrão", category: "estrutura", lead_beats: 2, group: "estrutura" },
      { label: "Ponte", text: "Ponte", category: "estrutura", lead_beats: 2, group: "estrutura" },
      { label: "Final", text: "Final", category: "estrutura", lead_beats: 2, group: "estrutura" },
    ],
  },
  {
    id: "entradas",
    label: "Entradas",
    items: [
      { label: "Entra banda", text: "Entra banda", category: "entrada", lead_beats: 2, group: "entradas" },
      { label: "Entra bateria", text: "Entra bateria", category: "entrada", lead_beats: 2, group: "entradas" },
      { label: "Entra baixo", text: "Entra baixo", category: "entrada", lead_beats: 2, group: "entradas" },
      { label: "Entra voz", text: "Entra voz", category: "entrada", lead_beats: 2, group: "entradas" },
      { label: "Só voz", text: "Só voz", category: "entrada", lead_beats: 2, group: "entradas" },
      { label: "Só violão", text: "Só violão", category: "entrada", lead_beats: 2, group: "entradas" },
      { label: "À capela", text: "À capela", category: "entrada", lead_beats: 2, group: "entradas" },
    ],
  },
  {
    id: "dinamica",
    label: "Dinâmica",
    items: [
      { label: "Cresce", text: "Cresce", category: "andamento", lead_beats: 2, group: "dinamica" },
      { label: "Baixa", text: "Baixa", category: "andamento", lead_beats: 2, group: "dinamica" },
      { label: "Forte", text: "Forte", category: "andamento", lead_beats: 2, group: "dinamica" },
      { label: "Suave", text: "Suave", category: "andamento", lead_beats: 2, group: "dinamica" },
      { label: "Dobra", text: "Dobra", category: "andamento", lead_beats: 2, group: "dinamica" },
    ],
  },
  {
    id: "viradas",
    label: "Viradas e Pausas",
    items: [
      { label: "Virada", text: "Virada", category: "virada", lead_beats: 1.5, group: "viradas" },
      { label: "Breque", text: "Breque", category: "pausa", lead_beats: 2, group: "viradas" },
      { label: "Pausa", text: "Pausa", category: "pausa", lead_beats: 2, group: "viradas" },
      { label: "Segura", text: "Segura", category: "pausa", lead_beats: 2, group: "viradas" },
      { label: "Volta banda", text: "Volta banda", category: "pausa", lead_beats: 2, group: "viradas" },
    ],
  },
  {
    id: "solos",
    label: "Solo e Frase",
    items: [
      { label: "Solo guitarra", text: "Solo guitarra", category: "solo", lead_beats: 2, group: "solos" },
      { label: "Solo teclado", text: "Solo teclado", category: "solo", lead_beats: 2, group: "solos" },
      { label: "Solo baixo", text: "Solo baixo", category: "solo", lead_beats: 2, group: "solos" },
      { label: "Frase", text: "Frase", category: "frase", lead_beats: 2, group: "solos" },
      { label: "Convenção", text: "Convenção", category: "frase", lead_beats: 2, group: "solos" },
    ],
  },
  {
    id: "final",
    label: "Final e Repetições",
    items: [
      { label: "Repete", text: "Repete", category: "estrutura", lead_beats: 2, group: "final" },
      { label: "Última vez", text: "Última vez", category: "estrutura", lead_beats: 2, group: "final" },
      { label: "Fim no um", text: "Fim no um", category: "estrutura", lead_beats: 2, group: "final" },
      { label: "Final parado", text: "Final parado", category: "pausa", lead_beats: 2, group: "final" },
    ],
  },
];

export const ALL_PRESET_CUES: RegenciaPresetItem[] = REGENCIA_PRESET_GROUPS.flatMap((g) => g.items);
