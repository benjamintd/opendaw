//! The 16 pads of `daw://builtin/drums` (ADR 0016 §2.2.A): their names, their own settings and
//! the recordings of the acoustic kit. The only place that lists them; the web app reads
//! `tests/vectors/drum_pads_v1.json`.

use crate::packs::{SAMPLE_PACKS, SamplePack};
use crate::plugins::drum_pad;
use std::borrow::Cow;

/// Most frames of a sample that is put on a pad: 4 seconds. Such samples stay in the memory of
/// the audio thread as a whole.
pub const MAX_PAD_SAMPLE_FRAMES: u64 = 192_000;

/// Most decoded bytes (`f32`) of all the pad samples of a song. A stereo sample of 4 seconds
/// takes 1.5 MB.
pub const MAX_PAD_SAMPLES_BYTES: u64 = 24 * 1024 * 1024;

/// Decoded size of a pad sample in the memory of the audio thread.
pub const fn pad_sample_bytes(frames: u64, channels: u8) -> u64 {
    frames * channels as u64 * 4
}

#[derive(Copy, Clone, Debug, PartialEq)]
pub struct DrumPad {
    /// Name of the pad in parameter keys and project files.
    pub key: &'static str,
    pub name: &'static str,
    /// Root of the recording in the acoustic kit.
    pub acoustic_root: u8,
    /// Semitones added to that recording. The kit has two toms, and the pads have six.
    pub acoustic_tune_st: f32,
}

const fn pad(
    key: &'static str,
    name: &'static str,
    acoustic_root: u8,
    acoustic_tune_st: f32,
) -> DrumPad {
    DrumPad {
        key,
        name,
        acoustic_root,
        acoustic_tune_st,
    }
}

/// From `drum_pad::FIRST_PITCH` up.
pub const DRUM_PADS: [DrumPad; drum_pad::COUNT] = [
    pad("kick", "Kick", drum_pad::KICK, 0.0),
    pad("rim", "Rim", drum_pad::RIM, 0.0),
    pad("snare", "Snare", drum_pad::SNARE, 0.0),
    pad("clap", "Clap", drum_pad::CLAP, 0.0),
    pad("snare_2", "Snare 2", drum_pad::SNARE_2, 0.0),
    pad("tom_1", "Tom 1", drum_pad::TOM_2, -3.0),
    pad("hat_closed", "Closed hat", drum_pad::HAT_CLOSED, 0.0),
    pad("tom_2", "Tom 2", drum_pad::TOM_2, 0.0),
    pad("hat_pedal", "Pedal hat", drum_pad::HAT_PEDAL, 0.0),
    pad("tom_3", "Tom 3", drum_pad::TOM_2, 3.0),
    pad("hat_open", "Open hat", drum_pad::HAT_OPEN, 0.0),
    pad("tom_4", "Tom 4", drum_pad::TOM_5, -2.0),
    pad("tom_5", "Tom 5", drum_pad::TOM_5, 0.0),
    pad("crash", "Crash", drum_pad::CRASH, 0.0),
    pad("tom_6", "Tom 6", drum_pad::TOM_5, 3.0),
    pad("ride", "Ride", drum_pad::RIDE, 0.0),
];

/// Index of a pad by its key.
pub fn pad_by_key(key: &str) -> Option<usize> {
    DRUM_PADS.iter().position(|p| p.key == key)
}

/// The pack with the recordings of the acoustic kit.
pub const ACOUSTIC_KIT: &str = "acoustic_kit";

/// Index of the acoustic kit in `SAMPLE_PACKS`.
pub fn acoustic_kit() -> (usize, &'static SamplePack) {
    SAMPLE_PACKS
        .iter()
        .enumerate()
        .find(|(_, p)| p.key == ACOUSTIC_KIT)
        .expect("the acoustic kit is registered")
}

/// Values of `drum_params::KIT`.
#[allow(clippy::module_inception)]
pub mod drum_kit {
    pub const ELECTRONIC: u32 = 0;
    pub const ACOUSTIC: u32 = 1;
}

pub(crate) const KIT_LABELS: &[Cow<'static, str>] =
    &[Cow::Borrowed("Electronic"), Cow::Borrowed("Acoustic")];

pub(crate) const CHOKE_LABELS: &[Cow<'static, str>] = &[
    Cow::Borrowed("Off"),
    Cow::Borrowed("A"),
    Cow::Borrowed("B"),
    Cow::Borrowed("C"),
    Cow::Borrowed("D"),
];

/// The settings of one pad. Their parameters follow each other, pad after pad.
pub mod pad_setting {
    pub const GAIN_DB: u32 = 0;
    pub const PAN: u32 = 1;
    pub const TUNE_ST: u32 = 2;
    /// `0` is off; a hit stops the other pads of its group.
    pub const CHOKE: u32 = 3;
    pub const COUNT: u32 = 4;
}

/// Parameter of the first setting of the first pad.
pub const FIRST_PAD_PARAM: u32 = 13;

/// The parameter that holds a [`pad_setting`] of a pad.
pub const fn pad_param(pad: usize, setting: u32) -> u32 {
    FIRST_PAD_PARAM + pad as u32 * pad_setting::COUNT + setting
}

/// A parameter list, followed by the settings of every pad.
macro_rules! with_drum_pads {
    (@pads [$($first:expr),*] $($pad:literal $key:literal $name:literal $choke:literal),*) => {
        [
            $($first,)*
            $(
                param(
                    pad_param($pad, pad_setting::GAIN_DB),
                    concat!($key, "_gain_db"),
                    concat!($name, " Gain"),
                    ParamUnit::Db,
                    -48.0,
                    12.0,
                    0.0,
                    None,
                ),
                param(
                    pad_param($pad, pad_setting::PAN),
                    concat!($key, "_pan"),
                    concat!($name, " Pan"),
                    ParamUnit::Linear,
                    -1.0,
                    1.0,
                    0.0,
                    None,
                ),
                param(
                    pad_param($pad, pad_setting::TUNE_ST),
                    concat!($key, "_tune_st"),
                    concat!($name, " Tune"),
                    ParamUnit::Linear,
                    -12.0,
                    12.0,
                    0.0,
                    None,
                ),
                enum_param(
                    pad_param($pad, pad_setting::CHOKE),
                    concat!($key, "_choke"),
                    concat!($name, " Choke"),
                    CHOKE_LABELS,
                    $choke,
                ),
            )*
        ]
    };
    ($($first:expr),* $(,)?) => {
        // The three hi-hats have always closed each other.
        with_drum_pads!(@pads [$($first),*]
            0 "kick" "Kick" 0, 1 "rim" "Rim" 0, 2 "snare" "Snare" 0, 3 "clap" "Clap" 0,
            4 "snare_2" "Snare 2" 0, 5 "tom_1" "Tom 1" 0, 6 "hat_closed" "Closed Hat" 1,
            7 "tom_2" "Tom 2" 0, 8 "hat_pedal" "Pedal Hat" 1, 9 "tom_3" "Tom 3" 0,
            10 "hat_open" "Open Hat" 1, 11 "tom_4" "Tom 4" 0, 12 "tom_5" "Tom 5" 0,
            13 "crash" "Crash" 0, 14 "tom_6" "Tom 6" 0, 15 "ride" "Ride" 0)
    };
}
