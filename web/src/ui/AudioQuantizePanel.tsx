/** Settings of the audio quantize preview, next to its clip. */

import React, { useEffect, useLayoutEffect, useRef } from "react";
import { QUANTIZE_DEFAULTS, QUANTIZE_LIMITS, type AudioQuantizePreview, type AudioQuantizer, type AudioQuantizeSettings } from "../state/audioQuantize";
import { placeNear } from "./controls";
import { formatPercent } from "./meters";
import { isTextInputTarget } from "./shortcuts";
import type { TimelineLink } from "./timelineLink";
import { Slider } from "./controls/Slider";

const SLIDERS: ReadonlyArray<{ key: keyof AudioQuantizeSettings; label: string; format(value: number): string }> = [
  { key: "thresholdPct", label: "Threshold", format: formatPercent },
  { key: "strengthPct", label: "Strength", format: formatPercent },
  { key: "swingPct", label: "Swing", format: formatPercent },
  { key: "crossfadeMs", label: "Crossfade", format: (ms) => `${ms} ms` },
];

interface AudioQuantizePanelProps {
  quantizer: AudioQuantizer;
  preview: AudioQuantizePreview;
  timeline: TimelineLink;
  /** Where the clip is on screen now. */
  clipRect(): DOMRect | null;
}

export const AudioQuantizePanel: React.FC<AudioQuantizePanelProps> = ({ quantizer, preview, timeline, clipRect }) => {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const clipRectRef = useRef(clipRect);
  clipRectRef.current = clipRect;

  // The clip moves as the timeline scrolls and zooms.
  useLayoutEffect(() => {
    let last = "";
    const place = () => {
      const rect = clipRectRef.current();
      const key = rect && `${rect.x} ${rect.y} ${rect.height} ${window.innerWidth} ${window.innerHeight}`;
      if (!rect || !key || !panelRef.current || key === last) return;
      last = key;
      placeNear(panelRef.current, rect);
    };
    place();
    timeline.frameListeners.add(place);
    return () => void timeline.frameListeners.delete(place);
  }, [timeline]);

  // Before the app's own shortcuts: Enter would return to the start.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (isTextInputTarget(target) || target?.closest('[role="menu"]')) return;
      if (e.key === "Escape") quantizer.close();
      else if (e.key === "Enter" && !target?.closest("button")) void quantizer.apply();
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [quantizer]);

  const { onsets, cuts, problem, failed, percent } = preview;
  return (
    <div
      ref={panelRef}
      className="daw-popover__panel daw-quantize"
      role="dialog"
      aria-label="Quantize Audio"
      data-testid="audio-quantize"
    >
      {SLIDERS.map(({ key, label, format }) => (
        <div key={key} className="daw-row">
          <span className="daw-quantize__label">{label}</span>
          <Slider
            label={label}
            {...QUANTIZE_LIMITS[key]}
            step={1}
            defaultValue={QUANTIZE_DEFAULTS[key]}
            value={preview[key]}
            onChange={(value) => quantizer.set({ [key]: value })}
            formatValue={format}
            showValue
          />
        </div>
      ))}
      {problem ? (
        <div className="daw-quantize__problem" role="alert">
          {problem}
        </div>
      ) : (
        <div className="daw-mono daw-quantize__status" data-testid="audio-quantize-status">
          {onsets ? `${cuts.size} ${cuts.size === 1 ? "slice" : "slices"}` : `Analyzing ${formatPercent(percent)}`}
        </div>
      )}
      <div className="daw-row">
        <button type="button" className="daw-btn daw-btn--xs" onClick={() => quantizer.close()}>
          Cancel
        </button>
        {failed ? (
          <button type="button" className="daw-btn daw-btn--xs" onClick={() => quantizer.retry()}>
            Retry
          </button>
        ) : (
          <button
            type="button"
            className="daw-btn daw-btn--xs"
            disabled={!onsets || problem !== null}
            onClick={() => void quantizer.apply()}
          >
            Apply
          </button>
        )}
      </div>
    </div>
  );
};
