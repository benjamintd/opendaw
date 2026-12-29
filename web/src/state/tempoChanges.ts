/** The tempo changes of a song as people see and edit them, cached per `SongStateDto` identity. */

import {
  DEFAULT_BPM_MILLI,
  MAX_BPM_MILLI,
  MAX_SONG_TICKS,
  MIN_BPM_MILLI,
  type AutomationCurve,
  type SongStateDto,
} from "../contracts";
import { TempoMap } from "./tempoMap";
import { memoBySong } from "./tracks";

export interface TempoChange {
  tick: number;
  bpmMilli: number;
  /** How the tempo moves to the next change. */
  curve: AutomationCurve;
}

/**
 * Ascending by tick, starting at 0. Unlike the segments of `TempoMap`, a ramp is one change, and a change to the tempo
 * that already holds is listed too, so that it can be seen and removed.
 */
export const tempoChanges = memoBySong((song): readonly TempoChange[] => {
  const byTick = new Map<number, { id: string; bpmMilli: number; curve: AutomationCurve }>();
  for (const { id, tick, bpm_milli, curve, deleted } of Object.values(song.tempo_events)) {
    if (deleted) continue;
    const other = byTick.get(tick);
    // The one `TempoMap` picks.
    if (!other || id > other.id) byTick.set(tick, { id, bpmMilli: bpm_milli, curve });
  }
  if (!byTick.has(0)) byTick.set(0, { id: "", bpmMilli: DEFAULT_BPM_MILLI, curve: "step" });
  return [...byTick].map(([tick, { bpmMilli, curve }]) => ({ tick, bpmMilli, curve })).sort((a, b) => a.tick - b.tick);
});

export const tempoMapOf = memoBySong((song) => TempoMap.fromEvents(Object.values(song.tempo_events)));

/** The change that sets the tempo at `tick`. */
export function tempoChangeAt(song: SongStateDto, tick: number): TempoChange {
  const changes = tempoChanges(song);
  let low = 0;
  let high = changes.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (changes[mid].tick <= tick) low = mid;
    else high = mid - 1;
  }
  return changes[low];
}

export const clampBpmMilli = (value: number): number =>
  Math.round(Math.min(MAX_BPM_MILLI, Math.max(MIN_BPM_MILLI, value)));

export const clampTempoTick = (tick: number): number => Math.round(Math.min(MAX_SONG_TICKS, Math.max(0, tick)));
