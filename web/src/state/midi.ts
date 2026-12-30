/** Web MIDI parsing for instruments and controller mappings (ADR 0009, PRD 0021 §2.1). */

export type MidiEvent =
  | { kind: "on"; channel: number; pitch: number; velocity: number }
  | { kind: "off"; channel: number; pitch: number }
  | { kind: "cc"; channel: number; controller: number; value: number } // 0..119 (incl. 64 sustain)
  | { kind: "pitch_bend"; channel: number; value: number } // -8192..+8191
  | { kind: "all_off"; channel: number };

export const SUSTAIN_PEDAL_CC = 64;
const MAX_CHANNEL_CC = 119;
const ALL_SOUND_OFF = 120;
const ALL_NOTES_OFF = 123;
const PITCH_BEND_CENTER = 8192;

/** `null` for messages that neither instruments nor mappings use (e.g. clock, aftertouch). Channels are 1 to 16. */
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
      if (a <= MAX_CHANNEL_CC) return { kind: "cc", channel, controller: a, value: b };
      return a === ALL_SOUND_OFF || a === ALL_NOTES_OFF ? { kind: "all_off", channel } : null;
    case 0xe0:
      return { kind: "pitch_bend", channel, value: ((b << 7) | a) - PITCH_BEND_CENTER };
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
