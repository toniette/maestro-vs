import React, { useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Plus,
  RotateCcw,
  Trash2,
  Volume2,
} from "lucide-react";
import type {
  CueCategory,
  CueEvent,
  RegenciaSettings,
  RegenciaSourceMode,
  TempoRegion,
  VoiceOption,
} from "../types";
import type { RegenciaSaveStatus } from "../hooks/useRegenciaAutoSave";
import {
  COUNT_IN_PATTERN_IDS,
  DEFAULT_COUNT_IN_PATTERN,
  PATTERN_LABELS_PT,
  bpmToCountInRate,
  expandCountInSteps,
  formatCountInCanonicalText,
  formatCountInDisplayLabel,
  normalizeCountInPattern,
  type CountInPatternId,
} from "../audio/countInPatterns";
import { CATEGORY_LABELS, REGENCIA_PRESET_GROUPS } from "../data/regenciaCatalog";
import { getVoiceLabel } from "../uiLabels";
import { beatsBeforeBar1ToBarBeat, computeCueTimes } from "../utils/timelineGrid";
import { withShortcut } from "../utils/shortcuts";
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
  leadInBeatsTotal?: number;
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
  outOfWindowCueIds?: string[];
  suppressedCueIds?: string[];
  onSelectCue: (id: string) => void;
  onSeekToCue: (cue: CueEvent) => void;
  onChangeCues: (cues: CueEvent[], meta: CueEditMeta) => void;
  onChangeRegenciaSettings: (settings: RegenciaSettings, meta: CueEditMeta) => void;
  onPreviewVoice: (text: string) => void;
  onPreviewCountIn?: (steps: Array<{ word: string; rate: string; beatOffset: number }>, bpm: number) => void;
  onFlushAutoSave: () => void;
  onRetryAutoSave: () => void;
  onRequestResetCues: () => void;
  onApplyRegions?: () => void;
  onDiscardRegions?: () => void;
  hasOriginalRegencia?: boolean;
  activeRegenciaSource?: RegenciaSourceMode;
  onChangeRegenciaSource?: (source: RegenciaSourceMode) => void;
}

export const CueInspector: React.FC<CueInspectorProps> = ({
  cues,
  regions,
  selectedCueId,
  currentBar,
  currentBeat,
  totalBars,
  countInBarsConfig,
  leadInBarsTotal,
  leadInBeatsTotal = 0,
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
  outOfWindowCueIds = [],
  suppressedCueIds = [],
  onSelectCue,
  onSeekToCue,
  onChangeCues,
  onChangeRegenciaSettings,
  onPreviewVoice,
  onPreviewCountIn,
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
  const [activePresetGroup, setActivePresetGroup] = useState<string>("estrutura");
  const lastNonEmptyTextRef = useRef<Map<string, string>>(new Map());

  const outSet = useMemo(() => new Set(outOfWindowCueIds), [outOfWindowCueIds]);
  const suppressedSet = useMemo(() => new Set(suppressedCueIds), [suppressedCueIds]);

  const firstReg = regions[0] ?? null;
  const firstNBeats = firstReg ? Math.max(1, firstReg.time_signature_num) : 4;
  const firstDen = firstReg ? Math.max(1, firstReg.time_signature_den) : 4;
  const minNegPos = leadInBeatsTotal > 0 ? beatsBeforeBar1ToBarBeat(leadInBeatsTotal, firstNBeats) : null;
  const minNegBar = minNegPos ? minNegPos.bar : 1;
  const minNegBeat = minNegPos ? minNegPos.beat : 1;

  const sortedCues = useMemo(() => {
    const filtered = filterCat === "all" ? cues : cues.filter((c) => c.category === filterCat);
    return [...filtered].sort((a, b) => {
      if (a.event_bar !== b.event_bar) return a.event_bar - b.event_bar;
      return a.event_beat - b.event_beat;
    });
  }, [cues, filterCat]);

  const selected = cues.find((c) => c.id === selectedCueId) ?? sortedCues[0] ?? null;

  if (selected && selected.text.trim().length > 0) {
    lastNonEmptyTextRef.current.set(selected.id, selected.text);
  }

  const regionForBar = (bar: number): TempoRegion | null => {
    if (!regions.length) return null;
    for (const r of regions) {
      if (bar >= r.start_bar && bar < r.end_bar) return r;
    }
    return bar < regions[0].start_bar ? regions[0] : regions[regions.length - 1];
  };

  const updateSelected = (patch: Partial<CueEvent>, meta: CueEditMeta) => {
    if (!selected) return;
    onChangeCues(
      cues.map((c) => {
        if (c.id !== selected.id) return c;
        const merged = { ...c, ...patch };
        if (merged.event_bar === 0) {
          merged.event_bar = c.event_bar < 0 ? -1 : 1;
        }
        const targetReg = regionForBar(merged.event_bar);
        const maxBeatForBar = Math.max(1, targetReg?.time_signature_num ?? firstNBeats);
        const minBeatForBar =
          leadInBeatsTotal > 0 && merged.event_bar === minNegBar ? minNegBeat : 1;
        merged.event_beat = Math.max(minBeatForBar, Math.min(maxBeatForBar, merged.event_beat));
        if (merged.cue_kind === "count_in") {
          const pat = normalizeCountInPattern(merged.count_in_pattern);
          merged.count_in_pattern = pat;
          merged.category = "contagem";
          merged.lead_beats = 0;
          merged.text = formatCountInCanonicalText(pat);
          merged.display_label = formatCountInDisplayLabel(
            pat,
            targetReg?.time_signature_num ?? firstNBeats,
            targetReg?.time_signature_den ?? firstDen
          );
        }
        if (
          patch.event_bar !== undefined ||
          patch.event_beat !== undefined ||
          patch.lead_beats !== undefined ||
          patch.count_in_pattern !== undefined
        ) {
          const times = computeCueTimes(
            merged.event_bar,
            merged.event_beat,
            merged.cue_kind === "count_in" ? 0 : merged.lead_beats,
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

  const resolveInsertBar = (): number => {
    if (currentBar === 0) return 1;
    if (currentBar < 0) {
      return leadInBeatsTotal > 0 ? Math.max(minNegBar, currentBar) : 1;
    }
    return Math.min(Math.max(1, totalBars), currentBar);
  };

  const addCueAtPlayhead = (preset?: {
    label: string;
    text: string;
    category: CueCategory;
    lead_beats: number;
  }) => {
    const bar = resolveInsertBar();
    const reg = regionForBar(bar);
    const nBeats = reg?.time_signature_num ?? firstNBeats;
    const beat =
      preset?.category === "virada"
        ? Math.min(3, nBeats)
        : Math.max(1, Math.min(nBeats, currentBeat));
    const lead = preset?.lead_beats ?? 2;
    const times = computeCueTimes(bar, beat, lead, regions);
    const newCue: CueEvent = {
      id: `cue_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      text: preset?.text ?? "Atenção",
      display_label: preset?.label ?? "Novo Aviso",
      category: preset?.category ?? "personalizado",
      cue_kind: "spoken",
      count_in_pattern: null,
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

  const addCountInAtPlayhead = () => {
    const bar = resolveInsertBar();
    const reg = regionForBar(bar);
    const nBeats = reg?.time_signature_num ?? firstNBeats;
    const den = reg?.time_signature_den ?? firstDen;
    const pat = DEFAULT_COUNT_IN_PATTERN;
    const beat = 1;
    const times = computeCueTimes(bar, beat, 0, regions);
    const newCue: CueEvent = {
      id: `cue_ci_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      text: formatCountInCanonicalText(pat),
      display_label: formatCountInDisplayLabel(pat, nBeats, den),
      category: "contagem",
      cue_kind: "count_in",
      count_in_pattern: pat,
      event_bar: bar,
      event_beat: beat,
      lead_beats: 0,
      time_quant: times.time_quant,
      speak_time_quant: times.speak_time_quant,
      enabled: true,
      auto_detected: false,
      confidence: 1.0,
    };
    onChangeCues([...cues, newCue], {
      label: `Adicionar contagem (${bar}:${beat})`,
      debounceMs: 0,
    });
    onSelectCue(newCue.id);
  };

  const moveSelectedIntoWindow = () => {
    if (!selected) return;
    const targetBar = leadInBeatsTotal >= firstNBeats ? -1 : 1;
    updateSelected(
      { event_bar: targetBar, event_beat: 1 },
      { label: "Mover para o trecho ativo", debounceMs: 0 }
    );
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
    if (selected && selected.cue_kind !== "count_in" && selected.text.trim() === "") {
      const prev = lastNonEmptyTextRef.current.get(selected.id) ?? "Aviso";
      updateSelected(
        { text: prev, display_label: prev },
        { label: "Editar texto do aviso", debounceMs: 0 }
      );
      return;
    }
    onFlushAutoSave();
  };

  const previewSelectedCountIn = () => {
    if (!selected || selected.cue_kind !== "count_in") return;
    const reg = regionForBar(selected.event_bar);
    const nBeats = reg?.time_signature_num ?? firstNBeats;
    const bpm = reg?.target_bpm ?? 120;
    const rate = bpmToCountInRate(bpm);
    const steps = expandCountInSteps(selected.count_in_pattern, nBeats);
    if (onPreviewCountIn) {
      onPreviewCountIn(
        steps.map((s) => ({ word: s.word, rate, beatOffset: s.beat_offset })),
        bpm
      );
    } else {
      onPreviewVoice(steps.map((s) => s.word).join(", "));
    }
  };

  const controlsDisabled = readOnly || regionsDirty;
  const insertBarDisplay = resolveInsertBar();
  const presetGroup =
    REGENCIA_PRESET_GROUPS.find((g) => g.id === activePresetGroup) ?? REGENCIA_PRESET_GROUPS[0];
  const selectedReg = selected ? regionForBar(selected.event_bar) : null;
  const selectedMaxBeat = selectedReg?.time_signature_num ?? firstNBeats;
  const isSelectedOutOfWindow = selected ? outSet.has(selected.id) : false;
  const isSelectedSuppressed = selected ? suppressedSet.has(selected.id) : false;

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
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={onApplyRegions}
                  title={withShortcut("Aplicar alterações pendentes", "save_all")}
                >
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

          {/* Quick Insert Count-In & Categorized Presets */}
          <div className="inspector-section">
            <div className="section-heading" style={{ gap: 6 }}>
              <span>Inserir em c.{insertBarDisplay}</span>
              <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={addCountInAtPlayhead}
                  title={`Adicionar contagem no compasso ${insertBarDisplay}`}
                >
                  <Plus size={12} /> Contagem
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => addCueAtPlayhead()}
                  title={withShortcut(`Adicionar aviso livre no compasso ${insertBarDisplay}`, "new_cue")}
                >
                  <Plus size={12} /> Livre
                </button>
              </div>
            </div>

            <div className="preset-group-tabs" role="tablist" aria-label="Categorias de avisos">
              {REGENCIA_PRESET_GROUPS.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  role="tab"
                  aria-selected={activePresetGroup === g.id}
                  className={`preset-group-tab ${activePresetGroup === g.id ? "active" : ""}`}
                  onClick={() => setActivePresetGroup(g.id)}
                >
                  {g.label}
                </button>
              ))}
            </div>

            <div className="preset-chips">
              {presetGroup.items.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  className="preset-chip"
                  onClick={() => addCueAtPlayhead(p)}
                  title={`Adicionar "${p.text}" no compasso ${insertBarDisplay}`}
                >
                  + {p.label}
                </button>
              ))}
            </div>
          </div>

          {/* Edit Selected Cue / Count-In */}
          {selected && (
            <div className="inspector-section">
              <div className="section-heading" style={{ gap: 6, flexWrap: "nowrap" }}>
                <span style={{ whiteSpace: "nowrap" }}>
                  {selected.cue_kind === "count_in" ? "Editar Contagem" : "Editar Aviso"}
                </span>
                <div style={{ display: "flex", gap: 6, flexShrink: 0, alignItems: "center" }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ height: 26, padding: "0 8px", flexShrink: 0 }}
                    onClick={() =>
                      selected.cue_kind === "count_in"
                        ? previewSelectedCountIn()
                        : onPreviewVoice(selected.text)
                    }
                    title={
                      selected.cue_kind === "count_in"
                        ? "Ouvir esta contagem no andamento da música"
                        : "Ouvir esta frase na voz selecionada"
                    }
                  >
                    <Volume2 size={12} /> Ouvir
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    style={{ width: 26, height: 26, padding: 0, flexShrink: 0 }}
                    onClick={removeSelected}
                    aria-label={selected.cue_kind === "count_in" ? "Remover contagem" : "Remover aviso"}
                    title={withShortcut(selected.cue_kind === "count_in" ? "Remover contagem" : "Remover aviso", "delete_cue")}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>

              {isSelectedOutOfWindow && (
                <div className="cue-warning-banner" role="status">
                  <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <strong>Fora do trecho ativo.</strong> Este item fica salvo, mas não soa até
                    abrir mais margem no início ou movê-lo.
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={moveSelectedIntoWindow}
                  >
                    Mover para o trecho ativo
                  </button>
                </div>
              )}

              {isSelectedSuppressed && !isSelectedOutOfWindow && (
                <div className="cue-warning-banner" role="status">
                  <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                  <span>
                    Aviso ocultado porque coincide com uma contagem ativa neste trecho.
                  </span>
                </div>
              )}

              {selected.cue_kind === "count_in" ? (
                <>
                  <div className="field">
                    <label>Ritmo da contagem</label>
                    <select
                      className="select"
                      value={normalizeCountInPattern(selected.count_in_pattern)}
                      onChange={(e) =>
                        updateSelected(
                          { count_in_pattern: e.target.value as CountInPatternId },
                          { label: "Alterar ritmo da contagem", debounceMs: 0 }
                        )
                      }
                    >
                      {COUNT_IN_PATTERN_IDS.map((pid) => (
                        <option key={pid} value={pid}>
                          {PATTERN_LABELS_PT[pid]}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="field-grid">
                    <div className="field">
                      <label>Início da contagem (comp.)</label>
                      <NumericInput
                        className="input input-mono"
                        min={leadInBeatsTotal > 0 ? minNegBar : 1}
                        max={totalBars}
                        step={1}
                        integer
                        skipZero
                        value={selected.event_bar}
                        onChange={(bar) =>
                          updateSelected(
                            { event_bar: bar },
                            {
                              label: "Alterar compasso da contagem",
                              debounceMs: 350,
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
                        min={leadInBeatsTotal > 0 && selected.event_bar === minNegBar ? minNegBeat : 1}
                        max={selectedMaxBeat}
                        step={1}
                        integer
                        value={selected.event_beat}
                        onChange={(beat) =>
                          updateSelected(
                            { event_beat: beat },
                            {
                              label: "Alterar tempo da contagem",
                              debounceMs: 350,
                              bucketKey: `cue:${selected.id}:event_beat`,
                            }
                          )
                        }
                        onCommit={() => onFlushAutoSave()}
                      />
                    </div>
                  </div>
                </>
              ) : (
                <>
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
                        {Object.entries(CATEGORY_LABELS)
                          .filter(([k]) => k !== "contagem")
                          .map(([k, lbl]) => (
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
                        min={leadInBeatsTotal > 0 ? minNegBar : 1}
                        max={totalBars}
                        step={1}
                        integer
                        skipZero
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
                        min={leadInBeatsTotal > 0 && selected.event_bar === minNegBar ? minNegBeat : 1}
                        max={selectedMaxBeat}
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
                </>
              )}

              <label className="checkbox-row">
                <span>
                  {selected.cue_kind === "count_in"
                    ? "Contagem ativa na faixa de Regência"
                    : "Aviso ativo na faixa de Regência"}
                </span>
                <input
                  type="checkbox"
                  checked={selected.enabled}
                  onChange={(e) =>
                    updateSelected(
                      { enabled: e.target.checked },
                      {
                        label:
                          selected.cue_kind === "count_in"
                            ? "Ativar/desativar contagem"
                            : "Ativar/desativar aviso",
                        debounceMs: 0,
                      }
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
                className="select select-sm"
                style={{ width: 112, flexShrink: 0 }}
                aria-label="Filtrar avisos por categoria"
                title="Filtrar avisos por categoria"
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
              title="Restaurar os avisos detectados automaticamente mantendo contagens, voz e opções"
            >
              <RotateCcw size={12} />
              {isResettingCues ? "Restaurando..." : "Restaurar avisos automáticos"}
            </button>

            <div className="item-list">
              {sortedCues.map((c) => {
                const isOut = outSet.has(c.id);
                const isSup = suppressedSet.has(c.id);
                return (
                  <div
                    key={c.id}
                    role="button"
                    tabIndex={controlsDisabled ? -1 : 0}
                    aria-disabled={controlsDisabled || undefined}
                    className={`list-row ${selected?.id === c.id ? "selected" : ""}`}
                    style={{ opacity: c.enabled && !isOut ? 1 : 0.55 }}
                    onClick={() => {
                      if (controlsDisabled) return;
                      onSelectCue(c.id);
                      onSeekToCue(c);
                    }}
                    onKeyDown={(e) => {
                      if (controlsDisabled) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onSelectCue(c.id);
                        onSeekToCue(c);
                      }
                    }}
                  >
                    <div className="list-row-left">
                      <span
                        className={`cue-flag cue-cat-${c.category}`}
                        style={{ position: "static", padding: "1px 6px" }}
                      >
                        {CATEGORY_LABELS[c.category]}
                      </span>
                      <div style={{ minWidth: 0 }}>
                        <div className="list-row-title">{c.text}</div>
                        <div className="list-row-sub">
                          c.{c.event_bar}:{c.event_beat}
                          {c.cue_kind !== "count_in" ? ` · -${String(c.lead_beats).replace(".", ",")}t` : ""}
                          {isOut ? " · fora do início" : isSup ? " · ocultado" : ""}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
      </fieldset>
    </div>
  );
};
