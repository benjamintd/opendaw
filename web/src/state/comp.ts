/**
 * Quick-swipe comping: makes one take the audible one in a range (PRD 0014 §2.2).
 *
 * Every take keeps all of its material: a swipe cuts takes at its edges, mutes what the chosen
 * take replaces, and joins fragments again where a cut is no longer needed. Positions are
 * samples for audio and ticks for notes. A fragment that fades out reaches past its own end,
 * over the start of the next take, as in `plan_quantized_slices` (`onsets.rs`).
 */

import {
  ClipField,
  TableId,
  type CellValueDto,
  type CellWriteDto,
  type ClipDto,
  type EntityId,
  type NoteDto,
  type SongStateDto,
  type TimelinePosDto,
} from "../contracts";
import { notesByClip, type ClipTempo } from "./clips";
import { siblingId } from "./id";
import { COMP_CROSSFADE_SAMPLES, type TakeLane, type TakePiece, type TakeStack } from "./takes";
import { cellWrite, newClipWrites, newMidiClipWrites, noteWrite } from "./writes";

/** 40 ms. Must be more than two crossfades. */
export const MIN_SWIPE_SAMPLES = 1_920;

export interface SwipeOptions {
  /** 0 for notes. */
  crossfade: number;
  minLength: number;
  /** How long a clip could be from its start, given its recording. */
  maxLength(clip: ClipDto): number;
}

/** A fragment after the swipe. */
export interface Fragment {
  readonly lane: TakeLane;
  /** What it is made of, in time order. */
  sources: TakePiece[];
  start: number;
  end: number;
  /** How far it reaches past `end`. */
  tail: number;
  fadeIn: number;
  fadeOut: number;
  mute: boolean;
}

interface Range {
  start: number;
  end: number;
}

const first = (f: Fragment) => f.sources[0];
const last = (f: Fragment) => f.sources[f.sources.length - 1];
const startsWithSource = (f: Fragment) => f.start === first(f).start;
const endsWithSource = (f: Fragment) => f.end === last(f).end;
const isUntouched = (f: Fragment) =>
  f.sources.length === 1 && startsWithSource(f) && endsWithSource(f) && f.mute === first(f).clip.mute;
const fadeInOf = ({ clip }: TakePiece) => (clip.kind === "audio" ? clip.fade_in_samples : 0);
const fadeOutOf = ({ clip }: TakePiece) => (clip.kind === "audio" ? clip.fade_out_samples : 0);

/** Where the take has material, without holes. */
function coverage(lane: TakeLane): Range[] {
  const ranges: Range[] = [];
  for (const { start, end } of lane.pieces) {
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end) prev.end = end;
    else ranges.push({ start, end });
  }
  return ranges;
}

/** What is heard of the other takes, each stretch up to where the next one takes over. */
function audibleStretches(stack: TakeStack, target: TakeLane, crossfade: number): Range[] {
  const pieces = stack.lanes
    .filter((lane) => lane !== target)
    .flatMap((lane) => lane.pieces.filter((p) => !p.clip.mute).map(({ start, end }) => ({ lane, start, end })))
    .sort((a, b) => a.start - b.start);
  const stretches: (Range & { lane: TakeLane })[] = [];
  for (const piece of pieces) {
    const prev = stretches[stretches.length - 1];
    if (prev && prev.lane === piece.lane && piece.start === prev.end) prev.end = piece.end;
    else {
      if (prev && prev.end > piece.start && prev.end - piece.start <= crossfade) prev.end = piece.start;
      stretches.push({ ...piece });
    }
  }
  return stretches;
}

/** The parts of the swipe that the take can fill, moved to where they leave no slivers behind. */
function swipedRanges(stack: TakeStack, target: TakeLane, from: number, to: number, o: SwipeOptions): Range[] {
  const others = audibleStretches(stack, target, o.crossfade);
  const swipe = { start: from, end: Math.max(to, from + o.minLength) };
  return coverage(target).flatMap((cover) => {
    let start = Math.max(swipe.start, cover.start);
    let end = Math.min(swipe.end, cover.end);
    if (end <= start) return [];
    if (end - start < o.minLength) {
      // The take is only grazed, or the press was near its end.
      if (to - from >= o.minLength && end - start < cover.end - cover.start) return [];
      end = Math.min(cover.end, start + o.minLength);
      start = Math.max(cover.start, end - o.minLength);
    }
    const before = others.find((s) => s.start < start && s.end > start);
    if (before && start - before.start < o.minLength && before.start >= cover.start) start = before.start;
    const after = others.find((s) => s.start < end && s.end > end);
    if (after && after.end - end < o.minLength && after.end <= cover.end) end = after.end;

    // A take that ends here has nothing left to fade out with, so the crossfade comes before its end.
    if (others.some((s) => s.start < cover.end && s.end > cover.end) && end > cover.end - o.crossfade) {
      end = Math.max(start + 1, cover.end - o.crossfade);
    }
    for (const lane of stack.lanes) {
      if (lane === target) continue;
      const ending = coverage(lane).find((c) => c.end >= start && c.end < start + o.crossfade);
      const wasHeard = ending && lane.pieces.some((p) => !p.clip.mute && p.end === ending.end && p.start < start);
      if (wasHeard) start = Math.max(cover.start, Math.min(start, ending.end - o.crossfade));
    }
    return [{ start, end }];
  });
}

/** One recording at one place, so that two such fragments can be one clip. */
function isSameTake(a: TakePiece, b: TakePiece): boolean {
  if (a.origin !== b.origin) return false;
  if (a.clip.kind === "audio") return b.clip.kind === "audio" && a.clip.asset_hash === b.clip.asset_hash;
  return b.clip.kind === "midi";
}

function canJoin(a: Fragment, b: Fragment, crossfade: number): boolean {
  if (a.end !== b.start || a.mute !== b.mute) return false;
  const [left, right] = [last(a), first(b)];
  if (left === right) return true;
  if (!isSameTake(left, right) || left.clip.name !== right.clip.name) return false;
  if (left.clip.kind === "audio" && right.clip.kind === "audio" && left.clip.gain_db !== right.clip.gain_db) return false;
  // Longer fades were made by hand.
  return fadeOutOf(left) <= crossfade && fadeInOf(right) <= crossfade;
}

/** Cuts the lane at the ranges and joins what belongs together near them. */
function cutLane(lane: TakeLane, isTarget: boolean, ranges: readonly Range[]): Fragment[] {
  return lane.pieces.flatMap((piece) => {
    const cuts = ranges.flatMap((r) => [r.start, r.end]).filter((at) => at > piece.start && at < piece.end);
    const edges = [piece.start, ...cuts, piece.end];
    return edges.slice(1).map((end, i): Fragment => {
      const start = edges[i];
      const swiped = ranges.some((r) => start >= r.start && end <= r.end);
      const mute = swiped ? !isTarget : piece.clip.mute;
      return { lane, sources: [piece], start, end, tail: 0, fadeIn: 0, fadeOut: 0, mute };
    });
  });
}

function joinLane(fragments: readonly Fragment[], ranges: readonly Range[], crossfade: number): Fragment[] {
  const joined: Fragment[] = [];
  for (const fragment of fragments) {
    const prev = joined[joined.length - 1];
    const isNear = ranges.some((r) => fragment.start >= r.start - 2 * crossfade && fragment.start <= r.end + 2 * crossfade);
    if (prev && isNear && canJoin(prev, fragment, crossfade)) {
      prev.end = fragment.end;
      if (last(prev) !== first(fragment)) prev.sources.push(first(fragment));
    } else joined.push(fragment);
  }
  return joined;
}

/** Sets fades and tails, everywhere but between two fragments that the swipe left alone. */
function fadeEdges(fragments: readonly Fragment[], o: SwipeOptions): void {
  const { crossfade } = o;
  for (const f of fragments) {
    f.fadeIn = startsWithSource(f) ? fadeInOf(first(f)) : 0;
    f.fadeOut = endsWithSource(f) ? fadeOutOf(last(f)) : 0;
    f.tail = isUntouched(f) ? first(f).clipEnd - f.end : 0;
  }
  if (crossfade === 0) return;

  const chainEnd = new Map<Fragment, number>();
  const continues = new Set<Fragment>(); // The same take comes right before it.
  fragments.forEach((f, i) => {
    if (i > 0 && fragments[i - 1].lane === f.lane && fragments[i - 1].end === f.start) continues.add(f);
  });
  for (let i = fragments.length - 1; i >= 0; i -= 1) {
    const next = fragments[i + 1];
    chainEnd.set(fragments[i], next && continues.has(next) ? chainEnd.get(next)! : fragments[i].end);
  }
  const roomAfter = (f: Fragment) =>
    Math.max(0, Math.min(chainEnd.get(f)! - f.end, o.maxLength(last(f).clip) - (f.end - last(f).start)));

  const heard = fragments.filter((f) => !f.mute).sort((a, b) => a.start - b.start);
  const hasNext = new Set<Fragment>();
  for (const into of heard) {
    const out = heard
      .filter((f) => f.start < into.start && f.end >= into.start)
      .reduce<Fragment | null>((a, b) => (a && a.end <= b.end ? a : b), null);
    if (!out) {
      if (!isUntouched(into) && (!startsWithSource(into) || continues.has(into))) into.fadeIn = crossfade;
      continue;
    }
    hasNext.add(out);
    const shared = out.end - into.start;
    if (shared > crossfade || (isUntouched(out) && isUntouched(into))) continue;
    // A take must not fade into itself: that would be 3 dB too loud.
    const isCoherent = out.lane === into.lane && isSameTake(last(out), first(into));
    const fade = isCoherent ? 0 : shared > 0 ? shared : Math.min(crossfade, roomAfter(out), into.end - into.start);
    out.tail = shared > 0 ? 0 : fade;
    if (out.fadeOut <= crossfade || !endsWithSource(out)) out.fadeOut = fade;
    if (into.fadeIn <= crossfade || !startsWithSource(into)) into.fadeIn = fade;
  }
  for (const f of heard) {
    if (hasNext.has(f) || isUntouched(f) || roomAfter(f) === 0) continue;
    f.tail = Math.min(crossfade, roomAfter(f));
    f.fadeOut = f.tail;
  }
  for (const f of fragments) {
    if (f.mute && !isUntouched(f)) {
      if (continues.has(f) && f.fadeIn <= crossfade) f.fadeIn = 0;
      if (chainEnd.get(f)! > f.end && f.fadeOut <= crossfade) f.fadeOut = 0;
    }
    f.fadeOut = Math.min(f.fadeOut, f.end + f.tail - f.start);
    f.fadeIn = Math.min(f.fadeIn, f.end + f.tail - f.start - f.fadeOut);
  }
}

/** The fragments of every take once `target` is heard in the range; `null` if it has nothing there. */
export function planSwipe(
  stack: TakeStack,
  target: TakeLane,
  from: number,
  to: number,
  o: SwipeOptions,
): Fragment[] | null {
  const ranges = swipedRanges(stack, target, from, to, o);
  if (ranges.length === 0) return null;
  const cut = stack.lanes.map((lane) => cutLane(lane, lane === target, ranges));

  // What is left of a take that was only fading out behind the swiped range.
  const heard = cut.flat().filter((f) => !f.mute);
  for (const f of heard) {
    if (isUntouched(f) || f.lane === target || f.end - f.start > o.crossfade) continue;
    if (heard.some((other) => other !== f && other.lane !== f.lane && other.start <= f.start && other.end >= f.end)) {
      f.mute = true;
    }
  }

  const fragments = cut.flatMap((lane) => joinLane(lane, ranges, o.crossfade));
  fadeEdges(fragments, o);
  return fragments;
}

/** The notes of a fragment, moved from the clips it is made of. Copies that were hidden are deleted. */
function noteWrites(
  id: EntityId,
  fragment: Fragment,
  notesOf: (clipId: EntityId) => readonly NoteDto[],
): CellWriteDto[] {
  return fragment.sources.flatMap((source, i) => {
    const { clip, start, end, origin } = source;
    if (clip.kind !== "midi") return [];
    const from = Math.max(start, fragment.start);
    const to = Math.min(end, fragment.end);
    return notesOf(clip.id).flatMap((note) => {
      const at = origin + note.start_tick;
      const isBefore = at < start && from === start;
      const isAfter = at >= end && to === end;
      if (!isBefore && !isAfter && (at < from || at >= to)) return [];
      const isStale = (isBefore && i > 0) || (isAfter && i < fragment.sources.length - 1);
      if (isStale) return [noteWrite(note.id, { ...note, deleted: true })];
      return note.clip_id === id ? [] : [noteWrite(note.id, { ...note, clip_id: id })];
    });
  });
}

/** The smallest batch that turns the song's clips into these fragments. */
export function fragmentWrites(
  fragments: readonly Fragment[],
  song: SongStateDto,
  tempo: ClipTempo,
): { writes: CellWriteDto[]; idOf: ReadonlyMap<Fragment, EntityId>; added: number } {
  const notes = notesByClip(song);
  const notesOf = (clipId: EntityId) => notes.get(clipId) ?? [];
  const noteCount = (f: Fragment, { clip, origin }: TakePiece) =>
    notesOf(clip.id).filter((n) => origin + n.start_tick >= f.start && origin + n.start_tick < f.end).length;

  // Each clip lives on in the fragment that has most of its notes, else in the first.
  const claims = new Map<TakePiece, { fragment: Fragment; count: number }>();
  for (const fragment of fragments) {
    for (const source of fragment.sources) {
      const count = noteCount(fragment, source);
      const best = claims.get(source);
      if (!best || count > best.count) claims.set(source, { fragment, count });
    }
  }
  const idOf = new Map<Fragment, EntityId>();
  for (const [{ clip }, { fragment }] of claims) {
    const id = idOf.get(fragment);
    if (id === undefined || clip.id < id) idOf.set(fragment, clip.id);
  }

  const writes: CellWriteDto[] = [];
  let added = 0;
  for (const fragment of fragments) {
    const { clip, start: sourceStart } = first(fragment);
    const ticks = clip.kind === "midi" ? fragment.start : tempo.sampleToTick(fragment.start);
    const isOnTick = clip.kind === "midi" || tempo.tickToSample(ticks) === fragment.start;
    const start: TimelinePosDto =
      fragment.start === sourceStart
        ? clip.start
        : clip.start.type === "ticks" && isOnTick
          ? { type: "ticks", value: ticks }
          : { type: "samples", value: fragment.start };
    const offset = fragment.start - sourceStart;
    const length = fragment.end + fragment.tail - fragment.start;
    let id = idOf.get(fragment);
    if (id === undefined) {
      const oldest = fragment.lane.pieces.reduce((a, b) => (a.clip.id < b.clip.id ? a : b)).clip.id;
      idOf.set(fragment, (id = siblingId(oldest)));
      added += 1;
      const common = { trackId: clip.track_id, name: clip.name, mute: fragment.mute };
      writes.push(
        ...(clip.kind === "audio"
          ? newClipWrites(id, {
              ...common,
              start,
              assetHash: clip.asset_hash,
              assetOffsetSamples: clip.asset_offset_samples + offset,
              lengthSamples: length,
              gainDb: clip.gain_db,
              fadeInSamples: fragment.fadeIn,
              fadeOutSamples: fragment.fadeOut,
            })
          : newMidiClipWrites(id, {
              ...common,
              startTick: fragment.start,
              lengthTicks: length,
              offsetTicks: clip.offset_ticks + offset,
            })),
      );
    } else {
      const old = song.clips[id];
      const write = (field: number, before: number | boolean, value: CellValueDto & { value: unknown }) => {
        if (before !== value.value) writes.push(cellWrite(TableId.Clip, id!, field, value));
      };
      if (old.start.type !== start.type || old.start.value !== start.value) {
        writes.push(cellWrite(TableId.Clip, id, ClipField.Start, { type: "timeline_pos", value: start }));
      }
      write(ClipField.Mute, old.mute, { type: "bool", value: fragment.mute });
      if (clip.kind === "audio" && old.kind === "audio") {
        const { fadeIn, fadeOut } = fragment;
        write(ClipField.AssetOffsetSamples, old.asset_offset_samples, { type: "u64", value: clip.asset_offset_samples + offset });
        write(ClipField.LengthSamples, old.length_samples, { type: "u64", value: length });
        write(ClipField.FadeInSamples, old.fade_in_samples, { type: "u32", value: fadeIn });
        write(ClipField.FadeOutSamples, old.fade_out_samples, { type: "u32", value: fadeOut });
      } else if (clip.kind === "midi" && old.kind === "midi") {
        write(ClipField.LengthTicks, old.length_ticks, { type: "u64", value: length });
        write(ClipField.OffsetTicks, old.offset_ticks, { type: "u64", value: clip.offset_ticks + offset });
      }
    }
    writes.push(...noteWrites(id, fragment, notesOf));
  }
  const kept = new Set(idOf.values());
  for (const { clip } of claims.keys()) {
    if (!kept.has(clip.id)) writes.push(cellWrite(TableId.Clip, clip.id, ClipField.Deleted, { type: "bool", value: true }));
  }
  return { writes, idOf, added };
}

export const crossfadeOf = (stack: TakeStack): number => (stack.kind === "audio" ? COMP_CROSSFADE_SAMPLES : 0);
