/** Derived song views, cached per `SongStateDto` identity because the 60 Hz loop reads them. */

import type { EntityId, SongStateDto, TrackDto } from "../contracts";
import { compareByRankAndId } from "./id";
import { computeTrackAudibility, type TrackAudibility } from "./sip";

export function memoBySong<T>(derive: (song: SongStateDto) => T): (song: SongStateDto) => T {
  const cache = new WeakMap<SongStateDto, T>();
  return (song) => {
    let value = cache.get(song);
    if (value === undefined) cache.set(song, (value = derive(song)));
    return value;
  };
}

/** Live tracks in display order, with Master last. */
export const orderedTracks = memoBySong((song): TrackDto[] => {
  const live = Object.values(song.tracks).filter((t) => !t.deleted);
  return [
    ...live.filter((t) => t.kind !== "master").sort(compareByRankAndId),
    ...live.filter((t) => t.kind === "master"),
  ];
});

export const trackAudibility: (song: SongStateDto) => TrackAudibility = memoBySong(computeTrackAudibility);

/** Tracks that `srcId` may feed: any other Bus, or Master. */
export function routeTargets(song: SongStateDto, srcId: EntityId): TrackDto[] {
  return orderedTracks(song).filter((t) => (t.kind === "bus" || t.kind === "master") && t.id !== srcId);
}
