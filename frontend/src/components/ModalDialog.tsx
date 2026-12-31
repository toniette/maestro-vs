import React from "react";
import { X } from "lucide-react";
import { withShortcut } from "../utils/shortcuts";

export interface ModalDialogProps {
  title: React.ReactNode;
  titleId: string;
  subtitle?: React.ReactNode;
  cardClassName?: string;
  cardStyle?: React.CSSProperties;
  closeVariant?: "labeled" | "compact";
  closeDisabled?: boolean;
  closeBtnRef?: React.RefObject<HTMLButtonElement>;
  onClose: () => void;
  footer?: React.ReactNode;
  footerStyle?: React.CSSProperties;
  children?: React.ReactNode;
}

export const ModalDialog: React.FC<ModalDialogProps> = ({
  title,
  titleId,
  subtitle,
  cardClassName = "processing-card",
  cardStyle,
  closeVariant = "labeled",
  closeDisabled = false,
  closeBtnRef,
  onClose,
  footer,
  footerStyle,
  children,
}) => {
  const isCompact = closeVariant === "compact";
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !closeDisabled) onClose();
      }}
    >
      <div
        className={cardClassName}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        style={cardStyle}
      >
        <div className="modal-header">
          {subtitle ? (
            <div>
              <h2
                id={titleId}
                style={{ display: "flex", alignItems: "center", gap: 8 }}
              >
                {title}
              </h2>
              {subtitle}
            </div>
          ) : (
            <h2 id={titleId}>{title}</h2>
          )}
          <div className="modal-close-slot">
            <button
              ref={closeBtnRef}
              type="button"
              className={`modal-close-btn${isCompact ? " compact" : ""}`}
              onClick={onClose}
              disabled={closeDisabled}
              aria-label="Fechar"
              title={withShortcut("Fechar", "escape")}
            >
              <X size={14} strokeWidth={2.5} />
            </button>
          </div>
        </div>

        {children}

        {footer && (
          <div
            style={{
              display: "flex",
              justifyContent: "flex-end",
              gap: 8,
              ...footerStyle,
            }}
          >
            {footer}
          </div>
        )}
      </div>
    </div>
  );
};
