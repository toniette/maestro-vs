import React, { useEffect, useState } from "react";
import { Radio, RefreshCw, Speaker, Trash2, X } from "lucide-react";
import { EditableSlider, parsePercentInput } from "./EditableSlider";
import type { AudioOutputDevice } from "../audio/MultitrackAudioEngine";
import {
  MIDI_ACTIONS,
  formatMidiMappingLabel,
  type MidiActionId,
  type MidiController,
  type MidiMapping,
} from "../audio/midiController";

interface StageSettingsModalProps {
  open: boolean;
  onClose: () => void;
  audioSupported: boolean;
  selectedOutputId: string;
  outputs: AudioOutputDevice[];
  guideVolume: number;
  fallbackNotice?: string | null;
  onRefreshOutputs: () => void;
  onChangeOutputId: (id: string) => void;
  onChangeGuideVolume: (vol: number) => void;
  midiSupported: boolean;
  midiController: MidiController | null;
  midiMappings: MidiMapping[];
  midiDevices: Array<{ id: string; name: string }>;
  learningAction: MidiActionId | null;
  onStartLearn: (action: MidiActionId) => void;
  onCancelLearn: () => void;
  onClearMapping: (action: MidiActionId) => void;
  onChangeTriggerMode: (action: MidiActionId, mode: "toggle" | "momentary") => void;
}

export const StageSettingsModal: React.FC<StageSettingsModalProps> = ({
  open,
  onClose,
  audioSupported,
  selectedOutputId,
  outputs,
  guideVolume,
  fallbackNotice = null,
  onRefreshOutputs,
  onChangeOutputId,
  onChangeGuideVolume,
  midiSupported,
  midiMappings,
  midiDevices,
  learningAction,
  onStartLearn,
  onCancelLearn,
  onClearMapping,
  onChangeTriggerMode,
}) => {
  const [tab, setTab] = useState<"audio" | "midi">("audio");

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (learningAction) {
          e.preventDefault();
          e.stopPropagation();
          onCancelLearn();
        } else {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, learningAction, onCancelLearn, onClose]);

  if (!open) return null;

  const guidePct = Math.round(guideVolume * 100);

  return (
    <div className="modal-backdrop" role="dialog" aria-label="Configurações de palco">
      <div className="processing-card" style={{ width: "min(560px, 94vw)", maxHeight: "86vh", overflow: "auto" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <h2 style={{ fontSize: 16, fontWeight: 700, margin: 0 }}>Configurações de Palco</h2>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose} aria-label="Fechar">
            <X size={14} />
          </button>
        </div>

        <div style={{ display: "flex", gap: 6, marginTop: 10 }}>
          <button
            type="button"
            className={`btn btn-sm ${tab === "audio" ? "btn-primary" : "btn-secondary"}`}
            onClick={() => setTab("audio")}
          >
            <Speaker size={13} /> Áudio
          </button>
          <button
            type="button"
            className={`btn btn-sm ${tab === "midi" ? "btn-primary" : "btn-secondary"}`}
            onClick={() => setTab("midi")}
          >
            <Radio size={13} /> Pedal e Controle MIDI
          </button>
        </div>

        {tab === "audio" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 12, marginTop: 14 }}>
            {fallbackNotice && (
              <div
                style={{
                  padding: "8px 10px",
                  borderRadius: 6,
                  background: "rgba(245, 158, 11, 0.14)",
                  border: "1px solid rgba(245, 158, 11, 0.35)",
                  color: "#fcd34d",
                  fontSize: 12,
                }}
              >
                {fallbackNotice}
              </div>
            )}

            <div className="field">
              <label htmlFor="select-audio-output">Dispositivo de áudio</label>
              <div style={{ display: "flex", gap: 6 }}>
                <select
                  id="select-audio-output"
                  className="select"
                  style={{ flex: 1 }}
                  value={selectedOutputId}
                  disabled={!audioSupported}
                  onChange={(e) => onChangeOutputId(e.target.value)}
                >
                  {outputs.map((d) => (
                    <option key={d.deviceId || "default"} value={d.deviceId}>
                      {d.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={onRefreshOutputs}
                  title="Atualizar lista de saídas"
                >
                  <RefreshCw size={13} />
                </button>
              </div>
              {!audioSupported && (
                <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 4 }}>
                  A seleção de saída não está disponível neste navegador.
                </div>
              )}
              <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 6, lineHeight: 1.45 }}>
                Para separar Click e VS em 2 canais, use Palco E/D.
              </div>
              <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2, lineHeight: 1.45 }}>
                Permissão usada apenas para exibir os nomes das saídas. Nenhum áudio é gravado.
              </div>
            </div>

            <div className="field">
              <label htmlFor="range-guide-volume">
                Volume Click/Regência ({guidePct}%)
              </label>
              <EditableSlider
                min={0}
                max={1.5}
                step={0.01}
                value={guideVolume}
                defaultValue={0.501}
                ariaLabel="Volume Click/Regência"
                title={`Volume Click/Regência: ${guidePct}%`}
                formatDisplay={(v) => `${Math.round(v * 100)}%`}
                formatEditInitial={(v) => String(Math.round(v * 100))}
                parseInput={(raw) => parsePercentInput(raw, 0, 1.5)}
                onChange={onChangeGuideVolume}
              />
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 14 }}>
            {!midiSupported ? (
              <div style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.5 }}>
                Controle MIDI não disponível neste ambiente.
              </div>
            ) : (
              <>
                <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                  {midiDevices.length > 0
                    ? `Dispositivos conectados: ${midiDevices.map((d) => d.name).join(", ")}`
                    : "Nenhum pedal ou controlador MIDI conectado no momento."}
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {MIDI_ACTIONS.map((act) => {
                    const mapping = midiMappings.find((m) => m.action === act.id);
                    const isLearning = learningAction === act.id;
                    return (
                      <div
                        key={act.id}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "8px 10px",
                          borderRadius: 6,
                          border: "1px solid var(--border-subtle)",
                          background: "var(--bg-elevated)",
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 12.5, fontWeight: 600 }}>{act.label}</div>
                          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {isLearning
                              ? "Aguardando toque... (Esc cancela)"
                              : mapping
                              ? `${formatMidiMappingLabel(mapping)} · Qualquer dispositivo`
                              : "Não atribuído"}
                          </div>
                        </div>

                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                          {act.supportsMomentary && mapping && (
                            <select
                              className="select"
                              style={{ width: 105, fontSize: 11 }}
                              value={mapping.triggerMode ?? "toggle"}
                              onChange={(e) =>
                                onChangeTriggerMode(act.id, e.target.value as "toggle" | "momentary")
                              }
                            >
                              <option value="toggle">Alternar</option>
                              <option value="momentary">Segurar</option>
                            </select>
                          )}
                          <button
                            type="button"
                            className={`btn btn-sm ${isLearning ? "btn-primary" : "btn-secondary"}`}
                            onClick={() => (isLearning ? onCancelLearn() : onStartLearn(act.id))}
                          >
                            {isLearning ? "Cancelar" : "Aprender botão"}
                          </button>
                          {mapping && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => onClearMapping(act.id)}
                              title="Limpar"
                              aria-label="Limpar"
                            >
                              <Trash2 size={13} />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
