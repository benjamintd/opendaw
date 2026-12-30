import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTelemetryView, type SongStateDto, type TelemetryView } from "../contracts";
import type { DawUiSnapshot } from "../state/dawStore";
import { evalAutomationAt } from "../state/automation";
import { createDemoSongState } from "../state/demoSong";
import { tempoChanges } from "../state/tempoChanges";
import { TEST_SESSION, bootHarness, createHarness } from "../state/testHarness";
import { canvasCalls, type RecordedCall } from "../../vitest.setup";
import { generateUuidV7 } from "../state/id";
import { valueToLaneY, visibleAutomationLanes } from "./automationLane";
import { chooseOption } from "./controls/testing";
import { PENCIL_CURSOR } from "./drawMode";
import { DawApp } from "./DawApp";
import { LiveWaveform } from "./liveWaveform";
import { drawTempoLane, isTempoLaneOpen } from "./tempoLane";
import { countInBeat, drawTimeline, type TimelineScene } from "./timelineRenderer";
import { EMPTY_DRAFT, createView, hitTest, layoutClips, sampleToX, type TimelineView } from "./timelineView";
import { COLORS } from "./tokens";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const RULER_PX = 24;
const LANE_PX = 72;
const AUTO_PX = 56;

async function draw(
  edit: (h: Awaited<ReturnType<typeof bootHarness>>) => void | Promise<void> = () => undefined,
  scene: { telemetry?: Partial<TelemetryView>; snap?: Partial<DawUiSnapshot>; live?: LiveWaveform } = {},
): Promise<{ calls: RecordedCall[]; view: TimelineView; snap: DawUiSnapshot }> {
  const h = await bootHarness();
  await edit(h);
  const snap = { ...h.controller.getSnapshot(), ...scene.snap };
  const view = createView({ widthPx: 800, heightPx: 400 }, { x: 0, y: 0 }, snap, h.crdt);
  const canvas = document.createElement("canvas");
  const peaks = new Map(
    await Promise.all(
      Object.values(snap.song.audio_assets).map(
        async (a) => [a.peaks_hash, (await h.audio.getAssetPeaks(a.peaks_hash))!] as const,
      ),
    ),
  );
  const full: TimelineScene = {
    snap,
    view,
    draft: EMPTY_DRAFT,
    telemetry: { ...createTelemetryView(), ...scene.telemetry },
    peaksByHash: peaks,
    live: scene.live ?? new LiveWaveform(),
    liveNotes: h.controller.noteInput.liveNotes(),
    peerPresence: h.controller.getPeerPresence(),
    hoveredClipId: null,
    hoveredTempoTick: null,
    nowMs: performance.now(),
  };
  drawTimeline(canvas.getContext("2d")!, full);
  return { calls: canvasCalls(canvas), view, snap };
}

const texts = (calls: RecordedCall[]) => calls.filter((c) => c.op === "fillText").map((c) => c.args[0]);

describe("timeline drawing (ADR 0008 §2.2, §2.4.2)", () => {
  it("draws names, bar numbers, waveforms and the playhead", async () => {
    const { calls } = await draw();
    expect(texts(calls)).toEqual(expect.arrayContaining(["Kit Loop A", "P-Bass Take 1", "1", "2"]));
    expect(calls.filter((c) => c.op === "fillRect" && c.args[2] === 1).length).toBeGreaterThan(500);
    expect(calls.some((c) => c.op === "fill" && c.fillStyle === COLORS.sem.playhead)).toBe(true);
  });

  it("dims muted clips and clips of solo-muted tracks to 0.38", async () => {
    const alphaOf = (calls: RecordedCall[], name: string) =>
      calls.find((c) => c.op === "fillText" && c.args[0] === name)?.globalAlpha;
    const { calls } = await draw(async (h) => {
      await h.controller.toggleTrackSolo(h.track("Drums").id);
    });
    expect(alphaOf(calls, "Kit Loop A")).toBe(1);
    // Automation has rows of its own.
    const open = await draw((h) => h.controller.toggleAllAutomationLanes());
    expect(alphaOf(open.calls, "Kit Loop A")).toBe(1);
    expect(alphaOf(calls, "P-Bass Take 1")).toBe(0.38);
  });

  it("hatches clips whose audio is still downloading", async () => {
    const lines = (calls: RecordedCall[]) => calls.filter((c) => c.op === "lineTo").length;
    const plain = await draw();
    const hatched = await draw((h) => h.audio.emitHydrationChange(new Set(["a".repeat(64)])));
    expect(lines(hatched.calls)).toBeGreaterThan(lines(plain.calls) + 20);
  });

  it("draws the take being recorded as a red waveform", async () => {
    const live = new LiveWaveform();
    const bins = new Int16Array(400).map((_, i) => (i % 2 ? 20_000 : -20_000));
    live.append({ sessionId: 1, startSample: 48_000, samplesPerBin: 256, channels: 1, bins });
    const { calls } = await draw(
      async (h) => {
        await h.controller.toggleArmTrack(h.track("Guitar").id);
        await h.controller.toggleRecord();
      },
      { live, telemetry: { captureState: 2, transportSample: 48_000 + 200 * 256 } },
    );
    const columns = calls.filter((c) => c.op === "fillRect" && c.fillStyle === COLORS.sem.record && c.args[2] === 1);
    expect(columns.length).toBeGreaterThan(50);
    expect(columns[0].args[3]).toBeGreaterThan(20);
  });

  it("shows remote playheads and a dashed box for a remote take, but not its own", async () => {
    const presence = (playhead_sample: number, armed: string | null) => ({
      playhead_sample,
      is_playing: false,
      is_recording: armed !== null,
      armed_track_id: armed,
      recording_range: armed ? ([0, playhead_sample] as [number, number]) : null,
      cursor: null,
    });
    const { calls } = await draw((h) => {
      const peer = { actor_kind: "agent" as const, display_name: "A", role: "editor" as const };
      h.sync.emitPeers([
        { ...peer, actor_id: h.sync.getAssignedActorId()!, presence: presence(100_000, h.track("Bass").id) },
        { ...peer, actor_id: "x", presence: presence(48_000, h.track("Guitar").id) },
      ]);
    });
    expect(calls.filter((c) => c.op === "setLineDash")).toHaveLength(1);
  });

  it("counts in relative to the punch-in point", async () => {
    expect([3840, 2881, 2880, 1920, 1, 0].map((t) => countInBeat(t, 960, 4))).toEqual([1, 1, 2, 3, 4, 4]);
    expect(countInBeat(7680, 960, 4)).toBe(1);
    const { calls } = await draw(undefined, {
      snap: { punchInSample: 96_000 },
      telemetry: { captureState: 1, transportSample: 96_000 - 36_000 },
    });
    const active = calls.find((c) => c.op === "fillText" && c.fillStyle === COLORS.surface.inkOnAccent);
    expect(active?.args[0]).toBe("3");
  });

  it("puts clips on the sample grid across a tempo change", async () => {
    const h = createHarness();
    await h.controller.boot(TEST_SESSION);
    const snap = h.controller.getSnapshot();
    const view = createView({ widthPx: 800, heightPx: 400 }, { x: 0, y: 0 }, snap, h.crdt);
    const [box] = layoutClips(view, snap.song, EMPTY_DRAFT);
    expect(box.x).toBe(0);
    expect(box.w).toBeCloseTo(sampleToX(view, 384_000), 3);
    expect(hitTest(view, snap.song, { startSample: 0, endSample: 384_000 }, box.w, 3)).toEqual({
      kind: "loop",
      part: "end",
    });
  });
});

describe("tempo lane", () => {
  const withRubato = (changes: ReadonlyArray<[number, number]>) => {
    const song = createDemoSongState();
    for (const [tick, bpm] of changes) {
      const id = `t${tick}`;
      song.tempo_events[id] = { id, tick, bpm_milli: bpm * 1_000, curve: "step", deleted: false };
    }
    return song;
  };
  async function mount(song: SongStateDto, role: "editor" | "viewer" = "editor") {
    const h = createHarness({ sync: { role }, song });
    render(<DawApp controller={h.controller} session={TEST_SESSION} />);
    await vi.waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
    const canvas = screen.getByTestId("timeline-canvas");
    const press = (x: number, dy = 0) => {
      fireEvent.pointerDown(canvas, { pointerId: 1, button: 0, clientX: x, clientY: LANE_Y });
      if (dy) fireEvent.pointerMove(canvas, { pointerId: 1, clientX: x, clientY: LANE_Y + dy });
      fireEvent.pointerUp(canvas, { pointerId: 1, clientX: x, clientY: LANE_Y + dy });
    };
    const beat = h.controller.getSnapshot().zoomPxPerBeat;
    const changes = () => tempoChanges(h.crdt.getSongState()).map((c) => [c.tick, c.bpmMilli / 1_000]);
    return { ...h, canvas, press, beat, changes };
  }
  const LANE_Y = RULER_PX + 16;

  it("opens by itself only where the tempo changes, and can be hidden", async () => {
    await mount(createDemoSongState());
    expect(screen.queryByTestId("tempo-lane-header")).toBeNull();
    cleanup();
    const m = await mount(withRubato([[3_840, 90]]));
    fireEvent.click(screen.getByLabelText("Hide tempo lane"));
    expect(screen.queryByTestId("tempo-lane-header")).toBeNull();
    expect(isTempoLaneOpen(m.controller.getSnapshot())).toBe(false);
  });

  it("moves the track lanes down and draws a number where there is room", async () => {
    const h = createHarness({ song: withRubato([[960, 90], [1_020, 91], [1_080, 92], [3_840, 97.5]]) });
    await h.controller.boot(TEST_SESSION);
    const snap = h.controller.getSnapshot();
    const view = createView({ widthPx: 800, heightPx: 400 }, { x: 0, y: 0 }, snap, h.crdt);
    expect(layoutClips(view, snap.song, EMPTY_DRAFT)[0].y).toBe(RULER_PX + 32 + 2);
    const canvas = document.createElement("canvas");
    drawTempoLane(canvas.getContext("2d")!, view, snap.song, null, null);
    expect(texts(canvasCalls(canvas))).toEqual(["120", "92", "97.5"]);
    drawTempoLane(canvas.getContext("2d")!, view, snap.song, null, 1_020);
    expect(texts(canvasCalls(canvas))).toContain("91");
  });

  it("adds on a click, drags in one step, and removes on a double click", async () => {
    const m = await mount(withRubato([[3_840, 90]]));
    m.press(m.beat * 8 + 2);
    await vi.waitFor(() => expect(m.changes()).toEqual([[0, 120], [3_840, 90], [7_680, 90]]));
    m.press(m.beat * 8, -20);
    await vi.waitFor(() => expect(m.changes()[2]).toEqual([7_680, 100]));
    expect(m.sync.appliedBatches).toHaveLength(2);
    fireEvent.doubleClick(m.canvas, { clientX: m.beat * 4, clientY: LANE_Y });
    await vi.waitFor(() => expect(m.changes()).toEqual([[0, 120], [7_680, 100]]));
    await m.controller.undo();
    expect(m.changes()).toHaveLength(3);
  });

  it("draws a ramp as a curve, and offers the shapes on a right click", async () => {
    const m = await mount(withRubato([[3_840, 90]]));
    const shapes = () => tempoChanges(m.crdt.getSongState()).map((c) => c.curve);
    fireEvent.contextMenu(m.canvas, { clientX: m.beat * 2, clientY: LANE_Y });
    const item = (name: string) => within(screen.getByTestId("context-menu")).getByText(name);
    expect(["Step", "Linear", "Exponential", "Logarithmic", "Smooth"].map((n) => item(n).textContent)).toHaveLength(5);
    fireEvent.click(item("Exponential"));
    await vi.waitFor(() => expect(shapes()).toEqual(["exponential", "step"]));
    // Dragging the end keeps the shape; a click inside adds a change on the curve.
    m.press(m.beat * 4, 20);
    await vi.waitFor(() => expect(m.changes()[1]).toEqual([3_840, 80]));
    m.press(m.beat * 2);
    await vi.waitFor(() => expect(m.changes()).toHaveLength(3));
    expect(m.changes()[1][1]).toBeCloseTo(115, 0);
    expect(shapes()).toEqual(["exponential", "exponential", "step"]);
    // Nothing comes after the last change.
    fireEvent.contextMenu(m.canvas, { clientX: m.beat * 6, clientY: LANE_Y });
    expect(item("Linear").closest("button")!.disabled).toBe(true);
  });

  it("keeps the first change, and does nothing for a viewer or on a plain click", async () => {
    const m = await mount(withRubato([[3_840, 90]]));
    m.press(0);
    fireEvent.doubleClick(m.canvas, { clientX: 0, clientY: LANE_Y });
    m.press(m.beat * 4);
    expect(m.sync.appliedBatches).toHaveLength(0);
    cleanup();
    const v = await mount(withRubato([[3_840, 90]]), "viewer");
    v.press(v.beat * 4, -20);
    v.press(v.beat * 8);
    fireEvent.doubleClick(v.canvas, { clientX: v.beat * 4, clientY: LANE_Y });
    expect(v.sync.appliedBatches).toHaveLength(0);
  });

  it("shows and edits the tempo at the playhead", async () => {
    const m = await mount(withRubato([[3_840, 90]]));
    act(() => m.controller.onTelemetrySample({ ...createTelemetryView(), transportSample: 96_000 }));
    expect(m.controller.getSnapshot().tempoTick).toBe(3_840);
    act(() => m.controller.onTelemetrySample({ ...createTelemetryView(), transportSample: 95_999 }));
    expect(m.controller.getSnapshot().tempoTick).toBe(0);
    await m.controller.setTempoAt(3_840, 80_000);
    expect(m.changes()).toEqual([[0, 120], [3_840, 80]]);
  });

  it("stops at the most changes a song can have", async () => {
    const m = await mount(withRubato(Array.from({ length: 255 }, (_, i) => [(i + 1) * 240, 60 + (i % 2)])));
    await m.controller.setTempoAt(960_000, 90_000);
    expect(m.sync.appliedBatches).toHaveLength(0);
    expect(m.controller.getSnapshot().notice?.text).toBe("Too many tempo changes");
  });

  it("places and drags a tempo change off-grid with Cmd held in one undo step", async () => {
    const m = await mount(withRubato([[3_840, 90]]));
    act(() => m.controller.setSnapGrid("1/4"));
    const x0 = m.beat * 8 + 17; // 401 px = 8,020 ticks (off 1/4 and 1/16 grid)
    const x1 = x0 + 6; // 407 px = 8,140 ticks
    fireEvent.pointerDown(m.canvas, { pointerId: 1, button: 0, clientX: x0, clientY: LANE_Y, metaKey: true });
    fireEvent.pointerMove(m.canvas, { pointerId: 1, clientX: x1, clientY: LANE_Y - 20, metaKey: true });
    fireEvent.pointerUp(m.canvas, { pointerId: 1, clientX: x1, clientY: LANE_Y - 20, metaKey: true });
    await vi.waitFor(() =>
      expect(m.changes()).toEqual([
        [0, 120],
        [3_840, 90],
        [8_140, 100],
      ]),
    );
    expect(m.sync.appliedBatches).toHaveLength(1);
    await m.controller.undo();
    expect(m.changes()).toEqual([
      [0, 120],
      [3_840, 90],
    ]);
  });
});

describe("timeline interaction", () => {
  async function mount(role: "editor" | "viewer" = "editor", song?: SongStateDto) {
    const h = createHarness({ sync: { role }, song });
    render(<DawApp controller={h.controller} session={TEST_SESSION} />);
    await vi.waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
    const canvas = screen.getByTestId("timeline-canvas");
    const beat = () => h.controller.getSnapshot().zoomPxPerBeat;
    const drag = (from: [number, number], to: [number, number], init: object = {}) => {
      fireEvent.pointerDown(canvas, { pointerId: 1, button: 0, clientX: from[0], clientY: from[1], ...init });
      fireEvent.pointerMove(canvas, { pointerId: 1, clientX: (from[0] + to[0]) / 2, clientY: (from[1] + to[1]) / 2 });
      fireEvent.pointerMove(canvas, { pointerId: 1, clientX: to[0], clientY: to[1] });
      const before = h.sync.appliedBatches.length;
      fireEvent.pointerUp(canvas, { pointerId: 1, clientX: to[0], clientY: to[1] });
      return before;
    };
    const clip = (name: string) => Object.values(h.crdt.getSongState().clips).find((c) => c.name === name)!;
    const view = () =>
      createView({ widthPx: 800, heightPx: 400 }, { x: 0, y: 0 }, h.controller.getSnapshot(), h.crdt);
    return { ...h, canvas, beat, drag, clip, view };
  }
  const laneY = (lane: number) => RULER_PX + lane * LANE_PX + 8;

  it("asks for peaks only once the engine knows the assets", async () => {
    const h = createHarness();
    const order: string[] = [];
    vi.spyOn(h.audio, "syncSongAssets").mockImplementation(() => void order.push("sync"));
    vi.spyOn(h.audio, "getAssetPeaks").mockImplementation(async () => (order.push("peaks"), null));
    render(<DawApp controller={h.controller} session={TEST_SESSION} />);
    await vi.waitFor(() => expect(order).toContain("peaks"));
    expect(order[0]).toBe("sync");
  });

  it("moves a clip by snapped beats and onto another audio track in one batch", async () => {
    const m = await mount();
    expect(m.drag([60, laneY(0)], [60 + m.beat() * 2 + 3, laneY(2)])).toBe(0);
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(1));
    expect(m.clip("Kit Loop A")).toMatchObject({
      start: { type: "ticks", value: 1920 },
      track_id: m.track("Guitar").id,
    });
  });

  it("keeps notes on MIDI tracks", async () => {
    // The loop on lane 0 becomes a clip of notes, and only the guitar's lane can take it.
    const song = createDemoSongState();
    const guitar = Object.values(song.tracks).find((t) => t.name === "Guitar")!;
    guitar.kind = "midi";
    const { id, name, track_id, start, mute, deleted } = Object.values(song.clips).find((c) => c.name === "Kit Loop A")!;
    song.clips[id] = { id, name, track_id, start, mute, deleted, kind: "midi", length_ticks: 7_680, offset_ticks: 0 };
    song.notes.n1 = { id: "n1", clip_id: id, start_tick: 0, length_ticks: 960, pitch: 60, velocity: 100, deleted: false };
    const m = await mount("editor", song);
    m.drag([60, laneY(0)], [60, laneY(1)]);
    expect(m.sync.appliedBatches).toHaveLength(0);
    m.drag([60, laneY(0)], [60, laneY(2)]);
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(1));
    expect(m.clip("Kit Loop A")).toMatchObject({ kind: "midi", track_id: guitar.id });
  });

  it("does not move a clip onto a bus, or on a mere click", async () => {
    const m = await mount();
    m.drag([60, laneY(0)], [61, laneY(0)]);
    expect(m.controller.getSnapshot().selectedClipIds).toEqual(new Set([m.clip("Kit Loop A").id]));
    m.drag([60, laneY(0)], [60, laneY(3)]);
    expect(m.sync.appliedBatches).toHaveLength(0);
  });

  it("drags a fade handle", async () => {
    const m = await mount();
    m.drag([m.beat() * 0.2, RULER_PX + 21], [m.beat() * 2, RULER_PX + 21]);
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(1));
    expect(m.clip("Kit Loop A")).toMatchObject({ fade_in_samples: 48_000 });
  });

  it("marquee-selects, and deletes with the keyboard", async () => {
    const m = await mount();
    m.drag([200, laneY(2)], [20, laneY(0)]);
    expect(m.controller.getSnapshot().selectedClipIds.size).toBe(2);
    fireEvent.keyDown(window, { key: "Delete" });
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(1));
    expect(m.clip("Kit Loop A").deleted).toBe(true);
  });

  it("draws a new loop range on the brace, and scrubs on the ruler", async () => {
    const m = await mount();
    m.drag([m.beat() * 20, 3], [m.beat() * 24, 3]);
    expect(m.controller.getSnapshot()).toMatchObject({ loopStartSample: 480_000, loopEndSample: 576_000 });
    m.drag([10, 16], [m.beat() * 4, 16]);
    expect(m.audio.commands.at(-1)).toEqual({ kind: "seek", sample: 96_000 });
  });

  it("lets a viewer select but not move", async () => {
    const m = await mount("viewer");
    m.drag([60, laneY(0)], [300, laneY(0)]);
    expect(m.sync.appliedBatches).toHaveLength(0);
    expect(m.controller.getSnapshot().selectedClipIds.size).toBe(1);
  });

  it("abandons the drag when the pointer is cancelled", async () => {
    const m = await mount();
    fireEvent.pointerDown(m.canvas, { pointerId: 1, button: 0, clientX: 60, clientY: laneY(0) });
    fireEvent.pointerMove(m.canvas, { pointerId: 1, clientX: 300, clientY: laneY(0) });
    fireEvent.pointerCancel(m.canvas, { pointerId: 1 });
    expect(m.sync.appliedBatches).toHaveLength(0);
  });

  it("imports a dropped file onto the track under it", async () => {
    const m = await mount();
    fireEvent.drop(screen.getByTestId("timeline-container"), {
      clientX: m.beat() * 4,
      clientY: laneY(2),
      dataTransfer: { files: [new File(["x"], "riff.wav")] },
    });
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(1));
    expect(m.clip("riff")).toMatchObject({ track_id: m.track("Guitar").id, start: { type: "samples", value: 96_000 } });
  });

  it("opens lanes with A, inserts points on click, and shows a dot on the fader", async () => {
    const m = await mount();
    const drums = m.track("Drums");
    const lane = `auto-lane-track_gain:${drums.id}`;
    expect(screen.queryByTestId(lane)).toBeNull();
    fireEvent.keyDown(window, { key: "a" });
    expect(screen.getByTestId(lane)).toBeTruthy();
    expect(m.controller.getSnapshot().automationLanes.size).toBe(m.view().rows.tracks.length);

    // On the static baseline, under the clips of Drums (-1.5 dB, ~73% travel).
    const baselineY = RULER_PX + LANE_PX + 5 + (1 - 0.727) * (AUTO_PX - 10);
    fireEvent.pointerDown(m.canvas, { pointerId: 1, button: 0, clientX: m.beat() * 2, clientY: baselineY });
    fireEvent.pointerUp(m.canvas, { pointerId: 1, clientX: m.beat() * 2, clientY: baselineY });
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(1));
    expect(Object.values(m.crdt.getSongState().automation_points).filter((p) => !p.deleted)).toHaveLength(2);

    // The row with the clips works as ever.
    m.drag([60, laneY(0)], [60, laneY(0)]);
    expect(m.controller.getSnapshot().selectedClipIds.size).toBe(1);

    fireEvent.click(screen.getByTestId("toggle-automation"));
    expect(screen.queryByTestId(lane)).toBeNull();
    expect(screen.getByTestId(`header-gain-${drums.id}-auto-dot`)).toBeTruthy();
  });

  it("stacks lanes on one track from its header, and hides and clears them", async () => {
    const m = await mount();
    // Room for every row, so that showing a lane does not scroll.
    Object.defineProperty(screen.getByTestId("track-headers-scroll"), "clientHeight", { value: 400 });
    const drums = m.track("Drums").id;
    const lanes = () => m.controller.getSnapshot().automationLanes.get(drums)?.map((l) => l.label);
    const chevron = screen.getByTestId(`toggle-auto-lanes-${drums}`);
    expect(chevron.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(chevron);
    expect(chevron.getAttribute("aria-expanded")).toBe("true");
    expect(m.controller.getSnapshot().automationLanes.size).toBe(1);

    chooseOption(screen.getByTestId(`auto-lane-add-${drums}`), "Pan");
    expect(lanes()).toEqual(["Gain", "Pan"]);
    const pan = screen.getByTestId(`auto-lane-track_pan:${drums}`);
    expect(pan.className).toContain("daw-auto-header--focused");

    // On the baseline of the second lane.
    const [, { meta, topPx }] = visibleAutomationLanes(m.view(), m.controller.getAutomationIndex(), null);
    const y = valueToLaneY(topPx, AUTO_PX, meta.taper, meta.defaultValue);
    m.drag([m.beat() * 4, y], [m.beat() * 4, y]);
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(1));
    const points = () => Object.values(m.crdt.getSongState().automation_points).filter((p) => !p.deleted);
    expect(points().map((p) => p.target.type)).toEqual(["track_pan", "track_pan"]);

    fireEvent.contextMenu(pan);
    fireEvent.click(screen.getByRole("menuitem", { name: "Clear automation" }));
    await vi.waitFor(() => expect(points()).toHaveLength(0));
    fireEvent.contextMenu(m.canvas, { clientX: 700, clientY: y }); // the same menu, on the lane itself
    expect(screen.getByRole<HTMLButtonElement>("menuitem", { name: "Clear automation" }).disabled).toBe(true);
    fireEvent.click(screen.getByRole("menuitem", { name: "Hide lane" }));
    expect(lanes()).toEqual(["Gain"]);
    fireEvent.click(chevron);
    expect(lanes()).toBeUndefined();
  });

  it("scrolls the headers to a lane that is asked for", async () => {
    const m = await mount();
    const scroller = screen.getByTestId("track-headers-scroll");
    Object.defineProperty(scroller, "clientHeight", { value: 100 });
    const master = m.view().rows.tracks.at(-1)!;
    act(() => void m.controller.showAutomationLane({ kind: "track_gain", trackId: master.track.id }));
    expect(scroller.scrollTop).toBe(m.view().rows.heightPx - 100);
    act(() => void m.controller.showAutomationLane({ kind: "track_gain", trackId: m.view().rows.tracks[0].track.id }));
    expect(scroller.scrollTop).toBe(LANE_PX);
  });

  it("moves clips off-grid with Cmd held, toggles Cmd mid-drag, clamps cleanly, and undoes in one step", async () => {
    const m = await mount();
    act(() => m.controller.setSnapGrid("1/4"));

    // 17 px @ 20 ticks/px = 340 ticks (off 1/4 grid = 960 ticks).
    fireEvent.pointerDown(m.canvas, { pointerId: 1, button: 0, clientX: 60, clientY: laneY(0), metaKey: true });
    fireEvent.pointerMove(m.canvas, { pointerId: 1, clientX: 77, clientY: laneY(0), metaKey: true });
    fireEvent.pointerUp(m.canvas, { pointerId: 1, clientX: 77, clientY: laneY(0), metaKey: true });
    await vi.waitFor(() => expect(m.clip("Kit Loop A").start).toEqual({ type: "ticks", value: 340 }));
    expect(m.sync.appliedBatches).toHaveLength(1);
    await m.controller.undo();
    expect(m.clip("Kit Loop A").start).toEqual({ type: "ticks", value: 0 });

    const batchesBeforeMidDrag = m.sync.appliedBatches.length;
    // Start without Cmd, press Cmd mid-drag, release to snap, press again to free -> 1 undo step.
    fireEvent.pointerDown(m.canvas, { pointerId: 2, button: 0, clientX: 60, clientY: laneY(0) });
    fireEvent.pointerMove(m.canvas, { pointerId: 2, clientX: 115, clientY: laneY(0), metaKey: true });
    fireEvent.pointerMove(m.canvas, { pointerId: 2, clientX: 115, clientY: laneY(0), metaKey: false });
    fireEvent.pointerMove(m.canvas, { pointerId: 2, clientX: 121, clientY: laneY(0), metaKey: true });
    fireEvent.pointerUp(m.canvas, { pointerId: 2, clientX: 121, clientY: laneY(0), metaKey: true });
    await vi.waitFor(() => expect(m.clip("Kit Loop A").start).toEqual({ type: "ticks", value: 1220 }));
    expect(m.sync.appliedBatches).toHaveLength(batchesBeforeMidDrag + 1);

    // Dragging left past tick 0 with Cmd held clamps cleanly to 0.
    fireEvent.pointerDown(m.canvas, { pointerId: 3, button: 0, clientX: 120, clientY: laneY(0), metaKey: true });
    fireEvent.pointerMove(m.canvas, { pointerId: 3, clientX: 0, clientY: laneY(0), metaKey: true });
    fireEvent.pointerUp(m.canvas, { pointerId: 3, clientX: 0, clientY: laneY(0), metaKey: true });
    await vi.waitFor(() => expect(m.clip("Kit Loop A").start).toEqual({ type: "ticks", value: 0 }));
  });

  it("preserves finer sample start on audio clips when moving vertically or off-grid", async () => {
    const song = createDemoSongState();
    const kit = Object.values(song.clips).find((c) => c.name === "Kit Loop A")!;
    kit.start = { type: "samples", value: 48_123 };
    const m = await mount("editor", song);
    act(() => m.controller.setSnapGrid("1/4"));

    // Vertical track move keeps the exact sub-tick sample position.
    fireEvent.pointerDown(m.canvas, { pointerId: 1, button: 0, clientX: 140, clientY: laneY(0), metaKey: true });
    fireEvent.pointerMove(m.canvas, { pointerId: 1, clientX: 140, clientY: laneY(2), metaKey: true });
    fireEvent.pointerUp(m.canvas, { pointerId: 1, clientX: 140, clientY: laneY(2), metaKey: true });
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(1));
    expect(m.clip("Kit Loop A")).toMatchObject({
      start: { type: "samples", value: 48_123 },
      track_id: m.track("Guitar").id,
    });

    // Horizontal Cmd+Drag keeps sample representation and lands off-grid (1924 + 340 = 2264 ticks = 56,600 samples).
    fireEvent.pointerDown(m.canvas, { pointerId: 2, button: 0, clientX: 140, clientY: laneY(2), metaKey: true });
    fireEvent.pointerMove(m.canvas, { pointerId: 2, clientX: 157, clientY: laneY(2), metaKey: true });
    fireEvent.pointerUp(m.canvas, { pointerId: 2, clientX: 157, clientY: laneY(2), metaKey: true });
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(2));
    expect(m.clip("Kit Loop A").start).toEqual({ type: "samples", value: 56_600 });
  });

  it("trims audio clips and resizes MIDI clips off-grid with Cmd held in one undo step", async () => {
    const m = await mount();
    act(() => m.controller.setSnapGrid("1/4"));

    // Audio left trim: x=2 -> x=17 (340 ticks = 8,500 samples) at header Y=34 (no fade handle overlap).
    fireEvent.pointerDown(m.canvas, { pointerId: 1, button: 0, clientX: 2, clientY: RULER_PX + 10, metaKey: true });
    fireEvent.pointerMove(m.canvas, { pointerId: 1, clientX: 17, clientY: RULER_PX + 10, metaKey: true });
    fireEvent.pointerUp(m.canvas, { pointerId: 1, clientX: 17, clientY: RULER_PX + 10, metaKey: true });
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(1));
    expect(m.clip("Kit Loop A")).toMatchObject({
      start: { type: "ticks", value: 340 },
      asset_offset_samples: 8_500,
      length_samples: 384_000 - 8_500,
    });
    await m.controller.undo();
    expect(m.clip("Kit Loop A")).toMatchObject({
      start: { type: "ticks", value: 0 },
      length_samples: 384_000,
    });

    const batchesBeforeRightTrim = m.sync.appliedBatches.length;
    // Audio right trim: toggle Cmd mid-drag, x=766 -> x=751 (15,020 ticks = 375,500 samples).
    fireEvent.pointerDown(m.canvas, { pointerId: 2, button: 0, clientX: 766, clientY: RULER_PX + 10 });
    fireEvent.pointerMove(m.canvas, { pointerId: 2, clientX: 751, clientY: RULER_PX + 10, metaKey: false });
    fireEvent.pointerMove(m.canvas, { pointerId: 2, clientX: 751, clientY: RULER_PX + 10, metaKey: true });
    fireEvent.pointerUp(m.canvas, { pointerId: 2, clientX: 751, clientY: RULER_PX + 10, metaKey: true });
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(batchesBeforeRightTrim + 1));
    expect(m.clip("Kit Loop A")).toMatchObject({ length_samples: 375_500 });

    // MIDI clip right-edge resize off-grid with Cmd held.
    cleanup();
    const song = createDemoSongState();
    const drums = Object.values(song.tracks).find((t) => t.name === "Drums")!;
    drums.kind = "midi";
    const kit = Object.values(song.clips).find((c) => c.name === "Kit Loop A")!;
    song.clips[kit.id] = {
      id: kit.id,
      name: kit.name,
      track_id: drums.id,
      start: { type: "ticks", value: 0 },
      mute: false,
      deleted: false,
      kind: "midi",
      length_ticks: 3_840,
      offset_ticks: 0,
    };
    const midi = await mount("editor", song);
    act(() => midi.controller.setSnapGrid("1/4"));
    // 3,840 ticks @ 0.05 px/tick = 192 px; drag right edge to 209 px = 4,180 ticks.
    fireEvent.pointerDown(midi.canvas, { pointerId: 3, button: 0, clientX: 190, clientY: laneY(0), metaKey: true });
    fireEvent.pointerMove(midi.canvas, { pointerId: 3, clientX: 209, clientY: laneY(0), metaKey: true });
    fireEvent.pointerUp(midi.canvas, { pointerId: 3, clientX: 209, clientY: laneY(0), metaKey: true });
    await vi.waitFor(() => expect(midi.sync.appliedBatches).toHaveLength(1));
    expect(midi.clip("Kit Loop A")).toMatchObject({ kind: "midi", length_ticks: 4_180 });
    await midi.controller.undo();
    expect(midi.clip("Kit Loop A")).toMatchObject({ kind: "midi", length_ticks: 3_840 });
  });

  it("drags/resizes the loop range and scrubs the playhead off-grid with Cmd held", async () => {
    const m = await mount();
    act(() => {
      m.controller.setSnapGrid("1/4");
      m.controller.setLoopRange(0, 96_000, true);
    });

    // Resize loop end edge (x = 192) to x = 209 (4,180 ticks = 104,500 samples) with Cmd held.
    fireEvent.pointerDown(m.canvas, { pointerId: 1, button: 0, clientX: 192, clientY: 3, metaKey: true });
    fireEvent.pointerMove(m.canvas, { pointerId: 1, clientX: 209, clientY: 3, metaKey: true });
    fireEvent.pointerUp(m.canvas, { pointerId: 1, clientX: 209, clientY: 3, metaKey: true });
    expect(m.controller.getSnapshot()).toMatchObject({ loopStartSample: 0, loopEndSample: 104_500 });

    // Move loop body (x = 100) right by +13 px (260 ticks = 6,500 samples) with Cmd held.
    fireEvent.pointerDown(m.canvas, { pointerId: 2, button: 0, clientX: 100, clientY: 3 });
    fireEvent.pointerMove(m.canvas, { pointerId: 2, clientX: 113, clientY: 3, metaKey: true });
    fireEvent.pointerUp(m.canvas, { pointerId: 2, clientX: 113, clientY: 3, metaKey: true });
    expect(m.controller.getSnapshot()).toMatchObject({ loopStartSample: 6_500, loopEndSample: 111_000 });

    // Draw a new loop range off-grid with Cmd held (301 px -> 355 px = 150,500 -> 177,500 samples).
    fireEvent.pointerDown(m.canvas, { pointerId: 3, button: 0, clientX: 301, clientY: 3, metaKey: true });
    fireEvent.pointerMove(m.canvas, { pointerId: 3, clientX: 355, clientY: 3, metaKey: true });
    fireEvent.pointerUp(m.canvas, { pointerId: 3, clientX: 355, clientY: 3, metaKey: true });
    expect(m.controller.getSnapshot()).toMatchObject({ loopStartSample: 150_500, loopEndSample: 177_500 });

    // Scrub playhead on ruler (y = 16): Cmd mid-drag frees, releasing snaps back to 1/4 grid.
    fireEvent.pointerDown(m.canvas, { pointerId: 4, button: 0, clientX: 10, clientY: 16 });
    fireEvent.pointerMove(m.canvas, { pointerId: 4, clientX: 61, clientY: 16, metaKey: true });
    expect(m.audio.commands.at(-1)).toEqual({ kind: "seek", sample: 30_500 });
    fireEvent.pointerMove(m.canvas, { pointerId: 4, clientX: 61, clientY: 16, metaKey: false });
    expect(m.audio.commands.at(-1)).toEqual({ kind: "seek", sample: 24_000 });
    fireEvent.pointerUp(m.canvas, { pointerId: 4, clientX: 61, clientY: 16, metaKey: false });
  });

  it("drags automation points off-grid with Cmd held via the shared helper in one undo step", async () => {
    const m = await mount();
    act(() => m.controller.setSnapGrid("1/4"));
    const drums = m.track("Drums");
    fireEvent.click(screen.getByTestId(`toggle-auto-lanes-${drums.id}`));
    const [lane] = visibleAutomationLanes(m.view(), m.controller.getAutomationIndex(), null);
    const y = valueToLaneY(lane.topPx, AUTO_PX, lane.meta.taper, lane.meta.defaultValue);

    // Click at beat 2 (x = 96, tick = 1920) to insert anchor + breakpoint.
    const ptX = m.beat() * 2;
    fireEvent.pointerDown(m.canvas, { pointerId: 1, button: 0, clientX: ptX, clientY: y });
    fireEvent.pointerUp(m.canvas, { pointerId: 1, clientX: ptX, clientY: y });
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(1));

    // Drag the breakpoint at tick 1920 by +17 px (+340 ticks -> 2260) with Cmd held.
    fireEvent.pointerDown(m.canvas, { pointerId: 2, button: 0, clientX: ptX, clientY: y, metaKey: true });
    fireEvent.pointerMove(m.canvas, { pointerId: 2, clientX: ptX + 17, clientY: y, metaKey: true });
    fireEvent.pointerUp(m.canvas, { pointerId: 2, clientX: ptX + 17, clientY: y, metaKey: true });
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(2));

    const ticks = () =>
      Object.values(m.crdt.getSongState().automation_points)
        .filter((p) => !p.deleted)
        .map((p) => p.tick)
        .sort((a, b) => a - b);
    expect(ticks()).toEqual([0, 2260]);
    await m.controller.undo();
    expect(ticks()).toEqual([0, 1920]);
  });

  it("draws stepped automation in draw mode (snap ON), replaces only covered range, and undoes in 1 step", async () => {
    const m = await mount();
    act(() => {
      m.controller.setSnapGrid("1/4");
      m.controller.setDrawMode(true);
    });
    const drums = m.track("Drums");
    fireEvent.click(screen.getByTestId(`toggle-auto-lanes-${drums.id}`));
    const [lane] = visibleAutomationLanes(m.view(), m.controller.getAutomationIndex(), null);
    const yAt = (db: number) => valueToLaneY(lane.topPx, AUTO_PX, lane.meta.taper, db);

    // Seed existing points outside and inside the stroke range: ticks 0 (-6 dB), 1440 (+6 dB), 4800 (-3 dB)
    await m.controller.addAutomationPoint(lane.meta.target, 0, -6);
    await m.controller.addAutomationPoint(lane.meta.target, 1440, 6);
    await m.controller.addAutomationPoint(lane.meta.target, 4800, -3);
    const batchesBefore = m.sync.appliedBatches.length;

    // Hovering automation lane in draw mode shows the pencil
    fireEvent.pointerMove(m.canvas, { pointerId: 1, clientX: m.beat() * 1.5, clientY: yAt(-12) });
    expect(m.canvas.style.cursor).toBe(PENCIL_CURSOR);

    // Draw stepped automation across beats 1..3 (ticks 960..2880 -> range [960, 3840))
    fireEvent.pointerDown(m.canvas, { pointerId: 1, button: 0, clientX: m.beat() * 1 + 4, clientY: yAt(-18) });
    fireEvent.pointerMove(m.canvas, { pointerId: 1, clientX: m.beat() * 2 + 4, clientY: yAt(-6) });
    fireEvent.pointerMove(m.canvas, { pointerId: 1, clientX: m.beat() * 3 + 4, clientY: yAt(0) });
    fireEvent.pointerUp(m.canvas, { pointerId: 1, clientX: m.beat() * 3 + 4, clientY: yAt(0) });
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(batchesBefore + 1));

    const pts = () =>
      Object.values(m.crdt.getSongState().automation_points)
        .filter((p) => !p.deleted)
        .sort((a, b) => a.tick - b.tick);

    // Old point at 1440 inside [960, 3840) was replaced; outer points at 0 and 4800 remain untouched!
    expect(pts().some((p) => p.tick === 1440)).toBe(false);
    expect(pts().find((p) => p.tick === 0)?.value).toBeCloseTo(-6, 1);
    expect(pts().find((p) => p.tick === 4800)?.value).toBeCloseTo(-3, 1);

    // Stepped points at 960, 1920, 2880 all use curve === "step"
    for (const tick of [960, 1920, 2880]) {
      expect(pts().find((p) => p.tick === tick)?.curve).toBe("step");
    }

    // 1-step undo restores exact prior curve
    await m.controller.undo();
    expect(pts().map((p) => p.tick)).toEqual([0, 1440, 4800]);
  });

  it("draws RDP-thinned freehand automation when snap is OFF or Cmd is held, and enforces legal bool/enum values", async () => {
    const m = await mount();
    act(() => {
      m.controller.setSnapGrid("1/4");
      m.controller.setDrawMode(true);
    });
    const drums = m.track("Drums");
    fireEvent.click(screen.getByTestId(`toggle-auto-lanes-${drums.id}`));
    const [lane] = visibleAutomationLanes(m.view(), m.controller.getAutomationIndex(), null);
    const yAt = (db: number) => valueToLaneY(lane.topPx, AUTO_PX, lane.meta.taper, db);

    // Hold Cmd with snap ON -> freehand straight ramp of 25 pointer moves thinned by RDP to very few points!
    const batchesBefore = m.sync.appliedBatches.length;
    fireEvent.pointerDown(m.canvas, { pointerId: 1, button: 0, clientX: 0, clientY: yAt(-24), metaKey: true });
    for (let i = 1; i <= 24; i += 1) {
      const frac = i / 24;
      fireEvent.pointerMove(m.canvas, {
        pointerId: 1,
        clientX: Math.round(frac * m.beat() * 4),
        clientY: yAt(-24 + 24 * frac),
        metaKey: true,
      });
    }
    fireEvent.pointerUp(m.canvas, { pointerId: 1, clientX: m.beat() * 4, clientY: yAt(0), metaKey: true });
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(batchesBefore + 1));

    const freePts = Object.values(m.crdt.getSongState().automation_points)
      .filter((p) => !p.deleted)
      .sort((a, b) => a.tick - b.tick);
    // Thinned well below the 25 raw samples, using linear segments
    expect(freePts.length).toBeLessThan(15);
    expect(freePts[0].curve).toBe("linear");

    await m.controller.undo();
    expect(Object.values(m.crdt.getSongState().automation_points).filter((p) => !p.deleted)).toHaveLength(0);

    // Snap OFF also draws freehand
    act(() => m.controller.setSnapGrid("off"));
    fireEvent.pointerDown(m.canvas, { pointerId: 2, button: 0, clientX: 10, clientY: yAt(-12) });
    fireEvent.pointerMove(m.canvas, { pointerId: 2, clientX: 60, clientY: yAt(-6) });
    fireEvent.pointerMove(m.canvas, { pointerId: 2, clientX: 110, clientY: yAt(0) });
    fireEvent.pointerUp(m.canvas, { pointerId: 2, clientX: 110, clientY: yAt(0) });
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(batchesBefore + 3));
    const snapOffPts = Object.values(m.crdt.getSongState().automation_points).filter((p) => !p.deleted);
    expect(snapOffPts.some((p) => p.curve === "linear")).toBe(true);

    // Boolean plugin param (`hpf_enabled` on eq4) only ever commits legal {0, 1} values with "step" curve
    const eqPlugin = Object.values(m.crdt.getSongState().plugins).find(
      (p) => !p.deleted && p.plugin_uri === "daw://builtin/eq4",
    );
    if (eqPlugin) {
      const boolTarget = {
        type: "plugin_param" as const,
        value: { plugin_id: eqPlugin.id, param_id: 1 },
      };
      await m.controller.drawAutomationStroke(boolTarget, {
        startTick: 0,
        endTick: 1920,
        points: [
          { tick: 0, value: 0.2, curve: "linear" },
          { tick: 480, value: 0.73, curve: "linear" },
          { tick: 960, value: 0.49, curve: "linear" },
          { tick: 1440, value: 0.99, curve: "linear" },
        ],
        thinTo: 16,
      });
      const boolPts = Object.values(m.crdt.getSongState().automation_points).filter(
        (p) => !p.deleted && p.target.type === "plugin_param" && p.target.value.plugin_id === eqPlugin.id,
      );
      expect(boolPts.length).toBeGreaterThan(0);
      expect(boolPts.every((p) => (p.value === 0 || p.value === 1) && p.curve === "step")).toBe(true);
    }
  });

  it("plays back what was drawn, keeps the curve outside, and goes on freehand when Cmd is pressed mid-stroke", async () => {
    const m = await mount();
    act(() => {
      m.controller.setSnapGrid("1/4");
      m.controller.setDrawMode(true);
    });
    const drums = m.track("Drums");
    fireEvent.click(screen.getByTestId(`toggle-auto-lanes-${drums.id}`));
    const [lane] = visibleAutomationLanes(m.view(), m.controller.getAutomationIndex(), null);
    const yAt = (db: number) => valueToLaneY(lane.topPx, AUTO_PX, lane.meta.taper, db);
    const x = (tick: number) => (m.beat() * tick) / 960;
    const heard = (tick: number) =>
      evalAutomationAt(m.controller.getAutomationIndex().lanesByKey.get(lane.meta.key) ?? [], m.crdt.tickToSample(tick))!;
    await m.controller.addAutomationPoint(lane.meta.target, 0, 0);
    await m.controller.addAutomationPoint(lane.meta.target, 7680, -12);
    const outside = [heard(400), heard(6000)];
    const stroke = async (points: Array<[number, number, boolean?]>) => {
      const batches = m.sync.appliedBatches.length;
      points.forEach(([tick, db, metaKey], i) => {
        const at = { pointerId: 1, button: 0, clientX: x(tick), clientY: yAt(db), metaKey };
        if (i === 0) fireEvent.pointerDown(m.canvas, at);
        else fireEvent.pointerMove(m.canvas, at);
      });
      fireEvent.pointerUp(m.canvas, { pointerId: 1 });
      await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(batches + 1));
    };

    await stroke([[1000, -3], [2000, -20], [3000, -6]]);
    expect(heard(960)).toBeCloseTo(heard(1919), 3);
    expect(Math.abs(heard(1500) - -3)).toBeLessThan(0.5);
    expect(Math.abs(heard(2500) - -20)).toBeLessThan(2);
    expect(Math.abs(heard(3800) - -6)).toBeLessThan(0.5);
    expect(heard(400)).toBeCloseTo(outside[0], 1);
    expect(heard(6000)).toBeCloseTo(outside[1], 1);
    await m.controller.undo();

    // Leftwards, two flat steps, then Cmd and a ramp down to the left.
    await stroke([[3000, -6], [2000, -3], [1900, -3, true], [1000, -20, true]]);
    expect(Math.abs(heard(3500) - -6)).toBeLessThan(0.5);
    expect(Math.abs(heard(2500) - -3)).toBeLessThan(0.5);
    expect(heard(1010)).toBeLessThan(heard(1450));
    expect(heard(1450)).toBeLessThan(heard(1880));
    await m.controller.undo();

    // A freehand click draws nothing.
    const batches = m.sync.appliedBatches.length;
    fireEvent.pointerDown(m.canvas, { pointerId: 1, button: 0, clientX: x(2000), clientY: yAt(-20), metaKey: true });
    fireEvent.pointerUp(m.canvas, { pointerId: 1, clientX: x(2000), clientY: yAt(-20), metaKey: true });
    expect(m.sync.appliedBatches).toHaveLength(batches);
  });

  it("keeps a stroke in one batch, or refuses it whole", async () => {
    const m = await mount();
    const target = { type: "track_gain" as const, value: m.track("Drums").id };
    const steps = (count: number, from: number) =>
      Array.from({ length: count }, (_, i) => ({ tick: from + i * 60, value: i % 2 ? -6 : -12, curve: "step" as const }));
    for (let i = 0; i < 6; i += 1) {
      const from = i * 12_000;
      const stroke = { startTick: from, endTick: from + 12_000, points: steps(200, from) };
      expect(await m.controller.drawAutomationStroke(target, stroke)).toBe(true);
    }
    expect(m.sync.appliedBatches).toHaveLength(6);
    expect(Math.max(...m.sync.appliedBatches.map((b) => b.writes.length))).toBeLessThanOrEqual(1_024);
    const whole = { startTick: 0, endTick: 72_000, points: steps(10, 0) };
    expect(await m.controller.drawAutomationStroke(target, whole)).toBe(false);
    expect(m.sync.appliedBatches).toHaveLength(6);
    expect(m.controller.getSnapshot().notice?.level).toBe("error");
  });

  it("prevents viewers from drawing automation", async () => {
    const m = await mount("viewer");
    const drums = m.track("Drums");
    fireEvent.click(screen.getByTestId(`toggle-auto-lanes-${drums.id}`));
    fireEvent.keyDown(window, { key: "b", code: "KeyB" });
    expect(m.controller.getSnapshot().drawMode).toBe(false);
    const [lane] = visibleAutomationLanes(m.view(), m.controller.getAutomationIndex(), null);
    fireEvent.pointerDown(m.canvas, { pointerId: 1, button: 0, clientX: 20, clientY: lane.topPx + 20 });
    fireEvent.pointerMove(m.canvas, { pointerId: 1, clientX: 120, clientY: lane.topPx + 35 });
    fireEvent.pointerUp(m.canvas, { pointerId: 1, clientX: 120, clientY: lane.topPx + 35 });
    expect(m.sync.appliedBatches).toHaveLength(0);
  });
});

describe("take lanes", () => {
  const TAKE_PX = 40;
  /** The demo song, with two more takes over the bass clip on lane 1. */
  function songWithTakes() {
    const song = createDemoSongState();
    const bass = Object.values(song.clips).find((c) => c.name === "P-Bass Take 1")!;
    bass.name = "Take 1";
    bass.mute = true;
    const ids = [bass.id];
    for (const [n, mute] of [[2, true], [3, false]] as const) {
      const id = generateUuidV7();
      song.clips[id] = { ...bass, id, name: `Take ${n}`, mute };
      ids.push(id);
    }
    return { song, ids };
  }
  async function mount(role: "editor" | "viewer" = "editor") {
    const { song, ids } = songWithTakes();
    const h = createHarness({ sync: { role }, song });
    render(<DawApp controller={h.controller} session={TEST_SESSION} />);
    await vi.waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
    const canvas = screen.getByTestId("timeline-canvas");
    const at = (x: number, y: number) => ({ pointerId: 1, button: 0, clientX: x, clientY: y });
    const drag = (from: [number, number], to: [number, number], init: object = {}) => {
      fireEvent.pointerDown(canvas, { ...at(...from), ...init });
      fireEvent.pointerMove(canvas, { ...at((from[0] + to[0]) / 2, (from[1] + to[1]) / 2), ...init });
      fireEvent.pointerMove(canvas, { ...at(...to), ...init });
      fireEvent.pointerUp(canvas, { ...at(...to), ...init });
    };
    const snap = () => h.controller.getSnapshot();
    const view = () => createView({ widthPx: 800, heightPx: 400 }, { x: 0, y: 0 }, snap(), h.crdt);
    const box = () => layoutClips(view(), snap().song, EMPTY_DRAFT).find((b) => b.clip.id === ids[2])!;
    const pressBadge = () => {
      const { x, w, y } = box();
      drag([x + w - 10, y + 8], [x + w - 10, y + 8]);
    };
    const heard = () =>
      Object.values(snap().song.clips)
        .filter((c) => !c.deleted && !c.mute && c.track_id === h.track("Bass").id)
        .sort((a, b) => h.controller.clipStartSample(a) - h.controller.clipStartSample(b))
        .map((c) => c.name);
    return { ...h, ids, canvas, drag, snap, view, box, pressBadge, heard, beat: snap().zoomPxPerBeat };
  }
  const BASS_Y = RULER_PX + LANE_PX;
  /** Middle of the row of take `n`. */
  const takeY = (n: number) => BASS_Y + LANE_PX + (n - 0.5) * TAKE_PX;

  it("opens below the track from the badge, in the headers and on the canvas alike", async () => {
    const m = await mount();
    const bassId = m.track("Bass").id;
    m.pressBadge();
    expect([1, 2, 3].map((n) => screen.getByTestId(`take-header-${bassId}-${n}`).textContent)).toEqual(["1Take 1", "2Take 2", "3Take 3"]);
    expect(m.sync.appliedBatches).toHaveLength(0);
    const scroller = screen.getByTestId(`take-header-${bassId}-1`).parentElement!;
    const heights = [...scroller.children].map((el) => parseFloat((el as HTMLElement).style.height));
    const { rows } = m.view();
    expect(heights).toEqual(rows.tracks.flatMap((t) => [t.heightPx, ...t.subRows.map((s) => s.heightPx)]));
    expect(rows.heightPx).toBe(heights.reduce((a, b) => a + b, 0));
    m.pressBadge();
    expect(screen.queryByTestId(`take-header-${bassId}-1`)).toBeNull();
    // Also with the keyboard, and from the header.
    fireEvent.keyDown(window, { key: "T", shiftKey: true });
    expect(screen.getByTestId(`take-header-${bassId}-1`)).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Hide Bass take lanes"));
    expect(m.snap().takeLaneTrackIds.size).toBe(0);
  });

  it("chooses what is swiped, and takes it back in one step", async () => {
    const m = await mount();
    m.pressBadge();
    const x = m.box().x;
    m.drag([x + m.beat * 4 + 2, takeY(1)], [x + m.beat * 8 - 2, takeY(1)]);
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(1));
    expect(m.heard()).toEqual(["Take 3", "Take 1", "Take 3"]);
    const [clipId] = m.snap().selectedClipIds;
    expect(m.controller.takesOf(clipId)).toMatchObject({ number: 1, count: 3 });
    await m.controller.undo();
    expect(m.heard()).toEqual(["Take 3"]);
    // Within one grid step, that step.
    m.drag([x + m.beat * 4 + 14, takeY(2)], [x + m.beat * 4 + 19, takeY(2)]);
    await vi.waitFor(() => expect(m.heard()).toEqual(["Take 3", "Take 2", "Take 3"]));
    const chosen = Object.values(m.snap().song.clips).find((c) => c.name === "Take 2" && !c.mute && !c.deleted)!;
    expect(chosen).toMatchObject({ length_samples: 6_000 + 384 });
  });

  it("selects on a click, and offers the clip menu", async () => {
    const m = await mount();
    m.pressBadge();
    const x = m.box().x + 40;
    m.drag([x, takeY(2)], [x, takeY(2)]);
    expect([...m.snap().selectedClipIds]).toEqual([m.ids[1]]);
    fireEvent.contextMenu(m.canvas, { clientX: x, clientY: takeY(1) });
    const menu = within(screen.getByTestId("context-menu"));
    expect(menu.queryByText("Rename")).toBeNull();
    fireEvent.click(menu.getByText("1 Take 1", { normalizer: (t) => t.replace(/\s+/g, " ") }));
    await vi.waitFor(() => expect(m.heard()).toEqual(["Take 1"]));
  });

  it("lets a viewer look but not swipe", async () => {
    const m = await mount("viewer");
    m.pressBadge();
    expect(m.snap().takeLaneTrackIds.size).toBe(1);
    m.drag([m.box().x + 10, takeY(1)], [m.box().x + 200, takeY(1)]);
    expect(m.sync.appliedBatches).toHaveLength(0);
    expect(m.heard()).toEqual(["Take 3"]);
  });

  it("finds the tracks below: dragging, dropping, marquee and automation", async () => {
    const m = await mount();
    m.pressBadge();
    const guitarY = BASS_Y + LANE_PX + 3 * TAKE_PX;
    const guitar = m.track("Guitar").id;
    expect(m.view().rows.tracks[2].topPx + RULER_PX).toBe(guitarY);

    // A whole comp moves, with every take.
    const { x } = m.box();
    m.drag([x + 40, BASS_Y + 8], [x + 40, guitarY + 8]);
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(1));
    expect(m.ids.map((id) => m.snap().song.clips[id].track_id)).toEqual([guitar, guitar, guitar]);
    await m.controller.undo();

    // The rows of the takes belong to their track.
    for (const [y, track] of [[takeY(2), m.track("Bass").id], [guitarY + 30, guitar]] as const) {
      const before = m.sync.appliedBatches.length;
      fireEvent.drop(screen.getByTestId("timeline-container"), {
        clientX: 600,
        clientY: y,
        dataTransfer: { files: [new File(["x"], `riff${y}.wav`)] },
      });
      await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(before + 1));
      expect(Object.values(m.snap().song.clips).find((c) => c.name === `riff${y}`)!.track_id).toBe(track);
      await m.controller.undo();
    }

    m.controller.selectClip(null);
    m.drag([790, guitarY + 60], [2, guitarY + 2]);
    const selected = [...m.snap().selectedClipIds].map((id) => m.snap().song.clips[id].track_id);
    expect(selected.every((id) => id === guitar)).toBe(true);

    fireEvent.keyDown(window, { key: "a" });
    const lanes = visibleAutomationLanes({ ...m.view(), heightPx: 800 }, m.controller.getAutomationIndex(), null);
    // Under the lane of Drums, and the takes and the lane of Bass.
    expect(lanes.find((l) => l.track.id === guitar)).toMatchObject({ topPx: guitarY + LANE_PX + 2 * AUTO_PX, heightPx: AUTO_PX });
    fireEvent.click(screen.getByTestId(`toggle-auto-lanes-${m.track("Drums").id}`));
    // Takes can still be swiped.
    const before = m.sync.appliedBatches.length;
    m.drag([x + m.beat * 4, takeY(1)], [x + m.beat * 8, takeY(1)]);
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(before + 1));
    expect(m.heard()).toEqual(["Take 3", "Take 1", "Take 3"]);
  });

  it("draws the heard parts brighter, and the swipe over them", async () => {
    const { song, ids } = songWithTakes();
    const h = await bootHarness({ song });
    const bass = song.clips[ids[0]].track_id;
    h.controller.toggleTakeLanes(bass);
    const snap = h.controller.getSnapshot();
    const view = createView({ widthPx: 800, heightPx: 400 }, { x: 0, y: 0 }, snap, h.crdt);
    const canvas = document.createElement("canvas");
    const [row] = view.rows.tracks[1].subRows;
    if (row.kind !== "take") throw new Error("not a take");
    drawTimeline(canvas.getContext("2d")!, {
      snap,
      view,
      draft: { ...EMPTY_DRAFT, swipe: { row, startSample: 96_000, endSample: 144_000 } },
      telemetry: createTelemetryView(),
      peaksByHash: new Map(),
      live: new LiveWaveform(),
      liveNotes: [],
      peerPresence: new Map(),
      hoveredClipId: null,
      hoveredTempoTick: null,
      nowMs: 0,
    });
    const calls = canvasCalls(canvas);
    const filled = (n: number) => calls.filter((c) => c.op === "fillRect" && c.args[1] === takeY(n) - TAKE_PX / 2 + 2 && c.args[3] === 35);
    expect([1, 2, 3].map((n) => filled(n).length)).toEqual([1, 0, 1]);
    expect(filled(1)[0].args[0]).toBeCloseTo(sampleToX(view, 96_000), 3);
  });

  it("swipes takes off-grid with Cmd held in one undo step", async () => {
    const m = await mount();
    act(() => m.controller.setSnapGrid("1/4"));
    m.pressBadge();
    const x = m.box().x;
    // Drag off the 1/4 grid (24,000 sample multiples) with Cmd held.
    m.drag([x + m.beat * 4 + 7, takeY(1)], [x + m.beat * 6 + 11, takeY(1)], { metaKey: true });
    await vi.waitFor(() => expect(m.sync.appliedBatches).toHaveLength(1));
    expect(m.heard()).toEqual(["Take 3", "Take 1", "Take 3"]);
    const chosen = Object.values(m.snap().song.clips).find((c) => c.name === "Take 1" && !c.mute && !c.deleted)!;
    // Start is 4 beats + 7 px (3,500 samples) past the clip start, not aligned to 24,000-sample 1/4 grid.
    expect(m.controller.clipStartSample(chosen) % 24_000).toBe(3_500);
    await m.controller.undo();
    expect(m.heard()).toEqual(["Take 3"]);
  });
});
