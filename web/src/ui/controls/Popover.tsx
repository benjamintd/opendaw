import React, { useEffect } from "react";
import { DRAG_GUARD } from "../useDragValue";
import { useFloating } from "./useFloating";

export interface PopoverProps {
  /** What it belongs to. A press there does not close it, so that the button can. */
  anchorRef: React.RefObject<HTMLElement | null>;
  onClose(): void;
  label: string;
  id?: string;
  align?: "start" | "end";
  above?: boolean;
  className?: string;
  testId?: string;
  children: React.ReactNode;
}

/** The surface of settings beside a button. Render it only while it is open. */
export const Popover: React.FC<PopoverProps> = ({
  anchorRef,
  onClose,
  label,
  id,
  align,
  above,
  className = "",
  testId,
  children,
}) => {
  const ref = useFloating({ anchorRef, onClose, align, above });

  useEffect(() => {
    // On the document, since a click leaves the focus outside. A list that is open inside takes its own Escape.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (ref.current?.contains(document.activeElement)) {
        anchorRef.current?.querySelector<HTMLElement>('[aria-expanded="true"]')?.focus();
      }
      onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [ref, anchorRef, onClose]);

  return (
    <div
      ref={ref}
      id={id}
      role="dialog"
      aria-label={label}
      className={`ctl-surface ctl-popover ${className}`}
      data-testid={testId}
      {...DRAG_GUARD}
      onClick={(e) => e.stopPropagation()}
    >
      {children}
    </div>
  );
};
