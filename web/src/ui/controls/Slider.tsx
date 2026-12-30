import React, { useCallback, useMemo, useRef } from "react";
import { createLinearTaper, type TaperCurve } from "../tapers";
import { DRAG_GUARD, useDragValue, type DragSink } from "../useDragValue";

export interface SliderProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  /** What a double click goes back to. */
  defaultValue: number;
  /** Each new value of a drag. Leave it out when only the last one counts: that costs no render. */
  onChange?(value: number): void;
  /** The value that a drag, a key or a reset ended on. */
  onCommit?(value: number): void;
  /** The slider was let go of, wherever that was: for what `onChange` started. */
  onEnd?(): void;
  formatValue?(value: number): string;
  /** Shows the value at the right, up to date during a drag. */
  showValue?: boolean;
  /** Another scale than a linear one. `min`, `max` and `step` are then not used. */
  taper?: TaperCurve;
  disabled?: boolean;
  className?: string;
  tip?: string;
  testId?: string;
}

/** A slider for a setting. Shared parameters use `FaderControl` or `PanKnob`, which look and move the same. */
export const Slider: React.FC<SliderProps> = ({
  label,
  value,
  min,
  max,
  step,
  defaultValue,
  onChange,
  onCommit,
  onEnd,
  formatValue = String,
  showValue = false,
  taper,
  disabled = false,
  className = "",
  tip,
  testId,
}) => {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const valueRef = useRef<HTMLSpanElement | null>(null);
  const curve = useMemo(() => taper ?? createLinearTaper(min, max, step), [taper, min, max, step]);
  const [first, last] = [formatValue(curve.min), formatValue(curve.max)];
  const widest = first.length > last.length ? first : last;
  const handlers = useRef({ value, onChange, onCommit, onEnd });
  handlers.current = { value, onChange, onCommit, onEnd };

  const sink = useMemo((): DragSink => {
    let started = 0;
    let last = 0;
    return {
      begin() {
        started = last = handlers.current.value;
        return true;
      },
      update(next) {
        if (next === last) return;
        last = next;
        handlers.current.onChange?.(next);
      },
      end() {
        if (last !== started) handlers.current.onCommit?.(last);
        handlers.current.onEnd?.();
      },
    };
  }, []);

  const paint = useCallback((u: number, text: string) => {
    trackRef.current?.style.setProperty("--fader-pos", `${(u * 100).toFixed(2)}%`);
    if (valueRef.current) valueRef.current.textContent = text;
  }, []);

  const { sliderRef, sliderProps } = useDragValue({
    taper: curve,
    value,
    defaultValue,
    formatValue,
    disabled,
    axis: "x",
    range: trackRef,
    jumpToPress: true,
    sink,
    paint,
  });

  return (
    <div className={`ctl-slider ${className}`} data-tip={tip} {...DRAG_GUARD}>
      <div
        ref={sliderRef}
        {...sliderProps}
        aria-label={label}
        aria-orientation="horizontal"
        data-testid={testId}
        className={`daw-fader daw-fader--horizontal ${disabled ? "daw-fader--disabled" : ""}`}
      >
        <div ref={trackRef} className="daw-fader__track">
          <div className="daw-fader__fill" />
          <div className="daw-fader__thumb" />
        </div>
      </div>
      {showValue && (
        <span className="ctl-slider__value" data-widest={widest} aria-hidden="true">
          <span ref={valueRef} />
        </span>
      )}
    </div>
  );
};
