# PRD 0017: Agent Ergonomics — the Site Helps Like `daw` Does

- **Status:** Phase 1 is implemented, and of Phase 2, §3.4 (big pushes), §3.5 in `daw` (shorthand, `duplicate`, a catalog that explains itself, the `diff` summary) and §3.6 (warnings and history labels). The rest is proposed
- **Date:** 2026-12-29
- **Builds on:** ADR 0002 (cells, batches, `server_seq`), ADR 0005 (`daw`, TOML projection, telemetry), PRD 0015 (`daw mcp`, batch diffs), PRD 0016 (`ParamUnit::Enum`, presets)
- **Changes:** PRD 0015 §2.1 gives MCP to agents that have the CLI. This PRD gives the same tools to agents that have only the URL

---

## 1. Summary

An agent that is given a song's URL and a token can read the song, change it, hear what it did and undo it. It needs no install, no browser and no reading of our source.

`daw` already does all of this well, but only for an agent that has the repository. **The site should help in the same way:** the same files, the same operations, the same words in the errors. There is one implementation with several doors, not a second product.

### How we know: a cold-start trial

On 2026-12-29 an agent got the URL of an empty song and one instruction, "make a complex song", and was told not to look at the repository. It delivered 88 bars with 5,432 notes and 288 automation points. It never discovered that `daw` exists.

| What happened | Why | Fixed in |
| :--- | :--- | :--- |
| It learned table and field numbers from the minified bundle, and copied the UI's WebSocket traffic | `/llms.txt`, `/api/v1`, `/mcp` and `/docs` are all 404. Nothing on the site mentions `daw` | §3.1 |
| It wrote its own sync client | The API speaks cells. The TOML files exist only inside the CLI | §3.2 |
| It recorded the browser's output in real time, four browsers at once, to check the mix | `daw analyze` does this offline, but there is no equivalent on the site | §3.3 |
| Its first mix peaked at 1.34 (full scale is 1.0), with about 87% of the energy below 120 Hz in the choruses. It looked fine in the data | Only measuring showed it | §3.3 |
| It split 7,774 writes into 72 batches by hand | A batch holds 1,024 writes. `daw push` refuses more and says "push it in smaller steps" | §3.4 |
| It measured the synth's four engines to find out what they are | The names are in the web UI and the Rust source, but not in the catalog. So are the drum names | §3.5 |
| A 9 GHz cutoff, an unknown parameter and a note in a clip that doesn't exist were all accepted silently | The server checks types and fixed ranges, not meaning | §3.6 |
| Its opening tempo of 92 did nothing | Each song is created with a 120 BPM event at tick 0. With two events on one tick, the highest id wins | §3.6 |
| Synth tracks 17–24 of a test song were silent | `MAX_SYNTH_INSTANCES = 16`. The compiler reports `DspPoolExhausted`, but the batch ack doesn't | §3.6 |
| The catalog changed while it worked: a piano appeared | A deploy. Nothing tells a client that the version changed | §3.7 |
| It left four test songs behind | It had nowhere else to try things, and songs can't be deleted (PRD 0010) | §3.2 |

What worked and must stay: atomic labelled batches, revert, errors that name the exact write (`writes[139] must be a UUID`), and editing alongside a person without conflicts.

---

## 2. Principles

1. **One implementation, several doors.** Projection, parsing, diffing, inspection and measurement are Rust code used by the CLI and the site. A door may add transport, never behavior.
2. **The URL is enough.** Everything needed to start is reachable from the address a person pastes.
3. **Text in, sound measured out.** An agent edits readable files and gets numbers and problems back. It never has to handle a cell, an HLC or a rank.
4. **Look before you push.** Every change can be checked and measured without touching the live song.
5. **Say what is wrong and what to do.** A result that will not sound as written always carries a warning.
6. **Never undo a person's work by accident.** An edit made from an old copy loses to newer edits, and says so.

---

## 3. Capabilities

### 3.1 A front door

- **`GET /llms.txt`**: one page of Markdown. What this is, how to authenticate, the edit loop with one complete example, the operations, the limits, and how to get `daw`. The operation list and limits are generated from the code, so they can't go stale.
- **`GET /api/v1`** returns the same operations as JSON, with input and output schemas.
- **Pointers where agents look:** a `<link rel="alternate" type="text/markdown" href="/llms.txt">` in the page, and a `Link` header on `/` and on API errors. An unknown API route answers with the address of the list, not only `no such route`.
- **The password gate stays.** Everything above is behind it. Its `401` body says how a program signs in (`X-Site-Password`, next to `Authorization: Bearer`), and reveals nothing else. Today that header is documented only in the repository, and Basic auth collides with the bearer token.
- **Invite an agent:** creating a token in Activity → Tokens shows one block to copy, with the song's address, the token, and "read `/llms.txt` first". The token is shown once, as today. The block never contains the site password; the person passes that on separately until the gate is gone.
- Edits made with that token show as **agent** in the history. In the trial they showed as human, because the site's own session was the only visible way in.

### 3.2 The same operations as `daw`

One Rust crate, `daw-ops`, holds what is now in `daw-cli` and doesn't touch disk or network: `project`, `parse`, `diff`, `inspect` and `telemetry`. They already work on in-memory files. The CLI uses it natively; the Worker uses it as WASM.

| `daw` | HTTP, under `/api/v1/songs/:song_id` | MCP tool |
| :--- | :--- | :--- |
| `pull` | `GET files` | `daw_pull` |
| `inspect` | `GET inspect/:topic` | `daw_inspect` |
| `diff` | `POST diff` | `daw_diff` |
| `push` | `POST push` | `daw_push` |
| `analyze`, `compare`, `check` | `POST analyze`, `compare`, `check` | `daw_analyze`, `daw_compare`, `daw_check` |
| `render` | `POST render` | `daw_render` |
| `history`, `revert` | exist today | `daw_history`, `daw_revert` |

- **`POST /mcp`** is a remote MCP server over streamable HTTP. It uses the names and annotations of PRD 0015's local `daw mcp`, so instructions written for one work with the other.
- Every operation returns the envelope `daw --json` uses: `{ ok, data }` or `{ ok, error: { code, message, details } }`. MCP errors carry the same codes.
- The existing cell-level routes stay as they are, for the browser and for sync.

**Editing without a workspace.** The site keeps no copy per agent. `GET files` returns the TOML files and a `base_seq`. The agent sends back only the files it changed:

```json
{ "base_seq": 128, "label": "Darker bass in the verse",
  "files": { "tracks/drive-bass-3f2a9c01.toml": "…" }, "delete": [] }
```

- A file that is not sent is unchanged. A file is only removed when it is named in `delete`.
- Inside a sent file, a missing entity means "delete it", as in `daw`. But if it was created after `base_seq`, the agent never saw it, so it is kept.
- If a cell the edit would change is newer than `base_seq`, the newer value stays and the cell is listed under `skipped_conflicts`. `crdt_cells.server_seq` already makes this check possible. `"on_conflict": "fail"` rejects the whole push instead.
- `push` accepts a client-made `push_id`, so a retry never applies twice.

**Trying things out.** `diff`, `analyze`, `compare`, `check` and `render` take the same `base_seq`, `files` and `delete` and never write. No test song is needed.

### 3.3 Ears on the site

- `analyze` and `compare` return what the CLI returns today: true peak, integrated and per-bar LUFS, stereo, 7-band spectrum and, on request, every track.
- **`check` is new, in both doors.** One call answers "is anything obviously wrong?" and lists problems, worst first. Each has a code, a place (bars, track) and a suggestion:

| Code | Reported when |
| :--- | :--- |
| `clipping` | True peak above 0 dBTP |
| `silent_track` | An unmuted track has notes or audio in the range but makes no sound |
| `low_end_heavy` | Sub and bass bands dominate the whole mix |
| `level_jump` | A section is much quieter or louder than its neighbors |
| `compile_*` | Any compiler diagnostic, such as a synth over the limit |

  Thresholds are named constants, tuned on real songs before release. The last two are hints about taste, so they never fail a push. Sections are PRD 0013 markers when there are any, else windows of 8 bars.
- **`render`** returns a WAV link that expires, plus the SHA-256. The samples are identical to those of `daw render`.
- **It runs in a Worker of its own**, as WASM, behind a service binding (§6). Sync and the web app never share memory with a render.
- One request renders at most `MAX_SITE_RENDER_SECONDS = 600`. Over it, the answer is an error that states the limit, never a partial result. `daw` has no such limit.

### 3.4 Big edits

- `push` splits an edit over 1,024 writes or 512 KiB into several batches by itself, in both doors. Parents go before children: tracks, plugins, clips, then notes and automation.
- The batches share a `group_id`. Activity shows one row, and one Revert undoes all of it.
- At most `MAX_BATCHES_PER_GROUP = 32` (32,768 writes, twice `MAX_NOTES`). Above that the push is refused before anything is written.
- A group is not atomic: collaborators may see it arrive in steps. If it stops halfway, the answer says how far it got, and sending the same `push_id` finishes it.
- History pruning keeps or drops a group as a whole.

### 3.5 Music in the vocabulary of music

**Shorthand on input**, for the CLI and the site alike. `pull` always writes the exact form, so files stay lossless.

| Today | Also accepted |
| :--- | :--- |
| `start_ticks = 122880` (clip) | `start_bar = 33` (1-based) |
| `length_ticks = 61440` (clip) | `length_bars = 16` |
| `start_tick = 1440` (note, from the clip's start) | `start_beat = 1.5` (0-based, 1 beat = a quarter note) |
| `length_ticks = 480` (note) | `length_beats = 0.5` |
| `pitch = 62` | `pitch = "D4"`, or `"kick"` on a drum track. C4 is 60, as in the UI |
| `bpm_milli = 92000` | `bpm = 92` |

`bar` (1-based) also works for automation points and tempo events. Bars follow the time signature of the same edit, and fractions are allowed. Giving both forms is an error. Beats are rounded to the nearest tick, so triplets are exact at 960 PPQ. New entities still need no `id`.

**Copying sections:** `daw duplicate --bars 33..49 --to 65 [--transpose 2] [--track <name>]…`, also on the site. It copies clips with their notes, and automation in the range. Transposing skips drum tracks and audio. Clips that cross an edge of the range are cut in the copy. If a clip or automation of a copied track is in the way, nothing is copied. Automation gets extra points at the edges, so that nothing outside the copy changes. Tempo events are not copied. The trial's second chorus was exactly this.

**A catalog that explains itself.** `inspect plugins` gains, from `daw-model` as the single source:

- Engine names, through PRD 0016's `ParamUnit::Enum`, with what the three tone controls do in each. There are six: Analog, FM, Waveshaper, Strings, Noise, Supersaw. The UI shortens two of them to "Wave" and "Super".
- The 16 drum names, from `drum_kit.rs`.
- One line per parameter on what it does to the sound, written where it isn't obvious. FM's `harmonics_pct` sets the frequency ratio, and most positions are inharmonic.
- Instance limits, such as 16 synths and 8 drum machines per song.
- PRD 0016's presets, as the recommended starting point.

The texts are in `daw-model/src/catalog.rs` and not in the descriptors, so they are not part of `catalog_hash` (§3.7): a better sentence must not tell every older `daw` that the plugins changed.

### 3.6 Warnings instead of silence

- `BatchAck` gains `warnings: [{ code, path, message }]`. The batch is still applied: with concurrent edits, a note can arrive before its clip, and the compiler already copes (ADR 0001).
- First codes: `param_out_of_range` (with the range, and that the value is clamped), `unknown_param`, `unknown_plugin`, `missing_parent`, `duplicate_tempo_tick`, `instance_limit`.
- `push` and `diff` return the same warnings, in both doors.
- **Opening tempo:** `diff` and `push` reject two *new or changed* tempo events on one tick, and name the event that is already there. Songs that already have duplicates still load.
- The browser's label for `DspPoolExhausted` says "Too many delays/reverbs", also for synths and drums. It should name the instrument.
- History labels say what and where: `Bass · High-Pass Freq 80 → 120 Hz`, not `High-Pass Freq`. The full diff is PRD 0015's.

### 3.7 Knowing what version you talk to

- `GET /api/v1`, `GET files`, `GET sync` and the WebSocket `welcome` carry `build_id` and `catalog_hash`.
- When the hash differs from its own, `daw` warns, and names the plugins in the song that it doesn't know. This is needed today: the deployed site has the piano (`daw://builtin/sampler`), and `main` doesn't.
- An operation based on an old catalog still works. The answer says that the catalog changed.

---

## 4. Edge Cases

| Situation | What happens |
| :--- | :--- |
| A viewer token calls `push` | `403`. It may pull, inspect, analyze and render |
| `base_seq` is older than the history that is kept | Works. Cells keep their own `server_seq`, so pruning doesn't matter |
| Someone deletes a track while an agent edits it | The deletion stays. The agent's edits on it are listed as conflicts |
| An agent renames a track | The `id` in the file decides, not the file name (ADR 0005) |
| Reverting a group after someone changed some of its cells | As for one batch today: the later edits stay and are counted |
| A token is revoked during a long render | The render may finish. The next request is refused |
| Many renders at once | A limit per song. Over it: `429` with `Retry-After` |
| The song contains text that reads like instructions | Names and labels are data. `/llms.txt` tells agents so, and tool results keep them inside JSON fields |

---

## 5. Phases

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1 | `/llms.txt`, `GET /api/v1`, pointers, `401` text, agent invite, `daw` downloads, `build_id` and `catalog_hash` | An agent with only the URL finds the way in | A fresh agent makes its first labelled edit without opening the bundle |
| 2 | Grouped pushes, warnings, shorthand, `duplicate`, catalog names — in `daw` first | The CLI is pleasant for a whole song | The trial song (7,774 writes) goes in with one `daw push` and out with one revert |
| 3 | `daw-ops` crate, `files`, `inspect`, `diff`, `push` over HTTP and `/mcp` | The site edits like `daw` | The same workspace and edit give identical writes and errors through both doors, in one shared test suite |
| 4 | Render Worker (§6.1), `check`, then `analyze`, `compare` and `render` on the site | The site has ears | Both doors give the same SHA-256 and the same numbers for the test songs |

Phase 1 is small and removes the largest obstacle, even while the operations are still CLI-only.

**Trial after phase 1** (2026-12-29, local server). The agent got only the invite and the password. Its first edit was in the song after 5 tool calls, and 16 bars with 438 notes, effects and automation after 11, in 3 pushes. It read no JavaScript, wrote no client and made no test song. What still got in its way:

- The formats of automation, sends and plugin parameters were missing from `/llms.txt`. They are there now, and a test pushes the examples.
- `push` renamed new files without saying so. It lists them now.
- For phase 2: `diff` needs a summary per track (one push printed 690 lines), and it shows ids that `push` then replaces. In its first mix the synths were about 20 dB below the drums, partly because of its own settings, and the catalog doesn't explain its engines.
- For phase 4: `check` should flag tracks that are far below the rest, and a render that cuts off a tail.

### How we measure it

We repeat the trial after every phase: a fresh agent, an empty song on a local server, the URL, a token and one sentence. No repository, no hints.

| | Trial of 2026-12-29 | Target after phase 4 |
| :--- | ---: | ---: |
| Read our minified source | yes | no |
| Own sync client or audio recorder written | 2 | 0 |
| Test songs created | 4 | 0 |
| Pushes for the song | 72 | ≤ 10 |
| Problems left that `check` can find | not measured | 0 |

---

## 6. Decisions

### 6.1 The site renders in a Worker

Measured on 2026-12-29 with the trial song (3:17, 9 instruments), on a busy Apple Silicon laptop. The first two rows ran in `workerd`, the runtime behind Workers, with the browser's export module, which also meters loudness and writes the WAV.

| | Measured | Limit (Workers Paid) |
| :--- | ---: | ---: |
| CPU for the whole song | about 22 s | 300 s per request (30 s unless configured) |
| WASM memory, one render | 37 MiB | 128 MB per isolate, shared by its requests |
| WASM memory, two / three live renders | 59 / 85 MiB | same |
| The whole piano, decoded | 87 MiB | same |
| The piano zones this song plays (38 of 120) | 28 MiB decoded, 7 MB as FLAC | same |

So the engine fits, and the simple approach of loading all samples does not: engine and full piano come to 124 MiB before any JavaScript. The rules that make it fit:

- **One render at a time per isolate.** A second one waits briefly, then gets `429` with `Retry-After`.
- **Piano zones in a bounded cache** (32 MiB decoded). The notes are known in advance, so zones are loaded between steps, just before they are needed. The engine already reads them through a callback.
- **Audio chunks are dropped once played.** The browser export does this since 2026-12-29 (`ChunkWindow`): 16 stereo tracks need 58 MiB instead of 380 for one minute, and it no longer grows with the song.
- **The WAV is streamed to R2**, never held in memory.
- `limits.cpu_ms = 300000` on the render Worker only.
- Budget: 37 MiB engine, 32 MiB samples and 24 MiB audio (16 stereo voices, two chunks each) are 93 MiB. A test fails above 100 MiB.

At $0.02 per million CPU milliseconds, this song costs about $0.0005 to render. The 30 million included each month are about 1,300 renders.

**Still to check on Cloudflare, before the rest of phase 4:** the CPU time on their hardware, and that the account is on the paid plan, because the free plan allows 10 ms per request. Not measured either: FLAC decoding, audio tracks, and per-track analysis. If a song at the limit takes more than 200 s of CPU there, we lower `MAX_SITE_RENDER_SECONDS`.

The native `daw` in a Container stays the fallback.

### 6.2 The site serves `daw`

- `GET /cli/<version>/<target>` serves macOS arm64 and Linux x64 builds, and `/llms.txt` lists them with their SHA-256.
- They are built from the same commit as the site and published with it, so a fresh download always knows the site's plugins (§3.7).
- They are behind the password gate like everything else.

### 6.3 Open

**Who pays for renders when songs are public?** Until PRD 0010 has accounts and quotas, only holders of a token can render.

---

## 7. Out of Scope

- Generating music or audio for the agent. We give it good tools; it writes the song.
- Uploading audio through the site's agent interface. `daw import` does that.
- Pushing changes to agents as they happen. They pull again.
- Deleting songs, and tokens that belong to a person (PRD 0010).
- Controlling a person's playback or view.
