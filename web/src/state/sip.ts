/**
 * Solo-in-Place (SIP) audibility truth table and fade clamping (ADR 0001 §2.5.B).
 */

import type { EntityId, SongStateDto } from "../contracts";

export interface TrackAudibility {
  readonly anySoloActive: boolean;
  readonly audibleByTrackId: ReadonlyMap<EntityId, boolean>;
  readonly soloDimmedByTrackId: ReadonlyMap<EntityId, boolean>;
}

/**
 * Exact ADR 0001 §2.5.B.2 SIP & Mute truth table.
 * - Master.solo is ignored; Master.mute silences master.
 * - If no active non-master track has solo == true: audible iff !track.mute.
 * - If >= 1 active non-master track has solo == true:
 *   solo-active = soloed track OR ancestor routing into a soloed bus OR descendant bus/master
 *   receiving from a soloed track (via valid main output or active unmuted send).
 *   On soloed track itself, solo overrides mute; on non-soloed ancestor/descendant, mute silences.
 */
export function computeTrackAudibility(state: SongStateDto): TrackAudibility {
  const activeTracks = Object.values(state.tracks).filter((t) => !t.deleted);
  const trackMap = new Map(activeTracks.map((t) => [t.id, t]));

  const soloedIds = new Set<EntityId>();
  for (const t of activeTracks) {
    if (t.kind !== "master" && t.solo) {
      soloedIds.add(t.id);
    }
  }

  const audibleByTrackId = new Map<EntityId, boolean>();
  const soloDimmedByTrackId = new Map<EntityId, boolean>();

  if (soloedIds.size === 0) {
    for (const t of activeTracks) {
      audibleByTrackId.set(t.id, !t.mute);
      soloDimmedByTrackId.set(t.id, false);
    }
    return { anySoloActive: false, audibleByTrackId, soloDimmedByTrackId };
  }

  // Build adjacency lists (src -> dsts, dst -> srcs) from valid main outputs and active sends
  const downstream = new Map<EntityId, Set<EntityId>>();
  const upstream = new Map<EntityId, Set<EntityId>>();
  const addEdge = (src: EntityId, dst: EntityId) => {
    const dstTrack = trackMap.get(dst);
    if (!dstTrack || (dstTrack.kind !== "bus" && dstTrack.kind !== "master")) return;
    if (src === dst) return;
    let ds = downstream.get(src);
    if (!ds) {
      ds = new Set();
      downstream.set(src, ds);
    }
    ds.add(dst);
    let us = upstream.get(dst);
    if (!us) {
      us = new Set();
      upstream.set(dst, us);
    }
    us.add(src);
  };

  for (const t of activeTracks) {
    if (t.output_track_id) {
      addEdge(t.id, t.output_track_id);
    }
  }
  for (const r of Object.values(state.routes)) {
    if (r.deleted || r.mute) continue;
    if (r.src_track_id === state.meta.master_track_id) continue;
    if (!trackMap.has(r.src_track_id) || !trackMap.has(r.dst_track_id)) continue;
    addEdge(r.src_track_id, r.dst_track_id);
  }

  const soloActive = new Set<EntityId>(soloedIds);

  // Ancestors routing into a soloed bus
  const upQueue: EntityId[] = [];
  for (const id of soloedIds) {
    const t = trackMap.get(id);
    if (t && t.kind === "bus") {
      upQueue.push(id);
    }
  }
  const visitedUp = new Set<EntityId>(upQueue);
  while (upQueue.length > 0) {
    const cur = upQueue.shift()!;
    const parents = upstream.get(cur);
    if (!parents) continue;
    for (const p of parents) {
      if (!visitedUp.has(p)) {
        visitedUp.add(p);
        soloActive.add(p);
        upQueue.push(p);
      }
    }
  }

  // Descendants receiving from a soloed track
  const downQueue: EntityId[] = Array.from(soloedIds);
  const visitedDown = new Set<EntityId>(downQueue);
  while (downQueue.length > 0) {
    const cur = downQueue.shift()!;
    const children = downstream.get(cur);
    if (!children) continue;
    for (const c of children) {
      if (!visitedDown.has(c)) {
        visitedDown.add(c);
        soloActive.add(c);
        downQueue.push(c);
      }
    }
  }

  for (const t of activeTracks) {
    if (soloedIds.has(t.id)) {
      audibleByTrackId.set(t.id, true);
      soloDimmedByTrackId.set(t.id, false);
    } else if (soloActive.has(t.id)) {
      audibleByTrackId.set(t.id, !t.mute);
      soloDimmedByTrackId.set(t.id, false);
    } else {
      audibleByTrackId.set(t.id, false);
      soloDimmedByTrackId.set(t.id, t.kind !== "master");
    }
  }

  return { anySoloActive: true, audibleByTrackId, soloDimmedByTrackId };
}

/**
 * Exact ADR 0001 §2.5.B.3 fade clamping against `clampedLen`.
 */
export function clampEffectiveFades(
  fadeInSamples: number,
  fadeOutSamples: number,
  clampedLen: number,
): { fadeIn: number; fadeOut: number } {
  const len = Math.max(0, Math.floor(clampedLen));
  const fin = Math.max(0, Math.floor(fadeInSamples));
  const fout = Math.max(0, Math.floor(fadeOutSamples));
  const sum = fin + fout;
  if (sum <= len) return { fadeIn: fin, fadeOut: fout };
  if (sum === 0 || len === 0) return { fadeIn: 0, fadeOut: 0 };
  const effOut = Number((BigInt(fout) * BigInt(len)) / BigInt(sum));
  const effIn = Math.max(0, len - effOut);
  return { fadeIn: effIn, fadeOut: effOut };
}
