/** Where clips are in time, and the notes in them. */

import type { ClipDto, EntityId, NoteDto } from "../contracts";
import { memoBySong } from "./tracks";

export interface ClipTempo {
  tickToSample(tick: number): number;
  sampleToTick(sample: number): number;
}

export function clipStartSample(clip: ClipDto, tempo: ClipTempo): number {
  return clip.start.type === "samples" ? clip.start.value : tempo.tickToSample(clip.start.value);
}

export function clipStartTick(clip: ClipDto, tempo: ClipTempo): number {
  return clip.start.type === "ticks" ? clip.start.value : tempo.sampleToTick(clip.start.value);
}

export function clipEndSample(clip: ClipDto, tempo: ClipTempo): number {
  return clip.kind === "audio"
    ? clipStartSample(clip, tempo) + clip.length_samples
    : tempo.tickToSample(clipStartTick(clip, tempo) + clip.length_ticks);
}

/** Live notes of each clip, in no particular order. */
export const notesByClip = memoBySong((song): ReadonlyMap<EntityId, readonly NoteDto[]> => {
  const byClip = new Map<EntityId, NoteDto[]>();
  for (const note of Object.values(song.notes)) {
    if (note.deleted) continue;
    const notes = byClip.get(note.clip_id);
    if (notes) notes.push(note);
    else byClip.set(note.clip_id, [note]);
  }
  return byClip;
});
