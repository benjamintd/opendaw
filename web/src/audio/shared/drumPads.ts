/** The 16 pads of `daw://builtin/drums`; `daw_model::drum_kit` is the source (ADR 0016 §2.2.A). */
import raw from "../../../../crates/daw-model/tests/vectors/drum_pads_v1.json";
import type { GraphNote } from "./graphReader.ts";

export interface DrumPad {
  /** Start of the keys of its parameters, such as `kick_pan`. */
  key: string;
  name: string;
  /** Root of its recording in the acoustic kit. */
  acoustic_root: number;
}

export const DRUM_PADS: readonly DrumPad[] = raw.pads;
export const FIRST_PAD_PITCH = raw.first_pitch;
export const MAX_PAD_SAMPLE_FRAMES = raw.max_sample_frames;
/** Of all the pad samples of a song together, decoded. */
export const MAX_PAD_SAMPLES_BYTES = raw.max_samples_bytes;
/** `drum_params::KIT`, and its value for the acoustic kit. */
export const KIT_PARAM = 12;
export const ACOUSTIC = 1;

/** Notes on pads as notes of the kit's recordings; a recording can serve several pads. */
export function kitNotes(notes: readonly GraphNote[]): GraphNote[] {
  return notes.flatMap(({ pitch, velocity }) => {
    const pad = DRUM_PADS[pitch - FIRST_PAD_PITCH];
    return pad ? [{ pitch: pad.acoustic_root, velocity }] : [];
  });
}
