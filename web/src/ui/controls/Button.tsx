/** Buttons in the three control heights: 20 px in a track or device, 24 in a panel, 28 in the top bar. */

import React from "react";

export type ControlSize = "sm" | "md" | "lg";

type NativeButtonProps = Omit<React.ComponentProps<"button">, "aria-pressed">;

export interface ButtonProps extends NativeButtonProps {
  size?: ControlSize;
  /** Set on a button that turns something on and off. On is a light fill, or `tone`. */
  on?: boolean;
  /** The color of on, where that has a meaning. */
  tone?: "record" | "solo" | "signal" | "agent" | "monitor";
  /** Shows `tone` in the icon while off too, as Record does. */
  toned?: boolean;
  /** No fill at rest. */
  quiet?: boolean;
  tip?: string;
  testId?: string;
}

export const Button: React.FC<ButtonProps> = ({
  size = "md",
  on,
  tone,
  toned = false,
  quiet = false,
  tip,
  testId,
  className = "",
  ...rest
}) => (
  <button
    type="button"
    {...rest}
    className={`ctl ctl-btn ctl--${size} ${quiet ? "ctl--quiet" : ""} ${className}`}
    data-tone={tone}
    data-toned={toned || undefined}
    data-tip={tip}
    data-testid={testId}
    aria-pressed={on}
  />
);

export interface IconButtonProps extends Omit<ButtonProps, "aria-label"> {
  /** The accessible name, and the tooltip unless `tip` is set. */
  label: string;
}

/** A square button with only an icon in it. */
export const IconButton: React.FC<IconButtonProps> = ({ label, tip = label, className = "", ...rest }) => (
  <Button {...rest} aria-label={label} tip={tip} className={`ctl-btn--icon ${className}`} />
);
