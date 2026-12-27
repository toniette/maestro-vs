import type {
  ClickSettings,
  CueEvent,
  ExportRequest,
  ExportResponse,
  HealthInfo,
  JobProgress,
  ProcessingConfig,
  ProjectMap,
  RegenciaSettings,
  SeparationEngine,
  ShowPlan,
  TempoRegion,
  TrimSettings,
} from "./types";
import { getFriendlyErrorMessage } from "./uiLabels";

let baseApiUrl = "";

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
  }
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

export async function fetchHealth(): Promise<HealthInfo> {
  return handleJson<HealthInfo>(await fetch(apiUrl("/api/health")));
}

export async function fetchProjects(): Promise<ProjectMap[]> {
  return handleJson<ProjectMap[]>(await fetch(apiUrl("/api/projects")));
}

export async function fetchProject(projectId: string): Promise<ProjectMap> {
  return handleJson<ProjectMap>(await fetch(apiUrl(`/api/projects/${projectId}`)));
}

export async function deleteProject(projectId: string): Promise<void> {
  await handleJson(await fetch(apiUrl(`/api/projects/${projectId}`), { method: "DELETE" }));
}

export async function uploadSongProject(
  file: File,
  title: string,
  config: ProcessingConfig
): Promise<{ job_id: string; project_id: string }> {
  const fd = new FormData();
  fd.append("file", file);
  fd.append("title", title);
  fd.append("config_json", JSON.stringify(config));
  return handleJson(
    await fetch(apiUrl("/api/projects/upload"), {
      method: "POST",
      body: fd,
    })
  );
}

export async function createDemoProject(
  title: string,
  config: ProcessingConfig
): Promise<{ job_id: string; project_id: string }> {
  return handleJson(
    await fetch(apiUrl("/api/projects/demo"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, config }),
    })
  );
}

export async function fetchJob(jobId: string): Promise<JobProgress> {
  return handleJson<JobProgress>(await fetch(apiUrl(`/api/jobs/${jobId}`)));
}

export async function fetchActiveJobs(): Promise<JobProgress[]> {
  return handleJson<JobProgress[]>(await fetch(apiUrl("/api/jobs")));
}

export async function cancelJob(jobId: string): Promise<JobProgress> {
  return handleJson<JobProgress>(
    await fetch(apiUrl(`/api/jobs/${jobId}/cancel`), { method: "POST" })
  );
}

export async function reseparateProject(
  projectId: string,
  separationEngine: SeparationEngine
): Promise<{ job_id: string; project_id: string }> {
  return handleJson(
    await fetch(apiUrl(`/api/projects/${projectId}/reseparate`), {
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
    await fetch(apiUrl(`/api/projects/${projectId}/regions`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ regions, click, regencia }),
    })
  );
}

export async function updateCues(
  projectId: string,
  cues: CueEvent[],
  regencia?: RegenciaSettings
): Promise<ProjectMap> {
  return handleJson<ProjectMap>(
    await fetch(apiUrl(`/api/projects/${projectId}/cues`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cues, regencia }),
    })
  );
}

export async function updateClick(
  projectId: string,
  click: ClickSettings
): Promise<ProjectMap> {
  return handleJson<ProjectMap>(
    await fetch(apiUrl(`/api/projects/${projectId}/click`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(click),
    })
  );
}

export async function updateTrim(
  projectId: string,
  trim: TrimSettings
): Promise<ProjectMap> {
  return handleJson<ProjectMap>(
    await fetch(apiUrl(`/api/projects/${projectId}/trim`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(trim),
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
    await fetch(apiUrl(`/api/projects/${projectId}/export`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    })
  );
}

export function trackWavUrl(projectId: string, trackId: string, cacheBust: number): string {
  return apiUrl(`/api/projects/${projectId}/tracks/${trackId}.wav?v=${cacheBust}`);
}

export async function fetchShows(): Promise<ShowPlan[]> {
  return handleJson<ShowPlan[]>(await fetch(apiUrl("/api/shows")));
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

export async function updateShow(showId: string, plan: ShowPlan): Promise<ShowPlan> {
  return handleJson<ShowPlan>(
    await fetch(apiUrl(`/api/shows/${showId}`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(plan),
    })
  );
}

export async function duplicateShow(showId: string): Promise<ShowPlan> {
  return handleJson<ShowPlan>(
    await fetch(apiUrl(`/api/shows/${showId}/duplicate`), { method: "POST" })
  );
}

export async function deleteShow(showId: string): Promise<void> {
  await handleJson(await fetch(apiUrl(`/api/shows/${showId}`), { method: "DELETE" }));
}
