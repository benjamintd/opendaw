# ADR 0009: MIDI Input, Note Clips & Instruments

- **Status:** Implemented; phase 5 as built is described in PRD 0016 §2.2
- **Date:** 2026-12-29
- **Builds on:** ADR 0001 (`TrackKind::Midi = 3` and `ClipKind::Midi` are reserved there), ADR 0002 (cells, batches, undo), ADR 0003 (command ring, graph transfer), ADR 0004 (`PluginCategory::Instrument`)

---

## 1. Goal

Plug in a keyboard, arm a track, play, record, fix the notes, and have every collaborator and `daw render` hear the same thing.

The browser never sends live audio to other people today, and this does not change it: others see the notes when the take ends, as with audio takes.

**Out of scope:** MIDI out and clock sync, MPE, per-note automation, third-party instruments (ADR 0004 Tier 2), notation view.

---

## 2. Decisions

### 2.1 Notes are one cell each

A new table `Note = 8`, one row per note, with a single field holding the whole note:

```rust
pub struct Note {
    pub clip_id: EntityId,
    pub start_tick: u32,     // relative to the clip's content
    pub length_ticks: u32,   // >= 1
    pub pitch: u8,           // 0..=127
    pub velocity: u8,        // 1..=127
    pub deleted: bool,
}
```

| Option | Why (not) |
| :--- | :--- |
| **One cell per note** (chosen) | Two people can edit different notes of one clip. Undo works as it is. 1,024 notes fit in one `ChangeBatch`. |
| One cell per note *property* | Merges a move with a velocity change on the same note, which hardly ever happens, for 6 times the rows and writes. |
| One blob per clip | Smallest, but the last person to touch a clip erases what others did in it. |

If two people change the same note at the same moment, the later edit wins as a whole.

**Clip:** `ClipKind::Midi { length_ticks, offset_ticks }`. It always starts at `TimelinePos::Ticks`, so notes follow the tempo, unlike audio clips. Splitting and trimming only change the window; notes outside it are kept but silent. Splitting copies the notes into the new clip.

**Limits:** `MAX_NOTES = 16_384` per song and `MAX_NOTES_PER_CLIP = 4_096`.

### 2.2 An instrument is a plugin in the first slot

A MIDI track (`TrackKind::Midi`) is an audio track whose sound comes from an instrument instead of clips. The instrument is a normal `PluginInstance` with category `Instrument`, so parameters, automation, undo, agent edits and the visual editors need nothing new. After it come the usual effects, fader, sends and meters.

The compiler uses the first active instrument in the chain and reports any other as a diagnostic. An instrument on another kind of track is a diagnostic too.

`DspNode` gains one method with an empty default, so the effects do not change:

```rust
/// `offset` is the sample inside this quantum. Called before `process_stereo`.
fn note_event(&mut self, offset: u8, event: NoteEvent) {}
```

**First two instruments:**

1. **`daw://builtin/synth`**: 16 voices, built on the Plaits sound engines (§2.9): virtual analog with a filter, FM, waveshaping, string machine. We add the amplitude envelope, voice handling and stereo spread.
2. **`daw://builtin/drums`**: 16 pads. A pad plays either a **synthesized drum** (kick, snare, hi-hat models from Plaits) or an **audio asset** with up to 3 velocity layers. Samples are ordinary content-addressed assets, so upload, cache and sync already exist.

**Two free kits come with it:**

| Kit | Source | Size |
| :--- | :--- | :--- |
| **Electronic** (808 style) | Plaits drum models, computed live | No samples to download |
| **Acoustic** | Hits selected from Virtuosity Drums; clap, shaker and tambourine from VCSL | Target: under 15 MB of FLAC |

A sampled piano comes later: it needs large sample sets and streaming.

### 2.3 Playback

The compiler turns notes into a sorted array of `(sample, length, pitch, velocity, track)`. The engine plays it sample-accurately, with these rules:

- Stop, seek, loop wrap, mute and a graph swap that removes a sounding note all send note-off. No note may hang.
- After a seek into the middle of a note, the note stays silent (the usual behaviour).
- Voice stealing is deterministic: oldest released voice first, then oldest. Otherwise renders would differ between machines.
- Synth phases reset on note-on, for the same reason.

`GRAPH_TRANSFER` grows from 2.5 MB to 3 MB for the notes, and the graph `FORMAT_VERSION` goes to 2.

**Speed:** the engine's worst case is already 557 µs in WASM per 2,667 µs quantum. Instruments get a budget of 400 µs for 64 voices in total, enforced by `MAX_INSTRUMENT_VOICES`. Measured on an Apple Silicon laptop, 64 voices, median per quantum:

| | Analog | FM | Waveshaper | Strings | Drums |
| :--- | ---: | ---: | ---: | ---: | ---: |
| Native, quiet machine | 183 µs | 310 µs | 208 µs | 177 µs | 176 µs |
| Native, busy machine | 251 µs | 462 µs | 308 µs | 262 µs | 262 µs |
| WASM (Node), busy machine | 302 µs | 505 µs | 410 µs | 294 µs | 337 µs |

So the budget holds natively on a quiet machine. In WASM, 64 FM voices go over it, but the whole engine still stays far below the length of a quantum.

### 2.4 Live input

```text
keyboard → Web MIDI (main thread) → command ring → worklet → instrument
```

- **Browsers:** Chrome and Edge support Web MIDI and ask for permission. Firefox supports it behind an add-on style prompt. Safari does not, as of late 2026 according to third-party reports, so it gets the computer keyboard only.
- **Which track plays:** the one being recorded, else the selected instrument track, else the armed one. Pressing a key never changes the song.
- **Computer keyboard** as an input (`A W S E D F…`, off by default), because it works everywhere and needs no hardware. While it is on, it takes the letter shortcuts, except `R`, `M` and others that are no piano key. Keys are matched by position (`event.code`), so the piano has the same shape on AZERTY. `Z X` change the octave, `C V` the velocity. On drum tracks the 16 keys are the 16 pads.
- **Live latency** is the output latency plus about one quantum, plus main-thread delays. A busy main thread delays notes; AudioWorklets cannot read MIDI themselves. The rAF loop has to stay short.
- **No stuck notes:** live notes are released when the window loses focus, a device is unplugged, or the input changes. Two inputs may hold one note; the last one ends it. The sustain pedal works per device and channel.
- **The transport leaves live notes alone** when it stops or loops. A jump, including the one at Play and at record start, silences them.
- **Low-Latency Record Mode** applies to the armed track as it does for audio.

### 2.5 Recording

The musician plays along to what they *hear*, which is `outputLatency` behind the engine. A note's position is therefore:

```text
note_sample = transport_sample at (event.timeStamp − outputLatency)
```

using `AudioContext.getOutputTimestamp()` to map between the two clocks. Audio's round-trip calibration measures input and output together, so it cannot be reused as is.

- The take is one `ChangeBatch` when it ends (or several, above 1,024 writes), so undo removes the whole take.
- Raw timing is kept. Quantize is a separate, undoable edit with a strength setting.
- Notes held at Stop end there. Notes played up to 1/16 before the punch-in are moved to it.
- Overlapping takes use the same picker as audio takes. MIDI adds a second choice, **overdub**, which adds notes to the clip at the punch-in and makes it longer if needed.
- With Loop on, recording goes round the loop, for notes as for audio (PRD 0014 §2.2). Without overdub each pass with notes is a take; with overdub all passes go into one clip over the loop. While a take runs, positions count on past the loop end, so what was heard never goes back in time.
- A take without notes makes no clip.

### 2.6 UI

- **`+ Inst`** next to `+ Track`, and an input selector (device, channel) in the track header when armed.
- **Notes** tab in the bottom dock: a piano roll that shares the timeline's zoom, grid and snap, with a velocity lane. Draw, move, resize, marquee, copy, quantize, transpose. It shows all audible clips of the selected track, and a note added outside of them brings its own one-bar clip.
- Edits keep every note inside its clip, and drum notes on the pads. Selecting notes deselects clips, so `Delete` never means both.
- Quantize uses the snap grid, or 1/16 when snap is off. It applies to the selected notes, else to the selected clips.
- Drum tracks show pad names instead of piano keys.
- MIDI clips on the timeline show their notes instead of a waveform.
- Editors for the synth and the drum pads, in the style of the current plugin editors.

### 2.7 Agents

`daw pull` writes notes as one line each in the clip's TOML, sorted by time then pitch, so diffs stay readable. `daw render` and `daw analyze` work without changes because they share the engine.

### 2.8 Compatibility

Clients that do not know `Note` or `ClipKind::Midi` cannot open a song that uses them. `PROTOCOL_VERSION` goes to 2, and the server answers older clients with `unsupported_protocol`, shown as "Update required — reload". Existing songs need no migration.

### 2.9 Open Sources We Reuse

The project is MIT, so only CC0, MIT, Apache-2.0 and similar licenses fit. Licenses were read at the source on 2026-12-29.

| Source | License | Use |
| :--- | :--- | :--- |
| [mi-plaits-dsp-rs](https://github.com/sourcebox/mi-plaits-dsp-rs) (`df29b66`), a Rust port of Mutable Instruments Plaits | MIT, as is [the original](https://github.com/pichenettes/eurorack) | Synth engines and drum models. `no_std`, `libm`, and designed for 48 kHz like our engine |
| [Virtuosity Drums](https://github.com/sfzinstruments/virtuosity_drums) | CC0 | Acoustic kit: kick, snare, toms, hi-hat, ride, crash. The full set is about 1.2 GB with 6 microphone positions, so we ship a small selection |
| [VCSL](https://github.com/sgossner/VCSL) | CC0 | Percussion that Virtuosity lacks; later, other sampled instruments |

**Rules for the Plaits code:**
- Copy only the modules we need into the repository, pinned to the commit above, with both copyright notices in `THIRD_PARTY_NOTICES.md`.
- **Leave out `resources/sysex.rs` and the speech word data.** The first holds DX7 patch banks, the second recorded speech data, and where they come from is not documented. `voice.rs` depends on the patch banks, so we call the engines directly.
- "Mutable Instruments" is a trademark and its author asks derivatives not to use the name. It appears in the notices only, not in the UI.
- The port's author says mistakes are likely. Our golden hashes catch changes, not wrong sound, so compare it with the original by ear and by spectrum.
- Our FM feedback reads the output four samples late. The original reads it one sample late, which kept the processor from working on several samples at once.

**Rejected:** Surge XT, Dexed and Helm (GPL). Dirt-Samples (no license). Free 808/909 sample packs: we found none with a confirmed CC0 license, and the Plaits models make them unnecessary.

---

### 2.10 MIDI files

`crates/daw-midi` reads and writes Standard MIDI Files. `daw` and the browser (through WASM) run the same code, so a file becomes the same notes in both.

- **In** (drop, file picker, `daw import`): formats 0 and 1, up to 4 MiB. Each track with notes gets a new track and a clip; format 0 is split by channel. Channel 10 becomes drums. A file with one part goes on the instrument track it is dropped on. Positions stay in beats, rounded to 960 PPQ.
- **Tempo and time signature** are taken only if the song has no clips, in the same step. Otherwise they are ignored.
- **Not imported:** controllers, pitch bend, sustain and pressure. The notice says so. SMPTE time and format 2 are refused.
- **Untrusted input:** the parser refuses a damaged file as a whole, and the plan is checked against the limits of the song before anything is written.
- **Size:** up to 1,024 writes are one batch and one undo step. A bigger import is several batches with one `group_id`: one entry in Activity, several undo steps.
- **Out** (menus, Export panel, `daw export-midi`): what plays. Notes outside their clip's window and muted clips, so also takes that are not chosen, are left out; a song also leaves out silenced tracks. A clip or track asked for by itself is always there. Viewers may export from the menus.
- **Dragging a clip out to the desktop** is not built: it works in Chromium only, and audio would have to be rendered before the drag starts.

## 3. Phases

Each phase ends with something you can use.

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1 | Notes in the model, CRDT, server, compiler and engine; the synth and the electronic drum kit | An agent can write notes and beats, and you hear them | DST covers notes; golden hashes for the synth; no hanging notes in a fuzz test; voice budget measured |
| 2 | Live input: Web MIDI, computer keyboard, `+ Inst`, monitoring | You can play the synth | No dropped or stuck notes over 10 minutes of playing |
| 3 | Recording, takes and overdub, notes drawn on clips | You can record a part | A recorded click-along lands within 5 ms of the grid on a real interface |
| 4 | Piano roll, quantize, transpose | You can fix a part | Two people edit one clip at once without losing notes |
| 5 | Acoustic kit pack (on `SharedArrayBuffer`/R2 FLAC pipeline per PRD 0016 §2.2), per-pad gain/pan/tune/choke, and drag-and-drop custom one-shot WAVs on `DrumEditor`'s 16-pad UI | You can build a beat with real acoustic or custom sampled drums | Samples load for a second user without a gap |

Phases 4 and 5 are independent of each other.

**Phase 1 checks:** 10,000 DST seeds with notes; golden hash `instruments` (all four engines, all 16 pads) identical in native code and WASM; 5,000 seeds of the hanging-note fuzz; zero allocations; a browser test in which an agent pushes a beat and it plays. How it sounds has not been judged by ear.

**Phase 2 to 4 checks:** a random-input test over keys, two devices, pedals and track changes that looks for stuck notes; a live-note fuzz in the engine; zero allocations; browser tests in Chrome that play, record, quantize and draw with the computer keys, and play a simulated MIDI device. **Not checked:** a real MIDI keyboard, the 5 ms target on a real interface, 10 minutes of continuous playing, Safari and Firefox.

---

## 4. Open Questions

1. **Safari:** is "computer keyboard only" acceptable there?
