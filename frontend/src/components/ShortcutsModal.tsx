import React, { useEffect, useRef } from "react";
import { Keyboard } from "lucide-react";
import { SHORTCUT_GROUPS } from "../utils/shortcuts";
import { ModalDialog } from "./ModalDialog";

interface ShortcutsModalProps {
  onClose: () => void;
}

export const ShortcutsModal: React.FC<ShortcutsModalProps> = ({ onClose }) => {
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();
    return () => {
      if (prev && document.contains(prev)) prev.focus();
    };
  }, []);

  return (
    <ModalDialog
      title={
        <>
          <Keyboard size={18} color="#f59e0b" />
          Atalhos de Teclado e Comandos
        </>
      }
      titleId="shortcuts-modal-title"
      subtitle={
        <p style={{ fontSize: 12.5, color: "var(--text-secondary)", marginTop: 4 }}>
          Pressione <strong>Esc</strong>, <strong>?</strong> ou <strong>F1</strong> para fechar.
          Atalhos de letra ficam desativados enquanto você digita em campos de texto.
        </p>
      }
      cardClassName="welcome-card shortcuts-modal"
      closeBtnRef={closeBtnRef}
      onClose={onClose}
    >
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
    </ModalDialog>
  );
};
