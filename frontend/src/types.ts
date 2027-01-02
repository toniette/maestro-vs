export type SeparationEngine =
  | "bs_roformer_cascade"
  | "bs_roformer_sw"
  | "htdemucs_6s"
  | "htdemucs"
  | "fast_dsp"
  | "none";

export type ImportMode = "single_separated" | "single_unseparated" | "multitrack";
export type SourceChannelMode = "stereo" | "mono";
export type SplitChannelSide = "left" | "right";
export type RegenciaSourceMode = "generated" | "original";

export type MultitrackRole =
  | "drums"
  | "bass"
  | "guitar"
  | "piano"
  | "vocals"
  | "other"
  | "regencia_original"
  | "discard_click";

export interface MultitrackFileEntry {
  key: string;
  displayName: string;
  sizeBytes: number;
  role: MultitrackRole;
  confidence: number;
  needsReview: boolean;
  file?: File;
  sourcePath?: string;
  fromZip?: boolean;
}

export interface TrimSettings {
  enabled: boolean;
  mode: "auto" | "manual";
  start_sample: number;
  end_sample?: number | null;
  tail_fade_out_ms: number;
  extra_head_beats?: number;
}

export interface TrimAnalysis {
  auto_start_sample: number;
  auto_end_sample?: number | null;
  head_floor_db?: number | null;
  tail_floor_db?: number | null;
  confidence: number;
  bailout_reason?: string | null;
}

export interface ProcessingTelemetry {
  backend_id: string;
  models_used: string[];
  device: string;
  residual_policy: string;
  harmonic_bed_snr_db?: number | null;
  alignment_lag_samples: number;
  stage_alignment_lags_samples?: Record<string, number>;
  stage_lag_confidences?: Record<string, number>;
  stage_pre_residual_snr_db?: Record<string, number>;
  linked_gain_scale: number;
  linked_gain_db: number;
  quantization_mode: "bypass_identity" | "rubberband_r3" | "librosa_fallback" | string;
  max_timemap_drift_ms: number;
  trim_mode?: string;
  head_trim_sec?: number;
  tail_trim_sec?: number | null;
  auto_head_trim_sec?: number;
  auto_tail_trim_sec?: number | null;
  head_floor_db?: number | null;
  tail_floor_db?: number | null;
  tail_fade_out_ms?: number;
  click_stop_sec?: number | null;
  announcement_engine?: string | null;
  announcement_duration_sec?: number;
  announcement_bars?: number;
  lead_in_bars?: number;
  total_num_samples?: number;
  stage_timings_sec: Record<string, number>;
  warnings: string[];
  trimmed_head_past_bar1?: boolean;
  shifted_bars?: number;
  extra_head_beats?: number;
  total_lead_in_beats?: number;
  count_in_start_sec?: number;
  import_mode?: ImportMode;
  channel_mode?: SourceChannelMode;
  has_original_regencia?: boolean;
  discarded_files?: string[];
  imported_file_map?: Record<string, string>;
  detected_key?: string | null;
  key_confidence?: number | null;
  key_low_confidence?: boolean;
  key_modulation_detected?: boolean;
  key_second_candidate?: string | null;
  key_tuning_cents?: number | null;
  key_stems_used?: string[];
}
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
  | "contagem"
  | "personalizado";

export type ClickMultiplier = 0.5 | 1.0 | 2.0;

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
  click_multiplier?: ClickMultiplier;
}

export interface CueEvent {
  id: string;
  text: string;
  display_label: string;
  category: CueCategory;
  cue_kind?: "spoken" | "count_in";
  count_in_pattern?: string | null;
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

export interface BlockSpan {
  start_sec: number;
  end_sec: number;
}

export interface SkippedOverlapSlot {
  cue_id: string;
  bar: number;
  beat: number;
  text: string;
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
  stop_before_tail?: boolean;
  manual_stop_bar?: number | null;
  manual_stop_beat?: number | null;
}

export interface RegenciaSettings {
  voice: string;
  speech_rate: string;
  include_count_in: boolean;
  announce_track_name?: boolean;
  track_name_text?: string;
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
  trim?: TrimSettings;
}

export interface BpmCurvePoint {
  bar: number;
  time_quant: number;
  raw_bpm: number;
  quantized_bpm: number;
}

export interface ProjectMap {
  schema_version?: number;
  project_id: string;
  title: string;
  source_filename: string;
  source_relpath?: string | null;
  source_num_samples?: number | null;
  created_at: string;
  sample_rate: number;
  count_in_bars: number;
  count_in_duration_sec: number;
  announcement_bars?: number;
  reused_announcement_bars?: number;
  extra_announcement_bars?: number;
  lead_in_bars?: number;
  announcement_duration_sec?: number;
  total_bars: number;
  total_duration_sec: number;
  total_num_samples?: number;
  click_stop_sample?: number | null;
  average_bpm: number;
  separation_engine_used: string;
  processing_telemetry?: ProcessingTelemetry | null;
  trim_analysis?: TrimAnalysis | null;
  source_peaks_db?: number[];
  config: ProcessingConfig;
  regions: TempoRegion[];
  cues: CueEvent[];
  tracks: StemTrackInfo[];
  bpm_curve: BpmCurvePoint[];
  beat_times_orig: number[];
  beat_times_quant: number[];
  bar_start_times_quant: number[];
  regencia_wav_dirty?: boolean;
  trimmed_leading_bars?: number;
  head_overhang_sec?: number;
  tail_overhang_sec?: number;
  orig_to_quant_anchors?: Array<[number, number]>;
  lead_in_beats?: number;
  extra_head_beats?: number;
  count_in_start_sec?: number;
  import_mode?: ImportMode;
  source_channel_mode?: SourceChannelMode;
  split_channel_music_side?: SplitChannelSide | null;
  has_original_regencia?: boolean;
  active_regencia_source?: RegenciaSourceMode;
  original_regencia_peaks?: number[];
  loudness_lufs?: number | null;
  true_peak_db?: number | null;
  musical_key?: string | null;
  musical_key_source?: "auto" | "manual" | null;
  transpose_semitones?: number;
  transpose_drums?: boolean;
  cached_transpositions?: TranspositionCacheEntry[];
  track_dsp?: Record<string, TrackDspSettings>;
  processed_loudness_lufs?: number | null;
  processed_true_peak_db?: number | null;
  processed_loudness_dirty?: boolean;
  processed_loudness_hash?: string | null;
}

export type TrackInsertId = "polish" | "eq" | "gate" | "comp";
export type MasterInsertId = "tape" | "eq" | "buscomp" | "multiband";
export type EqFilterSlope = "6db" | "12db" | "lr12" | "18db" | "24db" | "lr24" | "36db" | "48db";
export type EqBandFilterType = "bell" | "low_shelf" | "high_shelf" | "notch";
export type EqSatMode = "tube" | "transistor";

export interface EqBandSettings {
  hz: number;
  gain_db: number;
  q: number;
  filter_type?: EqBandFilterType;
}

export interface PolimentoParams {
  enabled: boolean;
  amount: number;
  tune_hz?: number;
  body?: number;
  punch?: number;
  de_harsh?: number;
  reverb_send_override?: number;
  auto_makeup?: boolean;
}

export interface EqParams {
  enabled: boolean;
  hpf_enabled?: boolean;
  hpf_hz: number;
  hpf_slope?: EqFilterSlope;
  lpf_enabled?: boolean;
  lpf_hz: number;
  lpf_slope?: EqFilterSlope;
  sat_enabled?: boolean;
  sat_drive?: number;
  sat_mode?: EqSatMode;
  auto_makeup?: boolean;
  bands: EqBandSettings[];
}

export interface GateParams {
  enabled: boolean;
  threshold_db: number;
  range_db: number;
  attack_ms: number;
  hold_ms: number;
  release_ms: number;
}

export interface CompParams {
  enabled: boolean;
  threshold_db: number;
  ratio: number;
  knee_db: number;
  attack_ms: number;
  release_ms: number;
  makeup_db: number;
  peak_clamp: boolean;
  auto_makeup?: boolean;
}

export interface TrackDspSettings {
  enabled: boolean;
  customized?: boolean;
  insert_order?: TrackInsertId[];
  polish: PolimentoParams;
  eq: EqParams;
  gate: GateParams;
  comp: CompParams;
}

export interface MasterEqParams {
  enabled: boolean;
  hpf_enabled?: boolean;
  hpf_hz: number;
  hpf_slope?: EqFilterSlope;
  lpf_enabled?: boolean;
  lpf_hz: number;
  lpf_slope?: EqFilterSlope;
  sat_enabled?: boolean;
  sat_drive?: number;
  sat_mode?: EqSatMode;
  auto_makeup?: boolean;
  bands: EqBandSettings[];
}

export interface MasterBandParams {
  threshold_db: number;
  ratio: number;
  attack_ms: number;
  release_ms: number;
  makeup_db: number;
}

export interface MasterTapeParams {
  enabled: boolean;
  drive: number;
  tone: number;
  width: number;
  mono_bass_enabled?: boolean;
  mono_bass_hz: number;
  auto_makeup?: boolean;
}

export interface MasterBusCompParams {
  enabled: boolean;
  threshold_db: number;
  ratio: number;
  attack_ms: number;
  release_ms: number;
  makeup_db: number;
  sc_hpf_enabled?: boolean;
  sc_hpf_hz: number;
  mix: number;
  auto_makeup?: boolean;
}

export interface MasterChainSettings {
  enabled: boolean;
  customized?: boolean;
  master_order?: MasterInsertId[];
  tape?: MasterTapeParams;
  eq: MasterEqParams;
  bus_comp?: MasterBusCompParams;
  mb_enabled: boolean;
  mb_auto_makeup?: boolean;
  mb_f_low_hz: number;
  mb_f_mid_hz?: number;
  mb_f_high_hz: number;
  band_low: MasterBandParams;
  band_mid: MasterBandParams;
  band_high_mid?: MasterBandParams;
  band_high: MasterBandParams;
  limiter_enabled: boolean;
  limiter_ceiling_dbtp: number;
  max_boost_db: number;
}

export type StageOutputMode = "stereo" | "split_lr_guides_left" | "split_lr_guides_right";

export interface TranspositionCacheEntry {
  semitones: number;
  transpose_drums: boolean;
  dir_key: string;
  loudness_lufs?: number | null;
  true_peak_db?: number | null;
}

export type BootStatus = "booting" | "ready" | "error";

export type JobKind = "import" | "demo" | "reseparate" | "transpose";
export type JobLane = "heavy" | "fast";

export interface JobProgress {
  job_id: string;
  project_id: string;
  title?: string;
  kind?: JobKind;
  lane?: JobLane;
  separation_engine?: string | null;
  queue_position?: number | null;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  stage: string;
  sub_stage?: string;
  progress: number;
  detail: string;
  device?: string | null;
  cancellable?: boolean;
  paused_for_audio?: boolean;
  queued_at?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  error?: string | null;
  batch_id?: string | null;
  attempt?: number;
  max_attempts?: number;
  last_error?: string | null;
  execution_mode?: "local" | "cloud" | "racing" | null;
  cloud_notice?: string | null;
  can_retry?: boolean;
}

export interface BatchPreflightResponse {
  ok: boolean;
  available_slots: number;
  required_disk_bytes: number;
  free_disk_bytes: number;
  reason?: string | null;
}

export interface VoiceOption {
  id: string;
  name: string;
  engine: string;
  available?: boolean;
}

export type CloudWorkerStatus =
  | "disconnected"
  | "waiting_worker"
  | "warming_up"
  | "ready"
  | "version_mismatch"
  | "reauth_required"
  | "gpu_unavailable"
  | "quota_full";

export interface CloudHealthInfo {
  configured: boolean;
  connected: boolean;
  email?: string | null;
  worker_status: CloudWorkerStatus;
  colab_gpu_name?: string | null;
  cache_size_bytes: number;
  circuit_open_reason?: string | null;
  headless_token_warning?: boolean;
}

export interface HealthInfo {
  status: string;
  version: string;
  demucs_available: boolean;
  audio_separator_available?: boolean;
  rubberband_available: boolean;
  ffmpeg_available: boolean;
  edge_tts_available?: boolean;
  espeak_available?: boolean;
  device?: string;
  models_dir?: string;
  cached_models?: string[];
  cached_ready_engines?: Record<string, boolean>;
  active_backend?: string;
  queue_depth?: number;
  max_queue_depth?: number;
  cloud?: CloudHealthInfo;
  voices: VoiceOption[];
}

export interface TrackMixState {
  volume: number; // 0..1.35
  pan: number; // -1..+1
  muted: boolean;
  solo: boolean;
  mono?: boolean;
}

export type AppMode = "studio" | "show";

export interface PartialTrackMixOverride {
  volume?: number;
  pan?: number;
  muted?: boolean;
  mono?: boolean;
}

export interface ShowTrackMixDefaults {
  volume: number;
  pan: number;
  muted: boolean;
  mono?: boolean;
}

export interface ShowSongItem {
  id: string;
  type: "song";
  project_id: string;
  cached_title: string;
  key?: string | null;
  manual_trim_db?: number;
  transpose_semitones?: number | null;
  notes: string;
  mix_overrides: Record<string, PartialTrackMixOverride>;
}

export interface ShowDividerItem {
  id: string;
  type: "divider";
  divider_kind: "section" | "break";
  label: string;
  notes: string;
}

export type ShowItem = ShowSongItem | ShowDividerItem;

export interface ShowPlan {
  schema_version: number;
  show_id: string;
  name: string;
  created_at: string;
  updated_at: string;
  master_volume: number;
  target_lufs?: number | null;
  target_lufs_saved?: number | null;
  auto_advance?: boolean;
  auto_advance_countdown_sec?: number;
  keep_guides_on_panic?: boolean;
  master_chain?: MasterChainSettings | null;
  stage_output_mode?: StageOutputMode;
  default_mix: Record<string, ShowTrackMixDefaults>;
  items: ShowItem[];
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
  track_mono?: Record<string, boolean>;
  track_pans?: Record<string, number>;
  vs_trim_db?: number;
  global_trim_db?: number;
  apply_track_dsp?: boolean;
  show_master_chain?: MasterChainSettings | null;
  transpose_semitones?: number;
  transpose_drums?: boolean;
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
      pickMultitrackFiles?: () => Promise<string[]>;
      pickMultitrackFolder?: () => Promise<string[]>;
      inspectMultitrackPaths?: (paths: string[]) => Promise<{
        entries: Array<{ name: string; sizeBytes: number; sourcePath: string; fromZip: boolean }>;
        ignoredCount: number;
      }>;
      openFolder: (folderPath: string) => Promise<boolean>;
      saveBackupZip?: (defaultName: string) => Promise<string | null>;
      pickBackupZip?: () => Promise<string | null>;
      getEngineUrl: () => Promise<string>;
      getLocalToken?: () => Promise<string>;
      openExternal?: (url: string) => Promise<boolean>;
      onFlushState?: (cb: () => void) => () => void;
      notifyFlushStateDone?: () => void;
    };
  }
}
