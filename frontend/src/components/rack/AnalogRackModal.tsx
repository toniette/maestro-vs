import React, { useEffect } from "react";
import { RotateCcw, X } from "lucide-react";
import { withShortcut } from "../../utils/shortcuts";

export type RackViewMode = "simple" | "advanced";

interface AnalogRackModalProps {
  title: string;
  subtitle?: string;
  variant?: "track" | "master";
  viewMode: RackViewMode;
  onChangeViewMode: (m: RackViewMode) => void;
  globalEnabled: boolean;
  onToggleGlobalEnabled: () => void;
  compareOriginal: boolean;
  canCompareOriginal?: boolean;
  onToggleCompareOriginal: () => void;
  onResetOrder: () => void;
  isDefaultOrder: boolean;
  customized?: boolean;
  readOnly?: boolean;
  readOnlyMessage?: string;
  extraHeaderActions?: React.ReactNode;
  ioStrip?: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
}

export const AnalogRackModal: React.FC<AnalogRackModalProps> = ({
  title,
  subtitle,
  variant = "track",
  viewMode,
  onChangeViewMode,
  globalEnabled,
  onToggleGlobalEnabled,
  compareOriginal,
  canCompareOriginal = true,
  onToggleCompareOriginal,
  onResetOrder,
  isDefaultOrder,
  customized = false,
  readOnly = false,
  readOnlyMessage = "Edição bloqueada no momento.",
  extraHeaderActions,
  ioStrip,
  onClose,
  children,
}) => {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.shiftKey) {
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT")
        ) {
          return;
        }
        if (e.defaultPrevented) return;
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="rack-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`rack-chassis ${variant === "master" ? "rack-master" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <span className="rack-screw tl" aria-hidden="true" />
        <span className="rack-screw tr" aria-hidden="true" />
        <span className="rack-screw bl" aria-hidden="true" />
        <span className="rack-screw br" aria-hidden="true" />

        <div className="rack-header">
          <div className="rack-header-left">
            {extraHeaderActions}
            {customized && (
              <span className="rack-custom-pill" title="Possui ajustes finos do modo Avançado">
                <span className="rack-led amber" /> Personalizado
              </span>
            )}
          </div>

          <div className="rack-header-right">
            <div className="rack-header-actions">
              <div className="segmented-mini" role="group" aria-label="Modo de exibição">
                <button
                  type="button"
                  className={viewMode === "simple" ? "active" : ""}
                  aria-pressed={viewMode === "simple"}
                  onClick={() => onChangeViewMode("simple")}
                >
                  Básico
                </button>
                <button
                  type="button"
                  className={viewMode === "advanced" ? "active" : ""}
                  aria-pressed={viewMode === "advanced"}
                  onClick={() => onChangeViewMode("advanced")}
                >
                  Avançado
                </button>
              </div>

              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={readOnly || isDefaultOrder}
                onClick={onResetOrder}
                title="Restaurar ordem padrão dos módulos"
              >
                <RotateCcw size={12} /> Ordem padrão
              </button>

              <button
                type="button"
                className={`btn btn-sm ${compareOriginal ? "btn-primary" : "btn-secondary"}`}
                disabled={!canCompareOriginal}
                aria-pressed={compareOriginal}
                onClick={onToggleCompareOriginal}
                title={
                  canCompareOriginal
                    ? "Ouvir temporariamente o áudio original"
                    : "Motor de áudio indisponível para comparação"
                }
              >
                Comparar original
              </button>

              <button
                type="button"
                className={`rack-power-btn rack-global-power-btn ${globalEnabled ? "on" : ""}`}
                disabled={readOnly}
                aria-pressed={globalEnabled}
                onClick={onToggleGlobalEnabled}
              >
                <span className={`rack-led ${globalEnabled ? "on" : ""}`} />
                {globalEnabled ? "Ligado" : "Desligado"}
              </button>
            </div>

            <div className="rack-close-slot">
              <button
                type="button"
                className="rack-close-btn"
                onClick={onClose}
                aria-label="Fechar"
                title={withShortcut("Fechar janela", "escape")}
              >
                <X size={14} strokeWidth={2.5} />
              </button>
            </div>
          </div>
        </div>

        {readOnly && (
          <div className="rack-readonly-banner" role="status">
            <span>{readOnlyMessage}</span>
          </div>
        )}

        {ioStrip && <div className="rack-io-strip">{ioStrip}</div>}

        <div className="rack-body">{children}</div>

        <div className="rack-footer">
          <span>
            Arraste ↑↓ ou roda do mouse · Shift: ajuste fino · Duplo clique: digitar · Alt+Clique: padrão · Esc: fechar
          </span>
          <span>Arraste ⋮⋮ ou use ← → para reordenar a cadeia de som</span>
        </div>
      </div>
    </div>
  );
};
