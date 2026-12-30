/**
 * The song's groove pool (PRD 0020 §2.6): which groove a track plays, and edits to grooves. How a
 * groove moves a note is up to Rust, through `CrdtEnginePort.groovedNotes`.
 */

import {
  FACTORY_GROOVES,
  FULL_GROOVE_AMOUNT_BP,
  GrooveField,
  MAX_GROOVES,
  MAX_GROOVE_AMOUNT_BP,
  NIL_ENTITY_ID,
  SongMetaField,
  TableId,
  TrackField,
  type CellValueDto,
  type CellWriteDto,
  type CrdtEnginePort,
  type EntityId,
  type FactoryGrooveDto,
  type GrooveDto,
  type GrooveModeDto,
  type GroovePreviewDto,
  type SongStateDto,
  type TrackDto,
} from "../contracts";
import type { DawUiSnapshot } from "./dawStore";
import { MAX_NAME_BYTES, generateUuidV7, truncateUtf8 } from "./id";
import { splitWrites } from "./midiFiles";
import { trackNotes, type TrackNotes } from "./notes";
import { memoBySong } from "./tracks";
import { cellWrite, newGrooveWrites, noteWrite } from "./writes";

/** Grid divisions, as `daw` names them. */
export const GROOVE_BASES = [
  { value: 120, label: "1/32" },
  { value: 160, label: "1/16T" },
  { value: 240, label: "1/16" },
  { value: 320, label: "1/8T" },
  { value: 480, label: "1/8" },
  { value: 960, label: "1/4" },
] as const;

/** The settings of a groove that have a slider, in percent. */
export const GROOVE_PARAMS = [
  { key: "quantize_bp", label: "Quantize", min: 0, max: 100, defaultPct: 0 },
  { key: "timing_bp", label: "Timing", min: 0, max: 100, defaultPct: 100 },
  { key: "random_bp", label: "Random", min: 0, max: 100, defaultPct: 0 },
  { key: "velocity_bp", label: "Velocity", min: -100, max: 100, defaultPct: 0 },
] as const;
export type GrooveParam = (typeof GROOVE_PARAMS)[number]["key"];

export const MAX_GROOVE_AMOUNT_PCT = MAX_GROOVE_AMOUNT_BP / 100;
export const DEFAULT_GROOVE_AMOUNT_PCT = FULL_GROOVE_AMOUNT_BP / 100;

/** The grooves of the song by name. */
export const poolGrooves = memoBySong((song): readonly GrooveDto[] =>
  Object.values(song.grooves)
    .filter((g) => !g.deleted)
    .sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1)),
);

const liveGroove = (song: SongStateDto, id: EntityId | null): GrooveDto | null => {
  const groove = id === null ? undefined : song.grooves[id];
  return groove && !groove.deleted ? groove : null;
};

export const songGroove = (song: SongStateDto): GrooveDto | null => liveGroove(song, song.meta.default_groove_id);

/** The groove that a track plays: one that is gone means straight timing, not the song's (`effective_groove` in Rust). */
export function trackGroove(song: SongStateDto, track: TrackDto): GrooveDto | null {
  if (track.kind !== "midi" || track.groove_mode.type === "none") return null;
  return track.groove_mode.type === "inherit" ? songGroove(song) : liveGroove(song, track.groove_mode.value);
}

/** Whether the song uses any groove. */
export const hasActiveGroove = memoBySong(
  (song) =>
    songGroove(song) !== null || Object.values(song.tracks).some((t) => !t.deleted && trackGroove(song, t) !== null),
);

/** Who gets a groove that is picked. */
export type GrooveTarget = { kind: "song" } | { kind: "track"; trackId: EntityId | null };

/** The track of the target, if a groove can be given to it. */
export function targetTrack(song: SongStateDto, target: GrooveTarget): TrackDto | null {
  const track = target.kind === "track" && target.trackId ? song.tracks[target.trackId] : undefined;
  return track && !track.deleted && track.kind === "midi" ? track : null;
}

/** The groove that the target has of its own. A track that inherits has none. */
export function assignedGroove(song: SongStateDto, target: GrooveTarget): GrooveDto | null {
  if (target.kind === "song") return songGroove(song);
  const mode = targetTrack(song, target)?.groove_mode;
  return mode?.type === "custom" ? liveGroove(song, mode.value) : null;
}

export interface GrooveEditorHost {
  readonly crdt: CrdtEnginePort;
  getSnapshot(): DawUiSnapshot;
  notify(level: "info" | "error", text: string): void;
  /** One atomic batch. It is applied, and compiled, before this returns. */
  commit(label: string, writes: CellWriteDto[], groupId?: EntityId): Promise<boolean>;
  /** Compiles the song with `previewForGraph`. */
  pushGraph(): void;
}

/** A slider that is held. Percentages are in basis points. */
type GrooveDrag = { kind: "amount"; bp: number } | { kind: "param"; grooveId: EntityId; key: GrooveParam; bp: number };

/** A compile for each move of the pointer would be more than can be heard. */
const PREVIEW_INTERVAL_MS = 50;

export class GrooveEditor {
  private drag: GrooveDrag | null = null;
  /** The drag as it is heard: up to one interval behind. */
  private heard: GrooveDrag | null = null;
  private previewTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPushMs = -Infinity;
  private onsetCache: { content: TrackNotes; drag: GrooveDrag | null; onsets: Float64Array | null } | null = null;

  constructor(private readonly host: GrooveEditorHost) {}

  private get canEdit(): boolean {
    return this.host.getSnapshot().role === "editor";
  }

  private song(): SongStateDto {
    return this.host.crdt.getSongState();
  }

  dispose(): void {
    if (this.previewTimer !== null) clearTimeout(this.previewTimer);
    this.previewTimer = null;
    this.drag = this.heard = null;
  }

  // ─── Choosing ──────────────────────────────────────────────────────────────

  /**
   * Gives a groove of the pool, or a factory one, to a track or to the song. Like `daw groove apply`, it uses
   * the groove of that name if the pool has one, with the changes made to it. Returns its id.
   */
  async apply(source: { factoryName: string } | { grooveId: EntityId }, target: GrooveTarget): Promise<EntityId | null> {
    if (!this.canEdit) return null;
    const song = this.song();
    const track = targetTrack(song, target);
    if (target.kind === "track" && !track) {
      this.host.notify("info", "Select an instrument track");
      return null;
    }
    const assigned = assignedGroove(song, target);
    const writes: CellWriteDto[] = [];
    let groove: { id: EntityId; name: string } | null;
    if ("grooveId" in source) {
      groove = liveGroove(song, source.grooveId);
    } else {
      const { factoryName: name } = source;
      groove = assigned?.name === name ? assigned : (poolGrooves(song).find((g) => g.name === name) ?? null);
      const factory = groove ? undefined : FACTORY_GROOVES.find((g) => g.name === name);
      if (factory) {
        if (poolGrooves(song).length >= MAX_GROOVES) {
          this.host.notify("error", "Groove pool is full");
          return null;
        }
        groove = { id: generateUuidV7(), name };
        writes.push(...newGrooveWrites(groove.id, factory));
      }
    }
    if (!groove) return null;
    // A second click changes nothing, and makes no undo step.
    if (assigned?.id === groove.id) return groove.id;
    writes.push(track ? modeWrite(track.id, { type: "custom", value: groove.id }) : defaultWrite(groove.id));
    await this.host.commit(`Groove ${groove.name}`, writes);
    return groove.id;
  }

  /** A groove that was dragged onto a track. */
  async drop({ name, grooveId }: { name: string; grooveId: EntityId | null }, trackId: EntityId): Promise<void> {
    await this.apply(grooveId === null ? { factoryName: name } : { grooveId }, { kind: "track", trackId });
  }

  async setTrackMode(trackId: EntityId, mode: GrooveModeDto): Promise<void> {
    if (mode.type === "custom") return void (await this.apply({ grooveId: mode.value }, { kind: "track", trackId }));
    const track = targetTrack(this.song(), { kind: "track", trackId });
    if (!track || track.groove_mode.type === mode.type) return;
    await this.host.commit(mode.type === "none" ? "Groove none" : "Groove inherit", [modeWrite(trackId, mode)]);
  }

  async clearSongGroove(): Promise<void> {
    if (this.song().meta.default_groove_id !== null) await this.host.commit("Song groove none", [defaultWrite(null)]);
  }

  // ─── The pool ──────────────────────────────────────────────────────────────

  private async setField(id: EntityId, label: string, field: number, value: CellValueDto): Promise<void> {
    await this.host.commit(label, [cellWrite(TableId.Groove, id, field, value)]);
  }

  async setBase(id: EntityId, baseTicks: number): Promise<void> {
    const groove = liveGroove(this.song(), id);
    const base = GROOVE_BASES.find((b) => b.value === baseTicks);
    if (!groove || !base || groove.base_ticks === baseTicks) return;
    await this.setField(id, `${groove.name} · Base ${base.label}`, GrooveField.BaseTicks, { type: "u32", value: baseTicks });
  }

  async rename(id: EntityId, text: string): Promise<void> {
    const name = truncateUtf8(text.trim(), MAX_NAME_BYTES);
    const groove = liveGroove(this.song(), id);
    if (!groove || !name || name === groove.name) return;
    await this.setField(id, "Rename groove", GrooveField.Name, { type: "str", value: name });
  }

  /** Tracks that use it play straight from then on, until it is undone. */
  async delete(id: EntityId): Promise<void> {
    const groove = liveGroove(this.song(), id);
    if (groove) await this.setField(id, `Delete groove ${groove.name}`, GrooveField.Deleted, { type: "bool", value: true });
  }

  // ─── Sliders ───────────────────────────────────────────────────────────────

  /** Lets a new value of a slider be heard. Nobody else gets it before `release`. */
  dragParam(grooveId: EntityId, key: GrooveParam, percent: number): void {
    this.move({ kind: "param", grooveId, key, bp: Math.round(percent * 100) });
  }

  dragAmount(percent: number): void {
    this.move({ kind: "amount", bp: Math.round(percent * 100) });
  }

  private move(drag: GrooveDrag): void {
    if (!this.canEdit) return;
    this.drag = drag;
    if (this.previewTimer !== null) return;
    const waitMs = this.lastPushMs + PREVIEW_INTERVAL_MS - performance.now();
    if (waitMs <= 0) this.push();
    else this.previewTimer = setTimeout(() => this.push(), waitMs);
  }

  private push(): void {
    if (this.previewTimer !== null) clearTimeout(this.previewTimer);
    this.previewTimer = null;
    this.lastPushMs = performance.now();
    this.host.pushGraph();
  }

  /** Keeps what the slider was left at, as one undo step. */
  async release(): Promise<void> {
    const { drag } = this;
    if (!drag) return;
    if (this.previewTimer !== null) clearTimeout(this.previewTimer);
    this.previewTimer = null;
    this.drag = null;
    const edit = this.canEdit ? this.dragEdit(drag) : null;
    // Back at the start, or refused: then the graph still has the preview.
    if (!edit || !(await this.host.commit(edit.label, [edit.write]))) this.host.pushGraph();
  }

  private dragEdit(drag: GrooveDrag): { label: string; write: CellWriteDto } | null {
    const song = this.song();
    if (drag.kind === "amount") {
      if (song.meta.groove_amount_bp === drag.bp) return null;
      const value: CellValueDto = { type: "u32", value: drag.bp };
      return {
        label: `Global groove ${drag.bp / 100}%`,
        write: cellWrite(TableId.SongMeta, NIL_ENTITY_ID, SongMetaField.GrooveAmountBp, value),
      };
    }
    const groove = liveGroove(song, drag.grooveId);
    if (!groove || groove[drag.key] === drag.bp) return null;
    const { label } = GROOVE_PARAMS.find((p) => p.key === drag.key)!;
    return {
      label: `${groove.name} · ${label} ${drag.bp / 100}%`,
      write: cellWrite(TableId.Groove, groove.id, PARAM_FIELDS[drag.key], {
        type: drag.key === "velocity_bp" ? "i32" : "u32",
        value: drag.bp,
      }),
    };
  }

  /** What the slider in hand changes, for the graph that is being compiled. The ghosts then show the same. */
  previewForGraph(): GroovePreviewDto | null {
    this.heard = this.drag;
    return this.preview(this.heard);
  }

  private preview(drag: GrooveDrag | null): GroovePreviewDto | null {
    if (!drag) return null;
    if (drag.kind === "amount") return { amount_bp: drag.bp };
    const groove = liveGroove(this.song(), drag.grooveId);
    return groove && { groove: { ...groove, [drag.key]: drag.bp } };
  }

  // ─── Notes ─────────────────────────────────────────────────────────────────

  /**
   * The song tick at which each of the track's notes is heard, in the order of `trackNotes`, or `null` without a
   * groove. Computed once for each change of the song or of a slider, as the piano roll asks in every frame.
   */
  onsets(trackId: EntityId): Float64Array | null {
    const { crdt } = this.host;
    const content = trackNotes(this.song(), trackId, crdt);
    if (this.onsetCache?.content !== content || this.onsetCache.drag !== this.heard) {
      const grooved = crdt.groovedNotes(trackId, this.preview(this.heard));
      const onsets =
        grooved &&
        Float64Array.from(content.notes, ({ note, startTick }) => {
          const played = grooved[note.id];
          return played ? startTick + played[0] - note.start_tick : startTick;
        });
      this.onsetCache = { content, drag: this.heard, onsets };
    }
    return this.onsetCache.onsets;
  }

  /** Writes the groove of a track into its notes, which then play the same without it. */
  async commitTrack(trackId: EntityId): Promise<void> {
    if (!this.canEdit) return;
    void this.release();
    const song = this.song();
    const grooved = this.host.crdt.groovedNotes(trackId, null);
    if (!grooved) return;
    const writes: CellWriteDto[] = [];
    for (const [id, [start_tick, velocity]] of Object.entries(grooved)) {
      const note = song.notes[id];
      if (note.start_tick !== start_tick || note.velocity !== velocity) {
        writes.push(noteWrite(id, { ...note, start_tick, velocity }));
      }
    }
    writes.push(modeWrite(trackId, { type: "none" }));
    const batches = splitWrites(writes);
    // As with a big import, all are applied here at once and the history shows them as one entry.
    const groupId = batches.length > 1 ? generateUuidV7() : undefined;
    const results = await Promise.all(batches.map((batch) => this.host.commit("Commit groove", batch, groupId)));
    const accepted = results.filter(Boolean).length;
    if (accepted > 0 && accepted < batches.length) {
      this.host.notify("error", "Groove partly committed — undo it and retry");
    } else if (accepted > 1) {
      this.host.notify("info", `Groove committed · ${accepted} undo steps`);
    }
  }
}

const PARAM_FIELDS: Readonly<Record<GrooveParam, number>> = {
  quantize_bp: GrooveField.QuantizeBp,
  timing_bp: GrooveField.TimingBp,
  random_bp: GrooveField.RandomBp,
  velocity_bp: GrooveField.VelocityBp,
};

const modeWrite = (trackId: EntityId, value: GrooveModeDto): CellWriteDto =>
  cellWrite(TableId.Track, trackId, TrackField.GrooveMode, { type: "groove_mode", value });

const defaultWrite = (value: EntityId | null): CellWriteDto =>
  cellWrite(TableId.SongMeta, NIL_ENTITY_ID, SongMetaField.DefaultGrooveId, { type: "opt_entity_id", value });

/** A factory groove in the sound browser. */
export interface GrooveItem {
  key: string;
  name: string;
  groove: FactoryGrooveDto;
  userId?: undefined;
}

export const grooveItems = (): GrooveItem[] =>
  FACTORY_GROOVES.map((groove) => ({ key: `groove#${groove.name}`, name: groove.name, groove }));
