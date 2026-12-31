import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CompressorRackModule } from "../CompressorRackModule";

const noop = vi.fn();

const renderComp = (overrides: Partial<React.ComponentProps<typeof CompressorRackModule>> = {}) =>
  renderToStaticMarkup(
    React.createElement(CompressorRackModule, {
      slotIndex: 2,
      totalReorderable: 4,
      enabled: true,
      customized: false,
      disabled: false,
      viewMode: "simple",
      scopeLabel: "Bateria",
      presetOptions: [{ value: "default", label: "Custom" }],
      activePresetId: "default",
      onSelectPreset: noop,
      bayControls: {},
      autoMakeup: true,
      onToggleAutoMakeup: noop,
      onToggleEnabled: noop,
      onResetSection: noop,
      basicValue: 0.35,
      onBasicChange: noop,
      values: {
        threshold_db: -16,
        ratio: 3,
        attack_ms: 10,
        release_ms: 120,
        makeup_db: 0,
      },
      onChangeField: noop,
      meter: React.createElement("div", { className: "test-meter" }, "GR"),
      getGestureProps: () => ({}),
      ...overrides,
    })
  );

describe("CompressorRackModule shared reuse (Track & Master)", () => {
  it("renders identical LA-2A faceplate, power jewel, and comp engraving for Track and Master in Básico mode", () => {
    const trackHtml = renderComp({ scopeLabel: "Bateria", ariaScope: "suffix" });
    const masterHtml = renderComp({ scopeLabel: "Master", ariaScope: "prefix" });

    for (const html of [trackHtml, masterHtml]) {
      expect(html).toContain("rack-unit-comp");
      expect(html).toContain("la2a-power-jewel on");
      expect(html).toContain("rack-basic-illustration is-comp is-on");
      expect(html).toContain("la2a-meter-escutcheon");
      expect(html).toContain(">Comp<");
      expect(html).not.toContain("rack-unit-buscomp");
      expect(html).not.toContain("gbus-jewel");
      expect(html).not.toContain("is-buscomp");
    }
  });

  it("renders 5 core knobs for Track and adds SC HPF + Mix with the same LA-2A styling for Master in Avançado mode", () => {
    const trackHtml = renderComp({ viewMode: "advanced", scopeLabel: "Bateria" });
    expect(trackHtml).toContain("rack-controls-row");
    expect(trackHtml).not.toContain("rack-comp-grid");
    for (const label of ["Threshold", "Ratio", "Attack", "Release", "Makeup"]) {
      expect(trackHtml).toContain(label);
    }
    expect(trackHtml).not.toContain("SC HPF");
    expect(trackHtml).not.toContain(">Mix<");

    const masterHtml = renderComp({
      viewMode: "advanced",
      scopeLabel: "Master",
      ariaScope: "prefix",
      scHpf: { hz: 80, enabled: true, onChangeHz: noop, onToggleEnabled: noop },
      mix: { value: 1, onChange: noop },
    });
    expect(masterHtml).toContain("rack-comp-grid");
    expect(masterHtml).toContain("rack-unit-comp");
    expect(masterHtml).toContain("la2a-power-jewel on");
    for (const label of ["Threshold", "Ratio", "Attack", "Release", "Makeup", "SC HPF", "Mix"]) {
      expect(masterHtml).toContain(label);
    }
  });
});
