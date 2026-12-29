//! Pure-Rust deterministic `libm` math helpers, denormal flushing, pan/fade curves,
//! and FIPS 180-4 SHA-256 for bit-exact cross-target audio hashing.
//!
//! Rules (ADR 0003 §2.6, ADR 0004 §2.2):
//! - NEVER call `f32::mul_add` (hardware FMA differs between native and WASM).
//! - NEVER call `std` `f32::{sin,cos,tan,exp,powf,log,log10,sqrt}` — use `libm` exclusively.
//! - Flush all recursive DSP states `< 1e-20` or non-finite to exact `0.0`.

use core::f32::consts::{FRAC_PI_2, FRAC_PI_4};
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, SILENCE_FLOOR_DB};

/// Flushes subnormal / near-zero (`|x| < 1e-20`) and non-finite (`NaN`, `±Inf`)
/// samples to exact `+0.0_f32` to prevent WASM subnormal CPU spikes and preserve
/// deterministic decay to exact silence.
#[inline]
pub fn flush_denormal(x: f32) -> f32 {
    if !x.is_finite() || x.abs() < 1e-20 {
        0.0
    } else {
        x
    }
}

/// Canonicalizes `-0.0_f32` to `+0.0_f32` (preserving all other finite values bit-for-bit).
#[inline]
pub fn canonical_f32(x: f32) -> f32 {
    if x == 0.0 { 0.0 } else { x }
}

/// Converts gain in dB to linear amplitude with exact silence floor at `<= -96.0 dB`
/// and exact `1.0` at `0.0 dB`.
#[inline]
pub fn db_to_linear(db: f32) -> f32 {
    if !db.is_finite() || db <= SILENCE_FLOOR_DB {
        return 0.0;
    }
    if db == 0.0 {
        return 1.0;
    }
    libm::powf(10.0, db * 0.05)
}

/// Converts gain in dB to linear amplitude without the `-96 dB` silence floor
/// (used for internal plugin math like compressor makeup/gain reduction).
#[inline]
pub fn db_to_linear_unfloored(db: f32) -> f32 {
    if !db.is_finite() {
        return 0.0;
    }
    if db == 0.0 {
        return 1.0;
    }
    libm::powf(10.0, db * 0.05)
}

/// Converts positive linear amplitude to dB (clamped at `-200.0 dB` for `<= 1e-10`).
#[inline]
pub fn linear_to_db(linear: f32) -> f32 {
    if !linear.is_finite() || linear <= 1e-10 {
        -200.0
    } else {
        20.0 * libm::log10f(linear)
    }
}

/// One-pole smoothing coefficient that covers 63% of the way in `time_ms`.
#[inline]
pub(crate) fn one_pole_coeff(time_ms: f32) -> f32 {
    libm::expf(-1000.0 / (time_ms * CANONICAL_SAMPLE_RATE_HZ as f32))
}

/// Constant-power `-3 dB` center pan law (ADR 0001 §2.3):
/// `angle = (pan + 1.0) * FRAC_PI_4`, returns `(cosf(angle), sinf(angle))`.
/// - `pan = -1.0` => `(1.0, 0.0)` (exact hard left)
/// - `pan =  0.0` => `(0.70710677, 0.70710677)` (`-3.0103 dB` center, `L² + R² = 1.0`)
/// - `pan = +1.0` => `(0.0, 1.0)` (exact hard right)
#[inline]
pub fn constant_power_pan(pan: f32) -> (f32, f32) {
    let p = if pan.is_finite() {
        pan.clamp(-1.0, 1.0)
    } else {
        0.0
    };
    if p == -1.0 {
        return (1.0, 0.0);
    }
    if p == 1.0 {
        return (0.0, 1.0);
    }
    let angle = (p + 1.0) * FRAC_PI_4;
    (libm::cosf(angle), libm::sinf(angle))
}

/// Stereo balance pan law for `Bus` and `Master` tracks (`0 dB` unity at center `pan == 0.0`,
/// smooth quarter-cosine rolloff on the attenuated side):
/// - `pan = -1.0` => `(1.0, 0.0)`
/// - `pan =  0.0` => `(1.0, 1.0)` (exact unity passthrough)
/// - `pan = +1.0` => `(0.0, 1.0)`
#[inline]
pub fn stereo_balance_pan(pan: f32) -> (f32, f32) {
    let p = if pan.is_finite() {
        pan.clamp(-1.0, 1.0)
    } else {
        0.0
    };
    if p == 0.0 {
        (1.0, 1.0)
    } else if p <= -1.0 {
        (1.0, 0.0)
    } else if p >= 1.0 {
        (0.0, 1.0)
    } else if p < 0.0 {
        (1.0, libm::cosf(-p * FRAC_PI_2))
    } else {
        (libm::cosf(p * FRAC_PI_2), 1.0)
    }
}

/// Equal-power quarter-sine fade-in gain (ADR 0001 §2.3):
/// `t = (i + 0.5) / fade_len`, `libm::sinf(t * FRAC_PI_2)`.
#[inline]
pub fn equal_power_fade_in(i: u32, fade_len: u32) -> f32 {
    if fade_len == 0 {
        return 1.0;
    }
    let t = (i as f32 + 0.5) / (fade_len as f32);
    libm::sinf(t * FRAC_PI_2)
}

/// Equal-power quarter-sine fade-out gain (ADR 0001 §2.3):
/// `t = (i + 0.5) / fade_len`, `libm::cosf(t * FRAC_PI_2)`.
#[inline]
pub fn equal_power_fade_out(i: u32, fade_len: u32) -> f32 {
    if fade_len == 0 {
        return 1.0;
    }
    let t = (i as f32 + 0.5) / (fade_len as f32);
    libm::cosf(t * FRAC_PI_2)
}

/// Pure-Rust FIPS 180-4 SHA-256 hasher (zero external dependencies, bit-exact across
/// native and `wasm32`).
#[derive(Clone, Debug)]
pub struct Sha256 {
    state: [u32; 8],
    block: [u8; 64],
    block_len: usize,
    total_bytes: u64,
}

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

impl Default for Sha256 {
    fn default() -> Self {
        Self::new()
    }
}

impl Sha256 {
    pub const fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
                0x5be0cd19,
            ],
            block: [0u8; 64],
            block_len: 0,
            total_bytes: 0,
        }
    }

    pub fn update(&mut self, mut data: &[u8]) {
        self.total_bytes = self.total_bytes.wrapping_add(data.len() as u64);

        if self.block_len > 0 {
            let need = 64 - self.block_len;
            if data.len() < need {
                self.block[self.block_len..self.block_len + data.len()].copy_from_slice(data);
                self.block_len += data.len();
                return;
            }
            self.block[self.block_len..64].copy_from_slice(&data[..need]);
            let block = self.block;
            self.compress(&block);
            self.block_len = 0;
            data = &data[need..];
        }

        while data.len() >= 64 {
            let mut chunk = [0u8; 64];
            chunk.copy_from_slice(&data[..64]);
            self.compress(&chunk);
            data = &data[64..];
        }

        if !data.is_empty() {
            self.block[..data.len()].copy_from_slice(data);
            self.block_len = data.len();
        }
    }

    pub fn finalize(mut self) -> [u8; 32] {
        let bit_len = self.total_bytes.wrapping_mul(8);
        self.block[self.block_len] = 0x80;
        self.block_len += 1;

        if self.block_len > 56 {
            self.block[self.block_len..64].fill(0);
            let block = self.block;
            self.compress(&block);
            self.block_len = 0;
        }

        self.block[self.block_len..56].fill(0);
        self.block[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.block;
        self.compress(&block);

        let mut out = [0u8; 32];
        for (i, &word) in self.state.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }

    pub fn digest(data: &[u8]) -> [u8; 32] {
        let mut h = Self::new();
        h.update(data);
        h.finalize()
    }

    fn compress(&mut self, block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;

        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        self.state[0] = self.state[0].wrapping_add(a);
        self.state[1] = self.state[1].wrapping_add(b);
        self.state[2] = self.state[2].wrapping_add(c);
        self.state[3] = self.state[3].wrapping_add(d);
        self.state[4] = self.state[4].wrapping_add(e);
        self.state[5] = self.state[5].wrapping_add(f);
        self.state[6] = self.state[6].wrapping_add(g);
        self.state[7] = self.state[7].wrapping_add(h);
    }
}

/// Computes canonical planar stereo `f32` LE SHA-256 hash (`-0.0_f32 -> +0.0_f32`,
/// feeding all `left` samples then all `right` samples as IEEE-754 little-endian bytes).
pub fn hash_planar_stereo_f32(left: &[f32], right: &[f32]) -> [u8; 32] {
    let mut h = Sha256::new();
    for &s in left {
        h.update(&canonical_f32(s).to_le_bytes());
    }
    for &s in right {
        h.update(&canonical_f32(s).to_le_bytes());
    }
    h.finalize()
}

/// Formats a 32-byte SHA-256 digest as lowercase 64-character hex.
pub fn sha256_hex(digest: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for &b in digest {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}
