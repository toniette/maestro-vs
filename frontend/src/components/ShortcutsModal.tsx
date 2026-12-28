import React from "react";
import { Keyboard, X } from "lucide-react";
import { SHORTCUT_GROUPS } from "../utils/shortcuts";

interface ShortcutsModalProps {
  onClose: () => void;
}

export const ShortcutsModal: React.FC<ShortcutsModalProps> = ({ onClose }) => {
  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Mapa de atalhos de teclado"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="welcome-card shortcuts-modal">
        <div className="welcome-header">
          <div>
            <h1 style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 19 }}>
              <Keyboard size={18} color="#f59e0b" />
              Atalhos de Teclado e Comandos
            </h1>
            <p style={{ fontSize: 12.5 }}>
              Pressione <strong>Esc</strong>, <strong>?</strong> ou <strong>F1</strong> para fechar.
              Atalhos de letra ficam desativados enquanto você digita em campos de texto.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-icon"
            onClick={onClose}
            aria-label="Fechar atalhos"
            title="Fechar (Esc)"
          >
            <X size={16} />
          </button>
        </div>

        <div className="shortcuts-grid">
          {SHORTCUT_GROUPS.map((group) => (
            <section key={group.id} className="shortcuts-group">
              <div className="section-heading" style={{ marginBottom: 4 }}>
                <span>{group.title}</span>
              </div>
              <div className="shortcuts-list">
                {group.items.map((item) => (
                  <div key={item.id} className="shortcut-row">
                    <span className="shortcut-label">{item.label}</span>
                    <kbd className="shortcut-kbd">{item.keys}</kbd>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
};
