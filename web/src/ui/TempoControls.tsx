/** Tempo and time signature pickers in the transport LCD. */

import React, { useEffect, useRef, useState } from "react";
import { MAX_BPM_MILLI, MIN_BPM_MILLI } from "../contracts";
import { MAX_TIME_SIG_NUM, TIME_SIG_DENS, type DawController, type DawUiSnapshot } from "../state/dawStore";
import { tempoChangeAt } from "../state/tempoChanges";
import { Popover } from "./controls";
import { isTempoLaneOpen } from "./tempoLane";

const TAP_RESET_MS = 2_000;
const MAX_TAPS = 8;
const COMMON_SIGNATURES: ReadonlyArray<[number, number]> = [
  [4, 4],
  [3, 4],
  [2, 4],
  [5, 4],
  [6, 8],
  [7, 8],
  [9, 8],
  [12, 8],
];

export interface TempoControlsProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
}

/** Mean tempo of a run of taps, or `null` until there are two. */
export function tappedBpmMilli(tapsMs: readonly number[]): number | null {
  if (tapsMs.length < 2) return null;
  const meanMs = (tapsMs[tapsMs.length - 1] - tapsMs[0]) / (tapsMs.length - 1);
  // Nobody taps a fraction of a BPM on purpose.
  return Math.min(MAX_BPM_MILLI, Math.max(MIN_BPM_MILLI, Math.round(60_000 / meanMs) * 1_000));
}

export const TempoPicker: React.FC<TempoControlsProps> = ({ controller, snapshot }) => {
  const { tick, bpmMilli } = tempoChangeAt(snapshot.song, snapshot.tempoTick);
  const text = (bpmMilli / 1000).toFixed(2);
  if (snapshot.role !== "editor") return <span className="daw-lcd__meta">{text}</span>;
  const laneOpen = isTempoLaneOpen(snapshot);
  return (
    <Popover label={text} tip="Tempo" className="daw-lcd__btn" testId="tempo-picker">
      <TempoEditor controller={controller} tick={tick} locked={snapshot.recordingPhase !== "idle"} />
      <button
        type="button"
        className={`daw-btn ${laneOpen ? "daw-btn--tab-active" : ""}`}
        aria-pressed={laneOpen}
        onClick={() => controller.setTempoLane(!laneOpen)}
      >
        Tempo lane
      </button>
    </Popover>
  );
};

/** Edits the change that set the tempo at the playhead, and stays on it while the song plays on. */
const TempoEditor: React.FC<{ controller: DawController; tick: number; locked: boolean }> = ({
  controller,
  tick: openedAtTick,
  locked,
}) => {
  const [tick] = useState(openedAtTick);
  const currentBpmMilli = () => tempoChangeAt(controller.getSnapshot().song, tick).bpmMilli;
  const bpmMilli = currentBpmMilli();
  const [draft, setDraft] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const tapsRef = useRef<number[]>([]);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const edit = (value: string | null) => {
    draftRef.current = value;
    setDraft(value);
  };
  const commit = () => {
    const value = draftRef.current;
    draftRef.current = null;
    if (value?.trim()) void controller.setTempoAt(tick, Number(value.replace(",", ".")) * 1000);
  };
  const nudge = (delta: number) => {
    commit();
    setDraft(null);
    void controller.setTempoAt(tick, currentBpmMilli() + delta);
  };

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
    // A press outside closes the popover before the field loses its focus.
    return commit;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const tap = (nowMs: number) => {
    const last = tapsRef.current[tapsRef.current.length - 1];
    const run = last !== undefined && nowMs - last < TAP_RESET_MS ? tapsRef.current : [];
    tapsRef.current = [...run, nowMs].slice(-MAX_TAPS);
    const tapped = tappedBpmMilli(tapsRef.current);
    if (tapped === null) return;
    edit(null);
    void controller.setTempoAt(tick, tapped);
  };

  return (
    <div className="daw-group">
      <button type="button" className="daw-btn daw-btn--icon" aria-label="Slower" disabled={locked} onClick={() => nudge(-1000)}>
        −
      </button>
      <input
        ref={inputRef}
        className="daw-input daw-mono daw-tempo-input"
        inputMode="decimal"
        aria-label="Tempo BPM"
        disabled={locked}
        value={draft ?? String(bpmMilli / 1000)}
        onChange={(e) => edit(e.target.value)}
        onBlur={() => {
          commit();
          setDraft(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") edit(null);
          if (e.key === "Enter") {
            commit();
            setDraft(null);
          }
          if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            nudge((e.key === "ArrowUp" ? 1000 : -1000) * (e.shiftKey ? 10 : 1));
          }
        }}
      />
      <button type="button" className="daw-btn daw-btn--icon" aria-label="Faster" disabled={locked} onClick={() => nudge(1000)}>
        +
      </button>
      <button
        type="button"
        className="daw-btn"
        data-tip="Tap tempo"
        disabled={locked}
        // On the press, not the release: that is when the beat is.
        onPointerDown={(e) => tap(e.timeStamp)}
        onKeyDown={(e) => {
          if ((e.key === " " || e.key === "Enter") && !e.repeat) tap(e.timeStamp);
        }}
      >
        Tap
      </button>
    </div>
  );
};

export const TimeSignaturePicker: React.FC<TempoControlsProps> = ({ controller, snapshot }) => {
  const { time_sig_num: num, time_sig_den: den } = snapshot.song.meta;
  const text = `${num}/${den}`;
  if (snapshot.role !== "editor") return <span className="daw-lcd__meta">{text}</span>;
  const locked = snapshot.recordingPhase !== "idle";
  return (
    <Popover label={text} tip="Time Signature" className="daw-lcd__btn" testId="time-signature-picker">
      <div className="daw-signatures">
        {COMMON_SIGNATURES.map(([n, d]) => (
          <button
            key={`${n}/${d}`}
            type="button"
            className={`daw-btn daw-mono ${n === num && d === den ? "daw-btn--tab-active" : ""}`}
            aria-pressed={n === num && d === den}
            disabled={locked}
            onClick={() => void controller.setTimeSignature(n, d)}
          >
            {n}/{d}
          </button>
        ))}
      </div>
      <div className="daw-group">
        <select
          className="daw-select daw-mono"
          aria-label="Beats per bar"
          value={num}
          disabled={locked}
          onChange={(e) => void controller.setTimeSignature(Number(e.target.value), den)}
        >
          {Array.from({ length: MAX_TIME_SIG_NUM }, (_, i) => (
            <option key={i}>{i + 1}</option>
          ))}
        </select>
        <span className="daw-secondary">/</span>
        <select
          className="daw-select daw-mono"
          aria-label="Beat unit"
          value={den}
          disabled={locked}
          onChange={(e) => void controller.setTimeSignature(num, Number(e.target.value))}
        >
          {TIME_SIG_DENS.map((d) => (
            <option key={d}>{d}</option>
          ))}
        </select>
      </div>
    </Popover>
  );
};
