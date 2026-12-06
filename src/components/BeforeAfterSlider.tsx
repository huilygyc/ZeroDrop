import React, { useCallback, useRef, useState } from 'react';
import { MoveHorizontal } from 'lucide-react';

interface BeforeAfterSliderProps {
  beforeSrc: string;
  afterSrc: string;
  beforeLabel: string;
  afterLabel: string;
  beforeSublabel?: string;
  afterSublabel?: string;
  checkerboard?: boolean;
  className?: string;
}

export function BeforeAfterSlider({
  beforeSrc,
  afterSrc,
  beforeLabel,
  afterLabel,
  beforeSublabel,
  afterSublabel,
  checkerboard = true,
  className = '',
}: BeforeAfterSliderProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const beforeLayerRef = useRef<HTMLDivElement>(null);
  const dividerRef = useRef<HTMLDivElement>(null);
  const posRef = useRef(50);
  const draggingRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const [position, setPosition] = useState(50);

  const applyPosDom = useCallback((pct: number) => {
    const clamped = Math.max(2, Math.min(98, pct));
    posRef.current = clamped;
    if (beforeLayerRef.current) {
      beforeLayerRef.current.style.clipPath = `inset(0 ${100 - clamped}% 0 0)`;
    }
    if (dividerRef.current) {
      dividerRef.current.style.left = `${clamped}%`;
    }
  }, []);

  const updateFromClientX = useCallback(
    (clientX: number) => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      const pct = ((clientX - rect.left) / rect.width) * 100;
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        applyPosDom(pct);
      });
    },
    [applyPosDom]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = true;
    updateFromClientX(e.clientX);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    updateFromClientX(e.clientX);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    draggingRef.current = false;
    setPosition(posRef.current);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = Math.max(2, posRef.current - 4);
      applyPosDom(next);
      setPosition(next);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      const next = Math.min(98, posRef.current + 4);
      applyPosDom(next);
      setPosition(next);
    }
  };

  return (
    <div
      ref={containerRef}
      role="slider"
      tabIndex={0}
      aria-label="Before and after image comparison"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(position)}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onKeyDown={handleKeyDown}
      className={`relative flex aspect-[16/10] w-full select-none items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.08] touch-none cursor-ew-resize dark:border-white/[0.08] ${
        checkerboard ? 'checkerboard' : 'bg-slate-100 dark:bg-[#0B0C0F]'
      } ${className}`}
    >
      {/* After (Compressed / Result) Layer — Full Base */}
      <img
        src={afterSrc}
        alt={afterLabel}
        draggable={false}
        className="pointer-events-none h-full w-full object-contain"
      />

      {/* Before (Original) Layer — Clipped from the right to position% */}
      <div
        ref={beforeLayerRef}
        className="pointer-events-none absolute inset-0"
        style={{ clipPath: `inset(0 ${100 - position}% 0 0)` }}
      >
        <img
          src={beforeSrc}
          alt={beforeLabel}
          draggable={false}
          className="h-full w-full object-contain"
        />
      </div>

      {/* Divider Line & Tactile Handle */}
      <div
        ref={dividerRef}
        className="pointer-events-none absolute bottom-0 top-0 z-10 w-[2px] -translate-x-1/2 bg-white shadow-[0_0_12px_rgba(0,0,0,0.45)]"
        style={{ left: `${position}%` }}
      >
        <div className="absolute left-1/2 top-1/2 flex h-9 w-9 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-slate-900/15 bg-white text-slate-900 shadow-lg dark:border-white/20 dark:bg-[#13151A] dark:text-white">
          <MoveHorizontal className="h-4 w-4" />
        </div>
      </div>

      {/* Labels */}
      <div className="pointer-events-none absolute left-3 top-3 z-10 flex items-center gap-1.5 rounded-lg bg-[#0F1115]/85 px-2.5 py-1 text-[11px] font-medium text-white">
        <span>{beforeLabel}</span>
        {beforeSublabel && (
          <span className="font-mono text-slate-300 tabular-nums">{beforeSublabel}</span>
        )}
      </div>

      <div className="pointer-events-none absolute right-3 top-3 z-10 flex items-center gap-1.5 rounded-lg bg-emerald-600/95 px-2.5 py-1 text-[11px] font-medium text-white">
        <span>{afterLabel}</span>
        {afterSublabel && (
          <span className="font-mono text-emerald-100 tabular-nums">{afterSublabel}</span>
        )}
      </div>
    </div>
  );
}
