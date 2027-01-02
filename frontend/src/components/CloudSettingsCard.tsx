import React, { useCallback, useEffect, useState } from "react";
import { Cloud, ExternalLink, LogOut, RefreshCw, Trash2 } from "lucide-react";
import {
  clearCloudCache,
  disconnectGoogle,
  fetchCloudStatus,
  fetchColabNotebookUrl,
  startGoogleAuth,
} from "../api";
import type { CloudHealthInfo } from "../types";
import { getFriendlyErrorMessage } from "../uiLabels";

interface CloudSettingsCardProps {
  cloud: CloudHealthInfo | null;
  compact?: boolean;
  onCloudUpdated?: (next: CloudHealthInfo) => void;
  onNotify?: (msg: string, isError?: boolean) => void;
}

function formatReclaimedSize(bytes: number): string {
  if (bytes <= 0) return "0 MB";
  const gb = bytes / (1024 ** 3);
  if (gb >= 1) return `${gb.toFixed(1).replace(".", ",")} GB`;
  return `${Math.max(1, Math.round(bytes / (1024 ** 2)))} MB`;
}

function getCloudStatusBadge(cloud: CloudHealthInfo | null): {
  label: string;
  tone: "ready" | "warming" | "waiting" | "error" | "muted";
} {
  if (!cloud || !cloud.connected) {
    if (cloud?.worker_status === "reauth_required") {
      return { label: "Reconecte sua conta Google", tone: "error" };
    }
    return { label: "Não conectado", tone: "muted" };
  }
  switch (cloud.worker_status) {
    case "ready":
      return { label: "Acelerador pronto", tone: "ready" };
    case "warming_up":
      return { label: "Preparando acelerador na nuvem", tone: "warming" };
    case "waiting_worker":
      return { label: "Conta conectada — aguardando página da nuvem", tone: "waiting" };
    case "version_mismatch":
      return { label: "Atualize o acelerador na nuvem", tone: "error" };
    case "gpu_unavailable":
      return { label: "Página na nuvem sem aceleração ativa", tone: "waiting" };
    case "quota_full":
      return { label: "Espaço insuficiente no Google Drive", tone: "error" };
    case "reauth_required":
      return { label: "Reconecte sua conta Google", tone: "error" };
    default:
      return { label: "Conta conectada — aguardando página da nuvem", tone: "waiting" };
  }
}

async function openExternalSafe(url: string): Promise<void> {
  if (window.maestroDesktop?.openExternal) {
    const ok = await window.maestroDesktop.openExternal(url);
    if (ok) return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export const CloudSettingsCard: React.FC<CloudSettingsCardProps> = ({
  cloud,
  compact = false,
  onCloudUpdated,
  onNotify,
}) => {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const badge = getCloudStatusBadge(cloud);
  const isConnected = Boolean(cloud?.connected);
  const isConfigured = cloud?.configured !== false;

  const refreshStatus = useCallback(async () => {
    try {
      const next = await fetchCloudStatus();
      onCloudUpdated?.(next);
    } catch {
      // silent during background refresh
    }
  }, [onCloudUpdated]);

  useEffect(() => {
    if (!isConnected) return;
    const id = window.setInterval(() => {
      void refreshStatus();
    }, 15000);
    return () => window.clearInterval(id);
  }, [isConnected, refreshStatus]);

  const handleConnect = async () => {
    setBusyAction("connect");
    try {
      const res = await startGoogleAuth();
      await openExternalSafe(res.auth_url);
      onNotify?.("Conclua o login no navegador aberto para conectar sua conta Google.");
    } catch (err) {
      onNotify?.(getFriendlyErrorMessage(err), true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenColab = async () => {
    setBusyAction("open");
    try {
      const res = await fetchColabNotebookUrl();
      await openExternalSafe(res.url);
    } catch (err) {
      onNotify?.(getFriendlyErrorMessage(err), true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleClearSpace = async () => {
    setBusyAction("clear");
    try {
      const res = await clearCloudCache();
      onNotify?.(
        `Espaço liberado no Google Drive (${formatReclaimedSize(res.reclaimed_bytes)}).`
      );
      await refreshStatus();
    } catch (err) {
      onNotify?.(getFriendlyErrorMessage(err), true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleDisconnect = async () => {
    setBusyAction("disconnect");
    try {
      await disconnectGoogle();
      onCloudUpdated?.({
        configured: isConfigured,
        connected: false,
        email: null,
        worker_status: "disconnected",
        cache_size_bytes: 0,
      });
      onNotify?.("Conta Google desconectada.");
    } catch (err) {
      onNotify?.(getFriendlyErrorMessage(err), true);
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <section
      className={`cloud-settings-card ${compact ? "is-compact" : ""}`}
      aria-label="Acelerador na Nuvem"
    >
      <div className="cloud-card-head">
        <div className="cloud-card-title">
          <Cloud size={compact ? 14 : 16} />
          <strong>Acelerador na Nuvem</strong>
        </div>
        <span className={`cloud-status-pill ${badge.tone}`}>{badge.label}</span>
      </div>

      <p className="cloud-disclosure">
        Usa cerca de 2,5 GB no seu Google Drive para manter os arquivos de separação prontos; suas
        músicas são apagadas permanentemente do Drive assim que terminam.
      </p>

      {!isConnected ? (
        <div className="cloud-actions-row">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!isConfigured || busyAction !== null}
            onClick={() => void handleConnect()}
          >
            <Cloud size={13} />
            {busyAction === "connect" ? "Abrindo navegador..." : "Conectar com Google"}
          </button>
          {!isConfigured && (
            <span className="cloud-hint">
              A conexão com o Google não está configurada neste ambiente.
            </span>
          )}
        </div>
      ) : (
        <>
          <div className="cloud-account-row">
            <span>
              Conta conectada: <strong>{cloud?.email || "Google"}</strong>
            </span>
            {cloud?.colab_gpu_name && (
              <span className="cloud-hint">Aceleração ativa</span>
            )}
          </div>

          {cloud?.worker_status === "waiting_worker" && cloud.email && (
            <p className="cloud-hint warn">
              Verifique se a aba está aberta na mesma conta: {cloud.email}
            </p>
          )}

          {cloud?.headless_token_warning && (
            <p className="cloud-hint warn">
              O cofre de senhas do sistema não está disponível; o acesso foi salvo apenas para o seu
              usuário neste computador. Desconecte quando não estiver usando.
            </p>
          )}

          <div className="cloud-actions-row">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busyAction !== null}
              onClick={() => void handleOpenColab()}
            >
              <ExternalLink size={13} /> Abrir acelerador no Google Colab
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busyAction !== null}
              onClick={() => void refreshStatus()}
            >
              <RefreshCw size={13} /> Atualizar
            </button>
            {!compact && (
              <>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={busyAction !== null}
                  onClick={() => void handleClearSpace()}
                >
                  <Trash2 size={13} />
                  {busyAction === "clear"
                    ? "Limpando..."
                    : "Limpar espaço na nuvem (~2,5 GB)"}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={busyAction !== null}
                  onClick={() => void handleDisconnect()}
                >
                  <LogOut size={13} /> Desconectar
                </button>
              </>
            )}
          </div>
        </>
      )}
    </section>
  );
};
