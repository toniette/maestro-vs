import { useCallback, useEffect, useRef, useState } from "react";

export type RackABSlot = "A" | "B";

export interface RackABState<T> {
  activeSlot: RackABSlot;
  slotA: T;
  slotB: T;
}

export function createABState<T>(initial: T, clone: (v: T) => T): RackABState<T> {
  return {
    activeSlot: "A",
    slotA: clone(initial),
    slotB: clone(initial),
  };
}

export function updateABCurrent<T>(
  state: RackABState<T>,
  next: T,
  clone: (v: T) => T
): RackABState<T> {
  if (state.activeSlot === "A") {
    return { ...state, slotA: clone(next) };
  }
  return { ...state, slotB: clone(next) };
}

export function switchABSlot<T>(
  state: RackABState<T>,
  current: T,
  target: RackABSlot,
  clone: (v: T) => T
): { state: RackABState<T>; applied: T | null } {
  if (state.activeSlot === target) {
    return { state, applied: null };
  }
  const saved = updateABCurrent(state, current, clone);
  const nextApplied = clone(target === "A" ? saved.slotA : saved.slotB);
  return {
    state: { ...saved, activeSlot: target },
    applied: nextApplied,
  };
}

export function copyABToOther<T>(
  state: RackABState<T>,
  current: T,
  clone: (v: T) => T
): RackABState<T> {
  const snapshot = clone(current);
  return {
    activeSlot: state.activeSlot,
    slotA: snapshot,
    slotB: clone(snapshot),
  };
}

/**
 * Per-slotKey isolated A/B snapshot hook for Track and Master racks.
 */
export function useRackAB<T>(
  slotKey: string,
  current: T,
  clone: (v: T) => T
): {
  activeSlot: RackABSlot;
  selectSlot: (target: RackABSlot, onApply: (val: T) => void) => void;
  copyToOther: () => void;
  resetAB: (val: T) => void;
} {
  const storeRef = useRef<Map<string, RackABState<T>>>(new Map());
  const cloneRef = useRef(clone);
  cloneRef.current = clone;
  const currentRef = useRef(current);
  currentRef.current = current;

  const getOrInit = useCallback((key: string, fallback: T): RackABState<T> => {
    let entry = storeRef.current.get(key);
    if (!entry) {
      entry = createABState(fallback, cloneRef.current);
      storeRef.current.set(key, entry);
    }
    return entry;
  }, []);

  const [activeSlot, setActiveSlot] = useState<RackABSlot>(() => getOrInit(slotKey, current).activeSlot);

  // Sync slotKey switch without wiping previous slot's stored A/B snapshots
  const prevKeyRef = useRef(slotKey);
  useEffect(() => {
    if (prevKeyRef.current !== slotKey) {
      prevKeyRef.current = slotKey;
      const entry = getOrInit(slotKey, currentRef.current);
      setActiveSlot(entry.activeSlot);
    }
  }, [slotKey, getOrInit]);

  // Keep active slot in sync whenever user edits params (unless mid-switch)
  useEffect(() => {
    const entry = getOrInit(slotKey, current);
    storeRef.current.set(slotKey, updateABCurrent(entry, current, cloneRef.current));
  }, [slotKey, current, getOrInit]);

  const selectSlot = useCallback(
    (target: RackABSlot, onApply: (val: T) => void) => {
      const entry = getOrInit(slotKey, currentRef.current);
      const { state: nextState, applied } = switchABSlot(
        entry,
        currentRef.current,
        target,
        cloneRef.current
      );
      if (!applied) return;
      storeRef.current.set(slotKey, nextState);
      setActiveSlot(nextState.activeSlot);
      onApply(applied);
    },
    [slotKey, getOrInit]
  );

  const copyToOther = useCallback(() => {
    const entry = getOrInit(slotKey, currentRef.current);
    const nextState = copyABToOther(entry, currentRef.current, cloneRef.current);
    storeRef.current.set(slotKey, nextState);
  }, [slotKey, getOrInit]);

  const resetAB = useCallback(
    (val: T) => {
      const nextState = createABState(val, cloneRef.current);
      storeRef.current.set(slotKey, nextState);
      setActiveSlot("A");
    },
    [slotKey]
  );

  return { activeSlot, selectSlot, copyToOther, resetAB };
}
