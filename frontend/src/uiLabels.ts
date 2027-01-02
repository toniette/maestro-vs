export const FORBIDDEN_UI_TERMS: string[] = [
  "bs-roformer",
  "roformer",
  "demucs",
  "rubberband",
  "librosa",
  "fast_dsp",
  "dsp",
  "sota",
  "bypass",
  "zero-warp",
  "timemap",
  "drift",
  "raw_stems",
  "float 32",
  "checkpoint",
  "ckpt",
  "espeak",
  "edge-tts",
  "audio-separator",
  "motor python",
  "buffer",
  "pipeline",
  "cuda",
  "cpu",
  "neural",
  "tqdm",
  "beep fallback",
  "pré-roll",
  "pre-roll",
  "job",
  "jobs",
  "worker",
  "queue",
  "background",
  "thread",
  "nice",
  "semaphore",
  "polling",
  "backend",
  "servidor",
  "api",
  "localhost",
  "stems",
  "engine",
  "modelo",
  "pid",
  "cache",
  "lock",
  "boot",
  "reload",
  "sigstop",
  "sigcont",
  "gpu",
  "oauth",
  "notebook",
  "runtime",
  "token",
  "heartbeat",
  "retry",
  "requeue",
  "re-enfileirar",
];

const ENGINE_LABELS: Record<string, string> = {
  bs_roformer_cascade: "Qualidade de Estúdio",
  bs_roformer_sw: "Alta Qualidade",
  htdemucs_6s: "Padrão (6 instrumentos)",
  htdemucs: "Padrão (4 instrumentos)",
  fast_dsp: "Prévia Rápida",
  none: "Sem separação",
};

export const SHORT_TRACK_LABELS: Record<string, string> = {
  click: "Click",
  regencia: "Regência",
  music: "Música",
  drums: "Bateria",
  bass: "Baixo",
  guitar: "Guitarra",
  piano: "Teclado",
  vocals: "Voz",
  other: "Outros",
};

export function getShortTrackName(trackId: string, fallbackName?: string): string {
  return SHORT_TRACK_LABELS[trackId] ?? fallbackName ?? trackId;
}

export const MULTITRACK_ROLE_LABELS: Record<string, string> = {
  drums: "Bateria",
  bass: "Baixo",
  guitar: "Guitarra",
  piano: "Teclado",
  vocals: "Voz",
  other: "Outros",
  regencia_original: "Regência Original",
  discard_click: "Ignorar (Click)",
};

export function getMultitrackRoleLabel(role: string): string {
  return MULTITRACK_ROLE_LABELS[role] ?? "Outros";
}

const QUANTIZATION_LABELS: Record<string, string> = {
  bypass_identity: "Tempo original preservado",
  rubberband_r3: "Alinhado ao andamento",
  librosa_fallback: "Alinhado ao andamento",
};

const SUB_STAGE_LABELS: Record<string, string> = {
  queued: "Aguardando na fila",
  starting: "Iniciando",
  downloading_model: "Preparando recursos",
  loading_model: "Analisando música",
  separating: "Separando instrumentos",
  uploading_cloud: "Enviando para a nuvem",
  separating_cloud: "Separando na nuvem",
  downloading_cloud: "Baixando instrumentos",
  cloud_handoff: "Recebendo resultado da nuvem",
  retrying_queued: "Aguardando nova tentativa",
  quantizing: "Ajustando andamento",
  transposing: "Ajustando tom",
  rendering_guides: "Gerando Click e Regência",
  cancelling: "Cancelando...",
  cancelled: "Cancelado",
  completed: "Concluído",
  failed: "Não foi possível concluir",
  processing: "Processando",
};

const VOICE_LABELS: Record<string, string> = {
  "pt-BR-AntonioNeural": "Antônio (Masculino · Claro)",
  "pt-BR-FranciscaNeural": "Francisca (Feminino · Suave)",
  "offline-espeak-pt-br": "Voz Local (Sem Internet)",
};

export function getEngineLabel(engineId?: string | null): string {
  if (!engineId) return "Padrão";
  return ENGINE_LABELS[engineId] ?? "Padrão";
}

export function getQuantizationLabel(mode?: string | null): string {
  if (!mode) return "Alinhado ao andamento";
  return QUANTIZATION_LABELS[mode] ?? "Alinhado ao andamento";
}

export function getSubStageLabel(subStage?: string | null): string {
  if (!subStage) return "Processando";
  return SUB_STAGE_LABELS[subStage] ?? "Processando";
}

export function getExecutionModeLabel(
  mode?: "local" | "cloud" | "racing" | null
): string | null {
  if (mode === "racing") return "Nuvem + Computador";
  if (mode === "cloud") return "Nuvem";
  if (mode === "local") return "Computador";
  return null;
}

export function getVoiceLabel(voiceId: string, fallbackName?: string): string {
  if (VOICE_LABELS[voiceId]) return VOICE_LABELS[voiceId];
  if (fallbackName) {
    return fallbackName
      .replace(/\(.*espeak.*\)/gi, "(Sem Internet)")
      .replace(/MD Clássico/gi, "Claro")
      .replace(/PT-BR\s*/gi, "")
      .trim();
  }
  return "Voz Padrão";
}

export function formatPanLabel(pan: number): string {
  if (Math.abs(pan) < 0.06) return "C";
  const pct = Math.round(Math.abs(pan) * 100);
  return pan < 0 ? `E${pct}` : `D${pct}`;
}

export function getFriendlyErrorMessage(raw: unknown): string {
  const txt = raw instanceof Error ? raw.message : String(raw ?? "");
  const low = txt.toLowerCase();
  if (low.includes("failed to fetch") || low.includes("networkerror")) {
    return "Não foi possível conectar ao som do MaestroVS. Tente novamente em instantes.";
  }
  if (low.includes("429") || low.includes("limite da fila")) {
    return "A fila de preparo está cheia. Aguarde uma música concluir antes de adicionar outra.";
  }
  if (low.includes("413") || low.includes("muito grande")) {
    return "Arquivo muito grande. Escolha um arquivo de áudio menor.";
  }
  if (low.includes("senha") || low.includes("criptograf")) {
    return "O arquivo compactado está protegido por senha. Extraia antes de importar.";
  }
  if (low.includes("dentro de outro zip") || low.includes("inseguro") || low.includes("simbólic")) {
    return "O arquivo compactado contém itens não suportados. Extraia a pasta antes de importar.";
  }
  if (low.includes("409") || low.includes("em andamento") || low.includes("processada")) {
    return "Esta música está sendo processada no momento. Aguarde ou cancele antes de editar.";
  }
  if (low.includes("404") || low.includes("não encontrad")) {
    return "Item não encontrado.";
  }
  if (low.includes("espaço") || low.includes("disk")) {
    return "Espaço insuficiente em disco para concluir esta operação. Libere espaço no armazenamento e tente novamente.";
  }
  if (low.includes("memória") || low.includes("ram") || low.includes("oom")) {
    return "Memória insuficiente para concluir a separação. Feche outros programas ou tente uma opção mais leve.";
  }
  if (low.includes("410") || low.includes("temporário") || low.includes("não está mais disponível")) {
    return "O arquivo temporário desta música expirou. Envie o arquivo novamente.";
  }
  if (low.includes("corrompido") || low.includes("ilegível") || low.includes("sem canais")) {
    return "Este arquivo de áudio parece corrompido ou ilegível. Escolha outro arquivo.";
  }
  if (low.includes("cota") || low.includes("storagequota") || low.includes("drive")) {
    return "Espaço insuficiente no seu armazenamento na nuvem. Libere espaço ou limpe os arquivos de separação.";
  }
  if (low.includes("revogada") || low.includes("sessão google") || low.includes("reauth")) {
    return "Sua conexão com a conta foi encerrada. Conecte novamente para continuar usando a nuvem.";
  }
  if (low.includes("atualize o acelerador") || low.includes("versão incompatível")) {
    return "A página da nuvem está desatualizada. Reabra a página pelo aplicativo para continuar.";
  }
  if (low.includes("não está configurada")) {
    return "A conexão na nuvem não está disponível neste ambiente.";
  }
  if (low.includes("conexão") || low.includes("download") || low.includes("internet")) {
    return "Verifique sua conexão com a internet para baixar os recursos necessários na primeira vez.";
  }
  return "Não foi possível concluir a operação. Tente novamente.";
}
