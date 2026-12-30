/**
 * Hearing a sound of the browser before it is loaded (PRD 0024 §3). It plays a few notes in a song of
 * its own, which the engine renders apart, so nothing here can reach the user's song or its tracks.
 */

import {
  CANONICAL_SAMPLE_RATE_HZ,
  PPQ,
  type AudioEnginePort,
  type AuditionRequest,
  type CrdtEnginePort,
  type NoteDto,
  type SongStateDto,
} from "../contracts";
import type { DawUiSnapshot } from "./dawStore";
import { evenlySpacedRanks, generateUuidV7 } from "./id";
import { DRUMS_URI } from "./notes";
import { MASTER_TRACK_COLOR_RGB } from "../ui/tokens";
import type { PatchDevice, PatchItem } from "./patches";
import { isPatch, presetValues, type SoundItem } from "./presets";
import { presetCategory, type SoundCategory } from "./soundCategories";

const MUTED_STORAGE_KEY = "garageblood:audition-muted";
const DEFAULT_BPM_MILLI = 120_000;
/** Longer than the notes, for the sound's own end and the tail of its effects. */
const TAIL_MS = 1_200;

/** `[startMs, lengthMs, pitch, velocity]` */
type Phrase = ReadonlyArray<readonly [number, number, number, number]>;

const chord = (pitches: readonly number[], lengthMs: number): Phrase => pitches.map((p) => [0, lengthMs, p, 90]);
const line = (pitches: readonly number[], stepMs: number, lengthMs: number): Phrase =>
  pitches.map((p, i) => [i * stepMs, lengthMs, p, 100]);

const CHORD = chord([57, 60, 64, 67], 900);
const BEAT: Phrase = [
  ...line([36, 38, 36, 38], 400, 200),
  ...line([42, 42, 42, 42, 42, 42, 42, 46], 200, 100),
];
const PHRASES: Partial<Record<SoundCategory, Phrase>> = {
  Bass: line([33, 45, 36], 350, 300),
  Drums: BEAT,
  Strings: chord([57, 60, 64, 67], 1_600),
  Brass: chord([57, 60, 64], 700),
  Leads: line([69, 72, 76], 300, 270),
  Pads: chord([57, 60, 64, 67], 1_600),
  Plucks: line([57, 64, 69, 72], 180, 150),
  "FX & Risers": chord([48], 2_400),
};

export function phraseFor(category: SoundCategory | null, instrumentUri: string): Phrase {
  if (instrumentUri === DRUMS_URI) return BEAT;
  return (category && PHRASES[category]) ?? CHORD;
}

/** A song that has nothing but the phrase, on one track with the devices, at the tempo of the user's song. */
export function auditionSong(
  from: SongStateDto,
  devices: readonly PatchDevice[],
  phrase: Phrase,
  crdt: CrdtEnginePort,
): AuditionRequest {
  const [masterId, trackId, clipId, tempoId] = Array.from({ length: 4 }, generateUuidV7);
  const first = Object.values(from.tempo_events).find((e) => !e.deleted && e.tick === 0);
  const bpmMilli = first?.bpm_milli ?? DEFAULT_BPM_MILLI;
  const ticks = (ms: number) => Math.max(1, Math.round((ms * bpmMilli * PPQ) / 60_000_000));
  const endMs = Math.max(...phrase.map(([start, length]) => start + length));

  const track = { rank: evenlySpacedRanks(1)[0], gain_db: 0, pan: 0, mute: false, solo: false, deleted: false };
  const song: SongStateDto = {
    meta: { ...from.meta, title: "", master_track_id: masterId },
    tempo_events: { [tempoId]: { id: tempoId, tick: 0, bpm_milli: bpmMilli, curve: "step", deleted: false } },
    tracks: {
      [masterId]: { ...track, id: masterId, name: "Master", kind: "master", color_rgb: MASTER_TRACK_COLOR_RGB, output_track_id: null, groove_mode: { type: "none" } },
      [trackId]: { ...track, id: trackId, name: "Audition", kind: "midi", color_rgb: 0, output_track_id: masterId, groove_mode: { type: "none" } },
    },
    audio_assets: {},
    clips: {
      [clipId]: {
        id: clipId,
        track_id: trackId,
        name: "",
        start: { type: "ticks", value: 0 },
        mute: false,
        kind: "midi",
        length_ticks: ticks(endMs),
        offset_ticks: 0,
        deleted: false,
      },
    },
    plugins: {},
    plugin_params: {},
    pad_samples: {},
    automation_points: {},
    routes: {},
    notes: {},
    markers: {},
    grooves: {},
  };
  const ranks = evenlySpacedRanks(devices.length);
  devices.forEach((device, i) => {
    const plugin = crdt.getBuiltinPlugins().find((d) => d.uri === device.plugin_uri);
    if (!plugin) return;
    const id = generateUuidV7();
    song.plugins[id] = {
      id,
      track_id: trackId,
      slot_rank: ranks[i],
      plugin_uri: plugin.uri,
      bypass: device.bypass ?? false,
      deleted: false,
      sidechain_track_id: null,
      sidechain_pre_fader: false,
    };
    for (const { paramId, value } of presetValues(plugin, device.params)) song.plugin_params[`${id}:${paramId}`] = value;
  });
  for (const [startMs, lengthMs, pitch, velocity] of phrase) {
    const id = generateUuidV7();
    const note: NoteDto = {
      id,
      clip_id: clipId,
      start_tick: startMs === 0 ? 0 : ticks(startMs),
      length_ticks: ticks(lengthMs),
      pitch,
      velocity,
      deleted: false,
    };
    song.notes[id] = note;
  }
  return { song, trackId, lengthSamples: Math.round(((endMs + TAIL_MS) / 1000) * CANONICAL_SAMPLE_RATE_HZ) };
}

export interface AuditionerHost {
  audio: Pick<AudioEnginePort, "audition" | "stopAudition">;
  crdt: CrdtEnginePort;
  storage: Pick<Storage, "getItem" | "setItem"> | null;
  getSnapshot(): DawUiSnapshot;
  updateState(partial: Partial<DawUiSnapshot>): void;
}

/** A preview would sound over these, or get into the recording. */
const isBusy = (s: DawUiSnapshot) => s.isPlaying || s.recordingPhase !== "idle" || s.isCalibrating;

export class Auditioner {
  private isSounding = false;

  constructor(private readonly host: AuditionerHost) {}

  loadMuted(): boolean {
    try {
      return this.host.storage?.getItem(MUTED_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  }

  toggleMuted(): void {
    const auditionMuted = !this.host.getSnapshot().auditionMuted;
    this.host.updateState({ auditionMuted });
    try {
      this.host.storage?.setItem(MUTED_STORAGE_KEY, auditionMuted ? "1" : "0");
    } catch {
      // Then it is as before next time.
    }
  }

  /** Effects have nothing to play. */
  play(item: SoundItem): void {
    const snapshot = this.host.getSnapshot();
    this.stop();
    if (!snapshot.booted || snapshot.auditionMuted || isBusy(snapshot)) return;
    const devices: PatchItem["devices"] = isPatch(item)
      ? item.devices
      : [{ plugin_uri: item.pluginUri, params: item.params }];
    const plugins = this.host.crdt.getBuiltinPlugins();
    const instrument = devices
      .map((d) => plugins.find((p) => p.uri === d.plugin_uri))
      .find((p) => p?.category === "instrument");
    if (!instrument) return;
    const category = isPatch(item) ? (item.category as SoundCategory | undefined) : presetCategory(instrument, item);
    this.isSounding = true;
    this.host.audio.audition(
      auditionSong(snapshot.song, devices, phraseFor(category ?? null, instrument.uri), this.host.crdt),
    );
  }

  stop(): void {
    if (!this.isSounding) return;
    this.isSounding = false;
    this.host.audio.stopAudition();
  }

  /** To be called on every change of the state. */
  sync(): void {
    const snapshot = this.host.getSnapshot();
    if (snapshot.auditionMuted || !snapshot.browserOpen || isBusy(snapshot)) this.stop();
  }
}
