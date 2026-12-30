# ADR 0025: Audio Warping

- **Status:** Proposed
- **Date:** 2026-12-30
- **Ticket:** BEN-70
- **Builds on:** ADR 0001 (`PPQ`, `TempoMap`, 48 kHz), ADR 0002 (cells, batches, undo), ADR 0003 (audio thread, streaming slots), ADR 0005 (`daw`), ADR 0006 (visual hydration), ADR 0011 (audio I/O, export), ADR 0014 (onsets, quantize by slicing), PRD 0020 (grooves)

---

## 1. Summary

A warped clip carries **warp markers**. Each one ties a frame of the recording to a musical position, and the audio between two markers is stretched to fit. The recording is never changed.

| Question | Decision |
|---|---|
| Time map | Markers are `(source frame, content tick)`. A warped clip is a window onto content ticks, as a MIDI clip already is. All integers, floor division |
| Where stretching runs | In workers, ahead of the playhead, into the streaming slots that exist today. The audio thread still only copies |
| Algorithm | **Splicing**: play the source verbatim and make short, well-placed jumps only when timing has drifted too far. Our own code, three presets |
| Data | One new optional `Clip` cell holding all the markers. No new table |
| Same samples everywhere | One Rust crate, `daw-warp`, used by the browser, export and `daw render` |

Not settled by measurement, and first in phase 1 (§11): how the splicer sounds on dense mixes, and the attack detector.

## 2. Where we are today

| Fact | Where |
|---|---|
| The audio thread copies a clip from a streaming slot, or else from the resident pool | `crates/daw-wasm/worklet/src/core.rs:97-135` |
| 16 slots of 131,072 stereo frames (2.73 s); 16.8 MB | `web/src/audio/shared/layout.ts:13-18` |
| Clip gain and fades are applied by the engine *after* the source is read | `crates/daw-dsp/src/engine.rs:1946-2055` |
| Tempo ramps are compiled to constant-tempo segments; at most 4,096 per song | `crates/daw-model/src/timebase.rs:85-115` |
| Tick to sample floors in `u128`; sample to tick is its exact inverse | `crates/daw-model/src/timebase.rs:171-207` |
| MIDI clips are windows on content: `length_ticks`, `offset_ticks` | `crates/daw-model/src/entities.rs:85-89` |
| Audio clips are positioned by `asset_offset_samples`, `length_samples` | `crates/daw-model/src/entities.rs:74-82` |
| Quantizing slices a clip, at most 85 slices | ADR 0014 |

## 3. The numbers that decide the architecture

### 3.1 Sketches (arithmetic, not measurements)

| Quantity | Value | Consequence |
|---|---|---|
| One quantum | 128 / 48,000 = 2.667 ms, shared by 32 tracks, FX and instruments | Work that arrives in bursts cannot go here |
| 32 stereo tracks × 4 min of rendered `f32` | 32 × 240 × 48,000 × 8 B = 2.9 GB | Rendered audio cannot be cached in RAM, and is too large to store or upload on every edit |
| Splice list for the same song, 40 splices/s × 16 B | 4.9 MB | The *decisions* can be cached |
| Source read at the 4:1 limit, stereo `f32` | 1.5 MB/s per track | Local reads are fine; a cold network is not (§10) |

### 3.2 Prototype measurements

A throwaway prototype (not committed) had two engines over one integer time map:

- **Splice**: described in §6.
- **Spectral**: a 4,096-point phase vocoder with identity phase locking and 75% overlap. Attacks were pasted in verbatim.

Conditions: Apple M2 Pro, Node 22, WASM with `simd128`, 30 s stereo synthetic mix. The machine was busy (load average about 58), so figures are CPU time, the minimum of 3 runs (native hashes from an earlier run of the same code). The planner was timed on the mix with the Voice constants only; ratios beyond 0.8–2.0 were not timed. The CI runner and weak laptops were not measured.

| WASM CPU, 30 s of stereo source | 1.02 | 1.25 | 2.0 | 0.8 |
|---|---|---|---|---|
| Splice, choosing the splices | 4.9 ms | 286 ms | 494 ms | 211 ms |
| Splice, rendering them | 8.4 ms | 10.0 ms | 12.0 ms | 8.1 ms |
| Spectral, whole job | 557 ms | 669 ms | 462 ms | 480 ms |

The worst splice case is 9.1 ms of CPU per second of output, or 0.9% of a core per clip. **32 clips at once take about 0.3 of a core** (extrapolated). Spectral peaks at about 2.0% per clip, or 0.6 of a core for 32. Native and WASM output hashes were equal for both engines at all four ratios.

Quality at ratios from 0.5 to 2.0:

| Material (12 s, synthetic) | Splice | Spectral |
|---|---|---|
| Drums: worst attack error | 0 samples | 0 samples (pasted attacks) |
| Steady voice, 110/220/440 Hz: mean pitch error added | ≤ 0.53 cents | ≤ 0.01 cents |
| Voice with vibrato: spectral error at 1.10 / 0.90 | −15.2 / −16.0 dB | −31.9 / −30.1 dB |
| Voice: level range over 40 ms blocks | within 0.35 dB of the source's | within 0.31 dB |
| Mix: spectral error at 1.10, pasted attacks | −13.0 dB | −11.1 dB |
| Mix: same, **without** pasted attacks | not run | −19.2 dB, but attacks off by 4.9 ms on average |
| Ratio 1 | bit-identical | not identical |

How far to trust this:

- Attack positions were given to both engines, not detected.
- The attack search stopped at ±10 ms, so the 4.9 ms is a lower bound.
- The click measure (largest second difference against the source) stayed at or below 1.00, but on drums and mixes the source's own attacks hide smaller clicks. §12 specifies a stricter one.
- With vibrato at ratio 0.5, the pitch estimator read −5 cents for splice. That needs a better estimator before it is believed or dismissed.
- On the mix, forcing a splice at *every* attack gave poor matches (mean similarity −0.10 at ratio 1.02). That is why §6.2 forces them only at markers for voices and mixes.
- No one has listened to any of it.

## 4. Decision 1: the time map

### 4.1 Definitions

```rust
/// daw-model
pub struct WarpMarker { pub frame: u32, pub tick: u32 } // source frame, content tick
pub struct Warp { pub engine: u8, pub mode: WarpMode, pub markers: Vec<WarpMarker> }
pub enum WarpMode { Drums = 0, Voice = 1, Mix = 2 }

pub const WARP_ENGINE: u8 = 1;
pub const WARP_ORIGIN_TICK: u32 = 61_440;        // 64 beats
pub const MIN_WARP_MARKERS: usize = 2;
pub const MAX_WARP_MARKERS_PER_CLIP: usize = 2_048;
pub const MAX_WARP_MARKERS: usize = 65_536;      // per song
pub const MIN_WARP_FRAME_GAP: u32 = 480;         // 10 ms
pub const MAX_WARP_TICK: u32 = 23_101_440;       // MAX_SONG_TICKS + WARP_ORIGIN_TICK
pub const MAX_WARP_RATIO: u64 = 4;               // output:source within 1/4 ..= 4
```

A warped clip's `start` is in ticks, and it uses the existing `length_ticks` and `offset_ticks` fields. Content tick `c` plays at song tick `start_tick − offset_ticks + c`.

`WARP_ORIGIN_TICK` is the content tick given to the clip's start when warping is turned on. It leaves 64 beats to the left, so a clip can later be extended leftwards, or its first attack moved earlier, while every stored number stays unsigned. The window cannot go below content tick 0.

### 4.2 From markers to samples

`S(t)` is `tick_to_sample`, extended to negative ticks and past the song's end along the first or last tempo segment, with floor division in `i128`. Let `T0 = start_tick − offset_ticks` (it may be negative). Output positions are relative: `v(c) = S(T0 + c) − S(T0)`.

The compiler builds a list of **knots** `(v, f)`:

1. One knot per marker: `(v(c_i), f_i)`.
2. One knot per tempo-segment boundary `c` inside an interval `i`: `(v(c), f_i + floor((c − c_i)·(f_{i+1} − f_i) / (c_{i+1} − c_i)))`.
3. Before the first and after the last marker, the neighbouring interval's line in ticks continues.

Between knots `a` and `b`: `src(v) = f_a + floor((v − v_a)·(f_b − f_a) / (v_b − v_a))`.

So the source moves evenly in *musical* time, including through a tempo ramp. A frame before 0 or past the recording's end is silence.

### 4.3 Invariants

| # | Invariant | Kept by |
|---|---|---|
| I1 | Frames rise by at least 480 and ticks by at least 1 from marker to marker | The stored form (§7) cannot express anything else |
| I2 | Knots strictly rise in `v` | One tick is at least 7.5 samples (400 BPM), so distinct ticks give distinct samples |
| I3 | `src` never goes backwards | I1, I2 and floor |
| I4 | Every marker lands on exactly `S(T0 + c_i)` | It is a knot. No rounding accumulates between markers |
| I5 | Moving, trimming or splitting a clip never writes its markers | They only touch `start`, `length_ticks`, `offset_ticks` |
| I6 | The two halves of a split play the same samples as the whole | Plans depend on markers and tempo, never on the window (§5.2) |

**Ratios out of range.** Edits cannot create a ratio outside 1/4 to 4, but a tempo change can: 20 to 400 BPM is a factor of 20. Nothing is rewritten. While compiling the interval:

- Above 4: play at 4, then silence until the next marker, with 8 ms fades.
- Below 1/4: play at 1/4, then crossfade at the next marker, so some audio is skipped.

Markers stay on time in both cases. The compiler reports `WarpRatioClamped { clip_id }` and the editor hatches the interval. When the tempo returns, so does the sound.

### 4.4 Behaviour under each edit

| Edit | Behaviour |
|---|---|
| Trim | Moves the window; markers outside it stay, and return when it is extended |
| Split | Both halves keep the whole marker list. They meet at one `S(tick)`, so there is no gap or overlap at any tempo |
| Duplicate, copy | Copies the cell |
| Move | Changes `start`. If the tempo differs at the new place, the clip follows it |
| Slip | Changes `offset_ticks` |
| Loop region | The map has no loop state; a wrap is a seek |
| Tempo change | The clip follows. Its knots are rebuilt |
| Fades | Stay in samples at the window's edges, applied by the engine as today |
| Take comping | A fragment is a window with the same marker list. The 8 ms crossfade keeps its length in samples while the overlap is in ticks, so after a tempo change the seam's level can differ by up to 3 dB for about 8 ms. Accepted |
| `start` stored in samples (a concurrent move by an audio-mode edit) | The compiler uses `sample_to_tick(start)` |

### 4.5 Turning warping on and off

**On** must not change the sound. The start becomes the first whole tick at or after the current start, and the end the last at or before the current end, so no trimmed audio is revealed. At most one tick (3.1 ms at 20 BPM) is lost at each edge.

Markers go at both edges and at each tempo-segment boundary between them, each at the frame heard there now. Every interval then has equal source and output lengths, and §6 plays those bit for bit. A boundary closer than 480 frames to its neighbour is skipped.

Refused, with nothing written: clips shorter than 480 frames ("Clip too short to warp"), and more than 2,048 markers ("Too many tempo changes").

**Off** converts the window's edges to `asset_offset_samples` and `length_samples` and clears the cell. The recording returns to its own speed.

**Rejected**

| Alternative | Why not |
|---|---|
| Markers tied to absolute song ticks | Moving a clip would rewrite every marker |
| Markers in output samples | A tempo change would rewrite every marker of every clip |
| Keep `asset_offset_samples` and `length_samples` as the window | Neighbouring clips would drift apart by rounding when the tempo changes |
| Floating-point stretch factors | Rounding could differ and accumulate; integers make I4 exact |
| Curves between markers | Twice the data and no request for it |

## 5. Decision 2: where stretching runs

### 5.1 Plan in a worker, render in the I/O worker, copy on the audio thread

```
compiler ── recipe: asset, mode, knots ──► warp worker (daw-warp in WASM): PLAN
                                                │ splice list, a few KB per section
                                                ▼
                   source chunks ──────► I/O worker: RENDER into the slot ──► audio thread copies
export, `daw render`:  the same PLAN and RENDER, in line
```

- **Plan** decides where to jump. It is the expensive part, and compact.
- **Render** copies the source and crossfades at the jumps. It needs only the plan, so any output range can be rendered alone. A seek, a loop wrap and a straight run give the same samples.

The planner has its own worker because one uncached section can take 25 ms or more, which would hold up every other slot. Rendering costs 0.3 ms per second of audio, so it stays with the code that owns the slots.

The compiler gives each warped clip a **render key**, the BLAKE3 of `(engine, mode, asset hash, knots)`, and puts it in `CompiledClip.asset_hash`, with `asset_offset_samples = v(offset_ticks)`. The engine sees an ordinary clip. The recipes travel in a second buffer beside the graph, which the audio thread never receives. Readers look a hash up in the recipes first and in the library second.

### 5.2 Sections

A clip is planned in independent **sections**. A section ends at each marker, and at each multiple of `WARP_SECTION_FRAMES = 131_072` source frames (2.73 s) between markers. Every section starts with zero timing error.

- Finding any position means planning one section and reading at most 3 chunks, even in an hour-long recording.
- Dragging a marker invalidates two sections.
- The cache key is the section's own asset, engine, mode, frames and relative knots, so moving a clip at constant tempo usually hits the cache.

Plans are cached in the warp worker only: 16 MB, least recently used out first. A missing plan is recomputed. Nothing is stored in OPFS or R2 and nothing is sent to collaborators, because everyone computes the same plan.

### 5.3 Slots

32 warped clips need 32 slots, and there are 16. Replacing a slot without a gap needs a spare one.

`MAX_STREAMING_VOICES` becomes 64 and `SLOT_CAPACITY` 32,768 frames (0.68 s). 64 × 32,768 = 16 × 131,072, so **audio memory does not change** (only 48 more slot headers). The count equals `MAX_SIMULTANEOUS_VOICES`, so every voice can have a slot. This also lets 32 long unwarped stems play, which they cannot today.

- `FILL_FRAMES` drops from 16,384 to 8,192.
- `pendingQuiesce` is a 32-bit mask (`web/src/audio/io/scheduler.ts:52`) and becomes two words.
- Source chunks are fetched at least 131,072 frames ahead, whatever the ring holds.
- Warped clips always stream; they never use the resident pool.

That 0.68 s is enough on a weak machine is an estimate. Phase 2 gates it with a 400 ms stall test.

### 5.4 Changing what is playing

Slots are matched by clip id alone today (`core.rs:108-112`), so a new map for a playing clip leaves a gap. Instead:

1. The new graph and recipes go to the workers first. The old graph keeps playing, whole.
2. The sections in the next 0.68 s of audible clips are planned and filled into spare slots.
3. The graph is swapped in, with the engine's existing 128-sample declick. The slot lookup compares the clip id **and** the first 64 bits of the hash, so old and new slots can coexist.
4. After `WARP_SWAP_TIMEOUT_MS = 2_000` the swap happens anyway. Clips that aren't ready are silent and hatched until they are.

A newer edit replaces a waiting one. Only graphs that change a sounding warped clip wait; a fader move does not.

| Wait after the pointer is released | Estimate, from §3.2 |
|---|---|
| One marker, beats marked | under 10 ms of planning, plus the fill |
| One marker, none nearby | two full sections, about 50 ms |
| Tempo change, 32 clips with beats marked | about 0.4 s |
| Tempo change, 32 clips without markers | about 0.8 s; 1.6 s on a machine half as fast |

Play and seek use the existing wait for slots to fill.

**Rejected**

| Alternative | Why not |
|---|---|
| Stretch on the audio thread | Costs 0.3 to 0.6 of a core inside a hard deadline, in bursts, and needs the source there too. The 32-track budget (ADR 0003) has no such room |
| Render whole clips and cache them | 2.9 GB (§3.1), and minutes of audio redone after each tempo edit |
| Store rendered audio in R2 | Same size, plus an upload before a collaborator can hear an edit |
| Render on the server | Editing would need a network |

## 6. Decision 3: the algorithm

### 6.1 Splicing, for all three modes at first

Let the timing error be `e(v) = (v + d) − src(v)`, where `d` is the current offset into the source. The planner:

1. Plays the source verbatim while `|e|` is below the tolerance.
2. Then looks for a jump that reduces the error. It scores each lag by normalised cross-correlation, first at 1/8 rate and then at full rate, and takes the best of 4 nearby positions, stopping early above 0.95.
3. Crossfades with a raised cosine. The gain is divided by `sqrt(a² + b² + 2ab·max(ρ, 0))`, so the level holds whether or not the two sides match.
4. Never jumps inside the protected time after an attack.
5. Ends every section with a jump to zero error, completed 48 frames before the boundary. At a marker this is exact. At a plain section boundary the planner picks the best-matching place in the last 24,000 frames.

Both channels use the same jumps, scored on their sum of correlations, so the stereo image cannot shift. A section whose source and output lengths are equal has zero error throughout, makes no jumps, and is **bit-identical** to the source.

| Constant (frames) | Drums | Voice, Mix |
|---|---|---|
| Tolerance | 240 (5 ms) | 480 (10 ms) |
| Lag range | 96–480 | 96–960 |
| Crossfade | 256 | 480 |
| Comparison window | 512 | 960 |
| Protected after an attack | 1,440 (30 ms) | 960 (20 ms) |
| Zero error forced at | every detected attack | markers only |

Lags up to 960 frames cover one period down to 50 Hz. In Voice and Mix, an attack without a marker may be up to 10 ms off; marking it makes it exact.

**Attacks** come from a new local detector in `daw-warp`. `OnsetAnalyzer` normalises over the whole recording, so its result for one section would need the full file. The local one compares energy in 64-frame blocks with the 10 ms before, using at most 4,096 frames of context, and its constants are fixed per engine. It is not yet written or measured.

### 6.2 Why not spectral, now

A phase vocoder is clearly better on sustained sound (§3.2) and affordable. But on the mix, once attacks were pasted in to keep them on time, it scored no better than splicing. It also is not bit-identical at ratio 1, and its phases depend on everything before them, so random access needs stored checkpoints.

So all three modes ship on one engine. **Mix is the likely weak spot.** Phase 1 ends in a listening test, and a spectral engine 2 for Mix is phase 5 if it fails. The `engine` byte allows that without changing any existing song: a stored warp names its engine, and an engine's output never changes once released.

### 6.3 Determinism

- Scalar Rust, `+ − × ÷ sqrt` on `f32`; tables from `libm`; no fused multiply-add.
- Sums run in 8 explicit lanes, so vectorising cannot reorder them.
- Ties go to the smaller lag, then the earlier position.

### 6.4 Libraries and licences

Licence files read on 2026-12-30:

| Library | Licence | Verdict |
|---|---|---|
| Rubber Band | GPL-2.0 or commercial | Ruled out |
| SoundTouch | LGPL-2.1 | Ruled out by our permissive-only rule |
| Bungee | MPL-2.0 | Ruled out by the same rule |
| Signalsmith Stretch | MIT | Allowed, but C++ templates, seeded from `std::random_device` by default, and random phases above 2× through an implementation-defined distribution. Useful as a listening reference |
| `dbry/audio-stretch` | BSD-3-Clause | Allowed; a similar idea in C. No plan/render split |
| Sonic | Apache-2.0 (GitHub's metadata; file not read) | Speech only |
| Rust crates `wsola`, `timestretch`, `wavegraph-vocoder` | not checked | Streaming designs; none was evaluated for random access or fixed output |

**We write our own.** The prototype planner and renderer are about 100 lines, and what we need most (random access, exact markers, equal bits) is what the libraries do not offer.

### 6.5 Patents

This is not legal advice, and Google Patents calls its own status data an assumption.

- [US6549884](https://patents.google.com/patent/US6549884) (Laroche and Dolson, phase-vocoder pitch shifting): listed as expired.
- [US8019598](https://patents.google.com/patent/US8019598) (Texas Instruments, phase locking by Bark bands): listed as active until December 2028. Engine 2 must not lock phases by Bark band.
- [US7565289](https://patents.google.com/patent/US7565289B2/en) (Apple, avoiding echoed transients): listed as active until September 2027. We read its description but **not its claims**. It should be reviewed before phase 1 ships, since we also treat transients specially.

Splicing by waveform similarity has been published since the 1980s and 1990s. We found no active patent on it, but did not search exhaustively.

## 7. Decision 5: data model and sync

### 7.1 One cell

A new optional field on `Clip`, id **14**, with a new value type:

```rust
// daw-crdt
clip_field::WARP: u32 = 14;
CellValue::Warp { engine: u8, mode: u8, steps: Vec<u32> }
// steps = [frame_0, tick_0, d_frame_1, d_tick_1, d_frame_2, d_tick_2, …]
```

After the first pair the numbers are differences, so "sorted and far enough apart" is a check on each number alone, and the cell is small. Typical markers take about 10 bytes of JSON and the worst 21, so a full cell is about 20 KB, at most 43 KB.

No new table is needed. If one ever is, 14 is the first free `TableId`: 0–9 and 12 are used, 10 and 11 are reserved (`crates/daw-crdt/src/types.rs:81-100`), and 13 is reserved by PRD 0020.

| | One cell per clip | One row per marker |
|---|---|---|
| Quantize 2,048 attacks | 1 write | 4,096 or more writes, over the 1,024 limit |
| Duplicate, split | 1 write | One row per marker, again |
| Two people move different markers of one clip at the same moment | The later one wins, the other is lost | Both kept, but the pair may break I1 |
| Undo | 1 cell | Thousands |

Markers constrain each other, so the list is the smallest unit that can be valid by itself. The cost is stated plainly: **simultaneous marker edits on the same clip keep only the last one**. History still holds the other.

### 7.2 Concurrent edits

| Two edits at once | Result |
|---|---|
| Marker edit and trim, move, gain or fade | Both apply; different cells |
| Marker edit and split | Both apply. The new half has the old markers, so the halves may not match until warped alike |
| Warp on, and a trim in samples | Warp wins; the trim is not heard, and stays stored for when warp is turned off |
| Warp on, and a split of the unwarped clip | The split's length is in samples, so the warped left half plays under the right one. Visible as an overlap; undo fixes it |
| Warp off or its undo, and a marker edit | The later write wins. If warp survives but `length_ticks` does not, the clip plays **unwarped** with `WarpIncomplete` |

`asset_offset_samples` and `length_samples` remain required on every audio clip, so unwarped playback is always available as the safe fallback.

### 7.3 Validation

| Where | Checks |
|---|---|
| Client and `daw`, before sending | Everything below, plus ratios within 1/4 to 4 at the current tempo |
| Server (`validator.ts`) and `daw-crdt` | Known engine and mode; even count; 2–2,048 markers; gaps (I1); last frame ≤ 172,800,000; last tick ≤ `MAX_WARP_TICK`; at most 65,536 markers per song. A bad batch is rejected whole |
| Compiler | The last marker's frame is within the recording; the clip is audio. Otherwise it plays unwarped with a diagnostic |

The server does not check ratios, since a concurrent tempo change can make any ratio invalid. The per-song cap can be passed by offline edits that merge later; the compiler then leaves clips past the cap unwarped, in clip-id order, with `WarpLimitExceeded`.

Clients split large groups by bytes as well as writes: 524,288 bytes hold 12 worst-case cells, so a 32-batch group holds 384 fully marked clips. Above that, the paste is refused before anything is sent.

### 7.4 Versions and old software

| Thing | Change |
|---|---|
| `PROTOCOL_VERSION` | 5 since PRD 0020, so **6** here, or the next free number at merge |
| Graph `FORMAT_VERSION` | **No bump**: recipes are a separate buffer with their own `WARP_RECIPE_VERSION = 1` |
| Worklet `ABI_VERSION` | 3 → 4 (slot count and hash words) |
| `OPTIONAL_FIELDS` (`workers/sync-server/src/fields.ts:66`) | `WARP → unset`, so undo can remove it |

- **An older tab** is refused at hello (`workers/sync-server/src/song-do.ts:495`) and asks for a reload. It cannot edit.
- **An older `daw`** is told to update by the server once a song has cells it cannot read, a check that PRD 0020 added for grooves (`X-Daw-Protocol`); extend it to `WARP`. Versions from before that check have no other over HTTP. Such a `daw` fails to parse the unknown value type (`crates/daw-cli/src/http.rs:293`) and stops before changing anything. This is why the cell is a new *type*: a new field holding a known type would be accepted and ignored. A test must pin this behaviour.
- **Rolling the server back** after warps are stored is the one real hazard. Phase 1 therefore ships reading, validation and the protocol bump. `daw render` can render a warp from local TOML, but `daw push` refuses to send one, so nothing writes the cell until phase 2. Phase 1 is the oldest safe rollback target.
- Songs without warps have no new cells, and nothing is migrated.

**Rejected:** storing markers with the recording (two clips of one recording need different markers); an opaque base64 blob (saves about a third and cannot be read when debugging).

## 8. Quantize, editor and CLI

### 8.1 Quantize by warping

`Q` opens the existing panel, which gains a **Warp / Slice** switch. Warp is the default. Threshold, strength and swing work as before; crossfade is only shown for Slice.

1. Take the detected attacks inside the window that pass the threshold.
2. Turn warping on if needed (§4.5).
3. Pin both window edges where they are, so nothing outside moves.
4. Target tick = `quantize_tick(attack's song tick, grid, swing, strength)`.
5. In time order, keep an attack only if it satisfies I1 and the ratio limits against the last one kept and the end pin. Of two attacks aiming at one line, the first is kept.
6. Replace the markers inside the window; keep those outside.

This is one batch, so one Cmd+Z. More than 2,048 markers is refused ("Too many hits. Raise the threshold.").

### 8.2 Clip editor

| Action | Gesture |
|---|---|
| Turn warp on or off | `Warp` button in the toolbar, with a Drums / Voice / Mix choice |
| Add a marker | Double-click the waveform. It snaps to a detected attack within 6 px |
| Move | Drag the handle. Snaps to the grid; Cmd/Ctrl bypasses it, as elsewhere |
| Delete | Select, then `Delete`. Below two markers it is refused |
| Cancel a drag | `Escape` |

No new keyboard shortcut is needed. A drag stops at the limits in §4.1. The waveform is drawn through the map immediately, from the existing peaks. The old sound plays until the pointer is released, then one write is sent. Intervals not ready or out of range use the 45° hatch of ADR 0006.

### 8.3 TOML and commands

```toml
[clip.warp]
mode = "drums"
engine = 1
markers = [[0, 61440], [24310, 62400], [47950, 63360]]  # [source frame, content tick]
```

Absolute pairs, because people edit this file. The clip then uses `start_ticks`, `length_ticks` and `offset_ticks`. `pull` followed by `push` changes nothing.

- `daw warp <clip> --mode drums|voice|mix` and `daw warp <clip> --off`
- `daw quantize … --mode warp`, beside today's `slice`

## 9. Later features

- **Grooves (PRD 0020):** shift marker ticks when compiling, then drop any marker that breaks I1. Nothing new is stored on the clip.
- **Pitch correction (BEN-93):** adds a pitch curve to the recipe and its own renderer (pitch-synchronous overlap-add), in the same sections, cache and slots. It will need its own cell.

## 10. Failure modes and limits

| Situation | Behaviour |
|---|---|
| Tempo pushes a ratio past 1/4 or 4 | Held at the limit (§4.3); markers stay on time; hatched |
| Source chunk not downloaded | Playback silent and hatched, as for any clip today; export and `daw render` fail with an error |
| Marker past the recording's end, unknown engine, missing `length_ticks` | Plays unwarped, with a diagnostic. Export and `daw render` fail on an unknown engine rather than write a wrong file |
| Warp worker crashes | Restarted once; plans are recomputed. A second crash leaves warped clips silent and shows a notice |
| More than 64 voices at once | Existing voice priority applies |
| More than 32 sounding clips change at once | Too few spare slots: those without one are refilled in place, with a declicked gap |
| Compressed 4:1 on a cold network | Needs 4× the download rate; Play waits, and a dropout is silent |
| Digital silence, or no match found | Similarity counts as 1 for silence; otherwise the best candidate is used with the power-preserving fade |
| No legal jump before the section ends | The error grows until the forced jump at the boundary; never past it |
| One-hour clip | 1,319 sections, planned on demand |
| Position arithmetic | `i128` products; the largest `v` is 23,101,440 × 150 = 3.47 × 10⁹, held in `u64` |

**Self-review.** Three attacks changed the design. Concurrent edits: a surviving marker cell without its window fields led to the unwarped fallback. Tempo ramps: even motion in samples made split halves disagree across a tempo boundary, so motion is even in ticks with extra knots. 32 tracks: 16 slots could neither play nor swap them, hence §5.3 and §5.4.

## 11. Phases

| # | Ships | Done when |
|---|---|---|
| 1 | **Measure first**, then `daw-warp`, the model, the cell with server and CLI *reading and validation*, and `daw render` from local TOML. No UI, and `daw push` refuses warps | The unmeasured items below have numbers. The gates of §12 pass. The user has listened to three real recordings (drums, voice, mix) at 0.8, 0.95, 1.05 and 1.25 and accepted Drums and Voice. The patent in §6.5 is reviewed |
| 2 | Browser playback and export: workers, 64 slots, swap without gaps; `Warp` button; `daw push` of warps | 32 warped clips play 60 s with no underrun, through one tempo change; export equals `daw render` bit for bit |
| 3 | Quantize by warping; `daw warp`; `daw quantize --mode warp` | A 32-bar drum take is quantized with one write and undone with one Cmd+Z |
| 4 | Marker editing in the clip editor; takes and comps of warped clips | Playwright cases pass |
| 5 | Only if Mix fails its listening test: spectral engine 2 | Beats engine 1 on the mix in §12 and in a blind listen |

Phase 1 measures, in order: the local attack detector on real drums; Mix with zero error forced only at markers; plan time on a slow machine and in CI; vibrato pitch at 0.5 with a better estimator.

**Out of scope:** tempo detection, changing the song's tempo to match a recording, pitch and formant controls, warping several clips as one group, stretching sampler instruments, curves between markers.

## 12. Verification

| Test | Gate |
|---|---|
| Time map, property tests with random markers and tempo maps, including ramps | I1–I6 hold; compared with exact rational arithmetic |
| Random access | Any 1,000 random ranges equal the straight render, bit for bit |
| Null tests | Warping just turned on equals the unwarped clip inside the window; split halves equal the whole |
| Golden hashes, native and WASM | Equal, for each mode at 0.5, 0.8, 1.02, 1.25, 2.0 and one ramp |
| Existing golden hashes | Unchanged |
| Attack at a marker | Within 1 sample |
| Unmarked attack | Within 5 ms (Drums), 10 ms (Voice, Mix) |
| Pitch, steady tones, 0.5–2.0 | Mean within 2 cents |
| Level, steady tones | Within 0.5 dB of the source's range |
| Clicks | On steady tones, energy above 12 kHz in each 5 ms around a jump at most 6 dB over the source's |
| Sync simulation (DST) | Warp, trim, split, tempo and undo from 3 clients converge, and the compiler never fails |
| Old readers | A frozen copy of the version 5 parser rejects a `Warp` cell |
| CPU in CI | Existing audio-thread gates unchanged. Planning ≤ 30 ms and rendering ≤ 2 ms per second of output in WASM (about 3× and 5× the prototype; to be set from CI figures in phase 1) |
| Memory | Worklet ≤ 100 MiB as today; slot memory unchanged; plan cache ≤ 16 MB |
| Stall | A 400 ms pause of the I/O worker causes no underrun |
| Playwright | Turn on, drag, snap and bypass, delete, quantize, one undo, tempo change during play, two users on one clip |

## 13. Open questions

1. **Is "last edit wins" acceptable when two people move markers on the same clip at the same moment?** Recommendation: yes. It needs both within one round trip, or one of them offline, and history keeps the loser.
2. **Should quantize default to Warp or Slice?** Recommendation: Warp once phase 3 ships, as it keeps the clip whole.
3. **If Mix sounds poor in phase 1, hold the release or ship Drums and Voice first?** Recommendation: ship those two and hide Mix until engine 2.
