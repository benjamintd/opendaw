/** Hard limits: mirrors `daw_model::limits` (ADR 0001 §2.4) and ADR 0002 §2.7. */

// ADR 0001 (daw-model)
export const CANONICAL_SAMPLE_RATE_HZ = 48_000;
export const PPQ = 960;
export const MIN_BPM_MILLI = 20_000;
export const MAX_BPM_MILLI = 400_000;
export const DEFAULT_BPM_MILLI = 120_000;
export const MAX_SONG_SAMPLES = 172_800_000;
export const MAX_SONG_TICKS = 23_040_000;
export const ASSET_CHUNK_SAMPLES = 96_000;
export const MAX_ASSET_SAMPLES = 172_800_000;
export const MAX_NAME_BYTES = 64;
export const MAX_RANK_BYTES = 64;
export const MAX_STRING_BYTES = 128;
export const MIN_GAIN_DB = -96;
export const MAX_TRACK_GAIN_DB = 12;
export const MAX_ROUTE_GAIN_DB = 12;
export const MAX_CLIP_GAIN_DB = 24;
export const MAX_COLOR_RGB = 0x00ff_ffff;
export const MASTER_DEFAULT_COLOR_RGB = 0x7b_8794;
export const MAX_TIME_SIG_NUM = 32;
export const MAX_MARKERS = 128;
export const MAX_GROOVES = 64;
export const MAX_GROOVE_STEPS = 64;
export const VALID_GROOVE_BASE_TICKS: readonly number[] = [120, 160, 240, 320, 480, 960];
export const MAX_GROOVE_STEP_OFFSET = 480;
export const MAX_GROOVE_AMOUNT_BP = 13_000;
/** 100% in basis points. */
export const FULL_BP = 10_000;
export const MAX_MIDI_VALUE = 127;
export const VALID_TIME_SIG_DENS: readonly number[] = [1, 2, 4, 8, 16, 32];
/** Active instances per song, `daw_model::limits::max_plugin_instances`. */
export const MAX_PLUGIN_INSTANCES: Readonly<Record<string, number>> = {
  "daw://builtin/delay": 16,
  "daw://builtin/reverb": 16,
  "daw://builtin/limiter": 64,
  "daw://builtin/mod": 32,
  "daw://builtin/tape": 32,
  "daw://builtin/synth": 16,
  "daw://builtin/drums": 8,
  "daw://builtin/sampler": 8,
  "daw://builtin/arp": 64,
  "daw://builtin/chord": 64,
  "daw://builtin/scale": 64,
  "daw://builtin/velocity": 64,
  "daw://builtin/note_length": 64,
};

// ADR 0002 (sync protocol)
/** 5 added grooves (PRD 0020). */
export const PROTOCOL_VERSION = 5;
/** Protocol version of a `daw` that sends requests. */
export const PROTOCOL_HEADER = "x-daw-protocol";
export const DRUM_PAD_COUNT = 16;
export const MAX_CLOCK_DRIFT_MS = 60_000;
export const MAX_WRITES_PER_BATCH = 1_024;
/** Batches of one edit that share a `group_id` (PRD 0017 §3.4). */
export const MAX_BATCHES_PER_GROUP = 32;
export const MAX_BATCH_WARNINGS = 32;
export const MAX_ASSETS_PER_BATCH = 4;
export const MAX_BATCH_JSON_BYTES = 524_288;
export const MAX_DELTA_CELLS = 2_048;
export const MAX_DELTA_FRAME_BYTES = 786_432;
export const MAX_WS_FRAME_BYTES = 1_048_576;
export const MAX_EPHEMERAL_FRAME_BYTES = 512;
export const MAX_CHUNK_BYTES = 786_432;
export const MAX_PEAKS_BYTES = 6_291_456;
export const MAX_HISTORY_BATCHES = 500;
export const MAX_CONNECTED_PEERS = 32;
export const MAX_TOTAL_CELLS = 500_000;
export const MAX_TOTAL_ASSETS = 4_096;
export const MAX_AGENT_TOKENS_PER_SONG = 32;

// HTTP / auth
export const MAX_HISTORY_PAGE_ENTRIES = 100;
export const DEFAULT_HISTORY_PAGE_ENTRIES = 50;
export const MAX_EXISTS_HASHES = 128;
export const MAX_SMALL_JSON_BYTES = 16_384;
export const MAX_DISPLAY_NAME_BYTES = 64;
export const MAX_USER_ID_BYTES = 64;
export const WS_TICKET_TTL_MS = 30_000;
export const ASSET_TOKEN_TTL_MS = 15 * 60_000;
export const GATE_COOKIE_TTL_MS = 30 * 24 * 3_600_000;
export const SESSION_JWT_TTL_MS = 7 * 24 * 3_600_000;

export const MAX_U8 = 0xff;
export const MAX_U16 = 0xffff;
export const MAX_U32 = 0xffff_ffff;
