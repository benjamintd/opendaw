/**
 * SharedArrayBuffer layouts (ADR 0003 §2.2). Offsets are `Int32Array` word indices unless
 * noted. No BigInt anywhere: every sample position is an `i32`.
 *
 * Words the ADR leaves unassigned but this implementation uses are marked "private". They
 * are written and read only by `web/src/audio`.
 */

export const QUANTUM = 128;

// ─── 1. Playback streaming pool ──────────────────────────────────────────────

export const MAX_STREAMING_VOICES = 16;
export const SLOT_HEADER_WORDS = 16;
export const SLOT_CAPACITY = 131_072;
export const SLOT_MASK = SLOT_CAPACITY - 1;
export const SLOT_WORDS = SLOT_HEADER_WORDS + 2 * SLOT_CAPACITY;
export const PLAYBACK_SAB_BYTES = MAX_STREAMING_VOICES * SLOT_WORDS * 4;

export const Slot = {
  Epoch: 0,
  AckEpoch: 1,
  WritePos: 2,
  ReadPos: 3,
  OriginClock: 4,
  Channels: 5,
  UnderrunCount: 6,
  ClipId: 7, // ..=10
  StreamEndPos: 11,
  /** Private: the transport-map sequence whose clock `OriginClock` refers to. */
  MapSeq: 12,
} as const;

// ─── 2. Capture ring ─────────────────────────────────────────────────────────

export const CAPTURE_HEADER_WORDS = 16;
export const CAPTURE_CAPACITY = 262_144;
export const CAPTURE_MASK = CAPTURE_CAPACITY - 1;
export const CAPTURE_SAB_BYTES = (CAPTURE_HEADER_WORDS + 2 * CAPTURE_CAPACITY) * 4;

export const Cap = {
  SessionId: 0,
  AckSessionId: 1,
  State: 2,
  StartTransport: 3,
  PunchIn: 4,
  /** Counts on past `LoopEnd`: `StartTransport` plus the clock at the end. */
  EndTransport: 5,
  Rtl: 6,
  Channels: 7,
  WritePos: 8,
  ReadPos: 9,
  OverrunCount: 10,
  /** Private: why the session returned to Idle (`CaptureEnd`). */
  EndReason: 11,
  /** Private: `CaptureKind`. */
  Kind: 12,
  /** Private: the loop this take goes round; both 0 when it is linear. */
  LoopStart: 13,
  LoopEnd: 14,
} as const;

export const CaptureState = { Idle: 0, CountIn: 1, Recording: 2, TailDrain: 3 } as const;
export const CaptureEnd = { None: 0, Complete: 1, Aborted: 2 } as const;
/** `Notes` counts in and records like a take, but never touches the capture ring. */
export const CaptureKind = { Take: 0, Loopback: 1, Notes: 2 } as const;

// ─── 3. Command ring (Main → AudioWorklet) ───────────────────────────────────

export const COMMAND_SAB_BYTES = 65_536;
export const COMMAND_HEADER_WORDS = 16;
export const COMMAND_WORDS = 8;
/** Power of two so wrapping indices can be masked; the rest of the 64 KB is unused. */
export const COMMAND_CAPACITY = 1_024;
export const COMMAND_MASK = COMMAND_CAPACITY - 1;
export const Cmd = { WriteIdx: 0, ReadIdx: 1 } as const;

// ─── 4. Graph transfer (Main → AudioWorklet) ─────────────────────────────────

export const GRAPH_HEADER_WORDS = 4;
export const MAX_GRAPH_BYTES = 3_145_728;
export const GRAPH_SAB_BYTES = GRAPH_HEADER_WORDS * 4 + MAX_GRAPH_BYTES;
export const Graph = { WriteSeq: 0, ReadSeq: 1, ByteLen: 2 } as const;

// ─── 5. Telemetry (AudioWorklet → Main / IO) ─────────────────────────────────

export const TELEMETRY_SAB_BYTES = 4_096;
export const Tel = {
  WorkletRunning: 0,
  TransportSample: 1,
  PlaybackClock: 2,
  IsPlaying: 3,
  CaptureState: 4,
  ActiveGraphSeq: 5,
  QuantumUsMax: 6,
  XrunCount: 7,
  NanGuardFaults: 8,
  CaptureOverrunCount: 9,
  InputPeaks: 10, // ..=11
  TrackPeaks: 12, // ..140
  // Private from here on. The transport map is a seqlock: `MapSeq` is odd while the
  // AudioWorklet writes it.
  MapSeq: 144,
  MapBase: 145,
  MapLoopEnabled: 146,
  MapLoopStart: 147,
  MapLoopEnd: 148,
  /** IO worker → AudioWorklet: `MapSeq` whose playback slots are prefilled. */
  CueReadySeq: 149,
  /** Result of the last failed `daw_decode_graph` (negative), else 0. */
  GraphError: 150,
  /** Never written: a target for the IO worker's 1 ms `Atomics.wait` sleeps. */
  SleepWord: 151,
  /**
   * Song position minus `currentFrame`, as if the loop never wrapped: constant while playing,
   * `CLOCK_STOPPED` otherwise.
   */
  ClockOffset: 152,
} as const;
export const CLOCK_STOPPED = -(2 ** 31);
export const TRACK_PEAK_WORDS = 128;

// ─── 6. Tuner ring (AudioWorklet → IO), PRD 0014 §2.1 ────────────────────────

export const TUNER_HEADER_WORDS = 2;
export const TUNER_CAPACITY = 16_384;
export const TUNER_MASK = TUNER_CAPACITY - 1;
export const TUNER_SAB_BYTES = (TUNER_HEADER_WORDS + TUNER_CAPACITY) * 4;
export const Tun = { WritePos: 0, Enabled: 1 } as const;

// ─── 7. Spectrum analysis tap ring (AudioWorklet → Main), PRD 0022 §2 ────────

export const SPECTRUM_HEADER_WORDS = 4;
export const SPECTRUM_CAPACITY = 4_096;
export const SPECTRUM_MASK = SPECTRUM_CAPACITY - 1;
/** Four planar rings: Pre L, Pre R, Post L, Post R (4 × 4_096 × 4 B = 64 KB). */
export const SPECTRUM_CHANNELS = 4;
export const SPECTRUM_SAB_BYTES = (SPECTRUM_HEADER_WORDS + SPECTRUM_CHANNELS * SPECTRUM_CAPACITY) * 4;
export const Spec = { WritePos: 0, HasPre: 1, Epoch: 2, OriginPos: 3 } as const;

export interface EngineSabs {
  playback: SharedArrayBuffer;
  capture: SharedArrayBuffer;
  command: SharedArrayBuffer;
  graph: SharedArrayBuffer;
  telemetry: SharedArrayBuffer;
  tuner: SharedArrayBuffer;
  spectrum: SharedArrayBuffer;
}

export function createEngineSabs(): EngineSabs {
  const sabs: EngineSabs = {
    playback: new SharedArrayBuffer(PLAYBACK_SAB_BYTES),
    capture: new SharedArrayBuffer(CAPTURE_SAB_BYTES),
    command: new SharedArrayBuffer(COMMAND_SAB_BYTES),
    graph: new SharedArrayBuffer(GRAPH_SAB_BYTES),
    telemetry: new SharedArrayBuffer(TELEMETRY_SAB_BYTES),
    tuner: new SharedArrayBuffer(TUNER_SAB_BYTES),
    spectrum: new SharedArrayBuffer(SPECTRUM_SAB_BYTES),
  };
  const slots = new Int32Array(sabs.playback);
  for (let s = 0; s < MAX_STREAMING_VOICES; s++) slots[s * SLOT_WORDS + Slot.StreamEndPos] = -1;
  return sabs;
}
