import { useEffect, useLayoutEffect, useRef } from "react";
import { EDGE_GAP_PX, placeNear } from "../controls";

/** Twelve options. */
const LIST_MAX_PX = 350;

export interface FloatingOptions {
  anchorRef: React.RefObject<HTMLElement | null>;
  onClose(): void;
  /** Which edges line up. */
  align?: "start" | "end";
  /** Above the anchor where there is room, instead of below. */
  above?: boolean;
  /** For lists: at least as wide as the anchor, no taller than the room beside it, gone on scroll. */
  list?: boolean;
}

/**
 * Keeps an open surface next to its anchor and inside the window, and closes it on a press
 * elsewhere. Returns the ref for the surface.
 */
export function useFloating({ anchorRef, onClose, align = "start", above = false, list = false }: FloatingOptions) {
  const ref = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  });

  useLayoutEffect(() => {
    const place = () => {
      const el = ref.current;
      const anchor = anchorRef.current?.getBoundingClientRect();
      if (!el || !anchor) return;
      if (list) {
        const roomPx = Math.max(anchor.top, window.innerHeight - anchor.bottom) - 2 * EDGE_GAP_PX;
        el.style.minWidth = `${anchor.width}px`;
        el.style.maxHeight = `${Math.min(roomPx, LIST_MAX_PX)}px`;
      }
      const left = align === "end" ? anchor.right - el.getBoundingClientRect().width : anchor.left;
      placeNear(el, { top: anchor.top, bottom: anchor.bottom, left }, above);
    };
    place();
    window.addEventListener("resize", place);
    // Its content may grow while it is open. A drag inside does not come here.
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    if (ref.current) observer?.observe(ref.current);
    return () => {
      window.removeEventListener("resize", place);
      observer?.disconnect();
    };
  }, [anchorRef, align, above, list]);

  useEffect(() => {
    const onOutside = (e: Event) => {
      if (!(e.target instanceof Node)) return;
      if (ref.current?.contains(e.target)) return;
      if (e.type === "pointerdown" && anchorRef.current?.contains(e.target)) return;
      onCloseRef.current();
    };
    document.addEventListener("pointerdown", onOutside, true);
    if (list) document.addEventListener("wheel", onOutside, { capture: true, passive: true });
    return () => {
      document.removeEventListener("pointerdown", onOutside, true);
      document.removeEventListener("wheel", onOutside, true);
    };
  }, [anchorRef, list]);

  return ref;
}
