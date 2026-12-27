import React, { useMemo, useState } from "react";
import { Plus, RefreshCw, Trash2, Volume2 } from "lucide-react";
import type { CueCategory, CueEvent, RegenciaSettings, TempoRegion, VoiceOption } from "../types";
import { getVoiceLabel } from "../uiLabels";
import { computeCueTimes } from "../utils/timelineGrid";

interface CueInspectorProps {
  cues: CueEvent[];
  regions: TempoRegion[];
  selectedCueId: string | null;
  currentBar: number;
  currentBeat: number;
  totalBars: number;
  countInBarsConfig: number;
  leadInBarsTotal: number;
  reusedAnnouncementBars: number;
  extraAnnouncementBars: number;
  regenciaSettings: RegenciaSettings;
  voices: VoiceOption[];
  dirty: boolean;
  isSaving: boolean;
  readOnly?: boolean;
  onSelectCue: (id: string) => void;
  onSeekToCue: (cue: CueEvent) => void;
  onChangeCues: (cues: CueEvent[]) => void;
  onChangeRegenciaSettings: (settings: RegenciaSettings) => void;
  onPreviewVoice: (text: string) => void;
  onApplyRegencia: () => void;
}

const PRESET_CUES: Array<{ label: string; text: string; category: CueCategory; lead: number }> = [
  { label: "Intro", text: "Intro", category: "estrutura", lead: 2 },
  { label: "Parte A", text: "Parte A", category: "estrutura", lead: 2 },
  { label: "Parte B", text: "Parte B", category: "estrutura", lead: 2 },
  { label: "Parte C", text: "Parte C", category: "estrutura", lead: 2 },
  { label: "Refrão", text: "Refrão", category: "estrutura", lead: 2 },
  { label: "Final", text: "Final", category: "estrutura", lead: 2 },
  { label: "Entra banda", text: "Entra banda", category: "entrada", lead: 2 },
  { label: "Entra bateria", text: "Entra bateria", category: "entrada", lead: 2 },
  { label: "Entra baixo", text: "Entra baixo", category: "entrada", lead: 2 },
  { label: "Entra voz", text: "Entra voz", category: "entrada", lead: 1.5 },
  { label: "Solo guitarra", text: "Solo de guitarra", category: "solo", lead: 2 },
  { label: "Solo teclado", text: "Solo de teclado", category: "solo", lead: 2 },
  { label: "Virada", text: "Virada", category: "virada", lead: 2 },
  { label: "Frase", text: "Frase de instrumentos", category: "frase", lead: 2 },
  { label: "Pausa", text: "Pausa", category: "pausa", lead: 2 },
  { label: "Volta banda", text: "Volta banda", category: "pausa", lead: 2 },
];

const CATEGORY_LABELS: Record<CueCategory, string> = {
  estrutura: "Estrutura",
  entrada: "Entrada",
  solo: "Solo",
  virada: "Virada",
  frase: "Frase",
  pausa: "Pausa",
  andamento: "Andamento",
  personalizado: "Personalizado",
};

export const CueInspector: React.FC<CueInspectorProps> = ({
  cues,
  regions,
  selectedCueId,
  currentBar,
  currentBeat,
  totalBars,
  countInBarsConfig,
  leadInBarsTotal,
  reusedAnnouncementBars,
  extraAnnouncementBars,
  regenciaSettings,
  voices,
  dirty,
  isSaving,
  readOnly = false,
  onSelectCue,
  onSeekToCue,
  onChangeCues,
  onChangeRegenciaSettings,
  onPreviewVoice,
  onApplyRegencia,
}) => {
  const [filterCat, setFilterCat] = useState<string>("all");

  const sortedCues = useMemo(() => {
    const filtered = filterCat === "all" ? cues : cues.filter((c) => c.category === filterCat);
    return [...filtered].sort((a, b) => a.event_bar - b.event_bar || a.event_beat - b.event_beat);
  }, [cues, filterCat]);

  const selected = cues.find((c) => c.id === selectedCueId) ?? sortedCues[0] ?? null;

  const updateSelected = (patch: Partial<CueEvent>) => {
    if (!selected) return;
    onChangeCues(
      cues.map((c) => {
        if (c.id !== selected.id) return c;
        const merged = { ...c, ...patch };
        if (
          patch.event_bar !== undefined ||
          patch.event_beat !== undefined ||
          patch.lead_beats !== undefined
        ) {
          const times = computeCueTimes(
            merged.event_bar,
            merged.event_beat,
            merged.lead_beats,
            regions
          );
          merged.time_quant = times.time_quant;
          merged.speak_time_quant = times.speak_time_quant;
        }
        return merged;
      })
    );
  };

  const addCueAtPlayhead = (preset?: { label: string; text: string; category: CueCategory; lead: number }) => {
    const bar = Math.max(1, Math.min(totalBars, currentBar));
    const beat = preset?.category === "virada" ? 3 : Math.max(1, currentBeat);
    const lead = preset?.lead ?? 2;
    const times = computeCueTimes(bar, beat, lead, regions);
    const newCue: CueEvent = {
      id: `cue_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      text: preset?.text ?? "Atenção",
      display_label: preset?.label ?? "Novo Aviso",
      category: preset?.category ?? "personalizado",
      event_bar: bar,
      event_beat: beat,
      lead_beats: lead,
      time_quant: times.time_quant,
      speak_time_quant: times.speak_time_quant,
      enabled: true,
      auto_detected: false,
      confidence: 1.0,
    };
    onChangeCues([...cues, newCue]);
    onSelectCue(newCue.id);
  };

  const removeSelected = () => {
    if (!selected) return;
    onChangeCues(cues.filter((c) => c.id !== selected.id));
  };

  return (
    <fieldset disabled={readOnly} className="readonly-fieldset">
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {/* Voice Settings */}
      <div className="inspector-section">
        <div className="section-heading">
          <span>Voz da Regência (PT-BR)</span>
        </div>

        <div className="field">
          <label>Voz da Regência</label>
          <select
            className="select"
            value={regenciaSettings.voice}
            onChange={(e) => onChangeRegenciaSettings({ ...regenciaSettings, voice: e.target.value })}
          >
            {(voices.length > 0
              ? voices
              : [{ id: "pt-BR-AntonioNeural", name: "Antônio", engine: "edge-tts" }]
            ).map((v) => (
              <option key={v.id} value={v.id} disabled={v.available === false}>
                {v.available === false
                  ? `${getVoiceLabel(v.id, v.name)} (indisponível)`
                  : getVoiceLabel(v.id, v.name)}
              </option>
            ))}
          </select>
        </div>

        <label className="checkbox-row">
          <span>Contagem falada no pré-compasso ("Um, dois, três, quatro")</span>
          <input
            type="checkbox"
            checked={regenciaSettings.include_count_in}
            onChange={(e) =>
              onChangeRegenciaSettings({ ...regenciaSettings, include_count_in: e.target.checked })
            }
          />
        </label>

        <div style={{ borderTop: "1px solid var(--border-subtle)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
          <label className="checkbox-row">
            <span>Anunciar nome da música no início</span>
            <input
              type="checkbox"
              checked={Boolean(regenciaSettings.announce_track_name)}
              onChange={(e) =>
                onChangeRegenciaSettings({
                  ...regenciaSettings,
                  announce_track_name: e.target.checked,
                })
              }
            />
          </label>

          {regenciaSettings.announce_track_name && (
            <>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  className="input"
                  maxLength={80}
                  placeholder="Ex.: Então Foge"
                  value={regenciaSettings.track_name_text ?? ""}
                  onChange={(e) =>
                    onChangeRegenciaSettings({
                      ...regenciaSettings,
                      track_name_text: e.target.value,
                    })
                  }
                />
                <button
                  className="btn btn-secondary btn-sm"
                  type="button"
                  disabled={!(regenciaSettings.track_name_text ?? "").trim()}
                  onClick={() => onPreviewVoice((regenciaSettings.track_name_text ?? "").trim())}
                  title="Ouvir anúncio da música"
                >
                  <Volume2 size={12} /> Ouvir
                </button>
              </div>
              <div style={{ fontSize: 10.5, color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
                Contagem: {countInBarsConfig} comp. · Reaproveita {reusedAnnouncementBars} · Adiciona{" "}
                {extraAnnouncementBars} · Total: {leadInBarsTotal} comp.
              </div>
            </>
          )}
        </div>
      </div>

      {/* Quick Insert Preset Cues */}
      <div className="inspector-section">
        <div className="section-heading">
          <span>Inserir Aviso no Compasso {Math.max(1, currentBar)}</span>
          <button className="btn btn-secondary btn-sm" onClick={() => addCueAtPlayhead()}>
            <Plus size={12} /> Livre
          </button>
        </div>
        <div className="preset-chips">
          {PRESET_CUES.map((p) => (
            <button
              key={p.label}
              className="preset-chip"
              onClick={() => addCueAtPlayhead(p)}
              title={`Adicionar "${p.text}" no compasso ${Math.max(1, currentBar)}`}
            >
              + {p.label}
            </button>
          ))}
        </div>
      </div>

      {/* Edit Selected Cue */}
      {selected && (
        <div className="inspector-section">
          <div className="section-heading">
            <span>Editar Aviso Selecionado</span>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => onPreviewVoice(selected.text)}
                title="Ouvir esta frase na voz selecionada"
              >
                <Volume2 size={12} /> Ouvir
              </button>
              <button
                className="btn btn-danger btn-sm"
                onClick={removeSelected}
                title="Remover aviso"
              >
                <Trash2 size={12} />
              </button>
            </div>
          </div>

          <div className="field">
            <label>Texto Falado na Regência</label>
            <input
              className="input"
              value={selected.text}
              onChange={(e) =>
                updateSelected({ text: e.target.value, display_label: e.target.value })
              }
            />
          </div>

          <div className="field-grid">
            <div className="field">
              <label>Categoria</label>
              <select
                className="select"
                value={selected.category}
                onChange={(e) => updateSelected({ category: e.target.value as CueCategory })}
              >
                {Object.entries(CATEGORY_LABELS).map(([k, lbl]) => (
                  <option key={k} value={k}>
                    {lbl}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>Antecipação (tempos)</label>
              <input
                type="number"
                className="input input-mono"
                min={0}
                max={8}
                step={0.5}
                value={selected.lead_beats}
                onChange={(e) => updateSelected({ lead_beats: Math.max(0, parseFloat(e.target.value) || 0) })}
              />
            </div>
          </div>

          <div className="field-grid">
            <div className="field">
              <label>Compasso do Evento</label>
              <input
                type="number"
                className="input input-mono"
                min={1}
                max={totalBars}
                value={selected.event_bar}
                onChange={(e) =>
                  updateSelected({
                    event_bar: Math.max(1, Math.min(totalBars, parseInt(e.target.value, 10) || 1)),
                  })
                }
              />
            </div>
            <div className="field">
              <label>Tempo no Compasso</label>
              <input
                type="number"
                className="input input-mono"
                min={1}
                max={
                  (regions.find((r) => selected.event_bar >= r.start_bar && selected.event_bar < r.end_bar)?.time_signature_num) ?? 6
                }
                step={1}
                value={selected.event_beat}
                onChange={(e) =>
                  updateSelected({ event_beat: Math.max(1, parseFloat(e.target.value) || 1) })
                }
              />
            </div>
          </div>

          <label className="checkbox-row">
            <span>Aviso ativo na faixa de Regência</span>
            <input
              type="checkbox"
              checked={selected.enabled}
              onChange={(e) => updateSelected({ enabled: e.target.checked })}
            />
          </label>
        </div>
      )}

      {/* Render Action */}
      <button
        id="btn-apply-regencia"
        className={`btn ${dirty ? "btn-primary" : "btn-emerald"}`}
        disabled={isSaving}
        onClick={onApplyRegencia}
      >
        <RefreshCw size={14} />
        {isSaving ? "Atualizando Regência..." : dirty ? "Salvar e Atualizar Regência" : "Atualizar Faixa de Regência"}
      </button>

      {/* Cue List */}
      <div className="inspector-section">
        <div className="section-heading">
          <span>Todos os Avisos ({sortedCues.length})</span>
          <select
            className="select"
            style={{ width: 124, padding: "2px 6px", fontSize: 11 }}
            value={filterCat}
            onChange={(e) => setFilterCat(e.target.value)}
          >
            <option value="all">Todas</option>
            {Object.entries(CATEGORY_LABELS).map(([k, lbl]) => (
              <option key={k} value={k}>
                {lbl}
              </option>
            ))}
          </select>
        </div>

        <div className="item-list">
          {sortedCues.map((c) => (
            <div
              key={c.id}
              className={`list-row ${selected?.id === c.id ? "selected" : ""}`}
              style={{ opacity: c.enabled ? 1 : 0.45 }}
              onClick={() => {
                onSelectCue(c.id);
                onSeekToCue(c);
              }}
            >
              <div className="list-row-left">
                <span className={`cue-flag cue-cat-${c.category}`} style={{ position: "static", padding: "1px 6px" }}>
                  {CATEGORY_LABELS[c.category]}
                </span>
                <div style={{ minWidth: 0 }}>
                  <div className="list-row-title">{c.text}</div>
                  <div className="list-row-sub">
                    c.{c.event_bar}:{c.event_beat} · -{c.lead_beats}t
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
      </div>
    </fieldset>
  );
};
