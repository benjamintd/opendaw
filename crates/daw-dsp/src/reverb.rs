//! Built-in Deterministic 8-Channel Hadamard FDN Stereo Reverb
//! (`daw://builtin/reverb`, ADR 0004 §2.1.1).
//!
//! Features:
//! - Stereo pre-delay up to `100 ms` (`4_800` samples) in power-of-2 ring buffer (`8_192`)
//! - 8 mutually prime delay lines (`4_096` power-of-2 capacity each; `~197 KB`/instance,
//!   `16` instances = `3.15 MB` <= `4.10 MB` budget!)
//! - Normalized 8×8 orthogonal Hadamard feedback mixing matrix (`1 / sqrt(8)`)
//! - Per-line 1-pole damping LPFs (`damping_hz`)
//! - Uniform RT60 feedback gain scaling controlled by `room_size_pct` (`5..100%`)
//! - Pure-Rust `libm`, zero FMA (`mul_add`), explicit `< 1e-20` denormal flushing.

use crate::math::flush_denormal;
use crate::node::{DspNode, SmoothedParam};
use core::f32::consts::PI;
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, RENDER_QUANTUM_SAMPLES};
use daw_model::plugins::{PluginDescriptor, URI_BUILTIN_REVERB, find_builtin, reverb_params};
use std::mem::MaybeUninit;
use std::ptr;

const SAMPLE_RATE: f32 = CANONICAL_SAMPLE_RATE_HZ as f32;
const FDN_CHANNELS: usize = 8;
const FDN_LINE_CAP: usize = 4_096;
const FDN_LINE_MASK: usize = FDN_LINE_CAP - 1;
const PRE_DELAY_CAP: usize = 8_192;
const PRE_DELAY_MASK: usize = PRE_DELAY_CAP - 1;

/// `1.0 / sqrt(8.0)` — exact normalization factor for the 8×8 Hadamard matrix.
const HADAMARD_NORM: f32 = 0.353_553_38;

/// Eight mutually prime delay lengths (samples @ 48 kHz, ~23 ms to ~69 ms)
/// chosen for dense, metallic-free diffusion.
const FDN_DELAY_LENGTHS: [usize; FDN_CHANNELS] = [1117, 1361, 1627, 1933, 2267, 2609, 2953, 3299];

/// Deterministic 8-channel Hadamard FDN stereo reverb (`daw://builtin/reverb`).
///
/// Do not construct by value on the stack (`~197 KB`); construct via [`ReverbNode::new_boxed`]
/// or initialize directly in-place via [`ReverbNode::init_in_place`].
pub struct ReverbNode {
    pre_l: [f32; PRE_DELAY_CAP],
    pre_r: [f32; PRE_DELAY_CAP],
    pre_pos: usize,

    lines: [[f32; FDN_LINE_CAP]; FDN_CHANNELS],
    line_pos: [usize; FDN_CHANNELS],
    lp: [f32; FDN_CHANNELS],

    room_size_pct: SmoothedParam,
    damping_hz: SmoothedParam,
    pre_delay_ms: SmoothedParam,
    mix_pct: SmoothedParam,
}

impl ReverbNode {
    /// Initializes a `ReverbNode` directly inside heap-allocated uninitialized storage
    /// without placing the FDN delay lines on the stack.
    ///
    /// # Safety
    /// `dst` must point to valid, aligned, exclusively owned uninitialized memory for `ReverbNode`.
    pub unsafe fn init_in_place(dst: *mut Self) {
        // SAFETY: Caller guarantees `dst` is valid, aligned, and writable.
        unsafe {
            ptr::write_bytes(
                ptr::addr_of_mut!((*dst).pre_l).cast::<f32>(),
                0,
                PRE_DELAY_CAP,
            );
            ptr::write_bytes(
                ptr::addr_of_mut!((*dst).pre_r).cast::<f32>(),
                0,
                PRE_DELAY_CAP,
            );
            ptr::addr_of_mut!((*dst).pre_pos).write(0);
            ptr::write_bytes(
                ptr::addr_of_mut!((*dst).lines).cast::<f32>(),
                0,
                FDN_CHANNELS * FDN_LINE_CAP,
            );
            ptr::addr_of_mut!((*dst).line_pos).write([0; FDN_CHANNELS]);
            ptr::addr_of_mut!((*dst).lp).write([0.0; FDN_CHANNELS]);
            ptr::addr_of_mut!((*dst).room_size_pct).write(SmoothedParam::new(50.0));
            ptr::addr_of_mut!((*dst).damping_hz).write(SmoothedParam::new(5000.0));
            ptr::addr_of_mut!((*dst).pre_delay_ms).write(SmoothedParam::new(15.0));
            ptr::addr_of_mut!((*dst).mix_pct).write(SmoothedParam::new(20.0));
        }
    }

    /// Allocates and initializes a `ReverbNode` directly on the heap.
    pub fn new_boxed() -> Box<Self> {
        let mut uninit: Box<MaybeUninit<Self>> = Box::new_uninit();
        // SAFETY: `uninit` points to heap-allocated, aligned storage for `ReverbNode`.
        unsafe {
            Self::init_in_place(uninit.as_mut_ptr());
            uninit.assume_init()
        }
    }

    /// Returns `true` when all FDN delay lines, pre-delay buffers, and damping LPFs are exact `0.0`.
    pub fn is_state_zero(&self) -> bool {
        self.lp.iter().all(|&s| s == 0.0)
            && self.pre_l.iter().all(|&s| s == 0.0)
            && self.pre_r.iter().all(|&s| s == 0.0)
            && self.lines.iter().all(|l| l.iter().all(|&s| s == 0.0))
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
            reverb_params::ROOM_SIZE_PCT => &mut self.room_size_pct,
            reverb_params::DAMPING_HZ => &mut self.damping_hz,
            reverb_params::PRE_DELAY_MS => &mut self.pre_delay_ms,
            reverb_params::MIX_PCT => &mut self.mix_pct,
            _ => return,
        };

        if immediate {
            slot.set_immediate(clamped);
        } else {
            slot.set_target(clamped);
        }
    }
}

#[inline]
fn room_size_to_rt60_sec(room_size_pct: f32) -> f32 {
    // Smooth perceptual mapping: 5% -> ~0.20 s, 50% -> ~1.28 s, 100% -> ~5.00 s.
    let norm = ((room_size_pct - 5.0) / 95.0).clamp(0.0, 1.0);
    0.20 + 4.80 * (norm * norm)
}

#[inline]
fn compute_line_gains(room_size_pct: f32) -> [f32; FDN_CHANNELS] {
    let rt60_samples = room_size_to_rt60_sec(room_size_pct) * SAMPLE_RATE;
    let mut gains = [0.0f32; FDN_CHANNELS];
    for (k, &len) in FDN_DELAY_LENGTHS.iter().enumerate() {
        let g = libm::powf(10.0, -3.0 * (len as f32) / rt60_samples);
        gains[k] = g.clamp(0.05, 0.985);
    }
    gains
}

#[inline]
fn damping_alpha(freq_hz: f32) -> f32 {
    let a = 1.0 - libm::expf(-2.0 * PI * (freq_hz / SAMPLE_RATE));
    a.clamp(0.0, 1.0)
}

/// Applies the orthonormal 8×8 Walsh-Hadamard transform in-place (`H_8 / sqrt(8)`).
#[inline]
fn hadamard8_inplace(x: &mut [f32; FDN_CHANNELS]) {
    // Stage 1 (stride 1)
    let a0 = x[0] + x[1];
    let a1 = x[0] - x[1];
    let a2 = x[2] + x[3];
    let a3 = x[2] - x[3];
    let a4 = x[4] + x[5];
    let a5 = x[4] - x[5];
    let a6 = x[6] + x[7];
    let a7 = x[6] - x[7];

    // Stage 2 (stride 2)
    let b0 = a0 + a2;
    let b1 = a1 + a3;
    let b2 = a0 - a2;
    let b3 = a1 - a3;
    let b4 = a4 + a6;
    let b5 = a5 + a7;
    let b6 = a4 - a6;
    let b7 = a5 - a7;

    // Stage 3 (stride 4) + orthonormal scale
    x[0] = (b0 + b4) * HADAMARD_NORM;
    x[1] = (b1 + b5) * HADAMARD_NORM;
    x[2] = (b2 + b6) * HADAMARD_NORM;
    x[3] = (b3 + b7) * HADAMARD_NORM;
    x[4] = (b0 - b4) * HADAMARD_NORM;
    x[5] = (b1 - b5) * HADAMARD_NORM;
    x[6] = (b2 - b6) * HADAMARD_NORM;
    x[7] = (b3 - b7) * HADAMARD_NORM;
}

impl DspNode for ReverbNode {
    fn descriptor(&self) -> &PluginDescriptor {
        find_builtin(URI_BUILTIN_REVERB).expect("reverb built-in descriptor exists")
    }

    fn reset(&mut self) {
        self.pre_l.fill(0.0);
        self.pre_r.fill(0.0);
        self.pre_pos = 0;
        for line in &mut self.lines {
            line.fill(0.0);
        }
        self.line_pos = [0; FDN_CHANNELS];
        self.lp = [0.0; FDN_CHANNELS];
        self.room_size_pct.finish_block();
        self.damping_hz.finish_block();
        self.pre_delay_ms.finish_block();
        self.mix_pct.finish_block();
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
        let gains_start = compute_line_gains(self.room_size_pct.current);
        let gains_end = compute_line_gains(self.room_size_pct.target);
        let mut d_gains = [0.0f32; FDN_CHANNELS];
        for k in 0..FDN_CHANNELS {
            d_gains[k] = (gains_end[k] - gains_start[k]) * (1.0 / RENDER_QUANTUM_SAMPLES as f32);
        }

        let damp_start = damping_alpha(self.damping_hz.current);
        let damp_end = damping_alpha(self.damping_hz.target);
        let d_damp = (damp_end - damp_start) * (1.0 / RENDER_QUANTUM_SAMPLES as f32);

        let pre_start = self.pre_delay_ms.current * (SAMPLE_RATE * 0.001);
        let pre_end = self.pre_delay_ms.target * (SAMPLE_RATE * 0.001);
        let d_pre = (pre_end - pre_start) * (1.0 / RENDER_QUANTUM_SAMPLES as f32);

        let mix_start = self.mix_pct.current * 0.01;
        let mix_end = self.mix_pct.target * 0.01;
        let d_mix = (mix_end - mix_start) * (1.0 / RENDER_QUANTUM_SAMPLES as f32);

        let mut gains = gains_start;
        let mut damp = damp_start;
        let mut pre_s = pre_start;
        let mut mix = mix_start;
        let mut pre_pos = self.pre_pos;
        let mut line_pos = self.line_pos;
        let mut lp = self.lp;

        for i in 0..RENDER_QUANTUM_SAMPLES {
            for k in 0..FDN_CHANNELS {
                gains[k] += d_gains[k];
            }
            damp += d_damp;
            pre_s += d_pre;
            mix += d_mix;

            let dry_l = left[i];
            let dry_r = right[i];

            // Pre-delay stereo ring buffer (supports 0 ms cleanly via write-before-read).
            self.pre_l[pre_pos] = flush_denormal(dry_l);
            self.pre_r[pre_pos] = flush_denormal(dry_r);

            let pd_int = pre_s as usize;
            let pd_frac = pre_s - (pd_int as f32);
            let p0 = pre_pos.wrapping_sub(pd_int) & PRE_DELAY_MASK;
            let p1 = pre_pos.wrapping_sub(pd_int + 1) & PRE_DELAY_MASK;
            let in_l = self.pre_l[p0] + (self.pre_l[p1] - self.pre_l[p0]) * pd_frac;
            let in_r = self.pre_r[p0] + (self.pre_r[p1] - self.pre_r[p0]) * pd_frac;
            pre_pos = (pre_pos + 1) & PRE_DELAY_MASK;

            // Read 8 FDN delay lines and apply per-line 1-pole damping LPFs.
            let mut tap = [0.0f32; FDN_CHANNELS];
            for k in 0..FDN_CHANNELS {
                let rpos = line_pos[k].wrapping_sub(FDN_DELAY_LENGTHS[k]) & FDN_LINE_MASK;
                let raw = self.lines[k][rpos];
                lp[k] = flush_denormal(lp[k] + damp * (raw - lp[k]));
                tap[k] = lp[k];
            }

            // Stereo wet output tap from the 8 channels before feedback mixing.
            let wet_l = (tap[0] + tap[2] - tap[4] - tap[6]) * 0.5;
            let wet_r = (tap[1] + tap[3] - tap[5] - tap[7]) * 0.5;

            // Orthogonal Hadamard diffusion + per-line decay gain + stereo input injection.
            let mut mixed = tap;
            hadamard8_inplace(&mut mixed);

            let inj_l = in_l * 0.35;
            let inj_r = in_r * 0.35;
            let inj = [inj_l, inj_r, inj_l, inj_r, inj_l, inj_r, inj_l, inj_r];

            for k in 0..FDN_CHANNELS {
                let next_val = flush_denormal(inj[k] + mixed[k] * gains[k]);
                self.lines[k][line_pos[k]] = next_val;
                line_pos[k] = (line_pos[k] + 1) & FDN_LINE_MASK;
            }

            let dry_mix = 1.0 - mix;
            left[i] = dry_l * dry_mix + wet_l * mix;
            right[i] = dry_r * dry_mix + wet_r * mix;
        }

        self.pre_pos = pre_pos;
        self.line_pos = line_pos;
        self.lp = lp;
        self.room_size_pct.finish_block();
        self.damping_hz.finish_block();
        self.pre_delay_ms.finish_block();
        self.mix_pct.finish_block();
    }
}
