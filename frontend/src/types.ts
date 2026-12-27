export type SeparationEngine = "htdemucs_6s" | "htdemucs" | "fast_dsp";
export type ClickPreset = "ableton_wood" | "digital_beep" | "rimshot" | "cowbell";
export type ClickSubdivision = "1/4" | "1/8" | "1/16";
export type CueCategory =
  | "estrutura"
  | "entrada"
  | "solo"
  | "virada"
  | "frase"
  | "pausa"
  | "andamento"
  | "personalizado";

export interface TempoRegion {
  id: string;
  name: string;
  start_bar: number;
  end_bar: number;
  original_bpm: number;
  target_bpm: number;
  time_signature_num: number;
  time_signature_den: number;
  start_time_orig: number;
  end_time_orig: number;
  start_time_quant: number;
  end_time_quant: number;
  color: string;
  section_type: string;
}

export interface CueEvent {
  id: string;
  text: string;
  display_label: string;
  category: CueCategory;
  event_bar: number;
  event_beat: number;
  lead_beats: number;
  time_quant: number;
  speak_time_quant: number;
  enabled: boolean;
  auto_detected: boolean;
  confidence: number;
  instrument?: string | null;
}

export interface StemTrackInfo {
  id: string;
  name: string;
  filename: string;
  category: "guide" | "stem";
  color: string;
  default_volume: number;
  default_pan: number;
  muted: boolean;
  solo: boolean;
  duration_sec: number;
  peaks: number[];
}

export interface ClickSettings {
  preset: ClickPreset;
  subdivision: ClickSubdivision;
  count_in_bars: number;
  accent_downbeat: boolean;
  volume: number;
}

export interface RegenciaSettings {
  voice: string;
  speech_rate: string;
  include_count_in: boolean;
  include_structure: boolean;
  include_entrances: boolean;
  include_solos: boolean;
  include_fills: boolean;
  include_phrases: boolean;
  include_breaks: boolean;
  include_tempo_changes: boolean;
  volume: number;
}

export interface ProcessingConfig {
  separation_engine: SeparationEngine;
  sample_rate: number;
  tempo_change_sensitivity: number;
  force_single_bpm?: number | null;
  click: ClickSettings;
  regencia: RegenciaSettings;
}

export interface BpmCurvePoint {
  bar: number;
  time_quant: number;
  raw_bpm: number;
  quantized_bpm: number;
}

export interface ProjectMap {
  project_id: string;
  title: string;
  source_filename: string;
  created_at: string;
  sample_rate: number;
  count_in_bars: number;
  count_in_duration_sec: number;
  total_bars: number;
  total_duration_sec: number;
  average_bpm: number;
  separation_engine_used: string;
  config: ProcessingConfig;
  regions: TempoRegion[];
  cues: CueEvent[];
  tracks: StemTrackInfo[];
  bpm_curve: BpmCurvePoint[];
  beat_times_orig: number[];
  beat_times_quant: number[];
  bar_start_times_quant: number[];
}

export interface JobProgress {
  job_id: string;
  project_id: string;
  status: "queued" | "running" | "completed" | "failed";
  stage: string;
  progress: number;
  detail: string;
  error?: string | null;
}

export interface VoiceOption {
  id: string;
  name: string;
  engine: string;
  available?: boolean;
}

export interface HealthInfo {
  status: string;
  version: string;
  demucs_available: boolean;
  rubberband_available: boolean;
  ffmpeg_available: boolean;
  edge_tts_available?: boolean;
  espeak_available?: boolean;
  voices: VoiceOption[];
}

export interface TrackMixState {
  volume: number; // 0..1.35
  pan: number; // -1..+1
  muted: boolean;
  solo: boolean;
}

export interface ExportRequest {
  output_dir?: string | null;
  sample_rate: number;
  bit_depth: number;
  include_tracks: string[];
  include_combined_guide: boolean;
  include_vs_mix: boolean;
  exclude_vocals_from_vs_mix: boolean;
  track_gains: Record<string, number>;
  as_zip: boolean;
}

export interface ExportResponse {
  success: boolean;
  path: string;
  is_zip: boolean;
  download_url?: string | null;
  files: string[];
}

declare global {
  interface Window {
    maestroDesktop?: {
      isDesktop: boolean;
      platform: string;
      pickExportFolder: () => Promise<string | null>;
      openFolder: (folderPath: string) => Promise<boolean>;
      getEngineUrl: () => Promise<string>;
    };
  }
}
