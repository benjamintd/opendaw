import React, { useCallback, useId, useRef, useState } from "react";
import { Icon } from "../controls";
import { Button, type ButtonProps } from "./Button";
import { Popover } from "./Popover";

export interface SplitButtonProps extends ButtonProps {
  /** Name and tooltip of the arrow, such as "Metronome Gain". */
  menuLabel: string;
  menuTestId?: string;
  /** What the arrow opens: rows of settings, or a function that gets a way to close it. */
  menu: React.ReactNode | ((close: () => void) => React.ReactNode);
}

/** A button joined with an arrow that opens its settings. */
export const SplitButton: React.FC<SplitButtonProps> = ({ menuLabel, menuTestId, menu, ...button }) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const popoverId = useId();
  const close = useCallback(() => setOpen(false), []);
  const { size = "md" } = button;
  return (
    <div ref={rootRef} className={`ctl-group ctl-split ctl--${size}`}>
      <Button {...button} />
      <Button
        size={size}
        className="ctl-split__arrow"
        aria-label={menuLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        tip={menuLabel}
        testId={menuTestId}
        onClick={() => setOpen(!open)}
      >
        <Icon name="chevron" />
      </Button>
      {open && (
        <Popover anchorRef={rootRef} onClose={close} label={menuLabel} id={popoverId} align="end">
          {typeof menu === "function" ? menu(close) : menu}
        </Popover>
      )}
    </div>
  );
};
