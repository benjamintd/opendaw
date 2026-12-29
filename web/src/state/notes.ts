/** Notes on the song's timeline: which ones a track shows, and the arithmetic of editing them. */

import {
  PPQ,
  type EntityId,
  type MidiClipDto,
  type NoteDto,
  type PluginInstanceDto,
  type SongStateDto,
} from "../contracts";
import { DRUM_PADS, FIRST_PAD_PITCH } from "../audio/shared/drumPads";
import { clipStartTick, notesByClip, type ClipTempo } from "./clips";
import { compareByRankAndId } from "./id";

export const SYNTH_URI = "daw://builtin/synth";
export const DRUMS_URI = "daw://builtin/drums";
export const SAMPLER_URI = "daw://builtin/sampler";
const INSTRUMENT_URIS: ReadonlySet<string> = new Set([SYNTH_URI, DRUMS_URI, SAMPLER_URI]);

export { FIRST_PAD_PITCH };
export const PAD_NAMES: readonly string[] = DRUM_PADS.map((p) => p.name);
const NOTE_NAMES = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];

export const pitchName = (pitch: number): string => `${NOTE_NAMES[pitch % 12]}${Math.floor(pitch / 12) - 1}`;
export const isBlackKey = (pitch: number): boolean => NOTE_NAMES[pitch % 12].length > 1;

export interface PitchRange {
  low: number;
  high: number;
}
const ALL_PITCHES: PitchRange = { low: 0, high: 127 };
const PAD_PITCHES: PitchRange = { low: FIRST_PAD_PITCH, high: FIRST_PAD_PITCH + PAD_NAMES.length - 1 };

/** The instrument that a MIDI track plays: the first active one in its chain. */
export function instrumentOf(song: SongStateDto, trackId: EntityId): PluginInstanceDto | null {
  const instruments = Object.values(song.plugins)
    .filter((p) => !p.deleted && p.track_id === trackId && INSTRUMENT_URIS.has(p.plugin_uri))
    .sort((a, b) => compareByRankAndId({ rank: a.slot_rank, id: a.id }, { rank: b.slot_rank, id: b.id }));
  return instruments.find((p) => !p.bypass) ?? instruments[0] ?? null;
}

export const instrumentUri = (song: SongStateDto, trackId: EntityId): string | null =>
  instrumentOf(song, trackId)?.plugin_uri ?? null;

export const isDrumTrack = (song: SongStateDto, trackId: EntityId): boolean =>
  instrumentUri(song, trackId) === DRUMS_URI;

export const pitchRangeOf = (song: SongStateDto, trackId: EntityId): PitchRange =>
  isDrumTrack(song, trackId) ? PAD_PITCHES : ALL_PITCHES;

/** A clip's window in song ticks. */
export interface NoteClip {
  clip: MidiClipDto;
  startTick: number;
  endTick: number;
}

/** A note in song ticks, inside the window of its clip. */
export interface PlacedNote {
  note: NoteDto;
  home: NoteClip;
  startTick: number;
  /** Cut off where the clip ends, as it sounds. */
  endTick: number;
}

export interface TrackNotes {
  clips: readonly NoteClip[];
  notes: readonly PlacedNote[];
}

const cache = new WeakMap<SongStateDto, Map<EntityId, TrackNotes>>();

/** What a track plays: its unmuted MIDI clips, and the notes inside them. Cached per song. */
export function trackNotes(song: SongStateDto, trackId: EntityId, tempo: ClipTempo): TrackNotes {
  let byTrack = cache.get(song);
  if (!byTrack) cache.set(song, (byTrack = new Map()));
  const cached = byTrack.get(trackId);
  if (cached) return cached;

  const clips: NoteClip[] = [];
  const notes: PlacedNote[] = [];
  for (const clip of Object.values(song.clips)) {
    if (clip.kind !== "midi" || clip.deleted || clip.mute || clip.track_id !== trackId) continue;
    const startTick = clipStartTick(clip, tempo);
    const home = { clip, startTick, endTick: startTick + clip.length_ticks };
    clips.push(home);
    for (const note of notesByClip(song).get(clip.id) ?? []) {
      const at = startTick + note.start_tick - clip.offset_ticks;
      if (at < home.startTick || at >= home.endTick) continue;
      notes.push({ note, home, startTick: at, endTick: Math.min(home.endTick, at + note.length_ticks) });
    }
  }
  clips.sort((a, b) => a.startTick - b.startTick);
  const result = { clips, notes };
  byTrack.set(trackId, result);
  return result;
}

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

/** The part of a move that keeps every note inside its clip and on the keyboard. */
export function clampShift(
  notes: readonly PlacedNote[],
  range: PitchRange,
  ticks: number,
  semitones: number,
): { ticks: number; semitones: number } {
  let [minTicks, maxTicks, minPitch, maxPitch] = [-Infinity, Infinity, -Infinity, Infinity];
  for (const { note, home, startTick } of notes) {
    minTicks = Math.max(minTicks, home.startTick - startTick);
    maxTicks = Math.min(maxTicks, home.endTick - 1 - startTick);
    // A note that is already outside the range may stay, but not go further.
    minPitch = Math.max(minPitch, Math.min(0, range.low - note.pitch));
    maxPitch = Math.min(maxPitch, Math.max(0, range.high - note.pitch));
  }
  return { ticks: clamp(ticks, minTicks, maxTicks), semitones: clamp(semitones, minPitch, maxPitch) };
}

/** Where quantizing puts a note: `strength` (0 to 1) of the way to the nearest grid line. */
export function quantizedStart({ startTick, home }: PlacedNote, grid: number, strength: number): number {
  let line = Math.round(startTick / grid) * grid;
  // A line outside the clip would silence the note.
  if (line >= home.endTick) line -= grid;
  if (line < home.startTick) line += grid;
  if (line < home.startTick || line >= home.endTick) return startTick;
  return Math.round(startTick + (line - startTick) * strength);
}

export interface TakenNote {
  startTick: number;
  lengthTicks: number;
  pitch: number;
  velocity: number;
}

/** A note this much before the punch-in was meant for it. */
export const EARLY_TICKS = PPQ / 4;

/** Collects the notes of a take, in song ticks. */
export class NoteTake {
  private readonly done: TakenNote[] = [];
  private readonly open = new Map<string, Omit<TakenNote, "lengthTicks"> & { playedTick: number }>();

  constructor(
    readonly trackId: EntityId,
    readonly punchInTick: number,
    private readonly maxNotes: number,
  ) {}

  /** `key` pairs the note with its `off`. Returns `false` when the take is full. */
  on(key: string, pitch: number, velocity: number, tick: number): boolean {
    this.off(key, tick);
    if (tick < this.punchInTick - EARLY_TICKS) return true;
    if (this.done.length + this.open.size >= this.maxNotes) return false;
    this.open.set(key, { startTick: Math.max(this.punchInTick, tick), pitch, velocity, playedTick: tick });
    return true;
  }

  off(key: string, tick: number): void {
    const note = this.open.get(key);
    if (!note) return;
    this.open.delete(key);
    this.done.push(finished(note, tick));
  }

  /** Everything played so far; held notes last until `tick`. */
  notesAt(tick: number): TakenNote[] {
    return [...this.done, ...[...this.open.values()].map((note) => finished(note, tick))];
  }
}

function finished(
  { startTick, pitch, velocity, playedTick }: Omit<TakenNote, "lengthTicks"> & { playedTick: number },
  tick: number,
): TakenNote {
  return { startTick, lengthTicks: Math.max(1, tick - playedTick), pitch, velocity };
}
