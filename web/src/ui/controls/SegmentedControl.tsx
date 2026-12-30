import React from "react";
import type { ControlSize } from "./Button";

export interface Segment<T extends string | number> {
  value: T;
  label: React.ReactNode;
  /** The accessible name, when `label` is not a text. */
  ariaLabel?: string;
  tip?: string;
  testId?: string;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string | number> {
  label: string;
  segments: readonly Segment<T>[];
  /** Null when none is chosen, such as the tab of a closed dock. */
  value: T | null;
  /** Also called for the chosen one, which may close what it opened. */
  onChange(value: T): void;
  size?: ControlSize;
  disabled?: boolean;
  className?: string;
  testId?: string;
}

/** One of a few choices, all of them in view. */
export function SegmentedControl<T extends string | number>({
  label,
  segments,
  value,
  onChange,
  size = "md",
  disabled = false,
  className = "",
  testId,
}: SegmentedControlProps<T>): React.ReactElement {
  return (
    <div role="group" aria-label={label} className={`ctl-segments ctl--${size} ${className}`} data-testid={testId}>
      {segments.map((segment) => (
        <button
          key={segment.value}
          type="button"
          className="ctl ctl-segment"
          aria-label={segment.ariaLabel}
          aria-pressed={segment.value === value}
          data-tip={segment.tip}
          data-testid={segment.testId}
          disabled={disabled || segment.disabled}
          onClick={() => onChange(segment.value)}
        >
          {segment.label}
        </button>
      ))}
    </div>
  );
}
