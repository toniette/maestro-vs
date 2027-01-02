import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, FileAudio, FolderOpen, Layers, Sparkles, Upload, X } from "lucide-react";
import type {
  ClickPreset,
  CloudHealthInfo,
  HealthInfo,
  MultitrackFileEntry,
  MultitrackRole,
  ProcessingConfig,
  SeparationEngine,
  SplitChannelSide,
} from "../types";
import { getEngineLabel, getFriendlyErrorMessage, getVoiceLabel, MULTITRACK_ROLE_LABELS } from "../uiLabels";
import { classifyMultitrackFilename } from "../utils/multitrackClassifier";
import {
  disambiguateBatchTitles,
  filterBatchAudioFiles,
  stripAudioExtension,
} from "../utils/jobHelpers";
import { inspectZipFileInBrowser } from "../utils/zipCentralDir";
import { withShortcut } from "../utils/shortcuts";
import { CloudSettingsCard } from "./CloudSettingsCard";
import { EditableSlider, parsePercentInput } from "./EditableSlider";

const AUDIO_EXT_RE = /\.(wav|mp3|flac|m4a|ogg|aiff|aif)$/i;
const ROLE_ORDER: MultitrackRole[] = [
  "drums",
  "bass",
  "guitar",
  "piano",
  "vocals",
  "other",
  "regencia_original",
  "discard_click",
];

export interface BatchUploadItem {
  file: File;
  title: string;
}

export interface BatchUploadResult {
  submittedCount: number;
  failedIndexes: Record<number, string>;
  errorMessage?: string | null;
}

interface ImportModalProps {
  health: HealthInfo | null;
  canClose: boolean;
  onClose: () => void;
  onSubmitFile: (
    file: File,
    title: string,
    config: ProcessingConfig,
    options?: {
      skipSeparation?: boolean;
      splitChannelMusicSide?: SplitChannelSide | null;
      batchId?: string;
      maxAttempts?: number;
    }
  ) => Promise<boolean>;
  onSubmitBatch?: (
    items: BatchUploadItem[],
    config: ProcessingConfig,
    options: {
      skipSeparation?: boolean;
      splitChannelMusicSide?: SplitChannelSide | null;
      onProgress?: (current: number, total: number) => void;
    }
  ) => Promise<BatchUploadResult>;
  onSubmitMultitrack?: (payload: {
    title: string;
    config: ProcessingConfig;
    roleOverrides: Record<string, string>;
    localPaths?: string[];
    files?: File[];
  }) => Promise<boolean>;
  onSubmitDemo: (title: string, config: ProcessingConfig) => Promise<boolean>;
  onCloudUpdated?: (next: CloudHealthInfo) => void;
  onNotify?: (msg: string, isError?: boolean) => void;
}

function pickDefaultEngine(health: HealthInfo | null): SeparationEngine {
  const cloudReady = health?.cloud?.worker_status === "ready";
  if (health?.audio_separator_available || cloudReady) return "bs_roformer_cascade";
  if (health?.demucs_available) return "htdemucs_6s";
  return "fast_dsp";
}

function formatMb(bytes: number): string {
  if (bytes <= 0) return "—";
  const mb = bytes / (1024 * 1024);
  return mb < 1
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${mb.toFixed(1).replace(".", ",")} MB`;
}

export const ImportModal: React.FC<ImportModalProps> = ({
  health,
  canClose,
  onClose,
  onSubmitFile,
  onSubmitBatch,
  onSubmitMultitrack,
  onSubmitDemo,
  onCloudUpdated,
  onNotify,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mtFilesInputRef = useRef<HTMLInputElement | null>(null);
  const mtFolderInputRef = useRef<HTMLInputElement | null>(null);

  const [importTab, setImportTab] = useState<"single" | "multitrack">("single");
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [ignoredSingleCount, setIgnoredSingleCount] = useState<number>(0);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [fileErrors, setFileErrors] = useState<Record<number, string>>({});
  const [uploadProgress, setUploadProgress] = useState<{ current: number; total: number } | null>(
    null
  );
  const [title, setTitle] = useState<string>("");
  const [dragOver, setDragOver] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Single VS options
  const [autoSeparate, setAutoSeparate] = useState<boolean>(true);
  const [splitChannelEnabled, setSplitChannelEnabled] = useState<boolean>(false);
  const [splitMusicSide, setSplitMusicSide] = useState<SplitChannelSide>("right");

  // Multitrack VS state
  const [mtEntries, setMtEntries] = useState<MultitrackFileEntry[]>([]);
  const [mtLocalPaths, setMtLocalPaths] = useState<string[]>([]);
  const [mtBrowserFiles, setMtBrowserFiles] = useState<File[]>([]);
  const [mtIgnoredCount, setMtIgnoredCount] = useState<number>(0);
  const [mtError, setMtError] = useState<string | null>(null);

  const [engine, setEngine] = useState<SeparationEngine>(() => pickDefaultEngine(health));
  const [engineTouched, setEngineTouched] = useState(false);
  const [sensitivity, setSensitivity] = useState<number>(0.6);
  const [countInBars, setCountInBars] = useState<number>(1);
  const [clickPreset, setClickPreset] = useState<ClickPreset>("ableton_wood");
  const [voice, setVoice] = useState<string>("pt-BR-AntonioNeural");

  // Sync default engine once /api/health resolves, without overriding manual user choice
  useEffect(() => {
    if (!engineTouched && health) {
      setEngine(pickDefaultEngine(health));
    }
  }, [health, engineTouched]);

  const buildConfig = (overrideEngine?: SeparationEngine): ProcessingConfig => ({
    separation_engine: overrideEngine ?? engine,
    sample_rate: 44100,
    tempo_change_sensitivity: sensitivity,
    force_single_bpm: null,
    click: {
      preset: clickPreset,
      subdivision: "1/4",
      count_in_bars: countInBars,
      accent_downbeat: true,
      volume: 0.85,
      stop_before_tail: true,
      manual_stop_bar: null,
      manual_stop_beat: null,
    },
    regencia: {
      voice,
      speech_rate: "+12%",
      include_count_in: true,
      announce_track_name: false,
      track_name_text: "",
      include_structure: true,
      include_entrances: true,
      include_solos: true,
      include_fills: true,
      include_phrases: true,
      include_breaks: true,
      include_tempo_changes: true,
      volume: 0.95,
    },
    trim: {
      enabled: true,
      mode: "auto",
      start_sample: 0,
      end_sample: null,
      tail_fade_out_ms: 120,
    },
  });

  const selectedFile = selectedFiles.length === 1 ? selectedFiles[0] : null;
  const isBatchMode = selectedFiles.length >= 2;
  const batchTitles = useMemo(
    () => disambiguateBatchTitles(selectedFiles.map((f) => f.name)),
    [selectedFiles]
  );

  const handleFilesPick = (fileList: FileList | File[] | null | undefined) => {
    if (!fileList) return;
    const raw = Array.from(fileList);
    if (!raw.length) return;
    const { accepted, ignoredCount } = filterBatchAudioFiles(raw);
    setIgnoredSingleCount(ignoredCount);
    setBatchError(null);
    setFileErrors({});
    if (!accepted.length) {
      setBatchError("Nenhum arquivo de áudio suportado foi encontrado na seleção.");
      return;
    }
    setSelectedFiles(accepted);
    if (accepted.length === 1 && !title.trim()) {
      setTitle(stripAudioExtension(accepted[0].name));
    }
  };

  const handleDropSingle = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    handleFilesPick(e.dataTransfer.files);
  };

  const handleRemoveSingleFile = (idx: number) => {
    setSelectedFiles((prev) => {
      const next = prev.filter((_, i) => i !== idx);
      if (next.length === 1 && !title.trim()) {
        setTitle(stripAudioExtension(next[0].name));
      }
      return next;
    });
    setFileErrors({});
    setBatchError(null);
  };

  const ingestBrowserFiles = async (fileList: FileList | File[]) => {
    setMtError(null);
    const list = Array.from(fileList);
    if (!list.length) return;
    const entries: MultitrackFileEntry[] = [];
    let ignored = 0;

    for (const f of list) {
      const lower = f.name.toLowerCase();
      if (lower.endsWith(".zip")) {
        try {
          const insp = await inspectZipFileInBrowser(f);
          ignored += insp.ignoredCount;
          if (insp.error) {
            setMtError(insp.error);
            return;
          }
          if (insp.audioEntries.some((ae) => ae.encrypted)) {
            setMtError("O arquivo compactado está protegido por senha. Extraia antes de importar.");
            return;
          }
          for (const ae of insp.audioEntries) {
            const cls = classifyMultitrackFilename(ae.name);
            entries.push({
              key: ae.name,
              displayName: ae.name,
              sizeBytes: ae.sizeBytes,
              role: cls.role,
              confidence: cls.confidence,
              needsReview: cls.needsReview,
              fromZip: true,
            });
          }
        } catch (err) {
          setMtError(getFriendlyErrorMessage(err));
          return;
        }
      } else if (AUDIO_EXT_RE.test(f.name)) {
        const cls = classifyMultitrackFilename(f.name);
        entries.push({
          key: f.name,
          displayName: f.name,
          sizeBytes: f.size,
          role: cls.role,
          confidence: cls.confidence,
          needsReview: cls.needsReview,
          file: f,
        });
      } else {
        ignored += 1;
      }
    }

    if (!entries.length) {
      setMtError("Nenhum arquivo de áudio suportado foi encontrado na seleção.");
      return;
    }

    setMtLocalPaths([]);
    setMtBrowserFiles(list);
    setMtEntries(entries);
    setMtIgnoredCount(ignored);
    if (!title.trim()) {
      setTitle(list[0].name.replace(/\.[^.]+$/, ""));
    }
  };

  const inspectLocalPaths = async (paths: string[]) => {
    if (!paths.length || !window.maestroDesktop?.inspectMultitrackPaths) return;
    setMtError(null);
    try {
      const res = await window.maestroDesktop.inspectMultitrackPaths(paths);
      if (!res.entries.length) {
        setMtError("Nenhum arquivo de áudio suportado foi encontrado na seleção.");
        return;
      }
      const mapped: MultitrackFileEntry[] = res.entries.map((e) => {
        const cls = classifyMultitrackFilename(e.name);
        return {
          key: e.name,
          displayName: e.name,
          sizeBytes: e.sizeBytes,
          role: cls.role,
          confidence: cls.confidence,
          needsReview: cls.needsReview,
          sourcePath: e.sourcePath,
          fromZip: e.fromZip,
        };
      });
      setMtBrowserFiles([]);
      setMtLocalPaths(paths);
      setMtEntries(mapped);
      setMtIgnoredCount(res.ignoredCount);
      if (!title.trim()) {
        const firstBase = paths[0].split(/[/\\]/).pop() ?? "VS Multipista";
        setTitle(firstBase.replace(/\.[^.]+$/, ""));
      }
    } catch (err) {
      setMtError(getFriendlyErrorMessage(err));
    }
  };

  const handlePickMtFiles = async () => {
    if (window.maestroDesktop?.pickMultitrackFiles && window.maestroDesktop?.inspectMultitrackPaths) {
      const paths = await window.maestroDesktop.pickMultitrackFiles();
      if (paths.length) await inspectLocalPaths(paths);
      return;
    }
    mtFilesInputRef.current?.click();
  };

  const handlePickMtFolder = async () => {
    if (window.maestroDesktop?.pickMultitrackFolder && window.maestroDesktop?.inspectMultitrackPaths) {
      const paths = await window.maestroDesktop.pickMultitrackFolder();
      if (paths.length) await inspectLocalPaths(paths);
      return;
    }
    mtFolderInputRef.current?.click();
  };

  const mtSummary = useMemo(() => {
    const groups = new Set<string>();
    let discarded = 0;
    let hasOrigReg = false;
    let needsReview = 0;
    for (const e of mtEntries) {
      if (e.needsReview) needsReview += 1;
      if (e.role === "discard_click") discarded += 1;
      else if (e.role === "regencia_original") hasOrigReg = true;
      else groups.add(e.role);
    }
    return {
      instrumentCount: groups.size,
      discarded,
      hasOrigReg,
      needsReview,
    };
  }, [mtEntries]);

  const cloudReady = health?.cloud?.worker_status === "ready";
  const roformerOk = Boolean(health?.audio_separator_available || cloudReady);
  const demucsOk = Boolean(health?.demucs_available || cloudReady);

  const content = (
    <div
      className="welcome-card"
      style={{
        maxWidth: 700,
        ...(canClose
          ? {
              maxHeight: "calc(100vh - 32px)",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              padding: "18px 22px",
              gap: 12,
            }
          : {}),
      }}
    >
      <div className="modal-header" style={{ flexShrink: 0 }}>
        <div>
          <h2 id="import-modal-title">Nova Música VS</h2>
          <p style={{ fontSize: 12.5, color: "var(--text-secondary)", marginTop: 4 }}>
            Importe uma música completa (com ou sem separação) ou um pacote já em faixas
            individuais.
          </p>
        </div>
        {canClose && (
          <div className="modal-close-slot">
            <button
              type="button"
              className="modal-close-btn"
              onClick={onClose}
              disabled={isSubmitting}
              title={withShortcut("Fechar", "escape")}
              aria-label="Fechar"
            >
              <X size={14} strokeWidth={2.5} />
            </button>
          </div>
        )}
      </div>

      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 14,
          ...(canClose
            ? {
                flex: "1 1 auto",
                minHeight: 0,
                overflowY: "auto",
                paddingRight: 4,
              }
            : {}),
        }}
      >

      {/* Mode Switch Tabs */}
      <div className="import-mode-tabs" role="tablist">
        <button
          id="tab-import-single"
          type="button"
          role="tab"
          aria-selected={importTab === "single"}
          className={`import-mode-tab ${importTab === "single" ? "active" : ""}`}
          onClick={() => setImportTab("single")}
        >
          <FileAudio size={14} /> Música(s) completa(s)
        </button>
        <button
          id="tab-import-multitrack"
          type="button"
          role="tab"
          aria-selected={importTab === "multitrack"}
          className={`import-mode-tab ${importTab === "multitrack" ? "active" : ""}`}
          onClick={() => setImportTab("multitrack")}
        >
          <Layers size={14} /> VS Multipista
        </button>
      </div>

      {importTab === "single" ? (
        <>
          {/* Dropzone */}
          <div
            id="audio-dropzone"
            className={`dropzone ${dragOver ? "drag-over" : ""}`}
            role="button"
            tabIndex={0}
            aria-label="Escolher arquivo de música ou arrastar aqui"
            onClick={() => fileInputRef.current?.click()}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={handleDropSingle}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".mp3,.wav,.flac,.m4a,.ogg,.aiff,.aif,audio/*"
              style={{ display: "none" }}
              onChange={(e) => {
                handleFilesPick(e.target.files);
                e.currentTarget.value = "";
              }}
            />
            <div className="dropzone-icon">
              {selectedFiles.length > 0 ? <FileAudio size={22} /> : <Upload size={22} />}
            </div>
            {isBatchMode ? (
              <>
                <strong style={{ fontSize: 14, color: "#fbbf24" }}>
                  {selectedFiles.length} músicas selecionadas
                </strong>
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  {formatMb(selectedFiles.reduce((acc, f) => acc + f.size, 0))} · Clique para
                  trocar seleção
                </span>
              </>
            ) : selectedFile ? (
              <>
                <strong style={{ fontSize: 14, color: "#fbbf24" }}>{selectedFile.name}</strong>
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  {formatMb(selectedFile.size)} · Clique para trocar arquivo
                </span>
              </>
            ) : (
              <>
                <strong style={{ fontSize: 14 }}>
                  Arraste uma ou mais músicas aqui ou clique para escolher
                </strong>
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  Suporta MP3, WAV, FLAC, M4A, OGG e AIFF (estéreo ou mono)
                </span>
              </>
            )}
          </div>

          {ignoredSingleCount > 0 && (
            <div className="batch-cue-note">
              {ignoredSingleCount} arquivo(s) com formato não suportado foram ignorados.
            </div>
          )}

          {batchError && (
            <div className="regions-lock-banner" role="alert">
              <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{batchError}</span>
            </div>
          )}

          {isBatchMode && (
            <div className="mt-review-box">
              <div className="batch-cue-note">
                Para faixas já separadas de uma mesma música, use a aba VS Multipista.
              </div>
              <div className="batch-file-list">
                {selectedFiles.map((file, idx) => (
                  <div key={`${file.name}-${file.size}-${idx}`} className="batch-file-row">
                    <div className="mt-review-name" title={file.name}>
                      <span>{batchTitles[idx]}</span>
                      <small>{formatMb(file.size)}</small>
                      {fileErrors[idx] && (
                        <span className="batch-file-error">{fileErrors[idx]}</span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="btn-ghost-icon"
                      disabled={isSubmitting}
                      aria-label={`Remover ${batchTitles[idx]}`}
                      title="Remover da lista"
                      onClick={() => handleRemoveSingleFile(idx)}
                    >
                      <X size={13} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="import-options-box">
            <label className="checkbox-row">
              <span>Separar instrumentos automaticamente</span>
              <input
                id="chk-auto-separate"
                type="checkbox"
                checked={autoSeparate}
                onChange={(e) => setAutoSeparate(e.target.checked)}
              />
            </label>
            <label className="checkbox-row">
              <span>VS já dividido (Guia em um lado, Música no outro)</span>
              <input
                id="chk-split-channel"
                type="checkbox"
                checked={splitChannelEnabled}
                onChange={(e) => setSplitChannelEnabled(e.target.checked)}
              />
            </label>
            {splitChannelEnabled && (
              <>
                <div className="split-side-row">
                  <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                    Em qual lado está a música?
                  </span>
                  <div className="split-side-btns">
                    <button
                      type="button"
                      className={`btn btn-sm ${splitMusicSide === "right" ? "btn-primary" : "btn-secondary"}`}
                      onClick={() => setSplitMusicSide("right")}
                    >
                      Música na Direita
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm ${splitMusicSide === "left" ? "btn-primary" : "btn-secondary"}`}
                      onClick={() => setSplitMusicSide("left")}
                    >
                      Música na Esquerda
                    </button>
                  </div>
                </div>
                {isBatchMode && (
                  <div className="batch-warning-note">
                    A opção VS já dividido será aplicada a todas as músicas deste lote.
                  </div>
                )}
              </>
            )}
          </div>
        </>
      ) : (
        <>
          <div
            id="multitrack-dropzone"
            className={`dropzone ${dragOver ? "drag-over" : ""}`}
            style={{ padding: "18px 16px" }}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              void ingestBrowserFiles(e.dataTransfer.files);
            }}
          >
            <input
              ref={mtFilesInputRef}
              type="file"
              multiple
              accept=".mp3,.wav,.flac,.m4a,.ogg,.aiff,.aif,.zip,audio/*"
              style={{ display: "none" }}
              onChange={(e) => {
                if (e.target.files) void ingestBrowserFiles(e.target.files);
              }}
            />
            <input
              ref={mtFolderInputRef}
              type="file"
              // @ts-expect-error non-standard folder selection attribute
              webkitdirectory=""
              multiple
              style={{ display: "none" }}
              onChange={(e) => {
                if (e.target.files) void ingestBrowserFiles(e.target.files);
              }}
            />
            <div className="dropzone-icon">
              <Layers size={22} />
            </div>
            <strong style={{ fontSize: 13.5 }}>
              Arraste as faixas separadas ou um pacote ZIP aqui
            </strong>
            <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              Click recebido é descartado automaticamente e Regência original fica disponível para alternar
            </span>
            <div className="mt-source-actions">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void handlePickMtFiles()}
              >
                <Upload size={13} /> Escolher arquivos
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void handlePickMtFolder()}
              >
                <FolderOpen size={13} /> Escolher pasta
              </button>
            </div>
          </div>

          {mtError && (
            <div className="regions-lock-banner" role="alert">
              <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{mtError}</span>
            </div>
          )}

          {mtEntries.length > 0 && (
            <div className="mt-review-box">
              <div className="mt-review-summary">
                <span>
                  {mtEntries.length} faixa(s) · {mtSummary.instrumentCount} grupo(s) musicais
                  {mtSummary.discarded > 0 ? ` · ${mtSummary.discarded} Click ignorado` : ""}
                  {mtSummary.hasOrigReg ? " · Regência Original incluída" : ""}
                  {mtIgnoredCount > 0 ? ` · ${mtIgnoredCount} ignorado(s)` : ""}
                </span>
                {mtSummary.needsReview > 0 && (
                  <span className="mt-review-badge">{mtSummary.needsReview} para revisar</span>
                )}
              </div>
              <div className="mt-review-list">
                {mtEntries.map((entry) => (
                  <div key={entry.key} className="mt-review-row">
                    <div className="mt-review-name" title={entry.displayName}>
                      <span>{entry.displayName}</span>
                      <small>{formatMb(entry.sizeBytes)}</small>
                    </div>
                    {entry.needsReview && <span className="mt-review-badge">Revisar</span>}
                    <select
                      className="select mt-role-select"
                      aria-label={`Função de ${entry.displayName}`}
                      value={entry.role}
                      onChange={(e) => {
                        const nextRole = e.target.value as MultitrackRole;
                        setMtEntries((prev) =>
                          prev.map((it) =>
                            it.key === entry.key ? { ...it, role: nextRole, needsReview: false } : it
                          )
                        );
                      }}
                    >
                      {ROLE_ORDER.map((r) => (
                        <option key={r} value={r}>
                          {MULTITRACK_ROLE_LABELS[r]}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {/* Song Title + Processing Options */}
      {!(importTab === "single" && isBatchMode) && (
        <div className="field">
          <label htmlFor="input-project-title">Nome do Projeto VS</label>
          <input
            id="input-project-title"
            className="input"
            placeholder="Ex.: Minha Música (Ao Vivo · VS)"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
      )}

      <div className="config-grid-3">
        {importTab === "single" && autoSeparate && (
          <div className="field">
            <label htmlFor="select-import-engine">Qualidade de Separação</label>
            <select
              id="select-import-engine"
              className="select"
              value={engine}
              onChange={(e) => {
                setEngineTouched(true);
                setEngine(e.target.value as SeparationEngine);
              }}
            >
              <option value="bs_roformer_cascade" disabled={!roformerOk}>
                {getEngineLabel("bs_roformer_cascade")}
              </option>
              <option value="bs_roformer_sw" disabled={!roformerOk}>
                {getEngineLabel("bs_roformer_sw")}
              </option>
              <option value="htdemucs_6s" disabled={!demucsOk}>
                {getEngineLabel("htdemucs_6s")}
              </option>
              <option value="htdemucs" disabled={!demucsOk}>
                {getEngineLabel("htdemucs")}
              </option>
              <option value="fast_dsp">{getEngineLabel("fast_dsp")}</option>
            </select>
          </div>
        )}

        <div className="field">
          <label htmlFor="select-import-voice">Voz da Regência</label>
          <select id="select-import-voice" className="select" value={voice} onChange={(e) => setVoice(e.target.value)}>
            {(health?.voices?.length
              ? health.voices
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

        <div className="field">
          <label htmlFor="select-import-click-preset">Click & Contagem Inicial</label>
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            <select
              id="select-import-click-preset"
              className="select"
              style={{ flex: "1 1 0", minWidth: 0 }}
              value={clickPreset}
              onChange={(e) => setClickPreset(e.target.value as ClickPreset)}
            >
              <option value="ableton_wood">Madeira</option>
              <option value="digital_beep">Eletrônico</option>
              <option value="rimshot">Aro</option>
              <option value="cowbell">Sino</option>
            </select>
            <select
              className="select input-mono"
              aria-label="Compassos de contagem inicial"
              style={{ flex: "0 0 96px", width: 96 }}
              value={countInBars}
              onChange={(e) => setCountInBars(parseInt(e.target.value, 10))}
            >
              <option value={0}>0 comp.</option>
              <option value={1}>1 comp.</option>
              <option value={2}>2 comp.</option>
              <option value={3}>3 comp.</option>
              <option value={4}>4 comp.</option>
            </select>
          </div>
        </div>
      </div>

      <div className="field">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <label>Sensibilidade a Variações de Andamento entre Regiões</label>
          <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--accent-amber)" }}>
            {sensitivity < 0.35
              ? "Conservadora"
              : sensitivity > 0.7
                ? "Alta (detecta mudanças sutis)"
                : "Balanceada"}{" "}
            ({Math.round(sensitivity * 100)}%)
          </span>
        </div>
        <EditableSlider
          sliderClassName="studio-slider amber"
          min={0.1}
          max={0.95}
          step={0.01}
          value={sensitivity}
          defaultValue={0.6}
          hideReadout
          ariaLabel="Sensibilidade a Variações de Andamento"
          title={`Sensibilidade: ${Math.round(sensitivity * 100)}%`}
          formatDisplay={(v) => `${Math.round(v * 100)}%`}
          formatEditInitial={(v) => String(Math.round(v * 100))}
          parseInput={(raw) => parsePercentInput(raw, 0.1, 0.95)}
          onChange={setSensitivity}
        />
      </div>

      {importTab === "single" && (
        <CloudSettingsCard
          compact
          cloud={health?.cloud ?? null}
          onCloudUpdated={onCloudUpdated}
          onNotify={onNotify}
        />
      )}
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          paddingTop: 10,
          flexShrink: 0,
          borderTop: "1px solid var(--border-subtle)",
        }}
      >
        <button
          id="btn-generate-demo"
          type="button"
          className="btn btn-secondary"
          disabled={isSubmitting}
          onClick={async () => {
            if (isSubmitting) return;
            setIsSubmitting(true);
            try {
              const ok = await onSubmitDemo("Demo · Novo Dia", buildConfig("fast_dsp"));
              if (ok) {
                setSelectedFiles([]);
                setIgnoredSingleCount(0);
                setBatchError(null);
                setFileErrors({});
                setTitle("");
                if (canClose) onClose();
              }
            } finally {
              setIsSubmitting(false);
            }
          }}
          title="Cria uma música de demonstração instantânea para testar o aplicativo"
        >
          <Sparkles size={15} color="#fbbf24" />
          {isSubmitting ? "Enviando..." : "Gerar Demonstração Rápida"}
        </button>

        {importTab === "single" ? (
          <button
            id="btn-start-processing"
            type="button"
            className="btn btn-primary"
            disabled={selectedFiles.length === 0 || isSubmitting}
            onClick={async () => {
              if (selectedFiles.length === 0 || isSubmitting) return;
              setIsSubmitting(true);
              setBatchError(null);
              setFileErrors({});
              try {
                const effEngine = autoSeparate ? engine : "none";
                const cfg = buildConfig(effEngine);
                const opts = {
                  skipSeparation: !autoSeparate,
                  splitChannelMusicSide: splitChannelEnabled ? splitMusicSide : null,
                };
                if (isBatchMode && onSubmitBatch) {
                  const items = selectedFiles.map((file, idx) => ({
                    file,
                    title: batchTitles[idx] || stripAudioExtension(file.name),
                  }));
                  setUploadProgress({ current: 1, total: items.length });
                  const result = await onSubmitBatch(items, cfg, {
                    ...opts,
                    onProgress: (current, total) => setUploadProgress({ current, total }),
                  });
                  const failedEntries = Object.entries(result.failedIndexes);
                  if (result.errorMessage) {
                    setBatchError(result.errorMessage);
                    return;
                  }
                  if (failedEntries.length > 0) {
                    const remainingFiles: File[] = [];
                    const remappedErrors: Record<number, string> = {};
                    for (let i = 0; i < selectedFiles.length; i += 1) {
                      if (result.failedIndexes[i]) {
                        remappedErrors[remainingFiles.length] = result.failedIndexes[i];
                        remainingFiles.push(selectedFiles[i]);
                      }
                    }
                    setSelectedFiles(remainingFiles);
                    setFileErrors(remappedErrors);
                    setBatchError(
                      `${failedEntries.length} música(s) não puderam ser enviadas. Revise os itens abaixo.`
                    );
                    return;
                  }
                  setSelectedFiles([]);
                  setIgnoredSingleCount(0);
                  setTitle("");
                  if (canClose) onClose();
                  return;
                }

                const targetFile = selectedFiles[0];
                const ok = await onSubmitFile(
                  targetFile,
                  title.trim() || stripAudioExtension(targetFile.name),
                  cfg,
                  opts
                );
                if (ok) {
                  setSelectedFiles([]);
                  setIgnoredSingleCount(0);
                  setTitle("");
                  if (canClose) onClose();
                }
              } finally {
                setUploadProgress(null);
                setIsSubmitting(false);
              }
            }}
          >
            {isSubmitting
              ? uploadProgress
                ? `Enviando ${uploadProgress.current} de ${uploadProgress.total}...`
                : "Adicionando..."
              : isBatchMode
                ? autoSeparate
                  ? `Processar ${selectedFiles.length} Músicas e Gerar VS`
                  : `Importar ${selectedFiles.length} VS Direto`
                : autoSeparate
                  ? "Processar Música e Gerar VS"
                  : "Importar VS Direto"}
          </button>
        ) : (
          <button
            id="btn-import-multitrack"
            type="button"
            className="btn btn-primary"
            disabled={
              isSubmitting ||
              !onSubmitMultitrack ||
              mtEntries.length === 0 ||
              mtSummary.instrumentCount === 0
            }
            onClick={async () => {
              if (!onSubmitMultitrack || mtEntries.length === 0 || isSubmitting) return;
              setIsSubmitting(true);
              try {
                const overrides: Record<string, string> = {};
                for (const e of mtEntries) {
                  overrides[e.key] = e.role;
                }
                const ok = await onSubmitMultitrack({
                  title: title.trim() || "VS Multipista",
                  config: buildConfig("none"),
                  roleOverrides: overrides,
                  localPaths: mtLocalPaths.length ? mtLocalPaths : undefined,
                  files: mtBrowserFiles.length ? mtBrowserFiles : undefined,
                });
                if (ok) {
                  setMtEntries([]);
                  setMtLocalPaths([]);
                  setMtBrowserFiles([]);
                  setTitle("");
                  if (canClose) onClose();
                }
              } finally {
                setIsSubmitting(false);
              }
            }}
          >
            {isSubmitting ? "Importando..." : "Importar VS"}
          </button>
        )}
      </div>
    </div>
  );

  if (canClose) {
    return (
      <div
        className="modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-modal-title"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget && !isSubmitting && onClose) onClose();
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !e.shiftKey && !isSubmitting && onClose) {
            e.stopPropagation();
            onClose();
          }
        }}
      >
        {content}
      </div>
    );
  }
  return <main className="welcome-screen">{content}</main>;
};
