/** Single files from the menus: the notes of a clip, a track or the song, and the audio of a clip. */

import type { AudioClipDto, ClipDto, EntityId, MidiExportScope, SongStateDto, TrackDto } from "../../contracts";
import type { DawController } from "../../state/dawStore";
import { tempoMapOf } from "../../state/tempoChanges";
import { computeExportChunkNeeds, sanitizeExportSlug, saveExportBlobOrFile, startBrowserExport } from "./exportJob";

export const MIDI_MIME = "audio/midi";

/** A track in the center plays this much quieter (constant power), which a clip's own file must not. */
const CENTER_PAN_LOSS_DB = 10 * Math.log10(2);
/** Long enough for a browser that is still copying the file. */
const SCRATCH_KEPT_MS = 60_000;

const errorText = (error: unknown): string => (error instanceof Error && error.message ? error.message : "retry");

/** Name and content of the MIDI file for `scope`. Throws, with a text for users, if nothing plays. */
export function midiFile(controller: DawController, scope: MidiExportScope): { filename: string; blob: Blob } {
  const { song } = controller.getSnapshot();
  const name =
    scope.type === "song"
      ? song.meta.title
      : (scope.type === "track" ? song.tracks : song.clips)[scope.value]?.name;
  const bytes = controller.crdt.exportMidi(scope);
  return {
    filename: `${sanitizeExportSlug(name ?? "", scope.type)}.mid`,
    blob: new Blob([new Uint8Array(bytes)], { type: MIDI_MIME }),
  };
}

/** Viewers may do this too: it changes nothing. */
export async function saveMidiFile(controller: DawController, scope: MidiExportScope): Promise<void> {
  try {
    const { filename, blob } = midiFile(controller, scope);
    await saveExportBlobOrFile(blob, filename);
  } catch (error) {
    controller.notify("error", `Export failed — ${errorText(error)}`);
  }
}

/**
 * A song that is only this clip, from its start. Its gain and fades are there, and nothing else:
 * no plugins, no fader, no automation.
 */
export function soloClipSong(song: SongStateDto, clip: AudioClipDto): { song: SongStateDto; trackId: EntityId } {
  const master = song.tracks[song.meta.master_track_id];
  const plain = { gain_db: 0, pan: 0, mute: false, solo: false, deleted: false };
  const track: TrackDto = {
    ...song.tracks[clip.track_id],
    ...plain,
    kind: "audio",
    gain_db: CENTER_PAN_LOSS_DB,
    output_track_id: master.id,
  };
  const asset = song.audio_assets[clip.asset_hash];
  return {
    trackId: track.id,
    song: {
      ...song,
      tracks: { [master.id]: { ...master, ...plain }, [track.id]: track },
      audio_assets: asset ? { [clip.asset_hash]: asset } : {},
      clips: { [clip.id]: { ...clip, start: { type: "samples", value: 0 }, mute: false } },
      plugins: {},
      plugin_params: {},
      automation_points: {},
      routes: {},
      notes: {},
      pad_samples: {},
      markers: {},
    },
  };
}

/** Renders the clip as a 24-bit WAV and saves it. A muted clip too, such as a take that is not chosen. */
export async function saveClipAudio(controller: DawController, clip: AudioClipDto): Promise<void> {
  const { song, trackId } = soloClipSong(controller.getSnapshot().song, clip);
  const tempo = tempoMapOf(song);
  const needs = computeExportChunkNeeds(song, tempo, 0, clip.length_samples, 0, trackId);
  if (!needs.ok) {
    controller.notify("error", needs.error);
    return;
  }
  controller.notify("info", "Exporting clip…");
  const { apiBaseUrl, songId, token } = controller.getExportSessionConfig();
  try {
    const result = await startBrowserExport({
      mode: "track",
      // The worker compiles `songStateJson` instead.
      graphBytes: new Uint8Array(),
      startSample: 0,
      endSample: clip.length_samples,
      format: "wav24",
      selectedTrackId: trackId,
      songStateJson: JSON.stringify(song),
      chunkNeeds: needs.needs,
      filename: `${sanitizeExportSlug(clip.name, "clip")}.wav`,
      apiBaseUrl,
      songId,
      token,
      onProgress: () => undefined,
    }).promise;
    controller.dismissNotice();
    try {
      await result.save();
    } finally {
      setTimeout(() => void result.cleanup(), SCRATCH_KEPT_MS);
    }
    const peak = result.metrics.truePeakDbtp;
    if (peak !== null && peak > 0) controller.notify("info", "Clip is over 0 dB — lower its gain");
  } catch (error) {
    controller.notify("error", `Export failed — ${errorText(error)}`);
  }
}

export const saveClip = (controller: DawController, clip: ClipDto): Promise<void> =>
  clip.kind === "midi"
    ? saveMidiFile(controller, { type: "clip", value: clip.id })
    : saveClipAudio(controller, clip);
