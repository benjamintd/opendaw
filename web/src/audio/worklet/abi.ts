/** TypeScript side of `crates/daw-wasm/worklet/ABI.md` (version 3). */

export const ABI_VERSION = 3;

export interface DawWorkletExports {
  memory: { readonly buffer: ArrayBuffer };
  daw_init(debugAssertFinite: number): number;
  daw_region_ptr(region: number): number;
  daw_decode_graph(byteLen: number, writeSeq: number): number;
  daw_seek(sample: number): void;
  daw_set_param(kind: number, paramId: number, value: number, graphSeq: number): void;
  daw_clear_param(kind: number, paramId: number): void;
  daw_live_note(pitch: number, velocity: number): void;
  daw_release_live_notes(): void;
  daw_resident_alloc(channels: number, frames: number): number;
  daw_resident_commit(): number;
  daw_resident_evict(): number;
  daw_process(): void;
}

export const Region = {
  Transport: 0,
  Graph: 1,
  Input: 2,
  Output: 3,
  Voices: 4,
  VoiceMeta: 5,
  Id: 6,
  Peaks: 7,
  Status: 8,
} as const;

/** Word offsets in `TRANSPORT`. */
export const Tr = {
  TransportSample: 0,
  PlaybackClock: 1,
  IsPlaying: 2,
  LoopEnabled: 3,
  LoopStart: 4,
  LoopEnd: 5,
  MetronomeEnabled: 6,
  MetronomeGain: 7,
  HasArmedTrack: 8,
  ArmedTrackId: 9, // ..=12
  InputMonitoring: 13,
} as const;

export const VOICE_META_WORDS = 8;
/** Frames of planar stereo staging per voice. */
export const VOICE_FRAMES = 256;

export const Status = { NanGuardFaults: 0, ActiveGraphSeq: 1 } as const;
