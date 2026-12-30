/**
 * Tooltips, icons, and the buttons and popovers from before `controls/`. New code uses
 * `controls/Button.tsx` and `controls/SplitButton.tsx`.
 */

import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

const TOOLTIP_DELAY_MS = 400;
export const EDGE_GAP_PX = 4;

/** Shows any `data-tip` after a 400 ms hover (ADR 0008 §2.1.3). Render once. */
export const TooltipLayer: React.FC = () => {
  const [tip, setTip] = useState<{ text: string; rect: DOMRect } | null>(null);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let current: Element | null = null;
    const hide = () => {
      clearTimeout(timer);
      current = null;
      setTip(null);
    };
    const onOver = (e: PointerEvent) => {
      const el = e.target instanceof Element ? e.target.closest("[data-tip]") : null;
      if (el === current) return;
      hide();
      current = el;
      if (!el) return;
      timer = setTimeout(() => {
        const text = el.isConnected ? el.getAttribute("data-tip") : null;
        if (text) setTip({ text, rect: el.getBoundingClientRect() });
      }, TOOLTIP_DELAY_MS);
    };
    document.addEventListener("pointerover", onOver);
    document.addEventListener("pointerdown", hide);
    document.addEventListener("keydown", hide);
    return () => {
      hide();
      document.removeEventListener("pointerover", onOver);
      document.removeEventListener("pointerdown", hide);
      document.removeEventListener("keydown", hide);
    };
  }, []);

  useLayoutEffect(() => {
    if (tip && ref.current) placeNear(ref.current, tip.rect);
  }, [tip]);

  return tip ? (
    <div ref={ref} className="daw-tooltip" role="tooltip">
      {tip.text}
    </div>
  ) : null;
};

/** Below the anchor, or above it when there is no room or `above` is set; always inside the viewport. */
export function placeNear(el: HTMLElement, anchor: Pick<DOMRect, "top" | "bottom" | "left">, above = false): void {
  const { width, height } = el.getBoundingClientRect();
  const below = anchor.bottom + EDGE_GAP_PX;
  const fitsBelow = below + height <= window.innerHeight - EDGE_GAP_PX;
  const overAnchor = anchor.top - height - EDGE_GAP_PX;
  const isBelow = above ? overAnchor < EDGE_GAP_PX : fitsBelow;
  const top = isBelow ? below : Math.max(EDGE_GAP_PX, overAnchor);
  const left = Math.max(EDGE_GAP_PX, Math.min(anchor.left, window.innerWidth - width - EDGE_GAP_PX));
  el.style.top = `${top}px`;
  el.style.left = `${left}px`;
}

export interface PopoverProps {
  label: React.ReactNode;
  tip: string;
  className?: string;
  testId?: string;
  children: React.ReactNode | ((close: () => void) => React.ReactNode);
}

/** A button that opens a panel next to it. Closes on Escape or a press elsewhere. */
export const Popover: React.FC<PopoverProps> = ({ label, tip, className = "daw-btn daw-btn--xs", testId, children }) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const panelId = useId();

  useLayoutEffect(() => {
    if (open && rootRef.current && panelRef.current) {
      placeNear(panelRef.current, rootRef.current.getBoundingClientRect());
    }
  });

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Node && !rootRef.current?.contains(e.target)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="daw-popover" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        className={className}
        data-tip={tip}
        data-testid={testId}
        aria-label={tip}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(!open)}
      >
        {label}
      </button>
      {open && (
        <div ref={panelRef} id={panelId} className="daw-popover__panel" role="dialog" aria-label={tip}>
          {typeof children === "function" ? children(() => setOpen(false)) : children}
        </div>
      )}
    </div>
  );
};

export interface ToggleProps {
  label: string;
  tip: string;
  ariaLabel: string;
  active: boolean;
  tone: "mute" | "solo" | "record" | "monitor" | "neutral";
  disabled?: boolean;
  onToggle: () => void;
}

/** `M` / `S` / `R` / `I` style latch. */
export const Toggle: React.FC<ToggleProps> = ({ label, tip, ariaLabel, active, tone, disabled, onToggle }) => (
  <button
    type="button"
    className={`daw-toggle-btn ${active ? `daw-toggle-btn--${tone}` : ""}`}
    data-tip={tip}
    aria-label={ariaLabel}
    aria-pressed={active}
    disabled={disabled}
    onClick={(e) => {
      e.stopPropagation();
      onToggle();
    }}
  >
    {label}
  </button>
);

const ICON_PATHS = {
  undo: <path d="M4 3 1.5 5.5 4 8M2 5.5h5.5c1.7 0 3 1.3 3 3" />,
  redo: <path d="M8 3l2.5 2.5L8 8M10 5.5H4.5c-1.7 0-3 1.3-3 3" />,
  metronome: <path d="M3 10.5 5.2 2h1.6L9 10.5zM6 8.5l3-5" />,
  loop: <path d="M2 5V4c0-.8.7-1.5 1.5-1.5h6M8 1l1.8 1.5L8 4M10 7v1c0 .8-.7 1.5-1.5 1.5h-6M4 8 2.2 9.5 4 11" />,
  gear: (
    <path d="M6 4.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6zM6 1v1.6M6 9.4V11M1 6h1.6M9.4 6H11M2.5 2.5l1.1 1.1M8.4 8.4l1.1 1.1M9.5 2.5 8.4 3.6M3.6 8.4 2.5 9.5" />
  ),
  tuner: <path d="M3.5 1v3.5a2.5 2.5 0 0 0 5 0V1M6 7v4.5" />,
  chevron: <path d="M3.5 5 6 7.5 8.5 5" />,
  check: <path d="M2.5 6.5 5 9l4.5-6" />,
  start: <path className="daw-icon__solid" d="M2 2.5h1.5v7H2zM10 2.5 4.5 6l5.5 3.5z" />,
  stop: <path className="daw-icon__solid" d="M2.5 2.5h7v7h-7z" />,
  play: <path className="daw-icon__solid" d="M3 2l7 4-7 4z" />,
  record: <circle className="daw-icon__solid" cx="6" cy="6" r="4" />,
  save: <path d="M2 2h6.5L10 3.5V10H2zM4 2v2.5h3.5V2M4 10V7h4v3" />,
  browser: <path d="M1.5 2h9v8h-9zM4.5 2v8M2.7 4.2h.6M2.7 6h.6" />,
  power: <path d="M6 1.5V6M3.5 3.3a3.8 3.8 0 1 0 5 0" />,
  plus: <path d="M6 2v8M2 6h8" />,
  close: <path d="M3 3l6 6M9 3l-6 6" />,
  more: <path className="daw-icon__solid" d="M1.5 5h2v2h-2zM5 5h2v2H5zM8.500 5h2v2h-2z" />,
  export: <path d="M6 2v6M3.5 4.5 6 2l2.5 2.5M2 9.5h8" />,
} as const;

export const Icon: React.FC<{ name: keyof typeof ICON_PATHS }> = ({ name }) => (
  <svg className="daw-icon" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
    {ICON_PATHS[name]}
  </svg>
);
