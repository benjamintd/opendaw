import React, { useCallback, useRef } from "react";
import type { PreviewTarget } from "../../contracts";
import type { DawController } from "../../state/dawStore";
import { arcPath } from "../arc";
import { useControlMenu } from "../controlMenu";
import { EditableReadout } from "../FaderControl";
import { MidiBadge, useMidiMapControl } from "../MidiMappable";
import { formatPan, parsePan } from "../meters";
import { createPanTaper } from "../tapers";
import { DRAG_GUARD, useDragValue, useParamSink } from "../useDragValue";

const VIEW_PX = 24;
const CENTER_PX = VIEW_PX / 2;
const RADIUS_PX = 9.5;
const SWEEP_DEG = 270;
const DRAG_RANGE_PX = 120;
const PAN_TAPER = createPanTaper();
const TRACK_PATH = arcPath(CENTER_PX, CENTER_PX, RADIUS_PX, -SWEEP_DEG / 2, SWEEP_DEG / 2);

export interface PanKnobProps {
  controller: DawController;
  /** Has to keep its identity between renders, like that of `FaderControl`. */
  target: PreviewTarget;
  /** From -1, left, to 1, right. */
  value: number;
  label: string;
  /** Px of the knob: 22 in a track header, 28 in the mixer, 24 elsewhere. */
  sizePx?: 22 | 24 | 28;
  disabled?: boolean;
  /** `hover`: floats over the knob while that is pointed at, turned or in focus; the menu has "Set value…". */
  showReadout?: boolean | "hover";
  /** Set when this control has automation points. */
  automatedColor?: string | null;
  testId?: string;
}

/** Pan, as a small knob that fills from the center. Drag up or right for right. */
export const PanKnob: React.FC<PanKnobProps> = ({
  controller,
  target,
  value,
  label,
  sizePx = 24,
  disabled = false,
  showReadout = true,
  automatedColor = null,
  testId,
}) => {
  const fillRef = useRef<SVGPathElement | null>(null);
  const needleRef = useRef<SVGLineElement | null>(null);
  const readoutRef = useRef<HTMLSpanElement | null>(null);
  const startEditingRef = useRef<(() => void) | null>(null);
  const floats = showReadout === "hover";
  const onContextMenu = useControlMenu(
    controller,
    target,
    floats && !disabled ? () => startEditingRef.current?.() : undefined,
  );
  const midi = useMidiMapControl(controller, target);

  const paint = useCallback((u: number, text: string) => {
    const angleDeg = (u - 0.5) * SWEEP_DEG;
    fillRef.current?.setAttribute("d", arcPath(CENTER_PX, CENTER_PX, RADIUS_PX, 0, angleDeg));
    needleRef.current?.setAttribute("transform", `rotate(${angleDeg.toFixed(2)} ${CENTER_PX} ${CENTER_PX})`);
    if (readoutRef.current) readoutRef.current.textContent = text;
  }, []);

  const { sliderRef, latestValueRef, sliderProps, set } = useDragValue({
    taper: PAN_TAPER,
    value,
    defaultValue: 0,
    formatValue: formatPan,
    disabled,
    axis: "xy",
    range: DRAG_RANGE_PX,
    sink: useParamSink(controller, target),
    paint,
  });

  return (
    <div
      className={`ctl-pan ${midi.className}`}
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
        aria-label={label}
        data-testid={testId}
        className={`ctl-pan__dial ${disabled ? "ctl-pan__dial--disabled" : ""}`}
      >
        <svg width={sizePx} height={sizePx} viewBox={`0 0 ${VIEW_PX} ${VIEW_PX}`} aria-hidden="true">
          <path className="ctl-pan__track" d={TRACK_PATH} />
          <path ref={fillRef} className="ctl-pan__fill" />
          <line ref={needleRef} className="ctl-pan__needle" x1={CENTER_PX} y1={6} x2={CENTER_PX} y2={10.5} />
        </svg>
      </div>
      {showReadout && (
        <EditableReadout
          spanRef={readoutRef}
          valueRef={latestValueRef}
          formatValue={formatPan}
          parseValue={parsePan}
          min={PAN_TAPER.min}
          max={PAN_TAPER.max}
          disabled={disabled}
          ariaLabel={`${label} value`}
          className={`daw-fader__readout ctl-pan__readout ${floats ? "ctl-pan__readout--floating" : ""}`}
          editableClassName="daw-fader__readout--editable"
          inputClassName={`daw-readout-input ${floats ? "ctl-pan__readout--floating" : ""}`}
          startEditingRef={startEditingRef}
          testId={testId ? `${testId}-readout` : undefined}
          onCommit={set}
        />
      )}
    </div>
  );
};
