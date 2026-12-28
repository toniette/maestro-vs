import React from "react";
import { Minus, Plus, Music2 } from "lucide-react";
import { formatSemitoneShift, MUSICAL_KEY_OPTIONS, transposeKeyLabel } from "../utils/musicalKey";

interface KeyTransposeControlProps {
  musicalKey: string | null | undefined;
  transposeSemitones: number;
  transposeDrums: boolean;
  isBusy?: boolean;
  busyLabel?: string;
  unavailableReason?: string | null;
  disabled?: boolean;
  onChangeMusicalKey: (key: string | null) => void;
  onChangeTranspose: (semitones: number, transposeDrums: boolean) => void;
}

export const KeyTransposeControl: React.FC<KeyTransposeControlProps> = ({
  musicalKey,
  transposeSemitones,
  transposeDrums,
  isBusy = false,
  busyLabel = "Preparando novo tom...",
  unavailableReason = null,
  disabled = false,
  onChangeMusicalKey,
  onChangeTranspose,
}) => {
  const targetKey = transposeKeyLabel(musicalKey, transposeSemitones);
  const keyPreview = musicalKey
    ? transposeSemitones === 0
      ? `${musicalKey} (Original)`
      : `${musicalKey} → ${targetKey ?? musicalKey} (${formatSemitoneShift(transposeSemitones)})`
    : formatSemitoneShift(transposeSemitones);

  const step = (delta: number) => {
    const next = Math.max(-6, Math.min(6, transposeSemitones + delta));
    if (next === transposeSemitones) return;
    onChangeTranspose(next, transposeDrums);
  };

  return (
    <div className="inspector-section" data-testid="key-transpose-control">
      <div className="section-heading">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <Music2 size={13} />
          Tom e Transposição
        </span>
      </div>

      <div className="field-grid">
        <div className="field">
          <label htmlFor="select-original-key">Tom original</label>
          <select
            id="select-original-key"
            className="select input-mono"
            value={musicalKey ?? ""}
            disabled={disabled || isBusy}
            onChange={(e) => onChangeMusicalKey(e.target.value ? e.target.value : null)}
          >
            <option value="">Não definido</option>
            {MUSICAL_KEY_OPTIONS.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label>Transposição</label>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              id="btn-transpose-minus"
              className="btn btn-secondary btn-sm"
              disabled={disabled || isBusy || transposeSemitones <= -6}
              onClick={(e) => {
                step(-1);
                e.currentTarget.blur();
              }}
              aria-label="Baixar meio tom"
            >
              <Minus size={13} />
            </button>
            <span
              className="input-mono"
              style={{ minWidth: 52, textAlign: "center", fontWeight: 700, fontSize: 12 }}
            >
              {formatSemitoneShift(transposeSemitones)}
            </span>
            <button
              type="button"
              id="btn-transpose-plus"
              className="btn btn-secondary btn-sm"
              disabled={disabled || isBusy || transposeSemitones >= 6}
              onClick={(e) => {
                step(1);
                e.currentTarget.blur();
              }}
              aria-label="Subir meio tom"
            >
              <Plus size={13} />
            </button>
          </div>
        </div>
      </div>

      <div style={{ fontSize: 11.5, color: "var(--text-secondary)", fontFamily: "var(--font-mono)" }}>
        {keyPreview}
      </div>

      <label className="checkbox-row" style={{ marginTop: 2 }}>
        <span>Incluir bateria</span>
        <input
          type="checkbox"
          checked={transposeDrums}
          disabled={disabled || isBusy}
          onChange={(e) => {
            if (transposeSemitones !== 0) {
              onChangeTranspose(transposeSemitones, e.target.checked);
            } else {
              onChangeTranspose(0, e.target.checked);
            }
          }}
        />
      </label>

      {isBusy && (
        <div
          style={{
            fontSize: 11.5,
            color: "#fbbf24",
            background: "rgba(245, 158, 11, 0.12)",
            border: "1px solid rgba(245, 158, 11, 0.3)",
            borderRadius: 6,
            padding: "6px 8px",
          }}
        >
          {busyLabel}
        </div>
      )}

      {unavailableReason && (
        <div
          style={{
            fontSize: 11.5,
            color: "#fca5a5",
            background: "rgba(239, 68, 68, 0.12)",
            border: "1px solid rgba(239, 68, 68, 0.3)",
            borderRadius: 6,
            padding: "6px 8px",
          }}
        >
          {unavailableReason}
        </div>
      )}
    </div>
  );
};
