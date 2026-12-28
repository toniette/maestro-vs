import React, { useEffect, useRef, useState } from "react";
import { FileAudio, Sparkles, Upload, X } from "lucide-react";
import type {
  ClickPreset,
  HealthInfo,
  ProcessingConfig,
  SeparationEngine,
} from "../types";
import { getEngineLabel, getVoiceLabel } from "../uiLabels";
import { EditableSlider, parsePercentInput } from "./EditableSlider";

interface ImportModalProps {
  health: HealthInfo | null;
  canClose: boolean;
  onClose: () => void;
  onSubmitFile: (file: File, title: string, config: ProcessingConfig) => Promise<boolean>;
  onSubmitDemo: (title: string, config: ProcessingConfig) => Promise<boolean>;
}

function pickDefaultEngine(health: HealthInfo | null): SeparationEngine {
  if (health?.audio_separator_available) return "bs_roformer_cascade";
  if (health?.demucs_available) return "htdemucs_6s";
  return "fast_dsp";
}

export const ImportModal: React.FC<ImportModalProps> = ({
  health,
  canClose,
  onClose,
  onSubmitFile,
  onSubmitDemo,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [title, setTitle] = useState<string>("");
  const [dragOver, setDragOver] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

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

  const handleFilePick = (file: File | undefined) => {
    if (!file) return;
    setSelectedFile(file);
    if (!title.trim()) {
      setTitle(file.name.replace(/\.[^.]+$/, ""));
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    handleFilePick(e.dataTransfer.files?.[0]);
  };

  const edgeOk = health ? (health.edge_tts_available ?? true) : false;
  const espeakOk = health ? (health.espeak_available ?? false) : false;
  const regenciaStatus = !health
    ? { cls: "warn", label: "Regência: Verificando..." }
    : edgeOk
      ? { cls: "ok", label: "Regência: Pronta" }
      : espeakOk
        ? { cls: "warn", label: "Regência: Modo local" }
        : { cls: "warn", label: "Regência: Indisponível" };

  const roformerOk = Boolean(health?.audio_separator_available);
  const cachedCount = health?.cached_models?.length ?? 0;
  const isQualitySelected = engine === "bs_roformer_cascade" || engine === "bs_roformer_sw";

  const content = (
    <div className="welcome-card">
      <div className="welcome-header">
        <div>
          <h1>Nova Música VS</h1>
          <p>
            Escolha uma música para separar os instrumentos, alinhar o andamento, gerar o click e
            montar a regência falada em Português.
          </p>
        </div>
        {canClose && (
          <button className="btn btn-secondary btn-icon" onClick={onClose} title="Fechar">
            <X size={16} />
          </button>
        )}
      </div>

      {/* Status strip (no technical names) */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        <span className={`status-pill ${roformerOk || health?.demucs_available ? "ok" : "warn"}`}>
          {roformerOk
            ? "Separação: Qualidade de Estúdio"
            : health?.demucs_available
              ? "Separação: Padrão"
              : "Separação: Prévia Rápida"}
        </span>
        <span className={`status-pill ${health?.rubberband_available ? "ok" : "warn"}`}>
          Andamento: {health?.rubberband_available ? "Alta precisão" : "Padrão"}
        </span>
        <span className={`status-pill ${regenciaStatus.cls}`}>{regenciaStatus.label}</span>
        {roformerOk && (
          <span className={`status-pill ${cachedCount >= 2 ? "ok" : "warn"}`}>
            {cachedCount >= 2
              ? "Pronto para usar sem internet"
              : "Na primeira vez, prepara recursos pela internet"}
          </span>
        )}
      </div>

      {/* Dropzone */}
      <div
        id="audio-dropzone"
        className={`dropzone ${dragOver ? "drag-over" : ""}`}
        onClick={() => fileInputRef.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={handleDrop}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".mp3,.wav,.flac,.m4a,.ogg,.aiff,.aif,audio/*"
          style={{ display: "none" }}
          onChange={(e) => handleFilePick(e.target.files?.[0])}
        />
        <div className="dropzone-icon">
          {selectedFile ? <FileAudio size={22} /> : <Upload size={22} />}
        </div>
        {selectedFile ? (
          <>
            <strong style={{ fontSize: 14, color: "#fbbf24" }}>{selectedFile.name}</strong>
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
              {(selectedFile.size / (1024 * 1024)).toFixed(2)} MB · Clique para trocar arquivo
            </span>
          </>
        ) : (
          <>
            <strong style={{ fontSize: 14 }}>Arraste sua música aqui ou clique para escolher</strong>
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
              Suporta MP3, WAV, FLAC, M4A, OGG e AIFF
            </span>
          </>
        )}
      </div>

      {/* Song Title + Processing Options */}
      <div className="field">
        <label>Nome do Projeto VS</label>
        <input
          id="input-project-title"
          className="input"
          placeholder="Ex.: Minha Música (Ao Vivo · VS)"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      </div>

      <div className="config-grid-3">
        <div className="field">
          <label>Qualidade de Separação</label>
          <select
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
            <option value="htdemucs_6s" disabled={!health?.demucs_available}>
              {getEngineLabel("htdemucs_6s")}
            </option>
            <option value="htdemucs" disabled={!health?.demucs_available}>
              {getEngineLabel("htdemucs")}
            </option>
            <option value="fast_dsp">{getEngineLabel("fast_dsp")}</option>
          </select>
        </div>

        <div className="field">
          <label>Voz da Regência</label>
          <select className="select" value={voice} onChange={(e) => setVoice(e.target.value)}>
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
          <label>Click & Contagem Inicial</label>
          <div style={{ display: "flex", gap: 6 }}>
            <select
              className="select"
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
              style={{ width: 84 }}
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

      {isQualitySelected && (
        <div style={{ fontSize: 11.5, color: "var(--text-secondary)", lineHeight: 1.45 }}>
          Esta opção prioriza máxima fidelidade dos instrumentos e pode levar mais tempo para
          concluir (você pode cancelar quando quiser).
          {cachedCount < (engine === "bs_roformer_cascade" ? 2 : 1) &&
            " Na primeira vez, mantenha conexão com a internet para preparar os recursos."}
        </div>
      )}

      <div className="field">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <label>Sensibilidade a Variações de Andamento entre Regiões</label>
          <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--accent-amber)" }}>
            {sensitivity < 0.35 ? "Conservadora" : sensitivity > 0.7 ? "Alta (detecta mudanças sutis)" : "Balanceada"} ({Math.round(sensitivity * 100)}%)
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

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, paddingTop: 4 }}>
        <button
          id="btn-generate-demo"
          className="btn btn-secondary"
          disabled={isSubmitting}
          onClick={async () => {
            if (isSubmitting) return;
            setIsSubmitting(true);
            try {
              const ok = await onSubmitDemo("Demo · Novo Dia", buildConfig("fast_dsp"));
              if (ok) {
                setSelectedFile(null);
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

        <button
          id="btn-start-processing"
          className="btn btn-primary"
          disabled={!selectedFile || isSubmitting}
          onClick={async () => {
            if (!selectedFile || isSubmitting) return;
            setIsSubmitting(true);
            try {
              const ok = await onSubmitFile(
                selectedFile,
                title.trim() || selectedFile.name,
                buildConfig()
              );
              if (ok) {
                setSelectedFile(null);
                setTitle("");
                if (canClose) onClose();
              }
            } finally {
              setIsSubmitting(false);
            }
          }}
        >
          {isSubmitting ? "Adicionando..." : "Processar Música e Gerar VS"}
        </button>
      </div>
    </div>
  );

  if (canClose) {
    return <div className="modal-backdrop">{content}</div>;
  }
  return <main className="welcome-screen">{content}</main>;
};
