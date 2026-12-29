/** Web MIDI, reduced to what an instrument needs. */

export type MidiEvent =
  | { kind: "on"; channel: number; pitch: number; velocity: number }
  | { kind: "off"; channel: number; pitch: number }
  | { kind: "pedal"; channel: number; down: boolean }
  | { kind: "all_off"; channel: number };

const SUSTAIN_PEDAL = 64;
const ALL_SOUND_OFF = 120;
const ALL_NOTES_OFF = 123;

/** `null` for messages that no instrument uses, such as clock and aftertouch. Channels are 1 to 16. */
export function parseMidiMessage(data: ArrayLike<number>): MidiEvent | null {
  if (data.length < 3) return null;
  const channel = (data[0] & 0x0f) + 1;
  const [a, b] = [data[1] & 0x7f, data[2] & 0x7f];
  switch (data[0] & 0xf0) {
    case 0x90:
      // Many keyboards send note-off as a note-on with velocity 0.
      return b > 0 ? { kind: "on", channel, pitch: a, velocity: b } : { kind: "off", channel, pitch: a };
    case 0x80:
      return { kind: "off", channel, pitch: a };
    case 0xb0:
      if (a === SUSTAIN_PEDAL) return { kind: "pedal", channel, down: b >= 64 };
      return a === ALL_SOUND_OFF || a === ALL_NOTES_OFF ? { kind: "all_off", channel } : null;
    default:
      return null;
  }
}

/**
 * Semitones above the lowest note, by physical key, so that the piano shape is the same on
 * AZERTY and QWERTZ. The 16 keys are also the 16 drum pads.
 */
export const PIANO_KEYS: Readonly<Record<string, number>> = {
  KeyA: 0, KeyW: 1, KeyS: 2, KeyE: 3, KeyD: 4, KeyF: 5, KeyT: 6, KeyG: 7,
  KeyY: 8, KeyH: 9, KeyU: 10, KeyJ: 11, KeyK: 12, KeyO: 13, KeyL: 14, KeyP: 15,
};
