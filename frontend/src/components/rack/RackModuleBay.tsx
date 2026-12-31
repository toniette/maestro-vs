import React from "react";
import { ArrowLeft, ArrowRight, GripVertical, Pin, RotateCcw } from "lucide-react";

export type RackModuleKind =
  | "polish"
  | "eq"
  | "gate"
  | "comp"
  | "tape"
  | "multiband"
  | "limiter";

export interface RackBayControls {
  isDragging?: boolean;
  canMovePrev?: boolean;
  canMoveNext?: boolean;
  onMovePrev?: () => void;
  onMoveNext?: () => void;
  onDragHandlePointerDown?: (e: React.PointerEvent<HTMLButtonElement>) => void;
}

export interface RackGestureHandlers {
  onGestureStart?: () => void;
  onGestureEnd?: () => void;
  onGestureCancel?: () => void;
}

interface RackModuleBayProps {
  slotIndex: number;
  totalReorderable: number;
  title: string;
  moduleKind?: RackModuleKind;
  enabled: boolean;
  customized?: boolean;
  pinned?: boolean;
  alwaysOnWhenMasterActive?: boolean;
  disabled?: boolean;
  isDragging?: boolean;
  canMovePrev?: boolean;
  canMoveNext?: boolean;
  autoMakeup?: boolean;
  onToggleAutoMakeup?: () => void;
  onToggleEnabled?: () => void;
  onResetSection: () => void;
  onMovePrev?: () => void;
  onMoveNext?: () => void;
  onDragHandlePointerDown?: (e: React.PointerEvent<HTMLButtonElement>) => void;
  presetsBar?: React.ReactNode;
  meterStrip?: React.ReactNode;
  layout?: "stacked" | "inline";
  footer?: React.ReactNode;
  children: React.ReactNode;
}

export const RackModuleBay: React.FC<RackModuleBayProps> = ({
  slotIndex,
  title,
  moduleKind,
  enabled,
  customized = false,
  pinned = false,
  alwaysOnWhenMasterActive = false,
  disabled = false,
  isDragging = false,
  canMovePrev = false,
  canMoveNext = false,
  autoMakeup = true,
  onToggleAutoMakeup,
  onToggleEnabled,
  onResetSection,
  onMovePrev,
  onMoveNext,
  onDragHandlePointerDown,
  presetsBar,
  meterStrip,
  layout = "stacked",
  footer,
  children,
}) => {
  const kindClass = moduleKind ? `rack-unit-${moduleKind}` : "";
  return (
    <div
      className={`rack-unit ${kindClass} ${enabled ? "is-on" : "is-off"} ${pinned ? "is-pinned" : ""} ${
        isDragging ? "is-dragging" : ""
      }`}
      aria-label={`${title} (posição ${slotIndex + 1})`}
    >
      <div className="rack-ear left" aria-hidden="true">
        <span className="rack-ear-slot">
          <span className="rack-bolt" />
        </span>
        <span className="rack-ear-slot">
          <span className="rack-bolt" />
        </span>
      </div>

      <div className="rack-unit-faceplate">
        <div className="rack-unit-header">
          <div className="rack-unit-header-left">
            {pinned ? (
              <span
                className="rack-drag-handle"
                title="Sempre no final para proteger a saída"
                aria-label="Fixo no final"
              >
                <Pin size={12} color="#e6a64c" />
              </span>
            ) : (
              <button
                type="button"
                className="rack-drag-handle"
                tabIndex={-1}
                disabled={disabled}
                aria-label={`Arrastar ${title} para reordenar`}
                title="Arrastar para mudar a ordem"
                onPointerDown={onDragHandlePointerDown}
              >
                <GripVertical size={14} />
              </button>
            )}
            <span className="rack-slot-num">{slotIndex + 1}</span>
            <span className="rack-unit-title">{title}</span>
            {moduleKind === "comp" && (
              <span
                className={`la2a-power-jewel ${enabled ? "on" : ""}`}
                aria-hidden="true"
              />
            )}
            {customized && (
              <span
                className="rack-led amber"
                title="Esta seção possui ajustes finos do modo Avançado"
              />
            )}
          </div>

          {presetsBar && <div className="rack-presets-strip">{presetsBar}</div>}

          <div className="rack-unit-header-right">
            {!pinned && (
              <>
                <button
                  type="button"
                  className="rack-order-btn"
                  disabled={disabled || !canMovePrev}
                  onClick={onMovePrev}
                  aria-label={`Mover ${title} para antes`}
                  title="Mover para antes"
                >
                  <ArrowLeft size={11} />
                </button>
                <button
                  type="button"
                  className="rack-order-btn"
                  disabled={disabled || !canMoveNext}
                  onClick={onMoveNext}
                  aria-label={`Mover ${title} para depois`}
                  title="Mover para depois"
                >
                  <ArrowRight size={11} />
                </button>
              </>
            )}

            {onToggleAutoMakeup && (
              <button
                type="button"
                className={`rack-auto-btn ${autoMakeup ? "on" : ""}`}
                disabled={disabled}
                aria-pressed={autoMakeup}
                aria-label={`Auto Makeup ${title}`}
                title={
                  autoMakeup
                    ? "Auto Makeup ativo (compensa ganho e atenuação automaticamente)"
                    : "Ativar Auto Makeup neste estágio"
                }
                onClick={onToggleAutoMakeup}
              >
                <span className={`rack-led mini ${autoMakeup ? "on" : ""}`} />
                <span>AUTO</span>
              </button>
            )}

            {!alwaysOnWhenMasterActive && onToggleEnabled && (
              <button
                type="button"
                className={`rack-power-btn ${enabled ? "on" : ""}`}
                disabled={disabled}
                aria-pressed={enabled}
                onClick={onToggleEnabled}
                aria-label={`${enabled ? "Desligar" : "Ligar"} ${title}`}
                title={enabled ? "Desligar esta seção" : "Ligar esta seção"}
              >
                <span className={`rack-led ${enabled ? "on" : ""}`} />
                <span>{enabled ? "ON" : "OFF"}</span>
              </button>
            )}

            {alwaysOnWhenMasterActive && (
              <span
                className="rack-power-badge"
                title={enabled ? "Ativo automaticamente com o Master" : "Aguardando ativação do Master"}
              >
                <span className={`rack-led ${enabled ? "on" : ""}`} style={{ opacity: enabled ? 1 : 0.35 }} />
                <span>{enabled ? "ON" : "STBY"}</span>
              </span>
            )}

            <button
              type="button"
              className="rack-reset-btn"
              disabled={disabled}
              onClick={onResetSection}
              aria-label={`Zerar ${title}`}
              title="Restaura os controles desta seção (mantém a ordem)"
            >
              <RotateCcw size={11} />
            </button>
          </div>
        </div>

        <div className={`rack-unit-deck ${layout}`}>
          {moduleKind === "polish" && (
            <div className="aphex-racing-stripes" aria-hidden="true" />
          )}
          {moduleKind === "tape" && (
            <div className="tape-cal-rule" aria-hidden="true" />
          )}
          <div className="rack-unit-controls">{children}</div>
          {meterStrip && <div className="rack-unit-meters">{meterStrip}</div>}
        </div>

        {footer && <div className="rack-unit-footer">{footer}</div>}
      </div>

      <div className="rack-ear right" aria-hidden="true">
        <span className="rack-ear-slot">
          <span className="rack-bolt" />
        </span>
        <span className="rack-ear-slot">
          <span className="rack-bolt" />
        </span>
      </div>
    </div>
  );
};
