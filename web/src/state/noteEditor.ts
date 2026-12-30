/** Durable edits to notes and note clips. Every method is one undo step. */

import {
  ClipField,
  MAX_NOTES_PER_CLIP,
  MAX_WRITES_PER_BATCH,
  PPQ,
  TableId,
  type CellWriteDto,
  type ClipDto,
  type CrdtEnginePort,
  type EntityId,
  type NoteDto,
} from "../contracts";
import { clipEndSample, clipStartTick, notesByClip } from "./clips";
import { ticksPerBar, ticksPerBeat, type DawUiSnapshot } from "./dawStore";
import { generateUuidV7 } from "./id";
import { droppedNotice, fittingPasses, layeredNotes, muteWrites, notePasses, takeNames, type TakeLoop } from "./loopTakes";
import {
  clampShift,
  pitchRangeOf,
  quantizedStart,
  trackNotes,
  type NoteClip,
  type NoteTake,
  type PlacedNote,
  type TakenNote,
} from "./notes";
import { nextTakeName } from "./takes";
import { cellWrite, newMidiClipWrites, noteWrite } from "./writes";

export interface NoteEditorHost {
  readonly crdt: CrdtEnginePort;
  getSnapshot(): DawUiSnapshot;
  updateState(partial: Partial<DawUiSnapshot>): void;
  commit(label: string, writes: CellWriteDto[]): Promise<void>;
  notify(level: "info" | "error", text: string): void;
  /** `null` when snap is off. */
  gridTicks(): number | null;
}

/** Used where a length is needed but snap is off. */
export const DEFAULT_GRID_TICKS = PPQ / 4;
const DEFAULT_VELOCITY = 100;
const WRITES_PER_MIDI_CLIP = 8;

export interface PaintedNote {
  readonly startTick: number;
  readonly lengthTicks: number;
  readonly pitch: number;
  readonly velocity: number;
}

export class NoteEditor {
  constructor(private readonly host: NoteEditorHost) {}

  private get canEdit(): boolean {
    return this.host.getSnapshot().role === "editor";
  }

  private songNow() {
    return this.host.crdt.getSongState();
  }

  private placed(trackId: EntityId): readonly PlacedNote[] {
    return trackNotes(this.songNow(), trackId, this.host.crdt).notes;
  }

  /** Selecting notes lets go of clips, so that Delete never means both. */
  select(noteIds: Iterable<EntityId>): void {
    const selectedNoteIds = new Set(noteIds);
    const { selectedNoteIds: before, selectedClipIds } = this.host.getSnapshot();
    if (selectedNoteIds.size === 0 && before.size === 0) return;
    this.host.updateState({
      selectedNoteIds,
      selectedClipIds: selectedNoteIds.size > 0 ? new Set() : selectedClipIds,
    });
  }

  selectAll(): void {
    const { selectedTrackId } = this.host.getSnapshot();
    if (selectedTrackId) this.select(this.placed(selectedTrackId).map((p) => p.note.id));
  }

  selected(): PlacedNote[] {
    const { selectedTrackId, selectedNoteIds } = this.host.getSnapshot();
    if (!selectedTrackId || selectedNoteIds.size === 0) return [];
    return this.placed(selectedTrackId).filter((p) => selectedNoteIds.has(p.note.id));
  }

  /** What quantize and transpose apply to: the selected notes, else those of the selected clips. */
  targets(): PlacedNote[] {
    const notes = this.selected();
    if (notes.length > 0) return notes;
    const { selectedTrackId, selectedClipIds } = this.host.getSnapshot();
    if (!selectedTrackId || selectedClipIds.size === 0) return [];
    return this.placed(selectedTrackId).filter((p) => selectedClipIds.has(p.home.clip.id));
  }

  private async change(label: string, notes: readonly PlacedNote[], edit: (p: PlacedNote) => Partial<NoteDto>) {
    if (!this.canEdit) return;
    const writes: CellWriteDto[] = [];
    for (const placed of notes) {
      const next = { ...placed.note, ...edit(placed) };
      const same = (Object.keys(next) as Array<keyof NoteDto>).every((k) => next[k] === placed.note[k]);
      if (!same) writes.push(noteWrite(placed.note.id, next));
    }
    if (writes.length > 0) await this.host.commit(label, writes);
  }

  /** Bar-long gap around `tick` that has no audible clip in it. */
  private gapAt(trackId: EntityId, tick: number): { startTick: number; endTick: number } {
    const bar = ticksPerBar(this.songNow());
    let startTick = Math.floor(tick / bar) * bar;
    let endTick = startTick + bar;
    for (const clip of trackNotes(this.songNow(), trackId, this.host.crdt).clips) {
      if (clip.endTick <= tick) startTick = Math.max(startTick, clip.endTick);
      if (clip.startTick > tick) endTick = Math.min(endTick, clip.startTick);
    }
    return { startTick, endTick };
  }

  private clipWrites(trackId: EntityId, tick: number): { id: EntityId; startTick: number; writes: CellWriteDto[] } {
    const { startTick, endTick } = this.gapAt(trackId, tick);
    const id = generateUuidV7();
    const name = this.songNow().tracks[trackId].name;
    return {
      id,
      startTick,
      writes: newMidiClipWrites(id, { trackId, name, startTick, lengthTicks: endTick - startTick }),
    };
  }

  /** An empty clip, one bar long or as long as fits. */
  async addClip(trackId: EntityId, tick: number): Promise<void> {
    if (!this.canEdit || this.songNow().tracks[trackId]?.kind !== "midi") return;
    const { id, writes } = this.clipWrites(trackId, Math.max(0, tick));
    const committed = this.host.commit("Add clip", writes);
    this.host.updateState({ selectedTrackId: trackId, selectedClipIds: new Set([id]), selectedNoteIds: new Set() });
    await committed;
  }

  /** The topmost clip at a tick. */
  private clipAt(trackId: EntityId, tick: number): NoteClip | undefined {
    return trackNotes(this.songNow(), trackId, this.host.crdt).clips
      .filter((c) => tick >= c.startTick && tick < c.endTick)
      .at(-1);
  }

  /** Adds a note one grid step long, at the grid line before `tick`, and a clip if none is there. */
  async addNote(trackId: EntityId, tick: number, pitch: number): Promise<EntityId | null> {
    if (!this.canEdit || this.songNow().tracks[trackId]?.kind !== "midi") return null;
    const grid = this.host.gridTicks();
    const home = this.clipAt(trackId, tick);
    const made = home ? null : this.clipWrites(trackId, tick);
    const clipStart = home?.startTick ?? made!.startTick;
    if (home && (notesByClip(this.songNow()).get(home.clip.id)?.length ?? 0) >= MAX_NOTES_PER_CLIP) {
      this.host.notify("error", "Clip is full");
      return null;
    }
    const at = Math.max(clipStart, grid === null ? Math.round(tick) : Math.floor(tick / grid) * grid);
    const id = generateUuidV7();
    const committed = this.host.commit("Add note", [
      ...(made?.writes ?? []),
      noteWrite(id, {
        clip_id: home?.clip.id ?? made!.id,
        start_tick: at - clipStart + (home?.clip.offset_ticks ?? 0),
        length_ticks: grid ?? DEFAULT_GRID_TICKS,
        pitch,
        velocity: DEFAULT_VELOCITY,
        deleted: false,
      }),
    ]);
    this.select([id]);
    await committed;
    return id;
  }

  /**
   * Paints one or more notes from a draw-mode stroke in ONE atomic `ChangeBatch` (and ONE undo
   * step), creating MIDI clip(s) for any uncovered gaps while staying within `MAX_WRITES_PER_BATCH`.
   */
  async paintNotes(trackId: EntityId, rawNotes: readonly PaintedNote[]): Promise<EntityId[]> {
    const song = this.songNow();
    if (!this.canEdit || rawNotes.length === 0 || song.tracks[trackId]?.kind !== "midi") return [];
    const sorted = [...rawNotes].sort((a, b) => a.startTick - b.startTick);
    const existingClips = trackNotes(song, trackId, this.host.crdt).clips;
    const noteCounts = new Map<EntityId, number>();
    for (const [clipId, list] of notesByClip(song)) noteCounts.set(clipId, list.length);
    const createdClips: Array<{ id: EntityId; startTick: number; endTick: number }> = [];
    const writes: CellWriteDto[] = [];
    const ids: EntityId[] = [];
    const bar = ticksPerBar(song);
    let clipFullNotified = false;

    const findOrCreateClip = (
      noteIdx: number,
      startTick: number,
    ): { id: EntityId; startTick: number; offsetTicks: number } | null => {
      const existing = existingClips.filter((c) => startTick >= c.startTick && startTick < c.endTick).at(-1);
      if (existing) {
        return { id: existing.clip.id, startTick: existing.startTick, offsetTicks: existing.clip.offset_ticks };
      }
      // A clip that starts off the grid, inside this step: the note starts with it.
      const later = existingClips.find((c) => c.startTick > startTick && c.startTick < startTick + sorted[noteIdx].lengthTicks);
      if (later) return { id: later.clip.id, startTick: later.startTick, offsetTicks: later.clip.offset_ticks };
      const created = createdClips.find((c) => startTick >= c.startTick && startTick < c.endTick);
      if (created) return { id: created.id, startTick: created.startTick, offsetTicks: 0 };

      // Span all contiguous uncovered painted notes before the next existing clip, aligned to bars.
      let gapStart = Math.floor(startTick / bar) * bar;
      let maxEnd = startTick + Math.max(1, sorted[noteIdx].lengthTicks);
      let nextClipStart = Infinity;
      for (const c of existingClips) {
        if (c.endTick <= startTick) gapStart = Math.max(gapStart, c.endTick);
        if (c.startTick > startTick) nextClipStart = Math.min(nextClipStart, c.startTick);
      }
      for (const c of createdClips) {
        if (c.endTick <= startTick) gapStart = Math.max(gapStart, c.endTick);
        if (c.startTick > startTick) nextClipStart = Math.min(nextClipStart, c.startTick);
      }
      for (let j = noteIdx + 1; j < sorted.length; j += 1) {
        const n = sorted[j];
        if (n.startTick >= nextClipStart) break;
        maxEnd = Math.max(maxEnd, n.startTick + Math.max(1, n.lengthTicks));
      }
      let gapEnd = Math.max(gapStart + bar, Math.ceil(maxEnd / bar) * bar);
      if (nextClipStart < Infinity) gapEnd = Math.min(gapEnd, nextClipStart);
      if (gapEnd <= startTick) gapEnd = startTick + Math.max(1, sorted[noteIdx].lengthTicks);

      if (writes.length + WRITES_PER_MIDI_CLIP + 1 > MAX_WRITES_PER_BATCH) return null;
      const clipId = generateUuidV7();
      writes.push(
        ...newMidiClipWrites(clipId, {
          trackId,
          name: song.tracks[trackId].name,
          startTick: gapStart,
          lengthTicks: gapEnd - gapStart,
        }),
      );
      createdClips.push({ id: clipId, startTick: gapStart, endTick: gapEnd });
      noteCounts.set(clipId, 0);
      return { id: clipId, startTick: gapStart, offsetTicks: 0 };
    };

    for (let i = 0; i < sorted.length; i += 1) {
      if (writes.length + 1 > MAX_WRITES_PER_BATCH) break;
      const n = sorted[i];
      const startTick = Math.max(0, Math.round(n.startTick));
      const lengthTicks = Math.max(1, Math.round(n.lengthTicks));
      const pitch = Math.max(0, Math.min(127, Math.round(n.pitch)));
      const velocity = Math.max(1, Math.min(127, Math.round(n.velocity)));
      const home = findOrCreateClip(i, startTick);
      if (!home) break;
      const count = noteCounts.get(home.id) ?? 0;
      if (count >= MAX_NOTES_PER_CLIP) {
        if (!clipFullNotified) {
          this.host.notify("error", "Clip is full");
          clipFullNotified = true;
        }
        continue;
      }
      const id = generateUuidV7();
      const at = Math.max(startTick, home.startTick);
      writes.push(
        noteWrite(id, {
          clip_id: home.id,
          start_tick: at - home.startTick + home.offsetTicks,
          length_ticks: startTick + lengthTicks - at,
          pitch,
          velocity,
          deleted: false,
        }),
      );
      noteCounts.set(home.id, count + 1);
      ids.push(id);
    }

    if (ids.length === 0) return [];
    const committed = this.host.commit(ids.length === 1 ? "Draw note" : "Draw notes", writes);
    this.select(ids);
    await committed;
    return ids;
  }

  /** Moves notes as one block, or copies them there. */
  async shift(notes: readonly PlacedNote[], ticks: number, semitones: number, copy = false): Promise<void> {
    const { selectedTrackId } = this.host.getSnapshot();
    if (!this.canEdit || !selectedTrackId || notes.length === 0) return;
    const by = clampShift(notes, pitchRangeOf(this.songNow(), selectedTrackId), ticks, semitones);
    if (by.ticks === 0 && by.semitones === 0) return;
    const moved = ({ note }: PlacedNote) => ({
      start_tick: note.start_tick + by.ticks,
      pitch: note.pitch + by.semitones,
    });
    if (!copy) {
      const label = by.ticks === 0 ? "Transpose" : "Move";
      return this.change(`${label} ${notes.length === 1 ? "note" : "notes"}`, notes, moved);
    }
    const ids: EntityId[] = [];
    const writes = notes.map((placed) => {
      const id = generateUuidV7();
      ids.push(id);
      return noteWrite(id, { ...placed.note, ...moved(placed) });
    });
    const committed = this.host.commit("Copy notes", writes);
    this.select(ids.filter((id) => this.songNow().notes[id]));
    await committed;
  }

  transpose(semitones: number): Promise<void> {
    return this.shift(this.targets(), 0, semitones);
  }

  nudge(direction: -1 | 1): Promise<void> {
    return this.shift(this.selected(), direction * (this.host.gridTicks() ?? DEFAULT_GRID_TICKS), 0);
  }

  /** Changes every length by the same amount. */
  resize(notes: readonly PlacedNote[], ticks: number): Promise<void> {
    return this.change("Resize notes", notes, ({ note }) => ({
      length_ticks: Math.max(1, note.length_ticks + ticks),
    }));
  }

  setVelocities(velocities: ReadonlyMap<EntityId, number>, notes: readonly PlacedNote[]): Promise<void> {
    return this.change("Velocity", notes, ({ note }) => ({ velocity: velocities.get(note.id) ?? note.velocity }));
  }

  quantize(): Promise<void> {
    const grid = this.host.gridTicks() ?? DEFAULT_GRID_TICKS;
    const strength = this.host.getSnapshot().quantizeStrengthPct / 100;
    return this.change("Quantize", this.targets(), (placed) => ({
      start_tick: placed.note.start_tick + quantizedStart(placed, grid, strength) - placed.startTick,
    }));
  }

  setQuantizeStrength(percent: number): void {
    this.host.updateState({ quantizeStrengthPct: Math.min(100, Math.max(0, Math.round(percent))) });
  }

  async delete(notes: readonly PlacedNote[] = this.selected()): Promise<void> {
    const committed = this.change(notes.length === 1 ? "Delete note" : "Delete notes", notes, () => ({ deleted: true }));
    this.select([]);
    await committed;
  }

  /** Notes in song ticks, as notes of a clip whose content starts at `contentTick`. */
  private takenNoteWrites(notes: readonly TakenNote[], clipId: EntityId, contentTick: number): CellWriteDto[] {
    return notes.map((n) =>
      noteWrite(generateUuidV7(), {
        clip_id: clipId,
        start_tick: n.startTick - contentTick,
        length_ticks: n.lengthTicks,
        pitch: n.pitch,
        velocity: n.velocity,
        deleted: false,
      }),
    );
  }

  private audibleClipsIn(trackId: EntityId, startTick: number, endTick: number): ClipDto[] {
    const { crdt } = this.host;
    const [startSample, endSample] = [crdt.tickToSample(startTick), crdt.tickToSample(endTick)];
    return Object.values(this.songNow().clips).filter(
      (c) =>
        !c.deleted &&
        !c.mute &&
        c.track_id === trackId &&
        crdt.tickToSample(clipStartTick(c, crdt)) < endSample &&
        startSample < clipEndSample(c, crdt),
    );
  }

  /** Commits a take: a new clip whose overlapped neighbours are muted, or an overdub. */
  async commitTake(take: NoteTake, notes: readonly TakenNote[], endTick: number): Promise<void> {
    const { trackId, punchInTick } = take;
    const song = this.songNow();
    const { autoMuteOverlappedClips, overdub, takeLoop } = this.host.getSnapshot();
    if (takeLoop) {
      if (overdub) {
        const span = { startTick: Math.min(takeLoop.startTick, punchInTick), endTick: takeLoop.endTick };
        return this.commitOverdub(trackId, punchInTick, layeredNotes(notes, takeLoop), span);
      }
      return this.commitPasses(take, notes, endTick, takeLoop);
    }
    const beat = ticksPerBeat(song);
    const takeEnd = Math.max(punchInTick + 1, Math.ceil(endTick / beat) * beat);
    if (overdub) return this.commitOverdub(trackId, punchInTick, notes, { startTick: punchInTick, endTick: takeEnd });

    const overlapped = autoMuteOverlappedClips ? this.audibleClipsIn(trackId, punchInTick, takeEnd) : [];
    await this.commitClip(trackId, notes, { startTick: punchInTick, endTick: takeEnd }, muteWrites(overlapped));
  }

  /** Adds notes to the clip at the punch-in, or makes one over `span` if none is there. */
  private async commitOverdub(
    trackId: EntityId,
    punchInTick: number,
    notes: readonly TakenNote[],
    span: { startTick: number; endTick: number },
  ): Promise<void> {
    const song = this.songNow();
    const home = this.clipAt(trackId, punchInTick);
    // After a wrap, notes may be before a clip that starts inside the loop.
    if (home && home.startTick <= span.startTick) {
      if ((notesByClip(song).get(home.clip.id)?.length ?? 0) + notes.length > MAX_NOTES_PER_CLIP) {
        this.host.notify("error", "Clip is full");
        return;
      }
      const grown = notes.some((n) => n.startTick >= home.endTick)
        ? [
            cellWrite(TableId.Clip, home.clip.id, ClipField.LengthTicks, {
              type: "u64",
              value: span.endTick - home.startTick,
            }),
          ]
        : [];
      const committed = this.host.commit("Overdub", [
        ...grown,
        ...this.takenNoteWrites(notes, home.clip.id, home.startTick - home.clip.offset_ticks),
      ]);
      this.host.updateState({ selectedClipIds: new Set([home.clip.id]), selectedNoteIds: new Set() });
      await committed;
      return;
    }

    await this.commitClip(trackId, notes, span);
  }

  private async commitClip(
    trackId: EntityId,
    notes: readonly TakenNote[],
    { startTick, endTick }: { startTick: number; endTick: number },
    mutes: readonly CellWriteDto[] = [],
  ): Promise<void> {
    const clipId = generateUuidV7();
    const name = nextTakeName(this.songNow(), trackId);
    const committed = this.host.commit("Record take", [
      ...newMidiClipWrites(clipId, { trackId, name, startTick, lengthTicks: endTick - startTick }),
      ...mutes,
      ...this.takenNoteWrites(notes, clipId, startTick),
    ]);
    this.host.updateState({ selectedClipIds: new Set([clipId]), selectedNoteIds: new Set() });
    await committed;
  }

  /** One clip for each pass of the loop that has notes. Only the last one is audible. */
  private async commitPasses(
    { trackId, punchInTick }: NoteTake,
    notes: readonly TakenNote[],
    endTick: number,
    loop: TakeLoop,
  ): Promise<void> {
    const song = this.songNow();
    const all = notePasses(notes, loop, { punchInTick, endTick, beatTicks: ticksPerBeat(song) });
    if (all.length === 0) {
      this.host.notify("info", "No notes recorded");
      return;
    }
    const muted = new Set(
      this.host.getSnapshot().autoMuteOverlappedClips
        ? all.flatMap((p) => this.audibleClipsIn(trackId, p.startTick, p.endTick))
        : [],
    );
    const passes = fittingPasses(all, song, muted.size);
    if (passes.length < all.length) this.host.notify("info", droppedNotice(passes.length));
    const names = takeNames(song, trackId, passes.length);
    const clipIds = passes.map(() => generateUuidV7());
    const committed = this.host.commit("Record take", [
      ...passes.flatMap(({ startTick, endTick: end }, i) =>
        newMidiClipWrites(clipIds[i], {
          trackId,
          name: names[i],
          startTick,
          mute: i < passes.length - 1,
          lengthTicks: end - startTick,
        }),
      ),
      ...muteWrites(muted),
      ...passes.flatMap((p, i) => this.takenNoteWrites(p.notes, clipIds[i], p.startTick)),
    ]);
    this.host.updateState({ selectedClipIds: new Set([clipIds.at(-1)!]), selectedNoteIds: new Set() });
    await committed;
  }
}
