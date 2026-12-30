/** The groove of a track in the piano roll, and the global amount in the top bar (PRD 0020 §2.6). */

import React, { useCallback, useMemo, useRef } from "react";
import type { TrackDto } from "../contracts";
import type { DawController, DawUiSnapshot } from "../state/dawStore";
import {
  DEFAULT_GROOVE_AMOUNT_PCT,
  MAX_GROOVE_AMOUNT_PCT,
  hasActiveGroove,
  poolGrooves,
  songGroove,
  trackGroove,
} from "../state/grooves";
import { Button } from "./controls/Button";
import { Select } from "./controls/Select";
import { formatPercent } from "./meters";
import { createLinearTaper } from "./tapers";
import { DRAG_GUARD, useDragValue, type DragSink } from "./useDragValue";
import "./grooves.css";

interface GrooveControlProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
}

export const TrackGrooveTool: React.FC<GrooveControlProps & { track: TrackDto }> = ({ controller, snapshot, track }) => {
  const { grooves } = controller;
  const { song } = snapshot;
  const isEditor = snapshot.role === "editor";
  const { groove_mode: mode } = track;
  return (
    <div className="daw-notes__tool">
      <div className="daw-track-groove__head">
        <span>Groove</span>
        <Button
          size="sm"
          tip="Write the groove into the notes"
          aria-label="Commit groove"
          disabled={!isEditor || trackGroove(song, track) === null}
          onClick={() => void grooves.commitTrack(track.id)}
        >
          Commit
        </Button>
      </div>
      <Select
        size="lg"
        className="daw-track-groove"
        label={`${track.name} groove`}
        options={[
          { value: "inherit", label: `Inherit (${songGroove(song)?.name ?? "None"})` },
          { value: "none", label: "None" },
          ...poolGrooves(song).map(({ id, name }) => ({ value: id, label: name })),
        ]}
        value={mode.type === "custom" ? mode.value : mode.type}
        placeholder="Deleted groove"
        disabled={!isEditor}
        testId="track-groove"
        onChange={(value) =>
          void grooves.setTrackMode(
            track.id,
            value === "inherit" || value === "none" ? { type: value } : { type: "custom", value },
          )
        }
      />
    </div>
  );
};

const AMOUNT_TAPER = createLinearTaper(0, MAX_GROOVE_AMOUNT_PCT, 1);
const AMOUNT_RANGE_PX = 260;

/** Drag it to turn the groove of the whole song down to straight, or up. */
export const GrooveAmount: React.FC<GrooveControlProps> = (props) =>
  hasActiveGroove(props.snapshot.song) ? <GrooveAmountReadout {...props} /> : null;

const GrooveAmountReadout: React.FC<GrooveControlProps> = ({ controller, snapshot }) => {
  const textRef = useRef<HTMLSpanElement | null>(null);
  const disabled = snapshot.role !== "editor";
  const sink = useMemo(
    (): DragSink => ({
      begin: () => true,
      update: (percent) => controller.grooves.dragAmount(percent),
      end: () => void controller.grooves.release(),
    }),
    [controller],
  );
  const paint = useCallback((_u: number, text: string) => {
    if (textRef.current) textRef.current.textContent = text;
  }, []);
  const { sliderRef, sliderProps } = useDragValue({
    taper: AMOUNT_TAPER,
    value: snapshot.song.meta.groove_amount_bp / 100,
    defaultValue: DEFAULT_GROOVE_AMOUNT_PCT,
    formatValue: formatPercent,
    disabled,
    axis: "xy",
    range: AMOUNT_RANGE_PX,
    sink,
    paint,
  });
  return (
    <div {...DRAG_GUARD}>
      <div
        ref={sliderRef}
        {...sliderProps}
        className={`daw-groove-amount ${disabled ? "daw-groove-amount--disabled" : ""}`}
        aria-label="Global groove"
        data-tip="Global Groove"
        data-testid="groove-amount"
      >
        <span className="daw-groove-amount__name">Grv</span>
        <span ref={textRef} className="daw-groove-amount__value" />
      </div>
    </div>
  );
};
