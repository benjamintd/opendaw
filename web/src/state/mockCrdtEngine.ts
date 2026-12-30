/**
 * In-memory TypeScript `CrdtEnginePort`: cell-level LWW merge, materialization and the
 * selective undo rules of ADR 0002 §2.6. Used by the demo and tests; live sessions
 * use `wasmCrdtEngine.ts`. Its compiled graph is a placeholder.
 */

import {
  BUILTIN_PLUGINS,
  CANONICAL_SAMPLE_RATE_HZ,
  FULL_GROOVE_AMOUNT_BP,
  MAX_PLUGINS_PER_TRACK,
  NIL_ENTITY_ID,
  PPQ,
  TableId,
  pluginParamKey,
  type AudioAssetDto,
  type AudioQuantizePlan,
  type AudioQuantizeRequest,
  type CellEntryDto,
  type CellKeyDto,
  type CellValueDto,
  type CellWriteDto,
  type ChangeBatchDto,
  type CompileDiagnosticDto,
  type CrdtEnginePort,
  type DeltaDto,
  type EntityId,
  type GrooveModeDto,
  type HlcDto,
  type MidiImportPlan,
  type PluginDescriptorDto,
  type SongStateDto,
} from "../contracts";
import { trackGroove } from "./grooves";
import { compareByRankAndId, generateUuidV7, truncateUtf8 } from "./id";
import { planAudioQuantize } from "./mockAudioQuantize";
import { TempoMap } from "./tempoMap";
import { noteWrite } from "./writes";

type CellType = CellValueDto["type"];

interface FieldSpec {
  /** What an absent cell means, in a table where it may be absent. */
  readonly fallback?: string | number | boolean | GrooveModeDto | null;
  readonly name: string;
  readonly type: CellType;
  /** Names of `enum_tag` values, indexed by tag. */
  readonly tags?: readonly string[];
}

const f = (name: string, type: CellType, tags?: readonly string[]): FieldSpec => ({
  name,
  type,
  ...(tags ? { tags } : {}),
});

const CURVE_TAGS = ["linear", "step", "exponential", "logarithmic", "smooth"] as const;

/** DTO fields of each entity table, indexed by wire `field_id`. */
const ENTITY_TABLES = [
  {
    table: TableId.TempoEvent,
    collection: "tempo_events",
    fields: [f("tick", "u64"), f("bpm_milli", "u32"), f("deleted", "bool"), { ...f("curve", "enum_tag", CURVE_TAGS), fallback: "step" }],
  },
  {
    table: TableId.Track,
    collection: "tracks",
    fields: [
      f("name", "str"),
      f("kind", "enum_tag", ["audio", "bus", "master", "midi"]),
      f("rank", "rank"),
      f("color_rgb", "u32"),
      f("gain_db", "finite_f32"),
      f("pan", "finite_f32"),
      f("mute", "bool"),
      f("solo", "bool"),
      f("output_track_id", "opt_entity_id"),
      f("deleted", "bool"),
      { ...f("groove_mode", "groove_mode"), fallback: { type: "inherit" } },
    ],
  },
  {
    table: TableId.Clip,
    collection: "clips",
    fields: [
      f("track_id", "entity_id"),
      f("name", "str"),
      f("start", "timeline_pos"),
      f("mute", "bool"),
      f("kind", "enum_tag", ["audio", "midi"]),
      f("asset_hash", "asset_hash"),
      f("asset_offset_samples", "u64"),
      f("length_samples", "u64"),
      f("gain_db", "finite_f32"),
      f("fade_in_samples", "u32"),
      f("fade_out_samples", "u32"),
      f("deleted", "bool"),
      f("length_ticks", "u64"),
      f("offset_ticks", "u64"),
    ],
  },
  {
    table: TableId.Plugin,
    collection: "plugins",
    fields: [
      f("track_id", "entity_id"),
      f("slot_rank", "rank"),
      f("plugin_uri", "str"),
      f("bypass", "bool"),
      f("deleted", "bool"),
      { ...f("sidechain_track_id", "opt_entity_id"), fallback: null },
      { ...f("sidechain_pre_fader", "bool"), fallback: false },
    ],
  },
  {
    table: TableId.Automation,
    collection: "automation_points",
    fields: [
      f("target", "automation_target"),
      f("tick", "u64"),
      f("value", "finite_f32"),
      f("curve", "enum_tag", CURVE_TAGS),
      f("deleted", "bool"),
    ],
  },
  {
    table: TableId.Route,
    collection: "routes",
    fields: [
      f("src_track_id", "entity_id"),
      f("dst_track_id", "entity_id"),
      f("gain_db", "finite_f32"),
      f("pre_fader", "bool"),
      f("mute", "bool"),
      f("deleted", "bool"),
    ],
  },
  {
    table: TableId.Marker,
    collection: "markers",
    fields: [f("tick", "u64"), f("name", "str"), f("color_rgb", "u32"), f("deleted", "bool")],
  },
  {
    table: TableId.Groove,
    collection: "grooves",
    fields: [
      f("name", "str"),
      f("base_ticks", "u32"),
      f("steps", "groove_steps"),
      f("quantize_bp", "u32"),
      f("timing_bp", "u32"),
      f("random_bp", "u32"),
      f("velocity_bp", "i32"),
      f("deleted", "bool"),
    ],
  },
] as const satisfies ReadonlyArray<{
  table: TableId;
  collection: keyof SongStateDto;
  fields: readonly FieldSpec[];
}>;

const AUDIO_CLIP_FIELDS = new Set([
  "asset_hash",
  "asset_offset_samples",
  "length_samples",
  "gain_db",
  "fade_in_samples",
  "fade_out_samples",
]);
const MIDI_CLIP_FIELDS = new Set(["length_ticks", "offset_ticks"]);

/** Clips have only the fields of their kind. */
function appliesTo(spec: FieldSpec, table: TableId, dto: Record<string, unknown>): boolean {
  if (table !== TableId.Clip) return true;
  return !(dto.kind === "midi" ? AUDIO_CLIP_FIELDS : MIDI_CLIP_FIELDS).has(spec.name);
}

const META_FIELDS: readonly FieldSpec[] = [
  f("title", "str"),
  f("sample_rate_hz", "u32"),
  f("ppq", "u32"),
  f("time_sig_num", "u8"),
  f("time_sig_den", "u8"),
  f("master_track_id", "entity_id"),
  // `createEmptySongState` has the same values, for the cells that are absent.
  { ...f("default_groove_id", "opt_entity_id"), fallback: null },
  { ...f("groove_amount_bp", "u32"), fallback: FULL_GROOVE_AMOUNT_BP },
];

const TABLE_BY_ID = new Map<TableId, (typeof ENTITY_TABLES)[number]>(ENTITY_TABLES.map((t) => [t.table, t]));

function specOf(key: CellKeyDto): FieldSpec | undefined {
  return (key.table === TableId.SongMeta ? META_FIELDS : TABLE_BY_ID.get(key.table)?.fields)?.[key.field_id];
}

const SEED_HLC: HlcDto = { wall_ms: 0, counter: 0, actor_id: NIL_ENTITY_ID };

function toWire(spec: FieldSpec, value: unknown): CellValueDto {
  const wire = spec.tags ? Math.max(0, spec.tags.indexOf(value as string)) : value;
  return { type: spec.type, value: wire } as CellValueDto;
}

function fromWire(spec: FieldSpec, cell: CellValueDto): unknown {
  if (cell.type === "unset") return undefined;
  return spec.tags ? spec.tags[cell.value as number] : cell.value;
}

function cellId(key: CellKeyDto): string {
  return `${key.table}:${key.entity_id}:${key.field_id}`;
}

function compareHlc(a: HlcDto, b: HlcDto): number {
  return (
    a.wall_ms - b.wall_ms ||
    a.counter - b.counter ||
    (a.actor_id < b.actor_id ? -1 : a.actor_id > b.actor_id ? 1 : 0)
  );
}

function sameHlc(a: HlcDto, b: HlcDto): boolean {
  return compareHlc(a, b) === 0;
}

function revertBatch(label: string, writes: CellWriteDto[]): ChangeBatchDto {
  return {
    batch_id: generateUuidV7(),
    hlc: SEED_HLC, // placeholder: the sync client stamps every batch
    label: truncateUtf8(label, 128),
    assets: [],
    writes,
  };
}

function songToWrites(song: SongStateDto): CellWriteDto[] {
  const writes: CellWriteDto[] = META_FIELDS.map((spec, field_id) => [
    { table: TableId.SongMeta, entity_id: NIL_ENTITY_ID, field_id },
    toWire(spec, (song.meta as unknown as Record<string, unknown>)[spec.name]),
  ]);
  for (const { table, collection, fields } of ENTITY_TABLES) {
    for (const [entity_id, dto] of Object.entries(song[collection])) {
      const values = dto as unknown as Record<string, unknown>;
      fields.forEach((spec, field_id) => {
        if (appliesTo(spec, table, values)) writes.push([{ table, entity_id, field_id }, toWire(spec, values[spec.name])]);
      });
    }
  }
  for (const note of Object.values(song.notes)) writes.push(noteWrite(note.id, note));
  for (const [key, value] of Object.entries(song.plugin_params)) {
    const [entity_id, paramId] = key.split(":") as [string, string];
    writes.push([
      { table: TableId.PluginParam, entity_id, field_id: Number(paramId) },
      { type: "finite_f32", value },
    ]);
  }
  for (const [key, value] of Object.entries(song.pad_samples)) {
    const [entity_id, pad] = key.split(":") as [string, string];
    writes.push([
      { table: TableId.PadSample, entity_id, field_id: Number(pad) },
      { type: "asset_hash", value },
    ]);
  }
  return writes;
}

export function createEmptySongState(): SongStateDto {
  return {
    meta: {
      title: "",
      sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
      ppq: PPQ,
      time_sig_num: 4,
      time_sig_den: 4,
      master_track_id: NIL_ENTITY_ID,
      default_groove_id: null,
      groove_amount_bp: FULL_GROOVE_AMOUNT_BP,
    },
    tempo_events: {},
    tracks: {},
    audio_assets: {},
    clips: {},
    plugins: {},
    plugin_params: {},
    pad_samples: {},
    automation_points: {},
    routes: {},
    notes: {},
    markers: {},
    grooves: {},
  };
}

interface WrittenCell {
  key: CellKeyDto;
  /** What the cell held, or would hold, without this batch. */
  prev: CellEntryDto | null;
  /**
   * HLC of the cell while this batch's value is the current one. Undoing a newer own batch
   * brings the value back under a fresh HLC; without following it, undoing two edits of one
   * fader would skip the second as a conflict.
   */
  stamp: HlcDto;
}

interface LocalBatch {
  batchId: EntityId;
  /** Label of the original edit, without any `Undo:`/`Redo:` prefix. */
  label: string;
  hlc: HlcDto;
  cells: WrittenCell[];
  acked: boolean;
  /** Set on batches built by undo/redo: the step they reverted. */
  reverts: PendingRevert | null;
  /** Cells of older steps whose stamp this batch moved, to move back if it is discarded. */
  restamped: Array<{ cell: WrittenCell; from: HlcDto }>;
}

type Direction = "undo" | "redo";

interface PendingRevert {
  batchId: EntityId;
  direction: Direction;
  target: LocalBatch;
}

const MAX_HISTORY_STEPS = 500;
const OPPOSITE: Record<Direction, Direction> = { undo: "redo", redo: "undo" };

function pushBounded<T>(list: T[], item: T): void {
  if (list.length >= MAX_HISTORY_STEPS) list.shift();
  list.push(item);
}

export class MockCrdtEngine implements CrdtEnginePort {
  private readonly cells = new Map<string, CellEntryDto>();
  private readonly assets = new Map<string, AudioAssetDto>();
  private song: SongStateDto | null = null;
  private tempo: TempoMap | null = null;

  /** Recent local batches, oldest first. */
  private applied: LocalBatch[] = [];
  private readonly stacks: Record<Direction, LocalBatch[]> = { undo: [], redo: [] };
  /** Built by undo/redo but not applied yet; only applying it moves the stacks. */
  private pendingRevert: PendingRevert | null = null;

  constructor(
    initialState: SongStateDto = createEmptySongState(),
    private readonly extraDiagnostics: CompileDiagnosticDto[] = [],
  ) {
    // An empty song has no cells yet: the server's seed must win every one of them.
    if (initialState.meta.master_track_id !== NIL_ENTITY_ID) {
      for (const [key, value] of songToWrites(initialState)) this.putCell({ key, value, hlc: SEED_HLC });
    }
    this.mergeAssets(Object.values(initialState.audio_assets));
  }

  getBuiltinPlugins(): readonly PluginDescriptorDto[] {
    return BUILTIN_PLUGINS;
  }

  /** The same object until the next change, then a new one, so callers may compare by identity. */
  getSongState(): SongStateDto {
    return (this.song ??= this.materialize());
  }

  tickToSample(tick: number): number {
    return this.tempoMap().tickToSample(tick);
  }

  sampleToTick(sample: number): number {
    return this.tempoMap().sampleToTick(sample);
  }

  mergeDelta(delta: DeltaDto): void {
    this.mergeAssets(delta.assets);
    for (const entry of delta.cells) if (!this.mergeCell(entry)) this.absorbBeneathLocal(entry);
    this.invalidate();
  }

  applyLocalBatch(batch: ChangeBatchDto): void {
    this.mergeAssets(batch.assets);
    this.invalidate();
    const earlier = this.applied.find((b) => b.batchId === batch.batch_id);
    if (earlier) {
      this.restamp(earlier, batch);
      return;
    }
    const reverts = this.pendingRevert?.batchId === batch.batch_id ? this.pendingRevert : null;
    const local: LocalBatch = {
      batchId: batch.batch_id,
      label: reverts?.target.label ?? batch.label,
      hlc: batch.hlc,
      cells: this.writeCells(batch),
      acked: false,
      reverts,
      restamped: [],
    };
    pushBounded(this.applied, local);
    if (reverts) this.moveBetweenStacks(local, reverts);
    else if (local.cells.length > 0) {
      pushBounded(this.stacks.undo, local);
      this.stacks.redo = [];
    }
  }

  discardLocalBatch(batchId: EntityId): boolean {
    const at = this.applied.findIndex((b) => b.batchId === batchId && !b.acked);
    if (at < 0) return false;
    const [batch] = this.applied.splice(at, 1);
    this.rollBack(batch);
    // Newer local batches must not bring the discarded value back when they are undone.
    for (const cell of this.historyCells()) {
      const mine = cell.prev && sameHlc(cell.prev.hlc, batch.hlc) && batch.cells.find((c) => cellId(c.key) === cellId(cell.key));
      if (mine) cell.prev = mine.prev;
    }
    for (const { cell, from } of batch.restamped) cell.stamp = from;
    for (const direction of ["undo", "redo"] as const) {
      this.stacks[direction] = this.stacks[direction].filter((b) => b !== batch);
    }
    if (batch.reverts) this.stacks[batch.reverts.direction].push(batch.reverts.target);
    this.invalidate();
    return true;
  }

  ackLocalBatch(batchId: EntityId): boolean {
    const batch = this.applied.find((b) => b.batchId === batchId);
    if (!batch || batch.acked) return false;
    batch.acked = true;
    return true;
  }

  buildSelectiveUndo(): ChangeBatchDto | null {
    return this.buildFrom("undo");
  }

  buildSelectiveRedo(): ChangeBatchDto | null {
    return this.buildFrom("redo");
  }

  canUndo(): boolean {
    return this.stacks.undo.some((b) => this.revertWrites(b).writes.length > 0);
  }

  canRedo(): boolean {
    return this.stacks.redo.some((b) => this.revertWrites(b).writes.length > 0);
  }

  planAudioQuantize(request: AudioQuantizeRequest): AudioQuantizePlan {
    return planAudioQuantize(this.getSongState(), this, request);
  }

  planMidiImport(): MidiImportPlan {
    throw new Error("MIDI files aren't in the demo");
  }

  exportMidi(): Uint8Array {
    throw new Error("MIDI files aren't in the demo");
  }

  /** Only Rust knows how a groove moves notes. Here they stay where they are. */
  groovedNotes(trackId: EntityId): ReturnType<CrdtEnginePort["groovedNotes"]> {
    const song = this.getSongState();
    const track = song.tracks[trackId];
    if (!track || !trackGroove(song, track)) return null;
    const notes = Object.values(song.notes).filter((n) => !n.deleted && song.clips[n.clip_id]?.track_id === trackId);
    return Object.fromEntries(notes.map((n) => [n.id, [n.start_tick, n.velocity] as const]));
  }

  compileGraph(_opts: Parameters<CrdtEnginePort["compileGraph"]>[0]): {
    binaryGraph: Uint8Array;
    trackSlotById: ReadonlyMap<EntityId, number>;
    diagnostics: CompileDiagnosticDto[];
  } {
    const song = this.getSongState();
    const tracks = Object.values(song.tracks)
      .filter((t) => !t.deleted)
      .sort(compareByRankAndId);
    const diagnostics = [...this.extraDiagnostics];
    const pluginCounts = new Map<EntityId, number>();
    for (const plugin of Object.values(song.plugins)) {
      if (plugin.deleted) continue;
      pluginCounts.set(plugin.track_id, (pluginCounts.get(plugin.track_id) ?? 0) + 1);
      if (!BUILTIN_PLUGINS.some((p) => p.uri === plugin.plugin_uri)) {
        diagnostics.push({ kind: "UnavailablePlugin", entityId: plugin.id, message: plugin.plugin_uri });
      }
    }
    for (const [entityId, count] of pluginCounts) {
      if (count > MAX_PLUGINS_PER_TRACK) {
        diagnostics.push({ kind: "LimitExceeded", entityId, message: `${count} / ${MAX_PLUGINS_PER_TRACK} plugins` });
      }
    }
    return {
      binaryGraph: new Uint8Array(16),
      trackSlotById: new Map(tracks.map((t, slot) => [t.id, slot])),
      diagnostics,
    };
  }

  /** Reverts any applied batch, standing in for the server's `RevertBatch` in the demo. */
  buildRevertOf(batchId: EntityId, label: string): { batch: ChangeBatchDto; skippedConflicts: number } | null {
    const batch = this.applied.find((b) => b.batchId === batchId);
    if (!batch) return null;
    const { writes, skippedConflicts } = this.revertWrites(batch);
    return { batch: revertBatch(label, writes), skippedConflicts };
  }

  private buildFrom(direction: Direction): ChangeBatchDto | null {
    const stack = this.stacks[direction];
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      const target = stack[i];
      const { writes } = this.revertWrites(target);
      if (writes.length === 0) continue; // overwritten by others since
      const batch = revertBatch(`${direction === "undo" ? "Undo" : "Redo"}: ${target.label}`, writes);
      this.pendingRevert = { batchId: batch.batch_id, direction, target };
      return batch;
    }
    return null;
  }

  private moveBetweenStacks(local: LocalBatch, { direction, target }: PendingRevert): void {
    this.pendingRevert = null;
    const stack = this.stacks[direction];
    // Steps above the target had nothing left to revert, and never will.
    stack.length = Math.max(0, stack.indexOf(target));
    // The older step that wrote the restored value owns it again, under the new stamp.
    for (const written of local.cells) {
      const id = cellId(written.key);
      const restored = target.cells.find((c) => cellId(c.key) === id)?.prev?.hlc;
      for (const cell of stack.flatMap((b) => b.cells)) {
        if (!restored || cellId(cell.key) !== id || !sameHlc(cell.stamp, restored)) continue;
        local.restamped.push({ cell, from: cell.stamp });
        cell.stamp = local.hlc;
      }
    }
    pushBounded(this.stacks[OPPOSITE[direction]], local);
  }

  /** The four cell-revert rules of ADR 0002 §2.6. */
  private revertWrites(batch: LocalBatch): { writes: CellWriteDto[]; skippedConflicts: number } {
    const isDeletedField = (key: CellKeyDto) =>
      TABLE_BY_ID.get(key.table)?.fields[key.field_id]?.name === "deleted";
    const created = new Set(
      batch.cells.filter(({ key, prev }) => prev === null && isDeletedField(key)).map(({ key }) => key.entity_id),
    );
    const writes: CellWriteDto[] = [];
    let skippedConflicts = 0;
    for (const { key, prev, stamp } of batch.cells) {
      const current = this.cells.get(cellId(key));
      if (!current || !sameHlc(current.hlc, stamp)) skippedConflicts += 1;
      else if (created.has(key.entity_id)) {
        if (isDeletedField(key)) writes.push([key, { type: "bool", value: true }]);
      } else if (prev !== null) writes.push([key, prev.value]);
      else if (key.table === TableId.PluginParam || key.table === TableId.PadSample) writes.push([key, { type: "unset" }]);
      else if (specOf(key)?.fallback !== undefined) writes.push([key, toWire(specOf(key)!, specOf(key)!.fallback)]);
      else if (current.value.type === "note") writes.push(noteWrite(key.entity_id, { ...current.value.value, deleted: true }));
      else skippedConflicts += 1;
    }
    return { writes, skippedConflicts };
  }

  /** Merges a batch's writes and returns the ones that won. */
  private writeCells(batch: ChangeBatchDto): WrittenCell[] {
    const won: WrittenCell[] = [];
    for (const [key, value] of batch.writes) {
      const prev = this.cells.get(cellId(key)) ?? null;
      if (this.mergeCell({ key, value, hlc: batch.hlc })) won.push({ key, prev, stamp: batch.hlc });
    }
    return won;
  }

  /** The first stamp was never accepted, so it is taken back before the new one is applied. */
  private restamp(earlier: LocalBatch, batch: ChangeBatchDto): void {
    const oldHlc = earlier.hlc;
    if (sameHlc(oldHlc, batch.hlc)) return;
    this.rollBack(earlier);
    const won = this.writeCells(batch);
    earlier.hlc = batch.hlc;
    for (const cell of won) {
      if (!earlier.cells.some((c) => cellId(c.key) === cellId(cell.key))) earlier.cells.push(cell);
    }
    for (const cell of this.historyCells()) {
      if (sameHlc(cell.stamp, oldHlc)) cell.stamp = batch.hlc;
      if (cell.prev && sameHlc(cell.prev.hlc, oldHlc)) cell.prev = { ...cell.prev, hlc: batch.hlc };
    }
  }

  private rollBack(batch: LocalBatch): void {
    for (const { key, prev } of batch.cells) {
      const id = cellId(key);
      const current = this.cells.get(id);
      if (!current || !sameHlc(current.hlc, batch.hlc)) continue;
      if (prev) this.cells.set(id, prev);
      else this.cells.delete(id);
    }
  }

  /**
   * A remote cell that lost to an optimistic local one is what everybody else sees if that
   * local batch is rejected, so it becomes the value to go back to.
   */
  private absorbBeneathLocal(entry: CellEntryDto): void {
    const id = cellId(entry.key);
    let above = this.cells.get(id)?.hlc;
    while (above && compareHlc(entry.hlc, above) < 0) {
      const holder: HlcDto = above;
      const written = this.applied
        .find((b) => sameHlc(b.hlc, holder))
        ?.cells.find((c) => cellId(c.key) === id);
      if (!written) return;
      if (!written.prev || compareHlc(entry.hlc, written.prev.hlc) > 0) {
        written.prev = entry;
        return;
      }
      above = written.prev.hlc;
    }
  }

  private historyCells(): Set<WrittenCell> {
    return new Set([...this.applied, ...this.stacks.undo, ...this.stacks.redo].flatMap((b) => b.cells));
  }

  private mergeCell(incoming: CellEntryDto): boolean {
    const current = this.cells.get(cellId(incoming.key));
    if (current && compareHlc(incoming.hlc, current.hlc) <= 0) return false;
    this.putCell(incoming);
    return true;
  }

  private putCell(entry: CellEntryDto): void {
    this.cells.set(cellId(entry.key), entry);
  }

  private mergeAssets(incoming: readonly AudioAssetDto[]): void {
    for (const asset of incoming) {
      const current = this.assets.get(asset.hash);
      if (!current || asset.peaks_hash > current.peaks_hash) this.assets.set(asset.hash, asset);
    }
  }

  private invalidate(): void {
    this.song = null;
    this.tempo = null;
  }

  private tempoMap(): TempoMap {
    return (this.tempo ??= TempoMap.fromEvents(Object.values(this.getSongState().tempo_events)));
  }

  /** Entities with missing fields are left out, as in `daw_crdt::materialize`. */
  private materialize(): SongStateDto {
    const song = createEmptySongState();
    song.audio_assets = Object.fromEntries(this.assets);
    const partial = new Map<TableId, Map<EntityId, Record<string, unknown>>>();
    for (const { key, value } of this.cells.values()) {
      if (key.table === TableId.SongMeta) {
        const spec = META_FIELDS[key.field_id];
        if (spec) Object.assign(song.meta, { [spec.name]: fromWire(spec, value) });
        continue;
      }
      if (key.table === TableId.PluginParam) {
        if (value.type === "finite_f32") song.plugin_params[pluginParamKey(key.entity_id, key.field_id)] = value.value;
        continue;
      }
      if (key.table === TableId.PadSample) {
        if (value.type === "asset_hash") song.pad_samples[`${key.entity_id}:${key.field_id}`] = value.value;
        continue;
      }
      if (value.type === "note") {
        song.notes[key.entity_id] = { id: key.entity_id, ...value.value };
        continue;
      }
      const spec: FieldSpec | undefined = TABLE_BY_ID.get(key.table)?.fields[key.field_id];
      if (!spec) continue;
      let entities = partial.get(key.table);
      if (!entities) partial.set(key.table, (entities = new Map()));
      let dto = entities.get(key.entity_id);
      if (!dto) entities.set(key.entity_id, (dto = { id: key.entity_id }));
      dto[spec.name] = fromWire(spec, value);
    }
    for (const { table, collection, fields } of ENTITY_TABLES) {
      for (const dto of partial.get(table)?.values() ?? []) {
        for (const { name, fallback } of fields) if (fallback !== undefined) dto[name] ??= fallback;
      }
      const complete = [...(partial.get(table) ?? [])].filter(([, dto]) =>
        fields.every((spec) => dto[spec.name] !== undefined || !appliesTo(spec, table, dto)),
      );
      Object.assign(song, { [collection]: Object.fromEntries(complete) });
    }
    return song;
  }
}
