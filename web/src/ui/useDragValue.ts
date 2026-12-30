/**
 * The gestures of every slider, fader and pan knob: drag, Shift for fine steps, arrow keys, and
 * double-click to reset. The value moves through DOM refs, never through React state
 * (ADR 0007 §2.1), and the layout is read once, on the press.
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { PreviewTarget } from "../contracts";
import type { DawController } from "../state/dawStore";
import { clamp01, stepDragNorm, type TaperCurve } from "./tapers";

const KEY_STEP_NORM = 0.01;
const KEY_FINE_STEP_NORM = 0.001;
const PAGE_STEPS = 10;
const FALLBACK_RANGE_PX = 100;
const THUMB_REACH_PX = 8;

/** Where a moved value goes. */
export interface DragSink {
  /** False when the value may not be moved now. */
  begin(): boolean;
  update(value: number): void;
  end(): void;
  /** Values that come from elsewhere, such as automation. */
  subscribe?(onValue: (value: number) => void): () => void;
}

export interface DragValueOptions {
  taper: TaperCurve;
  value: number;
  defaultValue: number;
  formatValue(value: number): string;
  disabled: boolean;
  /** `xy` adds both directions up, for round controls. */
  axis: "x" | "y" | "xy";
  /** Px of a full sweep, or the element that is as long as one. */
  range: number | React.RefObject<HTMLElement | null>;
  /** A press beside the thumb moves the value there. Needs an element as `range` and the `x` axis. */
  jumpToPress?: boolean;
  sink: DragSink;
  /** Draws position `u` in [0, 1]. Has to be stable, as it runs again when it changes. */
  paint(u: number, text: string, value: number): void;
}

export interface DragValue {
  sliderRef: React.RefObject<HTMLDivElement | null>;
  /** The value on screen, which is ahead of `value` during a drag. */
  latestValueRef: React.RefObject<number>;
  /** Everything the `role="slider"` element needs but its name. */
  sliderProps: React.HTMLAttributes<HTMLDivElement>;
  /** Sets and commits a value, as a reset or a typed value does. */
  set(value: number): void;
}

/** Drags of a shared parameter: previewed to everyone, then committed as one change. */
export function useParamSink(controller: DawController, target: PreviewTarget): DragSink {
  return useMemo(
    () => ({
      begin: () => controller.beginParamDrag(target),
      update: (value) => controller.updateParamDrag(target, value),
      end: () => void controller.endParamDrag(target),
      subscribe: (onValue) => controller.subscribePreviewTarget(target, onValue),
    }),
    [controller, target],
  );
}

export function useDragValue(options: DragValueOptions): DragValue {
  const { taper, value, defaultValue, formatValue, disabled, axis, range, jumpToPress = false, sink, paint } = options;
  const sliderRef = useRef<HTMLDivElement | null>(null);
  const latestValueRef = useRef(value);
  const uRef = useRef(taper.valueToU(value));
  const pointerRef = useRef<{ id: number; x: number; y: number; rangePx: number } | null>(null);
  const keyDragRef = useRef(false);

  const show = useCallback(
    (val: number) => {
      latestValueRef.current = val;
      const text = formatValue(val);
      paint(taper.valueToU(val), text, val);
      sliderRef.current?.setAttribute("aria-valuenow", String(Number(val.toFixed(3))));
      sliderRef.current?.setAttribute("aria-valuetext", text);
    },
    [formatValue, paint, taper],
  );

  const isDragging = () => pointerRef.current !== null || keyDragRef.current;

  useLayoutEffect(() => {
    if (isDragging()) return;
    uRef.current = taper.valueToU(value);
    show(value);
  }, [value, taper, show]);

  useEffect(
    () =>
      sink.subscribe?.((previewed) => {
        if (isDragging()) return;
        uRef.current = taper.valueToU(previewed);
        show(previewed);
      }),
    [sink, taper, show],
  );

  const moveTo = (u: number) => {
    uRef.current = u;
    const val = taper.uToValue(u);
    show(val);
    sink.update(val);
  };

  const set = useCallback(
    (next: number) => {
      if (disabled || !sink.begin()) return;
      uRef.current = taper.valueToU(next);
      show(next);
      sink.update(next); // exact, whatever the taper rounds to
      sink.end();
    },
    [disabled, sink, taper, show],
  );

  const finish = useCallback(() => {
    if (!isDragging()) return;
    pointerRef.current = null;
    keyDragRef.current = false;
    uRef.current = taper.valueToU(latestValueRef.current);
    sink.end();
  }, [sink, taper]);

  // A control that goes away in the middle of a drag must not leave it open.
  const finishRef = useRef(finish);
  useLayoutEffect(() => {
    finishRef.current = finish;
  });
  useEffect(() => () => finishRef.current(), []);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0 || isDragging()) return;
    e.stopPropagation();
    if (!sink.begin()) return;
    const rect = typeof range === "number" ? null : range.current?.getBoundingClientRect();
    const measuredPx = typeof range === "number" ? range : axis === "y" ? rect?.height : rect?.width;
    const rangePx = measuredPx || FALLBACK_RANGE_PX;
    pointerRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY, rangePx };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // The pointer is already gone.
    }
    if (!jumpToPress || !rect?.width) return;
    const pressedPx = e.clientX - rect.left;
    if (Math.abs(pressedPx - uRef.current * rangePx) > THUMB_REACH_PX) moveTo(clamp01(pressedPx / rangePx));
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const pointer = pointerRef.current;
    if (!pointer || pointer.id !== e.pointerId) return;
    const deltaPx = (axis === "y" ? 0 : e.clientX - pointer.x) + (axis === "x" ? 0 : pointer.y - e.clientY);
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    if (deltaPx !== 0) moveTo(stepDragNorm(uRef.current, deltaPx, pointer.rangePx, e.shiftKey));
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled || e.metaKey || e.ctrlKey || e.altKey || pointerRef.current) return;
    // A key press always reaches the next step of a stepped value.
    const step = Math.max(e.shiftKey ? KEY_FINE_STEP_NORM : KEY_STEP_NORM, taper.stepU ?? 0);
    const u = uRef.current;
    const next = {
      ArrowUp: u + step,
      ArrowRight: u + step,
      ArrowDown: u - step,
      ArrowLeft: u - step,
      PageUp: u + step * PAGE_STEPS,
      PageDown: u - step * PAGE_STEPS,
      Home: 0,
      End: 1,
    }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    if (!keyDragRef.current) {
      if (!sink.begin()) return;
      keyDragRef.current = true;
    }
    moveTo(clamp01(next));
  };

  const finishKeys = () => {
    if (keyDragRef.current) finish();
  };

  return {
    sliderRef,
    latestValueRef,
    set,
    sliderProps: {
      role: "slider",
      tabIndex: disabled ? -1 : 0,
      "aria-valuemin": taper.min,
      "aria-valuemax": taper.max,
      "aria-valuenow": Number(value.toFixed(3)),
      "aria-valuetext": formatValue(value),
      "aria-disabled": disabled,
      onPointerDown,
      onPointerMove,
      onPointerUp: finish,
      onPointerCancel: finish,
      onLostPointerCapture: finish,
      onDoubleClick: (e) => {
        e.stopPropagation();
        set(defaultValue);
      },
      onKeyDown,
      onKeyUp: finishKeys,
      onBlur: finishKeys,
    },
  };
}

/** For the element around a control: what holds it, such as a track header, may be draggable itself. */
export const DRAG_GUARD = {
  draggable: true,
  onDragStart: (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  },
} as const;
