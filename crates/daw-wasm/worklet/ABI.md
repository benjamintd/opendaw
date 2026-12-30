# `daw-worklet` raw C-ABI (version 3)

Contract between `crates/daw-wasm/worklet` (Rust) and `web/src/audio/` (the AudioWorklet
shell). Rust owns the DSP engine and the resident sample pool. JS owns the transport,
loop wrap, capture FSM, command ring, telemetry SAB and playback SAB slots.

Every argument and result is `i32` or `f32`: no `i64`, so no `BigInt`. All memory is allocated in `daw_init`; `memory.buffer` never changes afterwards,
so JS may cache typed-array views. `process()` may only call the functions marked RT.

## Functions

| Export | RT | Behaviour |
| :--- | :-: | :--- |
| `daw_init(debug_assert_finite: i32) -> i32` | | Allocates everything. Returns the ABI version (`3`). Call once. |
| `daw_region_ptr(region: i32) -> i32` | | Byte offset of a region below; `0` if unknown. |
| `daw_decode_graph(byte_len: i32, write_seq: i32) -> i32` | yes | Decodes `GRAPH` into the inactive slot and swaps it in. `0` ok, negative on a codec error (the active graph is kept). Clears overrides with `graph_seq <= write_seq`. |
| `daw_seek(sample: i32)` | yes | `reset_for_seek`. Call on Play, Seek and loop edits, and after the first graph. A negative count-in start is hydrated at `0`. |
| `daw_set_param(kind: i32, param_id: i32, value: f32, graph_seq: i32)` | yes | Live override. The entity id is the first 16 bytes of `ID`. |
| `daw_clear_param(kind: i32, param_id: i32)` | yes | Clears one override; same addressing. |
| `daw_live_note(pitch: i32, velocity: i32)` | yes | Plays a note on the instrument of the track in `ID`, from the next quantum on, also while stopped. Velocity `0` releases it. Ignored without an instrument. |
| `daw_release_live_notes()` | yes | Releases every note started by `daw_live_note`. |
| `daw_set_analysis_tap(enabled: i32, capture_pre: i32)` | yes | Targets the single live plugin analysis tap at the 16-byte entity id in `ID` (`enabled != 0`), or disables it (`enabled == 0`). `capture_pre != 0` also stages the pre-plugin stereo block. |
| `daw_resident_alloc(channels: i32, frames: i32) -> i32` | | Reserves pool space for the 32-byte asset hash in `ID`. Returns the byte offset for planar f32 samples (`ch0[frames]`, then `ch1[frames]`), or `0` when full. The asset is not playable yet. |
| `daw_resident_commit() -> i32` | yes | Makes the asset in `ID` playable. `0` ok, `-1` unknown. |
| `daw_resident_evict() -> i32` | yes | Frees the asset in `ID`. `0` ok, `-1` unknown. |
| `daw_process()` | yes | Renders one 128-frame quantum from `TRANSPORT`, `INPUT`, `VOICES` and `VOICE_META` into `OUTPUT`, `PEAKS` and `STATUS`. |

The module has one import, called only from `daw_process()`:

| Import | Behaviour |
| :--- | :--- |
| `env.daw_read_pack(pack: i32, zone: i32, start: i32, frames: i32, out: i32) -> i32` | Copies `frames` interleaved stereo `i16` frames of a sample pack's zone (`daw_model::packs`), from frame `start` on, to byte offset `out`. The range lies within the zone. Returns `0` if the zone is not loaded, else `1`. `frames = 0` only asks that. It must not call an export or allocate. |

`kind`: `0` track gain, `1` track pan, `2` route gain, `3` plugin param. `param_id` is
only used by `3`. Entity ids and hashes are raw big-endian bytes, as in the canonical
UUID/hex text.

## Regions

| Id | Name | Layout |
| ---: | :--- | :--- |
| 0 | `TRANSPORT` | 16 words, below |
| 1 | `GRAPH` | `3_145_728` bytes, `daw_graph` binary codec |
| 2 | `INPUT` | `f32[2][128]`, after `InputChannelMode` mapping |
| 3 | `OUTPUT` | `f32[2][128]` |
| 4 | `VOICES` | `f32[16][2][128]`; frame `i` is quantum offset `i` in playback-clock order |
| 5 | `VOICE_META` | `i32[16][8]`: `[0]` active, `[1..=4]` clip id (16 raw bytes), `[5]` `valid_from`, `[6]` `valid_to` (half-open quantum offsets), `[7]` reserved |
| 6 | `ID` | 32 bytes |
| 7 | `PEAKS` | `i32[128]`: 64 compiled slots x L/R, saturating `peak * 1e6`, overwritten every quantum |
| 8 | `STATUS` | `i32[4]`: `[0]` cumulative NaN-guard faults, `[1]` active graph seq, `[2]` master PDC latency in samples, `[3]` ABI version |
| 9 | `ANALYSIS_TAP` | `i32[4]` header (`[0]` captured 0/1, `[1]` has_pre 0/1, `[2..=3]` reserved) followed by `f32[4][128]` planar blocks (`pre L`, `pre R`, `post L`, `post R`) |

`TRANSPORT` words (`i32` unless noted): `[0]` transport_sample (signed), `[1]`
playback_clock, `[2]` is_playing, `[3]` loop_enabled, `[4]` loop_start, `[5]` loop_end,
`[6]` metronome_enabled, `[7]` metronome_gain (`f32`), `[8]` has_armed_track,
`[9..=12]` armed_track_id (16 raw bytes), `[13]` input_monitoring, `[14..=15]` reserved.

## Voice lookup

For each clip segment the engine asks for, in order:

1. An active `VOICE_META` slot with the same clip id whose `[valid_from, valid_to)`
   covers the segment's start. Frames past `valid_to` are silent. JS duplicates mono to
   both channels.
2. A committed resident asset matching the clip's asset hash, read at
   `asset_offset + (timeline_sample - clip_start)`. Mono is duplicated by Rust.
3. Otherwise silence.

Two slots may carry the same clip id, e.g. either side of a loop wrap.
