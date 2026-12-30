/**
 * Which automation lanes are open under each track (PRD 0012 §3.4). Only this user's view: never
 * replicated. Lanes are named by the key of what they automate (`previewTargetKey`).
 */

import type { EntityId, PluginDescriptorDto, PreviewTarget, SongStateDto } from "../contracts";
import { trackAutomationTargets, type AutomationLaneMeta } from "./automation";

export interface TrackLaneChoice {
  readonly open: boolean;
  /** Lanes that the user added, from the top. Automated parameters that are not here follow. */
  readonly added: readonly string[];
  /** Lanes that the user hid. Their points stay. */
  readonly hidden: ReadonlySet<string>;
}

export type LaneChoices = ReadonlyMap<EntityId, TrackLaneChoice>;

/** The lanes to show under each open track, from the top. Closed tracks have no entry. */
export type OpenLanes = ReadonlyMap<EntityId, readonly AutomationLaneMeta[]>;

const UNTOUCHED: TrackLaneChoice = { open: false, added: [], hidden: new Set() };

/** The track whose lanes a parameter belongs to; `null` once it is gone. */
export function automationTrackId(song: SongStateDto, target: PreviewTarget): EntityId | null {
  const trackId =
    target.kind === "route_gain"
      ? song.routes[target.routeId]?.src_track_id
      : target.kind === "plugin_param"
        ? song.plugins[target.pluginId]?.track_id
        : target.trackId;
  const track = trackId ? song.tracks[trackId] : undefined;
  return track && !track.deleted ? track.id : null;
}

/** Lanes whose parameter was deleted are left out, and come back with it. */
export function resolveOpenLanes(
  song: SongStateDto,
  choices: LaneChoices,
  descriptors: readonly PluginDescriptorDto[],
  automatedKeys: ReadonlySet<string>,
): OpenLanes {
  const open = new Map<EntityId, readonly AutomationLaneMeta[]>();
  for (const [trackId, { open: isOpen, added, hidden }] of choices) {
    if (!isOpen) continue;
    const targets = trackAutomationTargets(song, trackId, descriptors, automatedKeys);
    if (targets.length === 0) continue;
    const byKey = new Map(targets.map((t) => [t.key, t]));
    const lanes = added.flatMap((key) => byKey.get(key) ?? []);
    lanes.push(...targets.filter((t) => t.hasPoints && !added.includes(t.key) && !hidden.has(t.key)));
    if (lanes.length === 0) lanes.push(...targets.filter((t) => t.target.type === "track_gain"));
    open.set(trackId, lanes);
  }
  return open;
}

export function setLanesOpen(choices: LaneChoices, trackIds: Iterable<EntityId>, open: boolean): LaneChoices {
  const next = new Map(choices);
  for (const id of trackIds) next.set(id, { ...(next.get(id) ?? UNTOUCHED), open });
  return next;
}

/** Opens the track, with a lane for `key` under the ones that it shows now. */
export function addLane(
  choices: LaneChoices,
  trackId: EntityId,
  key: string,
  shown: readonly AutomationLaneMeta[],
): LaneChoices {
  const { added, hidden } = choices.get(trackId) ?? UNTOUCHED;
  // Those shown by default are kept as chosen now, so that they do not move or go away.
  const lanes = new Set([...added, ...shown.map((l) => l.key), key]);
  return new Map(choices).set(trackId, { open: true, added: [...lanes], hidden: without(hidden, key) });
}

/** Closes the track when its last lane goes; it then opens with the default lanes again. */
export function hideLane(
  choices: LaneChoices,
  trackId: EntityId,
  key: string,
  shown: readonly AutomationLaneMeta[],
): LaneChoices {
  const next = new Map(choices);
  if (shown.every((l) => l.key === key)) {
    next.delete(trackId);
    return next;
  }
  const { added, hidden } = choices.get(trackId) ?? UNTOUCHED;
  return next.set(trackId, {
    open: true,
    added: added.filter((k) => k !== key),
    hidden: new Set(hidden).add(key),
  });
}

/** Puts another parameter in the place of `key`. */
export function replaceLane(
  choices: LaneChoices,
  trackId: EntityId,
  key: string,
  nextKey: string,
  shown: readonly AutomationLaneMeta[],
): LaneChoices {
  const { hidden } = choices.get(trackId) ?? UNTOUCHED;
  const added = shown.map((l) => l.key).filter((k) => k !== nextKey).map((k) => (k === key ? nextKey : k));
  return new Map(choices).set(trackId, {
    open: true,
    added,
    hidden: without(new Set(hidden).add(key), nextKey),
  });
}

function without(keys: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(keys);
  next.delete(key);
  return next;
}
