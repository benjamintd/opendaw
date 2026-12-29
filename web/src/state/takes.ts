/**
 * Takes: recordings of the same part, stacked on one track. Derived from the clips, not stored.
 *
 * Comping cuts takes into fragments, so a take is a set of clips, its lane. Fragments of a take
 * always tile the time that the take covered before, which is why lanes, their numbers and the
 * stack itself do not change when clips are cut, muted or merged. What makes clips one take:
 *
 * 1. Fragments that the browser cuts share the first 60 bits of their ID (`siblingId`).
 * 2. Otherwise, the same recording at the same place: asset and origin for audio, name and
 *    origin for notes. Passes of a loop share the asset, but not the origin.
 * 3. Within a stack, clips of one asset next to each other, such as quantized slices.
 *
 * Clips that overlap by more than a crossfade are never one take.
 */

import type { ClipDto, EntityId, SongStateDto } from "../contracts";
import { clipEndSample, clipStartSample, clipStartTick, type ClipTempo } from "./clips";
import { siblingPrefix } from "./id";

/** 8 ms at 48 kHz, as in `daw-analysis`. */
export const COMP_CROSSFADE_SAMPLES = 384;

/** 1 s. Quantizing moves slices less than this, and passes of a loop are further apart. */
const MAX_SLICE_MOVE_SAMPLES = 48_000;

/** A clip in its lane. Positions are samples for audio and ticks for notes. */
export interface TakePiece {
  readonly clip: ClipDto;
  readonly start: number;
  /** Where the next piece of the lane starts, if this one fades out over it. */
  readonly end: number;
  readonly clipEnd: number;
  /** Position of the start of the recording; the same for all fragments of a take. */
  readonly origin: number;
}

export interface TakeLane {
  /** 1-based, oldest first. */
  readonly number: number;
  readonly name: string;
  /** In time order. */
  readonly pieces: readonly TakePiece[];
}

export interface TakeStack {
  readonly trackId: EntityId;
  readonly kind: ClipDto["kind"];
  /** Never fewer than two. */
  readonly lanes: readonly TakeLane[];
}

export interface TakeGroup {
  readonly stack: TakeStack;
  readonly lane: TakeLane;
  readonly piece: TakePiece;
  /** 1-based position of the clip's take among the takes. */
  readonly number: number;
  readonly count: number;
  /** The clips between the nearest places where every take is cut. Includes the clip itself. */
  readonly section: readonly TakePiece[];
}

interface TakeIndex {
  readonly byClip: ReadonlyMap<EntityId, TakeGroup>;
  readonly byTrack: ReadonlyMap<EntityId, readonly TakeStack[]>;
}

interface Span {
  clip: ClipDto;
  start: number;
  end: number;
  origin: number;
}

/** Spans of one take in time order. */
type Cluster = Span[];

const cache = new WeakMap<SongStateDto, TakeIndex>();
const byAge = (a: { clip: ClipDto }, b: { clip: ClipDto }) => (a.clip.id < b.clip.id ? -1 : 1);
const byStart = (a: Span, b: Span) => a.start - b.start || byAge(a, b);
const oldest = (spans: readonly { clip: ClipDto }[]) => spans.reduce((a, b) => (byAge(a, b) <= 0 ? a : b));

function fades(left: ClipDto, right: ClipDto): number {
  if (left.kind !== "audio" || right.kind !== "audio") return 0;
  return Math.max(left.fade_out_samples, right.fade_in_samples);
}

/** `b` follows `a`, with no more than a crossfade in common. */
function follows(a: Span, b: Span): boolean {
  const shared = a.end - b.start;
  if (shared <= 0) return true;
  if (b.start <= a.start || a.clip.kind !== "audio") return false;
  const half = Math.min(a.end - a.start, b.end - b.start) / 2;
  return shared <= Math.max(COMP_CROSSFADE_SAMPLES, Math.min(half, fades(a.clip, b.clip)));
}

function isNextSlice(a: Span, b: Span): boolean {
  return a.clip.kind === "audio" && b.clip.kind === "audio" && a.clip.asset_hash === b.clip.asset_hash && follows(a, b);
}

/** Both in time order. */
function join(a: Cluster, b: Cluster): Cluster | null {
  const merged = [...a, ...b].sort(byStart);
  return merged.every((span, i) => i === 0 || follows(merged[i - 1], span)) ? merged : null;
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** Joins what fits, oldest first. */
function joinAll(clusters: readonly Cluster[]): Cluster[] {
  const joined: Cluster[] = [];
  for (const cluster of [...clusters].sort((a, b) => byAge(oldest(a), oldest(b)))) {
    const at = joined.findIndex((other) => join(other, cluster) !== null);
    if (at < 0) joined.push(cluster);
    else joined[at] = join(joined[at], cluster)!;
  }
  return joined;
}

function clustersOf(spans: readonly Span[]): Cluster[] {
  const siblings = [...groupBy(spans, ({ clip }) => siblingPrefix(clip.id) ?? clip.id).values()].flatMap((group) => {
    const clusters: Cluster[] = [];
    for (const span of group.sort(byStart)) {
      const home = clusters.find((c) => follows(c[c.length - 1], span));
      if (home) home.push(span);
      else clusters.push([span]);
    }
    return clusters;
  });
  const recording = ([{ clip, origin }]: Cluster) =>
    clip.kind === "audio" ? `${clip.asset_hash}:${origin}` : `${origin}:${clip.name}`;
  return [...groupBy(siblings, recording).values()].flatMap((group) => (group.length > 1 ? joinAll(group) : group));
}

/** Stretches of a cluster without holes. */
function runsOf(cluster: Cluster): Cluster[] {
  const runs: Cluster[] = [];
  for (const span of cluster) {
    const run = runs[runs.length - 1];
    if (run && span.start <= run[run.length - 1].end) run.push(span);
    else runs.push([span]);
  }
  return runs;
}

/** They share at least half of the shorter one, and not only because one fades into the other. */
function overlapAsTakes(a: Cluster, b: Cluster): boolean {
  const [endA, endB] = [a[a.length - 1].end, b[b.length - 1].end];
  const shared = Math.min(endA, endB) - Math.max(a[0].start, b[0].start);
  if (shared <= 0 || shared * 2 < Math.min(endA - a[0].start, endB - b[0].start)) return false;
  const [first, second] = a[0].start <= b[0].start ? [a, b] : [b, a];
  const [out, into] = [first[first.length - 1].clip, second[0].clip];
  return !(out.kind === "audio" && into.kind === "audio" && Math.min(out.fade_out_samples, into.fade_in_samples) >= shared);
}

/** Joins neighbours of one asset, nearest origins first, so that sliced loop passes stay apart. */
function joinSlices(clusters: Cluster[]): Cluster[] {
  const groups = groupBy(clusters, ([{ clip }]) => (clip.kind === "audio" ? clip.asset_hash : clip.id));
  return [...groups.values()].flatMap((group) => {
    let parts = group.sort((a, b) => a[0].origin - b[0].origin || byAge(oldest(a), oldest(b)));
    const gaps = parts.slice(1).map((part, i) => ({ part, prev: parts[i], size: part[0].origin - parts[i][0].origin }));
    const home = new Map(parts.map((part) => [part, part]));
    for (const { part, prev, size } of gaps.sort((a, b) => a.size - b.size)) {
      if (size > MAX_SLICE_MOVE_SAMPLES) break;
      const [left, right] = [home.get(prev)!, home.get(part)!];
      const joined = join(left, right);
      if (!joined) continue;
      for (const [key, value] of home) if (value === left || value === right) home.set(key, joined);
      parts = parts.filter((p) => p !== left && p !== right).concat([joined]);
    }
    return parts;
  });
}

function stacksOf(trackId: EntityId, spans: readonly Span[]): TakeStack[] {
  const runs = clustersOf(spans)
    .flatMap((cluster) => runsOf(cluster).map((run) => ({ cluster, run })))
    .sort((a, b) => byStart(a.run[0], b.run[0]));
  const parent = runs.map((_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i])));
  const link = (isLinked: (a: Cluster, b: Cluster, i: number, j: number) => boolean) =>
    runs.forEach(({ run }, i) => {
      const end = run[run.length - 1].end;
      for (let j = i + 1; j < runs.length && runs[j].run[0].start <= end; j += 1) {
        if (isLinked(run, runs[j].run, i, j)) parent[root(j)] = root(i);
      }
    });
  link(overlapAsTakes);
  // Slices that follow each other are parts of one stack, if each has other takes.
  const sizes = new Map<number, number>();
  runs.forEach((_, i) => sizes.set(root(i), (sizes.get(root(i)) ?? 0) + 1));
  const hasTakes = runs.map((_, i) => sizes.get(root(i))! > 1);
  link((a, b, i, j) => hasTakes[i] && hasTakes[j] && isNextSlice(a[a.length - 1], b[0]));

  const stacks: TakeStack[] = [];
  for (const members of groupBy(runs.map((r, i) => ({ ...r, root: root(i) })), (r) => String(r.root)).values()) {
    if (members.length < 2) continue;
    const byCluster = new Map<Cluster, Cluster>();
    for (const { cluster, run } of members) byCluster.set(cluster, [...(byCluster.get(cluster) ?? []), ...run]);
    const lanes = joinSlices([...byCluster.values()])
      .sort((a, b) => byAge(oldest(a), oldest(b)))
      .map((lane, i): TakeLane => ({
        number: i + 1,
        name: oldest(lane).clip.name,
        pieces: lane.map(({ clip, start, end, origin }, k) => ({
          clip,
          start,
          end: Math.min(end, lane[k + 1]?.start ?? end),
          clipEnd: end,
          origin,
        })),
      }));
    if (lanes.length > 1) stacks.push({ trackId, kind: spans[0].clip.kind, lanes });
  }
  return stacks;
}

/** Divides the clips of a stack wherever none of them crosses. */
function sectionsOf(stack: TakeStack): TakePiece[][] {
  const sections: TakePiece[][] = [];
  let end = -Infinity;
  for (const piece of stack.lanes.flatMap((l) => l.pieces).sort((a, b) => a.start - b.start || byAge(a, b))) {
    if (piece.start >= end) sections.push([]);
    sections[sections.length - 1].push(piece);
    end = Math.max(end, piece.clipEnd);
  }
  return sections;
}

function takeIndex(song: SongStateDto, tempo: ClipTempo): TakeIndex {
  const cached = cache.get(song);
  if (cached) return cached;

  const byTrack = new Map<EntityId, TakeStack[]>();
  const byClip = new Map<EntityId, TakeGroup>();
  const live = Object.values(song.clips).filter((c) => !c.deleted);
  for (const clips of groupBy(live, (c) => `${c.kind}:${c.track_id}`).values()) {
    if (clips.length < 2) continue;
    const trackId = clips[0].track_id;
    const stacks = stacksOf(trackId, clips.map((clip): Span => {
      if (clip.kind === "audio") {
        const start = clipStartSample(clip, tempo);
        return { clip, start, end: clipEndSample(clip, tempo), origin: start - clip.asset_offset_samples };
      }
      const start = clipStartTick(clip, tempo);
      return { clip, start, end: start + clip.length_ticks, origin: start - clip.offset_ticks };
    }));
    if (stacks.length > 0) byTrack.set(trackId, [...(byTrack.get(trackId) ?? []), ...stacks]);
    for (const stack of stacks) {
      const laneOf = new Map(stack.lanes.flatMap((lane) => lane.pieces.map((p) => [p, lane] as const)));
      for (const section of sectionsOf(stack)) {
        for (const piece of section) {
          const lane = laneOf.get(piece)!;
          byClip.set(piece.clip.id, { stack, lane, piece, number: lane.number, count: stack.lanes.length, section });
        }
      }
    }
  }
  const index = { byClip, byTrack };
  cache.set(song, index);
  return index;
}

/** The takes of each clip that has more than one. Cached per song: the timeline reads it on every frame. */
export function takeGroups(song: SongStateDto, tempo: ClipTempo): ReadonlyMap<EntityId, TakeGroup> {
  return takeIndex(song, tempo).byClip;
}

/** The stacks on a track, in time order. */
export function takeStacks(song: SongStateDto, tempo: ClipTempo, trackId: EntityId): readonly TakeStack[] {
  return takeIndex(song, tempo).byTrack.get(trackId) ?? [];
}

/** Whether two clips are alternatives, and not neighbours. */
export function areAlternatives(a: TakePiece, b: TakePiece): boolean {
  const shared = Math.min(a.end, b.end) - Math.max(a.start, b.start);
  return shared > 0 && shared * 2 >= Math.min(a.end - a.start, b.end - b.start);
}

/** Every take is one clip in this section, so that muting is all it takes to choose one. */
export function isWholeTakes({ stack, section }: TakeGroup): boolean {
  const inSection = new Set(section);
  return stack.lanes.every((lane) => lane.pieces.filter((p) => inSection.has(p)).length <= 1);
}

/** For each other take, the clip that has the most of this clip's range; and the clip itself. */
export function alternativesOf(group: TakeGroup): { lane: TakeLane; piece: TakePiece }[] {
  const { start, end } = group.piece;
  const shared = (p: TakePiece) => Math.min(p.end, end) - Math.max(p.start, start);
  return group.stack.lanes.flatMap((lane) => {
    if (lane === group.lane) return [{ lane, piece: group.piece }];
    const candidates = lane.pieces.filter((p) => shared(p) > 0);
    if (candidates.length === 0) return [];
    const piece = candidates.reduce((a, b) => (shared(b) > shared(a) ? b : a));
    // A take cut in many places still counts by all that it has here.
    const total = candidates.reduce((sum, p) => sum + shared(p), 0);
    const shorter = Math.min(end - start, piece.end - piece.start);
    return areAlternatives(group.piece, piece) || total * 2 >= shorter ? [{ lane, piece }] : [];
  });
}

/** Clips that must go where this audible one goes: the takes under it, and the rest of its comp. */
export function movesWith(group: TakeGroup): ClipDto[] {
  const { piece, section } = group;
  const isComp = !isWholeTakes(group) && !section.some((p) => p !== piece && !p.clip.mute && areAlternatives(piece, p));
  return section.filter((p) => isComp || (p.clip.mute && areAlternatives(piece, p))).map((p) => p.clip);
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
