export interface ShortcutItem {
  id: string;
  keys: string;
  comboIds: string[];
  scope: "global" | "studio" | "show" | "timeline";
  label: string;
}

export interface ShortcutGroup {
  id: string;
  title: string;
  items: ShortcutItem[];
}

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    id: "transport",
    title: "Transporte",
    items: [
      { id: "play_pause", keys: "Espaço", comboIds: ["space"], scope: "global", label: "Reproduzir / Pausar" },
      { id: "stop", keys: "Home / Enter", comboIds: ["home", "enter"], scope: "global", label: "Parar e voltar ao início" },
      { id: "bar_prev", keys: "←", comboIds: ["arrowleft"], scope: "global", label: "Voltar 1 compasso" },
      { id: "bar_next", keys: "→", comboIds: ["arrowright"], scope: "global", label: "Avançar 1 compasso" },
      { id: "bar_prev_4", keys: "Shift + ←", comboIds: ["shift+arrowleft"], scope: "global", label: "Voltar 4 compassos" },
      { id: "bar_next_4", keys: "Shift + →", comboIds: ["shift+arrowright"], scope: "global", label: "Avançar 4 compassos" },
      { id: "panic_fade", keys: "Shift + Esc", comboIds: ["shift+escape"], scope: "global", label: "Pânico (fade de emergência)" },
      { id: "loop", keys: "L", comboIds: ["l"], scope: "global", label: "Repetir parte atual" },
    ],
  },
  {
    id: "mixing",
    title: "Mixagem e Roteamento",
    items: [
      { id: "mute_click", keys: "C", comboIds: ["c"], scope: "global", label: "Silenciar / Ativar Click" },
      { id: "mute_regencia", keys: "R", comboIds: ["r"], scope: "global", label: "Silenciar / Ativar Regência" },
      { id: "mute_vocals", keys: "V", comboIds: ["v"], scope: "global", label: "Silenciar / Ativar Voz" },
      { id: "stage_split", keys: "P", comboIds: ["p"], scope: "global", label: "Saída de palco (E/D)" },
      { id: "pan_center", keys: "Shift + P", comboIds: ["shift+p"], scope: "global", label: "Centralizar balanço" },
      { id: "alt_reset", keys: "Alt + Clique", comboIds: ["alt+click"], scope: "timeline", label: "Restaurar volume (0 dB) ou balanço (C)" },
    ],
  },
  {
    id: "editing",
    title: "Edição e Histórico",
    items: [
      { id: "undo", keys: "Ctrl + Z", comboIds: ["mod+z"], scope: "global", label: "Desfazer" },
      { id: "redo", keys: "Ctrl + Shift + Z / Ctrl + Y", comboIds: ["mod+shift+z", "ctrl+y"], scope: "global", label: "Refazer" },
      { id: "save_all", keys: "Ctrl + S", comboIds: ["mod+s"], scope: "studio", label: "Aplicar alterações pendentes" },
      { id: "new_cue", keys: "N", comboIds: ["n"], scope: "studio", label: "Inserir aviso livre no compasso" },
      { id: "delete_cue", keys: "Delete", comboIds: ["delete"], scope: "studio", label: "Remover aviso selecionado" },
      { id: "escape", keys: "Esc", comboIds: ["escape"], scope: "global", label: "Cancelar arraste, fechar janela ou sair de tela cheia" },
    ],
  },
  {
    id: "navigation",
    title: "Navegação e Visualização",
    items: [
      { id: "zoom_in", keys: "+ / =", comboIds: ["+", "="], scope: "studio", label: "Aumentar zoom da linha do tempo" },
      { id: "zoom_out", keys: "-", comboIds: ["-"], scope: "studio", label: "Diminuir zoom da linha do tempo" },
      { id: "zoom_reset", keys: "0", comboIds: ["0"], scope: "studio", label: "Zoom padrão" },
      { id: "tab_regions", keys: "1", comboIds: ["1"], scope: "studio", label: "Aba Partes" },
      { id: "tab_cues", keys: "2", comboIds: ["2"], scope: "studio", label: "Aba Regência" },
      { id: "tab_export", keys: "3", comboIds: ["3"], scope: "studio", label: "Aba Saída" },
      { id: "toggle_mode", keys: "M", comboIds: ["m"], scope: "global", label: "Alternar Estúdio ↔ Show (parado)" },
      { id: "toggle_master_rack", keys: "Shift + M", comboIds: ["shift+m"], scope: "global", label: "Abrir / Fechar Painel Master" },
      { id: "show_prev", keys: "↑ / [", comboIds: ["arrowup", "["], scope: "show", label: "Música anterior (Modo Show)" },
      { id: "show_next", keys: "↓ / ]", comboIds: ["arrowdown", "]"], scope: "show", label: "Próxima música (Modo Show)" },
      { id: "open_import", keys: "Ctrl + O", comboIds: ["mod+o"], scope: "global", label: "Nova música (Importar)" },
      { id: "help", keys: "? / F1", comboIds: ["?", "f1"], scope: "global", label: "Abrir / Fechar mapa de atalhos" },
    ],
  },
];

export const SHORTCUT_BY_ID: Record<string, ShortcutItem> = Object.fromEntries(
  SHORTCUT_GROUPS.flatMap((group) => group.items.map((item) => [item.id, item]))
);

export function getShortcutKeys(id: string): string {
  return SHORTCUT_BY_ID[id]?.keys ?? "";
}

export function withShortcut(text: string, id: string): string {
  const keys = getShortcutKeys(id);
  return keys ? `${text} (${keys})` : text;
}

export function findShortcutConflicts(groups: ShortcutGroup[] = SHORTCUT_GROUPS): string[] {
  const seen = new Map<string, ShortcutItem>();
  const conflicts: string[] = [];

  for (const group of groups) {
    for (const item of group.items) {
      for (const combo of item.comboIds) {
        const key = combo.toLowerCase();
        const existing = seen.get(key);
        if (existing) {
          const overlaps =
            existing.scope === item.scope ||
            existing.scope === "global" ||
            item.scope === "global";
          if (overlaps) {
            conflicts.push(`${combo}: "${existing.label}" (${existing.scope}) vs "${item.label}" (${item.scope})`);
          }
        } else {
          seen.set(key, item);
        }
      }
    }
  }
  return conflicts;
}
