//! Velocity (`daw://builtin/velocity`, PRD 0019 §2.3): bends, limits and varies velocities.
//!
//! It keeps no notes: each passes with its ID.

use crate::instruments::NoteEvent;
use crate::midi_fx::{MidiBlock, MidiEffectNode, MidiEvent, MidiEventBuf, split_mix_64};
use crate::node::{DspNode, clamp_param, whole};
use daw_model::limits::{MAX_MIDI_VALUE, RENDER_QUANTUM_SAMPLES};
use daw_model::plugins::{PluginDescriptor, URI_BUILTIN_VELOCITY, find_builtin, velocity_params};

/// How far full drive moves the middle of the curve, of the way to its end.
const DRIVE_DEPTH: f64 = 0.45;

/// `daw://builtin/velocity`
#[derive(Clone, Debug)]
pub struct VelocityNode {
    descriptor: &'static PluginDescriptor,
    out_low: i32,
    out_high: i32,
    drive_pct: i32,
    random: i32,
    fixed_mode: bool,
    /// Notes played while the song stood still: they have no place in it to draw a number from.
    resting_notes: u64,
}

impl Default for VelocityNode {
    fn default() -> Self {
        Self::new()
    }
}

impl VelocityNode {
    pub fn new() -> Self {
        let descriptor = find_builtin(URI_BUILTIN_VELOCITY).expect("velocity descriptor exists");
        let mut node = Self {
            descriptor,
            out_low: 1,
            out_high: 127,
            drive_pct: 0,
            random: 0,
            fixed_mode: false,
            resting_notes: 0,
        };
        for param in descriptor.params.iter() {
            node.set_param(param.param_id, param.default);
        }
        node
    }

    /// Without the random part. `web/src/audio/shared/midiFx.ts` has the same rule.
    fn map(&self, velocity: u8) -> i32 {
        if self.fixed_mode {
            return self.out_high;
        }
        let x = f64::from(velocity.clamp(1, MAX_MIDI_VALUE) - 1) / f64::from(MAX_MIDI_VALUE - 1);
        // Schlick's bias: 0 and 1 stay, and 0.5 becomes `middle`.
        let middle = 0.5 + DRIVE_DEPTH * f64::from(self.drive_pct) / 100.0;
        let bent = x / ((1.0 / middle - 2.0) * (1.0 - x) + 1.0);
        let out = f64::from(self.out_low) + bent * f64::from(self.out_high - self.out_low);
        libm::floor(out + 0.5) as i32
    }

    /// Up to `random` either way. A note of the song gets the same number in every render: it
    /// depends only on the plugin, and on where the note is and its pitch.
    fn jitter(&mut self, block: &MidiBlock, offset: u8, pitch: u8) -> i32 {
        let place = match block.song_sample {
            Some(start) => (start + i64::from(offset - block.offset)) as u64,
            None => {
                self.resting_notes += 1;
                self.resting_notes
            }
        };
        if self.random == 0 {
            return 0;
        }
        let number = split_mix_64(split_mix_64(block.seed, u64::from(pitch)), place);
        (number % (2 * self.random as u64 + 1)) as i32 - self.random
    }
}

impl DspNode for VelocityNode {
    fn descriptor(&self) -> &PluginDescriptor {
        self.descriptor
    }

    fn reset(&mut self) {
        self.resting_notes = 0;
    }

    fn set_param(&mut self, param_id: u32, value: f32) {
        let Some(value) = clamp_param(self.descriptor, param_id, value) else {
            return;
        };
        match param_id {
            velocity_params::OUT_LOW => self.out_low = whole(value),
            velocity_params::OUT_HIGH => self.out_high = whole(value),
            velocity_params::DRIVE => self.drive_pct = whole(value),
            velocity_params::RANDOM => self.random = whole(value),
            velocity_params::FIXED_MODE => self.fixed_mode = value >= 0.5,
            _ => {}
        }
    }

    fn set_param_immediate(&mut self, param_id: u32, value: f32) {
        self.set_param(param_id, value);
    }

    fn process_stereo(
        &mut self,
        _left: &mut [f32; RENDER_QUANTUM_SAMPLES],
        _right: &mut [f32; RENDER_QUANTUM_SAMPLES],
    ) {
    }
}

impl MidiEffectNode for VelocityNode {
    fn process_midi(
        &mut self,
        block: &MidiBlock,
        input: &[MidiEvent],
        out: &mut MidiEventBuf,
        _next_note_id: &mut u32,
    ) {
        for event in input {
            let kind = match event.kind {
                NoteEvent::On {
                    note_id,
                    pitch,
                    velocity,
                } => {
                    let velocity = self.map(velocity) + self.jitter(block, event.offset, pitch);
                    NoteEvent::On {
                        note_id,
                        pitch,
                        velocity: velocity.clamp(1, i32::from(MAX_MIDI_VALUE)) as u8,
                    }
                }
                off => off,
            };
            out.push(MidiEvent { kind, ..*event });
        }
    }
}
