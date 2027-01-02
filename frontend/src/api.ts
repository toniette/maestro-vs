import type {
  BatchPreflightResponse,
  ClickSettings,
  CloudHealthInfo,
  CueEvent,
  ExportRequest,
  ExportResponse,
  HealthInfo,
  JobProgress,
  ProcessingConfig,
  ProjectMap,
  RegenciaSettings,
  RegenciaSourceMode,
  SeparationEngine,
  ShowPlan,
  SplitChannelSide,
  TempoRegion,
  TrackDspSettings,
  TrimSettings,
} from "./types";
import { getFriendlyErrorMessage } from "./uiLabels";

let baseApiUrl = "";
let localAuthToken = "";

export async function initApiBase(): Promise<void> {
  if (window.maestroDesktop) {
    try {
      const url = await window.maestroDesktop.getEngineUrl();
      if (url && window.location.protocol === "file:") {
        baseApiUrl = url;
      }
    } catch {
      // keep relative /api
    }
    try {
      if (window.maestroDesktop.getLocalToken) {
        const tok = await window.maestroDesktop.getLocalToken();
        if (tok) localAuthToken = tok;
      }
    } catch {
      // keep empty token in non-desktop browser mode
    }
  }
}

export function localAuthHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  if (localAuthToken) {
    headers["X-Maestro-Local-Token"] = localAuthToken;
  }
  return headers;
}

export async function fetchCloudStatus(): Promise<CloudHealthInfo> {
  return handleJson<CloudHealthInfo>(
    await fetch(apiUrl("/api/cloud/google/status"), {
      headers: localAuthHeaders(),
    })
  );
}

export async function startGoogleAuth(): Promise<{ auth_url: string }> {
  return handleJson<{ auth_url: string }>(
    await fetch(apiUrl("/api/cloud/google/auth-url"), {
      method: "POST",
      headers: localAuthHeaders(),
    })
  );
}

export async function disconnectGoogle(): Promise<{ disconnected: boolean }> {
  return handleJson<{ disconnected: boolean }>(
    await fetch(apiUrl("/api/cloud/google/disconnect"), {
      method: "POST",
      headers: localAuthHeaders(),
    })
  );
}

export async function clearCloudCache(): Promise<{
  deleted_count: number;
  reclaimed_bytes: number;
}> {
  return handleJson<{ deleted_count: number; reclaimed_bytes: number }>(
    await fetch(apiUrl("/api/cloud/google/clear-cache"), {
      method: "POST",
      headers: localAuthHeaders(),
    })
  );
}

export async function fetchColabNotebookUrl(): Promise<{
  url: string;
  pipeline_fingerprint: string;
  protocol_version: number;
}> {
  return handleJson(
    await fetch(apiUrl("/api/cloud/google/notebook-url"), {
      headers: localAuthHeaders(),
    })
  );
}

export function apiUrl(path: string): string {
  return `${baseApiUrl}${path}`;
}

async function handleJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const txt = await res.text();
    let msg = txt;
    try {
      const parsed = JSON.parse(txt);
      msg = parsed.detail || parsed.error || txt;
    } catch {
      // raw text
    }
    throw new Error(getFriendlyErrorMessage(msg || `Erro ${res.status}`));
  }
  return res.json() as Promise<T>;
}

async function fetchWithTimeout(
  url: string,
  init?: RequestInit,
  timeoutMs = 5000
): Promise<Response> {
  const controller = new AbortController();
  const externalSignal = init?.signal;
  let onExternalAbort: (() => void) | null = null;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      onExternalAbort = () => controller.abort(externalSignal.reason);
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export async function fetchHealth(timeoutMs = 5000, signal?: AbortSignal): Promise<HealthInfo> {
  return handleJson<HealthInfo>(await fetchWithTimeout(apiUrl("/api/health"), signal ? { signal } : undefined, timeoutMs));
}

export async function fetchProjects(timeoutMs = 5000, signal?: AbortSignal): Promise<ProjectMap[]> {
  return handleJson<ProjectMap[]>(await fetchWithTimeout(apiUrl("/api/projects"), signal ? { signal } : undefined, timeoutMs));
}

export async function fetchProject(projectId: string, signal?: AbortSignal): Promise<ProjectMap> {
  return handleJson<ProjectMap>(
    await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}`), signal ? { signal } : undefined)
  );
}

export async function deleteProject(projectId: string): Promise<void> {
  await handleJson(await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}`), { method: "DELETE" }));
}

export async function preflightBatchImport(
  fileCount: number,
  totalBytes: number,
  separationEngine: SeparationEngine
): Promise<BatchPreflightResponse> {
  return handleJson<BatchPreflightResponse>(
    await fetch(apiUrl("/api/projects/batch-preflight"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        file_count: fileCount,
        total_bytes: totalBytes,
        separation_engine: separationEngine,
      }),
    })
  );
}

export async function uploadSongProject(
  file: File,
  title: string,
  config: ProcessingConfig,
  options?: {
    skipSeparation?: boolean;
    splitChannelMusicSide?: SplitChannelSide | null;
    batchId?: string;
    maxAttempts?: number;
  }
): Promise<{ job_id: string; project_id: string; job?: JobProgress }> {
  const fd = new FormData();
  fd.append("file", file);
  fd.append("title", title);
  fd.append("config_json", JSON.stringify(config));
  if (options?.skipSeparation) {
    fd.append("skip_separation", "true");
  }
  if (options?.splitChannelMusicSide) {
    fd.append("split_channel_music_side", options.splitChannelMusicSide);
  }
  if (options?.batchId) {
    fd.append("batch_id", options.batchId);
  }
  if (typeof options?.maxAttempts === "number") {
    fd.append("max_attempts", String(options.maxAttempts));
  }
  return handleJson(
    await fetch(apiUrl("/api/projects/upload"), {
      method: "POST",
      body: fd,
    })
  );
}

export async function importMultitrackLocal(
  paths: string[],
  title: string,
  config: ProcessingConfig,
  roleOverrides: Record<string, string>
): Promise<{ job_id: string; project_id: string; job?: JobProgress }> {
  return handleJson(
    await fetch(apiUrl("/api/projects/import-multitrack-local"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        paths,
        title,
        config,
        role_overrides: roleOverrides,
      }),
    })
  );
}

export async function importMultitrackFiles(
  files: File[],
  title: string,
  config: ProcessingConfig,
  roleOverrides: Record<string, string>
): Promise<{ job_id: string; project_id: string; job?: JobProgress }> {
  const fd = new FormData();
  files.forEach((f) => fd.append("files", f, f.name));
  fd.append("title", title);
  fd.append("config_json", JSON.stringify(config));
  fd.append("role_overrides_json", JSON.stringify(roleOverrides));
  return handleJson(
    await fetch(apiUrl("/api/projects/import-multitrack"), {
      method: "POST",
      body: fd,
    })
  );
}

export async function setRegenciaSource(
  projectId: string,
  source: RegenciaSourceMode
): Promise<ProjectMap> {
  return handleJson<ProjectMap>(
    await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/regencia-source`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source }),
    })
  );
}

export async function updateProjectDsp(
  projectId: string,
  trackDsp: Record<string, TrackDspSettings>
): Promise<ProjectMap> {
  return handleJson<ProjectMap>(
    await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/dsp`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(trackDsp),
    })
  );
}

export async function createDemoProject(
  title: string,
  config: ProcessingConfig
): Promise<{ job_id: string; project_id: string; job?: JobProgress }> {
  return handleJson(
    await fetch(apiUrl("/api/projects/demo"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, config }),
    })
  );
}

export async function fetchJob(jobId: string, signal?: AbortSignal): Promise<JobProgress> {
  return handleJson<JobProgress>(
    await fetch(apiUrl(`/api/jobs/${encodeURIComponent(jobId)}`), signal ? { signal } : undefined)
  );
}

export async function fetchActiveJobs(timeoutMs = 5000, signal?: AbortSignal): Promise<JobProgress[]> {
  return handleJson<JobProgress[]>(await fetchWithTimeout(apiUrl("/api/jobs"), signal ? { signal } : undefined, timeoutMs));
}

export async function cancelJob(jobId: string): Promise<JobProgress> {
  return handleJson<JobProgress>(
    await fetch(apiUrl(`/api/jobs/${encodeURIComponent(jobId)}/cancel`), { method: "POST" })
  );
}

export async function deleteJob(jobId: string): Promise<{ deleted: boolean; job_id: string }> {
  return handleJson(
    await fetch(apiUrl(`/api/jobs/${encodeURIComponent(jobId)}`), { method: "DELETE" })
  );
}

export async function clearFinishedJobs(): Promise<{ cleared: number }> {
  return handleJson(
    await fetch(apiUrl("/api/jobs/clear-finished"), { method: "POST" })
  );
}

export async function cancelAllJobs(
  batchId?: string
): Promise<{ cancelled_ids: string[]; count: number }> {
  return handleJson(
    await fetch(apiUrl("/api/jobs/cancel-all"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(batchId ? { batch_id: batchId } : {}),
    })
  );
}

export async function retryJob(
  jobId: string
): Promise<{ job_id: string; project_id: string; job?: JobProgress }> {
  return handleJson(
    await fetch(apiUrl(`/api/jobs/${encodeURIComponent(jobId)}/retry`), {
      method: "POST",
    })
  );
}

export async function sendPlaybackGuard(
  clientId: string,
  active: boolean,
  reason: "playing" | "show_mode" | "idle",
  keepalive = false
): Promise<void> {
  try {
    await fetch(apiUrl("/api/system/playback-guard"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: clientId, active, reason }),
      keepalive,
    });
  } catch {
    // Non-fatal heartbeat; server lease watchdog handles recovery
  }
}

export async function reseparateProject(
  projectId: string,
  separationEngine: SeparationEngine
): Promise<{ job_id: string; project_id: string; job?: JobProgress }> {
  return handleJson(
    await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/reseparate`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ separation_engine: separationEngine }),
    })
  );
}

export async function updateRegions(
  projectId: string,
  regions: TempoRegion[],
  click?: ClickSettings,
  regencia?: RegenciaSettings
): Promise<ProjectMap> {
  return handleJson<ProjectMap>(
    await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/regions`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ regions, click, regencia }),
    })
  );
}

export async function updateCues(
  projectId: string,
  cues: CueEvent[],
  regencia?: RegenciaSettings,
  deferWav = false
): Promise<ProjectMap> {
  return handleJson<ProjectMap>(
    await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/cues`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cues, regencia, defer_wav: deferWav }),
    })
  );
}

export interface VoiceClipMeta {
  key: string;
  phrase_key: string;
  text: string;
  rate: string;
  duration_sec: number;
  engine_used: string;
  mini_peaks: number[];
}

export async function fetchVoiceClipManifest(
  voice: string,
  speechRate: string,
  sampleRate: number,
  items: Array<{ text: string; rate?: string }>
): Promise<VoiceClipMeta[]> {
  const data = await handleJson<{ clips: VoiceClipMeta[] }>(
    await fetch(apiUrl("/api/voice/clips/manifest"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ voice, speech_rate: speechRate, sample_rate: sampleRate, items }),
    })
  );
  return data.clips ?? [];
}

export function voiceClipUrl(clipKey: string): string {
  return apiUrl(`/api/voice/clip/${encodeURIComponent(clipKey)}`);
}

export async function resetProjectCues(
  projectId: string,
  regencia?: RegenciaSettings
): Promise<ProjectMap> {
  return handleJson<ProjectMap>(
    await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/cues/reset`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(regencia ? { regencia } : {}),
    })
  );
}

export async function updateClick(
  projectId: string,
  click: ClickSettings
): Promise<ProjectMap> {
  return handleJson<ProjectMap>(
    await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/click`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(click),
    })
  );
}

export async function updateTrim(
  projectId: string,
  trim: TrimSettings,
  click?: ClickSettings
): Promise<ProjectMap> {
  const payload = click ? { trim, click } : trim;
  return handleJson<ProjectMap>(
    await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/trim`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
  );
}

export async function previewVoiceCue(
  text: string,
  voice: string,
  speechRate: string
): Promise<ArrayBuffer> {
  const res = await fetch(apiUrl("/api/voice/preview"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, voice, speech_rate: speechRate }),
  });
  if (!res.ok) throw new Error("Falha ao gerar prévia da voz");
  return res.arrayBuffer();
}

export async function exportMultitrack(
  projectId: string,
  req: ExportRequest
): Promise<ExportResponse> {
  return handleJson<ExportResponse>(
    await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/export`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    })
  );
}

export function trackWavUrl(
  projectId: string,
  trackId: string,
  cacheBust: string | number,
  transpose?: number,
  transposeDrums?: boolean
): string {
  const params = new URLSearchParams({ v: String(cacheBust) });
  if (transpose !== undefined && transpose !== 0) {
    params.set("transpose", String(Math.round(transpose)));
    if (transposeDrums) params.set("drums", "1");
  }
  return apiUrl(`/api/projects/${encodeURIComponent(projectId)}/tracks/${encodeURIComponent(trackId)}.wav?${params.toString()}`);
}

export async function analyzeProjectLoudness(projectId: string): Promise<ProjectMap> {
  return handleJson<ProjectMap>(
    await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/analyze-loudness`), { method: "POST" })
  );
}

export async function updateProjectKey(
  projectId: string,
  musicalKey: string | null
): Promise<ProjectMap> {
  return handleJson<ProjectMap>(
    await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/key`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ musical_key: musicalKey }),
    })
  );
}

export async function analyzeProjectKey(
  projectId: string,
  force = false
): Promise<ProjectMap> {
  const res = await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/analyze-key`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ force }),
  });
  if (!res.ok) {
    let detail = `Erro ${res.status}`;
    try {
      const data = (await res.json()) as { detail?: string };
      if (data?.detail) detail = data.detail;
    } catch {
      // ignore
    }
    throw new Error(detail);
  }
  return (await res.json()) as ProjectMap;
}

export async function updateClickMultipliers(
  projectId: string,
  regionMultipliers: Record<string, number>
): Promise<ProjectMap> {
  return handleJson<ProjectMap>(
    await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/click-multipliers`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ region_multipliers: regionMultipliers }),
    })
  );
}

export async function transposeProject(
  projectId: string,
  semitones: number,
  transposeDrums = false
): Promise<{ status: number; project?: ProjectMap; job?: JobProgress }> {
  const res = await fetch(apiUrl(`/api/projects/${encodeURIComponent(projectId)}/transpose`), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ semitones, transpose_drums: transposeDrums }),
  });
  if (!res.ok) {
    let detail = `Erro ${res.status}`;
    try {
      const data = (await res.json()) as { detail?: string };
      if (data?.detail) detail = data.detail;
    } catch {
      // ignore
    }
    throw new Error(detail);
  }
  const data = await res.json();
  if (res.status === 202) {
    return { status: 202, job: data as JobProgress };
  }
  return { status: 200, project: data as ProjectMap };
}

export async function fetchShows(signal?: AbortSignal): Promise<ShowPlan[]> {
  return handleJson<ShowPlan[]>(await fetch(apiUrl("/api/shows"), signal ? { signal } : undefined));
}

export async function createShow(plan: Partial<ShowPlan> & { name: string }): Promise<ShowPlan> {
  return handleJson<ShowPlan>(
    await fetch(apiUrl("/api/shows"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(plan),
    })
  );
}

export async function updateShow(
  showId: string,
  plan: ShowPlan,
  signal?: AbortSignal
): Promise<ShowPlan> {
  return handleJson<ShowPlan>(
    await fetch(apiUrl(`/api/shows/${encodeURIComponent(showId)}`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(plan),
      signal,
    })
  );
}

export function updateShowKeepalive(showId: string, plan: ShowPlan): boolean {
  const body = JSON.stringify(plan);
  if (new Blob([body]).size > 60 * 1024) {
    return false;
  }
  try {
    void fetch(apiUrl(`/api/shows/${encodeURIComponent(showId)}`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: true,
    });
    return true;
  } catch {
    return false;
  }
}

export async function duplicateShow(showId: string): Promise<ShowPlan> {
  return handleJson<ShowPlan>(
    await fetch(apiUrl(`/api/shows/${encodeURIComponent(showId)}/duplicate`), { method: "POST" })
  );
}

export async function deleteShow(showId: string): Promise<void> {
  await handleJson(await fetch(apiUrl(`/api/shows/${encodeURIComponent(showId)}`), { method: "DELETE" }));
}

export async function exportShowBackup(
  showId: string,
  payload: { mode: "metadata" | "full"; include_raw_stems?: boolean; output_path?: string | null }
): Promise<{
  filename: string;
  download_url: string | null;
  path: string;
  size_bytes: number;
  missing_project_ids: string[];
  warnings: string[];
}> {
  return handleJson(
    await fetch(apiUrl(`/api/shows/${encodeURIComponent(showId)}/export-backup`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
  );
}

export async function importShowBackupFile(
  file: File,
  conflictPolicy: "create_new" | "skip_existing" = "create_new"
): Promise<{
  show: ShowPlan;
  imported_project_ids: string[];
  warnings: string[];
}> {
  const form = new FormData();
  form.append("file", file);
  form.append("conflict_policy", conflictPolicy);
  return handleJson(
    await fetch(apiUrl("/api/shows/import-backup"), {
      method: "POST",
      body: form,
    })
  );
}
