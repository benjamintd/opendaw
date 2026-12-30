/** Complete `ChangeBatch` writes for new entities (ADR 0002 §2.3 entity-creation completeness). */

import {
  AutomationField,
  ClipField,
  ClipKindTag,
  GrooveField,
  MarkerField,
  NoteField,
  PluginField,
  RouteField,
  TableId,
  TrackField,
  TrackKindTag,
  type AssetHash,
  type AutomationCurve,
  type AutomationTargetDto,
  type CellValueDto,
  type CellWriteDto,
  type EntityId,
  type GrooveDto,
  type NoteValueDto,
  type TimelinePosDto,
} from "../contracts";
import { curveTag } from "./curves";

export function cellWrite(
  table: TableId,
  entityId: EntityId,
  fieldId: number,
  value: CellValueDto,
): CellWriteDto {
  return [{ table, entity_id: entityId, field_id: fieldId }, value];
}

export function newClipWrites(
  id: EntityId,
  clip: {
    trackId: EntityId;
    name: string;
    start: TimelinePosDto;
    mute?: boolean;
    assetHash: AssetHash;
    assetOffsetSamples: number;
    lengthSamples: number;
    gainDb?: number;
    fadeInSamples?: number;
    fadeOutSamples?: number;
  },
): CellWriteDto[] {
  const write = (field: number, value: CellValueDto) => cellWrite(TableId.Clip, id, field, value);
  return [
    write(ClipField.TrackId, { type: "entity_id", value: clip.trackId }),
    write(ClipField.Name, { type: "str", value: clip.name }),
    write(ClipField.Start, { type: "timeline_pos", value: clip.start }),
    write(ClipField.Mute, { type: "bool", value: clip.mute ?? false }),
    write(ClipField.KindTag, { type: "enum_tag", value: ClipKindTag.Audio }),
    write(ClipField.AssetHash, { type: "asset_hash", value: clip.assetHash }),
    write(ClipField.AssetOffsetSamples, { type: "u64", value: clip.assetOffsetSamples }),
    write(ClipField.LengthSamples, { type: "u64", value: clip.lengthSamples }),
    write(ClipField.GainDb, { type: "finite_f32", value: clip.gainDb ?? 0 }),
    write(ClipField.FadeInSamples, { type: "u32", value: clip.fadeInSamples ?? 0 }),
    write(ClipField.FadeOutSamples, { type: "u32", value: clip.fadeOutSamples ?? 0 }),
    write(ClipField.Deleted, { type: "bool", value: false }),
  ];
}

export function newMidiClipWrites(
  id: EntityId,
  clip: {
    trackId: EntityId;
    name: string;
    startTick: number;
    mute?: boolean;
    lengthTicks: number;
    offsetTicks?: number;
  },
): CellWriteDto[] {
  const write = (field: number, value: CellValueDto) => cellWrite(TableId.Clip, id, field, value);
  return [
    write(ClipField.TrackId, { type: "entity_id", value: clip.trackId }),
    write(ClipField.Name, { type: "str", value: clip.name }),
    write(ClipField.Start, { type: "timeline_pos", value: { type: "ticks", value: clip.startTick } }),
    write(ClipField.Mute, { type: "bool", value: clip.mute ?? false }),
    write(ClipField.KindTag, { type: "enum_tag", value: ClipKindTag.Midi }),
    write(ClipField.Deleted, { type: "bool", value: false }),
    write(ClipField.LengthTicks, { type: "u64", value: clip.lengthTicks }),
    write(ClipField.OffsetTicks, { type: "u64", value: clip.offsetTicks ?? 0 }),
  ];
}

export function noteWrite(id: EntityId, note: NoteValueDto): CellWriteDto {
  // Spelled out, so that a `NoteDto` does not send its `id`.
  const { clip_id, start_tick, length_ticks, pitch, velocity, deleted } = note;
  const value = { clip_id, start_tick, length_ticks, pitch, velocity, deleted };
  return cellWrite(TableId.Note, id, NoteField.Note, { type: "note", value });
}

const KIND_TAGS = { audio: TrackKindTag.Audio, bus: TrackKindTag.Bus, midi: TrackKindTag.Midi } as const;

export function newTrackWrites(
  id: EntityId,
  track: { name: string; kind: keyof typeof KIND_TAGS; rank: string; colorRgb: number; outputTrackId: EntityId | null },
): CellWriteDto[] {
  const write = (field: number, value: CellValueDto) => cellWrite(TableId.Track, id, field, value);
  return [
    write(TrackField.Name, { type: "str", value: track.name }),
    write(TrackField.Kind, {
      type: "enum_tag",
      value: KIND_TAGS[track.kind],
    }),
    write(TrackField.Rank, { type: "rank", value: track.rank }),
    write(TrackField.ColorRgb, { type: "u32", value: track.colorRgb }),
    write(TrackField.GainDb, { type: "finite_f32", value: 0 }),
    write(TrackField.Pan, { type: "finite_f32", value: 0 }),
    write(TrackField.Mute, { type: "bool", value: false }),
    write(TrackField.Solo, { type: "bool", value: false }),
    write(TrackField.OutputTrackId, { type: "opt_entity_id", value: track.outputTrackId }),
    write(TrackField.Deleted, { type: "bool", value: false }),
  ];
}

export function newPluginWrites(
  id: EntityId,
  plugin: { trackId: EntityId; slotRank: string; uri: string },
): CellWriteDto[] {
  const write = (field: number, value: CellValueDto) => cellWrite(TableId.Plugin, id, field, value);
  return [
    write(PluginField.TrackId, { type: "entity_id", value: plugin.trackId }),
    write(PluginField.SlotRank, { type: "rank", value: plugin.slotRank }),
    write(PluginField.PluginUri, { type: "str", value: plugin.uri }),
    write(PluginField.Bypass, { type: "bool", value: false }),
    write(PluginField.Deleted, { type: "bool", value: false }),
  ];
}

export function newRouteWrites(
  id: EntityId,
  route: { srcTrackId: EntityId; dstTrackId: EntityId; gainDb: number },
): CellWriteDto[] {
  const write = (field: number, value: CellValueDto) => cellWrite(TableId.Route, id, field, value);
  return [
    write(RouteField.SrcTrackId, { type: "entity_id", value: route.srcTrackId }),
    write(RouteField.DstTrackId, { type: "entity_id", value: route.dstTrackId }),
    write(RouteField.GainDb, { type: "finite_f32", value: route.gainDb }),
    write(RouteField.PreFader, { type: "bool", value: false }),
    write(RouteField.Mute, { type: "bool", value: false }),
    write(RouteField.Deleted, { type: "bool", value: false }),
  ];
}

export function newAutomationPointWrites(
  id: EntityId,
  point: { target: AutomationTargetDto; tick: number; value: number; curve?: AutomationCurve },
): CellWriteDto[] {
  const write = (field: number, value: CellValueDto) => cellWrite(TableId.Automation, id, field, value);
  const f = Math.fround(point.value);
  return [
    write(AutomationField.Target, { type: "automation_target", value: point.target }),
    write(AutomationField.Tick, { type: "u64", value: Math.max(0, Math.round(point.tick)) }),
    write(AutomationField.Value, { type: "finite_f32", value: Object.is(f, -0) ? 0 : f }),
    write(AutomationField.Curve, {
      type: "enum_tag",
      value: curveTag(point.curve ?? "linear"),
    }),
    write(AutomationField.Deleted, { type: "bool", value: false }),
  ];
}

export function newMarkerWrites(
  id: EntityId,
  marker: { tick: number; name: string; colorRgb: number },
): CellWriteDto[] {
  const write = (field: number, value: CellValueDto) => cellWrite(TableId.Marker, id, field, value);
  return [
    write(MarkerField.Tick, { type: "u64", value: Math.max(0, Math.round(marker.tick)) }),
    write(MarkerField.Name, { type: "str", value: marker.name }),
    write(MarkerField.ColorRgb, { type: "u32", value: marker.colorRgb & 0xffffff }),
    write(MarkerField.Deleted, { type: "bool", value: false }),
  ];
}

export function newGrooveWrites(id: EntityId, groove: Omit<GrooveDto, "id" | "deleted">): CellWriteDto[] {
  const write = (field: number, value: CellValueDto) => cellWrite(TableId.Groove, id, field, value);
  return [
    write(GrooveField.Name, { type: "str", value: groove.name }),
    write(GrooveField.BaseTicks, { type: "u32", value: groove.base_ticks }),
    write(GrooveField.Steps, { type: "groove_steps", value: groove.steps }),
    write(GrooveField.QuantizeBp, { type: "u32", value: groove.quantize_bp }),
    write(GrooveField.TimingBp, { type: "u32", value: groove.timing_bp }),
    write(GrooveField.RandomBp, { type: "u32", value: groove.random_bp }),
    write(GrooveField.VelocityBp, { type: "i32", value: groove.velocity_bp }),
    write(GrooveField.Deleted, { type: "bool", value: false }),
  ];
}
