import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTelemetryView, type PeerStateDto, type PresenceDto } from "../contracts";
import { trackNotes } from "../state/notes";
import { TEST_SESSION, bootHarness, createHarness } from "../state/testHarness";
import { canvasCalls, type RecordedCall } from "../../vitest.setup";
import { DawApp } from "./DawApp";
import { LiveWaveform } from "./liveWaveform";
import { EMPTY_ROLL_DRAFT, drawPianoRoll } from "./pianoRollRenderer";
import { createRollView } from "./pianoRollView";
import {
  CURSOR_FADE_MS,
  CURSOR_IDLE_MS,
  cursorFade,
  drawTimeline,
  peerColor,
  stepSmoothedCursor,
  type SmoothedCursor,
} from "./timelineRenderer";
import { EMPTY_DRAFT, createView } from "./timelineView";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const ALICE_ID = "01940000-0000-4000-8000-0000000000c1";
const BOB_ID = "01940000-0000-4000-8000-0000000000c2";

const makePresence = (overrides: Partial<PresenceDto> = {}): PresenceDto => ({
  playhead_sample: 0,
  is_playing: false,
  is_recording: false,
  armed_track_id: null,
  recording_range: null,
  cursor: null,
  ...overrides,
});

const texts = (calls: RecordedCall[]) => calls.filter((c) => c.op === "fillText").map((c) => c.args[0]);

async function mountApp() {
  const h = createHarness();
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  return h;
}

describe("Multiplayer Presence, Collaborator Cursors & Follow Mode (BEN-81, BEN-82)", () => {
  it("renders collaborator cursors on Timeline & Piano Roll, fades after 8 s idle, and respects Show cursors toggle", async () => {
    const h = await bootHarness();
    await h.controller.addTrack("synth");
    const selfId = h.sync.getAssignedActorId()!;
    const drumsId = h.track("Drums").id;
    const synthId = h.track("Synth 1").id;
    const alice: PeerStateDto = {
      actor_id: ALICE_ID,
      actor_kind: "human",
      display_name: "Alice",
      role: "editor",
      presence: makePresence({
        cursor: { track_id: drumsId, sample: 48_000, surface: "timeline" },
      }),
    };
    const bob: PeerStateDto = {
      actor_id: BOB_ID,
      actor_kind: "human",
      display_name: "Bob",
      role: "editor",
      presence: makePresence({
        cursor: { track_id: synthId, sample: 48_000, surface: "piano_roll", pitch: 60 },
      }),
    };
    h.sync.emitPeers([
      { actor_id: selfId, actor_kind: "human", display_name: "You", role: "editor" },
      alice,
      bob,
    ]);

    const renderTimeline = (nowMs: number, cursorStates?: Map<string, SmoothedCursor>, dtSec = 0.016) => {
      const snap = h.controller.getSnapshot();
      const view = createView({ widthPx: 800, heightPx: 400 }, { x: 0, y: 0 }, snap, h.crdt);
      const canvas = document.createElement("canvas");
      drawTimeline(canvas.getContext("2d")!, {
        snap,
        view,
        draft: EMPTY_DRAFT,
        telemetry: createTelemetryView(),
        peaksByHash: new Map(),
        live: new LiveWaveform(),
        liveNotes: [],
        peerPresence: h.controller.getPeerPresence(),
        hoveredClipId: null,
        hoveredTempoTick: null,
        nowMs,
        dtSec,
        cursorStates,
      });
      return canvasCalls(canvas);
    };

    const receivedAt = h.controller.getPeerPresence().get(ALICE_ID)!.receivedAtMs;
    const cursorStates = new Map<string, SmoothedCursor>();
    const timelineCalls = renderTimeline(receivedAt + 100, cursorStates);
    expect(texts(timelineCalls)).toContain("Alice");
    // Bob is on piano_roll so his cursor is NOT drawn on the timeline.
    expect(texts(timelineCalls)).not.toContain("Bob");

    // Exponential lerp moves smoothly toward a new cursor target over frames.
    const stateBefore = { ...cursorStates.get(ALICE_ID)! };
    const stepped = stepSmoothedCursor(
      cursorStates,
      ALICE_ID,
      { track_id: drumsId, sample: 96_000, surface: "timeline" },
      stateBefore.x + 100,
      stateBefore.y,
      receivedAt + 200,
      receivedAt + 216,
      0.016,
    );
    expect(stepped.x).toBeGreaterThan(stateBefore.x);
    expect(stepped.x).toBeLessThan(stateBefore.x + 100);

    // Cursor fades smoothly after 8 s idle and disappears after 9.5 s.
    expect(cursorFade(CURSOR_IDLE_MS)).toBe(1);
    expect(cursorFade(CURSOR_IDLE_MS + CURSOR_FADE_MS / 2)).toBeCloseTo(0.5, 2);
    expect(cursorFade(CURSOR_IDLE_MS + CURSOR_FADE_MS)).toBe(0);
    const fadedCalls = renderTimeline(receivedAt + CURSOR_IDLE_MS + CURSOR_FADE_MS + 500);
    expect(texts(fadedCalls)).not.toContain("Alice");

    // Piano Roll renders Bob's cursor on the same track, not Alice's timeline cursor.
    const renderRoll = (showPeerCursors: boolean) => {
      const snap = h.controller.getSnapshot();
      const canvas = document.createElement("canvas");
      const view = createRollView({ widthPx: 800, heightPx: 300 }, { x: 0, y: 0 }, 0.05, { low: 48, high: 72 });
      drawPianoRoll(canvas.getContext("2d")!, {
        view,
        song: snap.song,
        colorRgb: h.track("Synth 1").color_rgb,
        isDrums: false,
        content: trackNotes(snap.song, synthId, h.crdt),
        selected: new Set(),
        draft: EMPTY_ROLL_DRAFT,
        live: [],
        heldPitches: new Set(),
        playheadTick: 0,
        trackId: synthId,
        peers: snap.peers,
        assignedActorId: snap.assignedActorId,
        peerPresence: h.controller.getPeerPresence(),
        showPeerCursors,
        sampleToTick: (s) => h.crdt.sampleToTick(s),
        nowMs: receivedAt + 100,
      });
      return canvasCalls(canvas);
    };

    expect(texts(renderRoll(true))).toContain("Bob");
    expect(texts(renderRoll(true))).not.toContain("Alice");
    expect(texts(renderRoll(false))).not.toContain("Bob");

    // Toggling Show cursors off hides collaborator cursors on the timeline.
    h.controller.toggleShowPeerCursors();
    expect(h.controller.getSnapshot().showPeerCursors).toBe(false);
    expect(texts(renderTimeline(receivedAt + 100))).not.toContain("Alice");
  });

  it("broadcasts throttled cursor from TimelineCanvas and PianoRoll and clears on pointerLeave", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const h = await mountApp();
    await act(async () => {
      await h.controller.addTrack("synth");
      await vi.advanceTimersByTimeAsync(100);
    });
    h.sync.presenceSent.length = 0;

    const timelineCanvas = screen.getByTestId("timeline-canvas");
    vi.spyOn(timelineCanvas, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 400));

    fireEvent.pointerMove(timelineCanvas, { clientX: 96, clientY: 50 });
    expect(h.sync.presenceSent.at(-1)?.cursor).toMatchObject({
      surface: "timeline",
      track_id: h.track("Drums").id,
    });
    const afterFirst = h.sync.presenceSent.length;
    // Rapid move within 67 ms does not immediately emit another packet.
    fireEvent.pointerMove(timelineCanvas, { clientX: 144, clientY: 50 });
    expect(h.sync.presenceSent).toHaveLength(afterFirst);

    fireEvent.pointerLeave(timelineCanvas);
    expect(h.sync.presenceSent.at(-1)?.cursor).toBeNull();

    // Open Notes tab on Synth track and verify Piano Roll broadcasts surface: "piano_roll" + pitch.
    act(() => {
      h.controller.selectTrack(h.track("Synth 1").id);
      h.controller.showDockTab("notes");
    });
    const rollCanvas = screen.getByTestId("piano-roll");
    vi.spyOn(rollCanvas, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 300));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    fireEvent.pointerMove(rollCanvas, { clientX: 150, clientY: 80 });
    expect(h.sync.presenceSent.at(-1)?.cursor).toMatchObject({
      surface: "piano_roll",
      track_id: h.track("Synth 1").id,
      pitch: expect.any(Number),
    });
    fireEvent.pointerLeave(rollCanvas);
    expect(h.sync.presenceSent.at(-1)?.cursor).toBeNull();

    // Show cursors toggle button works in TransportBar.
    const showCursors = () => {
      fireEvent.click(screen.getByRole("button", { name: "More" }));
      return screen.getByRole("menuitemcheckbox", { name: "Show Cursors" });
    };
    const item = showCursors();
    expect(item).toBeChecked();
    fireEvent.click(item);
    expect(showCursors()).not.toBeChecked();
  });

  it("renders Track Header & DeviceCard focus dots and full Follow Mode lifecycle in DawApp", async () => {
    const h = await mountApp();
    const selfId = h.sync.getAssignedActorId()!;
    const drumsId = h.track("Drums").id;
    const bassId = h.track("Bass").id;
    const eqPlugin = Object.values(h.controller.getSnapshot().song.plugins).find(
      (p) => !p.deleted && p.track_id === drumsId,
    )!;
    const resumeSpy = vi.spyOn(h.audio, "resume");

    const emitPeers = (peers: PeerStateDto[]) => {
      act(() => {
        h.sync.emitPeers([
          { actor_id: selfId, actor_kind: "human", display_name: "You", role: "editor" },
          ...peers,
        ]);
      });
    };

    // Alice views Drums + focuses its EQ plugin; Bob is following us -> follower count badge shows "1 following".
    emitPeers([
      {
        actor_id: ALICE_ID,
        actor_kind: "human",
        display_name: "Alice",
        role: "editor",
        presence: makePresence({
          playhead_sample: 48_000,
          is_playing: true,
          loop: { enabled: true, start_sample: 24_000, end_sample: 96_000 },
          selected_track_id: drumsId,
          dock_tab: "fx",
          focused_plugin_id: eqPlugin.id,
        }),
      },
      {
        actor_id: BOB_ID,
        actor_kind: "human",
        display_name: "Bob",
        role: "viewer",
        presence: makePresence({ following_actor_id: selfId }),
      },
    ]);

    // Follower count badge visible for Bob following us.
    expect(screen.getByTestId("follower-count-badge")).toHaveTextContent("1 following");

    // Focus dot on Track Header for Alice.
    expect(screen.getByTestId(`track-peer-focus-${drumsId}-${ALICE_ID}`)).toBeInTheDocument();
    expect(screen.getByTestId(`track-header-${drumsId}`)).toHaveClass("daw-track-header--peer-focused");

    // Switch to FX tab on Drums -> focus dot on Alice's focused DeviceCard.
    act(() => {
      h.controller.selectTrack(drumsId);
      h.controller.showDockTab("fx");
    });
    expect(screen.getByTestId(`plugin-peer-focus-${eqPlugin.id}-${ALICE_ID}`)).toBeInTheDocument();
    expect(screen.getByTestId(`device-card-${eqPlugin.id}`)).toHaveClass("daw-device-card--peer-focused");

    // Clicking Bob (who is already following us) is rejected to prevent circular follow.
    fireEvent.click(screen.getByTestId(`peer-avatar-${BOB_ID}`));
    expect(h.controller.getSnapshot().followingActorId).toBeNull();
    expect(screen.queryByTestId("follow-banner")).toBeNull();

    // Clicking Alice's avatar enters Follow Mode, resumes audio, adds workspace frame & banner.
    h.audio.commands.length = 0;
    const alicePeer = h.controller.getSnapshot().peers.find((p) => p.actor_id === ALICE_ID)!;
    fireEvent.click(screen.getByTestId(`peer-avatar-${ALICE_ID}`));
    expect(resumeSpy).toHaveBeenCalled();
    expect(h.controller.getSnapshot().followingActorId).toBe(ALICE_ID);
    expect(screen.getByTestId("daw-shell")).toHaveClass("daw-following-frame");
    expect(screen.getByTestId("daw-shell")).toHaveStyle({ "--follow-color": peerColor(alicePeer) });
    expect(screen.getByTestId("follow-banner")).toHaveTextContent("Following Alice");
    expect(h.controller.getSnapshot()).toMatchObject({
      isPlaying: true,
      loopEnabled: true,
      loopStartSample: 24_000,
      loopEndSample: 96_000,
      selectedTrackId: drumsId,
      dockTab: "fx",
      focusedPluginId: eqPlugin.id,
    });

    // Leader switches to Bass & Mixer tab and stops -> follower mirrors immediately.
    emitPeers([
      {
        actor_id: ALICE_ID,
        actor_kind: "human",
        display_name: "Alice",
        role: "editor",
        presence: makePresence({
          playhead_sample: 72_000,
          is_playing: false,
          selected_track_id: bassId,
          dock_tab: "mixer",
        }),
      },
    ]);
    expect(h.controller.getSnapshot()).toMatchObject({
      isPlaying: false,
      selectedTrackId: bassId,
      dockTab: "mixer",
    });

    // Pressing Escape exits Follow Mode cleanly.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(h.controller.getSnapshot().followingActorId).toBeNull();
    expect(screen.queryByTestId("follow-banner")).toBeNull();
    expect(screen.getByTestId("daw-shell")).not.toHaveClass("daw-following-frame");

    // Re-follow Alice, then press Space -> exits Follow Mode and toggles playback locally.
    fireEvent.click(screen.getByTestId(`peer-avatar-${ALICE_ID}`));
    expect(h.controller.getSnapshot().followingActorId).toBe(ALICE_ID);
    fireEvent.keyDown(window, { key: " ", code: "Space" });
    expect(h.controller.getSnapshot().followingActorId).toBeNull();

    // Re-follow Alice, then click avatar again -> unfollows.
    fireEvent.click(screen.getByTestId(`peer-avatar-${ALICE_ID}`));
    expect(h.controller.getSnapshot().followingActorId).toBe(ALICE_ID);
    fireEvent.click(screen.getByTestId(`peer-avatar-${ALICE_ID}`));
    expect(h.controller.getSnapshot().followingActorId).toBeNull();

    // Re-follow Alice, then Alice disconnects -> exits Follow Mode & shows "Alice left" notice.
    fireEvent.click(screen.getByTestId(`peer-avatar-${ALICE_ID}`));
    expect(h.controller.getSnapshot().followingActorId).toBe(ALICE_ID);
    emitPeers([]);
    expect(h.controller.getSnapshot().followingActorId).toBeNull();
    expect(screen.getByTestId("notice")).toHaveTextContent("Alice left");
  });
});
