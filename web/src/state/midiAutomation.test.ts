import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_WRITES_PER_BATCH,
  PPQ,
  createTelemetryView,
  previewTargetKey,
  type PreviewTarget,
} from "../contracts";
import { createFaderTaper, createParamTaper } from "../ui/tapers";
import { evalAutomationAt } from "./automation";
import type { AutomationMode } from "./automationRecorder";
import { bootHarness, type HarnessOptions } from "./testHarness";

const BAR = PPQ * 4;
const SAMPLES_PER_MS = 48;

interface FakeMidiInput {
  id: string;
  name: string;
  state: "connected" | "disconnected";
  onmidimessage: ((e: { data: Uint8Array; timeStamp: number }) => void) | null;
}

function createFakeMidi() {
  const mkInput = (id: string, name: string): FakeMidiInput => ({
    id,
    name,
    state: "connected",
    onmidimessage: null,
  });
  const inputs = new Map<string, FakeMidiInput>([
    ["pad-1", mkInput("pad-1", "Controller 1")],
    ["keys-2", mkInput("keys-2", "Controller 2")],
  ]);
  const access = { inputs, onstatechange: null as (() => void) | null };
  const send = (id: string, bytes: readonly number[], timeStamp = performance.now()) => {
    const inp = inputs.get(id);
    if (!inp || inp.state !== "connected") return;
    inp.onmidimessage?.({ data: Uint8Array.from(bytes), timeStamp });
  };
  const disconnect = (id: string) => {
    const inp = inputs.get(id);
    if (!inp) return;
    inp.state = "disconnected";
    access.onstatechange?.();
  };
  return {
    access,
    inputs,
    send,
    disconnect,
    requestMidi: async () => access as unknown as MIDIAccess,
  };
}

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

async function setup(opts: HarnessOptions & { outputLatencyMs?: number } = {}) {
  const { outputLatencyMs = 0, ...harnessOpts } = opts;
  const midi = createFakeMidi();
  const storage = makeMemoryStorage();
  const h = await bootHarness({
    ...harnessOpts,
    controller: {
      requestMidi: midi.requestMidi,
      storage,
      ...harnessOpts.controller,
    },
  });
  await h.controller.noteInput.connectMidi();
  const { controller, crdt, audio } = h;
  const drumsId = h.track("Drums").id;

  let origin = { sample: 0, ms: performance.now() };
  vi.spyOn(audio, "heardSampleAt").mockImplementation(
    (ms) => origin.sample + (ms - outputLatencyMs - origin.ms) * SAMPLES_PER_MS,
  );

  const frame = () => {
    const { isPlaying, loopEnabled, loopStartSample: a, loopEndSample: b } = controller.getSnapshot();
    let sample = isPlaying ? Math.max(0, origin.sample + (performance.now() - origin.ms) * SAMPLES_PER_MS) : origin.sample;
    if (loopEnabled && origin.sample < b && sample >= b) sample = a + ((sample - b) % (b - a));
    controller.onTelemetrySample({ ...createTelemetryView(), isPlaying, transportSample: Math.round(sample) });
  };

  const play = (tick = 0) => {
    const startSample = crdt.tickToSample(tick);
    controller.seekToSample(startSample);
    origin = { sample: startSample, ms: performance.now() };
    controller.togglePlayStop();
  };

  const playTo = async (tick: number) => {
    const targetSample = crdt.tickToSample(tick);
    const until = origin.ms + (targetSample - origin.sample) / SAMPLES_PER_MS;
    while (performance.now() < until) {
      await vi.advanceTimersByTimeAsync(Math.min(16, Math.max(1, Math.ceil(until - performance.now()))));
      frame();
    }
  };

  const lane = (t: PreviewTarget) => controller.getAutomationIndex().lanesByKey.get(previewTargetKey(t)) ?? [];
  const valueAt = (t: PreviewTarget, tick: number) => evalAutomationAt(lane(t), crdt.tickToSample(tick));
  const mode = (trackId: string, m: AutomationMode) => controller.setAutomationMode(trackId, m);

  const addFilter = async (trackId = drumsId) => {
    await controller.addPlugin(trackId, "daw://builtin/filter");
    const plugin = Object.values(controller.getSnapshot().song.plugins).find(
      (p) => !p.deleted && p.track_id === trackId && p.plugin_uri === "daw://builtin/filter",
    )!;
    const desc = crdt.getBuiltinPlugins().find((d) => d.uri === "daw://builtin/filter")!;
    const cutoff = desc.params.find((p) => p.key === "cutoff_hz")!;
    const resonance = desc.params.find((p) => p.key === "resonance_pct")!;
    const filterMode = desc.params.find((p) => p.key === "mode")!;
    return {
      plugin,
      cutoff,
      resonance,
      filterMode,
      cutoffTarget: { kind: "plugin_param", pluginId: plugin.id, paramId: cutoff.param_id } as PreviewTarget,
      resonanceTarget: { kind: "plugin_param", pluginId: plugin.id, paramId: resonance.param_id } as PreviewTarget,
      modeTarget: { kind: "plugin_param", pluginId: plugin.id, paramId: filterMode.param_id } as PreviewTarget,
    };
  };

  /** Its high-pass is on in this song. */
  const getEq4 = (trackId = drumsId) => {
    const plugin = Object.values(controller.getSnapshot().song.plugins).find(
      (p) => !p.deleted && p.track_id === trackId && p.plugin_uri === "daw://builtin/eq4",
    )!;
    const desc = crdt.getBuiltinPlugins().find((d) => d.uri === "daw://builtin/eq4")!;
    const hpfOn = desc.params.find((p) => p.key === "hpf_enabled")!;
    const hpfFreq = desc.params.find((p) => p.key === "hpf_hz")!;
    return {
      plugin,
      hpfOn,
      hpfFreq,
      hpfOnTarget: { kind: "plugin_param", pluginId: plugin.id, paramId: hpfOn.param_id } as PreviewTarget,
      hpfFreqTarget: { kind: "plugin_param", pluginId: plugin.id, paramId: hpfFreq.param_id } as PreviewTarget,
    };
  };

  return {
    ...h,
    midi,
    storage,
    drumsId,
    gain: { kind: "track_gain", trackId: drumsId } as PreviewTarget,
    pan: { kind: "track_pan", trackId: drumsId } as PreviewTarget,
    frame,
    play,
    playTo,
    lane,
    valueAt,
    mode,
    addFilter,
    getEq4,
    setOrigin: (sample: number, ms = performance.now()) => {
      origin = { sample, ms };
    },
  };
}

describe("MIDI Controller Live Automation Recording (PRD 0021 Phase 2 / BEN-74)", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("timestamps MIDI CC & button events with outputLatency-compensated heardTickAt(e.timeStamp)", async () => {
    // 50 ms outputLatency at 120 BPM = 0.1 beats = 96 ticks earlier than raw transportSample.
    const outputLatencyMs = 50;
    const s = await setup({ outputLatencyMs });
    const eq = s.getEq4();

    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 74 },
      target: s.pan,
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 36 },
      target: eq.hpfOnTarget,
      mode: "toggle",
      minU: 0,
      maxU: 1,
      invert: false,
    });

    s.mode(s.drumsId, "touch");
    s.play(0);
    // Advance past CLOCK_SETTLE_MS (1000 ms = 2 beats = 1920 ticks at 120 BPM).
    await s.playTo(BAR);

    const eventTs = performance.now() - 25; // event captured 25 ms before delivery + 50 ms outputLatency = 75 ms earlier
    const expectedTick = Math.round(s.crdt.sampleToTick(Math.round(s.audio.heardSampleAt(eventTs))));
    expect(expectedTick).toBe(BAR - 144); // 75 ms at 120 BPM = 144 ticks

    s.midi.send("pad-1", [0xb0, 74, 127], eventTs); // pan -> +1.0
    s.midi.send("pad-1", [0x90, 36, 127], eventTs); // HPF -> 0
    s.controller.togglePlayStop();

    const panHit = s.lane(s.pan).find((p) => p.value > 0.99);
    const hpfHit = s.lane(eq.hpfOnTarget).find((p) => p.value === 0);
    expect(panHit?.tick).toBe(expectedTick);
    expect(hpfHit?.tick).toBe(expectedTick);
  });

  it("auto-releases continuous CC in Touch mode after 400 ms inactivity with 100 ms return ramp, per target", async () => {
    const s = await setup();
    const filter = await s.addFilter();
    const cutoffTaper = createParamTaper(filter.cutoff);

    await s.controller.addAutomationPoint({ type: "track_gain", value: s.drumsId }, 0, -6);
    const baseBatches = s.sync.appliedBatches.length;

    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 74 },
      target: s.gain,
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 71 },
      target: filter.cutoffTarget,
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: false,
    });

    s.mode(s.drumsId, "touch");
    s.play(0);
    await s.playTo(BAR);

    // Move BOTH Gain (CC 74) and Cutoff (CC 71) at Bar 1.
    s.midi.send("pad-1", [0xb0, 74, 20]); // low gain
    s.midi.send("pad-1", [0xb0, 71, 30]);
    expect(s.controller.getSnapshot().automationWritingKeys.size).toBe(2);

    // Keep moving ONLY Cutoff every 100 ms for 450 ms; Gain stays still -> Gain must auto-release at 400 ms!
    for (let step = 1; step <= 4; step += 1) {
      await vi.advanceTimersByTimeAsync(100);
      s.frame();
      s.midi.send("pad-1", [0xb0, 71, 30 + step * 20]);
    }
    // 400 ms elapsed since Gain's last CC: Gain auto-released while Cutoff is STILL writing!
    expect(s.sync.appliedBatches).toHaveLength(baseBatches + 1);
    expect(s.controller.getSnapshot().automationWritingKeys.has(previewTargetKey(s.gain))).toBe(false);
    expect(s.controller.getSnapshot().automationWritingKeys.has(previewTargetKey(filter.cutoffTarget))).toBe(true);

    // Verify 100 ms return ramp back to underlying -6 dB curve after Gain punch-out.
    const gainPts = s.lane(s.gain);
    const punchedVal = createFaderTaper("track").uToValue(20 / 127);
    const punchOutPt = gainPts.filter((p) => Math.abs(p.value - punchedVal) < 0.05).at(-1)!;
    const returnPt = gainPts.find((p) => p.tick > punchOutPt.tick)!;
    expect(returnPt.value).toBeCloseTo(-6, 1);
    expect(returnPt.tick - punchOutPt.tick).toBeCloseTo(192, -1); // 100 ms at 120 BPM = 192 ticks

    // Wait 400 ms of inactivity for Cutoff -> Cutoff auto-releases cleanly too.
    await vi.advanceTimersByTimeAsync(400);
    s.frame();
    expect(s.sync.appliedBatches).toHaveLength(baseBatches + 2);
    expect(s.controller.getSnapshot().automationWritingKeys.size).toBe(0);
    expect(s.lane(filter.cutoffTarget).some((p) => Math.abs(p.value - cutoffTaper.uToValue(110 / 127)) < 20)).toBe(true);
  });

  it("punches out Touch CC immediately on Stop, Seek, loop wrap (loopEnd), and MIDI device unplug", async () => {
    const s = await setup();
    const filter = await s.addFilter();
    const eq = s.getEq4();

    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 74 },
      target: s.gain,
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 45 },
      target: eq.hpfOnTarget,
      mode: "momentary",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    s.controller.midiMapper.addMapping({
      source: { inputId: "keys-2", channel: 1, kind: "cc", number: 71 },
      target: filter.cutoffTarget,
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: false,
    });

    s.mode(s.drumsId, "touch");

    // 1. Immediate punch-out on Stop (without waiting 400 ms, and no dangling timer/override!)
    s.play(0);
    await s.playTo(960);
    const batchesBefore = s.sync.appliedBatches.length;
    s.midi.send("pad-1", [0xb0, 74, 30]);
    expect(s.controller.getSnapshot().automationWritingKeys.size).toBe(1);
    s.controller.togglePlayStop();
    expect(s.sync.appliedBatches).toHaveLength(batchesBefore + 1);
    expect(s.controller.getSnapshot().automationWritingKeys.size).toBe(0);
    expect(s.controller.draggedParamValue(s.gain)).toBeNull();
    // Advancing 500 ms after Stop must NOT trigger a second dangling batch!
    await vi.advanceTimersByTimeAsync(500);
    expect(s.sync.appliedBatches).toHaveLength(batchesBefore + 1);

    // 2. Immediate punch-out on Seek (no ghost ride punched in at new seek position!)
    await s.controller.undo();
    s.play(0);
    await s.playTo(960);
    const beforeSeek = s.sync.appliedBatches.length;
    s.midi.send("pad-1", [0xb0, 74, 40]);
    await s.playTo(1_440);
    const seekSample = s.crdt.tickToSample(BAR * 3);
    s.controller.seekToSample(seekSample);
    s.setOrigin(seekSample);
    expect(s.sync.appliedBatches).toHaveLength(beforeSeek + 1);
    expect(s.controller.getAutomationRides().size).toBe(0);
    // Keep playing after Seek without touching the knob -> NO ghost ride at BAR * 3!
    await s.playTo(BAR * 3 + 960);
    expect(s.controller.getAutomationRides().size).toBe(0);
    expect(s.valueAt(s.gain, BAR * 3 + 400)).toBeCloseTo(s.track("Drums").gain_db, 2);
    s.controller.togglePlayStop();

    // 3. Immediate punch-out on loop wrap (loopEnd) with NO ghost overwrite at loopStart!
    await s.controller.undo();
    s.controller.setLoopRange(s.crdt.tickToSample(BAR), s.crdt.tickToSample(BAR * 2), true);
    s.play(BAR);
    await s.playTo(BAR + 3_400); // ~200 ms before loopEnd (BAR * 2)
    const beforeWrap = s.sync.appliedBatches.length;
    s.midi.send("pad-1", [0xb0, 74, 25]);
    expect(s.controller.getAutomationRides().size).toBe(1);
    // Cross loopEnd while still inside the 400 ms CC timer window!
    await s.playTo(BAR * 2 + 400);
    expect(s.sync.appliedBatches).toHaveLength(beforeWrap + 1);
    expect(s.controller.getAutomationRides().size).toBe(0);
    // Beginning of loop (BAR + 100) must still be untouched static gain (no ghost Pass 1!).
    expect(s.valueAt(s.gain, BAR + 100)).toBeCloseTo(s.track("Drums").gain_db, 2);
    // End of loop (BAR * 2 - 1) has the recorded CC value!
    expect(s.valueAt(s.gain, BAR * 2 - 1)).toBeCloseTo(createFaderTaper("track").uToValue(25 / 127), 1);
    s.controller.togglePlayStop();
    s.controller.setLoopRange(s.crdt.tickToSample(BAR), s.crdt.tickToSample(BAR * 2), false);

    // 4. Immediate punch-out on MIDI device unplug (onMidiDevicesDisconnected):
    //    pad-1 (CC 74 + Momentary Note 45) unplugs -> commits BOTH pad-1 lanes in 1 atomic batch,
    //    while keys-2 (CC 71) stays uninterrupted!
    await s.controller.undo();
    s.play(0);
    await s.playTo(BAR);
    const beforeUnplug = s.sync.appliedBatches.length;
    s.midi.send("pad-1", [0xb0, 74, 50]);
    s.midi.send("pad-1", [0x90, 45, 127]); // Momentary press on pad-1
    s.midi.send("keys-2", [0xb0, 71, 90]); // CC on keys-2
    expect(s.controller.getAutomationRides().size).toBe(3);

    await s.playTo(BAR + 480);
    s.midi.disconnect("pad-1");

    // pad-1's CC + Momentary finalized together in 1 atomic batch; keys-2 is still active!
    expect(s.sync.appliedBatches).toHaveLength(beforeUnplug + 1);
    expect(s.lane(s.gain).length).toBeGreaterThan(0);
    expect(s.lane(eq.hpfOnTarget).some((p) => p.value === 1 && p.curve === "step")).toBe(true);
    expect(s.controller.getAutomationRides().has(previewTargetKey(filter.cutoffTarget))).toBe(true);
    expect(s.controller.getAutomationRides().size).toBe(1);

    s.controller.togglePlayStop();
  });

  it("holds last CC & button values in Latch mode until Stop, Seek, or loop wrap without premature release", async () => {
    const s = await setup();
    const eq = s.getEq4();

    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 74 },
      target: s.gain,
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 36 },
      target: eq.hpfOnTarget,
      mode: "toggle",
      minU: 0,
      maxU: 1,
      invert: false,
    });

    s.mode(s.drumsId, "latch");

    // 1. Hold past 400 ms silence until Stop
    s.play(0);
    await s.playTo(960);
    const baseBatches = s.sync.appliedBatches.length;
    s.midi.send("pad-1", [0xb0, 74, 32]);
    s.midi.send("pad-1", [0x90, 36, 127]);
    const expectedGain = createFaderTaper("track").uToValue(32 / 127);

    // Advance 2 full beats (1000 ms > 400 ms CC timeout!) -> must STILL be latched with 0 commits!
    await s.playTo(960 + 2 * PPQ);
    expect(s.sync.appliedBatches).toHaveLength(baseBatches);
    expect(s.controller.getAutomationRides().size).toBe(2);
    expect(s.controller.liveParamValue(s.gain)).toBeCloseTo(expectedGain, 3);
    expect(s.controller.liveParamValue(eq.hpfOnTarget)).toBe(0);

    s.controller.togglePlayStop();
    expect(s.sync.appliedBatches).toHaveLength(baseBatches + 1);
    expect(s.valueAt(s.gain, 960 + 1_800)).toBeCloseTo(expectedGain, 1);
    expect(s.valueAt(eq.hpfOnTarget, 960 + 1_800)).toBe(0);

    // 2. Latch commits cleanly on Seek
    await s.controller.undo();
    s.play(0);
    await s.playTo(960);
    const beforeSeek = s.sync.appliedBatches.length;
    s.midi.send("pad-1", [0xb0, 74, 48]);
    await s.playTo(960 + PPQ * 2);
    s.controller.seekToSample(s.crdt.tickToSample(BAR * 4));
    expect(s.sync.appliedBatches).toHaveLength(beforeSeek + 1);
    expect(s.controller.getAutomationRides().size).toBe(0);
    s.controller.togglePlayStop();

    // 3. Latch commits cleanly on loop wrap (loopEnd) even if CC arrived < 400 ms before wrap
    await s.controller.undo();
    s.controller.setLoopRange(s.crdt.tickToSample(BAR), s.crdt.tickToSample(BAR * 2), true);
    s.play(BAR);
    await s.playTo(BAR + 3_500);
    const beforeWrap = s.sync.appliedBatches.length;
    s.midi.send("pad-1", [0xb0, 74, 60]);
    await s.playTo(BAR * 2 + 200);
    expect(s.sync.appliedBatches).toHaveLength(beforeWrap + 1);
    expect(s.controller.getAutomationRides().size).toBe(0);
    expect(s.valueAt(s.gain, BAR * 2 - 1)).toBeCloseTo(createFaderTaper("track").uToValue(60 / 127), 1);
    expect(s.valueAt(s.gain, BAR + 100)).toBeCloseTo(s.track("Drums").gain_db, 2);
    s.controller.togglePlayStop();
  });

  it("writes crisp step curves for Toggle, Cycle, Jump, and Momentary buttons on continuous & bool params (immediate release on Momentary+Touch)", async () => {
    const s = await setup();
    const filter = await s.addFilter();
    const eq = s.getEq4();

    // Toggle button mapped to CONTINUOUS Track Gain [0.25..0.75]
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 36 },
      target: s.gain,
      mode: "toggle",
      minU: 0.25,
      maxU: 0.75,
      invert: false,
    });
    // Momentary button mapped to CONTINUOUS Track Pan [0.5..1.0]
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 37 },
      target: s.pan,
      mode: "momentary",
      minU: 0.5,
      maxU: 1.0,
      invert: false,
    });
    // Momentary button mapped to BOOL EQ4 HPF
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 38 },
      target: eq.hpfOnTarget,
      mode: "momentary",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    // Cycle button mapped to ENUM Filter Mode
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 39 },
      target: filter.modeTarget,
      mode: "cycle",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    // Jump button mapped to CONTINUOUS Filter Cutoff (maxU = 0.8)
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 40 },
      target: filter.cutoffTarget,
      mode: "jump",
      minU: 0.1,
      maxU: 0.8,
      invert: false,
    });

    s.mode(s.drumsId, "touch");
    s.play(0);
    await s.playTo(BAR);

    // 1. Momentary + Touch on CONTINUOUS Track Pan: press punches in immediately, release punches out IMMEDIATELY (no 400 ms delay!)
    const beforeMom = s.sync.appliedBatches.length;
    s.midi.send("pad-1", [0x90, 37, 127]); // pan -> +1.0
    expect(s.controller.getAutomationRides().has(previewTargetKey(s.pan))).toBe(true);
    await s.playTo(BAR + 480);
    s.midi.send("pad-1", [0x80, 37, 0]); // release!
    // Must commit IMMEDIATELY without advancing 400 ms!
    expect(s.sync.appliedBatches).toHaveLength(beforeMom + 1);
    expect(s.controller.getAutomationRides().has(previewTargetKey(s.pan))).toBe(false);
    // Crisp step points (no smeared linear ramp between press and release or return!)
    const panPts = s.lane(s.pan);
    const pressedPan = panPts.find((p) => p.value === 1)!;
    expect(pressedPan.curve).toBe("step");
    const panReturn = panPts.find((p) => p.tick > pressedPan.tick)!;
    expect(panReturn.tick).toBe(BAR + 480 + 1); // crisp 1-tick return, NOT 192-tick 100 ms ramp!
    expect(s.valueAt(s.pan, BAR - 1)).toBeCloseTo(0, 4);
    expect(s.valueAt(s.pan, BAR + 200)).toBeCloseTo(1, 4);
    expect(s.valueAt(s.pan, BAR + 481)).toBeCloseTo(0, 4);

    // 2. Momentary + Touch on BOOL EQ4 HPF: immediate punch-in and punch-out
    const beforeHpf = s.sync.appliedBatches.length;
    s.midi.send("pad-1", [0x90, 38, 127]);
    await s.playTo(BAR + 960);
    s.midi.send("pad-1", [0x80, 38, 0]);
    expect(s.sync.appliedBatches).toHaveLength(beforeHpf + 1);
    expect(s.lane(eq.hpfOnTarget).every((p) => p.curve === "step")).toBe(true);

    // 3. Toggle (continuous Gain), Cycle (enum Filter Mode), Jump (continuous Filter Cutoff)
    s.midi.send("pad-1", [0x90, 36, 127]); // Toggle Gain low
    s.midi.send("pad-1", [0x90, 39, 127]); // Cycle Filter Mode -> 1
    s.midi.send("pad-1", [0x90, 40, 127]); // Jump Cutoff -> u=0.8
    await s.playTo(BAR + 1_920);
    s.midi.send("pad-1", [0x90, 36, 127]); // Toggle Gain high
    s.midi.send("pad-1", [0x90, 39, 127]); // Cycle Filter Mode -> 2
    await s.playTo(BAR + 2_400);
    s.controller.togglePlayStop();

    // Verify ALL button-written points on continuous & enum targets have curve === "step"!
    const gainWritten = s.lane(s.gain).slice(0, -1); // anchor + toggled points
    expect(gainWritten.length).toBeGreaterThanOrEqual(3);
    expect(gainWritten.every((p) => p.curve === "step")).toBe(true);

    const modePts = s.lane(filter.modeTarget);
    expect(modePts.every((p) => p.curve === "step")).toBe(true);
    expect(modePts.map((p) => p.value)).toContain(1);
    expect(modePts.map((p) => p.value)).toContain(2);

    const cutoffWritten = s.lane(filter.cutoffTarget).slice(0, -1);
    expect(cutoffWritten.every((p) => p.curve === "step")).toBe(true);
  });

  it("captures simultaneous 2-knob CC sweep + button toggle in 1 atomic ChangeBatch and undoes in 1 Cmd+Z", async () => {
    const s = await setup();
    const filter = await s.addFilter();
    const eq = s.getEq4();

    // Knob 1: CC 74 -> Filter Cutoff
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 74 },
      target: filter.cutoffTarget,
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    // Knob 2: CC 71 -> Filter Resonance
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 71 },
      target: filter.resonanceTarget,
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    // Button: Note 36 -> EQ4 HPF Toggle
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 36 },
      target: eq.hpfOnTarget,
      mode: "toggle",
      minU: 0,
      maxU: 1,
      invert: false,
    });

    s.mode(s.drumsId, "latch");
    s.play(0);
    await s.playTo(BAR);
    const batchesBefore = s.sync.appliedBatches.length;

    // Sweep BOTH knobs simultaneously over 2 bars + toggle HPF button halfway through!
    for (let i = 0; i <= 32; i += 1) {
      const tick = BAR + i * 240;
      await s.playTo(tick);
      const cc74 = Math.round(10 + (110 * i) / 32);
      const cc71 = Math.round(115 - (95 * i) / 32);
      s.midi.send("pad-1", [0xb0, 74, cc74]);
      s.midi.send("pad-1", [0xb0, 71, cc71]);
      if (i === 16) s.midi.send("pad-1", [0x90, 36, 127]);
    }
    expect(s.sync.appliedBatches).toHaveLength(batchesBefore);
    expect(s.controller.getSnapshot().automationWritingKeys.size).toBe(3);

    // Stop commits ALL 3 lanes in 1 atomic ChangeBatch!
    s.controller.togglePlayStop();
    expect(s.sync.appliedBatches).toHaveLength(batchesBefore + 1);
    const batch = s.sync.appliedBatches.at(-1)!;
    expect(batch.writes.length).toBeLessThanOrEqual(MAX_WRITES_PER_BATCH);

    expect(s.lane(filter.cutoffTarget).length).toBeGreaterThan(2);
    expect(s.lane(filter.resonanceTarget).length).toBeGreaterThan(2);
    const buttonTick = BAR + 16 * 240;
    expect(s.lane(eq.hpfOnTarget).map((p) => [p.value, p.curve])).toEqual([[1, "step"], [0, "step"], [1, "step"]]);
    expect(Math.abs(s.lane(eq.hpfOnTarget)[1].tick - buttonTick)).toBeLessThanOrEqual(2);
    const curves = () =>
      [filter.cutoffTarget, filter.resonanceTarget, eq.hpfOnTarget].map((t) =>
        s.lane(t).map(({ tick, value, curve }) => [tick, value, curve]),
      );
    const recorded = curves();

    // Single Cmd+Z undoes ALL 3 lanes atomically!
    await s.controller.undo();
    expect(s.lane(filter.cutoffTarget)).toHaveLength(0);
    expect(s.lane(filter.resonanceTarget)).toHaveLength(0);
    expect(s.lane(eq.hpfOnTarget)).toHaveLength(0);

    // Single Cmd+Shift+Z redoes ALL 3 lanes cleanly!
    await s.controller.redo();
    expect(curves()).toEqual(recorded);
  });

  it("coalesces macro 1-CC-to-2-targets and near-simultaneous 2-knob Touch auto-releases into 1 atomic ChangeBatch", async () => {
    const s = await setup();
    const filter = await s.addFilter();

    // Macro CC 74 drives BOTH Filter Cutoff AND Track Gain (inverted)
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 74 },
      target: filter.cutoffTarget,
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 74 },
      target: s.gain,
      mode: "absolute",
      minU: 0.2,
      maxU: 0.8,
      invert: true,
    });
    // Independent Knob 2 (CC 71) -> Filter Resonance, arriving 15 ms after CC 74
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 71 },
      target: filter.resonanceTarget,
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: false,
    });

    s.mode(s.drumsId, "touch");
    s.play(0);
    await s.playTo(BAR);
    const batchesBefore = s.sync.appliedBatches.length;

    for (let step = 0; step < 8; step += 1) {
      s.midi.send("pad-1", [0xb0, 74, 20 + step * 14]);
      await vi.advanceTimersByTimeAsync(15);
      s.frame();
      s.midi.send("pad-1", [0xb0, 71, 110 - step * 10]);
      await vi.advanceTimersByTimeAsync(35);
      s.frame();
    }
    expect(s.sync.appliedBatches).toHaveLength(batchesBefore);

    // Wait 420 ms for coalesced Touch auto-release -> ALL 3 lanes commit in 1 atomic ChangeBatch!
    await vi.advanceTimersByTimeAsync(420);
    s.frame();
    expect(s.sync.appliedBatches).toHaveLength(batchesBefore + 1);
    expect(s.lane(filter.cutoffTarget).length).toBeGreaterThan(2);
    expect(s.lane(s.gain).length).toBeGreaterThan(2);
    expect(s.lane(filter.resonanceTarget).length).toBeGreaterThan(2);

    await s.controller.undo();
    expect(s.lane(filter.cutoffTarget)).toHaveLength(0);
    expect(s.lane(s.gain)).toHaveLength(0);
    expect(s.lane(filter.resonanceTarget)).toHaveLength(0);
  });

  it("thins a 500 msg/s high-rate CC flood over 8 bars cleanly to <= 80 points within CRDT batch limits", async () => {
    const s = await setup();
    const filter = await s.addFilter();
    const cutoffTaper = createParamTaper(filter.cutoff);

    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 74 },
      target: filter.cutoffTarget,
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: false,
    });

    s.mode(s.drumsId, "touch");
    s.play(0);
    await s.playTo(BAR);
    const batchesBefore = s.sync.appliedBatches.length;

    // 8 bars at 120 BPM = 16 seconds; 500 msg/s = 8,000 MIDI CC messages (1 message every 2 ms).
    const startMs = performance.now();
    const totalMessages = 8_000;
    const expectedSamples: Array<{ tick: number; u: number }> = [];
    for (let i = 0; i < totalMessages; i += 1) {
      const ts = startMs + i * 2;
      const ccVal = Math.round(63.5 + 50 * Math.sin((i / totalMessages) * 4 * Math.PI));
      s.midi.send("pad-1", [0xb0, 74, ccVal], ts);
      if (i % 100 === 0) {
        const tick = Math.round(s.crdt.sampleToTick(Math.round(s.audio.heardSampleAt(ts))));
        expectedSamples.push({ tick, u: ccVal / 127 });
      }
    }
    await vi.advanceTimersByTimeAsync(totalMessages * 2);
    s.frame();
    s.controller.togglePlayStop();

    expect(s.sync.appliedBatches).toHaveLength(batchesBefore + 1);
    const batch = s.sync.appliedBatches.at(-1)!;
    expect(batch.writes.length).toBeLessThanOrEqual(MAX_WRITES_PER_BATCH);

    const pts = s.lane(filter.cutoffTarget);
    expect(pts.length).toBeGreaterThan(8);
    expect(pts.length).toBeLessThanOrEqual(80);

    // Verify perceptual sweep accuracy across the 8-bar curve
    for (const { tick, u } of expectedSamples) {
      const actual = s.valueAt(filter.cutoffTarget, tick)!;
      expect(Math.abs(cutoffTaper.valueToU(actual) - u)).toBeLessThan(0.02);
    }
  });

  it("records MIDI CC automation on Read tracks during Transport Record when Global Automation Arm is on (and toggles via mapped automation_arm)", async () => {
    const s = await setup();
    await s.controller.addTrack("synth");
    const synthId = s.controller.getSnapshot().selectedTrackId!;
    const synthGain: PreviewTarget = { kind: "track_gain", trackId: synthId };

    // Map CC 74 -> Synth Gain and Note 44 -> Global Automation Arm
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 74 },
      target: synthGain,
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 44 },
      target: { kind: "automation_arm" },
      mode: "toggle",
      minU: 0,
      maxU: 1,
      invert: false,
    });

    // Track is in default Read mode; Automation Arm is ON by default.
    expect(s.controller.getSnapshot().automationArmed).toBe(true);
    expect(s.controller.getSnapshot().automationModeByTrack[synthId] ?? "read").toBe("read");

    s.controller.setCountInBars(0);
    await s.controller.toggleArmTrack(synthId);
    s.setOrigin(0);
    await s.controller.toggleRecord();
    await s.playTo(960);

    s.midi.send("pad-1", [0xb0, 74, 30]);
    await s.playTo(1_600);
    s.midi.send("pad-1", [0xb0, 74, 100]);
    expect(s.controller.getAutomationRides().has(previewTargetKey(synthGain))).toBe(true);
    s.controller.stopRecording();
    expect(s.lane(synthGain).length).toBeGreaterThan(2);

    // Toggle Global Automation Arm OFF via mapped MIDI Note 44 -> recording no longer writes automation on Read track!
    await s.controller.undo();
    expect(s.lane(synthGain)).toHaveLength(0);
    s.midi.send("pad-1", [0x90, 44, 127]);
    expect(s.controller.getSnapshot().automationArmed).toBe(false);

    s.setOrigin(0);
    await s.controller.toggleRecord();
    await s.playTo(960);
    s.midi.send("pad-1", [0xb0, 74, 40]);
    expect(s.controller.getAutomationRides().size).toBe(0);
    s.controller.stopRecording();
    expect(s.lane(synthGain)).toHaveLength(0);
  });

  it("drives CommandParamSAB, 60 Hz UI readback, and LivePreview while non-automatable targets perform without AutomationPoints", async () => {
    const s = await setup();
    const eq = s.getEq4();

    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 74 },
      target: s.gain,
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 40 },
      target: { kind: "track_mute", trackId: s.drumsId },
      mode: "toggle",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 41 },
      target: { kind: "track_solo", trackId: s.drumsId },
      mode: "toggle",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 42 },
      target: { kind: "plugin_bypass", pluginId: eq.plugin.id },
      mode: "toggle",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 43 },
      target: { kind: "transport_loop" },
      mode: "toggle",
      minU: 0,
      maxU: 1,
      invert: false,
    });

    const uiValues: number[] = [];
    s.controller.subscribePreviewTarget(s.gain, (v) => uiValues.push(v));

    s.mode(s.drumsId, "touch");
    s.play(0);
    await s.playTo(960);
    s.audio.commands.length = 0;
    s.sync.livePreviewsSent.length = 0;

    // Automatable CC drives audio engine override + UI preview + LivePreview
    s.midi.send("pad-1", [0xb0, 74, 80]);
    const expectedGain = createFaderTaper("track").uToValue(80 / 127);
    expect(s.audio.commands).toContainEqual({ kind: "set_track_gain", trackId: s.drumsId, gainDb: expectedGain });
    expect(uiValues.at(-1)).toBeCloseTo(expectedGain, 4);
    expect(s.sync.livePreviewsSent.at(-1)).toEqual({ target: s.gain, value: expectedGain });

    // Non-automatable targets (Mute, Solo, Bypass, Loop) act live without creating any AutomationPoints
    s.midi.send("pad-1", [0x90, 40, 127]);
    s.midi.send("pad-1", [0x90, 41, 127]);
    s.midi.send("pad-1", [0x90, 42, 127]);
    s.midi.send("pad-1", [0x90, 43, 127]);
    await vi.advanceTimersByTimeAsync(0);

    const snap = s.controller.getSnapshot();
    expect(snap.song.tracks[s.drumsId].mute).toBe(true);
    expect(snap.song.tracks[s.drumsId].solo).toBe(true);
    expect(snap.song.plugins[eq.plugin.id].bypass).toBe(true);
    expect(snap.loopEnabled).toBe(true);

    s.controller.togglePlayStop();
    // Only the Gain automation lane has points; zero automation points for Mute/Solo/Bypass/Loop
    expect([...s.controller.getAutomationIndex().lanesByKey.keys()]).toEqual([previewTargetKey(s.gain)]);
  });

  const mapTo = (s: Awaited<ReturnType<typeof setup>>, kind: "cc" | "note", number: number, target: PreviewTarget) =>
    s.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind, number },
      target,
      mode: kind === "cc" ? "absolute" : "toggle",
      minU: 0.25,
      maxU: 0.75,
      invert: false,
    });

  it("keeps a knob on a Read track when the loop wraps under a ride on another one", async () => {
    const s = await setup();
    const bass = s.track("Bass").id;
    const bassGain: PreviewTarget = { kind: "track_gain", trackId: bass };
    mapTo(s, "cc", 74, s.gain);
    mapTo(s, "cc", 71, bassGain);
    s.mode(s.drumsId, "touch");
    s.controller.setLoopRange(s.crdt.tickToSample(BAR), s.crdt.tickToSample(BAR * 2), true);
    s.play(BAR);
    await s.playTo(BAR * 2 - 200);
    s.midi.send("pad-1", [0xb0, 74, 25]);
    s.midi.send("pad-1", [0xb0, 71, 127]);
    await s.playTo(BAR * 2 + 1_200);
    expect(s.track("Bass").gain_db).toBeCloseTo(createFaderTaper("track").uToValue(0.75), 5);
    s.controller.togglePlayStop();
  });

  it("ends a knob at the loop end when Stop or the 400 ms come before a frame has seen the wrap", async () => {
    for (const stop of [true, false]) {
      const s = await setup();
      mapTo(s, "cc", 74, s.gain);
      s.mode(s.drumsId, "touch");
      s.controller.setLoopRange(s.crdt.tickToSample(BAR), s.crdt.tickToSample(BAR * 2), true);
      s.play(BAR);
      await s.playTo(BAR * 2 - 300);
      s.midi.send("pad-1", [0xb0, 74, 0]);
      await vi.advanceTimersByTimeAsync(stop ? 200 : 460); // no frames
      s.controller.togglePlayStop();
      expect(s.lane(s.gain).length).toBeGreaterThan(0);
      expect(s.valueAt(s.gain, BAR * 2 - 1)).toBeCloseTo(createFaderTaper("track").uToValue(0.25), 4);
      expect(s.valueAt(s.gain, BAR + 20)).toBe(s.track("Drums").gain_db);
      s.controller.dispose();
    }
  });

  it("lets a pointer win over a button on the same control", async () => {
    const s = await setup();
    mapTo(s, "note", 36, s.pan);
    const id = s.controller.midiMapper.getMappings()[0].id;
    for (const mode of ["toggle", "momentary"] as const) {
      s.controller.midiMapper.updateMapping(id, { mode });
      s.controller.beginParamDrag(s.pan);
      s.controller.updateParamDrag(s.pan, 0.1);
      s.midi.send("pad-1", [0x90, 36, 127]);
      s.midi.send("pad-1", [0x80, 36, 0]);
      expect(s.controller.draggedParamValue(s.pan)).toBe(0.1);
      s.controller.updateParamDrag(s.pan, 0.2);
      await s.controller.endParamDrag(s.pan);
      expect(s.track("Drums").pan).toBeCloseTo(0.2, 5);
    }
  });

  it("does not smear a button into the sweep of a knob on the same lane", async () => {
    const s = await setup();
    const taper = createFaderTaper("track");
    mapTo(s, "cc", 74, s.gain);
    mapTo(s, "note", 36, s.gain);
    s.mode(s.drumsId, "latch");
    s.play(0);
    await s.playTo(BAR);
    for (let i = 0; i <= 20; i += 1) {
      s.midi.send("pad-1", [0xb0, 74, 60 + i]);
      await vi.advanceTimersByTimeAsync(20);
      s.frame();
    }
    const swept = s.controller.liveParamValue(s.gain)!;
    await s.playTo(BAR * 2);
    s.midi.send("pad-1", [0x90, 36, 127]);
    const flipped = s.controller.liveParamValue(s.gain)!;
    expect(flipped).not.toBeCloseTo(swept, 0);
    await s.playTo(BAR * 2 + 960);
    s.controller.togglePlayStop();
    const button = s.lane(s.gain).find((p) => Math.abs(p.value - flipped) < 1e-6)!;
    expect(button.tick).toBeGreaterThanOrEqual(BAR * 2);
    // It holds up to the button, and after it, and is back at once.
    for (const tick of [BAR + 1_000, button.tick - 1]) expect(s.valueAt(s.gain, tick)).toBeCloseTo(swept, 4);
    expect(s.valueAt(s.gain, button.tick + 900)).toBeCloseTo(flipped, 4);
    expect(s.lane(s.gain).at(-1)!.value).toBeCloseTo(s.track("Drums").gain_db, 4);
    // The knob still draws lines, not stairs.
    expect(taper.valueToU(s.valueAt(s.gain, BAR + 384)!)).toBeCloseTo(taper.valueToU(swept) - (0.5 * 10) / 127, 2);
  });

  it("releases an unplugged button in Latch as its last step, and leaves no timer behind", async () => {
    const s = await setup();
    mapTo(s, "note", 36, s.pan);
    s.controller.midiMapper.updateMapping(s.controller.midiMapper.getMappings()[0].id, { mode: "momentary" });
    mapTo(s, "cc", 74, s.gain);
    s.mode(s.drumsId, "latch");
    s.play(0);
    await s.playTo(BAR);
    s.midi.send("pad-1", [0x90, 36, 127]);
    s.midi.send("pad-1", [0xb0, 74, 20]);
    await s.playTo(BAR + 480);
    s.midi.disconnect("pad-1");
    expect(s.controller.liveParamValue(s.pan)).toBeCloseTo(-0.5, 5);
    const before = s.sync.appliedBatches.length;
    s.controller.togglePlayStop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(s.sync.appliedBatches).toHaveLength(before + 1);
    s.controller.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps Viewer (Listener) role strictly read-only during playback", async () => {
    const storage = makeMemoryStorage();
    const editor = await setup();
    editor.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 74 },
      target: editor.gain,
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    const exported = editor.controller.exportMidiMappingsJson();
    storage.setItem("garageblood:midi-map:v1:song-1", exported);

    const viewer = await setup({
      sync: { role: "viewer" },
      controller: { storage },
      song: editor.crdt.getSongState(),
    });
    viewer.mode(viewer.drumsId, "touch");
    viewer.play(0);
    await viewer.playTo(960);
    viewer.audio.commands.length = 0;
    viewer.sync.livePreviewsSent.length = 0;

    viewer.midi.send("pad-1", [0xb0, 74, 20]);
    viewer.midi.send("pad-1", [0xb0, 74, 110]);
    await vi.advanceTimersByTimeAsync(500);
    viewer.controller.togglePlayStop();

    expect(viewer.controller.getAutomationRides().size).toBe(0);
    expect(viewer.sync.appliedBatches).toHaveLength(0);
    expect(viewer.sync.livePreviewsSent).toHaveLength(0);
    expect(viewer.audio.commands.filter((c) => c.kind === "set_track_gain")).toHaveLength(0);
    expect(viewer.lane(viewer.gain)).toHaveLength(0);
  });
});
