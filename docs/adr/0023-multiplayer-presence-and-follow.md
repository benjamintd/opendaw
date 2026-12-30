# PRD 0023: Multiplayer Presence, Collaborator Cursors & Follow Mode

- **Status:** Implemented (Phases 1 & 2; Phase 2b live MIDI audition deferred)
- **Date:** 2026-12-30
- **Builds on:** ADR 0002 (WebSocket `presence` & `live_preview` messages), ADR 0007 & ADR 0008 (`TimelineCanvas` 60 Hz `rAF`, `TransportBar` peer avatars, `peerColor` tokens), ADR 0009 (live MIDI notes), PRD 0010 (accounts & listener roles)

---

## 1. Summary

Today, Garageblood already broadcasts basic `PresenceDto` over WebSockets (`playhead_sample`, `is_playing`, `is_recording`, `armed_track_id`, `recording_range`) and renders collaborator playhead lines, recording boxes, and avatar pills in `TransportBar`. However, `PresenceDto.cursor` is never populated or drawn, peers cannot see where collaborators are pointing or editing, and there is no **Follow** mode to ride along and **hear what another collaborator is hearing** in real time.

Inspired by Figma's multiplayer presence and Follow mode—adapted for a real-time DAW—this PRD adds:
1. **Rich live presence (cursors, focus & selection indicators)** across the Timeline, Piano Roll, Track Headers, and FX Device Chain.
2. **One-click "Follow" mode** on any peer avatar so you **hear what they hear** (synchronized play/stop, playhead position, loop region, live parameter previews, and optional live MIDI jamming) and see what they're looking at.

### Where we are today

| Today | Why it has to change |
| :--- | :--- |
| `PresenceDto.cursor` is validated by `sync-server` (`validator.ts:429`) and typed in `contracts/types.ts`, but always sent as `null` and never rendered | Collaborators feel invisible unless they are actively recording or pressing Play |
| Peer avatars in `TransportBar` are static pills | No way to click a collaborator and jump to or follow their playback and view |
| `PresenceDto` omits `loop` state, selected track, dock tab, and viewport | Even if you match someone's playhead, you miss their loop region, Piano Roll, or FX tweaks |
| Live MIDI notes play locally only until the take finishes (ADR 0009 §1) | Following someone jamming on keys/drums sounds silent until they stop recording |

---

## 2. Decisions & Architecture

### 2.1 Extended Presence Payload (`PresenceDto`, Backward-Compatible)

Extend the existing ephemeral WebSocket `presence` message (zero CRDT writes, zero `PROTOCOL_VERSION` bump because all new fields are optional):

```ts
export interface PresenceDto {
  playhead_sample: number;
  is_playing: boolean;
  is_recording: boolean;
  armed_track_id: EntityId | null;
  recording_range: [number, number] | null;
  cursor: CursorPosDto | null; // { track_id: EntityId | null; sample: number; surface?: "timeline" | "piano_roll"; pitch?: number }
  // Additive optional fields (PRD 0023):
  loop?: { enabled: boolean; start_sample: number; end_sample: number } | null;
  selected_track_id?: EntityId | null;
  dock_tab?: "mixer" | "fx" | "notes" | null;
  focused_plugin_id?: EntityId | null;
  viewport?: { scroll_sample: number; px_per_tick: number } | null;
  following_actor_id?: ActorId | null;
}
```

- **Throttling & zero-idle traffic:** Cursor updates throttle at `<= 15 Hz` (~66 ms) while moving, send `cursor: null` on pointer leave, and send **zero** packets when idle.
- **Immediate flush on transport transitions:** Play, Stop, Seek, and Loop toggle flush presence immediately (bypassing the cursor throttle) so followers react with minimal latency.

### 2.2 Live Collaborator Cursors & Focus Presence (Phase 1)

- **Timeline Canvas (`web/src/ui/timelineRenderer.ts`):**
  - Render smooth-interpolated (exponential lerp in existing 60 Hz `rAF` loop, zero React re-renders) peer cursors with crisp vector pointers + compact `peerColor(peer)` name pill (`10 px` mono/UI text, fading out smoothly after 8 s of inactivity).
  - Keep existing peer playhead lines (with subtle top name flag when playing) and live recording boxes.
- **Piano Roll (`web/src/ui/pianoRollRenderer.ts`):**
  - When a collaborator's cursor is on `surface: "piano_roll"` for the same track, render their cursor at `(sample, pitch)` with their color & name pill.
- **Track Headers & FX Chain focus:**
  - Subtle peer-colored avatar dot / thin outline on the track header or `DeviceCard` a collaborator currently has focused/selected.
- **Toggle:** Compact `Show cursors` toggle in the top bar / view menu (on by default) for distraction-free solo mixing.

### 2.3 "Follow" Mode — Hear What They Hear (Phase 2)

Clicking any collaborator's avatar in `TransportBar` enters **Follow Mode** for that `actor_id`:

- **Synchronized Audio Playback ("Hear What They Hear"):**
  - Mirrors the leader's **Loop** (`enabled`, `start_sample`, `end_sample`) and **Transport** (`play` / `stop` / `seek`) locally against the follower's own deterministic `daw-dsp` AudioWorklet.
  - Because CRDT `SongState` and `LivePreview` knob/fader streams already sync in real time, both users hear the **exact same mix, effects, automation, and live knob rides** at zero audio streaming bandwidth!
  - **Latency compensation & drift guard:** On initial follow or Play/Seek event, seek to `presence.playhead_sample + elapsed_samples` (accounting for elapsed time since receipt, wrapped inside the leader's loop if loop is active). While playing, do **not** micro-seek on tiny jitter; only re-seek if drift exceeds `> 150 ms` (7,200 samples), keeping playback glitch-free.
  - **Browser autoplay guard:** Clicking the peer avatar is a user gesture, so `audio.resume()` succeeds cleanly even if the follower hasn't pressed Play yet.
- **Synchronized View (Viewport & Dock):**
  - Follows the leader's horizontal timeline position (keeping their playhead/viewport framed), `selected_track_id`, and `dock_tab` (`FX` / `Notes` / `Mixer`) + `focused_plugin_id` (e.g. if they open `EQ4` on Vocals and sweep a band, you see `EQ4` moving live while hearing it!).
- **Follow UX & Exit Rules:**
  - Renders a crisp `2 px` `peerColor(leader)` border frame around the workspace and a compact top pill: **`Following <Name>`** with an **`Unfollow`** (`Esc`) button.
  - **Instant clean exit:** Pressing `Space` (Play/Stop), clicking the timeline ruler to seek, pressing `Esc`, or the leader disconnecting automatically exits Follow Mode without affecting the leader.
  - **Leader awareness:** `following_actor_id` lets the leader see a subtle badge on their own avatar (`1 following`) so they know someone is listening along.
- **Live MIDI Jam Audition (Phase 2b / optional toggle):**
  - Broadcast lightweight ephemeral `live_note` WebSocket messages (rate-limited, auto-released on disconnect/blur, zero CRDT writes) when a peer plays a keyboard/MIDI instrument live—so followers hear live synth, piano, or drum jamming in real time before a take is even committed!

---

## 3. Edge Cases

| Situation | What happens |
| :--- | :--- |
| Follower is in `Listener` (read-only) role | Can follow any collaborator and hear their exact playback + view (great for client mix reviews!) |
| Leader is actively recording an audio/MIDI take | Follower hears the backing track in sync (and live MIDI notes if enabled); leader's live microphone audio is not streamed (unless future WebRTC monitor is added) and appears as a live recording box until take finalize |
| Circular follow (`A` follows `B`, then `B` clicks `A`) | `B` following `A` automatically clears `A`'s follow target (or blocks following someone who is following you) so two transports never chase each other |
| Leader rapidly scrubs playhead or drags loop brace | Follower debounces rapid seeks (`~60 ms`) to avoid AudioWorklet re-cue thrash |
| Peer has different zoom/screen width | Viewport sync centers on leader's playhead/cursor rather than forcing identical pixel zoom if zoomed wildly differently |
| Peer disconnects mid-follow | Transport pauses cleanly (or stays playable locally) and Follow banner shows `<Name> left` before dismissing |

---

## 4. Phases

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1 | Populate & throttle `PresenceDto.cursor` + optional `selected_track_id` / `dock_tab` / `focused_plugin_id` / `loop` / `viewport`, smooth 60 Hz Canvas collaborator cursors & name pills in Timeline & Piano Roll, focus dots on Track Headers & `DeviceCard` | Figma-style live presence across the DAW with zero React re-renders on cursor move | 2-tab Playwright E2E verifies collaborator cursor & focus sync smoothly within `< 100 ms` with zero idle WebSocket traffic |
| 2 | One-click **Follow Mode** on `TransportBar` peer avatars (synced play/stop/seek/loop with `> 150 ms` drift guard, synced track/dock/viewport, `Following <Name>` banner & `Esc`/local-transport auto-unfollow, leader follower badge) + ephemeral live MIDI note audition for followers | Click a collaborator to immediately see and hear what they hear in real time | 2-tab Playwright E2E verifies Tab B follows Tab A's Play, Loop, Seek, Stop, and live knob previews in lockstep, and cleanly unfollows on `Space` or `Esc` |

**Out of scope:** Peer-to-peer WebRTC live microphone/guitar monitoring or voice chat (separate future PRD if needed; CRDT audio takes continue to sync on take finish per ADR 0003).

---

## 5. As-Built Notes

- **Wire & validation (`web/src/contracts/types.ts`, `workers/sync-server/src/protocol.ts`, `workers/sync-server/src/validator.ts`, `web/src/sync/syncClient.ts`):**
  - Extended `CursorPosDto` with optional `surface?: "timeline" | "piano_roll"` and `pitch?: number` (`0..127`), and extended `PresenceDto` with optional `loop`, `selected_track_id`, `dock_tab`, `focused_plugin_id`, `viewport`, and `following_actor_id` without bumping `PROTOCOL_VERSION`.
  - `parsePresence` preserves exact backward compatibility by omitting unspecified optional keys; `SyncClient.sendPresence` omits `null`/`undefined` optional keys and trims lower-priority hints (`viewport`, `focused_plugin_id`, `cursor`) only if a maximally populated frame would exceed `MAX_EPHEMERAL_FRAME_BYTES` (512 B).
- **Cursor throttling & 60 Hz Canvas rendering (`web/src/state/dawStore.ts`, `web/src/ui/TimelineCanvas.tsx`, `web/src/ui/timelineRenderer.ts`, `web/src/ui/PianoRoll.tsx`, `web/src/ui/pianoRollRenderer.ts`):**
  - Cursor broadcasts are capped at `<= 15 Hz` (`67 ms`) with trailing flush, `0` packets when idle, immediate `cursor: null` flush on pointer leave, and immediate flush on Play, Stop, Seek, Loop toggle/range, track/dock/plugin focus, and follow state transitions.
  - Peer cursors interpolate exponentially inside the existing 60 Hz `rAF` loop (zero React re-renders), draw vector pointer arrows with `peerColor(peer)` name pills, stay visible for 8 s of inactivity before fading smoothly over 1.5 s, and respect the `Show cursors` toggle in `TransportBar`.
  - Track Headers and FX `DeviceCard`s render peer-colored focus dots and subtle outlines when a collaborator has that track or plugin focused.
- **Follow Mode (`web/src/state/dawStore.ts`, `web/src/ui/TransportBar.tsx`, `web/src/ui/DawApp.tsx`, `web/src/ui/timelineLink.ts`):**
  - Clicking any remote peer avatar calls `audio.resume()`, draws a `2 px` `--follow-color` workspace border (`daw-following-frame`) plus top `Following <Name>` banner with `Unfollow (Esc)`, and mirrors leader loop, transport (with latency compensation + loop wrap, `> 150 ms` / `7,200` sample drift guard, and `60 ms` scrub debounce), selected track, dock tab, focused plugin, and horizontal timeline scroll via `TimelineLink`.
  - Local Play/Stop (`Space`), local seek, `Esc`, clicking the avatar again, `Unfollow`, circular follow detection, or leader disconnect (`<Name> left` notice) exit Follow Mode cleanly. A follower-count badge (`N following`) displays in `TransportBar` when remote peers follow you.
  - Phase 2b (ephemeral `live_note` MIDI audition) remains deferred to a follow-up ticket.
