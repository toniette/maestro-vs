import React, { useEffect, useRef, useState } from "react";
import { FileAudio, Sparkles, Upload, X } from "lucide-react";
import type {
  ClickPreset,
  HealthInfo,
  ProcessingConfig,
  SeparationEngine,
} from "../types";

interface ImportModalProps {
  health: HealthInfo | null;
  canClose: boolean;
  onClose: () => void;
  onSubmitFile: (file: File, title: string, config: ProcessingConfig) => void;
  onSubmitDemo: (title: string, config: ProcessingConfig) => void;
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
    ? { cls: "warn", label: "Regência PT-BR: Verificando..." }
    : edgeOk && espeakOk
      ? { cls: "ok", label: "Regência PT-BR: Neural + Offline" }
      : edgeOk
        ? { cls: "warn", label: "Regência PT-BR: Neural (sem offline)" }
        : espeakOk
          ? { cls: "warn", label: "Regência PT-BR: Apenas Offline" }
          : { cls: "warn", label: "Regência PT-BR: Beep Fallback" };

  const roformerOk = Boolean(health?.audio_separator_available);
  const cachedCount = health?.cached_models?.length ?? 0;
  const deviceLabel = (health?.device ?? "cpu").toUpperCase();
  const isRoformerSelected = engine === "bs_roformer_cascade" || engine === "bs_roformer_sw";

  const content = (
    <div className="welcome-card">
      <div className="welcome-header">
        <div>
          <h1>Criar Versão VS Multipista</h1>
          <p>
            Importe uma música para separar os stems por instrumento, mapear variações de andamento com
            quantização por região, gerar click sincronizado e regência falada em Português.
          </p>
        </div>
        {canClose && (
          <button className="btn btn-secondary btn-icon" onClick={onClose} title="Fechar">
            <X size={16} />
          </button>
        )}
      </div>

      {/* Engine status strip */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        <span className={`status-pill ${roformerOk ? "ok" : health?.demucs_available ? "warn" : "warn"}`}>
          {roformerOk
            ? `BS-RoFormer SOTA: Ativo (${deviceLabel})`
            : health?.demucs_available
              ? `Demucs 6-Stems: Ativo (${deviceLabel})`
              : "Separação: Preview DSP"}
        </span>
        <span className={`status-pill ${health?.rubberband_available ? "ok" : "warn"}`}>
          RubberBand R3: {health?.rubberband_available ? "Ativo (+ Bypass)" : "Librosa"}
        </span>
        <span className={`status-pill ${regenciaStatus.cls}`}>{regenciaStatus.label}</span>
        {roformerOk && (
          <span className={`status-pill ${cachedCount >= 2 ? "ok" : "warn"}`}>
            {cachedCount >= 2
              ? "Modelos SOTA: Pronto offline"
              : cachedCount === 1
                ? "Modelos SOTA: 1/2 em cache"
                : "Modelos SOTA: Download único na 1ª execução"}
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
          <label>Perfil de Separação de Stems</label>
          <select
            className="select"
            value={engine}
            onChange={(e) => {
              setEngineTouched(true);
              setEngine(e.target.value as SeparationEngine);
            }}
          >
            <option value="bs_roformer_cascade" disabled={!roformerOk}>
              Estúdio SOTA — 2 Estágios (BS-RoFormer)
            </option>
            <option value="bs_roformer_sw" disabled={!roformerOk}>
              SOTA 6 Stems Rápido (BS-RoFormer-SW)
            </option>
            <option value="htdemucs_6s" disabled={!health?.demucs_available}>
              Legado (Demucs 6 Stems)
            </option>
            <option value="htdemucs" disabled={!health?.demucs_available}>
              Legado (Demucs 4 Stems)
            </option>
            <option value="fast_dsp">Preview Rápido (DSP)</option>
          </select>
        </div>

        <div className="field">
          <label>Voz da Regência (PT-BR)</label>
          <select className="select" value={voice} onChange={(e) => setVoice(e.target.value)}>
            {(health?.voices?.length
              ? health.voices
              : [{ id: "pt-BR-AntonioNeural", name: "Antônio (PT-BR Masculino)", engine: "edge-tts" }]
            ).map((v) => (
              <option key={v.id} value={v.id} disabled={v.available === false}>
                {v.available === false ? `${v.name} (indisponível)` : v.name}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label>Click & Pré-Contagem</label>
          <div style={{ display: "flex", gap: 6 }}>
            <select
              className="select"
              value={clickPreset}
              onChange={(e) => setClickPreset(e.target.value as ClickPreset)}
            >
              <option value="ableton_wood">Woodblock</option>
              <option value="digital_beep">Beep</option>
              <option value="rimshot">Rimshot</option>
              <option value="cowbell">Cowbell</option>
            </select>
            <select
              className="select input-mono"
              style={{ width: 84 }}
              value={countInBars}
              onChange={(e) => setCountInBars(parseInt(e.target.value, 10))}
            >
              <option value={0}>0c</option>
              <option value={1}>1c</option>
              <option value={2}>2c</option>
              <option value={3}>3c</option>
              <option value={4}>4c</option>
            </select>
          </div>
        </div>
      </div>

      {isRoformerSelected && deviceLabel === "CPU" && (
        <div style={{ fontSize: 11.5, color: "var(--text-secondary)", lineHeight: 1.45 }}>
          Execução local em <strong>CPU</strong>: a separação SOTA em{" "}
          {engine === "bs_roformer_cascade" ? "2 estágios" : "passe único"} prioriza qualidade máxima
          para palco e pode levar vários minutos por música (cancelável a qualquer momento).
          {cachedCount < (engine === "bs_roformer_cascade" ? 2 : 1) &&
            " Na 1ª execução é necessária internet para baixar os checkpoints no cache persistente."}
        </div>
      )}

      <div className="field">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <label>Sensibilidade a Variações de Andamento entre Regiões</label>
          <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--accent-amber)" }}>
            {sensitivity < 0.35 ? "Conservadora" : sensitivity > 0.7 ? "Alta (detecta mudanças sutis)" : "Balanceada"} ({Math.round(sensitivity * 100)}%)
          </span>
        </div>
        <input
          type="range"
          className="studio-slider amber"
          min={0.1}
          max={0.95}
          step={0.05}
          value={sensitivity}
          onChange={(e) => setSensitivity(parseFloat(e.target.value))}
        />
      </div>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, paddingTop: 4 }}>
        <button
          id="btn-generate-demo"
          className="btn btn-secondary"
          onClick={() => onSubmitDemo("Demo · Novo Dia (Multi-BPM)", buildConfig("fast_dsp"))}
          title="Usa Preview Rápido (fast_dsp) para sintetizar uma música de teste multi-BPM instantaneamente"
        >
          <Sparkles size={15} color="#fbbf24" />
          Gerar Demo (Preview DSP)
        </button>

        <button
          id="btn-start-processing"
          className="btn btn-primary"
          disabled={!selectedFile}
          onClick={() => {
            if (selectedFile) {
              onSubmitFile(selectedFile, title.trim() || selectedFile.name, buildConfig());
            }
          }}
        >
          Processar Música e Gerar VS
        </button>
      </div>
    </div>
  );

  if (canClose) {
    return <div className="modal-backdrop">{content}</div>;
  }
  return <main className="welcome-screen">{content}</main>;
};
