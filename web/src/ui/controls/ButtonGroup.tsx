import React from "react";
import type { ControlSize } from "./Button";

export interface ButtonGroupProps {
  label: string;
  /** The same as that of the buttons in it. */
  size?: ControlSize;
  className?: string;
  testId?: string;
  children: React.ReactNode;
}

/** Buttons that are used together, in one shape. */
export const ButtonGroup: React.FC<ButtonGroupProps> = ({ label, size = "md", className = "", testId, children }) => (
  <div role="group" aria-label={label} className={`ctl-group ctl--${size} ${className}`} data-testid={testId}>
    {children}
  </div>
);
