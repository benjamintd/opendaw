/**
 * Where every row of the timeline is. The canvas and the track headers both read this table, so
 * a new kind of row only has to be added here and drawn on each side.
 */

import type { EntityId, SongStateDto, TrackDto } from "../contracts";
import type { AutomationLaneMeta } from "../state/automation";
import type { OpenLanes } from "../state/automationLanes";
import type { ClipTempo } from "../state/clips";
import { takeStacks, type TakeLane, type TakeStack } from "../state/takes";
import { orderedTracks } from "../state/tracks";
import { LAYOUT } from "./tokens";

interface SubRowBase {
  /** Stable among the rows of a track. */
  readonly key: string;
  readonly track: TrackDto;
  readonly topPx: number;
  readonly heightPx: number;
}

export interface TakeRow extends SubRowBase {
  readonly kind: "take";
  /** 1-based number of the take. */
  readonly takeNumber: number;
}

export interface AutomationRow extends SubRowBase {
  readonly kind: "automation";
  readonly lane: AutomationLaneMeta;
}

/** A row under a track's own. */
export type SubRow = TakeRow | AutomationRow;

/** Positions are from the top of the first track, unscrolled. */
export interface TrackRow {
  readonly track: TrackDto;
  readonly index: number;
  readonly topPx: number;
  /** Of the row with the clips. */
  readonly heightPx: number;
  readonly subRows: readonly SubRow[];
  /** Below the last of its rows. */
  readonly bottomPx: number;
}

export interface RowLayout {
  readonly tracks: readonly TrackRow[];
  readonly heightPx: number;
}

export function layoutRows(
  song: SongStateDto,
  tempo: ClipTempo,
  opts: { laneHeightPx: number; takeLaneTrackIds: ReadonlySet<EntityId>; automationLanes: OpenLanes },
): RowLayout {
  let y = 0;
  const tracks = orderedTracks(song).map((track, index): TrackRow => {
    const topPx = y;
    y += opts.laneHeightPx;
    const takes = opts.takeLaneTrackIds.has(track.id)
      ? Math.max(0, ...takeStacks(song, tempo, track.id).map((s) => s.lanes.length))
      : 0;
    const subRows: SubRow[] = Array.from({ length: takes }, (_, i) => {
      const row = { kind: "take", key: `take-${i + 1}`, track, takeNumber: i + 1, topPx: y, heightPx: LAYOUT.takeLaneHeight } as const;
      y += row.heightPx;
      return row;
    });
    for (const lane of opts.automationLanes.get(track.id) ?? []) {
      subRows.push({ kind: "automation", key: lane.key, track, lane, topPx: y, heightPx: LAYOUT.automationLaneHeight });
      y += LAYOUT.automationLaneHeight;
    }
    return { track, index, topPx, heightPx: opts.laneHeightPx, subRows, bottomPx: y };
  });
  return { tracks, heightPx: y };
}

/** The track at `y`, and the row under it if that is what `y` is in. */
export function rowAt(rows: RowLayout, y: number): { row: TrackRow; subRow: SubRow | null } | null {
  if (y < 0) return null;
  const row = rows.tracks.find((t) => y < t.bottomPx);
  if (!row) return null;
  return { row, subRow: row.subRows.find((s) => y >= s.topPx && y < s.topPx + s.heightPx) ?? null };
}

/** The takes in a row: one for each stack that has so many. */
export function takesInRow(
  song: SongStateDto,
  tempo: ClipTempo,
  row: TakeRow,
): { stack: TakeStack; lane: TakeLane }[] {
  return takeStacks(song, tempo, row.track.id).flatMap((stack) => {
    const lane = stack.lanes[row.takeNumber - 1];
    return lane ? [{ stack, lane }] : [];
  });
}
