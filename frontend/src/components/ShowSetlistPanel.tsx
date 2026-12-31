import React, { useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Copy,
  Edit3,
  ListMusic,
  PanelLeft,
  PanelRight,
  Plus,
  Redo2,
  RotateCcw,
  Settings2,
  SkipBack,
  SkipForward,
  Trash2,
  Undo2,
} from "lucide-react";
import type { MultitrackAudioEngine } from "../audio/MultitrackAudioEngine";
import type { ProjectMap, ShowItem, ShowSongItem } from "../types";
import type { ShowMixScope, UseShowModeResult } from "../hooks/useShowMode";
import { computeShowTrimDb, formatLufsBadge } from "../utils/loudness";
import { resolveDisplayKey } from "../utils/musicalKey";
import { ShowMasterLauncher } from "./ShowMasterLauncher";

interface ShowSetlistPanelProps {
  showMode: UseShowModeResult;
  projects: ProjectMap[];
  activeProject: ProjectMap | null;
  busyProjectIds?: ReadonlySet<string>;
  engine?: MultitrackAudioEngine | null;
  isPlaying: boolean;
  stageLocked?: boolean;
  onSelectSongItem: (index: number, item: ShowSongItem) => void;
  onPrevSong: () => void;
  onNextSong: () => void;
  onResetOverridesAndApply: () => void;
  onPromoteMixToShow: () => void;
  onUndoShow?: () => void;
  onRedoShow?: () => void;
  onOpenStageSettings?: () => void;
  onOpenMasterRack?: () => void;
  sidebarSide?: "left" | "right";
  onToggleSidebarSide?: () => void;
  backupActionsSlot?: React.ReactNode;
}

function formatDurationShort(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export const ShowSetlistPanel: React.FC<ShowSetlistPanelProps> = ({
  showMode,
  projects,
  activeProject,
  busyProjectIds,
  engine = null,
  isPlaying,
  stageLocked = false,
  onSelectSongItem,
  onPrevSong,
  onNextSong,
  onResetOverridesAndApply,
  onPromoteMixToShow,
  onUndoShow,
  onRedoShow,
  onOpenStageSettings,
  onOpenMasterRack,
  sidebarSide = "right",
  onToggleSidebarSide,
  backupActionsSlot = null,
}) => {
  const [editing, setEditing] = useState(false);
  const [newShowName, setNewShowName] = useState("");
  const [dividerText, setDividerText] = useState("");
  const [dividerKind, setDividerKind] = useState<"section" | "break">("section");
  const [songToAddId, setSongToAddId] = useState<string>(projects[0]?.project_id ?? "");
  const currentRowRef = useRef<HTMLDivElement | null>(null);

  const { activeShow, shows, activeItemIndex, activeItem, queuedNextItemId } = showMode;
  const controlsLocked = isPlaying || stageLocked;
  const projectMap = new Map(projects.map((p) => [p.project_id, p]));
  const hasOverrides = Boolean(activeItem && Object.keys(activeItem.mix_overrides || {}).length > 0);

  useEffect(() => {
    if (stageLocked && editing) setEditing(false);
  }, [stageLocked, editing]);

  useEffect(() => {
    if (!projects.some((p) => p.project_id === songToAddId)) {
      setSongToAddId(projects[0]?.project_id ?? "");
    }
  }, [projects, songToAddId]);

  useEffect(() => {
    currentRowRef.current?.scrollIntoView({ block: "nearest" });
  }, [activeItemIndex]);

  const setlistRemainingSec = React.useMemo(() => {
    if (!activeShow) return 0;
    let sum = 0;
    for (let i = Math.max(0, activeItemIndex); i < activeShow.items.length; i++) {
      const it = activeShow.items[i];
      if (it.type === "song") {
        sum += projectMap.get(it.project_id)?.total_duration_sec ?? 0;
      }
    }
    return sum;
  }, [activeShow, activeItemIndex, projects]);

  const handleCreate = async () => {
    const label = newShowName.trim() || `Show ${shows.length + 1}`;
    await showMode.createNewShow(label, activeProject ? [activeProject] : projects.slice(0, 1));
    setNewShowName("");
  };

  return (
    <aside className={`inspector-panel show-panel ${sidebarSide === "left" ? "side-left" : ""}`}>
      <div className="show-panel-header">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <span style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 700, fontSize: 13 }}>
            <ListMusic size={15} color="#f59e0b" /> Planos de Show
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span className="show-save-badge">
              {showMode.saveStatus === "saving"
                ? "Salvando..."
                : showMode.saveStatus === "saved"
                  ? "Salvo"
                  : showMode.saveStatus === "error"
                    ? "Erro ao salvar"
                    : ""}
            </span>
            {onOpenStageSettings && (
              <button
                id="btn-stage-settings"
                type="button"
                className="btn btn-secondary btn-icon"
                style={{ width: 24, height: 24 }}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onOpenStageSettings();
                }}
                disabled={controlsLocked}
                title="Ajustes de palco (Áudio e Controle MIDI)"
                aria-label="Ajustes de palco"
              >
                <Settings2 size={12} />
              </button>
            )}
            {onToggleSidebarSide && (
              <button
                type="button"
                className="btn btn-secondary btn-icon"
                style={{ width: 24, height: 24 }}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onToggleSidebarSide();
                }}
                title={sidebarSide === "right" ? "Mover painel para a esquerda" : "Mover painel para a direita"}
                aria-label="Trocar lado da barra lateral"
              >
                {sidebarSide === "right" ? <PanelLeft size={12} /> : <PanelRight size={12} />}
              </button>
            )}
            <div className="history-btn-group">
              <button
                id="btn-show-undo"
                type="button"
                className="btn btn-secondary btn-icon"
                disabled={!showMode.canUndo}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onUndoShow?.();
                }}
                title={showMode.undoLabel ? `Desfazer: ${showMode.undoLabel} (Ctrl+Z)` : "Nada para desfazer (Ctrl+Z)"}
                aria-label="Desfazer"
              >
                <Undo2 size={12} />
              </button>
              <button
                id="btn-show-redo"
                type="button"
                className="btn btn-secondary btn-icon"
                disabled={!showMode.canRedo}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onRedoShow?.();
                }}
                title={showMode.redoLabel ? `Refazer: ${showMode.redoLabel} (Ctrl+Shift+Z)` : "Nada para refazer (Ctrl+Shift+Z)"}
                aria-label="Refazer"
              >
                <Redo2 size={12} />
              </button>
            </div>
          </div>
        </div>

        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <select
            className="select"
            style={{ flex: 1, minWidth: 0, height: 34 }}
            value={activeShow?.show_id ?? ""}
            disabled={controlsLocked}
            onChange={(e) => showMode.selectShow(e.target.value)}
            aria-label="Selecionar plano de show"
          >
            {shows.length === 0 && <option value="">Nenhum plano salvo</option>}
            {shows.map((s) => (
              <option key={s.show_id} value={s.show_id}>
                {s.name}
              </option>
            ))}
          </select>
          <button
            className="btn btn-secondary btn-icon"
            style={{ width: 34, height: 34, flexShrink: 0 }}
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              void showMode.duplicateActiveShow();
            }}
            disabled={!activeShow || controlsLocked}
            title="Duplicar plano de show"
          >
            <Copy size={13} />
          </button>
          {onOpenStageSettings && (
            <button
              id="btn-open-stage-settings"
              className="btn btn-secondary btn-icon"
              style={{ width: 34, height: 34, flexShrink: 0 }}
              type="button"
              onClick={(e) => {
                e.currentTarget.blur();
                onOpenStageSettings();
              }}
              disabled={stageLocked}
              title="Configurações de palco (Áudio e MIDI)"
              aria-label="Configurações de palco"
            >
              <Settings2 size={13} />
            </button>
          )}
          <button
            className={`btn btn-sm ${editing ? "btn-primary" : "btn-secondary"}`}
            style={{ height: 34, flexShrink: 0 }}
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              setEditing((v) => !v);
            }}
            disabled={!activeShow || controlsLocked}
            title="Editar ordem, notas e divisores"
          >
            <Edit3 size={12} /> {editing ? "Concluir" : "Editar"}
          </button>
        </div>

        {/* Create quick new show when empty or editing */}
        {(shows.length === 0 || editing) && (
          <div style={{ display: "flex", gap: 6 }}>
            <input
              className="input"
              placeholder="Nome do novo show..."
              value={newShowName}
              maxLength={80}
              onChange={(e) => setNewShowName(e.target.value)}
            />
            <button className="btn btn-emerald btn-sm" type="button" onClick={() => void handleCreate()}>
              <Plus size={13} /> Criar
            </button>
          </div>
        )}

        {editing && activeShow && (
          <>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input
                className="input"
                value={activeShow.name}
                maxLength={80}
                aria-label="Nome do plano atual"
                onChange={(e) => showMode.renameActiveShow(e.target.value)}
                onBlur={() => {
                  if (!activeShow.name.trim()) {
                    showMode.renameActiveShow("Plano de Show");
                  }
                }}
              />
              <button
                className="btn btn-danger btn-icon"
                style={{ width: 34, height: 34, flexShrink: 0 }}
                type="button"
                disabled={controlsLocked}
                onClick={() => void showMode.deleteActiveShow()}
                title="Excluir este plano de show"
              >
                <Trash2 size={13} />
              </button>
            </div>
            <div className="show-settings-card">
              <div className="field">
                <label>Nivelar volume do show</label>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ fontSize: 11.5, color: "#cbd5e1", fontFamily: "ui-monospace, monospace" }}>
                    {activeShow.target_lufs !== null && activeShow.target_lufs !== undefined
                      ? `${activeShow.target_lufs.toFixed(1).replace(".", ",")} LUFS`
                      : "Desligado"}
                  </span>
                  {onOpenMasterRack && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={onOpenMasterRack}
                    >
                      Ajustar no Master
                    </button>
                  )}
                </div>
              </div>
              <label className="checkbox-row">
                <span>Avanço automático</span>
                <input
                  type="checkbox"
                  checked={Boolean(activeShow.auto_advance)}
                  onChange={(e) =>
                    showMode.updateShowSettings(
                      { auto_advance: e.target.checked },
                      "Alternar avanço automático"
                    )
                  }
                />
              </label>
              {activeShow.auto_advance && (
                <div className="field">
                  <label>Contagem entre músicas (s)</label>
                  <input
                    className="input input-mono"
                    type="number"
                    min={0}
                    max={30}
                    value={activeShow.auto_advance_countdown_sec ?? 4}
                    onChange={(e) =>
                      showMode.updateShowSettings(
                        { auto_advance_countdown_sec: Math.max(0, Math.min(30, Number(e.target.value) || 0)) },
                        "Alterar contagem entre músicas"
                      )
                    }
                  />
                </div>
              )}
              <label className="checkbox-row">
                <span>Manter Click e Regência no pânico</span>
                <input
                  type="checkbox"
                  checked={activeShow.keep_guides_on_panic !== false}
                  onChange={(e) =>
                    showMode.updateShowSettings(
                      { keep_guides_on_panic: e.target.checked },
                      "Alternar comportamento do pânico"
                    )
                  }
                />
              </label>
              {backupActionsSlot}
            </div>
          </>
        )}
      </div>

      {/* Stage Navigation */}
      {activeShow && (
        <div className="show-nav-row">
          <button
            className="btn btn-secondary btn-sm show-nav-btn"
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onPrevSong();
            }}
          >
            <SkipBack size={14} /> Anterior
          </button>
          <button
            className="btn btn-secondary btn-sm show-nav-btn"
            type="button"
            onClick={(e) => {
              e.currentTarget.blur();
              onNextSong();
            }}
          >
            Próxima <SkipForward size={14} />
          </button>
        </div>
      )}

      {/* Banners */}
      {showMode.crossedDividerBanner && (
        <div className="show-banner amber">
          <span>Bloco / Pausa: <strong>{showMode.crossedDividerBanner}</strong></span>
          <button className="btn btn-secondary btn-sm" type="button" onClick={showMode.clearCrossedBanner}>
            OK
          </button>
        </div>
      )}
      {showMode.endOfShowReached && (
        <div className="show-banner emerald">
          <span>Fim do repertório atingido.</span>
        </div>
      )}

      {/* Mix Scope (OQ1 = A) */}
      {activeShow && (
        <div className="inspector-section" style={{ margin: "0 10px" }}>
          <div className="section-heading" style={{ marginBottom: 4 }}>
            <span>Escopo da Mixagem</span>
          </div>
          <div className="show-scope-toggle">
            {(["song", "show"] as ShowMixScope[]).map((sc) => (
              <button
                key={sc}
                type="button"
                className={`show-scope-btn ${showMode.mixScope === sc ? "active" : ""}`}
                onClick={(e) => {
                  e.currentTarget.blur();
                  showMode.setMixScope(sc);
                }}
              >
                {sc === "song" ? "Esta Música" : "Padrão do Show"}
              </button>
            ))}
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              style={{ flex: 1, fontSize: 10.5 }}
              disabled={!hasOverrides}
              onClick={onResetOverridesAndApply}
            >
              <RotateCcw size={11} /> Usar padrão
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              style={{ flex: 1, fontSize: 10.5 }}
              disabled={!activeProject}
              onClick={onPromoteMixToShow}
            >
              Aplicar ao show
            </button>
          </div>
        </div>
      )}

      {/* Setlist Items */}
      <div className="show-items-scroll">
        {!activeShow ? (
          <div className="show-empty">
            Crie um plano de show para organizar a ordem das músicas, tons, anotações e mixagem.
          </div>
        ) : activeShow.items.length === 0 ? (
          <div className="show-empty">
            Repertório vazio. Clique em <strong>Editar</strong> para adicionar músicas e blocos.
          </div>
        ) : (
          activeShow.items.map((item: ShowItem, idx: number) => {
            if (item.type === "divider") {
              return (
                <div key={item.id} className={`show-divider-row ${item.divider_kind}`}>
                  {editing ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4, width: "100%" }}>
                      <div style={{ display: "flex", gap: 4 }}>
                        <input
                          className="input"
                          style={{ padding: "3px 6px", fontSize: 11.5 }}
                          value={item.label}
                          maxLength={80}
                          onChange={(e) => showMode.updateItemMeta(item.id, { label: e.target.value })}
                        />
                        <button className="btn btn-secondary btn-icon" type="button" onClick={() => showMode.moveItem(item.id, -1)} disabled={idx === 0}>
                          <ArrowUp size={11} />
                        </button>
                        <button className="btn btn-secondary btn-icon" type="button" onClick={() => showMode.moveItem(item.id, 1)} disabled={idx === activeShow.items.length - 1}>
                          <ArrowDown size={11} />
                        </button>
                        <button className="btn btn-danger btn-icon" type="button" onClick={() => showMode.removeItem(item.id)} disabled={controlsLocked}>
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <span className="show-divider-label">{item.label}</span>
                      {item.notes && <span className="show-divider-note">{item.notes}</span>}
                    </>
                  )}
                </div>
              );
            }

            const songOrder =
              activeShow.items
                .slice(0, idx + 1)
                .filter((x) => x.type === "song").length;
            const proj = projectMap.get(item.project_id);
            const isMissing = !proj;
            const isCurrent = idx === activeItemIndex;
            const isQueued = item.id === queuedNextItemId;
            const bpm = proj ? (proj.regions[0]?.target_bpm ?? proj.average_bpm) : null;
            const itemHasOverride = Object.keys(item.mix_overrides || {}).length > 0;
            const itemIsUpdating = Boolean(busyProjectIds?.has(item.project_id));
            const effLufs =
              proj && !proj.processed_loudness_dirty && proj.processed_loudness_lufs !== null && proj.processed_loudness_lufs !== undefined
                ? proj.processed_loudness_lufs
                : proj?.loudness_lufs;
            const effPeak =
              proj && !proj.processed_loudness_dirty && proj.processed_true_peak_db !== null && proj.processed_true_peak_db !== undefined
                ? proj.processed_true_peak_db
                : proj?.true_peak_db;
            const limiterActive = Boolean(activeShow.master_chain?.enabled && activeShow.master_chain.limiter_enabled);
            const maxBoostDb = activeShow.master_chain?.max_boost_db ?? 6.0;
            const computedTrimDb = proj
              ? computeShowTrimDb(
                  effLufs,
                  effPeak,
                  activeShow.target_lufs ?? null,
                  item.manual_trim_db ?? 0,
                  -1.0,
                  limiterActive,
                  maxBoostDb
                )
              : 0;

            return (
              <div
                key={item.id}
                ref={isCurrent ? currentRowRef : undefined}
                className={`show-song-row ${isCurrent ? "current" : ""} ${isQueued ? "queued" : ""} ${isMissing ? "missing" : ""}`}
                onClick={() => {
                  if (editing || isMissing || stageLocked) return;
                  onSelectSongItem(idx, item);
                }}
              >
                <div className="show-song-top">
                  <span className="show-song-num">{songOrder}</span>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="show-song-title">{proj?.title ?? (item.cached_title || "Música removida")}</div>
                    <div className="show-song-meta">
                      {isMissing ? (
                        <span style={{ color: "#fda4af" }}>Música indisponível</span>
                      ) : (
                        <>
                          {(() => {
                            const rowKey = resolveDisplayKey(
                              proj?.musical_key,
                              item.key,
                              item.transpose_semitones ?? proj?.transpose_semitones ?? 0
                            );
                            return rowKey ? <span className="show-chip key">{rowKey}</span> : null;
                          })()}
                          {bpm !== null && <span className="show-chip">{Math.round(bpm)} BPM</span>}
                          {proj && <span className="show-chip">{formatDurationShort(proj.total_duration_sec)}</span>}
                          {itemHasOverride && <span className="show-chip ov">Mix próprio</span>}
                          {editing && proj && (
                            <span
                              className="show-chip"
                              title="Volume analisado e ajuste automático aplicado"
                            >
                              {formatLufsBadge(effLufs, computedTrimDb)}
                              {proj.processed_loudness_dirty ? " · Atualizando..." : ""}
                            </span>
                          )}
                        </>
                      )}
                      {itemIsUpdating && <span className="show-chip ov">Atualizando...</span>}
                    </div>
                  </div>
                  {isCurrent && <span className="show-status-pill now">{isPlaying ? "TOCANDO" : "PRONTA"}</span>}
                  {!isCurrent && isQueued && <span className="show-status-pill next">PRÓXIMA</span>}
                </div>

                {!editing && !stageLocked && item.notes && (
                  <div className="show-song-notes">{item.notes}</div>
                )}

                {editing && (
                  <div className="show-song-edit" onClick={(e) => e.stopPropagation()}>
                    <div style={{ display: "flex", gap: 4 }}>
                      <input
                        className="input"
                        style={{ width: 58, padding: "3px 6px", fontSize: 11 }}
                        placeholder="Tom"
                        value={item.key ?? ""}
                        maxLength={16}
                        onChange={(e) => showMode.updateItemMeta(item.id, { key: e.target.value })}
                      />
                      <input
                        className="input input-mono"
                        style={{ width: 64, padding: "3px 6px", fontSize: 11 }}
                        type="number"
                        step={0.5}
                        min={-18}
                        max={12}
                        title="Ajuste de volume (dB)"
                        value={item.manual_trim_db ?? 0}
                        onChange={(e) =>
                          showMode.updateItemMeta(item.id, {
                            manual_trim_db: Number(e.target.value) || 0,
                          })
                        }
                      />
                      <input
                        className="input"
                        style={{ flex: 1, padding: "3px 6px", fontSize: 11 }}
                        placeholder="Anotação de palco..."
                        value={item.notes}
                        maxLength={500}
                        onChange={(e) => showMode.updateItemMeta(item.id, { notes: e.target.value })}
                      />
                    </div>
                    <div style={{ display: "flex", gap: 4, justifyContent: "space-between", alignItems: "center" }}>
                      {isMissing && projects.length > 0 ? (
                        <select
                          className="select"
                          style={{ height: 26, fontSize: 11 }}
                          defaultValue=""
                          onChange={(e) => {
                            const rep = projects.find((p) => p.project_id === e.target.value);
                            if (rep) showMode.replaceOrphanSong(item.id, rep);
                          }}
                        >
                          <option value="" disabled>Substituir música...</option>
                          {projects.map((p) => (
                            <option key={p.project_id} value={p.project_id}>{p.title}</option>
                          ))}
                        </select>
                      ) : <span />}
                      <div style={{ display: "flex", gap: 4 }}>
                        <button className="btn btn-secondary btn-icon" type="button" onClick={() => showMode.moveItem(item.id, -1)} disabled={idx === 0}>
                          <ArrowUp size={11} />
                        </button>
                        <button className="btn btn-secondary btn-icon" type="button" onClick={() => showMode.moveItem(item.id, 1)} disabled={idx === activeShow.items.length - 1}>
                          <ArrowDown size={11} />
                        </button>
                        <button className="btn btn-danger btn-icon" type="button" onClick={() => showMode.removeItem(item.id)}>
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Add song or divider in editing mode */}
      {editing && activeShow && (
        <div className="show-add-footer">
          <div style={{ display: "flex", gap: 6 }}>
            <select
              className="select"
              value={songToAddId || projects[0]?.project_id || ""}
              onChange={(e) => setSongToAddId(e.target.value)}
            >
              {projects.map((p) => (
                <option key={p.project_id} value={p.project_id}>
                  {p.title}
                </option>
              ))}
            </select>
            <button
              className="btn btn-primary btn-sm"
              type="button"
              onClick={() => {
                const proj = projects.find((p) => p.project_id === (songToAddId || projects[0]?.project_id));
                if (proj) showMode.addSongItem(proj);
              }}
              disabled={projects.length === 0}
            >
              <Plus size={13} /> Música
            </button>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <select
              className="select"
              style={{ width: 92 }}
              value={dividerKind}
              onChange={(e) => setDividerKind(e.target.value as "section" | "break")}
            >
              <option value="section">Bloco</option>
              <option value="break">Pausa</option>
            </select>
            <input
              className="input"
              placeholder="Ex.: Bloco 2 / Fala"
              value={dividerText}
              maxLength={80}
              onChange={(e) => setDividerText(e.target.value)}
            />
            <button
              className="btn btn-secondary btn-sm"
              type="button"
              onClick={() => {
                showMode.addDividerItem(dividerText, dividerKind);
                setDividerText("");
              }}
            >
              <Plus size={13} />
            </button>
          </div>
        </div>
      )}
      {activeShow && (
        <ShowMasterLauncher
          show={activeShow}
          engine={engine}
          locked={stageLocked}
          onToggleEnabled={(nextChain) =>
            showMode.updateShowSettings(
              { master_chain: nextChain },
              nextChain.enabled ? "Ligar Master do Show" : "Desligar Master do Show"
            )
          }
          onOpenRack={() => onOpenMasterRack?.()}
        />
      )}
      {(activeShow || (!stageLocked && backupActionsSlot)) && (
        <div className="show-runtime-footer" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {activeShow && (
            <span>Restante no repertório: <strong>{formatDurationShort(setlistRemainingSec)}</strong></span>
          )}
          {!stageLocked && backupActionsSlot}
        </div>
      )}
    </aside>
  );
};
