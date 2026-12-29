//! State-variable filter.
//!
//! Adapted from mi-plaits-dsp-rs `src/utils/filter.rs`, MIT-licensed code
//! (c) 2014 Emilie Gillet, (c) 2022 Oliver Rockstedt.

use crate::math::flush_denormal;
use core::f32::consts::PI;

/// Highest usable cutoff, in cycles per sample.
pub(crate) const MAX_CUTOFF: f32 = 0.49;

/// `tan(pi * f)`, exact.
#[inline]
pub(crate) fn cutoff_to_g(f: f32) -> f32 {
    libm::tanf(PI * f.clamp(0.0, MAX_CUTOFF))
}

/// `tan(pi * f)`, close enough below 8 kHz and cheap enough for every sample.
#[inline]
pub(crate) fn cutoff_to_g_low(f: f32) -> f32 {
    f * (PI + 0.3736 * PI * PI * PI * f * f)
}

#[derive(Copy, Clone, Debug, Default)]
pub(crate) struct Svf {
    band_state: f32,
    low_state: f32,
}

/// Output of one filter step.
#[derive(Copy, Clone, Debug)]
pub(crate) struct SvfOut {
    pub low: f32,
    pub band: f32,
    pub high: f32,
}

/// Coefficients for a cutoff `g` and damping `r = 1 / Q`.
#[derive(Copy, Clone, Debug)]
pub(crate) struct SvfCoefs {
    g: f32,
    r: f32,
    h: f32,
}

impl SvfCoefs {
    #[inline]
    pub fn new(g: f32, r: f32) -> Self {
        Self {
            g,
            r,
            h: 1.0 / (1.0 + r * g + g * g),
        }
    }
}

impl Svf {
    pub fn is_zero(&self) -> bool {
        self.band_state == 0.0 && self.low_state == 0.0
    }

    #[inline]
    pub fn step(&mut self, input: f32, c: SvfCoefs) -> SvfOut {
        let high = (input - (c.r + c.g) * self.band_state - self.low_state) * c.h;
        let band = c.g * high + self.band_state;
        let low = c.g * band + self.low_state;
        self.band_state = flush_denormal(c.g * high + band);
        self.low_state = flush_denormal(c.g * band + low);
        SvfOut { low, band, high }
    }
}
