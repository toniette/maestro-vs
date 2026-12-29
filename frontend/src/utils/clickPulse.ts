export type ClickMultiplier = 0.5 | 1.0 | 2.0;

/**
 * Plain PT-BR label showing the effective click pulse rate without altering song BPM.
 * Zero forbidden technical terms (dejargon-safe).
 */
export function formatEffectiveClickPulseLabel(
  bpm: number,
  timeSigNum: number,
  timeSigDen: number,
  multiplier: number = 1.0
): string {
  const safeBpm = Math.max(30, Number.isFinite(bpm) ? bpm : 120);
  const mult = multiplier === 0.5 || multiplier === 2.0 ? multiplier : 1.0;

  if (mult === 2.0) {
    return `Click: ${Math.round(safeBpm * 2)} BPM (×2)`;
  }
  if (mult === 0.5) {
    if (timeSigNum === 6 && timeSigDen === 8) {
      return `Click: ${Math.round(safeBpm / 3)} BPM (1, 4)`;
    }
    if (timeSigNum === 4 && timeSigDen === 4) {
      return `Click: ${Math.round(safeBpm / 2)} BPM (1, 3)`;
    }
    if (timeSigNum === 2 || timeSigNum === 3 || timeSigNum === 5 || timeSigNum % 2 !== 0) {
      return "Click: 1 por comp. (÷2)";
    }
    return `Click: ${Math.round(safeBpm / 2)} BPM (÷2)`;
  }
  return `Click: ${Math.round(safeBpm)} BPM`;
}
