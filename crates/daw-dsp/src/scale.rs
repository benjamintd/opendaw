//! Scale (`daw://builtin/scale`, PRD 0019 §2.3): puts notes in a scale.
//!
//! It keeps nothing. A note that passes keeps its ID, so its note-off finds it whatever the
//! settings are by then, and the note-off of one that was dropped finds nothing.

use crate::instruments::NoteEvent;
use crate::midi_fx::{MidiBlock, MidiEffectNode, MidiEvent, MidiEventBuf};
use crate::node::{DspNode, clamp_param, enum_choice, whole};
use daw_model::limits::{MAX_MIDI_VALUE, RENDER_QUANTUM_SAMPLES};
use daw_model::plugins::{
    PluginDescriptor, SCALE_MASKS, URI_BUILTIN_SCALE, find_builtin, scale_mode, scale_params,
};

/// `daw://builtin/scale`
#[derive(Clone, Debug)]
pub struct ScaleNode {
    descriptor: &'static PluginDescriptor,
    root: i32,
    /// Bit `i` is `i` semitones above the root.
    mask: u16,
    mode: u32,
    transpose_st: i32,
}

impl Default for ScaleNode {
    fn default() -> Self {
        Self::new()
    }
}

impl ScaleNode {
    pub fn new() -> Self {
        let descriptor = find_builtin(URI_BUILTIN_SCALE).expect("scale descriptor exists");
        let mut node = Self {
            descriptor,
            root: 0,
            mask: SCALE_MASKS[0],
            mode: scale_mode::SNAP_DOWN,
            transpose_st: 0,
        };
        for param in descriptor.params.iter() {
            node.set_param(param.param_id, param.default);
        }
        node
    }

    /// What a pitch becomes, or `None` if the note is dropped.
    /// `web/src/audio/shared/midiFx.ts` has the same rule.
    fn map(&self, pitch: u8) -> Option<u8> {
        let pitch = i32::from(pitch) + self.transpose_st;
        let step = (pitch - self.root).rem_euclid(12);
        let is_in = |step: i32| self.mask & (1 << step.rem_euclid(12)) != 0;
        // Every scale has its root, so both end.
        let down = (0..12).find(|d| is_in(step - d)).unwrap_or(0);
        let up = (0..12).find(|d| is_in(step + d)).unwrap_or(0);
        let mapped = match self.mode {
            scale_mode::SNAP_UP => pitch + up,
            // The nearest; of two, the one towards the nearest root.
            scale_mode::FOLD if up < down || (up == down && step > 6) => pitch + up,
            scale_mode::FILTER if down != 0 => return None,
            _ => pitch - down,
        };
        (0..=i32::from(MAX_MIDI_VALUE))
            .contains(&mapped)
            .then_some(mapped as u8)
    }
}

impl DspNode for ScaleNode {
    fn descriptor(&self) -> &PluginDescriptor {
        self.descriptor
    }

    fn reset(&mut self) {}

    fn set_param(&mut self, param_id: u32, value: f32) {
        let Some(value) = clamp_param(self.descriptor, param_id, value) else {
            return;
        };
        match param_id {
            scale_params::ROOT => self.root = whole(value),
            scale_params::SCALE => {
                self.mask = SCALE_MASKS[(enum_choice(value) as usize).min(SCALE_MASKS.len() - 1)];
            }
            scale_params::MODE => self.mode = enum_choice(value),
            scale_params::TRANSPOSE_ST => self.transpose_st = whole(value),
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

impl MidiEffectNode for ScaleNode {
    fn process_midi(
        &mut self,
        _block: &MidiBlock,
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
                    let Some(pitch) = self.map(pitch) else {
                        continue;
                    };
                    NoteEvent::On {
                        note_id,
                        pitch,
                        velocity,
                    }
                }
                off => off,
            };
            out.push(MidiEvent { kind, ..*event });
        }
    }
}
