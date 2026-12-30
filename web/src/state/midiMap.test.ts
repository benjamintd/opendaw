import { afterEach, describe, expect, it, vi } from "vitest";
import { pluginParamKey, type AudioCommand } from "../contracts";
import { createFaderTaper, createParamTaper } from "../ui/tapers";
import { parseMidiMessage } from "./midi";
import {
  LocalMidiMapStore,
  parseMidiMapJson,
  type MidiMappedParamEvent,
  type MidiMapTarget,
} from "./midiMap";
import { TEST_SESSION, bootHarness, createHarness, type HarnessOptions } from "./testHarness";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fakeMidi() {
  const input = (id: string, name = `Controller ${id}`) => ({
    id,
    name,
    state: "connected",
    onmidimessage: null as ((e: { data: Uint8Array; timeStamp: number }) => void) | null,
  });
  const inputs = new Map([
    ["pad-1", input("pad-1", "Launchpad")],
    ["keys-2", input("keys-2", "Keyboard")],
  ]);
  const access = { inputs, onstatechange: null as (() => void) | null };
  const send = (id: string, ...data: number[]) =>
    inputs.get(id)!.onmidimessage?.({ data: Uint8Array.from(data), timeStamp: performance.now() });
  return { access, inputs, send, requestMidi: async () => access as unknown as MIDIAccess };
}

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

const liveNotes = (commands: readonly AudioCommand[]) =>
  commands.flatMap((c) => (c.kind === "live_note" ? [[c.pitch, c.velocity]] : []));

async function setupMidiHarness(opts: HarnessOptions = {}) {
  const midi = fakeMidi();
  const storage = makeMemoryStorage();
  const h = await bootHarness({
    ...opts,
    controller: {
      requestMidi: midi.requestMidi,
      storage,
      ...opts.controller,
    },
  });
  await h.controller.noteInput.connectMidi();
  return { ...h, midi, storage };
}

describe("parseMidiMessage (PRD 0021 §2.1)", () => {
  it("parses all MIDI CCs 0..119 including CC 64 sustain", () => {
    expect(parseMidiMessage([0xb0, 0, 0])).toEqual({ kind: "cc", channel: 1, controller: 0, value: 0 });
    expect(parseMidiMessage([0xb0, 1, 64])).toEqual({ kind: "cc", channel: 1, controller: 1, value: 64 });
    expect(parseMidiMessage([0xb0, 64, 127])).toEqual({ kind: "cc", channel: 1, controller: 64, value: 127 });
    expect(parseMidiMessage([0xb0, 74, 100])).toEqual({ kind: "cc", channel: 1, controller: 74, value: 100 });
    expect(parseMidiMessage([0xbf, 119, 127])).toEqual({ kind: "cc", channel: 16, controller: 119, value: 127 });
  });

  it("parses 14-bit Pitch Bend (-8192..+8191)", () => {
    expect(parseMidiMessage([0xe0, 0x00, 0x00])).toEqual({ kind: "pitch_bend", channel: 1, value: -8192 });
    expect(parseMidiMessage([0xe0, 0x00, 0x40])).toEqual({ kind: "pitch_bend", channel: 1, value: 0 });
    expect(parseMidiMessage([0xe3, 0x7f, 0x7f])).toEqual({ kind: "pitch_bend", channel: 4, value: 8191 });
  });

  it("parses Note On, Note Off, velocity-0 Note Off, and All Sound/Notes Off", () => {
    expect(parseMidiMessage([0x90, 36, 110])).toEqual({ kind: "on", channel: 1, pitch: 36, velocity: 110 });
    expect(parseMidiMessage([0x90, 36, 0])).toEqual({ kind: "off", channel: 1, pitch: 36 });
    expect(parseMidiMessage([0x82, 60, 64])).toEqual({ kind: "off", channel: 3, pitch: 60 });
    expect(parseMidiMessage([0xb0, 120, 0])).toEqual({ kind: "all_off", channel: 1 });
    expect(parseMidiMessage([0xb5, 123, 0])).toEqual({ kind: "all_off", channel: 6 });
    expect(parseMidiMessage([0xb0, 121, 0])).toBeNull();
    expect(parseMidiMessage([0xf8])).toBeNull();
  });
});

describe("MidiMapper routing precedence", () => {
  it("consumes mapped notes BEFORE NoteInput while letting unmapped notes and CC 64 pass through", async () => {
    const h = await setupMidiHarness();
    await h.controller.addTrack("synth");
    const synthId = h.controller.getSnapshot().selectedTrackId!;

    // Map pad-1 Ch1 Note 36 -> Mute on synth track
    h.controller.startMidiLearn({ kind: "track_mute", trackId: synthId });
    h.midi.send("pad-1", 0x90, 36, 127);
    h.midi.send("pad-1", 0x80, 36, 0);
    expect(h.controller.getSnapshot().midiMappings).toHaveLength(1);
    expect(liveNotes(h.audio.commands)).toEqual([]);

    // Pressing mapped Note 36 toggles mute and NEVER triggers a synth note.
    h.midi.send("pad-1", 0x90, 36, 100);
    h.midi.send("pad-1", 0x80, 36, 0);
    await vi.waitFor(() => expect(h.controller.getSnapshot().song.tracks[synthId].mute).toBe(true));
    expect(liveNotes(h.audio.commands)).toEqual([]);

    // Unmapped Note 60 + unmapped CC 64 sustain still pass through to NoteInput unchanged.
    h.midi.send("keys-2", 0xb0, 64, 127); // sustain down
    h.midi.send("keys-2", 0x90, 60, 90);
    h.midi.send("keys-2", 0x80, 60, 0);
    expect(liveNotes(h.audio.commands)).toEqual([[60, 90]]);
    h.midi.send("keys-2", 0xb0, 64, 0); // sustain up releases sustained note
    expect(liveNotes(h.audio.commands)).toEqual([
      [60, 90],
      [60, 0],
    ]);
  });
});

describe("MidiMapper button modes (Toggle, Momentary, Cycle, Jump)", () => {
  it("supports Toggle & Momentary on bool switches (Mute, Solo, Arm, Bypass, Transport, Plugin Bool)", async () => {
    const h = await setupMidiHarness();
    const drums = h.track("Drums").id;
    await h.controller.addPlugin(drums, "daw://builtin/eq4");
    const eq = Object.values(h.controller.getSnapshot().song.plugins).find(
      (p) => !p.deleted && p.track_id === drums && p.plugin_uri === "daw://builtin/eq4",
    )!;
    const hpfParam = h.crdt
      .getBuiltinPlugins()
      .find((d) => d.uri === "daw://builtin/eq4")!
      .params.find((p) => p.key === "hpf_enabled")!;

    // Toggle: track solo, plugin bypass, transport loop, automation arm, play/stop
    h.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 40 },
      target: { kind: "track_solo", trackId: drums },
      mode: "toggle",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    h.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 41 },
      target: { kind: "plugin_bypass", pluginId: eq.id },
      mode: "toggle",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    h.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 42 },
      target: { kind: "transport_play_stop" },
      mode: "toggle",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    h.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 43 },
      target: { kind: "transport_loop" },
      mode: "toggle",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    h.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 44 },
      target: { kind: "automation_arm" },
      mode: "toggle",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    // Momentary on plugin bool (EQ4 HPF)
    h.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 45 },
      target: { kind: "plugin_param", pluginId: eq.id, paramId: hpfParam.param_id },
      mode: "momentary",
      minU: 0,
      maxU: 1,
      invert: false,
    });

    h.midi.send("pad-1", 0x90, 40, 100);
    h.midi.send("pad-1", 0x90, 41, 100);
    h.midi.send("pad-1", 0x90, 42, 100);
    h.midi.send("pad-1", 0x90, 43, 100);
    h.midi.send("pad-1", 0x90, 44, 100);

    await vi.waitFor(() => {
      const snap = h.controller.getSnapshot();
      expect(snap.song.tracks[drums].solo).toBe(true);
      expect(snap.song.plugins[eq.id].bypass).toBe(true);
      expect(snap.isPlaying).toBe(true);
      expect(snap.loopEnabled).toBe(true);
      expect(snap.automationArmed).toBe(false);
    });

    // Momentary press -> 1, release -> 0
    h.midi.send("pad-1", 0x90, 45, 127);
    expect(h.controller.liveParamValue({ kind: "plugin_param", pluginId: eq.id, paramId: hpfParam.param_id })).toBe(1);
    h.midi.send("pad-1", 0x80, 45, 0);
    await vi.waitFor(() =>
      expect(h.controller.getSnapshot().song.plugin_params[pluginParamKey(eq.id, hpfParam.param_id)]).toBe(0),
    );
  });

  it("supports Cycle and Jump on enum parameters, and Toggle / Momentary / Jump on continuous parameters", async () => {
    const h = await setupMidiHarness();
    const drums = h.track("Drums").id;
    await h.controller.addPlugin(drums, "daw://builtin/filter");
    const filter = Object.values(h.controller.getSnapshot().song.plugins).find(
      (p) => !p.deleted && p.track_id === drums && p.plugin_uri === "daw://builtin/filter",
    )!;
    const filterDesc = h.crdt.getBuiltinPlugins().find((d) => d.uri === "daw://builtin/filter")!;
    const modeParam = filterDesc.params.find((p) => p.unit === "enum")!;
    const modeCount = modeParam.enum_labels!.length;

    // Cycle enum with Note 50
    h.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 50 },
      target: { kind: "plugin_param", pluginId: filter.id, paramId: modeParam.param_id },
      mode: "cycle",
      minU: 0,
      maxU: 1,
      invert: false,
    });
    // Jump enum to index 2 with Note 51
    h.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 51 },
      target: { kind: "plugin_param", pluginId: filter.id, paramId: modeParam.param_id },
      mode: "jump",
      minU: 0,
      maxU: 1,
      invert: false,
      jumpIndex: Math.min(2, modeCount - 1),
    });

    const readMode = () =>
      h.controller.getSnapshot().song.plugin_params[pluginParamKey(filter.id, modeParam.param_id)] ?? modeParam.default;

    const initial = readMode();
    for (let step = 1; step <= modeCount; step += 1) {
      h.midi.send("pad-1", 0x90, 50, 100);
      h.midi.send("pad-1", 0x80, 50, 0);
      const expected = (initial + step) % modeCount;
      await vi.waitFor(() => expect(readMode()).toBe(expected));
    }

    // Jump directly to jumpIndex
    h.midi.send("pad-1", 0x90, 51, 100);
    await vi.waitFor(() => expect(readMode()).toBe(Math.min(2, modeCount - 1)));

    // Continuous Toggle between minU=0.25 and maxU=0.75 on Track Gain
    const fader = createFaderTaper("track");
    h.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 52 },
      target: { kind: "track_gain", trackId: drums },
      mode: "toggle",
      minU: 0.25,
      maxU: 0.75,
      invert: false,
    });
    // Continuous Momentary between minU=0.2 and maxU=0.9 on Track Pan
    h.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 53 },
      target: { kind: "track_pan", trackId: drums },
      mode: "momentary",
      minU: 0.2,
      maxU: 0.9,
      invert: false,
    });
    // Continuous Jump to minU=0.1 (using invert=true so highU = minU = 0.1)
    h.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 54 },
      target: { kind: "track_gain", trackId: drums },
      mode: "jump",
      minU: 0.1,
      maxU: 0.9,
      invert: true,
    });

    // Drums starts at -2.5 dB (u≈0.71, near maxU=0.75), so Toggle jumps to minU=0.25, then next press jumps back to maxU=0.75
    h.midi.send("pad-1", 0x90, 52, 100);
    await vi.waitFor(() => expect(h.controller.getSnapshot().song.tracks[drums].gain_db).toBeCloseTo(fader.uToValue(0.25), 2));
    h.midi.send("pad-1", 0x90, 52, 100);
    await vi.waitFor(() => expect(h.controller.getSnapshot().song.tracks[drums].gain_db).toBeCloseTo(fader.uToValue(0.75), 2));

    // Jump with invert=true jumps to u=0.1
    h.midi.send("pad-1", 0x90, 54, 100);
    await vi.waitFor(() => expect(h.controller.getSnapshot().song.tracks[drums].gain_db).toBeCloseTo(fader.uToValue(0.1), 2));

    // Momentary pan: press -> +0.8 (u=0.9), release -> -0.6 (u=0.2)
    h.midi.send("pad-1", 0x90, 53, 100);
    expect(h.controller.liveParamValue({ kind: "track_pan", trackId: drums })).toBeCloseTo(0.8, 3);
    h.midi.send("pad-1", 0x80, 53, 0);
    await vi.waitFor(() => expect(h.controller.getSnapshot().song.tracks[drums].pan).toBeCloseTo(-0.6, 2));
  });
});

describe("MidiMapper Absolute CC/PitchBend, TaperCurve, Invert & Takeover modes", () => {
  it("maps CC & Pitch Bend through TaperCurve across [minU, maxU] with invert", async () => {
    const events: MidiMappedParamEvent[] = [];
    const h = await setupMidiHarness({
      controller: { onMappedMidiParam: (ev) => events.push(ev) },
    });
    const drums = h.track("Drums").id;
    const eq = Object.values(h.controller.getSnapshot().song.plugins).find(
      (p) => !p.deleted && p.track_id === drums && p.plugin_uri === "daw://builtin/eq4",
    )!;
    const midFreq = h.crdt
      .getBuiltinPlugins()
      .find((d) => d.uri === "daw://builtin/eq4")!
      .params.find((p) => p.key === "mid_freq_hz")!;
    const logTaper = createParamTaper(midFreq);

    // CC 74 -> EQ Mid Freq (log taper) over [0.2, 0.8] inverted
    h.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 74 },
      target: { kind: "plugin_param", pluginId: eq.id, paramId: midFreq.param_id },
      mode: "absolute",
      minU: 0.2,
      maxU: 0.8,
      invert: true,
    });
    // Pitch Bend -> Track Pan [0, 1]
    h.controller.midiMapper.addMapping({
      source: { inputId: "keys-2", channel: 1, kind: "pitch_bend", number: 0 },
      target: { kind: "track_pan", trackId: drums },
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: false,
    });

    // CC 74 = 0 -> inverted high end u=0.8
    h.midi.send("pad-1", 0xb0, 74, 0);
    expect(h.controller.liveParamValue({ kind: "plugin_param", pluginId: eq.id, paramId: midFreq.param_id })).toBeCloseTo(
      logTaper.uToValue(0.8),
      1,
    );
    // CC 74 = 127 -> inverted low end u=0.2
    h.midi.send("pad-1", 0xb0, 74, 127);
    expect(h.controller.liveParamValue({ kind: "plugin_param", pluginId: eq.id, paramId: midFreq.param_id })).toBeCloseTo(
      logTaper.uToValue(0.2),
      1,
    );
    expect(events).toHaveLength(2);
    expect(events[0].gesture).toBe("cc");

    // Pitch Bend min (-8192) -> -1.0, max (+8191) -> +1.0
    h.midi.send("keys-2", 0xe0, 0x00, 0x00);
    expect(h.controller.liveParamValue({ kind: "track_pan", trackId: drums })).toBeCloseTo(-1, 3);
    h.midi.send("keys-2", 0xe0, 0x7f, 0x7f);
    expect(h.controller.liveParamValue({ kind: "track_pan", trackId: drums })).toBeCloseTo(1, 3);
  });

  it("enforces Pickup takeover mode until physical knob crosses current parameter value", async () => {
    const h = await setupMidiHarness();
    const drums = h.track("Drums").id;
    // Track pan starts at 0.0 (u = 0.5)
    h.controller.setMidiTakeoverMode("pickup");
    h.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 10 },
      target: { kind: "track_pan", trackId: drums },
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: false,
    });

    // Knob is down at u ≈ 0.1 (CC 13) and moves to u ≈ 0.3 (CC 38): still below 0.5 -> ignored!
    h.midi.send("pad-1", 0xb0, 10, 13);
    expect(h.controller.liveParamValue({ kind: "track_pan", trackId: drums })).toBe(0);
    h.midi.send("pad-1", 0xb0, 10, 38);
    expect(h.controller.liveParamValue({ kind: "track_pan", trackId: drums })).toBe(0);

    // Knob crosses 0.5 -> CC 70 (u ≈ 0.551): picked up!
    h.midi.send("pad-1", 0xb0, 10, 70);
    expect(h.controller.liveParamValue({ kind: "track_pan", trackId: drums })).toBeCloseTo((70 / 127) * 2 - 1, 3);

    // Now caught: further moves track immediately.
    h.midi.send("pad-1", 0xb0, 10, 100);
    expect(h.controller.liveParamValue({ kind: "track_pan", trackId: drums })).toBeCloseTo((100 / 127) * 2 - 1, 3);
  });

  it("smoothly scales remaining travel in Value Scaling takeover mode without jumping", async () => {
    const h = await setupMidiHarness();
    const drums = h.track("Drums").id;
    // Set pan to +0.6 (u = 0.8)
    h.controller.beginParamDrag({ kind: "track_pan", trackId: drums });
    h.controller.updateParamDrag({ kind: "track_pan", trackId: drums }, 0.6);
    await h.controller.endParamDrag({ kind: "track_pan", trackId: drums });

    h.controller.setMidiTakeoverMode("value_scaling");
    h.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 11 },
      target: { kind: "track_pan", trackId: drums },
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: false,
    });

    // First CC establishes physical position at CC 25 (u ≈ 0.197) without jumping.
    h.midi.send("pad-1", 0xb0, 11, 25);
    expect(h.controller.liveParamValue({ kind: "track_pan", trackId: drums })).toBeCloseTo(0.6, 3);

    // Knob moves halfway toward top: from CC 25 to CC 76 (delta ≈ +0.402, half of remaining 0.803).
    // Param should advance smoothly from u=0.8 toward u=1.0 (~0.9 -> pan +0.8), NOT jump down!
    h.midi.send("pad-1", 0xb0, 11, 76);
    const midPan = h.controller.liveParamValue({ kind: "track_pan", trackId: drums })!;
    expect(midPan).toBeGreaterThan(0.65);
    expect(midPan).toBeLessThan(0.95);

    // Knob reaches top (CC 127 -> u=1.0): param reaches +1.0 and catches up!
    h.midi.send("pad-1", 0xb0, 11, 127);
    expect(h.controller.liveParamValue({ kind: "track_pan", trackId: drums })).toBeCloseTo(1.0, 3);
  });
});

describe("Macro multi-mapping, persistence, orphan recovery & viewer guard", () => {
  it("drives 2 targets simultaneously from 1 physical CC with independent ranges and invert", async () => {
    const h = await setupMidiHarness();
    const drums = h.track("Drums").id;
    const bass = h.track("Bass").id;
    const fader = createFaderTaper("track");

    // 1 CC knob (CC 74) drives BOTH Drums Gain [0.25..0.75] AND Bass Pan [0.0..1.0] inverted!
    h.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 74 },
      target: { kind: "track_gain", trackId: drums },
      mode: "absolute",
      minU: 0.25,
      maxU: 0.75,
      invert: false,
    });
    h.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "cc", number: 74 },
      target: { kind: "track_pan", trackId: bass },
      mode: "absolute",
      minU: 0,
      maxU: 1,
      invert: true,
    });

    h.midi.send("pad-1", 0xb0, 74, 127);
    expect(h.controller.liveParamValue({ kind: "track_gain", trackId: drums })).toBeCloseTo(fader.uToValue(0.75), 2);
    expect(h.controller.liveParamValue({ kind: "track_pan", trackId: bass })).toBeCloseTo(-1.0, 3);

    h.midi.send("pad-1", 0xb0, 74, 0);
    expect(h.controller.liveParamValue({ kind: "track_gain", trackId: drums })).toBeCloseTo(fader.uToValue(0.25), 2);
    expect(h.controller.liveParamValue({ kind: "track_pan", trackId: bass })).toBeCloseTo(1.0, 3);
  });

  it("persists mappings per song ID in localStorage and supports JSON export/import", async () => {
    const storage = makeMemoryStorage();
    const h1 = createHarness({ controller: { storage } });
    await h1.controller.boot(TEST_SESSION);
    const drums = h1.track("Drums").id;

    h1.controller.setMidiTakeoverMode("pickup");
    h1.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 2, kind: "cc", number: 74 },
      target: { kind: "track_gain", trackId: drums },
      mode: "absolute",
      minU: 0.1,
      maxU: 0.9,
      invert: true,
    });

    const exported = h1.controller.exportMidiMappingsJson();
    expect(parseMidiMapJson(exported)?.mappings).toHaveLength(1);
    expect(parseMidiMapJson("{bad json")).toBeNull();
    expect(parseMidiMapJson(JSON.stringify({ version: 99, mappings: [] }))).toBeNull();

    // New session on same songId restores automatically from storage
    const h2 = createHarness({ controller: { storage } });
    await h2.controller.boot(TEST_SESSION);
    expect(h2.controller.getSnapshot().midiTakeoverMode).toBe("pickup");
    expect(h2.controller.getSnapshot().midiMappings).toHaveLength(1);
    expect(h2.controller.getSnapshot().midiMappings[0]).toMatchObject({
      source: { channel: 2, kind: "cc", number: 74 },
      minU: 0.1,
      maxU: 0.9,
      invert: true,
    });

    // Different songId starts empty, and JSON import populates it cleanly
    const h3 = createHarness({ controller: { storage } });
    await h3.controller.boot({ ...TEST_SESSION, songId: "song-other" });
    expect(h3.controller.getSnapshot().midiMappings).toHaveLength(0);
    expect(h3.controller.importMidiMappingsJson(exported)).toEqual({ ok: true, count: 1 });
    expect(h3.controller.getSnapshot().midiMappings).toHaveLength(1);
    expect(new LocalMidiMapStore(storage).load("song-other").mappings).toHaveLength(1);
  });

  it("safely no-ops orphaned mappings when a track is deleted and resumes automatically on undo", async () => {
    const h = await setupMidiHarness();
    const bass = h.track("Bass").id;
    const target: MidiMapTarget = { kind: "track_mute", trackId: bass };
    h.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 60 },
      target,
      mode: "toggle",
      minU: 0,
      maxU: 1,
      invert: false,
    });

    await h.controller.deleteTrack(bass);
    expect(h.controller.getSnapshot().song.tracks[bass].deleted).toBe(true);

    // Sending MIDI for orphaned mapping does not throw or commit anything
    const batchesBefore = h.sync.appliedBatches.length;
    h.midi.send("pad-1", 0x90, 60, 127);
    expect(h.sync.appliedBatches.length).toBe(batchesBefore);

    // Undo restores track -> mapping automatically resumes working!
    await h.controller.undo();
    expect(h.controller.getSnapshot().song.tracks[bass].deleted).toBe(false);
    h.midi.send("pad-1", 0x90, 60, 127);
    await vi.waitFor(() => expect(h.controller.getSnapshot().song.tracks[bass].mute).toBe(true));
  });

  it("disables MIDI Learn and parameter writes for Viewer (Listener) role", async () => {
    const storage = makeMemoryStorage();
    const editor = createHarness({ controller: { storage } });
    await editor.controller.boot(TEST_SESSION);
    const drums = editor.track("Drums").id;
    editor.controller.midiMapper.addMapping({
      source: { inputId: "pad-1", channel: 1, kind: "note", number: 36 },
      target: { kind: "track_mute", trackId: drums },
      mode: "toggle",
      minU: 0,
      maxU: 1,
      invert: false,
    });

    const viewer = await setupMidiHarness({
      sync: { role: "viewer" },
      controller: { storage },
      song: editor.crdt.getSongState(),
    });
    viewer.controller.toggleMidiMapMode();
    expect(viewer.controller.getSnapshot().midiMapMode).toBe(false);
    viewer.controller.startMidiLearn({ kind: "track_gain", trackId: drums });
    expect(viewer.controller.getSnapshot().midiLearnTarget).toBeNull();
    expect(viewer.controller.importMidiMappingsJson(editor.controller.exportMidiMappingsJson()).ok).toBe(false);

    // Incoming MIDI for a stored mapping must NOT mutate the song for a viewer.
    viewer.midi.send("pad-1", 0x90, 36, 127);
    expect(viewer.sync.appliedBatches).toHaveLength(0);
    expect(viewer.controller.getSnapshot().song.tracks[drums].mute).toBe(false);
  });
});
