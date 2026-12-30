//! Arpeggiator (`daw://builtin/arp`, PRD 0019 §2.3).
//!
//! While the song plays, steps fall on its beat grid, so a render is the same from any start.
//! While it stands still, the grid starts with the first key.

use crate::instruments::NoteEvent;
use crate::midi_fx::{MidiBlock, MidiCut, MidiEffectNode, MidiEvent, MidiEventBuf};
use crate::node::{DspNode, clamp_param, enum_choice};
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, MAX_MIDI_VALUE, RENDER_QUANTUM_SAMPLES};
use daw_model::plugins::{
    ARP_RATE_BEATS, PluginDescriptor, URI_BUILTIN_ARP, arp_params, arp_retrigger, arp_style,
    arp_velocity, find_builtin,
};

/// Keys of one chord. Any further ones are silent.
const MAX_KEYS: usize = 32;
/// More than `MAX_KEYS`, so that a step can always end an older note to make room.
const MAX_SOUNDING: usize = 48;

const SAMPLES_PER_MINUTE: f64 = 60.0 * CANONICAL_SAMPLE_RATE_HZ as f64;
/// In samples: a step this little after a sample still belongs to it.
const ROUNDING: f64 = 1e-3;
/// In quarter notes. A bigger step between two quanta is a jump, not a tempo change.
const MAX_DRIFT_BEATS: f64 = 0.01;
/// Steps between two accents when all notes play together.
const CHORD_ACCENT_STEPS: i64 = 4;

#[derive(Copy, Clone, Debug, Default)]
struct Key {
    id: u32,
    pitch: u8,
    velocity: u8,
    live: bool,
    held: bool,
    /// No step has come since it was pressed.
    waiting: bool,
}

#[derive(Copy, Clone, Debug, Default)]
struct Sounding {
    id: u32,
    /// The key it comes from.
    key_id: u32,
    /// From the start of the block.
    samples_left: u32,
    live: bool,
}

/// A step of the grid.
struct Step {
    index: i64,
    beat: f64,
    /// Samples into the block.
    offset: u8,
}

/// `daw://builtin/arp`
#[derive(Clone, Debug)]
pub struct ArpNode {
    descriptor: &'static PluginDescriptor,
    style: u32,
    rate: usize,
    gate_pct: f32,
    octaves: usize,
    swing_pct: f32,
    latch: bool,
    retrigger: u32,
    velocity_mode: u32,
    fixed_vel: u8,

    /// In the order in which they were pressed.
    keys: [Key; MAX_KEYS],
    key_len: usize,
    /// The oldest first.
    sounding: [Sounding; MAX_SOUNDING],
    sounding_len: usize,
    /// Steps that played since the chord began, and since the last reset.
    phrase_steps: i64,
    all_steps: i64,
    /// Every step up to here has had its turn.
    passed_beat: f64,
    /// Where the next block starts if nothing jumps.
    next_beat: Option<f64>,
}

impl Default for ArpNode {
    fn default() -> Self {
        Self::new()
    }
}

impl ArpNode {
    pub fn new() -> Self {
        let descriptor = find_builtin(URI_BUILTIN_ARP).expect("arp descriptor exists");
        let mut node = Self {
            descriptor,
            style: arp_style::UP,
            rate: 0,
            gate_pct: 0.0,
            octaves: 1,
            swing_pct: 0.0,
            latch: false,
            retrigger: arp_retrigger::NOTE,
            velocity_mode: arp_velocity::INPUT,
            fixed_vel: 1,
            keys: [Key::default(); MAX_KEYS],
            key_len: 0,
            sounding: [Sounding::default(); MAX_SOUNDING],
            sounding_len: 0,
            phrase_steps: 0,
            all_steps: 0,
            passed_beat: 0.0,
            next_beat: None,
        };
        for param in descriptor.params.iter() {
            node.set_param(param.param_id, param.default);
        }
        node
    }

    /// Where a step is: every second one waits for the swing.
    fn step_beat(&self, index: i64) -> f64 {
        let pair = 2.0 * ARP_RATE_BEATS[self.rate];
        let late = if index.rem_euclid(2) == 1 {
            f64::from(self.swing_pct) * 0.01
        } else {
            0.0
        };
        (index.div_euclid(2) as f64 + late) * pair
    }

    /// The first step at or after `beat`.
    fn first_step_from(&self, beat: f64) -> i64 {
        let pair = 2.0 * ARP_RATE_BEATS[self.rate];
        let mut index = 2 * libm::floor(beat / pair) as i64 - 1;
        while self.step_beat(index) < beat {
            index += 1;
        }
        index
    }

    /// The next step before `last_beat`, in a block that starts at `start_beat`.
    fn next_step(
        &self,
        block_len: u8,
        start_beat: f64,
        last_beat: f64,
        samples_per_beat: f64,
    ) -> Option<Step> {
        let mut index = self.first_step_from(self.passed_beat);
        if self.step_beat(index) <= self.passed_beat {
            index += 1;
        }
        let beat = self.step_beat(index);
        if beat > last_beat {
            return None;
        }
        // Rounded up, because the compiler rounds the notes of a chord down: the chord is there
        // before its first step.
        let samples = libm::ceil((beat - start_beat) * samples_per_beat - ROUNDING);
        Some(Step {
            index,
            beat,
            offset: samples.clamp(0.0, f64::from(block_len - 1)) as u8,
        })
    }

    fn keep_keys(&mut self, keep: impl Fn(&Key) -> bool) {
        let mut len = 0;
        for i in 0..self.key_len {
            if keep(&self.keys[i]) {
                self.keys[len] = self.keys[i];
                len += 1;
            }
        }
        self.key_len = len;
    }

    fn end_sounding(&mut self, i: usize, offset: u8, out: &mut MidiEventBuf) {
        let note = self.sounding[i];
        self.sounding.copy_within(i + 1..self.sounding_len, i);
        self.sounding_len -= 1;
        let sent = out.push(MidiEvent {
            offset,
            kind: NoteEvent::Off { note_id: note.id },
            live: note.live,
        });
        debug_assert!(sent, "every note-on keeps room for its note-off");
    }

    fn cut(&mut self, cut: MidiCut, offset: u8, out: &mut MidiEventBuf) {
        for i in (0..self.sounding_len).rev() {
            let note = self.sounding[i];
            let is_held = self.keys[..self.key_len]
                .iter()
                .any(|k| k.held && k.id == note.key_id);
            if (if note.live { cut.live } else { cut.song }) || (cut.latched && !is_held) {
                self.end_sounding(i, offset, out);
            }
        }
        self.keep_keys(|k| {
            !(if k.live { cut.live } else { cut.song }) && !(cut.latched && !k.held)
        });
    }

    /// Returns whether this is the first key after silence.
    fn take_event(&mut self, event: &MidiEvent) -> bool {
        match event.kind {
            NoteEvent::On {
                note_id,
                pitch,
                velocity,
            } => {
                let was_silent = self.key_len == 0;
                if self.keys[..self.key_len].iter().all(|k| !k.held) {
                    // A new chord takes over from a latched one.
                    self.keep_keys(|k| k.waiting);
                    self.phrase_steps = 0;
                }
                if self.key_len < MAX_KEYS {
                    self.keys[self.key_len] = Key {
                        id: note_id,
                        pitch: pitch.min(MAX_MIDI_VALUE),
                        velocity,
                        live: event.live,
                        held: true,
                        waiting: true,
                    };
                    self.key_len += 1;
                }
                was_silent
            }
            NoteEvent::Off { note_id } => {
                if let Some(i) = self.keys[..self.key_len]
                    .iter()
                    .position(|k| k.id == note_id)
                {
                    self.keys[i].held = false;
                    // A short tap on a key is still heard: it stays for the next step.
                    let latch = self.latch;
                    self.keep_keys(|k| k.held || latch || (k.live && k.waiting));
                }
                false
            }
        }
    }

    fn play_step(
        &mut self,
        step: &Step,
        block: &MidiBlock,
        samples_per_beat: f64,
        out: &mut MidiEventBuf,
        next_note_id: &mut u32,
    ) {
        // The chord, each pitch once.
        let mut chord = [Key::default(); MAX_KEYS];
        let mut n = 0;
        for key in &self.keys[..self.key_len] {
            if chord[..n].iter().all(|k| k.pitch != key.pitch) {
                chord[n] = *key;
                n += 1;
            }
        }
        if n == 0 {
            return;
        }
        let chord = &mut chord[..n];
        if self.style != arp_style::ORDER {
            chord.sort_unstable_by_key(|k| k.pitch);
        }

        // Counts on through chords, and in the song from its start.
        let running = if block.beat.is_some() {
            step.index
        } else {
            self.all_steps
        };
        let count = match self.retrigger {
            arp_retrigger::OFF => running,
            arp_retrigger::BAR => {
                let bar = libm::floor(step.beat / block.beats_per_bar + 1e-9) * block.beats_per_bar;
                step.index - self.first_step_from(bar - 1e-9)
            }
            _ => self.phrase_steps,
        };
        self.phrase_steps += 1;
        self.all_steps += 1;

        let notes = (n * self.octaves) as i64;
        let back_and_forth = (2 * notes - 2).max(1);
        let rising = |i: i64| if i < notes { i } else { 2 * notes - 2 - i };
        let (choice, round) = match self.style {
            arp_style::DOWN => (notes - 1 - count.rem_euclid(notes), notes),
            arp_style::UP_DOWN => (rising(count.rem_euclid(back_and_forth)), back_and_forth),
            arp_style::DOWN_UP => (
                notes - 1 - rising(count.rem_euclid(back_and_forth)),
                back_and_forth,
            ),
            arp_style::RANDOM => (
                (split_mix_64(block.seed, running as u64) % notes as u64) as i64,
                notes,
            ),
            arp_style::CHORD => (
                count.rem_euclid(self.octaves as i64) * n as i64,
                CHORD_ACCENT_STEPS,
            ),
            _ => (count.rem_euclid(notes), notes),
        };
        let choice = choice as usize;
        let octave = (choice / n) as u32;
        let picked = if self.style == arp_style::CHORD {
            &chord[..]
        } else {
            &chord[choice % n..=choice % n]
        };

        let interval = self.step_beat(step.index + 1) - step.beat;
        let gate = interval * f64::from(self.gate_pct) * 0.01 * samples_per_beat;
        let samples_left = u32::from(step.offset) + (gate as u32).max(1);
        let offset = block.offset + step.offset;
        for key in picked {
            // Room for the end of the note that has to go if too many sound.
            if !out.has_room_for_note(self.sounding_len) {
                break;
            }
            if self.sounding_len == MAX_SOUNDING {
                let end = self.sounding[0].samples_left.min(u32::from(step.offset));
                self.end_sounding(0, block.offset + end as u8, out);
            }
            let mut pitch = u32::from(key.pitch) + 12 * octave;
            while pitch > u32::from(MAX_MIDI_VALUE) {
                pitch -= 12;
            }
            let velocity = match self.velocity_mode {
                arp_velocity::FIXED => self.fixed_vel,
                arp_velocity::ACCENT => accented(key.velocity, count.rem_euclid(round) == 0),
                _ => key.velocity,
            };
            let note_id = *next_note_id;
            *next_note_id = next_note_id.wrapping_add(1);
            out.push(MidiEvent {
                offset,
                kind: NoteEvent::On {
                    note_id,
                    pitch: pitch as u8,
                    velocity,
                },
                live: key.live,
            });
            self.sounding[self.sounding_len] = Sounding {
                id: note_id,
                key_id: key.id,
                samples_left,
                live: key.live,
            };
            self.sounding_len += 1;
        }

        for key in &mut self.keys[..self.key_len] {
            key.waiting = false;
        }
        if !self.latch {
            self.keep_keys(|k| k.held);
        }
    }
}

/// A quarter louder on the accent, and a quarter softer elsewhere.
/// `web/src/audio/shared/graphReader.ts` has the same rule.
fn accented(velocity: u8, accent: bool) -> u8 {
    let velocity = u32::from(velocity) * if accent { 5 } else { 3 } / 4;
    velocity.clamp(1, u32::from(MAX_MIDI_VALUE)) as u8
}

/// The `index`th number of the SplitMix64 sequence of `seed`.
fn split_mix_64(seed: u64, index: u64) -> u64 {
    let mut z = seed.wrapping_add(index.wrapping_add(1).wrapping_mul(0x9E37_79B9_7F4A_7C15));
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

impl DspNode for ArpNode {
    fn descriptor(&self) -> &PluginDescriptor {
        self.descriptor
    }

    fn reset(&mut self) {
        self.key_len = 0;
        self.sounding_len = 0;
        self.phrase_steps = 0;
        self.all_steps = 0;
        self.passed_beat = 0.0;
        self.next_beat = None;
    }

    fn set_param(&mut self, param_id: u32, value: f32) {
        let Some(value) = clamp_param(self.descriptor, param_id, value) else {
            return;
        };
        match param_id {
            arp_params::STYLE => self.style = enum_choice(value),
            arp_params::RATE => {
                self.rate = (enum_choice(value) as usize).min(ARP_RATE_BEATS.len() - 1);
            }
            arp_params::GATE_PCT => self.gate_pct = value,
            arp_params::OCTAVES => self.octaves = enum_choice(value).max(1) as usize,
            arp_params::SWING_PCT => self.swing_pct = value,
            arp_params::LATCH => self.latch = value >= 0.5,
            arp_params::RETRIGGER => self.retrigger = enum_choice(value),
            arp_params::VELOCITY_MODE => self.velocity_mode = enum_choice(value),
            arp_params::FIXED_VEL => self.fixed_vel = enum_choice(value) as u8,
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

impl MidiEffectNode for ArpNode {
    fn process_midi(
        &mut self,
        block: &MidiBlock,
        input: &[MidiEvent],
        out: &mut MidiEventBuf,
        next_note_id: &mut u32,
    ) {
        let samples_per_beat = SAMPLES_PER_MINUTE / f64::from(block.bpm);
        let len = u32::from(block.len);
        // How far the last sample of the block reaches; what comes after rounds up to the next.
        let reach = (f64::from(len) - 1.0 + ROUNDING) / samples_per_beat;

        let mut start_beat = block.beat.or(self.next_beat).unwrap_or(0.0);
        let goes_on = self
            .next_beat
            .is_some_and(|b| libm::fabs(b - start_beat) < MAX_DRIFT_BEATS);
        if !goes_on || block.cut.song {
            self.passed_beat = start_beat - (1.0 - ROUNDING) / samples_per_beat;
        }

        self.cut(block.cut, block.offset, out);
        if !self.latch {
            self.keep_keys(|k| k.held || (k.live && k.waiting));
        }

        let mut events = input.iter().peekable();
        loop {
            let step = self.next_step(block.len, start_beat, start_beat + reach, samples_per_beat);
            // At one sample, the notes come first and then the step.
            let is_due = |event: &&MidiEvent| {
                step.as_ref()
                    .is_none_or(|s| event.offset <= block.offset + s.offset)
            };
            if let Some(event) = events.next_if(is_due) {
                if self.take_event(event) && block.beat.is_none() {
                    let into_block = f64::from(event.offset - block.offset);
                    start_beat = -into_block / samples_per_beat;
                    self.passed_beat = -0.5 / samples_per_beat;
                }
            } else if let Some(step) = step {
                self.passed_beat = step.beat;
                self.play_step(&step, block, samples_per_beat, out, next_note_id);
            } else {
                break;
            }
        }

        for i in (0..self.sounding_len).rev() {
            let left = self.sounding[i].samples_left;
            if left < len {
                self.end_sounding(i, block.offset + left as u8, out);
            } else {
                self.sounding[i].samples_left = left - len;
            }
        }
        if block.cut.latched {
            // An effect before this one may have ended its notes just now.
            self.keep_keys(|k| k.held);
        }
        self.passed_beat = start_beat + reach;
        self.next_beat = Some(start_beat + f64::from(len) / samples_per_beat);
    }
}
