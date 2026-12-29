/** Takes: recordings of the same part, stacked on one track. Derived from the clips, not stored. */

import type { ClipDto, EntityId, SongStateDto } from "../contracts";
import { clipEndSample, clipStartSample, type ClipTempo } from "./clips";

export interface TakeGroup {
  /** Oldest first; includes the clip itself. Never shorter than two. */
  readonly takes: readonly ClipDto[];
  /** 1-based position of the clip in `takes`. */
  readonly number: number;
}

const cache = new WeakMap<SongStateDto, ReadonlyMap<EntityId, TakeGroup>>();

/**
 * Clips on one track are takes of each other when they share at least half of the shorter one,
 * so that a short crossfade between neighbours does not count. Cached per song, because the
 * timeline reads it on every frame.
 */
export function takeGroups(
  song: SongStateDto,
  tempo: ClipTempo,
): ReadonlyMap<EntityId, TakeGroup> {
  const cached = cache.get(song);
  if (cached) return cached;

  const byTrack = new Map<EntityId, Array<{ clip: ClipDto; start: number; end: number }>>();
  for (const clip of Object.values(song.clips)) {
    if (clip.deleted) continue;
    const spans = byTrack.get(clip.track_id) ?? [];
    spans.push({ clip, start: clipStartSample(clip, tempo), end: clipEndSample(clip, tempo) });
    byTrack.set(clip.track_id, spans);
  }

  const mates = new Map<EntityId, ClipDto[]>();
  const link = (a: ClipDto, b: ClipDto) => mates.set(a.id, [...(mates.get(a.id) ?? [a]), b]);
  for (const spans of byTrack.values()) {
    spans.sort((a, b) => a.start - b.start);
    spans.forEach((a, i) => {
      for (let j = i + 1; j < spans.length && spans[j].start < a.end; j += 1) {
        const b = spans[j];
        const shared = Math.min(a.end, b.end) - b.start;
        if (shared * 2 < Math.min(a.end - a.start, b.end - b.start)) continue;
        link(a.clip, b.clip);
        link(b.clip, a.clip);
      }
    });
  }

  const groups = new Map<EntityId, TakeGroup>();
  for (const [id, clips] of mates) {
    // UUIDv7 ids sort by creation time.
    const takes = clips.sort((a, b) => (a.id < b.id ? -1 : 1));
    groups.set(id, { takes, number: takes.findIndex((c) => c.id === id) + 1 });
  }
  cache.set(song, groups);
  return groups;
}

/** `Take N`, one past the highest number on the track. */
export function nextTakeName(song: SongStateDto, trackId: EntityId): string {
  let highest = 0;
  for (const clip of Object.values(song.clips)) {
    if (clip.deleted || clip.track_id !== trackId) continue;
    const match = /^Take(?: (\d+))?$/.exec(clip.name);
    if (match) highest = Math.max(highest, Number(match[1] ?? 1));
  }
  return `Take ${highest + 1}`;
}
