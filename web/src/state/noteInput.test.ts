import { afterEach, describe, expect, it, vi } from "vitest";
import { PPQ, type AudioCommand } from "../contracts";
import type { PianoKeyEvent } from "./noteInput";
import { parseMidiMessage } from "./midi";
import { NoteTake, trackNotes } from "./notes";
import { bootHarness, type HarnessOptions } from "./testHarness";

afterEach(() => vi.restoreAllMocks());

type Harness = Awaited<ReturnType<typeof bootHarness>>;

const key = (code: string, extra: Partial<PianoKeyEvent> = {}): PianoKeyEvent => ({
  code,
  timeStamp: performance.now(),
  repeat: false,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...extra,
});

const played = (h: Harness) =>
  h.audio.commands.flatMap((c: AudioCommand) => (c.kind === "live_note" ? [[c.pitch, c.velocity]] : []));

async function withInstrument(kind: "synth" | "drums", opts: HarnessOptions = {}) {
  const h = await bootHarness(opts);
  await h.controller.addTrack(kind);
  return { ...h, trackId: h.controller.getSnapshot().selectedTrackId! };
}

describe("MIDI messages", () => {
  it("reads notes, CCs, pitch bend, and all-notes-off, and ignores the rest", () => {
    expect(parseMidiMessage([0x90, 60, 100])).toEqual({ kind: "on", channel: 1, pitch: 60, velocity: 100 });
    expect(parseMidiMessage([0x9f, 60, 0])).toEqual({ kind: "off", channel: 16, pitch: 60 });
    expect(parseMidiMessage([0x81, 60, 40])).toEqual({ kind: "off", channel: 2, pitch: 60 });
    expect(parseMidiMessage([0xb0, 64, 127])).toEqual({ kind: "cc", channel: 1, controller: 64, value: 127 });
    expect(parseMidiMessage([0xb0, 1, 64])).toEqual({ kind: "cc", channel: 1, controller: 1, value: 64 });
    expect(parseMidiMessage([0xe0, 0, 64])).toEqual({ kind: "pitch_bend", channel: 1, value: 0 });
    expect(parseMidiMessage([0xb0, 123, 0])).toEqual({ kind: "all_off", channel: 1 });
    for (const other of [[0xf8], [0xd0, 5], [0xb0, 121, 0]]) expect(parseMidiMessage(other)).toBeNull();
  });
});

describe("computer keys", () => {
  it("adds instrument tracks that are named, selected and playable", async () => {
    const h = await withInstrument("synth");
    const { song, selectedTrackId } = h.controller.getSnapshot();
    expect(song.tracks[selectedTrackId!]).toMatchObject({ kind: "midi", name: "Synth 1" });
    const plugin = Object.values(song.plugins).find((p) => p.track_id === selectedTrackId);
    expect(plugin?.plugin_uri).toBe("daw://builtin/synth");
    await h.controller.undo();
    expect(h.controller.getSnapshot().song.tracks[selectedTrackId!]?.deleted ?? true).toBe(true);
  });

  it("plays only when switched on, and ends each note once", async () => {
    const h = await withInstrument("synth");
    const { noteInput } = h.controller;
    expect(noteInput.keyDown(key("KeyA"))).toBe(false);
    noteInput.toggleKeys();
    expect(noteInput.keyDown(key("KeyA"))).toBe(true);
    expect(noteInput.keyDown(key("KeyA", { repeat: true }))).toBe(true);
    noteInput.keyUp(key("KeyA"));
    noteInput.keyUp(key("KeyA"));
    expect(played(h)).toEqual([[60, 100], [60, 0]]);
    // R still records and Cmd+S still saves.
    expect(noteInput.keyDown(key("KeyR"))).toBe(false);
    expect(noteInput.keyDown(key("KeyS", { metaKey: true }))).toBe(false);
  });

  it("releases the pitch it played even after the octave or the track changed", async () => {
    const h = await withInstrument("synth");
    const { noteInput } = h.controller;
    noteInput.toggleKeys();
    noteInput.keyDown(key("KeyA"));
    noteInput.keyDown(key("KeyX"));
    noteInput.keyDown(key("KeyV"));
    await h.controller.addTrack("drums");
    noteInput.keyUp(key("KeyA"));
    noteInput.keyDown(key("KeyS"));
    expect(played(h)).toEqual([[60, 100], [60, 0], [38, 120]]);
    const last = h.audio.commands.filter((c) => c.kind === "live_note").at(-2);
    expect(last).toMatchObject({ trackId: h.trackId });
  });

  it("releases everything when switched off", async () => {
    const h = await withInstrument("synth");
    h.controller.noteInput.toggleKeys();
    h.controller.noteInput.keyDown(key("KeyA"));
    h.controller.noteInput.keyDown(key("KeyD"));
    h.controller.noteInput.toggleKeys();
    expect(played(h)).toEqual([[60, 100], [64, 100], [60, 0], [64, 0]]);
    expect(h.audio.commands.at(-1)).toEqual({ kind: "release_live_notes" });
  });

  it("leaves the keys alone when no instrument track is selected", async () => {
    const h = await bootHarness();
    h.controller.selectTrack(h.track("Bass").id);
    h.controller.noteInput.toggleKeys();
    expect(h.controller.noteInput.keyDown(key("KeyA"))).toBe(false);
    expect(played(h)).toEqual([]);
  });
});

function fakeMidi() {
  const input = (id: string) => ({ id, name: `Keys ${id}`, state: "connected", onmidimessage: null as unknown });
  const inputs = new Map([["1", input("1")], ["2", input("2")]]);
  const access = { inputs, onstatechange: null as (() => void) | null };
  const send = (id: string, ...data: number[]) =>
    (inputs.get(id)!.onmidimessage as (e: unknown) => void)({ data: Uint8Array.from(data), timeStamp: performance.now() });
  return { access, inputs, send, requestMidi: async () => access as unknown as MIDIAccess };
}

describe("no note ever sticks", () => {
  it("over random keys, devices, pedals, tracks and octaves", async () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      let state = seed;
      const pick = (n: number) => ((state = (state * 48_271) % 2_147_483_647), state % n);
      const midi = fakeMidi();
      const h = await withInstrument("synth", { controller: { requestMidi: midi.requestMidi } });
      await h.controller.addTrack("drums");
      const tracks = [h.trackId, h.controller.getSnapshot().selectedTrackId!, h.track("Bass").id];
      const { noteInput } = h.controller;
      await noteInput.connectMidi();
      noteInput.toggleKeys();
      const codes = ["KeyA", "KeyS", "KeyD", "KeyZ", "KeyX", "KeyV"];
      for (let i = 0; i < 100; i += 1) {
        const [device, pitch] = [String(1 + pick(2)), 58 + pick(6)];
        [
          () => noteInput.keyDown(key(codes[pick(6)])),
          () => noteInput.keyUp(key(codes[pick(3)])),
          () => midi.send(device, 0x90, pitch, 1 + pick(127)),
          () => midi.send(device, 0x80, pitch, 0),
          () => midi.send(device, 0xb0, 64, pick(2) * 127),
          () => h.controller.selectTrack(tracks[pick(3)]),
          () => midi.send(device, 0xb0, 123, 0),
        ][pick(7)]();
      }
      for (const code of codes) noteInput.keyUp(key(code));
      for (const device of ["1", "2"]) {
        for (let pitch = 58; pitch < 64; pitch += 1) midi.send(device, 0x80, pitch, 0);
        midi.send(device, 0xb0, 64, 0);
      }
      const sounding = new Set<string>();
      for (const c of h.audio.commands) {
        if (c.kind !== "live_note") continue;
        if (c.velocity > 0) sounding.add(`${c.trackId}:${c.pitch}`);
        else sounding.delete(`${c.trackId}:${c.pitch}`);
      }
      expect([...sounding], `seed ${seed}`).toEqual([]);
    }
  });

  it("plays the selected track, but the recorded one during a take", async () => {
    const h = await withInstrument("synth");
    await h.controller.toggleArmTrack(h.trackId);
    await h.controller.addTrack("drums");
    const drums = h.controller.getSnapshot().selectedTrackId;
    expect(h.controller.noteInput.targetTrackId()).toBe(drums);
    await h.controller.toggleRecord();
    expect(h.controller.noteInput.targetTrackId()).toBe(h.trackId);
    h.controller.stopRecording();
    expect(h.controller.noteInput.targetTrackId()).toBe(drums);
  });
});

describe("MIDI devices", () => {
  it("plays the chosen device and channel", async () => {
    const midi = fakeMidi();
    const h = await withInstrument("synth", { controller: { requestMidi: midi.requestMidi } });
    const { noteInput } = h.controller;
    await noteInput.connectMidi();
    expect(h.controller.getSnapshot().midiInputs).toHaveLength(2);
    noteInput.setMidiInput("2");
    noteInput.setMidiChannel(3);
    midi.send("1", 0x92, 50, 90);
    midi.send("2", 0x90, 51, 90);
    midi.send("2", 0x92, 52, 90);
    midi.send("2", 0x82, 52, 0);
    expect(played(h)).toEqual([[52, 90], [52, 0]]);
  });

  it("holds notes with the pedal, and until the last of two inputs lets go", async () => {
    const midi = fakeMidi();
    const h = await withInstrument("synth", { controller: { requestMidi: midi.requestMidi } });
    await h.controller.noteInput.connectMidi();
    midi.send("1", 0xb0, 64, 127);
    midi.send("1", 0x90, 60, 90);
    midi.send("1", 0x80, 60, 0);
    expect(played(h)).toEqual([[60, 90]]);
    midi.send("2", 0x90, 60, 80);
    midi.send("1", 0xb0, 64, 0);
    expect(played(h)).toEqual([[60, 90], [60, 80]]);
    midi.send("2", 0x80, 60, 0);
    expect(played(h).at(-1)).toEqual([60, 0]);
  });

  it("ends the notes of a device that is unplugged", async () => {
    const midi = fakeMidi();
    const h = await withInstrument("synth", { controller: { requestMidi: midi.requestMidi } });
    await h.controller.noteInput.connectMidi();
    midi.send("1", 0x90, 60, 90);
    midi.inputs.get("1")!.state = "disconnected";
    midi.access.onstatechange!();
    expect(played(h).at(-1)).toEqual([60, 0]);
    expect(h.controller.getSnapshot().midiInputs.map((i) => i.id)).toEqual(["2"]);
  });

  it("says so when there is no MIDI or no permission", async () => {
    const none = await withInstrument("synth", { controller: { requestMidi: null } });
    await none.controller.noteInput.connectMidi();
    expect(none.controller.getSnapshot().midiStatus).toBe("unsupported");
    const denied = await withInstrument("synth", {
      controller: { requestMidi: () => Promise.reject(new Error("denied")) },
    });
    await denied.controller.noteInput.connectMidi();
    expect(denied.controller.getSnapshot().midiStatus).toBe("denied");
  });
});

describe("a take of notes", () => {
  it("keeps early notes at the punch-in, drops older ones, and ends held notes", () => {
    const take = new NoteTake("t", 3840, 3);
    take.on("old", 60, 90, 3000);
    take.off("old", 3500);
    take.on("early", 61, 90, 3700);
    take.off("early", 3940);
    take.on("held", 62, 80, 4800);
    expect(take.notesAt(5000)).toEqual([
      { startTick: 3840, lengthTicks: 240, pitch: 61, velocity: 90 },
      { startTick: 4800, lengthTicks: 200, pitch: 62, velocity: 80 },
    ]);
    expect(take.on("third", 63, 80, 4900)).toBe(true);
    expect(take.on("fourth", 64, 80, 4900)).toBe(false);
  });
});

describe("recording notes", () => {
  /** Puts what is heard under the test's control. */
  async function recording(opts: { overdub?: boolean } = {}) {
    const h = await withInstrument("synth");
    let tick = 0;
    vi.spyOn(h.audio, "heardSampleAt").mockImplementation(() => h.crdt.tickToSample(tick));
    if (opts.overdub) h.controller.toggleOverdub();
    const { noteInput } = h.controller;
    noteInput.toggleKeys();
    const record = async (punchInTick: number, notes: Array<[code: string, on: number, off: number]>, end: number) => {
      h.controller.seekToSample(h.crdt.tickToSample(punchInTick));
      await h.controller.toggleRecord();
      for (const [code, on, off] of notes) {
        tick = on;
        noteInput.keyDown(key(code));
        tick = off;
        noteInput.keyUp(key(code));
      }
      tick = end;
      h.controller.stopRecording();
      await vi.waitFor(() => expect(h.controller.getSnapshot().recordingPhase).toBe("idle"));
    };
    const content = () => trackNotes(h.crdt.getSongState(), h.trackId, h.crdt);
    return { ...h, record, content };
  }

  it("arms without the microphone, records a clip and puts the notes where they were heard", async () => {
    const h = await recording();
    await h.record(0, [["KeyA", 500, 900], ["KeyD", 1000, 1500]], 2000);
    expect(h.audio.inputStreamOpen).toBe(false);
    expect(h.audio.commands.some((c) => c.kind === "start_note_record")).toBe(true);
    const { clips, notes } = h.content();
    expect(clips).toHaveLength(1);
    expect(clips[0]).toMatchObject({ startTick: 0, endTick: 3 * PPQ, clip: { name: "Take 1" } });
    expect(notes.map((n) => [n.note.pitch, n.startTick, n.endTick]).sort()).toEqual([[60, 500, 900], [64, 1000, 1500]]);
    expect(h.controller.getSnapshot().selectedClipIds).toEqual(new Set([clips[0].clip.id]));

    // One undo takes the whole take away.
    await h.controller.undo();
    expect(h.content()).toEqual({ clips: [], notes: [] });
  });

  it("mutes the take below a new one, or adds to it with overdub", async () => {
    const takes = await recording();
    await takes.record(0, [["KeyA", 100, 200]], 960);
    await takes.record(0, [["KeyD", 100, 200]], 960);
    expect(takes.content().notes.map((n) => n.note.pitch)).toEqual([64]);

    const overdub = await recording({ overdub: true });
    await overdub.record(0, [["KeyA", 100, 200]], 960);
    await overdub.record(0, [["KeyD", 1000, 1200]], 1300);
    const { clips, notes } = overdub.content();
    expect(clips.map((c) => c.endTick)).toEqual([2 * PPQ]);
    expect(notes.map((n) => n.note.pitch).sort()).toEqual([60, 64]);
  });

  it("makes no clip without notes, or when stopped in the count-in", async () => {
    const h = await recording();
    await h.record(3840, [], 5000);
    await h.record(3840, [["KeyA", 1000, 1200]], 2000);
    expect(h.content().clips).toEqual([]);
  });
});
