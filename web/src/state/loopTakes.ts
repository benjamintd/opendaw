/** Takes recorded around a loop (PRD 0014 §2.2): every pass becomes a take. */

import {
  ClipField,
  MAX_CLIPS,
  MAX_SONG_SAMPLES,
  MAX_WRITES_PER_BATCH,
  RENDER_QUANTUM_SAMPLES,
  TableId,
  type CellWriteDto,
  type ClipDto,
  type EntityId,
  type RecordingFinalizedEvent,
  type SongStateDto,
  type TakePlacement,
} from "../contracts";
import type { ClipTempo } from "./clips";
import { generateUuidV7 } from "./id";
import { EARLY_TICKS, type TakenNote } from "./notes";
import { nextTakeName } from "./takes";
import { cellWrite, newClipWrites } from "./writes";

/** The loop that a take goes round. It cannot change while recording. */
export interface TakeLoop {
  startSample: number;
  endSample: number;
  startTick: number;
  endTick: number;
}

export const AUDIO_CLIP_WRITES = 12;
export const MIDI_CLIP_WRITES = 8;

/** `null` when recording from `playheadSample` is linear: Loop is off, or it is at or past the end. */
export function takeLoopAt(
  loop: { loopEnabled: boolean; loopStartSample: number; loopEndSample: number },
  playheadSample: number,
  tempo: ClipTempo,
): TakeLoop | null {
  const startSample = loop.loopStartSample;
  const endSample = Math.min(MAX_SONG_SAMPLES, loop.loopEndSample);
  // The same rule as in the AudioWorklet.
  if (!loop.loopEnabled || endSample - startSample < RENDER_QUANTUM_SAMPLES || playheadSample >= endSample) return null;
  const startTick = tempo.sampleToTick(startSample);
  return { startSample, endSample, startTick, endTick: Math.max(startTick + 1, tempo.sampleToTick(endSample)) };
}

/** Whether the pass that Stop cut off is too short to have been meant as a take. */
function isScrap(pass: number, loop: number, beat: number): boolean {
  return pass < Math.min(beat, Math.floor(loop / 4));
}

/** How many new clips fit in one batch with the mutes, and in the song. At least one. */
function clipBudget(song: SongStateDto, writesPerClip: number, mutes: number): number {
  const active = Object.values(song.clips).filter((c) => !c.deleted).length;
  return Math.max(1, Math.min(Math.floor((MAX_WRITES_PER_BATCH - mutes) / writesPerClip), MAX_CLIPS - active));
}

export function takeNames(song: SongStateDto, trackId: EntityId, count: number): string[] {
  const first = Number(nextTakeName(song, trackId).slice("Take ".length));
  return Array.from({ length: count }, (_, i) => `Take ${first + i}`);
}

export function muteWrites(clips: Iterable<ClipDto>): CellWriteDto[] {
  return [...clips].map((clip) => cellWrite(TableId.Clip, clip.id, ClipField.Mute, { type: "bool", value: true }));
}

/** Says so when passes did not all become clips. */
export const droppedNotice = (kept: number): string => `Kept the last ${kept} ${kept === 1 ? "take" : "takes"}`;

/**
 * The clips of a recorded take. All passes share its asset, and only the last one is audible.
 * `dropped` counts the oldest passes that did not fit.
 */
export function audioTakeWrites(
  ev: Extract<RecordingFinalizedEvent, { status: "ready" }>,
  song: SongStateDto,
  beatSamplesAt: (sample: number) => number,
  /** Audible clips to mute under a pass. */
  overlapped: (startSample: number, endSample: number) => readonly ClipDto[],
): { clipIds: EntityId[]; writes: CellWriteDto[]; dropped: number } {
  const passes: TakePlacement[] = [...(ev.passes ?? [ev])];
  const [previous, last] = passes.slice(-2);
  if (last) {
    const loopSamples = previous.clipStartSample + previous.lengthSamples - last.clipStartSample;
    if (isScrap(last.lengthSamples, loopSamples, beatSamplesAt(last.clipStartSample))) passes.pop();
  }
  const muted = new Set<ClipDto>();
  for (const p of passes) {
    for (const clip of overlapped(p.clipStartSample, p.clipStartSample + p.lengthSamples)) muted.add(clip);
  }
  const kept = passes.slice(-clipBudget(song, AUDIO_CLIP_WRITES, muted.size));
  const names = takeNames(song, ev.trackId, kept.length);
  const clipIds = kept.map(() => generateUuidV7());
  const clips = kept.flatMap((p, i) =>
    newClipWrites(clipIds[i], {
      trackId: ev.trackId,
      name: names[i],
      start: { type: "samples", value: p.clipStartSample },
      mute: i < kept.length - 1,
      assetHash: ev.asset.hash,
      assetOffsetSamples: p.assetOffsetSamples,
      lengthSamples: p.lengthSamples,
    }),
  );
  return {
    clipIds,
    writes: [...clips, ...muteWrites(muted)],
    dropped: (ev.droppedPasses ?? 0) + passes.length - kept.length,
  };
}

// ─── Notes ───────────────────────────────────────────────────────────────────
// A running take counts ticks as if the loop never wrapped, so its notes never go back in time.

/** Song tick of a heard sample that counts on past the loop end, as `heardSampleAt` gives it. */
export function heardTick(sample: number, loop: TakeLoop | null, tempo: ClipTempo): number {
  if (!loop || sample < loop.endSample) return Math.round(tempo.sampleToTick(Math.round(sample)));
  const loopSamples = loop.endSample - loop.startSample;
  const past = sample - loop.endSample;
  const wraps = Math.floor(past / loopSamples);
  const tick = tempo.sampleToTick(Math.round(loop.startSample + past - wraps * loopSamples));
  const into = Math.min(loop.endTick, Math.max(loop.startTick, Math.round(tick))) - loop.startTick;
  return passStart(wraps + 1, loop) + into;
}

/** Where pass `k >= 1` starts, counting on. */
const passStart = (k: number, loop: TakeLoop) => loop.endTick + (k - 1) * (loop.endTick - loop.startTick);

const passOf = (tick: number, loop: TakeLoop) =>
  tick < loop.endTick ? 0 : 1 + Math.floor((tick - loop.endTick) / (loop.endTick - loop.startTick));

/** The pass and the song tick of a tick that counts on, as `heardTick` gives it. */
export function passPosition(tick: number, loop: TakeLoop | null): { pass: number; tick: number } {
  const pass = loop ? passOf(tick, loop) : 0;
  return loop && pass > 0 ? { pass, tick: tick - passStart(pass, loop) + loop.startTick } : { pass: 0, tick };
}

interface PassNote extends TakenNote {
  pass: number;
}

/**
 * Cuts a note where the loop wraps, and plays it again at the loop start while it is held. A
 * part under 1/16 that is the shorter one is a note played a bit early or let go a bit late,
 * and is left out.
 */
function cutAtWraps(note: TakenNote, loop: TakeLoop): PassNote[] {
  const end = note.startTick + note.lengthTicks;
  const parts: PassNote[] = [];
  for (let at = note.startTick, pass = passOf(at, loop); at < end; pass += 1) {
    const until = Math.min(end, passStart(pass + 1, loop));
    const startTick = pass === 0 ? at : at - passStart(pass, loop) + loop.startTick;
    parts.push({ ...note, pass, startTick, lengthTicks: until - at });
    at = until;
  }
  const isStray = (a: number, b: number) => a < EARLY_TICKS && a < b;
  if (parts.length > 1 && isStray(parts[0].lengthTicks, parts[1].lengthTicks)) parts.shift();
  if (parts.length > 1 && isStray(parts.at(-1)!.lengthTicks, parts.at(-2)!.lengthTicks)) parts.pop();
  return parts;
}

const taken = ({ startTick, lengthTicks, pitch, velocity }: PassNote): TakenNote => ({
  startTick, lengthTicks, pitch, velocity,
});

/** Overdub: all passes on top of each other, in song ticks. */
export function layeredNotes(notes: readonly TakenNote[], loop: TakeLoop): TakenNote[] {
  const loopTicks = loop.endTick - loop.startTick;
  return notes.flatMap((note) =>
    // Held for a whole loop: its parts would sound on top of each other.
    note.lengthTicks >= loopTicks
      ? [{ ...note, startTick: loop.startTick, lengthTicks: loopTicks }]
      : cutAtWraps(note, loop).map(taken),
  );
}

/** What the timeline shows while recording: the layers so far, or the current pass alone. */
export function liveLoopNotes(notes: readonly TakenNote[], loop: TakeLoop, tick: number, overdub: boolean): TakenNote[] {
  if (overdub) return layeredNotes(notes, loop);
  const now = passOf(tick, loop);
  return notes.flatMap((note) => cutAtWraps(note, loop).filter((n) => n.pass === now).map(taken));
}

export interface NotePass {
  startTick: number;
  endTick: number;
  notes: TakenNote[];
}

/** The passes that have notes, oldest first, in song ticks. */
export function notePasses(
  notes: readonly TakenNote[],
  loop: TakeLoop,
  take: { punchInTick: number; endTick: number; beatTicks: number },
): NotePass[] {
  let last = passOf(take.endTick - 1, loop);
  let stoppedAt = last === 0 ? take.endTick : take.endTick - passStart(last, loop) + loop.startTick;
  if (last > 0 && isScrap(stoppedAt - loop.startTick, loop.endTick - loop.startTick, take.beatTicks)) {
    last -= 1;
    stoppedAt = loop.endTick;
  }
  const passes = new Map<number, NotePass>();
  for (const note of notes.flatMap((n) => cutAtWraps(n, loop)).sort((a, b) => a.pass - b.pass)) {
    if (note.pass > last) continue;
    const startTick = note.pass === 0 ? take.punchInTick : loop.startTick;
    const beatEnd = Math.ceil(stoppedAt / take.beatTicks) * take.beatTicks;
    const endTick = note.pass < last ? loop.endTick : Math.max(startTick + 1, Math.min(loop.endTick, beatEnd));
    const pass = passes.get(note.pass) ?? { startTick, endTick, notes: [] };
    pass.notes.push(taken(note));
    passes.set(note.pass, pass);
  }
  return [...passes.values()];
}

/** The latest passes that fit in one batch with `mutes`. */
export function fittingPasses(passes: readonly NotePass[], song: SongStateDto, mutes: number): readonly NotePass[] {
  return passes.slice(-clipBudget(song, MIDI_CLIP_WRITES, mutes));
}
