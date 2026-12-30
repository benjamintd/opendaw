/**
 * Audio quantize (PRD 0014 §2.3): finds the transients of one clip, previews them, and replaces
 * the clip with slices on the grid in one undo step.
 */

import {
  ClipField,
  MAX_QUANTIZE_SLICES,
  TableId,
  type AudioClipDto,
  type AudioEnginePort,
  type AudioQuantizePlan,
  type CellWriteDto,
  type ClipOnsets,
  type CrdtEnginePort,
  type EntityId,
  type OnsetAnalysis,
  type QuantizedSlice,
  type SongStateDto,
} from "../contracts";
import type { DawUiSnapshot } from "./dawStore";
import { generateUuidV7 } from "./id";
import { DEFAULT_GRID_TICKS } from "./noteEditor";
import { cellWrite, newClipWrites } from "./writes";

/** The defaults are those of `daw quantize`. */
export interface AudioQuantizeSettings {
  thresholdPct: number;
  strengthPct: number;
  swingPct: number;
  crossfadeMs: number;
}

export const QUANTIZE_LIMITS: Readonly<Record<keyof AudioQuantizeSettings, { min: number; max: number }>> = {
  thresholdPct: { min: 1, max: 99 },
  strengthPct: { min: 0, max: 100 },
  swingPct: { min: 50, max: 75 },
  crossfadeMs: { min: 0, max: 50 },
};

export const QUANTIZE_DEFAULTS: AudioQuantizeSettings = { thresholdPct: 15, strengthPct: 100, swingPct: 50, crossfadeMs: 10 };

export interface AudioQuantizePreview extends AudioQuantizeSettings {
  clipId: EntityId;
  /** How much of the clip has been read. */
  percent: number;
  /** Sample offsets in the clip; `null` while it is being read. */
  onsets: readonly number[] | null;
  /** Offsets where the clip will be cut. The other onsets land on a grid line that is taken. */
  cuts: ReadonlySet<number>;
  /** Planned slices with projected quantized `start_tick` targets; empty until ready. */
  slices: readonly QuantizedSlice[];
  /** Why there is nothing to apply. */
  problem: string | null;
  /** The audio could not be read; trying again may help. */
  failed: boolean;
}

export interface AudioQuantizeHost {
  readonly crdt: CrdtEnginePort;
  readonly audio: AudioEnginePort;
  getSnapshot(): DawUiSnapshot;
  updateState(partial: Partial<DawUiSnapshot>): void;
  /** One atomic batch. */
  commit(label: string, writes: CellWriteDto[]): Promise<boolean>;
  notify(level: "info" | "error", text: string): void;
  /** `null` when snap is off. */
  gridTicks(): number | null;
  /** Shows the Clip tab, where the settings are. */
  openDock(): void;
}

interface Session {
  clipId: EntityId;
  /** The audio that is analyzed; another one needs a new analysis. */
  audioKey: string;
  analysis: OnsetAnalysis;
  found: ClipOnsets | null;
  /** The latest search for onsets. */
  search: Promise<void>;
  plan: AudioQuantizePlan | null;
  plannedSong: SongStateDto | null;
  plannedGrid: number;
}

const audioKeyOf = (clip: AudioClipDto) => `${clip.asset_hash}:${clip.asset_offset_samples}:${clip.length_samples}`;

export class AudioQuantizer {
  private session: Session | null = null;
  private settings = QUANTIZE_DEFAULTS;

  constructor(private readonly host: AudioQuantizeHost) {}

  private get grid(): number {
    return this.host.gridTicks() ?? DEFAULT_GRID_TICKS;
  }

  /** The clip, while it can still be quantized. */
  private audioClip(clipId: EntityId): AudioClipDto | null {
    const { role, song } = this.host.getSnapshot();
    const clip = song.clips[clipId];
    return role === "editor" && clip?.kind === "audio" && !clip.deleted && song.audio_assets[clip.asset_hash] ? clip : null;
  }

  /** Returns `false` if no audio clip is selected, so that the key can mean notes. */
  openSelected(): boolean {
    const { selectedClipIds, song } = this.host.getSnapshot();
    const clips = [...selectedClipIds].filter((id) => song.clips[id]?.kind === "audio" && !song.clips[id].deleted);
    if (clips.length === 0) return false;
    if (clips.length > 1) this.host.notify("info", "Select one audio clip");
    else this.open(clips[0]);
    return true;
  }

  open(clipId: EntityId): void {
    const { audioQuantize, selectedClipIds, selectedTrackId } = this.host.getSnapshot();
    const clip = this.audioClip(clipId);
    if (!clip) return;
    // The settings are in the Clip tab, which shows notes while an instrument track is selected.
    if (selectedClipIds.size !== 1 || !selectedClipIds.has(clipId) || selectedTrackId !== clip.track_id) {
      this.host.updateState({
        selectedClipIds: new Set([clipId]),
        selectedNoteIds: new Set(),
        selectedTrackId: clip.track_id,
      });
    }
    this.host.openDock();
    if (audioQuantize?.clipId === clipId && !audioQuantize.failed) return;
    this.start(clip);
  }

  private start(clip: AudioClipDto): void {
    this.session?.analysis.close();
    const preview: AudioQuantizePreview = {
      ...this.settings,
      clipId: clip.id,
      percent: 0,
      onsets: null,
      cuts: new Set(),
      slices: [],
      problem: null,
      failed: false,
    };
    const asset = this.host.getSnapshot().song.audio_assets[clip.asset_hash];
    const range = { asset, startSample: clip.asset_offset_samples, lengthSamples: clip.length_samples };
    const analysis = this.host.audio.analyzeOnsets(range, (percent) => {
      if (this.session?.analysis === analysis) this.update({ percent });
    });
    this.session = {
      clipId: clip.id,
      audioKey: audioKeyOf(clip),
      analysis,
      found: null,
      search: Promise.resolve(),
      plan: null,
      plannedSong: null,
      plannedGrid: 0,
    };
    this.host.updateState({ audioQuantize: preview });
    this.search();
  }

  /** Reads the audio again after a failure. */
  retry(): void {
    const clip = this.session && this.audioClip(this.session.clipId);
    if (clip) this.start(clip);
  }

  close(): void {
    if (!this.session) return;
    this.session.analysis.close();
    this.session = null;
    this.host.updateState({ audioQuantize: null });
  }

  set(partial: Partial<AudioQuantizeSettings>): void {
    const next = { ...this.settings };
    for (const key of Object.keys(partial) as (keyof AudioQuantizeSettings)[]) {
      const { min, max } = QUANTIZE_LIMITS[key];
      next[key] = Math.min(max, Math.max(min, Math.round(partial[key]!)));
    }
    const newThreshold = next.thresholdPct !== this.settings.thresholdPct;
    this.settings = next;
    this.update(next);
    if (newThreshold) this.search();
    else this.plan();
  }

  private update(partial: Partial<AudioQuantizePreview>): void {
    const { audioQuantize } = this.host.getSnapshot();
    if (this.session && audioQuantize) this.host.updateState({ audioQuantize: { ...audioQuantize, ...partial } });
  }

  private search(): void {
    const { session } = this;
    if (!session) return;
    const search = session.analysis.onsets(this.settings.thresholdPct / 100).then(
      (found) => {
        if (this.session !== session || session.search !== search) return;
        session.found = found;
        this.plan();
      },
      (error: unknown) => {
        if (this.session !== session || session.search !== search) return;
        this.update({ problem: error instanceof Error ? error.message : String(error), failed: true });
      },
    );
    session.search = search;
  }

  private plan(): void {
    const { session } = this;
    if (!session?.found) return;
    session.plannedSong = this.host.getSnapshot().song;
    session.plannedGrid = this.grid;
    try {
      session.plan = this.host.crdt.planAudioQuantize({
        clip_id: session.clipId,
        onset_offsets_samples: session.found.offsets,
        first_audible_sample: session.found.firstAudibleSample,
        grid_ticks: session.plannedGrid,
        swing_bp: this.settings.swingPct * 100,
        strength_bp: this.settings.strengthPct * 100,
        crossfade_ms: this.settings.crossfadeMs,
      });
    } catch {
      session.plan = null;
    }
    const { plan } = session;
    this.update({
      onsets: session.found.offsets,
      cuts: new Set(plan?.status === "ready" ? plan.slices.map((s) => s.source_offset_samples) : []),
      slices: plan?.status === "ready" ? plan.slices : [],
      problem: problemOf(plan),
    });
  }

  /** Whether the Clip tab is open on this clip: a preview without its settings could not be applied or closed. */
  private isShown(clipId: EntityId): boolean {
    const { song, dockOpen, dockTab, selectedTrackId, selectedClipIds } = this.host.getSnapshot();
    if (!dockOpen || dockTab !== "notes" || (selectedTrackId && song.tracks[selectedTrackId]?.kind === "midi")) return false;
    const audio = [...selectedClipIds].filter((id) => song.clips[id]?.kind === "audio" && !song.clips[id].deleted);
    return audio.at(-1) === clipId;
  }

  /** Follows the song: call it after every change of the state. */
  sync(): void {
    const { session } = this;
    if (!session) return;
    const { song } = this.host.getSnapshot();
    const clip = this.audioClip(session.clipId);
    if (!clip || !this.isShown(clip.id)) this.close();
    else if (audioKeyOf(clip) !== session.audioKey) this.start(clip);
    else if (session.found && (song !== session.plannedSong || this.grid !== session.plannedGrid)) this.plan();
  }

  async apply(): Promise<void> {
    const { session } = this;
    // Not before there was something to see.
    if (!session?.found) return;
    // The threshold may have moved a moment ago.
    await session.search;
    const clip = this.audioClip(session.clipId);
    if (this.session !== session || !clip || session.plan?.status !== "ready") return;
    const ids: EntityId[] = [];
    const writes = [cellWrite(TableId.Clip, clip.id, ClipField.Deleted, { type: "bool", value: true })];
    for (const slice of session.plan.slices) {
      const id = generateUuidV7();
      ids.push(id);
      writes.push(
        ...newClipWrites(id, {
          trackId: clip.track_id,
          name: slice.name,
          start: { type: "ticks", value: slice.start_tick },
          mute: clip.mute,
          assetHash: clip.asset_hash,
          assetOffsetSamples: slice.asset_offset_samples,
          lengthSamples: slice.length_samples,
          gainDb: clip.gain_db,
          fadeInSamples: slice.fade_in_samples,
          fadeOutSamples: slice.fade_out_samples,
        }),
      );
    }
    this.close();
    const committed = this.host.commit("Quantize audio", writes);
    const { song } = this.host.getSnapshot();
    this.host.updateState({ selectedClipIds: new Set(ids.filter((id) => song.clips[id])) });
    await committed;
  }
}

function problemOf(plan: AudioQuantizePlan | null): string | null {
  switch (plan?.status) {
    case "ready":
      return null;
    case "too_many_slices":
      return `Over ${MAX_QUANTIZE_SLICES} slices — raise threshold or split clip`;
    case "no_onsets":
      return "No transients — lower threshold";
    default:
      return "Clip cannot be quantized";
  }
}
