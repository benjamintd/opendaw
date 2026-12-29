//! Sample packs of `daw://builtin/sampler` (ADR 0016 §2.2.B).
//!
//! The zone tables are part of the program, so every client maps a note to the same recording.
//! The recordings are not: each zone is one FLAC file, named by its BLAKE3 hash, that clients
//! fetch from `GET /api/v1/packs/:hash`.

mod acoustic_guitar;
mod electric_piano;
mod fingered_bass;
mod grand_piano;

use crate::AssetHash;

/// One recording: 16-bit stereo FLAC.
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct Zone {
    /// MIDI pitch of the recording.
    pub root: u8,
    pub sample_rate_hz: u32,
    /// Correction added to the pitch, in cents.
    pub tune_cents: f32,
    /// Restores the loudness the recording had before it was normalized.
    pub gain: f32,
    pub frames: u32,
    pub flac_bytes: u32,
    pub flac_hash: AssetHash,
}

#[derive(Copy, Clone, Debug, PartialEq)]
pub struct SamplePack {
    pub key: &'static str,
    pub name: &'static str,
    /// Shown wherever the pack is offered; the license asks for it.
    pub credit: &'static str,
    /// Velocity at which each layer was recorded, ascending.
    pub layer_velocities: &'static [u8],
    /// Pitches from here up ring on after note-off: a piano has no dampers there.
    pub undamped_from: u8,
    /// By root pitch, then by layer. Every root has every layer.
    pub zones: &'static [Zone],
}

impl SamplePack {
    /// Zone of the recording nearest to `pitch` in `layer`.
    pub fn zone_index(&self, pitch: u8, layer: usize) -> usize {
        let layers = self.layer_velocities.len();
        let mut best = 0;
        for root in 0..self.zones.len() / layers {
            let distance = |r: usize| self.zones[r * layers].root.abs_diff(pitch);
            if distance(root) < distance(best) {
                best = root;
            }
        }
        best * layers + layer
    }

    /// The layer recorded nearest to `velocity`.
    pub fn layer(&self, velocity: u8) -> usize {
        let mut best = 0;
        for (i, v) in self.layer_velocities.iter().enumerate() {
            if v.abs_diff(velocity) < self.layer_velocities[best].abs_diff(velocity) {
                best = i;
            }
        }
        best
    }
}

/// `undamped_from` of a pack in which every key has a damper.
const ALL_DAMPED: u8 = 128;

/// Append only: the position is the identity of a pack in songs, and the value of the sampler's
/// `pack` parameter, whose labels are the names.
pub const SAMPLE_PACKS: &[SamplePack] = &[
    SamplePack {
        key: "grand_piano",
        name: "Grand Piano",
        credit: "Salamander Grand Piano, Alexander Holm, CC BY 3.0",
        layer_velocities: &[40, 60, 92, 124],
        undamped_from: 89,
        zones: grand_piano::ZONES,
    },
    SamplePack {
        key: "electric_piano",
        name: "Electric Piano",
        credit: "Based on jRhodes3d, Jeff Learman, CC BY 4.0, github.com/sfzinstruments/jlearman.jRhodes3d",
        layer_velocities: &[32, 60, 84, 104, 122],
        undamped_from: ALL_DAMPED,
        zones: electric_piano::ZONES,
    },
    SamplePack {
        key: "fingered_bass",
        name: "Fingered Bass",
        credit: "Black And Blue Basses, Karoryfer Samples, CC0",
        layer_velocities: &[24, 52, 84, 116],
        undamped_from: ALL_DAMPED,
        zones: fingered_bass::ZONES,
    },
    SamplePack {
        key: "acoustic_guitar",
        name: "Acoustic Guitar",
        credit: "Meta Steel Guitar, Meta Open Sound, CC0",
        layer_velocities: &[36, 76, 114],
        undamped_from: ALL_DAMPED,
        zones: acoustic_guitar::ZONES,
    },
];

const fn hex_digit(c: u8) -> u8 {
    match c {
        b'0'..=b'9' => c - b'0',
        b'a'..=b'f' => c - b'a' + 10,
        _ => panic!("not a lowercase hex digit"),
    }
}

const fn zone(
    root: u8,
    sample_rate_hz: u32,
    tune_cents: f32,
    gain: f32,
    frames: u32,
    flac_bytes: u32,
    flac_hash: &str,
) -> Zone {
    let hex = flac_hash.as_bytes();
    assert!(hex.len() == 64);
    let mut hash = [0u8; 32];
    let mut i = 0;
    while i < 32 {
        hash[i] = hex_digit(hex[2 * i]) << 4 | hex_digit(hex[2 * i + 1]);
        i += 1;
    }
    Zone {
        root,
        sample_rate_hz,
        tune_cents,
        gain,
        frames,
        flac_bytes,
        flac_hash: AssetHash(hash),
    }
}
