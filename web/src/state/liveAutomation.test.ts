import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PPQ, createTelemetryView, type PreviewTarget } from "../contracts";
import { createFaderTaper } from "../ui/tapers";
import { evalAutomationAt } from "./automation";
import type { AutomationMode } from "./automationRecorder";
import { bootHarness, type HarnessOptions } from "./testHarness";

const BAR = PPQ * 4;
const SAMPLES_PER_MS = 48;

/** A booted controller on a clock that the test moves: the song is heard as the time says. */
async function setup(opts: HarnessOptions = {}) {
  const h = await bootHarness(opts);
  const { controller, crdt, audio } = h;
  const trackId = h.track("Drums").id;
  const gain: PreviewTarget = { kind: "track_gain", trackId };
  const pan: PreviewTarget = { kind: "track_pan", trackId };
  // As the engine does, count on past the loop end.
  let origin = { sample: 0, ms: performance.now() };
  vi.spyOn(audio, "heardSampleAt").mockImplementation((ms) => origin.sample + (ms - origin.ms) * SAMPLES_PER_MS);
  const frame = () => {
    const { isPlaying, loopEnabled, loopStartSample: a, loopEndSample: b } = controller.getSnapshot();
    let sample = isPlaying ? audio.heardSampleAt(performance.now()) : origin.sample;
    if (loopEnabled && origin.sample < b && sample >= b) sample = a + ((sample - b) % (b - a));
    controller.onTelemetrySample({ ...createTelemetryView(), isPlaying, transportSample: Math.round(sample) });
  };
  const play = (tick = 0) => {
    controller.seekToSample(crdt.tickToSample(tick));
    origin = { sample: crdt.tickToSample(tick), ms: performance.now() };
    controller.togglePlayStop();
  };
  /** Lets the song play on, drawing frames, up to `tick` on the way from where it started. */
  const playTo = async (tick: number) => {
    const until = origin.ms + (crdt.tickToSample(tick) - origin.sample) / SAMPLES_PER_MS;
    while (performance.now() < until) {
      await vi.advanceTimersByTimeAsync(Math.min(16, Math.ceil(until - performance.now())));
      frame();
    }
  };
  const lane = (t: PreviewTarget) =>
    controller.getAutomationIndex().lanesByKey.get(t.kind === "track_gain" ? `track_gain:${trackId}` : `track_pan:${trackId}`) ?? [];
  const valueAt = (t: PreviewTarget, tick: number) => evalAutomationAt(lane(t), crdt.tickToSample(tick));
  const drag = (t: PreviewTarget, value: number) => {
    controller.beginParamDrag(t);
    controller.updateParamDrag(t, value);
  };
  const mode = (m: AutomationMode) => controller.setAutomationMode(trackId, m);
  return { ...h, trackId, gain, pan, frame, play, playTo, lane, valueAt, drag, mode };
}

describe("live automation in the controller (PRD 0012 §3.5)", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it("records an 8-bar Touch ride as one undoable batch of at most 80 points", async () => {
    const s = await setup();
    const taper = createFaderTaper("track");
    const staticGain = s.track("Drums").gain_db;
    s.mode("touch");
    s.play(BAR);
    s.controller.beginParamDrag(s.gain);
    const moves: Array<[tick: number, u: number]> = [];
    for (let i = 0; i <= 256; i += 1) {
      const tick = BAR + i * 120;
      await s.playTo(tick);
      const u = 0.55 + 0.2 * Math.sin((i / 64) * 2 * Math.PI);
      moves.push([tick, u]);
      s.controller.updateParamDrag(s.gain, taper.uToValue(u));
    }
    expect(s.sync.appliedBatches).toHaveLength(0);
    expect(s.controller.getSnapshot().automationWritingKeys.size).toBe(1);
    await s.controller.endParamDrag(s.gain);
    expect(s.sync.appliedBatches).toHaveLength(1);
    expect(s.controller.getSnapshot().automationWritingKeys.size).toBe(0);
    expect(s.sync.appliedBatches[0].label).toBe("Automate Drums · Gain");
    expect(s.lane(s.gain).length).toBeLessThanOrEqual(80);
    for (const [tick, u] of moves) {
      expect(Math.abs(taper.valueToU(s.valueAt(s.gain, tick)!) - u)).toBeLessThan(0.015);
    }
    expect(s.track("Drums").gain_db).toBe(staticGain);

    await s.controller.undo();
    expect(s.lane(s.gain)).toHaveLength(0);
    expect(s.sync.canUndo()).toBe(false);
  });

  it("times moves by when the hand made them, not by when they arrive", async () => {
    const s = await setup();
    s.mode("touch");
    s.play(0);
    await s.playTo(BAR);
    s.controller.beginParamDrag(s.pan);
    s.controller.updateParamDrag(s.pan, 0.5, performance.now() - 100);
    await s.controller.endParamDrag(s.pan);
    expect(s.valueAt(s.pan, BAR - 180)).toBeCloseTo(0.5, 5);
    expect(s.valueAt(s.pan, BAR - 200)).not.toBeCloseTo(0.5, 2);
  });

  it("previews on Read and goes back to the curve, without an edit", async () => {
    const s = await setup();
    await s.controller.addAutomationPoint({ type: "track_gain", value: s.trackId }, 0, -12);
    const batches = s.sync.appliedBatches.length;
    const seen: number[] = [];
    s.controller.subscribePreviewTarget(s.gain, (v) => seen.push(v));
    s.play(0);
    await s.playTo(500);
    s.drag(s.gain, -3);
    await s.playTo(700);
    await s.controller.endParamDrag(s.gain);
    expect(s.sync.appliedBatches).toHaveLength(batches);
    expect(s.audio.commands.at(-1)).toEqual({ kind: "clear_param_override", target: s.gain });
    expect(seen.slice(-2)).toEqual([-3, -12]);
    // On an unautomated target Read sets the static value, as before.
    s.drag(s.pan, 0.3);
    await s.controller.endParamDrag(s.pan);
    expect(s.track("Drums").pan).toBeCloseTo(0.3, 5);
  });

  it("keeps a latch through graph swaps, and its preview alive, until Stop", async () => {
    const s = await setup();
    await s.controller.addAutomationPoint({ type: "track_gain", value: s.trackId }, 0, -12);
    s.mode("latch");
    s.play(0);
    await s.playTo(500);
    s.drag(s.gain, -3);
    s.drag(s.pan, 0.5);
    await s.controller.endParamDrags([s.gain, s.pan]);
    const batches = s.sync.appliedBatches.length;
    expect(s.controller.draggedParamValue(s.gain)).toBe(-3);

    s.audio.commands.length = 0;
    s.sync.emitIncomingDeltaSeq(40);
    expect(s.audio.commands).toEqual([
      { kind: "set_track_gain", trackId: s.trackId, gainDb: -3 },
      { kind: "set_track_pan", trackId: s.trackId, pan: 0.5 },
    ]);
    // A press alone moves nothing, and lets go of nothing.
    s.controller.beginParamDrag(s.gain);
    s.audio.commands.length = 0;
    s.sync.emitIncomingDeltaSeq(41);
    expect(s.audio.commands).toHaveLength(2);
    await s.controller.endParamDrag(s.gain);

    const seen: number[] = [];
    s.controller.subscribePreviewTarget(s.gain, (v) => seen.push(v));
    s.sync.livePreviewsSent.length = 0;
    await s.playTo(500 + BAR * 2); // 4 s
    expect(seen).toEqual([]); // readback stays away
    expect(s.sync.livePreviewsSent.filter((p) => p.target.kind === "track_gain").length).toBeGreaterThanOrEqual(3);
    // Also without frames, in a background tab.
    s.sync.livePreviewsSent.length = 0;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(s.sync.livePreviewsSent.length).toBeGreaterThanOrEqual(2);

    s.controller.togglePlayStop();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.sync.appliedBatches).toHaveLength(batches + 1); // both lanes, one step
    expect(s.valueAt(s.gain, 400)).toBeCloseTo(-12, 4);
    expect(s.valueAt(s.gain, 600)).toBe(-3);
    expect(s.valueAt(s.gain, 500 + BAR * 2)).toBe(-3);
    expect(s.valueAt(s.pan, 500 + BAR * 2)).toBe(0.5);
    expect(s.controller.draggedParamValue(s.gain)).toBeNull();
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1); // history refresh at most
  });

  it("commits a latch before a seek, and drops it", async () => {
    const s = await setup();
    s.mode("latch");
    s.play(0);
    await s.playTo(500);
    s.drag(s.gain, -20);
    await s.controller.endParamDrag(s.gain);
    await s.playTo(1_500);
    s.controller.seekToSample(s.crdt.tickToSample(BAR * 4));
    expect(s.sync.appliedBatches).toHaveLength(1);
    expect(s.valueAt(s.gain, 1_400)).toBe(-20);
    expect(s.valueAt(s.gain, BAR)).not.toBe(-20);
    expect(s.controller.getAutomationRides().size).toBe(0);
  });

  it("commits one pass per loop, and holds the control across the wrap", async () => {
    const s = await setup();
    s.controller.setLoopRange(s.crdt.tickToSample(BAR), s.crdt.tickToSample(BAR * 2), true);
    s.mode("touch");
    s.play(BAR);
    await s.playTo(BAR + 1_000);
    s.drag(s.gain, -20);
    await s.playTo(BAR * 2 + 20);
    expect(s.sync.appliedBatches).toHaveLength(1);
    // The commit swapped the graph, and the hand is still there.
    expect(s.audio.commands.at(-1)).toMatchObject({ kind: "set_track_gain", gainDb: -20 });
    await s.playTo(BAR * 2 + 300);
    await s.controller.endParamDrag(s.gain);
    expect(s.sync.appliedBatches).toHaveLength(2);
    const { gain_db } = s.track("Drums");
    expect([BAR, BAR + 290, BAR + 1_010, BAR * 2 - 1].map((t) => s.valueAt(s.gain, t))).toEqual([-20, -20, -20, -20]);
    for (const tick of [0, BAR - 1, BAR + 700, BAR * 2, BAR * 3]) expect(s.valueAt(s.gain, tick)).toBe(gain_db);
    await s.controller.undo();
    expect(s.valueAt(s.gain, BAR)).toBe(gain_db);
    expect(s.valueAt(s.gain, BAR + 1_010)).toBe(-20);
  });

  it("punches in with playback if the control is held before it", async () => {
    const s = await setup();
    s.mode("touch");
    s.drag(s.gain, -20);
    s.play(BAR);
    await s.playTo(BAR + 500);
    await s.controller.endParamDrag(s.gain);
    expect(s.valueAt(s.gain, BAR + 40)).toBe(-20);
    expect(s.valueAt(s.gain, BAR - 1)).toBe(s.track("Drums").gain_db);
  });

  it("releases a controller that has been still for 400 ms, and lets a pointer win", async () => {
    const s = await setup();
    s.mode("touch");
    s.play(0);
    await s.playTo(960);
    for (let i = 0; i < 10; i += 1) {
      s.controller.moveParamByController(s.gain, -20 - i);
      s.controller.moveParamByController(s.pan, i / 20);
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(s.sync.appliedBatches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(400);
    expect(s.sync.appliedBatches).toHaveLength(1);
    expect(s.lane(s.gain).length).toBeGreaterThan(2);
    expect(s.lane(s.pan).length).toBeGreaterThan(2);

    s.drag(s.gain, -5);
    s.controller.moveParamByController(s.gain, -50);
    expect(s.controller.draggedParamValue(s.gain)).toBe(-5);
    await s.controller.endParamDrag(s.gain);
  });

  it("writes a flipped switch as a step that stays until Stop, not as a static value", async () => {
    const s = await setup();
    const descriptors = s.crdt.getBuiltinPlugins();
    const plugin = Object.values(s.controller.getSnapshot().song.plugins).find(
      (p) => !p.deleted && descriptors.find((d) => d.uri === p.plugin_uri)?.params.some((q) => q.unit === "bool"),
    )!;
    const param = descriptors.find((d) => d.uri === plugin.plugin_uri)!.params.find((p) => p.unit === "bool")!;
    const target: PreviewTarget = { kind: "plugin_param", pluginId: plugin.id, paramId: param.param_id };
    const off = s.controller.liveParamValue(target)!;
    s.controller.setAutomationMode(plugin.track_id, "touch");
    s.play(0);
    await s.playTo(960);
    await s.controller.setPluginParam(plugin.id, param.param_id, 1 - off);
    expect(s.controller.liveParamValue(target)).toBe(1 - off);
    await s.playTo(1_920);
    s.controller.togglePlayStop();
    expect(s.sync.appliedBatches).toHaveLength(1);
    const lane = [...s.controller.getAutomationIndex().lanesByKey.values()][0];
    expect(lane.map((p) => [p.value, p.curve])).toEqual([[off, "step"], [1 - off, "step"], [off, "step"]]);

    // Stopped, and automated: nobody would hear the static value.
    await s.controller.setPluginParam(plugin.id, param.param_id, 1 - off);
    expect(s.sync.appliedBatches).toHaveLength(1);
  });

  it("records on a Read track during a take while automation is armed, from the punch-in on", async () => {
    for (const armed of [true, false]) {
      const s = await setup();
      if (!armed) s.controller.toggleAutomationArm();
      await s.controller.addTrack("synth");
      await s.controller.toggleArmTrack(s.controller.getSnapshot().selectedTrackId!);
      const batches = s.sync.appliedBatches.length;
      await s.controller.toggleRecord(); // counts in one bar
      const { punchInSample } = s.controller.getSnapshot();
      vi.spyOn(s.audio, "heardSampleAt").mockReturnValue(punchInSample - 1_000);
      s.drag(s.gain, -20);
      expect(s.controller.getAutomationRides().size).toBe(0);
      await vi.advanceTimersByTimeAsync(3_000);
      vi.spyOn(s.audio, "heardSampleAt").mockReturnValue(punchInSample + 24_000);
      s.controller.updateParamDrag(s.gain, -21);
      expect(s.controller.getAutomationRides().size).toBe(armed ? 1 : 0);
      await s.controller.endParamDrag(s.gain);
      expect(s.sync.appliedBatches).toHaveLength(batches + 1);
      expect(s.lane(s.gain).length > 0).toBe(armed);
      s.controller.stopRecording();
      s.controller.dispose();
    }
  });

  it("gives the control back when the server refuses the pass", async () => {
    const s = await setup({ sync: { shouldRejectBatch: true } });
    s.mode("touch");
    s.play(0);
    await s.playTo(500);
    s.drag(s.gain, -20);
    await s.controller.endParamDrag(s.gain);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.audio.commands.at(-1)).toEqual({ kind: "clear_param_override", target: s.gain });
    expect(s.controller.getSnapshot().notice?.text).toBe("Edit rejected");
  });

  it("copies, cuts and pastes selected points at the playhead", async () => {
    const s = await setup();
    const target = { type: "track_gain" as const, value: s.trackId };
    for (const [tick, value] of [[0, -6], [960, -20], [1_920, -6]]) await s.controller.addAutomationPoint(target, tick, value);
    s.controller.selectAutomationPoints(s.lane(s.gain).slice(1).map((p) => p.id));
    expect(s.controller.copySelection()).toBe(true);
    s.controller.seekToSample(s.crdt.tickToSample(BAR * 2));
    const batches = s.sync.appliedBatches.length;
    s.controller.onTelemetrySample({ ...createTelemetryView(), transportSample: s.crdt.tickToSample(BAR * 2) });
    await s.controller.pasteAtPlayhead();
    expect(s.sync.appliedBatches).toHaveLength(batches + 1);
    expect([0, 480, 960].map((t) => s.valueAt(s.gain, BAR * 2 + t))).toEqual([-20, -13, -6]);
  });

  it("writes nothing for viewers", async () => {
    const s = await setup({ sync: { role: "viewer" } });
    s.mode("touch");
    s.controller.toggleAutomationArm();
    expect(s.controller.getSnapshot()).toMatchObject({ automationModeByTrack: {}, automationArmed: true });
    s.play(0);
    await s.playTo(500);
    expect(s.controller.beginParamDrag(s.gain)).toBe(false);
    s.controller.updateParamDrag(s.gain, -20);
    s.controller.moveParamByController(s.gain, -20);
    await s.controller.endParamDrag(s.gain);
    await s.controller.pasteAutomation(0);
    expect(s.controller.getAutomationRides().size).toBe(0);
    s.controller.togglePlayStop();
    expect(s.sync.appliedBatches).toHaveLength(0);
    expect(s.sync.livePreviewsSent).toHaveLength(0);
  });

  it("pastes one lane onto the lane in focus", async () => {
    const s = await setup();
    const { controller } = s;
    controller.showAutomationLane(s.gain);
    controller.showAutomationLane(s.pan);
    await controller.addAutomationPoint({ type: "track_gain", value: s.trackId }, 960, -12);
    controller.selectAutomationPoints(s.lane(s.gain).map((p) => p.id));
    controller.copySelection();
    controller.focusAutomationLane(`track_pan:${s.trackId}`);
    await controller.pasteAtPlayhead();
    expect(s.lane(s.pan).length).toBeGreaterThan(0);
    // Of a closed lane nobody sees that it has the focus.
    const before = s.lane(s.pan).length;
    controller.toggleAutomationLanes(s.trackId);
    controller.seekToSample(s.crdt.tickToSample(BAR));
    await controller.pasteAtPlayhead();
    expect(s.lane(s.pan)).toHaveLength(before);
    expect(s.lane(s.gain).some((p) => p.tick >= BAR)).toBe(true);
  });
});
