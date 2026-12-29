/** `plan_quantized_slices` and `slice_offsets` of `daw-analysis` in TypeScript, for the mock engine only. */

import {
  MAX_QUANTIZE_SLICES,
  MAX_SONG_SAMPLES,
  MAX_SONG_TICKS,
  type AudioQuantizePlan,
  type AudioQuantizeRequest,
  type QuantizedSlice,
  type SongStateDto,
} from "../contracts";
import { clipStartSample, type ClipTempo } from "./clips";
import { truncateUtf8 } from "./id";

const MAX_NAME_BYTES = 64;
const SAMPLES_PER_MS = 48;

function quantizeTick(tick: number, grid: number, swingBp: number, strengthBp: number): number {
  const pair = 2 * grid;
  const base = Math.floor(tick / pair) * pair;
  let target = base;
  for (const line of [base + Math.floor((pair * swingBp) / 10_000), base + pair]) {
    if (Math.abs(tick - line) <= Math.abs(tick - target)) target = line;
  }
  const step = Math.trunc(((target - tick) * strengthBp) / 10_000);
  return Math.min(MAX_SONG_TICKS, Math.max(0, tick + step));
}

export function planAudioQuantize(song: SongStateDto, tempo: ClipTempo, request: AudioQuantizeRequest): AudioQuantizePlan {
  const clip = song.clips[request.clip_id];
  const asset = clip?.kind === "audio" ? song.audio_assets[clip.asset_hash] : undefined;
  if (!clip || clip.deleted || clip.kind !== "audio" || !asset) throw new Error("no audio clip");
  const start = clipStartSample(clip, tempo);
  const length = Math.min(clip.length_samples, asset.total_samples - clip.asset_offset_samples);
  const crossfade = request.crossfade_ms * SAMPLES_PER_MS;
  const place = (offset: number) => {
    const tick = tempo.sampleToTick(start + offset);
    const target = quantizeTick(tick, request.grid_ticks, request.swing_bp, request.strength_bp);
    return { offset, target, distance: Math.abs(target - tick) };
  };

  const offsets = [...new Set(request.onset_offsets_samples)].filter((o) => o < length).sort((a, b) => a - b);
  const { first_audible_sample: audible } = request;
  if (offsets.length > 0 && audible !== null && audible < offsets[0] && place(0).target !== place(offsets[0]).target) {
    offsets.unshift(0);
  }
  if (offsets.length === 0) return { status: "no_onsets" };

  const byTarget = new Map<number, ReturnType<typeof place>>();
  for (const cut of offsets.map(place)) {
    const other = byTarget.get(cut.target);
    if (!other || cut.distance < other.distance) byTarget.set(cut.target, cut);
  }
  const cuts = [...byTarget.values()]
    .sort((a, b) => a.target - b.target)
    .map((cut) => ({ ...cut, start: tempo.tickToSample(cut.target) }));
  if (cuts.length > MAX_QUANTIZE_SLICES) return { status: "too_many_slices", slice_count: cuts.length };

  const lengths = cuts.map((cut, i) => {
    const next = cuts[i + 1];
    const wanted = next ? next.start - cut.start + crossfade : length - cut.offset;
    const inAsset = asset.total_samples - clip.asset_offset_samples - cut.offset;
    return Math.max(1, Math.min(wanted, inAsset, MAX_SONG_SAMPLES - cut.start));
  });
  const overlap = (i: number) =>
    Math.min(crossfade, Math.max(0, cuts[i].start + lengths[i] - cuts[i + 1].start));
  const slices = cuts.map((cut, i): QuantizedSlice => {
    let fadeIn = i > 0 ? overlap(i - 1) : cut.offset === 0 ? clip.fade_in_samples : 0;
    let fadeOut = i + 1 < cuts.length ? overlap(i) : clip.fade_out_samples;
    [fadeIn, fadeOut] = [Math.min(fadeIn, lengths[i]), Math.min(fadeOut, lengths[i])];
    if (fadeIn + fadeOut > lengths[i]) {
      fadeOut = Math.floor((fadeOut * lengths[i]) / (fadeIn + fadeOut));
      fadeIn = lengths[i] - fadeOut;
    }
    const suffix = ` #${i + 1}`;
    return {
      name: truncateUtf8(clip.name, MAX_NAME_BYTES - suffix.length) + suffix,
      source_offset_samples: cut.offset,
      start_tick: cut.target,
      asset_offset_samples: clip.asset_offset_samples + cut.offset,
      length_samples: lengths[i],
      fade_in_samples: fadeIn,
      fade_out_samples: fadeOut,
    };
  });
  return { status: "ready", slices };
}
