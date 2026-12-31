import { useCallback, useEffect, useRef, useState } from "react";

export interface HistoryEntry<T> {
  label: string;
  before: T;
  after: T;
}

interface ScopeStacks<T> {
  past: HistoryEntry<T>[];
  future: HistoryEntry<T>[];
}

interface OpenBucket<T> {
  scopeKey: string;
  bucketKey: string;
  label: string;
  before: T;
  after: T;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ActiveGesture<T> {
  scopeKey: string;
  key: string;
  before: T;
}

export function historyDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * Pure, React-free scoped Undo/Redo store with gesture and idle-bucket coalescing.
 * Used directly by useUndoStack and tested without DOM/React test dependencies.
 */
export class UndoStackStore<T> {
  private scopes = new Map<string, ScopeStacks<T>>();
  private bucket: OpenBucket<T> | null = null;
  private gesture: ActiveGesture<T> | null = null;
  private scopeKey: string | null = null;
  private maxDepth: number;
  private onChange?: () => void;

  constructor(maxDepth = 100, onChange?: () => void) {
    this.maxDepth = maxDepth;
    this.onChange = onChange;
  }

  setScope(nextScope: string | null): void {
    if (this.scopeKey === nextScope) return;
    if (this.bucket && this.bucket.scopeKey !== nextScope) {
      this.flushBucket();
    }
    if (this.gesture && this.gesture.scopeKey !== nextScope) {
      this.gesture = null;
    }
    this.scopeKey = nextScope;
  }

  private getOrCreateScope(key: string): ScopeStacks<T> {
    let st = this.scopes.get(key);
    if (!st) {
      st = { past: [], future: [] };
      this.scopes.set(key, st);
    }
    return st;
  }

  private pushRaw(targetScope: string, entry: HistoryEntry<T>): boolean {
    if (historyDeepEqual(entry.before, entry.after)) return false;
    const st = this.getOrCreateScope(targetScope);
    st.past.push(entry);
    if (st.past.length > this.maxDepth) {
      st.past.splice(0, st.past.length - this.maxDepth);
    }
    st.future = [];
    this.onChange?.();
    return true;
  }

  flushBucket(): boolean {
    const bucket = this.bucket;
    if (!bucket) return false;
    if (bucket.timer !== null) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    this.bucket = null;
    return this.pushRaw(bucket.scopeKey, {
      label: bucket.label,
      before: bucket.before,
      after: bucket.after,
    });
  }

  push(entry: HistoryEntry<T>): void {
    if (!this.scopeKey) return;
    this.flushBucket();
    this.pushRaw(this.scopeKey, entry);
  }

  beginGesture(key: string, before: T): void {
    if (!this.scopeKey) return;
    this.flushBucket();
    this.gesture = { scopeKey: this.scopeKey, key, before };
  }

  commitGesture(key: string, after: T, label: string): boolean {
    const g = this.gesture;
    if (!g || g.key !== key) return false;
    this.gesture = null;
    return this.pushRaw(g.scopeKey, { label, before: g.before, after });
  }

  cancelGesture(key?: string): T | null {
    const g = this.gesture;
    if (!g) return null;
    if (key !== undefined && g.key !== key) return null;
    this.gesture = null;
    return g.before;
  }

  hasActiveGesture(): boolean {
    return this.gesture !== null;
  }

  recordCoalesced(
    bucketKey: string,
    before: T,
    after: T,
    label: string,
    windowMs = 400
  ): void {
    if (!this.scopeKey) return;
    const cur = this.bucket;
    if (cur && cur.scopeKey === this.scopeKey && cur.bucketKey === bucketKey) {
      cur.after = after;
      cur.label = label;
      if (cur.timer !== null) clearTimeout(cur.timer);
      cur.timer = setTimeout(() => {
        this.flushBucket();
      }, windowMs);
      this.onChange?.();
      return;
    }
    this.flushBucket();
    const timer = setTimeout(() => {
      this.flushBucket();
    }, windowMs);
    this.bucket = {
      scopeKey: this.scopeKey,
      bucketKey,
      label,
      before,
      after,
      timer,
    };
    this.onChange?.();
  }

  undo(): HistoryEntry<T> | null {
    if (!this.scopeKey) return null;
    this.flushBucket();
    const st = this.scopes.get(this.scopeKey);
    if (!st || st.past.length === 0) return null;
    const entry = st.past.pop()!;
    st.future.push(entry);
    this.onChange?.();
    return entry;
  }

  redo(): HistoryEntry<T> | null {
    if (!this.scopeKey) return null;
    this.flushBucket();
    const st = this.scopes.get(this.scopeKey);
    if (!st || st.future.length === 0) return null;
    const entry = st.future.pop()!;
    st.past.push(entry);
    this.onChange?.();
    return entry;
  }

  clearScope(targetScope?: string): void {
    const sk = targetScope ?? this.scopeKey;
    if (!sk) return;
    if (this.bucket?.scopeKey === sk) {
      if (this.bucket.timer !== null) clearTimeout(this.bucket.timer);
      this.bucket = null;
    }
    if (this.gesture?.scopeKey === sk) {
      this.gesture = null;
    }
    this.scopes.delete(sk);
    this.onChange?.();
  }

  dispose(): void {
    if (this.bucket?.timer !== null && this.bucket?.timer !== undefined) {
      clearTimeout(this.bucket.timer);
    }
    this.bucket = null;
  }

  getSnapshot(): {
    canUndo: boolean;
    canRedo: boolean;
    undoLabel: string | null;
    redoLabel: string | null;
  } {
    const curScope = this.scopeKey ? this.scopes.get(this.scopeKey) : undefined;
    const openBucket =
      this.bucket &&
      this.bucket.scopeKey === this.scopeKey &&
      !historyDeepEqual(this.bucket.before, this.bucket.after)
        ? this.bucket
        : null;
    return {
      canUndo: Boolean(openBucket) || Boolean(curScope && curScope.past.length > 0),
      canRedo: Boolean(!openBucket && curScope && curScope.future.length > 0),
      undoLabel: openBucket
        ? openBucket.label
        : curScope && curScope.past.length > 0
          ? curScope.past[curScope.past.length - 1].label
          : null,
      redoLabel:
        !openBucket && curScope && curScope.future.length > 0
          ? curScope.future[curScope.future.length - 1].label
          : null,
    };
  }
}

export interface UseUndoStackResult<T> {
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  push: (entry: HistoryEntry<T>) => void;
  beginGesture: (key: string, before: T) => void;
  commitGesture: (key: string, after: T, label: string) => boolean;
  cancelGesture: (key?: string) => T | null;
  hasActiveGesture: () => boolean;
  recordCoalesced: (
    bucketKey: string,
    before: T,
    after: T,
    label: string,
    windowMs?: number
  ) => void;
  flushBucket: () => boolean;
  undo: () => HistoryEntry<T> | null;
  redo: () => HistoryEntry<T> | null;
  clearScope: (targetScope?: string) => void;
}

export function useUndoStack<T>(
  scopeKey: string | null,
  maxDepth = 100
): UseUndoStackResult<T> {
  const [, setVersion] = useState(0);
  const storeRef = useRef<UndoStackStore<T> | null>(null);
  if (!storeRef.current) {
    storeRef.current = new UndoStackStore<T>(maxDepth, () => setVersion((v) => v + 1));
  }
  const store = storeRef.current;

  useEffect(() => {
    store.setScope(scopeKey);
    setVersion((v) => v + 1);
  }, [store, scopeKey]);

  useEffect(() => {
    return () => {
      store.dispose();
    };
  }, [store]);

  const snap = store.getSnapshot();

  return {
    ...snap,
    push: useCallback((entry: HistoryEntry<T>) => store.push(entry), [store]),
    beginGesture: useCallback((key: string, before: T) => store.beginGesture(key, before), [store]),
    commitGesture: useCallback(
      (key: string, after: T, label: string) => store.commitGesture(key, after, label),
      [store]
    ),
    cancelGesture: useCallback((key?: string) => store.cancelGesture(key), [store]),
    hasActiveGesture: useCallback(() => store.hasActiveGesture(), [store]),
    recordCoalesced: useCallback(
      (bucketKey: string, before: T, after: T, label: string, windowMs = 400) =>
        store.recordCoalesced(bucketKey, before, after, label, windowMs),
      [store]
    ),
    flushBucket: useCallback(() => store.flushBucket(), [store]),
    undo: useCallback(() => store.undo(), [store]),
    redo: useCallback(() => store.redo(), [store]),
    clearScope: useCallback((targetScope?: string) => store.clearScope(targetScope), [store]),
  };
}
