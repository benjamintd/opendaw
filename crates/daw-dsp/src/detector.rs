//! Low and high cut in front of the detector of a compressor or gate (PRD 0016 §2.1c).
//!
//! They shape only what the detector hears: a low cut keeps the sub-bass from pumping, and a high
//! cut picks the kick out of a drum loop. 12 dB per octave each.

use crate::instruments::filter::{Svf, SvfCoefs, cutoff_to_g};
use crate::node::SmoothedParam;
use core::f32::consts::SQRT_2;
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, RENDER_QUANTUM_SAMPLES};
use daw_model::plugins::{SC_HPF_OFF_HZ, SC_LPF_OFF_HZ};

pub(crate) type Block = [f32; RENDER_QUANTUM_SAMPLES];

#[derive(Clone, Debug)]
pub(crate) struct DetectorFilter {
    pub low_cut_hz: SmoothedParam,
    pub high_cut_hz: SmoothedParam,
    low_cut: [Svf; 2],
    high_cut: [Svf; 2],
}

fn coefs(hz: f32) -> SvfCoefs {
    SvfCoefs::new(cutoff_to_g(hz / CANONICAL_SAMPLE_RATE_HZ as f32), SQRT_2)
}

impl DetectorFilter {
    pub fn new() -> Self {
        Self {
            low_cut_hz: SmoothedParam::new(SC_HPF_OFF_HZ),
            high_cut_hz: SmoothedParam::new(SC_LPF_OFF_HZ),
            low_cut: [Svf::default(); 2],
            high_cut: [Svf::default(); 2],
        }
    }

    pub fn reset(&mut self) {
        self.low_cut = [Svf::default(); 2];
        self.high_cut = [Svf::default(); 2];
        self.low_cut_hz.finish_block();
        self.high_cut_hz.finish_block();
    }

    pub fn is_zero(&self) -> bool {
        self.low_cut.iter().chain(&self.high_cut).all(Svf::is_zero)
    }

    /// What the detector hears of `key`, or `None` if both filters are off.
    pub fn process(&mut self, key: [&Block; 2]) -> Option<[Block; 2]> {
        self.low_cut_hz.finish_block();
        self.high_cut_hz.finish_block();
        let low = self.low_cut_hz.target > SC_HPF_OFF_HZ;
        let high = self.high_cut_hz.target < SC_LPF_OFF_HZ;
        // A filter that is off starts from rest when it comes back.
        if !low {
            self.low_cut = [Svf::default(); 2];
        }
        if !high {
            self.high_cut = [Svf::default(); 2];
        }
        if !low && !high {
            return None;
        }
        let low_coefs = coefs(self.low_cut_hz.target);
        let high_coefs = coefs(self.high_cut_hz.target);
        let mut out = [*key[0], *key[1]];
        for (channel, block) in out.iter_mut().enumerate() {
            for x in block.iter_mut() {
                // A fault upstream must not stay in the filter.
                let mut y = if x.is_finite() { *x } else { 0.0 };
                if low {
                    y = self.low_cut[channel].step(y, low_coefs).high;
                }
                if high {
                    y = self.high_cut[channel].step(y, high_coefs).low;
                }
                *x = y;
            }
        }
        Some(out)
    }
}
