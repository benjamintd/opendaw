/**
 * Fader, pan and plugin-parameter slider. Moves through DOM refs while dragging and on
 * remote previews, never through React state (ADR 0007 §2.1, §2.2.2).
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PreviewTarget } from "../contracts";
import type { DawController } from "../state/dawStore";
import { useControlMenu } from "./controlMenu";
import { formatDb, formatPan, parseDb, parsePan, parseParamValue } from "./meters";
import { clamp01, stepDragNorm, type TaperCurve } from "./tapers";

const KEY_STEP_NORM = 0.01;
const KEY_FINE_STEP_NORM = 0.001;
const FALLBACK_RANGE_PX = 100;

export interface EditableReadoutProps {
  spanRef: React.RefObject<HTMLSpanElement | null>;
  valueRef: React.RefObject<number>;
  formatValue: (v: number) => string;
  parseValue?: (text: string) => number | null;
  min: number;
  max: number;
  step?: number | null;
  disabled?: boolean;
  ariaLabel: string;
  className: string;
  editableClassName: string;
  inputClassName: string;
  testId?: string;
  onCommit: (nextValue: number) => void;
}

/**
 * Plain `<span>` updated via ref at 60 Hz (zero React re-renders during drags/previews/automation)
 * that turns into an inline `<input>` only when clicked.
 */
export const EditableReadout: React.FC<EditableReadoutProps> = ({
  spanRef,
  valueRef,
  formatValue,
  parseValue,
  min,
  max,
  step = null,
  disabled = false,
  ariaLabel,
  className,
  editableClassName,
  inputClassName,
  testId,
  onCommit,
}) => {
  const [editing, setEditing] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const initialTextRef = useRef("");
  const doneRef = useRef(false);
  const editable = !disabled && parseValue !== undefined;

  useEffect(() => {
    if (disabled && editing) setEditing(false);
  }, [disabled, editing]);

  useEffect(() => {
    if (!editing) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editing]);

  useLayoutEffect(() => {
    if (!editing && spanRef.current) {
      spanRef.current.textContent = formatValue(valueRef.current);
    }
  }, [editing, spanRef, valueRef, formatValue]);

  const startEditing = (e: React.MouseEvent<HTMLSpanElement>) => {
    e.stopPropagation();
    if (!editable) return;
    initialTextRef.current = formatValue(valueRef.current);
    doneRef.current = false;
    setEditing(true);
  };

  const finish = (commit: boolean) => {
    if (doneRef.current) return;
    doneRef.current = true;
    const raw = inputRef.current?.value ?? "";
    setEditing(false);
    if (!commit || !parseValue || disabled) return;
    if (raw.trim() === initialTextRef.current.trim()) return;
    const parsed = parseValue(raw);
    if (parsed === null || !Number.isFinite(parsed)) return;
    let clamped = Math.min(max, Math.max(min, parsed));
    if (step !== null && step > 0) {
      clamped = Math.min(max, Math.max(min, min + Math.round((clamped - min) / step) * step));
    }
    const normalized = Object.is(clamped, -0) ? 0 : clamped;
    if (normalized === valueRef.current) return;
    onCommit(normalized);
  };

  if (editing && editable) {
    return (
      <input
        ref={inputRef}
        type="text"
        className={inputClassName}
        aria-label={ariaLabel}
        data-testid={testId ? `${testId}-input` : undefined}
        defaultValue={initialTextRef.current}
        spellCheck={false}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onDragStart={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onBlur={() => finish(true)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") {
            e.preventDefault();
            finish(true);
          } else if (e.key === "Escape") {
            e.preventDefault();
            finish(false);
          }
        }}
        onKeyUp={(e) => e.stopPropagation()}
      />
    );
  }

  return (
    <span
      ref={spanRef}
      className={editable ? `${className} ${editableClassName}` : className}
      data-testid={testId}
      onClick={editable ? startEditing : undefined}
      onPointerDown={editable ? (e) => e.stopPropagation() : undefined}
      onMouseDown={editable ? (e) => e.stopPropagation() : undefined}
      onDoubleClick={editable ? (e) => e.stopPropagation() : undefined}
      onDragStart={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {formatValue(valueRef.current)}
    </span>
  );
};

export interface FaderControlProps {
  controller: DawController;
  target: PreviewTarget;
  taper: TaperCurve;
  value: number;
  defaultValue: number;
  formatValue: (v: number) => string;
  parseValue?: (text: string) => number | null;
  step?: number | null;
  orientation?: "horizontal" | "vertical";
  ariaLabel: string;
  disabled?: boolean;
  showReadout?: boolean;
  testId?: string;
  /** Set when this control has automation points. */
  automatedColor?: string | null;
}

export const FaderControl: React.FC<FaderControlProps> = ({
  controller,
  target,
  taper,
  value,
  defaultValue,
  formatValue,
  parseValue,
  step = null,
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
  const latestValueRef = useRef(value);
  const uRef = useRef(taper.valueToU(value));
  const pointerRef = useRef<{ id: number; coord: number } | null>(null);
  const keyDragRef = useRef(false);
  const vertical = orientation === "vertical";
  const onContextMenu = useControlMenu(controller, target);

  const effectiveParse = useMemo(() => {
    if (parseValue) return parseValue;
    if (formatValue === formatPan || target.kind === "track_pan") return parsePan;
    if (
      formatValue === formatDb ||
      target.kind === "track_gain" ||
      target.kind === "route_gain" ||
      taper.kind === "studio_fader"
    ) {
      return (text: string) => parseDb(text, taper.min);
    }
    if (taper.kind === "bool") return undefined;
    return (text: string) => parseParamValue("linear", text, taper.min);
  }, [parseValue, formatValue, target.kind, taper.kind, taper.min]);

  const show = useCallback(
    (val: number, u: number) => {
      latestValueRef.current = val;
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

  const commitTypedValue = useCallback(
    (nextVal: number) => {
      if (disabled || !controller.beginParamDrag(target)) return;
      uRef.current = taper.valueToU(nextVal);
      controller.updateParamDrag(target, nextVal);
      show(nextVal, uRef.current);
      void controller.endParamDrag(target);
    },
    [disabled, controller, target, taper, show],
  );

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
    const stepNorm = e.shiftKey ? KEY_FINE_STEP_NORM : KEY_STEP_NORM;
    const next = {
      ArrowUp: uRef.current + stepNorm,
      ArrowRight: uRef.current + stepNorm,
      ArrowDown: uRef.current - stepNorm,
      ArrowLeft: uRef.current - stepNorm,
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
    <div
      className={`daw-fader-group daw-fader-group--${orientation}`}
      draggable
      onDragStart={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={onContextMenu}
    >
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
        <EditableReadout
          spanRef={readoutRef}
          valueRef={latestValueRef}
          formatValue={formatValue}
          parseValue={effectiveParse}
          min={taper.min}
          max={taper.max}
          step={step}
          disabled={disabled}
          ariaLabel={`${ariaLabel} value`}
          className="daw-fader__readout"
          editableClassName="daw-fader__readout--editable"
          inputClassName="daw-readout-input"
          testId={testId ? `${testId}-readout` : undefined}
          onCommit={commitTypedValue}
        />
      )}
    </div>
  );
};

export interface ParamReadoutProps {
  controller: DawController;
  target: PreviewTarget;
  value: number;
  formatValue: (v: number) => string;
  parseValue?: (text: string) => number | null;
  min?: number;
  max?: number;
  step?: number | null;
  disabled?: boolean;
  ariaLabel?: string;
  testId?: string;
}

/** The value of a fader that is somewhere else, following its drags and previews. */
export const ParamReadout: React.FC<ParamReadoutProps> = ({
  controller,
  target,
  value,
  formatValue,
  parseValue,
  min,
  max,
  step = null,
  disabled = false,
  ariaLabel = "Parameter value",
  testId,
}) => {
  const ref = useRef<HTMLSpanElement | null>(null);
  const valueRef = useRef(value);

  useLayoutEffect(() => {
    valueRef.current = value;
    if (ref.current) ref.current.textContent = formatValue(value);
  }, [value, formatValue]);

  useEffect(
    () =>
      controller.subscribePreviewTarget(target, (previewed) => {
        valueRef.current = previewed;
        if (ref.current) ref.current.textContent = formatValue(previewed);
      }),
    [controller, target, formatValue],
  );

  const commitTypedValue = useCallback(
    (nextVal: number) => {
      if (disabled || !controller.beginParamDrag(target)) return;
      valueRef.current = nextVal;
      controller.updateParamDrag(target, nextVal);
      void controller.endParamDrag(target);
    },
    [disabled, controller, target],
  );

  const canEdit = !disabled && parseValue !== undefined && min !== undefined && max !== undefined;
  return (
    <EditableReadout
      spanRef={ref}
      valueRef={valueRef}
      formatValue={formatValue}
      parseValue={canEdit ? parseValue : undefined}
      min={min ?? 0}
      max={max ?? 0}
      step={step}
      disabled={!canEdit}
      ariaLabel={ariaLabel}
      className="daw-fader__readout"
      editableClassName="daw-fader__readout--editable"
      inputClassName="daw-readout-input"
      testId={testId}
      onCommit={commitTypedValue}
    />
  );
};
