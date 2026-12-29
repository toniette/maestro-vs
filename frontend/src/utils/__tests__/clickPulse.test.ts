import { describe, expect, it } from "vitest";
import { formatEffectiveClickPulseLabel } from "../clickPulse";

describe("formatEffectiveClickPulseLabel", () => {
  it("formats normal, double, and meter-aware half-time click labels", () => {
    expect(formatEffectiveClickPulseLabel(140, 4, 4, 1.0)).toBe("Click: 140 BPM");
    expect(formatEffectiveClickPulseLabel(140, 4, 4, 0.5)).toBe("Click: 70 BPM (1, 3)");
    expect(formatEffectiveClickPulseLabel(140, 4, 4, 2.0)).toBe("Click: 280 BPM (×2)");
    expect(formatEffectiveClickPulseLabel(173, 6, 8, 0.5)).toBe("Click: 58 BPM (1, 4)");
    expect(formatEffectiveClickPulseLabel(120, 3, 4, 0.5)).toBe("Click: 1 por comp. (÷2)");
    expect(formatEffectiveClickPulseLabel(120, 5, 4, 0.5)).toBe("Click: 1 por comp. (÷2)");
    expect(formatEffectiveClickPulseLabel(120, 2, 4, 0.5)).toBe("Click: 1 por comp. (÷2)");
  });
});
