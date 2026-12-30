/**
 * MIDI files in (ADR 0009 §2.10). What a file becomes in the song is planned in Rust, by the same
 * code as in `daw import`; here the plan turns into edits.
 */

import {
  MAX_WRITES_PER_BATCH,
  NIL_ENTITY_ID,
  SongMetaField,
  TableId,
  TempoEventField,
  type CellValueDto,
  type CellWriteDto,
  type EntityId,
  type MidiImportPlan,
  type MidiInstrument,
  type SongStateDto,
} from "../contracts";
import { TRACK_PALETTE } from "../ui/tokens";
import { curveTag } from "./curves";
import { generateUuidV7, rankAfter } from "./id";
import { DRUMS_URI, SAMPLER_URI, SYNTH_URI } from "./notes";
import { orderedTracks } from "./tracks";
import { cellWrite, newMidiClipWrites, newPluginWrites, newTrackWrites, noteWrite } from "./writes";

/** Same as `daw_midi::MAX_FILE_BYTES`; checked before the file is read. */
export const MAX_MIDI_FILE_BYTES = 4 * 1024 * 1024;

/** For the `accept` of a file input. */
export const IMPORT_ACCEPT = "audio/*,.mid,.midi";

const INSTRUMENT_URIS: Record<MidiInstrument, string> = { synth: SYNTH_URI, piano: SAMPLER_URI, drums: DRUMS_URI };

export const isMidiFile = (file: File): boolean =>
  /\.midi?$/i.test(file.name) || /^audio\/(x-)?midi?$/i.test(file.type);

export const withoutExtension = (fileName: string): string => fileName.replace(/\.[^.]+$/, "");

/** Everything but the notes comes first, so that a part of an import never has notes without a clip. */
export function midiImportWrites(
  song: SongStateDto,
  plan: MidiImportPlan,
): { writes: CellWriteDto[]; clipIds: EntityId[]; trackIds: EntityId[] } {
  const writes: CellWriteDto[] = [];
  const notes: CellWriteDto[] = [];
  if (plan.tempos) writes.push(...tempoWrites(song, plan.tempos));
  if (plan.time_signature) {
    const [num, den] = plan.time_signature;
    const write = (field: number, value: number) =>
      cellWrite(TableId.SongMeta, NIL_ENTITY_ID, field, { type: "u8", value });
    writes.push(write(SongMetaField.TimeSigNum, num), write(SongMetaField.TimeSigDen, den));
  }

  const others = orderedTracks(song).filter((t) => t.kind !== "master");
  let rank = others[others.length - 1]?.rank ?? null;
  let trackCount = others.length;
  const clipIds: EntityId[] = [];
  const trackIds: EntityId[] = [];
  for (const part of plan.parts) {
    const trackId = part.track_id ?? generateUuidV7();
    if (!part.track_id) {
      rank = rankAfter(rank);
      writes.push(
        ...newTrackWrites(trackId, {
          name: part.name,
          kind: "midi",
          rank,
          // The last palette entry, Slate, is Master's.
          colorRgb: TRACK_PALETTE[trackCount % (TRACK_PALETTE.length - 1)].rgb24,
          outputTrackId: song.meta.master_track_id,
        }),
        ...newPluginWrites(generateUuidV7(), {
          trackId,
          slotRank: rankAfter(null),
          uri: INSTRUMENT_URIS[part.instrument],
        }),
      );
      trackCount += 1;
    }
    const clipId = generateUuidV7();
    writes.push(
      ...newMidiClipWrites(clipId, {
        trackId,
        name: part.name,
        startTick: part.start_tick,
        lengthTicks: part.length_ticks,
      }),
    );
    for (const note of part.notes) {
      notes.push(noteWrite(generateUuidV7(), { ...note, clip_id: clipId, deleted: false }));
    }
    clipIds.push(clipId);
    trackIds.push(trackId);
  }
  return { writes: [...writes, ...notes], clipIds, trackIds };
}

/** Replaces the tempo of the song. The change at its start stays the same entity. */
function tempoWrites(song: SongStateDto, tempos: readonly (readonly [tick: number, bpmMilli: number])[]): CellWriteDto[] {
  const live = Object.values(song.tempo_events).filter((e) => !e.deleted);
  const first = live.find((e) => e.tick === 0)?.id;
  const write = (id: EntityId, field: number, value: CellValueDto) => cellWrite(TableId.TempoEvent, id, field, value);
  return [
    ...live
      .filter((e) => e.id !== first)
      .map((e) => write(e.id, TempoEventField.Deleted, { type: "bool", value: true })),
    ...tempos.flatMap(([tick, bpmMilli]) => {
      const id = tick === 0 && first ? first : generateUuidV7();
      return [
        write(id, TempoEventField.Tick, { type: "u64", value: tick }),
        write(id, TempoEventField.BpmMilli, { type: "u32", value: bpmMilli }),
        write(id, TempoEventField.Curve, { type: "enum_tag", value: curveTag("step") }),
        write(id, TempoEventField.Deleted, { type: "bool", value: false }),
      ];
    }),
  ];
}

/** Batches of at most `MAX_WRITES_PER_BATCH`, with the fields of an entity together. */
export function splitWrites(writes: readonly CellWriteDto[]): CellWriteDto[][] {
  const batches: CellWriteDto[][] = [];
  for (let at = 0; at < writes.length; ) {
    let end = Math.min(at + MAX_WRITES_PER_BATCH, writes.length);
    // The server refuses a new entity whose fields are spread over two batches.
    while (end < writes.length && writes[end][0].entity_id === writes[end - 1][0].entity_id) end -= 1;
    if (end === at) end = Math.min(at + MAX_WRITES_PER_BATCH, writes.length);
    batches.push(writes.slice(at, end));
    at = end;
  }
  return batches;
}

/** What the import did, and what it left out. */
export function midiImportNotice(plan: MidiImportPlan, undoSteps: number): string {
  const count = plan.parts.length;
  return [
    `Imported ${count} MIDI ${count === 1 ? "clip" : "clips"}`,
    ...(plan.tempos || plan.time_signature ? ["tempo set"] : []),
    ...(plan.skipped_controllers ? ["controllers skipped"] : []),
    ...(plan.notes_without_pad > 0 ? [`${plan.notes_without_pad} drum notes silent`] : []),
    ...(undoSteps > 1 ? [`${undoSteps} undo steps`] : []),
  ].join(" · ");
}
