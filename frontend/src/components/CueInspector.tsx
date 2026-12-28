import React, { useMemo, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Loader2, Plus, RotateCcw, Trash2, Volume2 } from "lucide-react";
import type {
  CueCategory,
  CueEvent,
  RegenciaSettings,
  RegenciaSourceMode,
  TempoRegion,
  VoiceOption,
} from "../types";
import type { RegenciaSaveStatus } from "../hooks/useRegenciaAutoSave";
import { getVoiceLabel } from "../uiLabels";
import { computeCueTimes } from "../utils/timelineGrid";
import { NumericInput } from "./NumericInput";

export interface CueEditMeta {
  label: string;
  debounceMs: number;
  bucketKey?: string;
}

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
  extraHeadBeats?: number;
  regenciaSettings: RegenciaSettings;
  voices: VoiceOption[];
  autoSaveStatus: RegenciaSaveStatus;
  autoSaveError?: string | null;
  regionsDirty: boolean;
  isResettingCues: boolean;
  readOnly?: boolean;
  onSelectCue: (id: string) => void;
  onSeekToCue: (cue: CueEvent) => void;
  onChangeCues: (cues: CueEvent[], meta: CueEditMeta) => void;
  onChangeRegenciaSettings: (settings: RegenciaSettings, meta: CueEditMeta) => void;
  onPreviewVoice: (text: string) => void;
  onFlushAutoSave: () => void;
  onRetryAutoSave: () => void;
  onRequestResetCues: () => void;
  onApplyRegions?: () => void;
  onDiscardRegions?: () => void;
  hasOriginalRegencia?: boolean;
  activeRegenciaSource?: RegenciaSourceMode;
  onChangeRegenciaSource?: (source: RegenciaSourceMode) => void;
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
  extraHeadBeats = 0,
  regenciaSettings,
  voices,
  autoSaveStatus,
  autoSaveError,
  regionsDirty,
  isResettingCues,
  readOnly = false,
  onSelectCue,
  onSeekToCue,
  onChangeCues,
  onChangeRegenciaSettings,
  onPreviewVoice,
  onFlushAutoSave,
  onRetryAutoSave,
  onRequestResetCues,
  onApplyRegions,
  onDiscardRegions,
  hasOriginalRegencia = false,
  activeRegenciaSource = "generated",
  onChangeRegenciaSource,
}) => {
  const [filterCat, setFilterCat] = useState<string>("all");
  const lastNonEmptyTextRef = useRef<Map<string, string>>(new Map());

  const sortedCues = useMemo(() => {
    const filtered = filterCat === "all" ? cues : cues.filter((c) => c.category === filterCat);
    return [...filtered].sort((a, b) => a.event_bar - b.event_bar || a.event_beat - b.event_beat);
  }, [cues, filterCat]);

  const selected = cues.find((c) => c.id === selectedCueId) ?? sortedCues[0] ?? null;

  if (selected && selected.text.trim().length > 0) {
    lastNonEmptyTextRef.current.set(selected.id, selected.text);
  }

  const updateSelected = (patch: Partial<CueEvent>, meta: CueEditMeta) => {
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
      }),
      meta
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
    onChangeCues([...cues, newCue], {
      label: `Adicionar aviso (${newCue.display_label})`,
      debounceMs: 0,
    });
    onSelectCue(newCue.id);
  };

  const removeSelected = () => {
    if (!selected) return;
    onChangeCues(
      cues.filter((c) => c.id !== selected.id),
      { label: `Remover aviso (${selected.display_label})`, debounceMs: 0 }
    );
  };

  const handleFlushKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.currentTarget.blur();
      onFlushAutoSave();
    }
  };

  const handleCueTextBlur = () => {
    if (selected && selected.text.trim() === "") {
      const prev = lastNonEmptyTextRef.current.get(selected.id) ?? "Aviso";
      updateSelected(
        { text: prev, display_label: prev },
        { label: "Editar texto do aviso", debounceMs: 0 }
      );
      return;
    }
    onFlushAutoSave();
  };

  const controlsDisabled = readOnly || regionsDirty;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {regionsDirty && !readOnly && (
        <div className="regions-lock-banner" role="alert">
          <div style={{ display: "flex", alignItems: "flex-start", gap: 6 }}>
            <AlertCircle size={13} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>
              Você alterou o andamento das regiões. Aplique ou descarte antes de editar os avisos.
            </span>
          </div>
          {(onApplyRegions || onDiscardRegions) && (
            <div className="regions-lock-actions">
              {onApplyRegions && (
                <button type="button" className="btn btn-primary btn-sm" onClick={onApplyRegions}>
                  Aplicar andamento
                </button>
              )}
              {onDiscardRegions && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={onDiscardRegions}>
                  Descartar
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {hasOriginalRegencia && activeRegenciaSource === "original" && onChangeRegenciaSource && !readOnly && (
        <div className="regencia-source-hint" role="status">
          <span>
            Você está ouvindo a <strong>Regência Original</strong> importada. As edições abaixo
            alteram apenas a versão gerada.
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => onChangeRegenciaSource("generated")}
          >
            Ouvir Regência Gerada
          </button>
        </div>
      )}

      <div className={`regencia-autosave-bar status-${autoSaveStatus}`}>
        {autoSaveStatus === "saving" && (
          <>
            <Loader2 size={12} className="spin" />
            <span>Atualizando regência...</span>
          </>
        )}
        {autoSaveStatus === "realigning" && (
          <>
            <Loader2 size={12} className="spin" />
            <span>Realinhando pré-contagem...</span>
          </>
        )}
        {autoSaveStatus === "saved" && (
          <>
            <CheckCircle2 size={12} />
            <span>Regência salva</span>
          </>
        )}
        {autoSaveStatus === "error" && (
          <>
            <AlertCircle size={12} />
            <span title={autoSaveError ?? undefined}>Erro ao atualizar regência</span>
            <button type="button" className="btn-ghost" onClick={onRetryAutoSave}>
              Tentar novamente
            </button>
          </>
        )}
        {autoSaveStatus === "idle" && (
          <span className="autosave-idle-hint">Salvamento automático ativo</span>
        )}
      </div>

      <fieldset disabled={controlsDisabled} className="readonly-fieldset">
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
            onChange={(e) =>
              onChangeRegenciaSettings(
                { ...regenciaSettings, voice: e.target.value },
                { label: "Alterar voz da regência", debounceMs: 0 }
              )
            }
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
              onChangeRegenciaSettings(
                { ...regenciaSettings, include_count_in: e.target.checked },
                { label: "Alternar contagem falada", debounceMs: 0 }
              )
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
                onChangeRegenciaSettings(
                  {
                    ...regenciaSettings,
                    announce_track_name: e.target.checked,
                  },
                  { label: "Alternar anúncio do nome da música", debounceMs: 0 }
                )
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
                    onChangeRegenciaSettings(
                      {
                        ...regenciaSettings,
                        track_name_text: e.target.value,
                      },
                      {
                        label: "Editar texto do anúncio",
                        debounceMs: 450,
                        bucketKey: "regencia:track_name_text",
                      }
                    )
                  }
                  onBlur={onFlushAutoSave}
                  onKeyDown={handleFlushKeyDown}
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
                {extraAnnouncementBars}
                {extraHeadBeats > 0 ? ` · +${extraHeadBeats}t margem` : ""} · Total: {leadInBarsTotal} comp.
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
          <div className="section-heading" style={{ gap: 6, flexWrap: "nowrap" }}>
            <span style={{ whiteSpace: "nowrap" }}>Editar Aviso</span>
            <div style={{ display: "flex", gap: 6, flexShrink: 0, alignItems: "center" }}>
              <button
                className="btn btn-secondary btn-sm"
                style={{ height: 26, padding: "0 8px", flexShrink: 0 }}
                onClick={() => onPreviewVoice(selected.text)}
                title="Ouvir esta frase na voz selecionada"
              >
                <Volume2 size={12} /> Ouvir
              </button>
              <button
                className="btn btn-danger btn-sm"
                style={{ width: 26, height: 26, padding: 0, flexShrink: 0 }}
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
                updateSelected(
                  { text: e.target.value, display_label: e.target.value },
                  {
                    label: "Editar texto do aviso",
                    debounceMs: 450,
                    bucketKey: `cue:${selected.id}:text`,
                  }
                )
              }
              onBlur={handleCueTextBlur}
              onKeyDown={handleFlushKeyDown}
            />
          </div>

          <div className="field-grid">
            <div className="field">
              <label>Categoria</label>
              <select
                className="select"
                value={selected.category}
                onChange={(e) =>
                  updateSelected(
                    { category: e.target.value as CueCategory },
                    { label: "Alterar categoria do aviso", debounceMs: 0 }
                  )
                }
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
              <NumericInput
                className="input input-mono"
                min={0}
                max={8}
                step={0.5}
                decimals={1}
                value={selected.lead_beats}
                onChange={(lead) =>
                  updateSelected(
                    { lead_beats: lead },
                    {
                      label: "Alterar antecipação do aviso",
                      debounceMs: 450,
                      bucketKey: `cue:${selected.id}:lead_beats`,
                    }
                  )
                }
                onCommit={() => onFlushAutoSave()}
              />
            </div>
          </div>

          <div className="field-grid">
            <div className="field">
              <label>Compasso do Evento</label>
              <NumericInput
                className="input input-mono"
                min={1}
                max={totalBars}
                step={1}
                integer
                value={selected.event_bar}
                onChange={(bar) =>
                  updateSelected(
                    { event_bar: bar },
                    {
                      label: "Alterar compasso do aviso",
                      debounceMs: 450,
                      bucketKey: `cue:${selected.id}:event_bar`,
                    }
                  )
                }
                onCommit={() => onFlushAutoSave()}
              />
            </div>
            <div className="field">
              <label>Tempo no Compasso</label>
              <NumericInput
                className="input input-mono"
                min={1}
                max={
                  (regions.find((r) => selected.event_bar >= r.start_bar && selected.event_bar < r.end_bar)?.time_signature_num) ?? 6
                }
                step={1}
                integer
                value={selected.event_beat}
                onChange={(beat) =>
                  updateSelected(
                    { event_beat: beat },
                    {
                      label: "Alterar tempo do aviso",
                      debounceMs: 450,
                      bucketKey: `cue:${selected.id}:event_beat`,
                    }
                  )
                }
                onCommit={() => onFlushAutoSave()}
              />
            </div>
          </div>

          <label className="checkbox-row">
            <span>Aviso ativo na faixa de Regência</span>
            <input
              type="checkbox"
              checked={selected.enabled}
              onChange={(e) =>
                updateSelected(
                  { enabled: e.target.checked },
                  { label: "Ativar/desativar aviso", debounceMs: 0 }
                )
              }
            />
          </label>
        </div>
      )}

      {/* Cue List */}
      <div className="inspector-section">
        <div className="section-heading" style={{ gap: 6, flexWrap: "nowrap" }}>
          <span style={{ whiteSpace: "nowrap" }}>Todos os Avisos ({sortedCues.length})</span>
          <select
            className="select"
            style={{ width: 112, height: 26, padding: "0 22px 0 8px", fontSize: 11, flexShrink: 0 }}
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

        <button
          id="btn-reset-cues"
          type="button"
          className="btn btn-secondary btn-sm"
          style={{ width: "100%", height: 28 }}
          disabled={controlsDisabled || isResettingCues}
          onClick={onRequestResetCues}
          title="Restaurar os avisos detectados automaticamente mantendo voz e opções"
        >
          <RotateCcw size={12} />
          {isResettingCues ? "Restaurando..." : "Restaurar avisos automáticos"}
        </button>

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
    </div>
  );
};
