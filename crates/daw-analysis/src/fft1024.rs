//! A 1024-point FFT that gives the same bits on every machine: no SIMD, no FMA, and sines from
//! `libm`.

use std::f64::consts::PI;

const SIZE: usize = 1_024;

pub struct Fft1024 {
    /// `e^(-2πik / SIZE)` for the first half turn.
    cos: Vec<f64>,
    sin: Vec<f64>,
}

impl Fft1024 {
    pub fn new() -> Self {
        let angle = |k: usize| -2.0 * PI * (k as f64) / (SIZE as f64);
        Self {
            cos: (0..SIZE / 2).map(|k| libm::cos(angle(k))).collect(),
            sin: (0..SIZE / 2).map(|k| libm::sin(angle(k))).collect(),
        }
    }

    /// In-place radix-2 transform of `SIZE` complex values, without scaling.
    pub fn forward(&self, re: &mut [f64], im: &mut [f64]) {
        assert!(re.len() == SIZE && im.len() == SIZE);
        for i in 0..SIZE {
            let j = i.reverse_bits() >> (usize::BITS - SIZE.trailing_zeros());
            if i < j {
                re.swap(i, j);
                im.swap(i, j);
            }
        }
        let mut half = 1;
        while half < SIZE {
            let stride = SIZE / 2 / half;
            for (re, im) in re
                .chunks_exact_mut(2 * half)
                .zip(im.chunks_exact_mut(2 * half))
            {
                let (re_a, re_b) = re.split_at_mut(half);
                let (im_a, im_b) = im.split_at_mut(half);
                for k in 0..half {
                    let (cos, sin) = (self.cos[k * stride], self.sin[k * stride]);
                    let re_t = re_b[k] * cos - im_b[k] * sin;
                    let im_t = re_b[k] * sin + im_b[k] * cos;
                    re_b[k] = re_a[k] - re_t;
                    im_b[k] = im_a[k] - im_t;
                    re_a[k] += re_t;
                    im_a[k] += im_t;
                }
            }
            half *= 2;
        }
    }
}
