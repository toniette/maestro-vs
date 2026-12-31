import React, { useEffect } from "react";
import { RotateCcw, SlidersHorizontal, X } from "lucide-react";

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
  onToggleCompareOriginal: () => void;
  onResetOrder: () => void;
  isDefaultOrder: boolean;
  customized?: boolean;
  readOnly?: boolean;
  readOnlyMessage?: string;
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
  onToggleCompareOriginal,
  onResetOrder,
  isDefaultOrder,
  customized = false,
  readOnly = false,
  readOnlyMessage = "Edição bloqueada no momento.",
  ioStrip,
  onClose,
  children,
}) => {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.shiftKey) {
        const target = e.target as HTMLElement | null;
        if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
          return;
        }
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
          <div className="rack-title-group">
            <SlidersHorizontal size={16} color="#dfa046" />
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className="rack-title">{title}</span>
                {customized && (
                  <span className="rack-custom-pill" title="Possui ajustes finos do modo Avançado">
                    <span className="rack-led amber" /> Personalizado
                  </span>
                )}
              </div>
              {subtitle && <div className="rack-subtitle">{subtitle}</div>}
            </div>
          </div>

          <div className="rack-header-actions">
            <div className="segmented-mini" role="group" aria-label="Modo de exibição">
              <button
                type="button"
                className={viewMode === "simple" ? "active" : ""}
                onClick={() => onChangeViewMode("simple")}
              >
                Básico
              </button>
              <button
                type="button"
                className={viewMode === "advanced" ? "active" : ""}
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
              onClick={onToggleCompareOriginal}
              title="Ouvir temporariamente o áudio original"
            >
              Comparar original
            </button>

            <button
              type="button"
              className={`rack-power-btn ${globalEnabled ? "on" : ""}`}
              style={{ height: 28, padding: "0 10px", fontSize: 10.5 }}
              disabled={readOnly}
              onClick={onToggleGlobalEnabled}
            >
              <span className={`rack-led ${globalEnabled ? "on" : ""}`} />
              {globalEnabled ? "Ligado" : "Desligado"}
            </button>

            <button
              type="button"
              className="btn btn-secondary btn-icon"
              onClick={onClose}
              aria-label="Fechar"
            >
              <X size={14} />
            </button>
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
            Arraste ↑↓ nos botões · Shift: ajuste fino · Duplo clique: digitar · Alt+Clique: padrão
          </span>
          <span>Arraste ⋮⋮ ou use ← → para reordenar a cadeia de som</span>
        </div>
      </div>
    </div>
  );
};
