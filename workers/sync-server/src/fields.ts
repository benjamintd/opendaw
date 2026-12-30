/**
 * Canonical per-table `FieldId` registry.
 *
 * Mirrors the `*_field` modules in `crates/daw-crdt/src/types.rs`: ADR 0001 §2.3
 * declaration order from 0, with `ClipKind::Audio` flattened in place and `ClipKind::Midi` after it.
 */
import * as L from "./limits";
import { utf8Length } from "./bytes";
import { AutomationCurve, ClipKindTag, NIL_ENTITY_ID, TableId, TrackKind, type CellValue } from "./protocol";

export const SongMetaField = {
  Title: 0,
  SampleRateHz: 1,
  Ppq: 2,
  TimeSigNum: 3,
  TimeSigDen: 4,
  MasterTrackId: 5,
  /** This and the next are optional, no groove and 100% if absent: songs from before them have no such cells. */
  DefaultGrooveId: 6,
  GrooveAmountBp: 7,
} as const;
/** `Curve` is optional, `Step` if absent: songs from before it have no such cell. */
export const TempoEventField = { Tick: 0, BpmMilli: 1, Deleted: 2, Curve: 3 } as const;
export const TrackField = {
  Name: 0,
  Kind: 1,
  Rank: 2,
  ColorRgb: 3,
  GainDb: 4,
  Pan: 5,
  Mute: 6,
  Solo: 7,
  OutputTrackId: 8,
  Deleted: 9,
  /** Optional, `inherit` if absent. */
  GrooveMode: 10,
} as const;
export const ClipField = {
  TrackId: 0,
  Name: 1,
  Start: 2,
  Mute: 3,
  KindTag: 4,
  AssetHash: 5,
  AssetOffsetSamples: 6,
  LengthSamples: 7,
  GainDb: 8,
  FadeInSamples: 9,
  FadeOutSamples: 10,
  Deleted: 11,
  LengthTicks: 12,
  OffsetTicks: 13,
} as const;
const SHARED_CLIP_FIELDS = [0, 1, 2, 3, 4, 11];
/** Fields that a new clip of each kind must write. */
export const REQUIRED_CLIP_FIELDS: Readonly<Record<number, ReadonlySet<number>>> = {
  [ClipKindTag.Audio]: new Set([...SHARED_CLIP_FIELDS, 5, 6, 7, 8, 9, 10]),
  [ClipKindTag.Midi]: new Set([...SHARED_CLIP_FIELDS, 12, 13]),
};
/** The sidechain fields are optional, off if absent: songs from before them have no such cells. */
export const PluginField = {
  TrackId: 0,
  SlotRank: 1,
  PluginUri: 2,
  Bypass: 3,
  Deleted: 4,
  SidechainTrackId: 5,
  SidechainPreFader: 6,
} as const;
/** Fields that a new entity may leave out, and what an undo writes to take them back. */
export const OPTIONAL_FIELDS: Partial<Record<TableId, ReadonlyMap<number, CellValue>>> = {
  [TableId.SongMeta]: new Map<number, CellValue>([
    [SongMetaField.DefaultGrooveId, { type: "opt_entity_id", value: null }],
    [SongMetaField.GrooveAmountBp, { type: "u32", value: L.FULL_BP }],
  ]),
  [TableId.Track]: new Map([[TrackField.GrooveMode, { type: "groove_mode", value: { type: "inherit" } }]]),
  [TableId.TempoEvent]: new Map([[TempoEventField.Curve, { type: "enum_tag", value: AutomationCurve.Step }]]),
  [TableId.Plugin]: new Map<number, CellValue>([
    [PluginField.SidechainTrackId, { type: "opt_entity_id", value: null }],
    [PluginField.SidechainPreFader, { type: "bool", value: false }],
  ]),
};
export const AutomationField = { Target: 0, Tick: 1, Value: 2, Curve: 3, Deleted: 4 } as const;
export const RouteField = {
  SrcTrackId: 0,
  DstTrackId: 1,
  GainDb: 2,
  PreFader: 3,
  Mute: 4,
  Deleted: 5,
} as const;
export const MarkerField = {
  Tick: 0,
  Name: 1,
  ColorRgb: 2,
  Deleted: 3,
} as const;

export const GrooveField = {
  Name: 0,
  BaseTicks: 1,
  /** All steps in one cell, so that concurrent edits never mix two patterns. */
  Steps: 2,
  QuantizeBp: 3,
  TimingBp: 4,
  RandomBp: 5,
  VelocityBp: 6,
  Deleted: 7,
} as const;

type ValueOf<T extends CellValue["type"]> = Extract<CellValue, { type: T; value: unknown }>["value"];

export interface FieldSpec {
  readonly type: CellValue["type"];
  /** Domain check, run after the value has been parsed as `type`. */
  readonly isValid: (value: CellValue) => boolean;
}

function field<T extends Exclude<CellValue["type"], "unset">>(
  type: T,
  isValid: (value: ValueOf<T>) => boolean = () => true,
): FieldSpec {
  return {
    type,
    isValid: (cell) => cell.type === type && "value" in cell && isValid(cell.value as ValueOf<T>),
  };
}

const inRange = (min: number, max: number) => (v: number) => v >= min && v <= max;
const text = (minBytes: number, maxBytes: number) =>
  field("str", (v) => {
    const bytes = utf8Length(v);
    return bytes >= minBytes && bytes <= maxBytes;
  });
const tag = (tags: Record<string, number>) => field("enum_tag", (v) => Object.values(tags).includes(v));
const bool = field("bool");
const entity = field("entity_id");

/**
 * Fields indexed by `field_id`. `PluginParam` is open: its field id is a `param_id`. The field id of
 * a `PadSample` is the pad, from 0. The cells of both can be unset.
 */
export const TABLE_FIELDS: Record<TableId, readonly FieldSpec[] | null> = {
  [TableId.SongMeta]: [
    text(0, L.MAX_STRING_BYTES),
    field("u32", (v) => v === L.CANONICAL_SAMPLE_RATE_HZ),
    field("u32", (v) => v === L.PPQ),
    field("u8", inRange(1, L.MAX_TIME_SIG_NUM)),
    field("u8", (v) => L.VALID_TIME_SIG_DENS.includes(v)),
    entity,
    field("opt_entity_id"),
    field("u32", inRange(0, L.MAX_GROOVE_AMOUNT_BP)),
  ],
  [TableId.TempoEvent]: [
    field("u64", inRange(0, L.MAX_SONG_TICKS)),
    field("u32", inRange(L.MIN_BPM_MILLI, L.MAX_BPM_MILLI)),
    bool,
    tag(AutomationCurve),
  ],
  [TableId.Track]: [
    text(0, L.MAX_NAME_BYTES),
    tag(TrackKind),
    field("rank"),
    field("u32", inRange(0, L.MAX_COLOR_RGB)),
    field("finite_f32", inRange(L.MIN_GAIN_DB, L.MAX_TRACK_GAIN_DB)),
    field("finite_f32", inRange(-1, 1)),
    bool,
    bool,
    field("opt_entity_id"),
    bool,
    field("groove_mode"),
  ],
  [TableId.Clip]: [
    entity,
    text(0, L.MAX_NAME_BYTES),
    field("timeline_pos"),
    bool,
    tag(ClipKindTag),
    field("asset_hash"),
    field("u64", inRange(0, L.MAX_ASSET_SAMPLES)),
    field("u64", inRange(1, L.MAX_ASSET_SAMPLES)),
    field("finite_f32", inRange(L.MIN_GAIN_DB, L.MAX_CLIP_GAIN_DB)),
    field("u32"),
    field("u32"),
    bool,
    field("u64", inRange(1, L.MAX_SONG_TICKS)),
    field("u64", inRange(0, L.MAX_SONG_TICKS)),
  ],
  [TableId.Plugin]: [entity, field("rank"), text(1, L.MAX_STRING_BYTES), bool, bool, field("opt_entity_id"), bool],
  [TableId.PluginParam]: null,
  [TableId.PadSample]: null,
  [TableId.Automation]: [
    field("automation_target"),
    field("u64", inRange(0, L.MAX_SONG_TICKS)),
    field("finite_f32"),
    tag(AutomationCurve),
    bool,
  ],
  [TableId.Route]: [
    entity,
    entity,
    field("finite_f32", inRange(L.MIN_GAIN_DB, L.MAX_ROUTE_GAIN_DB)),
    bool,
    bool,
    bool,
  ],
  [TableId.Note]: [
    field(
      "note",
      (n) =>
        n.clip_id !== NIL_ENTITY_ID &&
        inRange(0, L.MAX_SONG_TICKS)(n.start_tick) &&
        inRange(1, L.MAX_SONG_TICKS)(n.length_ticks) &&
        inRange(0, L.MAX_MIDI_VALUE)(n.pitch) &&
        inRange(1, L.MAX_MIDI_VALUE)(n.velocity),
    ),
  ],
  [TableId.Marker]: [
    field("u64", inRange(0, L.MAX_SONG_TICKS)),
    text(1, L.MAX_NAME_BYTES),
    field("u32", inRange(0, L.MAX_COLOR_RGB)),
    bool,
  ],
  [TableId.Groove]: [
    text(1, L.MAX_NAME_BYTES),
    field("u32", (v) => L.VALID_GROOVE_BASE_TICKS.includes(v)),
    field(
      "groove_steps",
      (steps) =>
        inRange(1, L.MAX_GROOVE_STEPS)(steps.length) &&
        steps.every(
          (s) =>
            inRange(-L.MAX_GROOVE_STEP_OFFSET, L.MAX_GROOVE_STEP_OFFSET)(s.tick_offset) &&
            inRange(-L.MAX_MIDI_VALUE, L.MAX_MIDI_VALUE)(s.velocity_delta),
        ),
    ),
    field("u32", inRange(0, L.FULL_BP)),
    field("u32", inRange(0, L.FULL_BP)),
    field("u32", inRange(0, L.FULL_BP)),
    field("i32", inRange(-L.FULL_BP, L.FULL_BP)),
    bool,
  ],
};

/** `Field::Deleted` per table; absent for tables without tombstones. A `Note` has its flag inside the value. */
export const DELETED_FIELD: Partial<Record<TableId, number>> = {
  [TableId.TempoEvent]: TempoEventField.Deleted,
  [TableId.Track]: TrackField.Deleted,
  [TableId.Clip]: ClipField.Deleted,
  [TableId.Plugin]: PluginField.Deleted,
  [TableId.Automation]: AutomationField.Deleted,
  [TableId.Route]: RouteField.Deleted,
  [TableId.Marker]: MarkerField.Deleted,
  [TableId.Groove]: GrooveField.Deleted,
};
