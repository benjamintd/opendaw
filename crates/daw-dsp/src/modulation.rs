//! Chorus / Flanger / Tremolo (`daw://builtin/mod`, PRD 0016 §2.1).
//!
//! One sine LFO. It runs free and starts over with every seek so that renders repeat, or it is
//! synced and follows the beats of the song. Chorus and flanger move the tap of a short delay
//! line, tremolo moves the gain.

use crate::math::flush_denormal;
use crate::node::{DspNode, SmoothedParam, clamp_param, enum_choice};
use core::f32::consts::PI;
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, RENDER_QUANTUM_SAMPLES};
use daw_model::plugins::{
    PluginDescriptor, URI_BUILTIN_MOD, find_builtin, mod_mode, mod_params, sync_note,
};

const SAMPLES_PER_MS: f32 = CANONICAL_SAMPLE_RATE_HZ as f32 * 0.001;
const INV_QUANTUM: f32 = 1.0 / RENDER_QUANTUM_SAMPLES as f32;

/// 42 ms, 16 KB for both channels.
const DELAY_LEN: usize = 2048;
const DELAY_MASK: usize = DELAY_LEN - 1;

const CHORUS_CENTER_MS: f32 = 14.0;
const CHORUS_SWING_MS: f32 = 7.0;
const FLANGER_MIN_MS: f32 = 0.5;
const FLANGER_SWING_MS: f32 = 3.0;
const FLANGER_FEEDBACK: f32 = 0.6;

const QUANTUM_SECONDS: f32 = RENDER_QUANTUM_SAMPLES as f32 / CANONICAL_SAMPLE_RATE_HZ as f32;
/// The LFO follows the song through smaller steps than this, and crossfades over larger ones.
const MAX_PHASE_STEP: f32 = 0.02;
const _: () =
    assert!(((CHORUS_CENTER_MS + CHORUS_SWING_MS) * SAMPLES_PER_MS) as usize + 2 < DELAY_LEN);

/// What one mode does during a quantum: ramps between where the LFO is before and after it.
#[derive(Copy, Clone)]
struct Voice {
    delay_l: SmoothedParam,
    delay_r: SmoothedParam,
    feedback: f32,
    /// `None` for the modes that read the delay line.
    tremolo: Option<SmoothedParam>,
}

/// `[left, right]` positions of the LFO, in `-1..=1`. Right is a quarter ahead.
type Lfo = [f32; 2];

fn lfo(phase: f32) -> Lfo {
    let angle = 2.0 * PI * phase;
    [libm::sinf(angle), libm::cosf(angle)]
}

impl Voice {
    fn new(mode: u32, from: Lfo, to: Lfo, depth: SmoothedParam) -> Self {
        let delay = |at: fn(f32, f32) -> f32, channel: usize| SmoothedParam {
            current: at(from[channel], depth.current) * SAMPLES_PER_MS,
            target: at(to[channel], depth.target) * SAMPLES_PER_MS,
        };
        match mode {
            mod_mode::CHORUS => Self {
                delay_l: delay(chorus_ms, 0),
                delay_r: delay(chorus_ms, 1),
                feedback: 0.0,
                tremolo: None,
            },
            mod_mode::FLANGER => Self {
                delay_l: delay(flanger_ms, 0),
                delay_r: delay(flanger_ms, 1),
                feedback: FLANGER_FEEDBACK,
                tremolo: None,
            },
            _ => Self {
                delay_l: SmoothedParam::new(1.0),
                delay_r: SmoothedParam::new(1.0),
                feedback: 0.0,
                // Both channels together, or it would be a panner.
                tremolo: Some(SmoothedParam {
                    current: tremolo_gain(from[0], depth.current),
                    target: tremolo_gain(to[0], depth.target),
                }),
            },
        }
    }
}

fn chorus_ms(lfo: f32, depth: f32) -> f32 {
    CHORUS_CENTER_MS + CHORUS_SWING_MS * depth * lfo
}

fn flanger_ms(lfo: f32, depth: f32) -> f32 {
    FLANGER_MIN_MS + FLANGER_SWING_MS * depth * (1.0 + lfo)
}

fn tremolo_gain(lfo: f32, depth: f32) -> f32 {
    1.0 - depth * 0.5 * (1.0 - lfo)
}

/// Do not construct on the stack of the audio thread (16 KB): use [`ModNode::new_boxed`].
#[derive(Clone, Debug)]
pub struct ModNode {
    descriptor: &'static PluginDescriptor,
    mode: u32,
    next_mode: u32,
    rate_hz: SmoothedParam,
    depth_pct: SmoothedParam,
    mix_pct: SmoothedParam,
    sync: u32,
    bpm: f32,
    /// Song position at the start of the next quantum, while the song plays.
    beat: Option<f64>,
    phase: f32,
    write_pos: usize,
    delay_l: [f32; DELAY_LEN],
    delay_r: [f32; DELAY_LEN],
}

impl Default for ModNode {
    fn default() -> Self {
        Self::new()
    }
}

impl ModNode {
    pub fn new() -> Self {
        let descriptor = find_builtin(URI_BUILTIN_MOD).expect("mod descriptor exists");
        let param = |id| SmoothedParam::default_of(descriptor, id);
        let mode = enum_choice(param(mod_params::MODE).target);
        Self {
            descriptor,
            mode,
            next_mode: mode,
            rate_hz: param(mod_params::RATE_HZ),
            depth_pct: param(mod_params::DEPTH_PCT),
            mix_pct: param(mod_params::MIX_PCT),
            sync: sync_note::FREE,
            bpm: 120.0,
            beat: None,
            phase: 0.0,
            write_pos: 0,
            delay_l: [0.0; DELAY_LEN],
            delay_r: [0.0; DELAY_LEN],
        }
    }

    pub fn new_boxed() -> Box<Self> {
        Box::new(Self::new())
    }

    /// Returns `true` when the delay line has decayed to exact `0.0`.
    pub fn is_state_zero(&self) -> bool {
        self.delay_l.iter().chain(&self.delay_r).all(|&s| s == 0.0)
    }

    fn apply_param(&mut self, param_id: u32, value: f32, immediate: bool) {
        let Some(value) = clamp_param(self.descriptor, param_id, value) else {
            return;
        };
        match param_id {
            mod_params::MODE => {
                self.next_mode = enum_choice(value);
                if immediate {
                    self.mode = self.next_mode;
                }
            }
            mod_params::RATE_HZ => self.rate_hz.set(value, immediate),
            mod_params::DEPTH_PCT => self.depth_pct.set(value, immediate),
            mod_params::MIX_PCT => self.mix_pct.set(value, immediate),
            mod_params::SYNC => self.sync = enum_choice(value),
            _ => {}
        }
    }

    /// Moves the LFO on by one quantum. Returns the phases before and after, and where the old
    /// movement would have ended if the song made the LFO jump.
    fn advance_lfo(&mut self) -> (f32, f32, Option<[f32; 2]>) {
        let was = self.phase;
        let beats = sync_note::beats(self.sync);
        let turns = match beats {
            None => self.rate_hz.target * QUANTUM_SECONDS,
            Some(beats) => self.bpm / (60.0 * beats) * QUANTUM_SECONDS,
        };
        let mut from = was;
        let mut to = was + turns;
        let mut jumped_from = None;
        if let (Some(beats), Some(beat)) = (beats, self.beat) {
            let notes = beat / f64::from(beats);
            let start = (notes - libm::floor(notes)) as f32;
            let error = start - was;
            let error = error - libm::roundf(error);
            if error.abs() > MAX_PHASE_STEP {
                jumped_from = Some([was, was + turns]);
                from = start;
            }
            to = start + turns;
        }
        self.phase = to - libm::floorf(to);
        (from, self.phase, jumped_from)
    }

    fn finish_params(&mut self) {
        self.mode = self.next_mode;
        self.rate_hz.finish_block();
        self.depth_pct.finish_block();
        self.mix_pct.finish_block();
    }

    /// The wet signal of a voice at sample `i`, for the input `x`.
    #[inline]
    fn wet(&self, voice: &Voice, i: usize, pos: usize, x: [f32; 2]) -> [f32; 2] {
        let t = (i as f32 + 1.0) * INV_QUANTUM;
        let at = |p: SmoothedParam| p.current + (p.target - p.current) * t;
        if let Some(gain) = voice.tremolo {
            let g = at(gain);
            return [x[0] * g, x[1] * g];
        }
        [
            read(&self.delay_l, pos, at(voice.delay_l)),
            read(&self.delay_r, pos, at(voice.delay_r)),
        ]
    }
}

/// Linear interpolation `delay` samples (at least 1) behind `pos`, which is not written yet.
#[inline]
fn read(line: &[f32; DELAY_LEN], pos: usize, delay: f32) -> f32 {
    let whole = delay as usize;
    let frac = delay - whole as f32;
    let a = line[pos.wrapping_sub(whole) & DELAY_MASK];
    let b = line[pos.wrapping_sub(whole + 1) & DELAY_MASK];
    a + (b - a) * frac
}

impl DspNode for ModNode {
    fn descriptor(&self) -> &PluginDescriptor {
        self.descriptor
    }

    fn reset(&mut self) {
        self.phase = 0.0;
        self.write_pos = 0;
        self.delay_l.fill(0.0);
        self.delay_r.fill(0.0);
        self.finish_params();
    }

    fn set_tempo(&mut self, bpm: f32, beat: Option<f64>) {
        if bpm.is_finite() && bpm > 0.0 {
            self.bpm = bpm;
        }
        self.beat = beat;
    }

    fn set_param(&mut self, param_id: u32, value: f32) {
        self.apply_param(param_id, value, false);
    }

    fn set_param_immediate(&mut self, param_id: u32, value: f32) {
        self.apply_param(param_id, value, true);
    }

    fn process_stereo(
        &mut self,
        left: &mut [f32; RENDER_QUANTUM_SAMPLES],
        right: &mut [f32; RENDER_QUANTUM_SAMPLES],
    ) {
        // The fastest LFO turns 10 degrees per quantum, or 26 when it is synced, so a straight
        // line in between will do.
        let (from, to, jumped_from) = self.advance_lfo();
        let (from, to) = (lfo(from), lfo(to));
        let depth = SmoothedParam {
            current: self.depth_pct.current * 0.01,
            target: self.depth_pct.target * 0.01,
        };
        let next = Voice::new(self.next_mode, from, to, depth);
        let previous = (self.mode != self.next_mode || jumped_from.is_some()).then(|| {
            let (from, to) = jumped_from.map_or((from, to), |[a, b]| (lfo(a), lfo(b)));
            Voice::new(self.mode, from, to, depth)
        });

        let mix_step = self.mix_pct.step_per_sample() * 0.01;
        let mut mix = self.mix_pct.current * 0.01;
        let mut pos = self.write_pos;
        for i in 0..RENDER_QUANTUM_SAMPLES {
            mix += mix_step;
            let x = [left[i], right[i]];
            let mut wet = self.wet(&next, i, pos, x);
            if let Some(previous) = &previous {
                let old = self.wet(previous, i, pos, x);
                let t = (i as f32 + 1.0) * INV_QUANTUM;
                wet = [
                    old[0] + (wet[0] - old[0]) * t,
                    old[1] + (wet[1] - old[1]) * t,
                ];
            }
            self.delay_l[pos] = flush_denormal(x[0] + wet[0] * next.feedback);
            self.delay_r[pos] = flush_denormal(x[1] + wet[1] * next.feedback);
            pos = (pos + 1) & DELAY_MASK;
            left[i] = x[0] + (wet[0] - x[0]) * mix;
            right[i] = x[1] + (wet[1] - x[1]) * mix;
        }
        self.write_pos = pos;
        self.finish_params();
    }
}
