import React from "react";

interface RackABControlsProps {
  activeSlot: "A" | "B";
  disabled?: boolean;
  onSelectSlot: (slot: "A" | "B") => void;
  onCopyToOther: () => void;
}

export const RackABControls: React.FC<RackABControlsProps> = ({
  activeSlot,
  disabled = false,
  onSelectSlot,
  onCopyToOther,
}) => (
  <div className="segmented-mini rack-ab-group" role="group" aria-label="Comparar ajustes A e B">
    <button
      type="button"
      className={activeSlot === "A" ? "active" : ""}
      aria-pressed={activeSlot === "A"}
      disabled={disabled}
      onClick={() => {
        if (!disabled) onSelectSlot("A");
      }}
      title="Alternar para ajuste A"
    >
      A
    </button>
    <button
      type="button"
      className={activeSlot === "B" ? "active" : ""}
      aria-pressed={activeSlot === "B"}
      disabled={disabled}
      onClick={() => {
        if (!disabled) onSelectSlot("B");
      }}
      title="Alternar para ajuste B"
    >
      B
    </button>
    <button
      type="button"
      className="rack-ab-copy-btn"
      disabled={disabled}
      onClick={() => {
        if (!disabled) onCopyToOther();
      }}
      title={activeSlot === "A" ? "Copiar ajuste A para B" : "Copiar ajuste B para A"}
    >
      {activeSlot === "A" ? "A→B" : "B→A"}
    </button>
  </div>
);
