import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CloudSettingsCard } from "../components/CloudSettingsCard";
import { EmptyWaitingWorkspace } from "../components/BootScreen";
import { ImportModal } from "../components/ImportModal";
import { JobsPopover } from "../components/JobsPopover";
import type { UseBackgroundJobsResult } from "../hooks/useBackgroundJobs";
import type { JobProgress } from "../types";

function makeJob(overrides: Partial<JobProgress>): JobProgress {
  return {
    job_id: "job_1",
    project_id: "vs_1",
    title: "Minha Música",
    kind: "import",
    lane: "heavy",
    status: "queued",
    stage: "Aguardando na fila...",
    progress: 0,
    detail: "",
    ...overrides,
  };
}

function makeController(jobs: JobProgress[], isOpen = true): UseBackgroundJobsResult {
  return {
    jobs,
    isOpen,
    setIsOpen: vi.fn(),
    toggleOpen: vi.fn(),
    isReconnecting: false,
    busyProjectIds: new Set(jobs.filter((j) => j.status === "queued" || j.status === "running").map((j) => j.project_id)),
    activeCount: jobs.filter((j) => j.status === "queued" || j.status === "running").length,
    runningJob: jobs.find((j) => j.status === "running") ?? null,
    unreadCount: 0,
    hasUnreadError: false,
    hasUnreadReady: false,
    isProjectBusy: () => false,
    getActiveJobForProject: () => null,
    hydrateInitial: vi.fn(),
    registerEnqueuedJob: vi.fn(),
    refreshNow: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    cancelAll: vi.fn(async () => {}),
    retry: vi.fn(async () => {}),
    dismiss: vi.fn(async () => {}),
    clearFinished: vi.fn(async () => {}),
    markProjectUpdatesRead: vi.fn(),
  };
}

describe("Batch import and queue retry markup", () => {
  it("renders multi-file tab label and multiple file input on ImportModal", () => {
    const html = renderToStaticMarkup(
      React.createElement(ImportModal, {
        health: null,
        canClose: true,
        onClose: vi.fn(),
        onSubmitFile: vi.fn(async () => true),
        onSubmitDemo: vi.fn(async () => true),
      })
    );
    expect(html).toContain("Música(s) completa(s)");
    expect(html).toContain("multiple=\"\"");
  });

  it("renders retry badge, Tentar novamente, Cancelar fila, and Limpar concluídas tooltip in JobsPopover", () => {
    const jobs = [
      makeJob({ job_id: "j_run", status: "running", progress: 42 }),
      makeJob({
        job_id: "j_retry",
        project_id: "vs_2",
        status: "queued",
        attempt: 2,
        max_attempts: 3,
      }),
      makeJob({
        job_id: "j_fail",
        project_id: "vs_3",
        status: "failed",
        error: "Erro temporário",
        can_retry: true,
      }),
    ];
    const html = renderToStaticMarkup(
      React.createElement(JobsPopover, {
        controller: makeController(jobs, true),
        activeProjectId: null,
        appMode: "studio",
        isPlaying: false,
        onOpenJobResult: vi.fn(),
      })
    );
    expect(html).toContain("Nova tentativa (2 de 3) · aguardando no final da fila");
    expect(html).toContain("Tentar novamente");
    expect(html).toContain("Cancelar fila");
    expect(html).toContain(
      "Limpa apenas a lista de atividades; suas músicas salvas não são apagadas"
    );
  });

  it("renders retry badge, Tentar novamente, and Cancelar fila in EmptyWaitingWorkspace", () => {
    const jobs = [
      makeJob({
        job_id: "j_retry",
        project_id: "vs_2",
        status: "queued",
        attempt: 2,
        max_attempts: 3,
      }),
      makeJob({
        job_id: "j_fail",
        project_id: "vs_3",
        status: "failed",
        error: "Erro temporário",
        can_retry: true,
      }),
    ];
    const html = renderToStaticMarkup(
      React.createElement(EmptyWaitingWorkspace, {
        jobs,
        onCancel: vi.fn(),
        onCancelAll: vi.fn(),
        onRetry: vi.fn(),
        onOpenSong: vi.fn(),
        onAddAnother: vi.fn(),
      })
    );
    expect(html).toContain("Nova tentativa (2 de 3) · aguardando no final da fila");
    expect(html).toContain("Tentar novamente");
    expect(html).toContain("Cancelar fila");
  });

  it("renders CloudSettingsCard states and JobsPopover cloud execution badge", () => {
    const htmlDisconnected = renderToStaticMarkup(
      React.createElement(CloudSettingsCard, {
        cloud: {
          configured: true,
          connected: false,
          worker_status: "disconnected",
          cache_size_bytes: 0,
        },
      })
    );
    expect(htmlDisconnected).toContain("Conectar com Google");
    expect(htmlDisconnected).toContain("2,5 GB");

    const htmlWaiting = renderToStaticMarkup(
      React.createElement(CloudSettingsCard, {
        cloud: {
          configured: true,
          connected: true,
          email: "banda@gmail.com",
          worker_status: "waiting_worker",
          cache_size_bytes: 0,
          headless_token_warning: true,
        },
      })
    );
    expect(htmlWaiting).toContain("Verifique se a aba está aberta na mesma conta: banda@gmail.com");
    expect(htmlWaiting).toContain("Limpar espaço na nuvem (~2,5 GB)");
    expect(htmlWaiting).toContain("cofre de senhas");

    const htmlReady = renderToStaticMarkup(
      React.createElement(CloudSettingsCard, {
        cloud: {
          configured: true,
          connected: true,
          email: "banda@gmail.com",
          worker_status: "ready",
          cache_size_bytes: 2_500_000_000,
        },
      })
    );
    expect(htmlReady).toContain("Acelerador pronto");

    const htmlWarming = renderToStaticMarkup(
      React.createElement(CloudSettingsCard, {
        cloud: {
          configured: true,
          connected: true,
          email: "banda@gmail.com",
          worker_status: "warming_up",
          cache_size_bytes: 0,
        },
      })
    );
    expect(htmlWarming).toContain("Preparando acelerador na nuvem");

    const htmlJobs = renderToStaticMarkup(
      React.createElement(JobsPopover, {
        controller: makeController(
          [
            makeJob({
              job_id: "j_cloud",
              status: "running",
              progress: 55,
              sub_stage: "separating_cloud",
              execution_mode: "racing",
              cloud_notice: "Nuvem indisponível — continuando no computador",
            }),
          ],
          true
        ),
        activeProjectId: null,
        appMode: "studio",
        isPlaying: false,
        onOpenJobResult: vi.fn(),
      })
    );
    expect(htmlJobs).toContain("Nuvem + Computador");
    expect(htmlJobs).toContain("Separando na nuvem");
    expect(htmlJobs).toContain("Nuvem indisponível — continuando no computador");
  });
});
