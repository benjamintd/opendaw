//! Built-in Stereo Feedback Delay (`daw://builtin/delay`, ADR 0004 §2.1.1).
//!
//! Features:
//! - Independent Left/Right delay lines up to `2_000 ms` (`96_000` samples/ch)
//! - Linear fractional-sample interpolation with per-quantum delay smoothing
//! - 1-pole low-pass `high_cut_hz` filter in the feedback path
//! - Optional tempo sync: one note length for both sides (PRD 0016 §2.1c)
//! - Feedback (`0..95%`) and wet/dry `mix_pct` (`0..100%`)
//! - Pre-allocated fixed-size ring buffers (heap-initialized in-place, never placed on stack).

use crate::math::flush_denormal;
use crate::node::{DspNode, SmoothedParam, enum_choice};
use core::f32::consts::PI;
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, RENDER_QUANTUM_SAMPLES};
use daw_model::plugins::{
    PluginDescriptor, URI_BUILTIN_DELAY, delay_params, find_builtin, sync_note,
};
use std::mem::MaybeUninit;
use std::ptr;

const SAMPLE_RATE: f32 = CANONICAL_SAMPLE_RATE_HZ as f32;
const MAX_DELAY_MS: f32 = 2000.0;
const MAX_DELAY_SAMPLES: usize = (MAX_DELAY_MS as usize * CANONICAL_SAMPLE_RATE_HZ as usize) / 1000; // 96_000

/// Ring buffer length per channel (`96_004` samples => safely holds `96_000` delay + interp tap).
pub const DELAY_BUF_LEN: usize = MAX_DELAY_SAMPLES + 4;

/// A synced time glides to a new tempo when it is this close, and crossfades to it otherwise.
const SYNC_GLIDE_RANGE_MS: f32 = 10.0;
/// Fastest glide per quantum. It bends the pitch of the echoes by 3 % at most.
const SYNC_GLIDE_STEP_MS: f32 = 0.03 * RENDER_QUANTUM_SAMPLES as f32 * 1000.0 / SAMPLE_RATE;

/// The delay of a note length, or `None` for a free time. A note that is longer than the buffer
/// is halved until it fits, which keeps the echoes on the grid.
pub fn synced_delay_ms(note: u32, bpm: f32) -> Option<f32> {
    let mut ms = sync_note::beats(note)? * 60_000.0 / bpm;
    while ms > MAX_DELAY_MS {
        ms *= 0.5;
    }
    Some(ms)
}

/// Parallel L/R feedback delay with 1-pole feedback high-cut (`daw://builtin/delay`).
///
/// Do not construct by value on the stack (`~768 KB`); construct via [`DelayNode::new_boxed`]
/// or initialize directly in-place via [`DelayNode::init_in_place`].
pub struct DelayNode {
    buf_l: [f32; DELAY_BUF_LEN],
    buf_r: [f32; DELAY_BUF_LEN],
    write_pos: usize,
    lp_l: f32,
    lp_r: f32,

    time_l_ms: SmoothedParam,
    time_r_ms: SmoothedParam,
    feedback_pct: SmoothedParam,
    high_cut_hz: SmoothedParam,
    mix_pct: SmoothedParam,

    sync: u32,
    bpm: f32,
    /// Where the taps are while synced.
    synced_ms: Option<f32>,
    /// The next quantum takes over the synced time at once.
    snap_sync: bool,
}

impl DelayNode {
    /// Initializes a `DelayNode` directly inside heap-allocated uninitialized storage
    /// without placing the 768 KB delay buffers on the stack.
    ///
    /// # Safety
    /// `dst` must point to valid, aligned, exclusively owned uninitialized memory for `DelayNode`.
    pub unsafe fn init_in_place(dst: *mut Self) {
        // SAFETY: Caller guarantees `dst` is valid, aligned, and writable.
        unsafe {
            let bl = ptr::addr_of_mut!((*dst).buf_l).cast::<f32>();
            ptr::write_bytes(bl, 0, DELAY_BUF_LEN);
            let br = ptr::addr_of_mut!((*dst).buf_r).cast::<f32>();
            ptr::write_bytes(br, 0, DELAY_BUF_LEN);
            ptr::addr_of_mut!((*dst).write_pos).write(0);
            ptr::addr_of_mut!((*dst).lp_l).write(0.0);
            ptr::addr_of_mut!((*dst).lp_r).write(0.0);
            ptr::addr_of_mut!((*dst).time_l_ms).write(SmoothedParam::new(250.0));
            ptr::addr_of_mut!((*dst).time_r_ms).write(SmoothedParam::new(375.0));
            ptr::addr_of_mut!((*dst).feedback_pct).write(SmoothedParam::new(35.0));
            ptr::addr_of_mut!((*dst).high_cut_hz).write(SmoothedParam::new(6000.0));
            ptr::addr_of_mut!((*dst).mix_pct).write(SmoothedParam::new(25.0));
            ptr::addr_of_mut!((*dst).sync).write(sync_note::FREE);
            ptr::addr_of_mut!((*dst).bpm).write(120.0);
            ptr::addr_of_mut!((*dst).synced_ms).write(None);
            ptr::addr_of_mut!((*dst).snap_sync).write(true);
        }
    }

    /// Allocates and initializes a `DelayNode` directly on the heap.
    pub fn new_boxed() -> Box<Self> {
        let mut uninit: Box<MaybeUninit<Self>> = Box::new_uninit();
        // SAFETY: `uninit` points to heap-allocated, aligned storage for `DelayNode`.
        unsafe {
            Self::init_in_place(uninit.as_mut_ptr());
            uninit.assume_init()
        }
    }

    /// Returns `true` when all delay buffer samples and feedback LP states are exact `0.0`.
    pub fn is_state_zero(&self) -> bool {
        self.lp_l == 0.0
            && self.lp_r == 0.0
            && self.buf_l.iter().all(|&s| s == 0.0)
            && self.buf_r.iter().all(|&s| s == 0.0)
    }

    fn apply_param(&mut self, param_id: u32, value: f32, immediate: bool) {
        if !value.is_finite() {
            return;
        }
        let desc = self.descriptor();
        let Some(pd) = desc.param_by_id(param_id) else {
            return;
        };
        let clamped = value.clamp(pd.min, pd.max);

        let slot = match param_id {
            delay_params::TIME_L_MS => &mut self.time_l_ms,
            delay_params::TIME_R_MS => &mut self.time_r_ms,
            delay_params::FEEDBACK_PCT => &mut self.feedback_pct,
            delay_params::HIGH_CUT_HZ => &mut self.high_cut_hz,
            delay_params::MIX_PCT => &mut self.mix_pct,
            delay_params::SYNC => {
                self.sync = enum_choice(clamped);
                self.snap_sync |= immediate;
                return;
            }
            _ => return,
        };

        if immediate {
            slot.set_immediate(clamped);
        } else {
            slot.set_target(clamped);
        }
    }
}

impl DelayNode {
    /// The times of the next quantum in ms for left and right. A jump holds the new times, and
    /// comes with the old ones in samples to crossfade from.
    fn next_times(&mut self) -> (SmoothedParam, SmoothedParam, Option<[f32; 2]>) {
        let note = synced_delay_ms(self.sync, self.bpm);
        if self.snap_sync {
            self.snap_sync = false;
            self.synced_ms = note;
        }
        let was = self.synced_ms;
        self.synced_ms = note;
        let fade_from = match (was, note) {
            (None, None) => return (self.time_l_ms, self.time_r_ms, None),
            (Some(was), Some(note)) if (note - was).abs() <= SYNC_GLIDE_RANGE_MS => {
                let step = (note - was).clamp(-SYNC_GLIDE_STEP_MS, SYNC_GLIDE_STEP_MS);
                let next = if step == note - was { note } else { was + step };
                self.synced_ms = Some(next);
                let glide = SmoothedParam {
                    current: was,
                    target: next,
                };
                return (glide, glide, None);
            }
            (Some(was), _) => [was, was],
            (None, Some(_)) => [self.time_l_ms.current, self.time_r_ms.current],
        };
        let hold = |free: SmoothedParam| SmoothedParam::new(note.unwrap_or(free.target));
        (
            hold(self.time_l_ms),
            hold(self.time_r_ms),
            Some(fade_from.map(|ms| ms * (SAMPLE_RATE * 0.001))),
        )
    }
}

#[inline]
fn high_cut_alpha(freq_hz: f32) -> f32 {
    let a = 1.0 - libm::expf(-2.0 * PI * (freq_hz / SAMPLE_RATE));
    a.clamp(0.0, 1.0)
}

#[inline]
fn read_interp(buf: &[f32; DELAY_BUF_LEN], write_pos: usize, delay_samples: f32) -> f32 {
    let d_int = delay_samples as usize;
    let frac = delay_samples - (d_int as f32);

    let idx0 = if write_pos >= d_int {
        write_pos - d_int
    } else {
        write_pos + DELAY_BUF_LEN - d_int
    };
    let idx1 = if idx0 == 0 {
        DELAY_BUF_LEN - 1
    } else {
        idx0 - 1
    };

    let s0 = buf[idx0];
    let s1 = buf[idx1];
    s0 + (s1 - s0) * frac
}

impl DspNode for DelayNode {
    fn descriptor(&self) -> &PluginDescriptor {
        find_builtin(URI_BUILTIN_DELAY).expect("delay built-in descriptor exists")
    }

    fn reset(&mut self) {
        self.buf_l.fill(0.0);
        self.buf_r.fill(0.0);
        self.write_pos = 0;
        self.lp_l = 0.0;
        self.lp_r = 0.0;
        self.time_l_ms.finish_block();
        self.time_r_ms.finish_block();
        self.feedback_pct.finish_block();
        self.high_cut_hz.finish_block();
        self.mix_pct.finish_block();
        self.snap_sync = true;
    }

    fn set_tempo(&mut self, bpm: f32, _beat: Option<f64>) {
        if bpm.is_finite() && bpm > 0.0 {
            self.bpm = bpm;
        }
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
        let (time_l, time_r, fade_from) = self.next_times();
        let dl_start = time_l.current * (SAMPLE_RATE * 0.001);
        let dl_end = time_l.target * (SAMPLE_RATE * 0.001);
        let d_dl = (dl_end - dl_start) * (1.0 / RENDER_QUANTUM_SAMPLES as f32);

        let dr_start = time_r.current * (SAMPLE_RATE * 0.001);
        let dr_end = time_r.target * (SAMPLE_RATE * 0.001);
        let d_dr = (dr_end - dr_start) * (1.0 / RENDER_QUANTUM_SAMPLES as f32);

        let fb_start = self.feedback_pct.current * 0.01;
        let fb_end = self.feedback_pct.target * 0.01;
        let d_fb = (fb_end - fb_start) * (1.0 / RENDER_QUANTUM_SAMPLES as f32);

        let alpha_start = high_cut_alpha(self.high_cut_hz.current);
        let alpha_end = high_cut_alpha(self.high_cut_hz.target);
        let d_alpha = (alpha_end - alpha_start) * (1.0 / RENDER_QUANTUM_SAMPLES as f32);

        let mix_start = self.mix_pct.current * 0.01;
        let mix_end = self.mix_pct.target * 0.01;
        let d_mix = (mix_end - mix_start) * (1.0 / RENDER_QUANTUM_SAMPLES as f32);

        let mut dl = dl_start;
        let mut dr = dr_start;
        let mut fb = fb_start;
        let mut alpha = alpha_start;
        let mut mix = mix_start;
        let mut wpos = self.write_pos;
        let mut lp_l = self.lp_l;
        let mut lp_r = self.lp_r;

        for i in 0..RENDER_QUANTUM_SAMPLES {
            dl += d_dl;
            dr += d_dr;
            fb += d_fb;
            alpha += d_alpha;
            mix += d_mix;

            let dry_l = left[i];
            let dry_r = right[i];

            let mut wet_l = read_interp(&self.buf_l, wpos, dl);
            let mut wet_r = read_interp(&self.buf_r, wpos, dr);
            if let Some([old_l, old_r]) = fade_from {
                let t = (i as f32 + 1.0) * (1.0 / RENDER_QUANTUM_SAMPLES as f32);
                let was_l = read_interp(&self.buf_l, wpos, old_l);
                let was_r = read_interp(&self.buf_r, wpos, old_r);
                wet_l = was_l + (wet_l - was_l) * t;
                wet_r = was_r + (wet_r - was_r) * t;
            }

            lp_l = flush_denormal(lp_l + alpha * (wet_l - lp_l));
            lp_r = flush_denormal(lp_r + alpha * (wet_r - lp_r));

            self.buf_l[wpos] = flush_denormal(dry_l + lp_l * fb);
            self.buf_r[wpos] = flush_denormal(dry_r + lp_r * fb);

            wpos += 1;
            if wpos == DELAY_BUF_LEN {
                wpos = 0;
            }

            let dry_mix = 1.0 - mix;
            left[i] = dry_l * dry_mix + wet_l * mix;
            right[i] = dry_r * dry_mix + wet_r * mix;
        }

        self.write_pos = wpos;
        self.lp_l = lp_l;
        self.lp_r = lp_r;
        self.time_l_ms.finish_block();
        self.time_r_ms.finish_block();
        self.feedback_pct.finish_block();
        self.high_cut_hz.finish_block();
        self.mix_pct.finish_block();
    }
}
