/**
 * Fader, pan and plugin-parameter slider. Moves through DOM refs while dragging and on
 * remote previews, never through React state (ADR 0007 §2.1, §2.2.2).
 */

import React, { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { PreviewTarget } from "../contracts";
import type { DawController } from "../state/dawStore";
import { clamp01, stepDragNorm, type TaperCurve } from "./tapers";

const KEY_STEP_NORM = 0.01;
const KEY_FINE_STEP_NORM = 0.001;
const FALLBACK_RANGE_PX = 100;

export interface FaderControlProps {
  controller: DawController;
  target: PreviewTarget;
  taper: TaperCurve;
  value: number;
  defaultValue: number;
  formatValue: (v: number) => string;
  orientation?: "horizontal" | "vertical";
  ariaLabel: string;
  disabled?: boolean;
  showReadout?: boolean;
  testId?: string;
  /** Non-null when this control has active automation points and Automation View is off. */
  automatedColor?: string | null;
}

export const FaderControl: React.FC<FaderControlProps> = ({
  controller,
  target,
  taper,
  value,
  defaultValue,
  formatValue,
  orientation = "horizontal",
  ariaLabel,
  disabled = false,
  showReadout = true,
  testId,
  automatedColor = null,
}) => {
  const sliderRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const readoutRef = useRef<HTMLSpanElement | null>(null);
  const uRef = useRef(taper.valueToU(value));
  const pointerRef = useRef<{ id: number; coord: number } | null>(null);
  const keyDragRef = useRef(false);
  const vertical = orientation === "vertical";

  const show = useCallback(
    (val: number, u: number) => {
      trackRef.current?.style.setProperty("--fader-pos", `${(u * 100).toFixed(2)}%`);
      const text = formatValue(val);
      if (readoutRef.current) readoutRef.current.textContent = text;
      sliderRef.current?.setAttribute("aria-valuenow", String(Number(val.toFixed(3))));
      sliderRef.current?.setAttribute("aria-valuetext", text);
    },
    [formatValue],
  );

  const isDragging = () => pointerRef.current !== null || keyDragRef.current;

  useLayoutEffect(() => {
    if (isDragging()) return;
    uRef.current = taper.valueToU(value);
    show(value, uRef.current);
  }, [value, taper, show]);

  useEffect(
    () =>
      controller.subscribePreviewTarget(target, (previewed) => {
        if (isDragging()) return;
        uRef.current = taper.valueToU(previewed);
        show(previewed, uRef.current);
      }),
    [controller, target, taper, show],
  );

  const moveTo = (u: number) => {
    uRef.current = u;
    const val = taper.uToValue(u);
    show(val, u);
    controller.updateParamDrag(target, val);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0 || isDragging()) return;
    e.stopPropagation();
    if (!controller.beginParamDrag(target)) return;
    pointerRef.current = { id: e.pointerId, coord: vertical ? e.clientY : e.clientX };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // The pointer is already gone.
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const pointer = pointerRef.current;
    if (!pointer || pointer.id !== e.pointerId) return;
    const coord = vertical ? e.clientY : e.clientX;
    const deltaPx = vertical ? pointer.coord - coord : coord - pointer.coord;
    pointer.coord = coord;
    if (deltaPx === 0) return;
    const rect = trackRef.current?.getBoundingClientRect();
    const rangePx = (vertical ? rect?.height : rect?.width) || FALLBACK_RANGE_PX;
    moveTo(stepDragNorm(uRef.current, deltaPx, rangePx, e.shiftKey));
  };

  const finish = () => {
    if (!isDragging()) return;
    pointerRef.current = null;
    keyDragRef.current = false;
    void controller.endParamDrag(target);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled || e.metaKey || e.ctrlKey || e.altKey || pointerRef.current) return;
    const step = e.shiftKey ? KEY_FINE_STEP_NORM : KEY_STEP_NORM;
    const next = {
      ArrowUp: uRef.current + step,
      ArrowRight: uRef.current + step,
      ArrowDown: uRef.current - step,
      ArrowLeft: uRef.current - step,
      Home: 0,
      End: 1,
    }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    if (!keyDragRef.current) {
      if (!controller.beginParamDrag(target)) return;
      keyDragRef.current = true;
    }
    moveTo(clamp01(next));
  };

  const resetToDefault = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (disabled || !controller.beginParamDrag(target)) return;
    moveTo(taper.valueToU(defaultValue));
    controller.updateParamDrag(target, defaultValue); // exact, whatever the taper rounds to
    show(defaultValue, uRef.current);
    void controller.endParamDrag(target);
  };

  return (
    <div className={`daw-fader-group daw-fader-group--${orientation}`} onClick={(e) => e.stopPropagation()}>
      {automatedColor && (
        <span
          className="daw-auto-dot"
          style={{ backgroundColor: automatedColor }}
          data-testid={testId ? `${testId}-auto-dot` : undefined}
          aria-hidden="true"
        />
      )}
      <div
        ref={sliderRef}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={ariaLabel}
        aria-orientation={orientation}
        aria-valuemin={taper.min}
        aria-valuemax={taper.max}
        aria-valuenow={Number(value.toFixed(3))}
        aria-valuetext={formatValue(value)}
        aria-disabled={disabled}
        data-testid={testId}
        className={`daw-fader daw-fader--${orientation} ${disabled ? "daw-fader--disabled" : ""}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finish}
        onPointerCancel={finish}
        onLostPointerCapture={finish}
        onDoubleClick={resetToDefault}
        onKeyDown={handleKeyDown}
        onKeyUp={() => keyDragRef.current && finish()}
        onBlur={() => keyDragRef.current && finish()}
      >
        <div ref={trackRef} className="daw-fader__track">
          <div className="daw-fader__fill" />
          <div className="daw-fader__thumb" />
        </div>
      </div>
      {showReadout && (
        <span ref={readoutRef} className="daw-fader__readout">
          {formatValue(value)}
        </span>
      )}
    </div>
  );
};

/** The value of a fader that is somewhere else, following its drags and previews. */
export const ParamReadout: React.FC<{
  controller: DawController;
  target: PreviewTarget;
  value: number;
  formatValue: (v: number) => string;
}> = ({ controller, target, value, formatValue }) => {
  const ref = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    if (ref.current) ref.current.textContent = formatValue(value);
  }, [value, formatValue]);
  useEffect(
    () =>
      controller.subscribePreviewTarget(target, (previewed) => {
        if (ref.current) ref.current.textContent = formatValue(previewed);
      }),
    [controller, target, formatValue],
  );
  return <span ref={ref} className="daw-fader__readout" />;
};
