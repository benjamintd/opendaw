//! Pure-Rust deterministic streaming WAV encoder (16-bit TPDF dither, 24-bit PCM, 32-bit float).
//!
//! Shared by both `daw-cli` (`daw render`) and `daw-export` WASM so browser and CLI exports
//! produce bit-identical WAV files (PRD 0011 §3.3).

use daw_model::limits::CANONICAL_SAMPLE_RATE_HZ;

/// Fixed SplitMix64 seed for deterministic 16-bit TPDF dither (`"DAW1TPDF"`, PRD 0011 §3.3).
pub const TPDF_SEED: u64 = 0x4441_5731_5450_4446;

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum WavEncoding {
    /// 16-bit signed PCM with deterministic 1-LSB triangular PDF dither.
    Wav16Tpdf,
    /// 24-bit signed little-endian PCM.
    Wav24,
    /// 32-bit IEEE 754 float WAV (format tag 3).
    WavF32,
}

impl WavEncoding {
    pub const fn bits_per_sample(self) -> u16 {
        match self {
            Self::Wav16Tpdf => 16,
            Self::Wav24 => 24,
            Self::WavF32 => 32,
        }
    }

    pub const fn bytes_per_sample(self) -> u32 {
        match self {
            Self::Wav16Tpdf => 2,
            Self::Wav24 => 3,
            Self::WavF32 => 4,
        }
    }

    const fn format_tag(self) -> u16 {
        match self {
            Self::Wav16Tpdf | Self::Wav24 => 1, // WAVE_FORMAT_PCM
            Self::WavF32 => 3,                  // WAVE_FORMAT_IEEE_FLOAT
        }
    }
}

/// Deterministic SplitMix64 PRNG for cross-target bit-exact TPDF dithering.
#[derive(Copy, Clone, Debug)]
struct SplitMix64 {
    state: u64,
}

impl SplitMix64 {
    const fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    #[inline]
    fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    #[inline]
    fn next_uniform_f32(&mut self) -> f32 {
        ((self.next_u64() >> 40) as f32) * (1.0 / 16_777_216.0)
    }
}

/// Streaming stereo WAV encoder supporting incremental chunk encoding with O(1) state.
#[derive(Clone, Debug)]
pub struct WavStreamEncoder {
    encoding: WavEncoding,
    sample_rate_hz: u32,
    rng: SplitMix64,
}

impl WavStreamEncoder {
    pub const fn new(encoding: WavEncoding, sample_rate_hz: u32) -> Self {
        Self {
            encoding,
            sample_rate_hz,
            rng: SplitMix64::new(TPDF_SEED),
        }
    }

    pub const fn new_canonical(encoding: WavEncoding) -> Self {
        Self::new(encoding, CANONICAL_SAMPLE_RATE_HZ)
    }

    /// Builds the canonical 44-byte RIFF/WAVE header for `total_frames` stereo frames.
    pub fn header_bytes(&self, total_frames: u64) -> [u8; 44] {
        let channels: u16 = 2;
        let bits = self.encoding.bits_per_sample();
        let block_align = channels * (bits / 8);
        let byte_rate = self.sample_rate_hz * u32::from(block_align);
        let data_bytes_u64 = total_frames.saturating_mul(u64::from(block_align));
        let data_bytes = data_bytes_u64.min(u64::from(u32::MAX - 36)) as u32;
        let riff_size = data_bytes.saturating_add(36);

        let mut hdr = [0u8; 44];
        hdr[0..4].copy_from_slice(b"RIFF");
        hdr[4..8].copy_from_slice(&riff_size.to_le_bytes());
        hdr[8..12].copy_from_slice(b"WAVE");
        hdr[12..16].copy_from_slice(b"fmt ");
        hdr[16..20].copy_from_slice(&16u32.to_le_bytes());
        hdr[20..22].copy_from_slice(&self.encoding.format_tag().to_le_bytes());
        hdr[22..24].copy_from_slice(&channels.to_le_bytes());
        hdr[24..28].copy_from_slice(&self.sample_rate_hz.to_le_bytes());
        hdr[28..32].copy_from_slice(&byte_rate.to_le_bytes());
        hdr[32..34].copy_from_slice(&block_align.to_le_bytes());
        hdr[34..36].copy_from_slice(&bits.to_le_bytes());
        hdr[36..40].copy_from_slice(b"data");
        hdr[40..44].copy_from_slice(&data_bytes.to_le_bytes());
        hdr
    }

    /// Encodes a stereo planar chunk (`left.len() == right.len()`) into `out`.
    pub fn encode_chunk(&mut self, left: &[f32], right: &[f32], out: &mut Vec<u8>) {
        let frames = left.len().min(right.len());
        let frame_bytes = (self.encoding.bytes_per_sample() as usize) * 2;
        out.reserve(frames.saturating_mul(frame_bytes));

        match self.encoding {
            WavEncoding::Wav16Tpdf => {
                for i in 0..frames {
                    // Exact PRD 0011 §3.3 draw order: (L_u1, L_u2, R_u1, R_u2)
                    let lu1 = self.rng.next_uniform_f32();
                    let lu2 = self.rng.next_uniform_f32();
                    let ru1 = self.rng.next_uniform_f32();
                    let ru2 = self.rng.next_uniform_f32();

                    let dl = lu1 - lu2;
                    let dr = ru1 - ru2;

                    let l = sanitize_unit(left[i]);
                    let r = sanitize_unit(right[i]);
                    let ql = libm::roundf(l * 32_767.0 + dl).clamp(-32_768.0, 32_767.0) as i16;
                    let qr = libm::roundf(r * 32_767.0 + dr).clamp(-32_768.0, 32_767.0) as i16;
                    out.extend_from_slice(&ql.to_le_bytes());
                    out.extend_from_slice(&qr.to_le_bytes());
                }
            }
            WavEncoding::Wav24 => {
                for i in 0..frames {
                    for x in [left[i], right[i]] {
                        let clean = sanitize_unit(x);
                        let scaled = f64::from(clean) * 8_388_607.0;
                        let q = libm::round(scaled).clamp(-8_388_608.0, 8_388_607.0) as i32;
                        let bytes = q.to_le_bytes();
                        out.extend_from_slice(&bytes[0..3]);
                    }
                }
            }
            WavEncoding::WavF32 => {
                for i in 0..frames {
                    let l = if left[i].is_finite() { left[i] } else { 0.0 };
                    let r = if right[i].is_finite() { right[i] } else { 0.0 };
                    out.extend_from_slice(&l.to_le_bytes());
                    out.extend_from_slice(&r.to_le_bytes());
                }
            }
        }
    }
}

#[inline]
fn sanitize_unit(x: f32) -> f32 {
    if x.is_finite() {
        x.clamp(-1.0, 1.0)
    } else {
        0.0
    }
}

/// Encodes an entire planar stereo buffer into a complete RIFF/WAVE byte vector.
pub fn encode_wav_bytes(
    encoding: WavEncoding,
    sample_rate_hz: u32,
    left: &[f32],
    right: &[f32],
) -> Vec<u8> {
    let frames = left.len().min(right.len());
    let mut enc = WavStreamEncoder::new(encoding, sample_rate_hz);
    let mut out = Vec::with_capacity(44 + frames * (encoding.bytes_per_sample() as usize) * 2);
    out.extend_from_slice(&enc.header_bytes(frames as u64));
    enc.encode_chunk(&left[..frames], &right[..frames], &mut out);
    out
}
