/**
 * Precision studio vector rotary encoder (FabFilter / Vital / Ableton style).
 *
 * Updates SVG arc, indicator rotation, and readout directly on DOM refs at 60 Hz
 * during drags, remote previews, and automation readback (zero React re-renders, ADR 0007 §2.1).
 * Exposes full `role="slider"` keyboard & assistive-tech semantics.
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { ParamDescriptorDto, PreviewTarget } from "../../contracts";
import type { DawController } from "../../state/dawStore";
import { arcPath } from "../arc";
import { useControlMenu } from "../controlMenu";
import { EditableReadout } from "../FaderControl";
import { MidiBadge, useMidiMapControl } from "../MidiMappable";
import { formatPan, formatParamValue, parsePan, parseParamValue } from "../meters";
import { clamp01, createParamTaper, stepDragNorm, type TaperCurve } from "../tapers";

const START_ANGLE_DEG = -135;
const SWEEP_DEG = 270;
const DRAG_RANGE_PX = 120;
const KEY_STEP_NORM = 0.02;
const KEY_FINE_STEP_NORM = 0.002;
const WHEEL_STEP_NORM = 0.015;
const WHEEL_END_MS = 200;

export interface KnobControlProps {
  controller: DawController;
  pluginId: string;
  param: ParamDescriptorDto;
  value: number;
  disabled: boolean;
  /** What stands above the knob (defaults to `param.name`). */
  shortLabel?: string;
  /** Bipolar arc radiating from center (e.g. EQ Gain, Filter Env, Tom Tune). */
  bipolar?: boolean;
  /** Track-accent dot color when automated. */
  automatedColor?: string | null;
  /** Optional inline LED switch placed next to the label (e.g. HPF On). */
  inlineToggle?: React.ReactNode;
  /** Optional custom value formatter (e.g. semitones). */
  formatValue?: (v: number) => string;
  /** Optional custom value parser for click-to-type readout editing. */
  parseValue?: (text: string) => number | null;
}

/** One size for all. */
const SIZE_PX = 36;
const CENTER_PX = SIZE_PX / 2;
const TRACK_RADIUS_PX = CENTER_PX - 2.5;
const TRACK_PATH = arcPath(CENTER_PX, CENTER_PX, TRACK_RADIUS_PX, START_ANGLE_DEG, START_ANGLE_DEG + SWEEP_DEG);

export const KnobControl: React.FC<KnobControlProps> = ({
  controller,
  pluginId,
  param,
  value,
  disabled,
  shortLabel,
  bipolar = param.min < 0 && param.max > 0,
  automatedColor = null,
  inlineToggle = null,
  formatValue,
  parseValue,
}) => {
  const taper: TaperCurve = useMemo(() => createParamTaper(param), [param]);
  const format = useMemo(
    () => formatValue ?? ((v: number) => formatParamValue(param.unit, v)),
    [formatValue, param.unit],
  );
  const effectiveParse = useMemo(() => {
    if (parseValue) return parseValue;
    if (formatValue === formatPan) return parsePan;
    if (param.unit === "bool" || param.unit === "enum") return undefined;
    return (text: string) => parseParamValue(param.unit, text, param.min);
  }, [parseValue, formatValue, param.unit, param.min]);
  const target: PreviewTarget = useMemo(
    () => ({ kind: "plugin_param" as const, pluginId, paramId: param.param_id }),
    [pluginId, param.param_id],
  );

  const onContextMenu = useControlMenu(controller, target);
  const midi = useMidiMapControl(controller, target);

  const sliderRef = useRef<HTMLDivElement | null>(null);
  const arcRef = useRef<SVGPathElement | null>(null);
  const pointerGroupRef = useRef<SVGGElement | null>(null);
  const readoutRef = useRef<HTMLSpanElement | null>(null);
  const latestValueRef = useRef(value);

  const uRef = useRef(taper.valueToU(value));
  const dragRef = useRef<{ id: number; y: number } | null>(null);
  const keyDragRef = useRef(false);
  const wheelActiveRef = useRef(false);
  const wheelTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const zeroU = useMemo(() => (bipolar ? taper.valueToU(0) : 0), [bipolar, taper]);

  const show = useCallback(
    (val: number, u: number) => {
      latestValueRef.current = val;
      const clampedU = clamp01(u);
      const angle = START_ANGLE_DEG + clampedU * SWEEP_DEG;
      const originAngle = START_ANGLE_DEG + zeroU * SWEEP_DEG;
      arcRef.current?.setAttribute("d", arcPath(CENTER_PX, CENTER_PX, TRACK_RADIUS_PX, originAngle, angle));
      pointerGroupRef.current?.setAttribute("transform", `rotate(${angle.toFixed(2)} ${CENTER_PX} ${CENTER_PX})`);
      const text = format(val);
      if (readoutRef.current) readoutRef.current.textContent = text;
      sliderRef.current?.setAttribute("aria-valuenow", String(Number(val.toFixed(3))));
      sliderRef.current?.setAttribute("aria-valuetext", text);
    },
    [zeroU, format],
  );

  const isInteracting = () => dragRef.current !== null || keyDragRef.current || wheelActiveRef.current;

  useLayoutEffect(() => {
    if (isInteracting()) return;
    uRef.current = taper.valueToU(value);
    show(value, uRef.current);
  }, [value, taper, show]);

  useEffect(
    () =>
      controller.subscribePreviewTarget(target, (previewed) => {
        if (dragRef.current !== null || keyDragRef.current) return;
        uRef.current = taper.valueToU(previewed);
        show(previewed, uRef.current);
      }),
    [controller, target, taper, show],
  );

  const finish = useCallback(() => {
    clearTimeout(wheelTimerRef.current);
    if (!dragRef.current && !keyDragRef.current && !wheelActiveRef.current) return;
    dragRef.current = null;
    keyDragRef.current = false;
    wheelActiveRef.current = false;
    sliderRef.current?.classList.remove("daw-knob__dial--active");
    void controller.endParamDrag(target);
  }, [controller, target]);

  useEffect(() => finish, [finish]);

  const moveTo = useCallback(
    (nextU: number) => {
      const clamped = clamp01(nextU);
      uRef.current = clamped;
      const val = taper.uToValue(clamped);
      show(val, clamped);
      controller.updateParamDrag(target, val);
    },
    [controller, target, taper, show],
  );

  // Non-passive wheel handler so scrolling over a knob adjusts value without scrolling the chain.
  const onWheelRef = useRef<(e: WheelEvent) => void>(() => {});
  useLayoutEffect(() => {
    onWheelRef.current = (e: WheelEvent) => {
      if (disabled || dragRef.current !== null) return;
      e.preventDefault();
      if (!wheelActiveRef.current) {
        if (!controller.beginParamDrag(target)) return;
        wheelActiveRef.current = true;
        sliderRef.current?.classList.add("daw-knob__dial--active");
      }
      const dir = e.deltaY < 0 ? 1 : -1;
      const step = WHEEL_STEP_NORM * (e.shiftKey ? 0.1 : 1);
      moveTo(uRef.current + dir * step);
      clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = setTimeout(finish, WHEEL_END_MS);
    };
  });

  useEffect(() => {
    const el = sliderRef.current;
    if (!el) return;
    const listener = (e: WheelEvent) => onWheelRef.current(e);
    el.addEventListener("wheel", listener, { passive: false });
    return () => el.removeEventListener("wheel", listener);
  }, []);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0 || dragRef.current !== null) return;
    e.stopPropagation();
    if (!controller.beginParamDrag(target)) return;
    dragRef.current = { id: e.pointerId, y: e.clientY };
    sliderRef.current?.classList.add("daw-knob__dial--active");
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Pointer already released.
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== e.pointerId) return;
    const dy = drag.y - e.clientY;
    drag.y = e.clientY;
    if (dy === 0) return;
    moveTo(stepDragNorm(uRef.current, dy, DRAG_RANGE_PX, e.shiftKey));
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled || e.metaKey || e.ctrlKey || e.altKey || dragRef.current !== null) return;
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

  const handleDoubleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (disabled || !controller.beginParamDrag(target)) return;
    const defU = taper.valueToU(param.default);
    uRef.current = defU;
    controller.updateParamDrag(target, param.default);
    show(param.default, defU);
    void controller.endParamDrag(target);
  };

  const commitTypedValue = useCallback(
    (nextVal: number) => {
      if (disabled || !controller.beginParamDrag(target)) return;
      const nextU = taper.valueToU(nextVal);
      uRef.current = nextU;
      controller.updateParamDrag(target, nextVal);
      show(nextVal, nextU);
      void controller.endParamDrag(target);
    },
    [disabled, controller, target, taper, show],
  );

  return (
    <div
      className={`daw-knob ${midi.className}`}
      {...midi.captureProps}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={onContextMenu}
    >
      <MidiBadge state={midi} />
      <div className="daw-knob__label-row">
        {automatedColor && <span className="daw-auto-dot" style={{ backgroundColor: automatedColor }} aria-hidden="true" />}
        <span className="daw-knob__label daw-ellipsis" data-tip={param.name}>
          {shortLabel ?? param.name}
        </span>
        {inlineToggle}
      </div>
      <div
        ref={sliderRef}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={param.name}
        aria-orientation="vertical"
        aria-valuemin={taper.min}
        aria-valuemax={taper.max}
        aria-valuenow={Number(value.toFixed(3))}
        aria-valuetext={format(value)}
        aria-disabled={disabled}
        className={`daw-knob__dial ${disabled ? "daw-knob__dial--disabled" : ""}`}
        data-tip={`${param.name} (Shift: fine · 2×click: reset)`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finish}
        onPointerCancel={finish}
        onLostPointerCapture={finish}
        onDoubleClick={handleDoubleClick}
        onKeyDown={handleKeyDown}
        onKeyUp={() => keyDragRef.current && finish()}
        onBlur={() => keyDragRef.current && finish()}
      >
        <svg width={SIZE_PX} height={SIZE_PX} viewBox={`0 0 ${SIZE_PX} ${SIZE_PX}`} aria-hidden="true">
          <path className="daw-knob__track" d={TRACK_PATH} />
          <path ref={arcRef} className="daw-knob__arc" d="" />
          <g ref={pointerGroupRef}>
            <line className="daw-knob__needle" x1={CENTER_PX} y1={CENTER_PX} x2={CENTER_PX} y2={CENTER_PX - TRACK_RADIUS_PX * 0.6} />
          </g>
        </svg>
      </div>
      <EditableReadout
        spanRef={readoutRef}
        valueRef={latestValueRef}
        formatValue={format}
        parseValue={effectiveParse}
        min={param.min}
        max={param.max}
        step={param.step}
        disabled={disabled}
        ariaLabel={`${param.name} value`}
        className="daw-knob__value daw-mono"
        editableClassName="daw-knob__value--editable"
        inputClassName="daw-knob__input"
        onCommit={commitTypedValue}
      />
    </div>
  );
};
