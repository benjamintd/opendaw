/**
 * Playing instruments live, from the computer keyboard, MIDI devices or the mouse, and timing
 * what is played for a recording (ADR 0009 §2.4, §2.5).
 */

import { MAX_NOTES_PER_CLIP, type AudioCommand, type EntityId } from "../contracts";
import type { DawUiSnapshot } from "./dawStore";
import { liveLoopNotes } from "./loopTakes";
import { PIANO_KEYS, SUSTAIN_PEDAL_CC, parseMidiMessage, type MidiEvent } from "./midi";
import { FIRST_PAD_PITCH, NoteTake, isDrumTrack, type TakenNote } from "./notes";

export interface MidiInputInfo {
  id: string;
  name: string;
}

export type MidiStatus = "off" | "ready" | "denied" | "unsupported";

export interface NoteInputHost {
  getSnapshot(): DawUiSnapshot;
  updateState(partial: Partial<DawUiSnapshot>): void;
  sendCommand(cmd: AudioCommand): void;
  resumeAudio(): void;
  notify(level: "info" | "error", text: string): void;
  /** Song tick that was heard at an event's `timeStamp`. Counts on when a take loops. */
  heardTickAt(timeMs: number): number;
  /** `undefined` where the browser has no Web MIDI. */
  requestMidi?: () => Promise<MIDIAccess>;
  /**
   * Called before `NoteInput` processes a parsed Web MIDI message (PRD 0021 §2.1).
   * Returning `true` consumes the event so mapped pads/buttons/CCs never leak to instruments.
   */
  onMidiEvent?: (inputId: string, event: MidiEvent, timeMs: number) => boolean;
  /** Fired when previously connected MIDI inputs disconnect. */
  onMidiDevicesDisconnected?: (inputIds: readonly string[]) => void;
}

export interface PianoKeyEvent {
  code: string;
  timeStamp: number;
  repeat: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export const ALL_MIDI_INPUTS = "all";
/** C4, middle C, on the `A` key. */
export const DEFAULT_KEYS_OCTAVE = 4;
export const DEFAULT_KEYS_VELOCITY = 100;
export const MAX_KEYS_OCTAVE = 8;
const VELOCITY_STEP = 20;

export class NoteInput {
  /** What each pressed key plays, so that its release ends the right note on the right track. */
  private readonly held = new Map<string, { trackId: EntityId; pitch: number }>();
  /** Released keys that the sustain pedal of their channel keeps sounding, by key. */
  private readonly sustained = new Map<string, string>();
  private readonly pedals = new Set<string>();
  private take: NoteTake | null = null;
  private access: MIDIAccess | null = null;

  constructor(private readonly host: NoteInputHost) {}

  /** The track being recorded, else the selected instrument track, else the armed one. */
  targetTrackId(): EntityId | null {
    const { armedTrackId, selectedTrackId, song } = this.host.getSnapshot();
    if (this.take) return this.take.trackId;
    const playable = (id: EntityId | null) => id !== null && song.tracks[id]?.kind === "midi" && !song.tracks[id].deleted;
    return playable(selectedTrackId) ? selectedTrackId : playable(armedTrackId) ? armedTrackId : null;
  }

  /** `key` names what was pressed, and pairs with `noteOff`. */
  noteOn(key: string, pitch: number, velocity: number, timeMs: number, trackId = this.targetTrackId()): void {
    if (trackId === null || pitch < 0 || pitch > 127) return;
    this.end(key, timeMs);
    this.host.resumeAudio();
    this.held.set(key, { trackId, pitch });
    this.host.sendCommand({ kind: "live_note", trackId, pitch, velocity });
    if (this.take?.trackId === trackId && !this.take.on(key, pitch, velocity, this.host.heardTickAt(timeMs))) {
      this.host.notify("error", "Take is full");
    }
  }

  noteOff(key: string, timeMs: number): void {
    this.end(key, timeMs);
  }

  private end(key: string, timeMs: number): void {
    const note = this.held.get(key);
    this.sustained.delete(key);
    if (!note) return;
    this.held.delete(key);
    this.take?.off(key, this.host.heardTickAt(timeMs));
    // Two inputs may hold the same note; the last one ends it.
    for (const other of this.held.values()) {
      if (other.trackId === note.trackId && other.pitch === note.pitch) return;
    }
    this.host.sendCommand({ kind: "live_note", ...note, velocity: 0 });
  }

  /** For when key releases may get lost: another window, another app, a lost device. */
  releaseAll(timeMs = performance.now()): void {
    this.pedals.clear();
    if (this.held.size === 0) return;
    for (const key of [...this.held.keys()]) this.end(key, timeMs);
    this.host.sendCommand({ kind: "release_live_notes" });
  }

  /** Pitches that sound on a track because something is pressed. */
  heldPitches(trackId: EntityId): ReadonlySet<number> {
    const pitches = new Set<number>();
    for (const note of this.held.values()) if (note.trackId === trackId) pitches.add(note.pitch);
    return pitches;
  }

  // ─── Recording ─────────────────────────────────────────────────────────────

  startTake(trackId: EntityId, punchInTick: number): void {
    this.take = new NoteTake(trackId, punchInTick, MAX_NOTES_PER_CLIP);
  }

  finishTake(endTick: number): { take: NoteTake; notes: TakenNote[] } | null {
    const { take } = this;
    this.take = null;
    return take && { take, notes: take.notesAt(endTick) };
  }

  /** The notes of the running take, for drawing, where they are in the song. */
  liveNotes(): readonly TakenNote[] {
    if (!this.take) return [];
    const { takeLoop, overdub } = this.host.getSnapshot();
    const tick = this.host.heardTickAt(performance.now());
    const notes = this.take.notesAt(tick);
    return takeLoop ? liveLoopNotes(notes, takeLoop, tick, overdub) : notes;
  }

  // ─── Computer keyboard ─────────────────────────────────────────────────────

  toggleKeys(): void {
    this.releaseAll();
    this.host.updateState({ keysEnabled: !this.host.getSnapshot().keysEnabled });
  }

  setKeysOctave(octave: number): void {
    this.host.updateState({ keysOctave: Math.min(MAX_KEYS_OCTAVE, Math.max(0, Math.round(octave))) });
  }

  setKeysVelocity(velocity: number): void {
    this.host.updateState({ keysVelocity: Math.min(127, Math.max(1, Math.round(velocity))) });
  }

  /** Returns `true` when the piano took the key, which then is no shortcut. */
  keyDown(e: PianoKeyEvent): boolean {
    const { keysEnabled, keysOctave, keysVelocity, song } = this.host.getSnapshot();
    if (e.metaKey || e.ctrlKey || e.altKey) {
      // macOS sends no `keyup` for keys that are let go while Cmd is down.
      if (e.metaKey) this.releaseAll(e.timeStamp);
      return false;
    }
    const trackId = this.targetTrackId();
    if (!keysEnabled || e.shiftKey || trackId === null) return false;
    const semitone = PIANO_KEYS[e.code];
    if (semitone !== undefined) {
      if (e.repeat) return true;
      const lowest = isDrumTrack(song, trackId) ? FIRST_PAD_PITCH : 12 * (keysOctave + 1);
      this.noteOn(e.code, lowest + semitone, keysVelocity, e.timeStamp, trackId);
      return true;
    }
    switch (e.code) {
      case "KeyZ":
      case "KeyX":
        if (!e.repeat) this.setKeysOctave(keysOctave + (e.code === "KeyZ" ? -1 : 1));
        return true;
      case "KeyC":
      case "KeyV":
        if (!e.repeat) this.setKeysVelocity(keysVelocity + (e.code === "KeyC" ? -VELOCITY_STEP : VELOCITY_STEP));
        return true;
      default:
        return false;
    }
  }

  keyUp(e: Pick<PianoKeyEvent, "code" | "timeStamp">): void {
    if (PIANO_KEYS[e.code] !== undefined) this.noteOff(e.code, e.timeStamp);
  }

  // ─── MIDI devices ──────────────────────────────────────────────────────────

  /** Whether the browser exposes Web MIDI (`requestMIDIAccess`). */
  hasMidiApi(): boolean {
    return this.host.requestMidi !== undefined;
  }

  /** Asks the browser for MIDI access, which may show a prompt. */
  async connectMidi(): Promise<void> {
    if (this.access) return;
    if (!this.host.requestMidi) {
      this.host.updateState({ midiStatus: "unsupported" });
      this.host.notify("error", "No MIDI in this browser");
      return;
    }
    try {
      this.access = await this.host.requestMidi();
    } catch {
      this.host.updateState({ midiStatus: "denied" });
      this.host.notify("error", "MIDI access denied");
      return;
    }
    this.access.onstatechange = () => this.listenToInputs();
    this.listenToInputs();
  }

  disconnectMidi(): void {
    if (!this.access) return;
    this.access.onstatechange = null;
    for (const input of this.access.inputs.values()) input.onmidimessage = null;
    this.access = null;
  }

  setMidiInput(midiInputId: string): void {
    this.releaseAll();
    this.host.updateState({ midiInputId });
  }

  /** 0 listens to all 16 channels. */
  setMidiChannel(midiChannel: number): void {
    this.releaseAll();
    this.host.updateState({ midiChannel });
  }

  private listenToInputs(): void {
    if (!this.access) return;
    const inputs = [...this.access.inputs.values()].filter((i) => i.state === "connected");
    for (const input of inputs) {
      input.onmidimessage = (e) => e.data && this.onMidiMessage(input.id, e.data, e.timeStamp);
    }
    const known = this.host.getSnapshot().midiInputs;
    const disconnected = known.filter((k) => !inputs.some((i) => i.id === k.id)).map((k) => k.id);
    // An unplugged device will not send the rest of its note-offs.
    if (disconnected.length > 0) {
      this.releaseAll();
      this.host.onMidiDevicesDisconnected?.(disconnected);
    }
    this.host.updateState({
      midiStatus: "ready",
      midiInputs: inputs.map((i) => ({ id: i.id, name: i.name || "MIDI input" })),
    });
  }

  private onMidiMessage(inputId: string, data: Uint8Array, timeMs: number): void {
    const event = parseMidiMessage(data);
    if (!event) return;
    // MidiMapper intercepts BEFORE NoteInput (PRD 0021 §2.1).
    if (this.host.onMidiEvent?.(inputId, event, timeMs)) return;

    const { midiInputId, midiChannel } = this.host.getSnapshot();
    if (midiInputId !== ALL_MIDI_INPUTS && midiInputId !== inputId) return;
    if (midiChannel !== 0 && event.channel !== midiChannel) return;
    const pedal = `${inputId}:${event.channel}`;
    switch (event.kind) {
      case "on":
        this.noteOn(`${pedal}:${event.pitch}`, event.pitch, event.velocity, timeMs);
        break;
      case "off": {
        const key = `${pedal}:${event.pitch}`;
        if (this.pedals.has(pedal)) this.sustained.set(key, pedal);
        else this.noteOff(key, timeMs);
        break;
      }
      case "cc":
        if (event.controller !== SUSTAIN_PEDAL_CC) break;
        if (event.value >= 64) this.pedals.add(pedal);
        else {
          this.pedals.delete(pedal);
          for (const [key, by] of [...this.sustained]) if (by === pedal) this.noteOff(key, timeMs);
        }
        break;
      case "all_off":
        this.pedals.delete(pedal);
        for (const key of [...this.held.keys()]) if (key.startsWith(`${pedal}:`)) this.noteOff(key, timeMs);
        break;
      case "pitch_bend":
        break;
    }
  }
}
