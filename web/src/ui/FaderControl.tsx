/**
 * Fader and plugin-parameter slider, with a value to type into (ADR 0007 §2.1, §2.2.2).
 * The gestures are in `useDragValue.ts`.
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PreviewTarget } from "../contracts";
import type { DawController } from "../state/dawStore";
import { useControlMenu } from "./controlMenu";
import { MidiBadge, useMidiMapControl } from "./MidiMappable";
import { formatDb, formatPan, parseDb, parsePan, parseParamValue } from "./meters";
import type { TaperCurve } from "./tapers";
import { DRAG_GUARD, useDragValue, useParamSink } from "./useDragValue";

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
  /** Gets a function that opens the input, for a menu item that does. */
  startEditingRef?: React.RefObject<(() => void) | null>;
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
  startEditingRef,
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

  const startEditing = () => {
    if (!editable) return;
    initialTextRef.current = formatValue(valueRef.current);
    doneRef.current = false;
    setEditing(true);
  };
  useLayoutEffect(() => {
    if (startEditingRef) startEditingRef.current = startEditing;
  });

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
      onClick={
        editable
          ? (e) => {
              e.stopPropagation();
              startEditing();
            }
          : undefined
      }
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
  /** The text beside the fader, where there is no room for that of `formatValue`. */
  formatReadout?: (v: number) => string;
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
  formatReadout = formatValue,
  parseValue,
  step = null,
  orientation = "horizontal",
  ariaLabel,
  disabled = false,
  showReadout = true,
  testId,
  automatedColor = null,
}) => {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const readoutRef = useRef<HTMLSpanElement | null>(null);
  const vertical = orientation === "vertical";
  const onContextMenu = useControlMenu(controller, target);
  const midi = useMidiMapControl(controller, target);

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

  const paint = useCallback(
    (u: number, _text: string, shown: number) => {
      trackRef.current?.style.setProperty("--fader-pos", `${(u * 100).toFixed(2)}%`);
      if (readoutRef.current) readoutRef.current.textContent = formatReadout(shown);
    },
    [formatReadout],
  );
  const { sliderRef, latestValueRef, sliderProps, set } = useDragValue({
    taper,
    value,
    defaultValue,
    formatValue,
    disabled,
    axis: vertical ? "y" : "x",
    range: trackRef,
    sink: useParamSink(controller, target),
    paint,
  });

  return (
    <div
      className={`daw-fader-group daw-fader-group--${orientation} ${midi.className}`}
      {...DRAG_GUARD}
      {...midi.captureProps}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={onContextMenu}
    >
      <MidiBadge state={midi} />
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
        {...sliderProps}
        aria-label={ariaLabel}
        aria-orientation={orientation}
        data-testid={testId}
        className={`daw-fader daw-fader--${orientation} ${disabled ? "daw-fader--disabled" : ""}`}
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
          formatValue={formatReadout}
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
          onCommit={set}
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
