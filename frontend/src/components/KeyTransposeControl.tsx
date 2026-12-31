import React from "react";
import { Loader2, Minus, Music2, Plus, RotateCcw, Sparkles } from "lucide-react";
import { formatSemitoneShift, MUSICAL_KEY_OPTIONS, transposeKeyLabel } from "../utils/musicalKey";

interface KeyTransposeControlProps {
  musicalKey: string | null | undefined;
  musicalKeySource?: "auto" | "manual" | null;
  keyLowConfidence?: boolean;
  keyModulationDetected?: boolean;
  isDetectingKey?: boolean;
  transposeSemitones: number;
  transposeDrums: boolean;
  isBusy?: boolean;
  busyLabel?: string;
  unavailableReason?: string | null;
  disabled?: boolean;
  onChangeMusicalKey: (key: string | null) => void;
  onDetectKey?: () => void;
  onChangeTranspose: (semitones: number, transposeDrums: boolean) => void;
}

export const KeyTransposeControl: React.FC<KeyTransposeControlProps> = ({
  musicalKey,
  musicalKeySource = null,
  keyLowConfidence = false,
  keyModulationDetected = false,
  isDetectingKey = false,
  transposeSemitones,
  transposeDrums,
  isBusy = false,
  busyLabel = "Preparando novo tom...",
  unavailableReason = null,
  disabled = false,
  onChangeMusicalKey,
  onDetectKey,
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
        {onDetectKey && (
          <button
            type="button"
            id="btn-detect-key"
            className="btn btn-secondary btn-sm"
            style={{ padding: "2px 7px", fontSize: 10.5, height: 22 }}
            disabled={disabled || isBusy || isDetectingKey}
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              onDetectKey();
            }}
            title="Detectar o tom inicial da música automaticamente"
          >
            {isDetectingKey ? <Loader2 size={11} className="spin" /> : <Sparkles size={11} />}
            {isDetectingKey ? "Detectando..." : "Detectar tom"}
          </button>
        )}
      </div>

      <div className="field-grid">
        <div className="field">
          <label htmlFor="select-original-key" style={{ whiteSpace: "nowrap" }}>
            Tom original
          </label>
          <select
            id="select-original-key"
            className="select input-mono"
            value={musicalKey ?? ""}
            disabled={disabled || isBusy || isDetectingKey}
            title="Tom original de referência da música"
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
          <label style={{ whiteSpace: "nowrap" }}>Transposição</label>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              id="btn-transpose-minus"
              className="btn btn-secondary btn-sm"
              style={{ height: 34, width: 32, padding: 0, flexShrink: 0 }}
              disabled={disabled || isBusy || transposeSemitones <= -6}
              onClick={(e) => {
                step(-1);
                if (e.detail > 0) e.currentTarget.blur();
              }}
              title="Baixar meio tom (-1 st)"
              aria-label="Baixar meio tom"
            >
              <Minus size={13} />
            </button>
            <span
              className="input-mono"
              style={{ flex: 1, minWidth: 44, textAlign: "center", fontWeight: 700, fontSize: 12 }}
            >
              {formatSemitoneShift(transposeSemitones)}
            </span>
            <button
              type="button"
              id="btn-transpose-plus"
              className="btn btn-secondary btn-sm"
              style={{ height: 34, width: 32, padding: 0, flexShrink: 0 }}
              disabled={disabled || isBusy || transposeSemitones >= 6}
              onClick={(e) => {
                step(1);
                if (e.detail > 0) e.currentTarget.blur();
              }}
              title="Subir meio tom (+1 st)"
              aria-label="Subir meio tom"
            >
              <Plus size={13} />
            </button>
          </div>
        </div>
      </div>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <span style={{ fontSize: 11.5, color: "var(--text-secondary)", fontFamily: "var(--font-mono)" }}>
          {keyPreview}
        </span>
        {transposeSemitones !== 0 && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            style={{ padding: "1px 6px", fontSize: 10, height: 20, flexShrink: 0 }}
            disabled={disabled || isBusy}
            title="Voltar para o tom original (0 st)"
            onClick={(e) => {
              if (e.detail > 0) e.currentTarget.blur();
              onChangeTranspose(0, transposeDrums);
            }}
          >
            <RotateCcw size={10} /> 0 st
          </button>
        )}
      </div>

      {((musicalKeySource === "auto" && keyLowConfidence) || keyModulationDetected) && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
          {musicalKeySource === "auto" && keyLowConfidence && (
            <span className="status-pill warn" style={{ fontSize: 10.5 }}>
              Estimado — confira
            </span>
          )}
          {keyModulationDetected && (
            <span className="status-pill ok" style={{ fontSize: 10.5 }}>
              Tom inicial · música muda de tom
            </span>
          )}
        </div>
      )}

      <label
        className="checkbox-row"
        style={{ marginTop: 2 }}
        title="Aplicado somente quando a música está transposta"
      >
        <span>Incluir bateria (ao transpor)</span>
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
            color: "var(--warn-text)",
            background: "var(--accent-amber-soft)",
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
            color: "var(--danger-text)",
            background: "var(--danger-soft)",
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
