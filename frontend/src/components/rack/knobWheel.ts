import { normToValue, valueToNorm, type KnobScale } from "./RotaryKnob";

export const RACK_BODY_SCROLL_LOCK_MS = 220;
export const WHEEL_GESTURE_IDLE_MS = 400;
export const WHEEL_SHIFT_FINE_FACTOR = 0.15;
export const WHEEL_TICK_THRESHOLD_PX = 28;
export const WHEEL_LOG_STEP_NORM = 0.025;

const rackScrollTimestamps = new WeakMap<Element, number>();
const observedRackBodies = new WeakSet<Element>();

export function findNearestRackBody(target: EventTarget | null): Element | null {
  if (!target || typeof Element === "undefined" || !(target instanceof Element)) return null;
  return target.closest(".rack-body");
}

export function ensureRackBodyScrollTracker(el: Element | null): Element | null {
  const body = findNearestRackBody(el);
  if (!body) return null;
  if (!observedRackBodies.has(body)) {
    observedRackBodies.add(body);
    body.addEventListener(
      "scroll",
      () => {
        rackScrollTimestamps.set(body, performance.now());
      },
      { passive: true }
    );
  }
  return body;
}

export function markRackBodyScrolled(body: Element, nowMs = performance.now()): void {
  rackScrollTimestamps.set(body, nowMs);
}

export function isRackBodyScrollLocked(
  body: Element | null,
  nowMs = performance.now(),
  windowMs = RACK_BODY_SCROLL_LOCK_MS
): boolean {
  if (!body) return false;
  const last = rackScrollTimestamps.get(body);
  if (last === undefined) return false;
  return nowMs - last < windowMs;
}

export function normalizeWheelDeltaPx(deltaY: number, deltaMode: number): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 0;
  if (deltaMode === 1) return deltaY * 40; // lines
  if (deltaMode === 2) return deltaY * 400; // pages
  return deltaY;
}

export interface WheelAccumulator {
  pendingPx: number;
  lastDir: number;
}

export function createWheelAccumulator(): WheelAccumulator {
  return { pendingPx: 0, lastDir: 0 };
}

/**
 * Feeds a wheel delta into the accumulator and returns the discrete step direction:
 * +1 (increase / scroll up), -1 (decrease / scroll down), or 0 (not enough accumulated delta yet).
 * Standard discrete mouse wheel notches (>= 50px) yield exactly 1 tick per event.
 */
export function consumeWheelTick(
  acc: WheelAccumulator,
  deltaY: number,
  deltaMode = 0,
  thresholdPx = WHEEL_TICK_THRESHOLD_PX
): -1 | 0 | 1 {
  const px = normalizeWheelDeltaPx(deltaY, deltaMode);
  if (px === 0) return 0;
  const dir = px < 0 ? 1 : -1;
  if (acc.lastDir !== 0 && acc.lastDir !== dir) {
    acc.pendingPx = 0;
  }
  acc.lastDir = dir;

  // Discrete mouse wheel notch (typically 100 or 120 px)
  if (Math.abs(px) >= 50) {
    acc.pendingPx = 0;
    return dir;
  }

  acc.pendingPx += Math.abs(px);
  if (acc.pendingPx >= thresholdPx) {
    acc.pendingPx -= thresholdPx;
    return dir;
  }
  return 0;
}

export function computeWheelNextValue(params: {
  value: number;
  min: number;
  max: number;
  step: number;
  scale?: KnobScale;
  dir: 1 | -1;
  fine?: boolean;
}): number {
  const { value, min, max, step, scale = "linear", dir, fine = false } = params;
  const mult = fine ? WHEEL_SHIFT_FINE_FACTOR : 1;
  const safeStep = step > 0 ? step : (max - min) / 100;
  let next: number;

  if (scale === "log" && min > 0) {
    const norm = valueToNorm(value, min, max, "log");
    next = normToValue(norm + dir * WHEEL_LOG_STEP_NORM * mult, min, max, safeStep, "log");
    if (Math.abs(next - value) <= 1e-6) {
      next = value + dir * safeStep * (fine ? 0.2 : 1);
    }
  } else {
    next = value + dir * safeStep * mult;
  }

  const clamped = Math.max(min, Math.min(max, next));
  return Number(clamped.toFixed(4));
}

export interface WheelGestureCoalescer {
  touch: () => void;
  flush: () => void;
}

export function createWheelGestureCoalescer(
  onStart: () => void,
  onEnd: () => void,
  idleMs = WHEEL_GESTURE_IDLE_MS
): WheelGestureCoalescer {
  let open = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (open) {
      open = false;
      onEnd();
    }
  };

  const touch = () => {
    if (!open) {
      open = true;
      onStart();
    }
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (open) {
        open = false;
        onEnd();
      }
    }, idleMs);
  };

  return { touch, flush };
}
