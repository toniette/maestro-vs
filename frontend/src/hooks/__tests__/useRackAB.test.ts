import { describe, expect, it } from "vitest";
import {
  copyABToOther,
  createABState,
  switchABSlot,
  updateABCurrent,
} from "../useRackAB";

interface SampleCfg {
  gain: number;
  eq: { hz: number };
}

const cloneCfg = (v: SampleCfg): SampleCfg => ({ gain: v.gain, eq: { hz: v.eq.hz } });

describe("useRackAB pure snapshot transitions", () => {
  it("initializes A=B, isolates edits, switches cleanly, and copies A->B", () => {
    const initial: SampleCfg = { gain: 0, eq: { hz: 1000 } };
    let state = createABState(initial, cloneCfg);
    expect(state.activeSlot).toBe("A");
    expect(state.slotA).toEqual(initial);
    expect(state.slotB).toEqual(initial);

    // Mutating A does not mutate B
    const editedA: SampleCfg = { gain: 4, eq: { hz: 2200 } };
    state = updateABCurrent(state, editedA, cloneCfg);
    expect(state.slotA).toEqual(editedA);
    expect(state.slotB).toEqual(initial);

    // Switching A -> B saves current A and yields B
    const toB = switchABSlot(state, editedA, "B", cloneCfg);
    expect(toB.state.activeSlot).toBe("B");
    expect(toB.applied).toEqual(initial);
    expect(toB.state.slotA).toEqual(editedA);

    // Re-selecting B is a no-op
    const sameB = switchABSlot(toB.state, initial, "B", cloneCfg);
    expect(sameB.applied).toBeNull();

    // Edit B and copy B -> A
    const editedB: SampleCfg = { gain: -3, eq: { hz: 400 } };
    const copied = copyABToOther(toB.state, editedB, cloneCfg);
    expect(copied.slotA).toEqual(editedB);
    expect(copied.slotB).toEqual(editedB);

    // Deep clone isolation
    copied.slotA.eq.hz = 9999;
    expect(copied.slotB.eq.hz).toBe(400);
  });
});
