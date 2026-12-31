import React, { useEffect, useState } from "react";
import { CheckCircle2, Download, FolderOpen, RefreshCw } from "lucide-react";
import type {
  ClickPreset,
  ClickSettings,
  ClickSubdivision,
  ExportRequest,
  ExportResponse,
  MasterChainSettings,
  ProjectMap,
  TrackMixState,
  TrimSettings,
} from "../types";
import { apiUrl } from "../api";
import { getShortTrackName } from "../uiLabels";
import { formatTrimDb } from "../utils/loudness";
import { withShortcut } from "../utils/shortcuts";
import { TrimPanel } from "./TrimPanel";

interface ExportInspectorProps {
  project: ProjectMap;
  clickSettings: ClickSettings;
  trimSettings: TrimSettings;
  trimDirty: boolean;
  clickDirty?: boolean;
  isSavingTrim: boolean;
  mixStates: Record<string, TrackMixState>;
  isSavingClick: boolean;
  isExporting: boolean;
  readOnly?: boolean;
  lastExport: ExportResponse | null;
  globalTrackTrimDb?: number;
  showVsTrimDb?: number;
  showMasterChain?: MasterChainSettings | null;
  onChangeGlobalTrackTrimDb?: (db: number) => void;
  onChangeClickSettings: (s: ClickSettings) => void;
  onChangeTrimSettings: (t: TrimSettings) => void;
  onTrimGestureStart?: (key: string) => void;
  onTrimGestureEnd?: (key: string, label: string) => void;
  onApplyClick: () => void;
  onApplyTrim: () => void;
  onExport: (req: ExportRequest) => void;
}

export const ExportInspector: React.FC<ExportInspectorProps> = ({
  project,
  clickSettings,
  trimSettings,
  trimDirty,
  clickDirty = false,
  isSavingTrim,
  mixStates,
  isSavingClick,
  isExporting,
  readOnly = false,
  lastExport,
  globalTrackTrimDb = -6,
  showVsTrimDb = 0,
  showMasterChain = null,
  onChangeGlobalTrackTrimDb,
  onChangeClickSettings,
  onChangeTrimSettings,
  onTrimGestureStart,
  onTrimGestureEnd,
  onApplyClick,
  onApplyTrim,
  onExport,
}) => {
  const [sampleRate, setSampleRate] = useState<number>(44100);
  const [bitDepth, setBitDepth] = useState<number>(24);
  const [includeCombinedGuide, setIncludeCombinedGuide] = useState<boolean>(true);
  const [includeVsMix, setIncludeVsMix] = useState<boolean>(true);
  const [excludeVocalsFromMix, setExcludeVocalsFromMix] = useState<boolean>(true);
  const [applyShowTrimOnExport, setApplyShowTrimOnExport] = useState<boolean>(false);
  const [applyTrackDspOnExport, setApplyTrackDspOnExport] = useState<boolean>(true);
  const [applyShowMasterOnExport, setApplyShowMasterOnExport] = useState<boolean>(
    Boolean(showMasterChain?.enabled)
  );
  const trackIdsKey = project.tracks.map((t) => t.id).join(",");
  const hasVocalsTrack = project.tracks.some((t) => t.id === "vocals");
  const isSingleMusicTrack = project.import_mode === "single_unseparated";

  const [selectedTracks, setSelectedTracks] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    project.tracks.forEach((t) => {
      init[t.id] = true;
    });
    return init;
  });

  useEffect(() => {
    const next: Record<string, boolean> = {};
    project.tracks.forEach((t) => {
      next[t.id] = true;
    });
    setSelectedTracks(next);
  }, [project.project_id, trackIdsKey]);

  const toggleTrack = (id: string) => {
    setSelectedTracks((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const triggerExport = async (pickFolder: boolean) => {
    let outputDir: string | null = null;
    if (pickFolder && window.maestroDesktop) {
      outputDir = await window.maestroDesktop.pickExportFolder();
      if (!outputDir) return;
    }

    // Keep track_gains strictly as per-track fader volume (post-treatment)
    // and pass globalTrackTrimDb separately via global_trim_db
    const GUIDE_IDS = new Set(["click", "regencia", "regencia_original"]);
    const gains: Record<string, number> = {};
    const trackMono: Record<string, boolean> = {};
    const trackPans: Record<string, number> = {};
    for (const [k, st] of Object.entries(mixStates)) {
      gains[k] = st.muted ? 0.0 : st.volume;
      if (!GUIDE_IDS.has(k)) {
        if (st.mono) trackMono[k] = true;
        if (typeof st.pan === "number" && Math.abs(st.pan) > 1e-4) {
          trackPans[k] = Math.max(-1, Math.min(1, st.pan));
        }
      }
    }

    onExport({
      output_dir: outputDir,
      sample_rate: sampleRate,
      bit_depth: bitDepth,
      include_tracks: Object.entries(selectedTracks)
        .filter(([, on]) => on)
        .map(([id]) => id),
      include_combined_guide: includeCombinedGuide,
      include_vs_mix: includeVsMix,
      exclude_vocals_from_vs_mix: excludeVocalsFromMix,
      track_gains: gains,
      track_mono: trackMono,
      track_pans: trackPans,
      vs_trim_db: applyShowTrimOnExport ? showVsTrimDb : 0,
      global_trim_db: globalTrackTrimDb,
      apply_track_dsp: applyTrackDspOnExport,
      show_master_chain:
        applyShowMasterOnExport && showMasterChain?.enabled ? showMasterChain : null,
      as_zip: !outputDir,
    });
  };

  const hasAnyOutput =
    Object.values(selectedTracks).some(Boolean) || includeCombinedGuide || includeVsMix;

  return (
    <fieldset disabled={readOnly} className="readonly-fieldset">
      {/* Click Configuration */}
      <div className="inspector-section">
        <div className="section-heading">
          <span>Configurações do Click</span>
        </div>

        <div className="field-grid">
          <div className="field">
            <label>Timbre do Click</label>
            <select
              className="select"
              value={clickSettings.preset}
              onChange={(e) =>
                onChangeClickSettings({ ...clickSettings, preset: e.target.value as ClickPreset })
              }
            >
              <option value="ableton_wood">Madeira (Clássico)</option>
              <option value="digital_beep">Eletrônico</option>
              <option value="rimshot">Aro de Caixa</option>
              <option value="cowbell">Sino</option>
            </select>
          </div>
          <div className="field">
            <label>Subdivisão</label>
            <select
              className="select input-mono"
              value={clickSettings.subdivision}
              onChange={(e) =>
                onChangeClickSettings({
                  ...clickSettings,
                  subdivision: e.target.value as ClickSubdivision,
                })
              }
            >
              <option value="1/4">1/4 Semínima</option>
              <option value="1/8">1/8 Colcheia</option>
              <option value="1/16">1/16 Semi.</option>
            </select>
          </div>
        </div>

        <div className="field-grid">
          <div className="field">
            <label>Pré-Contagem</label>
            <select
              className="select input-mono"
              value={clickSettings.count_in_bars}
              onChange={(e) =>
                onChangeClickSettings({
                  ...clickSettings,
                  count_in_bars: parseInt(e.target.value, 10),
                })
              }
            >
              <option value={0}>0 compassos</option>
              <option value={1}>1 compasso</option>
              <option value={2}>2 compassos</option>
              <option value={3}>3 compassos</option>
              <option value={4}>4 compassos</option>
            </select>
          </div>
          <div className="field" style={{ justifyContent: "center", paddingTop: 18 }}>
            <label className="checkbox-row" style={{ padding: 0 }}>
              <span>Marcar tempo 1</span>
              <input
                type="checkbox"
                checked={clickSettings.accent_downbeat}
                onChange={(e) =>
                  onChangeClickSettings({ ...clickSettings, accent_downbeat: e.target.checked })
                }
              />
            </label>
          </div>
        </div>

        <button
          id="btn-apply-click"
          type="button"
          className={`btn ${clickDirty ? "btn-primary" : "btn-secondary"}`}
          disabled={isSavingClick}
          onClick={onApplyClick}
          title={withShortcut("Atualizar faixa de Click", "save_all")}
        >
          <RefreshCw size={14} className={isSavingClick ? "spin" : ""} />
          {isSavingClick ? "Atualizando Click..." : clickDirty ? "Aplicar Alterações do Click" : "Atualizar Faixa de Click"}
        </button>
      </div>

      {/* Head/Tail Trim & Tail Click Stop */}
      <TrimPanel
        project={project}
        trimSettings={trimSettings}
        clickSettings={clickSettings}
        dirty={trimDirty}
        clickDirty={clickDirty}
        isSaving={isSavingTrim}
        readOnly={readOnly}
        onChangeTrim={onChangeTrimSettings}
        onChangeClickSettings={onChangeClickSettings}
        onTrimGestureStart={onTrimGestureStart}
        onTrimGestureEnd={onTrimGestureEnd}
        onApplyTrim={onApplyTrim}
      />

      {/* Multitrack WAV Export */}
      <div className="inspector-section">
        <div className="section-heading">
          <span>Exportar WAVs Multipista</span>
        </div>

        <div style={{ fontSize: 10.5, color: "var(--text-muted)", fontFamily: "var(--font-mono)", lineHeight: 1.45 }}>
          Entrada: {project.lead_in_bars ?? project.count_in_bars} comp. (
          {project.announcement_bars ?? 0} anúncio + {project.config.click.count_in_bars} cont.
          {(project.extra_head_beats ?? 0) > 0 ? ` + ${project.extra_head_beats}t margem` : ""}) ·
          Duração final: {project.total_duration_sec.toFixed(1).replace(".", ",")}s
          {project.click_stop_sample != null && (
            <> · Click até {(project.click_stop_sample / (project.sample_rate || 44100)).toFixed(1).replace(".", ",")}s</>
          )}
        </div>

        <div className="field">
          <label>Ganho Global por Faixa</label>
          <select
            className="select input-mono"
            value={globalTrackTrimDb}
            onChange={(e) => onChangeGlobalTrackTrimDb?.(parseInt(e.target.value, 10))}
            title="Aplicado individualmente em cada faixa (não no Master)"
          >
            {[0, -3, -6, -9, -12, -15, -18, -24].map((db) => (
              <option key={db} value={db}>
                {db === 0 ? "0 dB" : `${db} dB`}
              </option>
            ))}
          </select>
        </div>

        <div className="field-grid">
          <div className="field">
            <label>Taxa (Hz)</label>
            <select
              className="select input-mono"
              title="Taxa de amostragem dos arquivos exportados"
              value={sampleRate}
              onChange={(e) => setSampleRate(parseInt(e.target.value, 10))}
            >
              <option value={44100}>44,1 kHz</option>
              <option value={48000}>48,0 kHz</option>
            </select>
          </div>
          <div className="field">
            <label>Resolução</label>
            <select
              className="select input-mono"
              title="Profundidade de bits dos arquivos WAV"
              value={bitDepth}
              onChange={(e) => setBitDepth(parseInt(e.target.value, 10))}
            >
              <option value={24}>24-bit WAV</option>
              <option value={16}>16-bit WAV</option>
            </select>
          </div>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <label style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 4 }}>
            Faixas sincronizadas incluídas:
          </label>
          {project.tracks.map((tr) => (
            <label key={tr.id} className="checkbox-row">
              <span style={{ display: "flex", alignItems: "center", gap: 7 }}>
                <span className="dot" style={{ background: tr.color }} />
                {getShortTrackName(tr.id, tr.name)}
              </span>
              <input
                type="checkbox"
                checked={!!selectedTracks[tr.id]}
                onChange={() => toggleTrack(tr.id)}
              />
            </label>
          ))}
        </div>

        <div style={{ borderTop: "1px solid var(--border-subtle)", paddingTop: 8 }}>
          <label className="checkbox-row">
            <span>Gerar guia combinada (Click + Regência)</span>
            <input
              type="checkbox"
              checked={includeCombinedGuide}
              onChange={(e) => setIncludeCombinedGuide(e.target.checked)}
            />
          </label>
          <label className="checkbox-row">
            <span>{isSingleMusicTrack ? "Gerar música sem Click (cópia)" : "Gerar mix da banda sem Click"}</span>
            <input
              type="checkbox"
              checked={includeVsMix}
              onChange={(e) => setIncludeVsMix(e.target.checked)}
            />
          </label>
          {includeVsMix && hasVocalsTrack && (
            <label className="checkbox-row" style={{ paddingLeft: 14 }}>
              <span>Remover Voz principal do Mix VS</span>
              <input
                type="checkbox"
                checked={excludeVocalsFromMix}
                onChange={(e) => setExcludeVocalsFromMix(e.target.checked)}
              />
            </label>
          )}
          <label className="checkbox-row">
            <span>Aplicar tratamento das faixas na exportação</span>
            <input
              type="checkbox"
              checked={applyTrackDspOnExport}
              onChange={(e) => setApplyTrackDspOnExport(e.target.checked)}
            />
          </label>
          {showMasterChain?.enabled && (
            <label className="checkbox-row">
              <span>Aplicar Master do Show apenas no mix da banda sem Click</span>
              <input
                type="checkbox"
                checked={applyShowMasterOnExport}
                onChange={(e) => setApplyShowMasterOnExport(e.target.checked)}
              />
            </label>
          )}
          {showVsTrimDb !== 0 && (
            <label className="checkbox-row">
              <span>
                Aplicar ajuste de volume do show ({formatTrimDb(showVsTrimDb)})
              </span>
              <input
                type="checkbox"
                checked={applyShowTrimOnExport}
                onChange={(e) => setApplyShowTrimOnExport(e.target.checked)}
              />
            </label>
          )}
        </div>

        {window.maestroDesktop ? (
          <button
            id="btn-export-folder"
            type="button"
            className="btn btn-primary"
            disabled={isExporting || !hasAnyOutput}
            title={
              hasAnyOutput
                ? "Escolher pasta de destino e exportar arquivos WAV"
                : "Selecione ao menos uma faixa ou mix para exportar"
            }
            onClick={() => void triggerExport(true)}
          >
            <FolderOpen size={15} />
            {isExporting ? "Exportando WAVs..." : "Escolher Pasta e Exportar WAVs"}
          </button>
        ) : (
          <button
            id="btn-export-zip"
            type="button"
            className="btn btn-primary"
            disabled={isExporting || !hasAnyOutput}
            title={
              hasAnyOutput
                ? "Gerar e baixar pacote ZIP com todos os arquivos WAV selecionados"
                : "Selecione ao menos uma faixa ou mix para exportar"
            }
            onClick={() => void triggerExport(false)}
          >
            <Download size={15} />
            {isExporting ? "Gerando Pacote WAV..." : "Exportar Pacote VS (.ZIP com WAVs)"}
          </button>
        )}

        {lastExport && lastExport.success && (
          <div
            style={{
              background: "var(--accent-emerald-soft)",
              border: "1px solid rgba(16,185,129,0.35)",
              borderRadius: 6,
              padding: 10,
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 6, color: "var(--ok-text)", fontWeight: 700, fontSize: 12 }}>
              <CheckCircle2 size={14} /> {lastExport.files.length} arquivos exportados!
            </div>
            <div style={{ fontSize: 11, color: "var(--text-secondary)", fontFamily: "var(--font-mono)" }}>
              {lastExport.files.join(" · ")}
            </div>
            {lastExport.download_url && (
              <a
                href={apiUrl(lastExport.download_url)}
                download
                className="btn btn-emerald btn-sm"
                style={{ textDecoration: "none", marginTop: 2 }}
              >
                <Download size={13} /> Baixar Pacote ZIP Agora
              </a>
            )}
            {!lastExport.is_zip && window.maestroDesktop && (
              <button
                type="button"
                className="btn btn-emerald btn-sm"
                onClick={() => void window.maestroDesktop?.openFolder(lastExport.path)}
              >
                <FolderOpen size={13} /> Abrir Pasta no Sistema
              </button>
            )}
          </div>
        )}
      </div>
    </fieldset>
  );
};
