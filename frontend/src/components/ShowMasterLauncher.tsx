import React from "react";
import { ShieldCheck, SlidersHorizontal } from "lucide-react";
import type { MultitrackAudioEngine } from "../audio/MultitrackAudioEngine";
import type { MasterChainSettings, ShowPlan } from "../types";
import { DEFAULT_MASTER_ORDER, normalizeMasterChain } from "../utils/dspParams";
import { withShortcut } from "../utils/shortcuts";
import { ShowMasterMiniMeter } from "./rack/RackMeters";

interface ShowMasterLauncherProps {
  show: ShowPlan;
  engine?: MultitrackAudioEngine | null;
  locked?: boolean;
  onToggleEnabled: (nextChain: MasterChainSettings) => void;
  onOpenRack: () => void;
}

export const ShowMasterLauncher: React.FC<ShowMasterLauncherProps> = ({
  show,
  engine = null,
  locked = false,
  onToggleEnabled,
  onOpenRack,
}) => {
  const cfg = normalizeMasterChain(show.master_chain);
  const order = cfg.master_order ?? [...DEFAULT_MASTER_ORDER];
  const shortMap: Record<string, string> = {
    tape: "FITA",
    eq: "EQ",
    buscomp: "COMP",
    multiband: "MB",
  };
  const orderText = `${order.map((id) => shortMap[id] ?? id.toUpperCase()).join(" → ")} → LIM`;

  return (
    <div className="show-master-launcher">
      <div className="show-master-launcher-top">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <ShieldCheck size={14} color={cfg.enabled ? "#10b981" : "#64748b"} />
          <strong style={{ fontSize: 12, color: "#f1f5f9", whiteSpace: "nowrap" }}>
            Master do Show
          </strong>
        </span>
        <button
          type="button"
          className={`rack-power-btn ${cfg.enabled ? "on" : ""}`}
          aria-pressed={cfg.enabled}
          disabled={locked}
          onClick={(e) => {
            if (e.detail > 0) e.currentTarget.blur();
            onToggleEnabled({
              ...cfg,
              enabled: !cfg.enabled,
              limiter_enabled: !cfg.enabled ? true : cfg.limiter_enabled,
            });
          }}
          title={cfg.enabled ? "Desligar Master do Show" : "Ligar Master do Show"}
        >
          <span className={`rack-led ${cfg.enabled ? "on" : ""}`} />
          {cfg.enabled ? "Ligado" : "Desligado"}
        </button>
      </div>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span className="show-master-order-pill">{orderText}</span>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={(e) => {
            if (e.detail > 0) e.currentTarget.blur();
            onOpenRack();
          }}
          style={{ whiteSpace: "nowrap" }}
          title={withShortcut("Abrir / Fechar Painel Master", "toggle_master_rack")}
        >
          <SlidersHorizontal size={12} /> Abrir Rack
        </button>
      </div>

      <ShowMasterMiniMeter engine={engine} />
    </div>
  );
};
