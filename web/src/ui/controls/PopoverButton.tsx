import React, { useCallback, useId, useRef, useState } from "react";
import { Button, type ButtonProps } from "./Button";
import { Popover } from "./Popover";

export interface PopoverButtonProps extends Omit<ButtonProps, "onClick" | "on" | "aria-label"> {
  /** The accessible name of the button and of what it opens, and the tooltip unless `tip` is set. */
  label: string;
  /** What the button shows. */
  display: React.ReactNode;
  align?: "start" | "end";
  /** Opens above the button where there is room. */
  above?: boolean;
  children: React.ReactNode;
}

/** A button that opens settings or details next to it, such as a value that can be edited. */
export const PopoverButton: React.FC<PopoverButtonProps> = ({
  label,
  display,
  align,
  above,
  tip = label,
  children,
  ...button
}) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const popoverId = useId();
  const close = useCallback(() => setOpen(false), []);
  return (
    <div ref={rootRef} className="ctl-popover-root">
      <Button
        {...button}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        tip={tip}
        onClick={() => setOpen(!open)}
      >
        {display}
      </Button>
      {open && (
        <Popover anchorRef={rootRef} onClose={close} label={label} id={popoverId} align={align} above={above}>
          {children}
        </Popover>
      )}
    </div>
  );
};
