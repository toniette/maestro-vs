import React, { useEffect, useRef, useState } from "react";

interface InsertRackChainProps<T extends string> {
  order: T[];
  dedicatedLeftId?: T;
  disabled?: boolean;
  getLabel?: (id: T) => string;
  pinnedLabel?: string;
  onReorder: (nextOrder: T[]) => void;
  renderModule: (
    id: T,
    slotIndex: number,
    controls: {
      isDragging: boolean;
      canMovePrev: boolean;
      canMoveNext: boolean;
      onMovePrev: () => void;
      onMoveNext: () => void;
      onDragHandlePointerDown: (e: React.PointerEvent<HTMLButtonElement>) => void;
    }
  ) => React.ReactNode;
  pinnedLast?: React.ReactNode;
}

export function InsertRackChain<T extends string>({
  order,
  dedicatedLeftId,
  disabled = false,
  getLabel,
  pinnedLabel,
  onReorder,
  renderModule,
  pinnedLast,
}: InsertRackChainProps<T>) {
  const slotRefs = useRef<Array<HTMLDivElement | null>>([]);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [liveMsg, setLiveMsg] = useState("");
  const dragStateRef = useRef<{ fromIdx: number; hoverIdx: number } | null>(null);

  const commitMove = (fromIdx: number, toIdx: number) => {
    if (disabled || fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || toIdx >= order.length) return;
    const next = [...order];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    setLiveMsg(`Módulo movido para a posição ${toIdx + 1}`);
    onReorder(next);
  };

  useEffect(() => {
    if (dragIdx === null) return;
    const onMove = (ev: PointerEvent) => {
      const ds = dragStateRef.current;
      if (!ds) return;
      let target: number | null = null;
      for (let i = 0; i < order.length; i++) {
        const el = slotRefs.current[i];
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (
          ev.clientX >= rect.left &&
          ev.clientX <= rect.right &&
          ev.clientY >= rect.top &&
          ev.clientY <= rect.bottom
        ) {
          target = i;
          break;
        }
      }
      if (target === null) {
        let bestDist = Infinity;
        for (let i = 0; i < order.length; i++) {
          const el = slotRefs.current[i];
          if (!el) continue;
          const rect = el.getBoundingClientRect();
          const dx = ev.clientX - (rect.left + rect.width * 0.5);
          const dy = ev.clientY - (rect.top + rect.height * 0.5);
          const dist = dx * dx + dy * dy;
          if (dist < bestDist) {
            bestDist = dist;
            target = i;
          }
        }
      }
      if (target !== null && target !== ds.hoverIdx) {
        ds.hoverIdx = target;
        setHoverIdx(target);
      }
    };
    const onUp = () => {
      const ds = dragStateRef.current;
      dragStateRef.current = null;
      setDragIdx(null);
      setHoverIdx(null);
      if (ds && ds.fromIdx !== ds.hoverIdx) {
        commitMove(ds.fromIdx, ds.hoverIdx);
      }
    };
    const onCancel = () => {
      dragStateRef.current = null;
      setDragIdx(null);
      setHoverIdx(null);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
  });

  const startDrag = (fromIdx: number) => (e: React.PointerEvent<HTMLButtonElement>) => {
    if (disabled || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    dragStateRef.current = { fromIdx, hoverIdx: fromIdx };
    setDragIdx(fromIdx);
    setHoverIdx(fromIdx);
  };

  const renderSlot = (id: T, idx: number) => {
    const isDropTarget = dragIdx !== null && hoverIdx === idx && dragIdx !== idx;
    return (
      <div
        key={id}
        ref={(el) => {
          slotRefs.current[idx] = el;
        }}
        className={`rack-unit-slot ${isDropTarget ? "drop-target" : ""}`}
      >
        {renderModule(id, idx, {
          isDragging: dragIdx === idx,
          canMovePrev: idx > 0,
          canMoveNext: idx < order.length - 1,
          onMovePrev: () => commitMove(idx, idx - 1),
          onMoveNext: () => commitMove(idx, idx + 1),
          onDragHandlePointerDown: startDrag(idx),
        })}
      </div>
    );
  };

  const leftIdx = dedicatedLeftId !== undefined ? order.indexOf(dedicatedLeftId) : -1;

  return (
    <div className="rack-chain-2col">
      <div className="rack-signal-ribbon" aria-hidden="true">
        <span className="rack-jack-dot" />
        <span className="rack-flow-endpoint">IN</span>
        {order.map((id, idx) => (
          <React.Fragment key={`sig-${id}`}>
            <span className="rack-flow-arrow">→</span>
            <span className="rack-ribbon-chip">
              <span className="rack-ribbon-num">{idx + 1}</span>
              <span>{getLabel ? getLabel(id) : id}</span>
            </span>
          </React.Fragment>
        ))}
        {pinnedLast && (
          <>
            <span className="rack-flow-arrow">→</span>
            <span className="rack-ribbon-chip pinned">
              <span className="rack-ribbon-num">{order.length + 1}</span>
              <span>{pinnedLabel ?? "Limiter"}</span>
            </span>
          </>
        )}
        <span className="rack-flow-arrow">→</span>
        <span className="rack-flow-endpoint">OUT</span>
        <span className="rack-jack-dot out" />
      </div>

      {leftIdx !== -1 ? (
        <div className="rack-split-wrap">
          <div className="rack-split-layout">
            <div className="rack-col-eq">{renderSlot(order[leftIdx], leftIdx)}</div>
            <div className="rack-col-stack">
              {order.map((id, idx) => (idx === leftIdx ? null : renderSlot(id, idx)))}
              {pinnedLast && <div className="rack-unit-slot">{pinnedLast}</div>}
            </div>
          </div>
        </div>
      ) : (
        <div className="rack-units-grid">
          {order.map((id, idx) => renderSlot(id, idx))}
          {pinnedLast && <div className="rack-unit-slot full-span">{pinnedLast}</div>}
        </div>
      )}

      <span
        aria-live="polite"
        style={{
          position: "absolute",
          width: 1,
          height: 1,
          overflow: "hidden",
          clip: "rect(0 0 0 0)",
        }}
      >
        {liveMsg}
      </span>
    </div>
  );
}
