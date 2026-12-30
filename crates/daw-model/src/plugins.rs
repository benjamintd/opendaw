//! Unified CLAP-aligned plugin descriptors and canonical v0.1 built-in registry
//! (ADR 0004 §2.1 & §2.1.1).

use crate::drum_kit::{CHOKE_LABELS, KIT_LABELS, drum_kit, pad_param, pad_setting};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;

#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginCategory {
    Eq,
    Dynamics,
    Delay,
    Reverb,
    Utility,
    /// Turns the notes of a MIDI track into sound (ADR 0009 §2.2).
    Instrument,
    /// Changes the notes of a MIDI track on their way to its instrument (PRD 0019).
    MidiEffect,
    Other,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ParamUnit {
    Db,
    Hz,
    Ms,
    Percent,
    Ratio,
    Linear,
    Bool,
    /// A choice between the `enum_labels`: the value is the index of one.
    Enum,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ParamDescriptor {
    pub param_id: u32,
    pub key: Cow<'static, str>,
    pub name: Cow<'static, str>,
    pub unit: ParamUnit,
    pub min: f32,
    pub max: f32,
    pub default: f32,
    pub step: Option<f32>,
    /// One label per value from `0`, for `ParamUnit::Enum` only.
    #[serde(default, skip_serializing_if = "no_labels")]
    pub enum_labels: Cow<'static, [Cow<'static, str>]>,
}

#[allow(clippy::ptr_arg)]
fn no_labels(labels: &Cow<'static, [Cow<'static, str>]>) -> bool {
    labels.is_empty()
}

impl ParamDescriptor {
    /// The label of an enum value, if `value` is exactly one of the choices.
    pub fn enum_label(&self, value: f32) -> Option<&str> {
        let index = value as usize;
        (index as f32 == value)
            .then(|| self.enum_labels.get(index).map(Cow::as_ref))
            .flatten()
    }

    /// The value of an enum label, in any letter case.
    pub fn enum_value(&self, label: &str) -> Option<f32> {
        self.enum_labels
            .iter()
            .position(|l| l.eq_ignore_ascii_case(label))
            .map(|i| i as f32)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PluginDescriptor {
    pub uri: Cow<'static, str>,
    pub name: Cow<'static, str>,
    pub category: PluginCategory,
    pub latency_samples: u32,
    pub params: Cow<'static, [ParamDescriptor]>,
}

impl PluginDescriptor {
    pub fn param_by_id(&self, id: u32) -> Option<&ParamDescriptor> {
        self.params.iter().find(|p| p.param_id == id)
    }

    pub fn param_by_key(&self, key: &str) -> Option<&ParamDescriptor> {
        self.params.iter().find(|p| p.key.as_ref() == key)
    }
}

pub const URI_BUILTIN_EQ4: &str = "daw://builtin/eq4";
pub const URI_BUILTIN_COMP: &str = "daw://builtin/comp";
pub const URI_BUILTIN_DELAY: &str = "daw://builtin/delay";
pub const URI_BUILTIN_REVERB: &str = "daw://builtin/reverb";
pub const URI_BUILTIN_SYNTH: &str = "daw://builtin/synth";
pub const URI_BUILTIN_DRUMS: &str = "daw://builtin/drums";
pub const URI_BUILTIN_SAMPLER: &str = "daw://builtin/sampler";

pub const URI_BUILTIN_LIMITER: &str = "daw://builtin/limiter";
pub const URI_BUILTIN_GATE: &str = "daw://builtin/gate";
pub const URI_BUILTIN_DRIVE: &str = "daw://builtin/drive";
pub const URI_BUILTIN_MOD: &str = "daw://builtin/mod";
pub const URI_BUILTIN_UTILITY: &str = "daw://builtin/utility";
pub const URI_BUILTIN_FILTER: &str = "daw://builtin/filter";
pub const URI_BUILTIN_TAPE: &str = "daw://builtin/tape";
pub const URI_BUILTIN_SPECTRUM: &str = "daw://builtin/spectrum";
pub const URI_BUILTIN_ARP: &str = "daw://builtin/arp";
pub const URI_BUILTIN_CHORD: &str = "daw://builtin/chord";
pub const URI_BUILTIN_SCALE: &str = "daw://builtin/scale";
pub const URI_BUILTIN_VELOCITY: &str = "daw://builtin/velocity";
pub const URI_BUILTIN_NOTE_LENGTH: &str = "daw://builtin/note_length";

/// Exact delay of `daw://builtin/limiter`: its lookahead.
pub const LIMITER_LATENCY_SAMPLES: u32 = 64;

pub mod eq4_params {
    pub const HPF_ENABLED: u32 = 1;
    pub const HPF_HZ: u32 = 2;
    pub const LOW_FREQ_HZ: u32 = 3;
    pub const LOW_GAIN_DB: u32 = 4;
    pub const MID_FREQ_HZ: u32 = 5;
    pub const MID_GAIN_DB: u32 = 6;
    pub const MID_Q: u32 = 7;
    pub const HIGH_FREQ_HZ: u32 = 8;
    pub const HIGH_GAIN_DB: u32 = 9;
}

pub mod comp_params {
    pub const THRESHOLD_DB: u32 = 1;
    pub const RATIO: u32 = 2;
    pub const ATTACK_MS: u32 = 3;
    pub const RELEASE_MS: u32 = 4;
    pub const KNEE_DB: u32 = 5;
    pub const MAKEUP_DB: u32 = 6;
    pub const MIX_PCT: u32 = 7;
    /// Detector only. Off at `SC_HPF_OFF_HZ`.
    pub const SC_HPF_HZ: u32 = 8;
    /// Detector only. Off at `SC_LPF_OFF_HZ`.
    pub const SC_LPF_HZ: u32 = 9;
}

/// The detector filters are out of the path at these ends of their ranges.
pub const SC_HPF_OFF_HZ: f32 = 20.0;
pub const SC_LPF_OFF_HZ: f32 = 20_000.0;

pub mod delay_params {
    pub const TIME_L_MS: u32 = 1;
    pub const TIME_R_MS: u32 = 2;
    pub const FEEDBACK_PCT: u32 = 3;
    pub const HIGH_CUT_HZ: u32 = 4;
    pub const MIX_PCT: u32 = 5;
    pub const SYNC: u32 = 6;
}

/// Values of `delay_params::SYNC` and `mod_params::SYNC`: a note length instead of a free time.
pub mod sync_note {
    pub const FREE: u32 = 0;
    pub const QUARTER: u32 = 1;
    pub const EIGHTH: u32 = 2;
    pub const DOTTED_EIGHTH: u32 = 3;
    pub const SIXTEENTH: u32 = 4;

    /// Length of a choice in quarter notes, or `None` for `FREE`.
    pub fn beats(note: u32) -> Option<f32> {
        match note {
            QUARTER => Some(1.0),
            EIGHTH => Some(0.5),
            DOTTED_EIGHTH => Some(0.75),
            SIXTEENTH => Some(0.25),
            _ => None,
        }
    }
}

pub mod reverb_params {
    pub const ROOM_SIZE_PCT: u32 = 1;
    pub const DAMPING_HZ: u32 = 2;
    pub const PRE_DELAY_MS: u32 = 3;
    pub const MIX_PCT: u32 = 4;
}

pub mod sampler_params {
    pub const RELEASE_MS: u32 = 1;
    pub const DYNAMICS_PCT: u32 = 2;
    pub const TONE_HZ: u32 = 3;
    pub const WIDTH_PCT: u32 = 4;
    pub const LEVEL_DB: u32 = 5;
    /// Index in `packs::SAMPLE_PACKS`.
    pub const PACK: u32 = 6;
}

pub mod synth_params {
    pub const ENGINE: u32 = 1;
    pub const HARMONICS_PCT: u32 = 2;
    pub const TIMBRE_PCT: u32 = 3;
    pub const MORPH_PCT: u32 = 4;
    pub const ATTACK_MS: u32 = 5;
    pub const DECAY_MS: u32 = 6;
    pub const SUSTAIN_PCT: u32 = 7;
    pub const RELEASE_MS: u32 = 8;
    pub const CUTOFF_HZ: u32 = 9;
    pub const RESONANCE_PCT: u32 = 10;
    pub const FILTER_ENV_PCT: u32 = 11;
    pub const SPREAD_PCT: u32 = 12;
    pub const LEVEL_DB: u32 = 13;
    pub const SUB_LEVEL_PCT: u32 = 14;
    pub const VOICE_MODE: u32 = 15;
    pub const GLIDE_MS: u32 = 16;
    pub const LFO_RATE_HZ: u32 = 17;
    pub const LFO_SYNC: u32 = 18;
    pub const LFO_TO_CUTOFF_PCT: u32 = 19;
    pub const LFO_TO_PITCH_CENTS: u32 = 20;
    pub const PITCH_ENV_ST: u32 = 21;
    pub const PITCH_ENV_MS: u32 = 22;
}

/// Values of `synth_params::ENGINE`.
pub mod synth_engine {
    pub const ANALOG: u32 = 0;
    pub const FM: u32 = 1;
    pub const WAVESHAPER: u32 = 2;
    pub const STRINGS: u32 = 3;
    pub const NOISE: u32 = 4;
    pub const SUPERSAW: u32 = 5;
}

/// Values of `synth_params::VOICE_MODE`.
pub mod synth_voice_mode {
    pub const POLY: u32 = 0;
    pub const MONO: u32 = 1;
    pub const LEGATO: u32 = 2;
}

pub mod drum_params {
    pub const KICK_HZ: u32 = 1;
    pub const KICK_DECAY_PCT: u32 = 2;
    pub const KICK_TONE_PCT: u32 = 3;
    pub const SNARE_HZ: u32 = 4;
    pub const SNARE_DECAY_PCT: u32 = 5;
    pub const SNARE_SNAP_PCT: u32 = 6;
    pub const HAT_HZ: u32 = 7;
    pub const HAT_DECAY_PCT: u32 = 8;
    pub const HAT_TONE_PCT: u32 = 9;
    pub const TOM_TUNE_ST: u32 = 10;
    pub const LEVEL_DB: u32 = 11;
    pub const KIT: u32 = 12;
    // The settings of each pad follow: `drum_kit::pad_param`.
}

/// Pads of `daw://builtin/drums` as MIDI pitches (General MIDI percussion, `36..=51`).
pub mod drum_pad {
    pub const FIRST_PITCH: u8 = 36;
    pub const COUNT: usize = 16;

    pub const KICK: u8 = 36;
    pub const RIM: u8 = 37;
    pub const SNARE: u8 = 38;
    pub const CLAP: u8 = 39;
    pub const SNARE_2: u8 = 40;
    pub const TOM_1: u8 = 41;
    pub const HAT_CLOSED: u8 = 42;
    pub const TOM_2: u8 = 43;
    pub const HAT_PEDAL: u8 = 44;
    pub const TOM_3: u8 = 45;
    pub const HAT_OPEN: u8 = 46;
    pub const TOM_4: u8 = 47;
    pub const TOM_5: u8 = 48;
    pub const CRASH: u8 = 49;
    pub const TOM_6: u8 = 50;
    pub const RIDE: u8 = 51;
}

pub mod limiter_params {
    pub const CEILING_DB: u32 = 1;
    pub const GAIN_DB: u32 = 2;
    pub const RELEASE_MS: u32 = 3;
}

pub mod gate_params {
    pub const THRESHOLD_DB: u32 = 1;
    pub const RANGE_DB: u32 = 2;
    pub const ATTACK_MS: u32 = 3;
    pub const HOLD_MS: u32 = 4;
    pub const RELEASE_MS: u32 = 5;
    /// Detector only. Off at `SC_HPF_OFF_HZ`.
    pub const SC_HPF_HZ: u32 = 6;
    /// Detector only. Off at `SC_LPF_OFF_HZ`.
    pub const SC_LPF_HZ: u32 = 7;
}

pub mod drive_params {
    pub const MODEL: u32 = 1;
    pub const DRIVE_DB: u32 = 2;
    pub const TONE_HZ: u32 = 3;
    pub const CAB_SIM: u32 = 4;
    pub const OUTPUT_DB: u32 = 5;
    pub const MIX_PCT: u32 = 6;
}

/// Values of `drive_params::MODEL`.
pub mod drive_model {
    pub const CLEAN: u32 = 0;
    pub const CRUNCH: u32 = 1;
    pub const TUBE: u32 = 2;
    pub const FUZZ: u32 = 3;
}

pub mod mod_params {
    pub const MODE: u32 = 1;
    pub const RATE_HZ: u32 = 2;
    pub const DEPTH_PCT: u32 = 3;
    pub const MIX_PCT: u32 = 4;
    pub const SYNC: u32 = 5;
}

/// Values of `mod_params::MODE`.
pub mod mod_mode {
    pub const CHORUS: u32 = 0;
    pub const FLANGER: u32 = 1;
    pub const TREMOLO: u32 = 2;
}

pub mod utility_params {
    pub const GAIN_DB: u32 = 1;
    pub const INVERT_L: u32 = 2;
    pub const INVERT_R: u32 = 3;
    pub const WIDTH_PCT: u32 = 4;
    pub const MONO_BELOW_HZ: u32 = 5;
}

pub mod filter_params {
    pub const MODE: u32 = 1;
    pub const CUTOFF_HZ: u32 = 2;
    pub const RESONANCE_PCT: u32 = 3;
    pub const LFO_RATE_HZ: u32 = 4;
    pub const LFO_DEPTH_PCT: u32 = 5;
    pub const ENV_AMOUNT_PCT: u32 = 6;
    pub const MIX_PCT: u32 = 7;
}

/// Values of `filter_params::MODE`.
pub mod filter_mode {
    pub const LOW_PASS: u32 = 0;
    pub const BAND_PASS: u32 = 1;
    pub const HIGH_PASS: u32 = 2;
    pub const NOTCH: u32 = 3;
}

pub mod arp_params {
    pub const STYLE: u32 = 1;
    pub const RATE: u32 = 2;
    pub const GATE_PCT: u32 = 3;
    pub const OCTAVES: u32 = 4;
    pub const SWING_PCT: u32 = 5;
    pub const LATCH: u32 = 6;
    pub const RETRIGGER: u32 = 7;
    pub const VELOCITY_MODE: u32 = 8;
    pub const FIXED_VEL: u32 = 9;
}

/// Values of `arp_params::STYLE`.
pub mod arp_style {
    pub const UP: u32 = 0;
    pub const DOWN: u32 = 1;
    pub const UP_DOWN: u32 = 2;
    pub const DOWN_UP: u32 = 3;
    pub const ORDER: u32 = 4;
    pub const RANDOM: u32 = 5;
    pub const CHORD: u32 = 6;
}

/// Length of each value of `arp_params::RATE` in quarter notes.
pub const ARP_RATE_BEATS: [f64; 9] = [
    2.0,
    1.0,
    2.0 / 3.0,
    0.5,
    0.75,
    1.0 / 3.0,
    0.25,
    1.0 / 6.0,
    0.125,
];

/// Values of `arp_params::RETRIGGER`.
pub mod arp_retrigger {
    pub const OFF: u32 = 0;
    pub const NOTE: u32 = 1;
    pub const BAR: u32 = 2;
}

/// Values of `arp_params::VELOCITY_MODE`.
pub mod arp_velocity {
    pub const INPUT: u32 = 0;
    pub const FIXED: u32 = 1;
    pub const ACCENT: u32 = 2;
}

pub mod chord_params {
    /// The other shifts follow. A shift of 0 is off.
    pub const SHIFT_1: u32 = 1;
    pub const SHIFT_2: u32 = 2;
    pub const SHIFT_3: u32 = 3;
    pub const SHIFT_4: u32 = 4;
    pub const SHIFT_5: u32 = 5;
    pub const VEL_SCALE_PCT: u32 = 6;
    pub const STRUM_MS: u32 = 7;
}

/// Notes that a chord adds to each note.
pub const CHORD_VOICES: usize = 5;

pub mod scale_params {
    pub const ROOT: u32 = 1;
    pub const SCALE: u32 = 2;
    pub const MODE: u32 = 3;
    pub const TRANSPOSE_ST: u32 = 4;
}

/// Values of `scale_params::MODE`.
pub mod scale_mode {
    pub const SNAP_DOWN: u32 = 0;
    pub const SNAP_UP: u32 = 1;
    pub const FOLD: u32 = 2;
    pub const FILTER: u32 = 3;
}

/// The notes of each value of `scale_params::SCALE`: bit `i` is `i` semitones above the root.
/// `web/src/audio/shared/midiFx.ts` has the same table.
pub const SCALE_MASKS: [u16; 10] = [
    0b1010_1011_0101, // Major
    0b0101_1010_1101, // Minor
    0b0110_1010_1101, // Dorian
    0b0101_1010_1011, // Phrygian
    0b1010_1101_0101, // Lydian
    0b0110_1011_0101, // Mixolydian
    0b0010_1001_0101, // Major pentatonic
    0b0100_1010_1001, // Minor pentatonic
    0b0100_1110_1001, // Blues
    0b1001_1010_1101, // Harmonic minor
];

pub mod velocity_params {
    pub const OUT_LOW: u32 = 1;
    pub const OUT_HIGH: u32 = 2;
    pub const DRIVE: u32 = 3;
    pub const RANDOM: u32 = 4;
    pub const FIXED_MODE: u32 = 5;
}

pub mod note_length_params {
    pub const SYNC: u32 = 1;
    pub const LENGTH_SYNC: u32 = 2;
    pub const LENGTH_MS: u32 = 3;
    pub const GATE_PCT: u32 = 4;
    pub const TRIGGER: u32 = 5;
}

/// Length of each value of `note_length_params::LENGTH_SYNC` in quarter notes.
pub const NOTE_LENGTH_BEATS: [f64; 6] = [0.125, 0.25, 0.5, 1.0, 2.0, 4.0];

/// Values of `note_length_params::TRIGGER`.
pub mod note_trigger {
    pub const NOTE_ON: u32 = 0;
    pub const NOTE_OFF: u32 = 1;
}

pub mod tape_params {
    pub const DRIVE_DB: u32 = 1;
    pub const WOW_PCT: u32 = 2;
    pub const FLUTTER_PCT: u32 = 3;
    pub const TONE_HZ: u32 = 4;
    pub const NOISE_PCT: u32 = 5;
    pub const MIX_PCT: u32 = 6;
}

#[allow(clippy::too_many_arguments)]
pub(crate) const fn param(
    param_id: u32,
    key: &'static str,
    name: &'static str,
    unit: ParamUnit,
    min: f32,
    max: f32,
    default: f32,
    step: Option<f32>,
) -> ParamDescriptor {
    ParamDescriptor {
        param_id,
        key: Cow::Borrowed(key),
        name: Cow::Borrowed(name),
        unit,
        min,
        max,
        default,
        step,
        enum_labels: NO_LABELS,
    }
}

const NO_LABELS: Cow<'static, [Cow<'static, str>]> = Cow::Borrowed(&[]);

pub(crate) const fn enum_param(
    param_id: u32,
    key: &'static str,
    name: &'static str,
    labels: &'static [Cow<'static, str>],
    default: u32,
) -> ParamDescriptor {
    ParamDescriptor {
        param_id,
        key: Cow::Borrowed(key),
        name: Cow::Borrowed(name),
        unit: ParamUnit::Enum,
        min: 0.0,
        max: (labels.len() - 1) as f32,
        default: default as f32,
        step: Some(1.0),
        enum_labels: Cow::Borrowed(labels),
    }
}

const SYNC_LABELS: &[Cow<'static, str>] = &[
    Cow::Borrowed("Free"),
    Cow::Borrowed("1/4"),
    Cow::Borrowed("1/8"),
    Cow::Borrowed("1/8D"),
    Cow::Borrowed("1/16"),
];

const EQ4_PARAMS: &[ParamDescriptor] = &[
    ParamDescriptor {
        param_id: eq4_params::HPF_ENABLED,
        key: Cow::Borrowed("hpf_enabled"),
        name: Cow::Borrowed("High-Pass On"),
        unit: ParamUnit::Bool,
        min: 0.0,
        max: 1.0,
        default: 0.0,
        step: Some(1.0),
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: eq4_params::HPF_HZ,
        key: Cow::Borrowed("hpf_hz"),
        name: Cow::Borrowed("High-Pass Freq"),
        unit: ParamUnit::Hz,
        min: 20.0,
        max: 500.0,
        default: 80.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: eq4_params::LOW_FREQ_HZ,
        key: Cow::Borrowed("low_freq_hz"),
        name: Cow::Borrowed("Low Freq"),
        unit: ParamUnit::Hz,
        min: 40.0,
        max: 400.0,
        default: 100.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: eq4_params::LOW_GAIN_DB,
        key: Cow::Borrowed("low_gain_db"),
        name: Cow::Borrowed("Low Gain"),
        unit: ParamUnit::Db,
        min: -18.0,
        max: 18.0,
        default: 0.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: eq4_params::MID_FREQ_HZ,
        key: Cow::Borrowed("mid_freq_hz"),
        name: Cow::Borrowed("Mid Freq"),
        unit: ParamUnit::Hz,
        min: 200.0,
        max: 6000.0,
        default: 1000.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: eq4_params::MID_GAIN_DB,
        key: Cow::Borrowed("mid_gain_db"),
        name: Cow::Borrowed("Mid Gain"),
        unit: ParamUnit::Db,
        min: -18.0,
        max: 18.0,
        default: 0.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: eq4_params::MID_Q,
        key: Cow::Borrowed("mid_q"),
        name: Cow::Borrowed("Mid Q"),
        unit: ParamUnit::Linear,
        min: 0.3,
        max: 10.0,
        default: 1.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: eq4_params::HIGH_FREQ_HZ,
        key: Cow::Borrowed("high_freq_hz"),
        name: Cow::Borrowed("High Freq"),
        unit: ParamUnit::Hz,
        min: 2000.0,
        max: 16000.0,
        default: 8000.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: eq4_params::HIGH_GAIN_DB,
        key: Cow::Borrowed("high_gain_db"),
        name: Cow::Borrowed("High Gain"),
        unit: ParamUnit::Db,
        min: -18.0,
        max: 18.0,
        default: 0.0,
        step: None,
        enum_labels: NO_LABELS,
    },
];

const COMP_PARAMS: &[ParamDescriptor] = &[
    ParamDescriptor {
        param_id: comp_params::THRESHOLD_DB,
        key: Cow::Borrowed("threshold_db"),
        name: Cow::Borrowed("Threshold"),
        unit: ParamUnit::Db,
        min: -60.0,
        max: 0.0,
        default: -18.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: comp_params::RATIO,
        key: Cow::Borrowed("ratio"),
        name: Cow::Borrowed("Ratio"),
        unit: ParamUnit::Ratio,
        min: 1.0,
        max: 20.0,
        default: 4.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: comp_params::ATTACK_MS,
        key: Cow::Borrowed("attack_ms"),
        name: Cow::Borrowed("Attack"),
        unit: ParamUnit::Ms,
        min: 0.5,
        max: 100.0,
        default: 10.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: comp_params::RELEASE_MS,
        key: Cow::Borrowed("release_ms"),
        name: Cow::Borrowed("Release"),
        unit: ParamUnit::Ms,
        min: 10.0,
        max: 1000.0,
        default: 100.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: comp_params::KNEE_DB,
        key: Cow::Borrowed("knee_db"),
        name: Cow::Borrowed("Knee"),
        unit: ParamUnit::Db,
        min: 0.0,
        max: 24.0,
        default: 6.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: comp_params::MAKEUP_DB,
        key: Cow::Borrowed("makeup_db"),
        name: Cow::Borrowed("Makeup Gain"),
        unit: ParamUnit::Db,
        min: -12.0,
        max: 24.0,
        default: 0.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: comp_params::MIX_PCT,
        key: Cow::Borrowed("mix_pct"),
        name: Cow::Borrowed("Mix"),
        unit: ParamUnit::Percent,
        min: 0.0,
        max: 100.0,
        default: 100.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    param(
        comp_params::SC_HPF_HZ,
        "sc_hpf_hz",
        "Detector Low Cut",
        ParamUnit::Hz,
        SC_HPF_OFF_HZ,
        2_000.0,
        SC_HPF_OFF_HZ,
        None,
    ),
    param(
        comp_params::SC_LPF_HZ,
        "sc_lpf_hz",
        "Detector High Cut",
        ParamUnit::Hz,
        200.0,
        SC_LPF_OFF_HZ,
        SC_LPF_OFF_HZ,
        None,
    ),
];

const DELAY_PARAMS: &[ParamDescriptor] = &[
    ParamDescriptor {
        param_id: delay_params::TIME_L_MS,
        key: Cow::Borrowed("time_l_ms"),
        name: Cow::Borrowed("Left Time"),
        unit: ParamUnit::Ms,
        min: 1.0,
        max: 2000.0,
        default: 250.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: delay_params::TIME_R_MS,
        key: Cow::Borrowed("time_r_ms"),
        name: Cow::Borrowed("Right Time"),
        unit: ParamUnit::Ms,
        min: 1.0,
        max: 2000.0,
        default: 375.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: delay_params::FEEDBACK_PCT,
        key: Cow::Borrowed("feedback_pct"),
        name: Cow::Borrowed("Feedback"),
        unit: ParamUnit::Percent,
        min: 0.0,
        max: 95.0,
        default: 35.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: delay_params::HIGH_CUT_HZ,
        key: Cow::Borrowed("high_cut_hz"),
        name: Cow::Borrowed("High Cut"),
        unit: ParamUnit::Hz,
        min: 500.0,
        max: 16000.0,
        default: 6000.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: delay_params::MIX_PCT,
        key: Cow::Borrowed("mix_pct"),
        name: Cow::Borrowed("Mix"),
        unit: ParamUnit::Percent,
        min: 0.0,
        max: 100.0,
        default: 25.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    enum_param(
        delay_params::SYNC,
        "sync",
        "Sync",
        SYNC_LABELS,
        sync_note::FREE,
    ),
];

const REVERB_PARAMS: &[ParamDescriptor] = &[
    ParamDescriptor {
        param_id: reverb_params::ROOM_SIZE_PCT,
        key: Cow::Borrowed("room_size_pct"),
        name: Cow::Borrowed("Room Size"),
        unit: ParamUnit::Percent,
        min: 5.0,
        max: 100.0,
        default: 50.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: reverb_params::DAMPING_HZ,
        key: Cow::Borrowed("damping_hz"),
        name: Cow::Borrowed("Damping"),
        unit: ParamUnit::Hz,
        min: 500.0,
        max: 16000.0,
        default: 5000.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: reverb_params::PRE_DELAY_MS,
        key: Cow::Borrowed("pre_delay_ms"),
        name: Cow::Borrowed("Pre-Delay"),
        unit: ParamUnit::Ms,
        min: 0.0,
        max: 100.0,
        default: 15.0,
        step: None,
        enum_labels: NO_LABELS,
    },
    ParamDescriptor {
        param_id: reverb_params::MIX_PCT,
        key: Cow::Borrowed("mix_pct"),
        name: Cow::Borrowed("Mix"),
        unit: ParamUnit::Percent,
        min: 0.0,
        max: 100.0,
        default: 20.0,
        step: None,
        enum_labels: NO_LABELS,
    },
];

const SYNTH_PARAMS: &[ParamDescriptor] = &[
    enum_param(
        synth_params::ENGINE,
        "engine",
        "Engine",
        &[
            Cow::Borrowed("Analog"),
            Cow::Borrowed("FM"),
            Cow::Borrowed("Waveshaper"),
            Cow::Borrowed("Strings"),
            Cow::Borrowed("Noise"),
            Cow::Borrowed("Supersaw"),
        ],
        synth_engine::ANALOG,
    ),
    param(
        synth_params::HARMONICS_PCT,
        "harmonics_pct",
        "Harmonics",
        ParamUnit::Percent,
        0.0,
        100.0,
        50.0,
        None,
    ),
    param(
        synth_params::TIMBRE_PCT,
        "timbre_pct",
        "Timbre",
        ParamUnit::Percent,
        0.0,
        100.0,
        50.0,
        None,
    ),
    param(
        synth_params::MORPH_PCT,
        "morph_pct",
        "Morph",
        ParamUnit::Percent,
        0.0,
        100.0,
        50.0,
        None,
    ),
    param(
        synth_params::ATTACK_MS,
        "attack_ms",
        "Attack",
        ParamUnit::Ms,
        1.0,
        5000.0,
        5.0,
        None,
    ),
    param(
        synth_params::DECAY_MS,
        "decay_ms",
        "Decay",
        ParamUnit::Ms,
        5.0,
        5000.0,
        300.0,
        None,
    ),
    param(
        synth_params::SUSTAIN_PCT,
        "sustain_pct",
        "Sustain",
        ParamUnit::Percent,
        0.0,
        100.0,
        70.0,
        None,
    ),
    param(
        synth_params::RELEASE_MS,
        "release_ms",
        "Release",
        ParamUnit::Ms,
        5.0,
        5000.0,
        250.0,
        None,
    ),
    param(
        synth_params::CUTOFF_HZ,
        "cutoff_hz",
        "Cutoff",
        ParamUnit::Hz,
        40.0,
        18000.0,
        8000.0,
        None,
    ),
    param(
        synth_params::RESONANCE_PCT,
        "resonance_pct",
        "Resonance",
        ParamUnit::Percent,
        0.0,
        100.0,
        10.0,
        None,
    ),
    param(
        synth_params::FILTER_ENV_PCT,
        "filter_env_pct",
        "Filter Env",
        ParamUnit::Percent,
        -100.0,
        100.0,
        20.0,
        None,
    ),
    param(
        synth_params::SPREAD_PCT,
        "spread_pct",
        "Spread",
        ParamUnit::Percent,
        0.0,
        100.0,
        30.0,
        None,
    ),
    param(
        synth_params::LEVEL_DB,
        "level_db",
        "Level",
        ParamUnit::Db,
        -48.0,
        12.0,
        0.0,
        None,
    ),
    param(
        synth_params::SUB_LEVEL_PCT,
        "sub_level_pct",
        "Sub Level",
        ParamUnit::Percent,
        0.0,
        100.0,
        0.0,
        None,
    ),
    enum_param(
        synth_params::VOICE_MODE,
        "voice_mode",
        "Voice Mode",
        &[
            Cow::Borrowed("Poly"),
            Cow::Borrowed("Mono"),
            Cow::Borrowed("Legato"),
        ],
        synth_voice_mode::POLY,
    ),
    param(
        synth_params::GLIDE_MS,
        "glide_ms",
        "Glide",
        ParamUnit::Ms,
        0.0,
        1000.0,
        0.0,
        None,
    ),
    param(
        synth_params::LFO_RATE_HZ,
        "lfo_rate_hz",
        "LFO Rate",
        ParamUnit::Hz,
        0.05,
        20.0,
        2.0,
        None,
    ),
    enum_param(
        synth_params::LFO_SYNC,
        "lfo_sync",
        "LFO Sync",
        SYNC_LABELS,
        sync_note::FREE,
    ),
    param(
        synth_params::LFO_TO_CUTOFF_PCT,
        "lfo_to_cutoff_pct",
        "LFO Cutoff",
        ParamUnit::Percent,
        0.0,
        100.0,
        0.0,
        None,
    ),
    param(
        synth_params::LFO_TO_PITCH_CENTS,
        "lfo_to_pitch_cents",
        "LFO Pitch",
        ParamUnit::Linear,
        0.0,
        100.0,
        0.0,
        None,
    ),
    param(
        synth_params::PITCH_ENV_ST,
        "pitch_env_st",
        "Pitch Env",
        ParamUnit::Linear,
        -24.0,
        24.0,
        0.0,
        None,
    ),
    param(
        synth_params::PITCH_ENV_MS,
        "pitch_env_ms",
        "Pitch Decay",
        ParamUnit::Ms,
        5.0,
        500.0,
        60.0,
        None,
    ),
];

const DRUM_PARAMS: &[ParamDescriptor] = &with_drum_pads![
    param(
        drum_params::KICK_HZ,
        "kick_hz",
        "Kick Pitch",
        ParamUnit::Hz,
        30.0,
        120.0,
        50.0,
        None,
    ),
    param(
        drum_params::KICK_DECAY_PCT,
        "kick_decay_pct",
        "Kick Decay",
        ParamUnit::Percent,
        0.0,
        100.0,
        50.0,
        None,
    ),
    param(
        drum_params::KICK_TONE_PCT,
        "kick_tone_pct",
        "Kick Tone",
        ParamUnit::Percent,
        0.0,
        100.0,
        40.0,
        None,
    ),
    param(
        drum_params::SNARE_HZ,
        "snare_hz",
        "Snare Pitch",
        ParamUnit::Hz,
        100.0,
        400.0,
        180.0,
        None,
    ),
    param(
        drum_params::SNARE_DECAY_PCT,
        "snare_decay_pct",
        "Snare Decay",
        ParamUnit::Percent,
        0.0,
        100.0,
        45.0,
        None,
    ),
    param(
        drum_params::SNARE_SNAP_PCT,
        "snare_snap_pct",
        "Snare Snap",
        ParamUnit::Percent,
        0.0,
        100.0,
        60.0,
        None,
    ),
    param(
        drum_params::HAT_HZ,
        "hat_hz",
        "Hat Pitch",
        ParamUnit::Hz,
        200.0,
        800.0,
        414.0,
        None,
    ),
    param(
        drum_params::HAT_DECAY_PCT,
        "hat_decay_pct",
        "Hat Decay",
        ParamUnit::Percent,
        0.0,
        100.0,
        35.0,
        None,
    ),
    param(
        drum_params::HAT_TONE_PCT,
        "hat_tone_pct",
        "Hat Tone",
        ParamUnit::Percent,
        0.0,
        100.0,
        60.0,
        None,
    ),
    param(
        drum_params::TOM_TUNE_ST,
        "tom_tune_st",
        "Tom Tune",
        ParamUnit::Linear,
        -12.0,
        12.0,
        0.0,
        None,
    ),
    param(
        drum_params::LEVEL_DB,
        "level_db",
        "Level",
        ParamUnit::Db,
        -48.0,
        12.0,
        0.0,
        None,
    ),
    enum_param(
        drum_params::KIT,
        "kit",
        "Kit",
        KIT_LABELS,
        drum_kit::ELECTRONIC,
    ),
];

const LIMITER_PARAMS: &[ParamDescriptor] = &[
    param(
        limiter_params::CEILING_DB,
        "ceiling_db",
        "Ceiling",
        ParamUnit::Db,
        -24.0,
        0.0,
        -1.0,
        None,
    ),
    param(
        limiter_params::GAIN_DB,
        "gain_db",
        "Input Gain",
        ParamUnit::Db,
        -12.0,
        24.0,
        0.0,
        None,
    ),
    param(
        limiter_params::RELEASE_MS,
        "release_ms",
        "Release",
        ParamUnit::Ms,
        1.0,
        1000.0,
        100.0,
        None,
    ),
];

const GATE_PARAMS: &[ParamDescriptor] = &[
    param(
        gate_params::THRESHOLD_DB,
        "threshold_db",
        "Threshold",
        ParamUnit::Db,
        -80.0,
        0.0,
        -45.0,
        None,
    ),
    param(
        gate_params::RANGE_DB,
        "range_db",
        "Range",
        ParamUnit::Db,
        -80.0,
        0.0,
        -60.0,
        None,
    ),
    param(
        gate_params::ATTACK_MS,
        "attack_ms",
        "Attack",
        ParamUnit::Ms,
        0.1,
        50.0,
        1.0,
        None,
    ),
    param(
        gate_params::HOLD_MS,
        "hold_ms",
        "Hold",
        ParamUnit::Ms,
        15.0,
        500.0,
        50.0,
        None,
    ),
    param(
        gate_params::RELEASE_MS,
        "release_ms",
        "Release",
        ParamUnit::Ms,
        5.0,
        2000.0,
        150.0,
        None,
    ),
    param(
        gate_params::SC_HPF_HZ,
        "sc_hpf_hz",
        "Detector Low Cut",
        ParamUnit::Hz,
        SC_HPF_OFF_HZ,
        2_000.0,
        SC_HPF_OFF_HZ,
        None,
    ),
    param(
        gate_params::SC_LPF_HZ,
        "sc_lpf_hz",
        "Detector High Cut",
        ParamUnit::Hz,
        200.0,
        SC_LPF_OFF_HZ,
        SC_LPF_OFF_HZ,
        None,
    ),
];

const DRIVE_PARAMS: &[ParamDescriptor] = &[
    enum_param(
        drive_params::MODEL,
        "model",
        "Model",
        &[
            Cow::Borrowed("Clean"),
            Cow::Borrowed("Crunch"),
            Cow::Borrowed("Tube"),
            Cow::Borrowed("Fuzz"),
        ],
        drive_model::CRUNCH,
    ),
    param(
        drive_params::DRIVE_DB,
        "drive_db",
        "Drive",
        ParamUnit::Db,
        0.0,
        40.0,
        12.0,
        None,
    ),
    param(
        drive_params::TONE_HZ,
        "tone_hz",
        "Tone",
        ParamUnit::Hz,
        500.0,
        16000.0,
        8000.0,
        None,
    ),
    param(
        drive_params::CAB_SIM,
        "cab_sim",
        "Cabinet",
        ParamUnit::Bool,
        0.0,
        1.0,
        0.0,
        Some(1.0),
    ),
    param(
        drive_params::OUTPUT_DB,
        "output_db",
        "Output",
        ParamUnit::Db,
        -24.0,
        12.0,
        0.0,
        None,
    ),
    param(
        drive_params::MIX_PCT,
        "mix_pct",
        "Mix",
        ParamUnit::Percent,
        0.0,
        100.0,
        100.0,
        None,
    ),
];

const MOD_PARAMS: &[ParamDescriptor] = &[
    enum_param(
        mod_params::MODE,
        "mode",
        "Mode",
        &[
            Cow::Borrowed("Chorus"),
            Cow::Borrowed("Flanger"),
            Cow::Borrowed("Tremolo"),
        ],
        mod_mode::CHORUS,
    ),
    param(
        mod_params::RATE_HZ,
        "rate_hz",
        "Rate",
        ParamUnit::Hz,
        0.05,
        10.0,
        0.8,
        None,
    ),
    param(
        mod_params::DEPTH_PCT,
        "depth_pct",
        "Depth",
        ParamUnit::Percent,
        0.0,
        100.0,
        50.0,
        None,
    ),
    param(
        mod_params::MIX_PCT,
        "mix_pct",
        "Mix",
        ParamUnit::Percent,
        0.0,
        100.0,
        50.0,
        None,
    ),
    enum_param(
        mod_params::SYNC,
        "sync",
        "Sync",
        SYNC_LABELS,
        sync_note::FREE,
    ),
];

const UTILITY_PARAMS: &[ParamDescriptor] = &[
    param(
        utility_params::GAIN_DB,
        "gain_db",
        "Gain",
        ParamUnit::Db,
        -36.0,
        36.0,
        0.0,
        None,
    ),
    param(
        utility_params::INVERT_L,
        "invert_l",
        "Invert Left",
        ParamUnit::Bool,
        0.0,
        1.0,
        0.0,
        Some(1.0),
    ),
    param(
        utility_params::INVERT_R,
        "invert_r",
        "Invert Right",
        ParamUnit::Bool,
        0.0,
        1.0,
        0.0,
        Some(1.0),
    ),
    param(
        utility_params::WIDTH_PCT,
        "width_pct",
        "Width",
        ParamUnit::Percent,
        0.0,
        200.0,
        100.0,
        None,
    ),
    // 0 is off.
    param(
        utility_params::MONO_BELOW_HZ,
        "mono_below_hz",
        "Mono Below",
        ParamUnit::Hz,
        0.0,
        500.0,
        0.0,
        None,
    ),
];

const SAMPLER_PARAMS: &[ParamDescriptor] = &[
    param(
        sampler_params::RELEASE_MS,
        "release_ms",
        "Release",
        ParamUnit::Ms,
        20.0,
        8_000.0,
        500.0,
        None,
    ),
    param(
        sampler_params::DYNAMICS_PCT,
        "dynamics_pct",
        "Dynamics",
        ParamUnit::Percent,
        0.0,
        200.0,
        100.0,
        None,
    ),
    param(
        sampler_params::TONE_HZ,
        "tone_hz",
        "Tone",
        ParamUnit::Hz,
        200.0,
        20_000.0,
        20_000.0,
        None,
    ),
    param(
        sampler_params::WIDTH_PCT,
        "width_pct",
        "Width",
        ParamUnit::Percent,
        0.0,
        100.0,
        100.0,
        None,
    ),
    param(
        sampler_params::LEVEL_DB,
        "level_db",
        "Level",
        ParamUnit::Db,
        -48.0,
        12.0,
        0.0,
        None,
    ),
    // The default is the piano: songs from before there was a choice do not store it.
    enum_param(sampler_params::PACK, "pack", "Pack", SAMPLER_PACKS, 0),
];

/// Names of `packs::SAMPLE_PACKS`, in the same order; a test compares them.
const SAMPLER_PACKS: &[Cow<'static, str>] = &[
    Cow::Borrowed("Grand Piano"),
    Cow::Borrowed("Electric Piano"),
    Cow::Borrowed("Fingered Bass"),
    Cow::Borrowed("Acoustic Guitar"),
];

const FILTER_PARAMS: &[ParamDescriptor] = &[
    enum_param(
        filter_params::MODE,
        "mode",
        "Mode",
        &[
            Cow::Borrowed("LP"),
            Cow::Borrowed("BP"),
            Cow::Borrowed("HP"),
            Cow::Borrowed("Notch"),
        ],
        filter_mode::LOW_PASS,
    ),
    param(
        filter_params::CUTOFF_HZ,
        "cutoff_hz",
        "Cutoff",
        ParamUnit::Hz,
        20.0,
        20_000.0,
        1_200.0,
        None,
    ),
    param(
        filter_params::RESONANCE_PCT,
        "resonance_pct",
        "Resonance",
        ParamUnit::Percent,
        0.0,
        100.0,
        30.0,
        None,
    ),
    param(
        filter_params::LFO_RATE_HZ,
        "lfo_rate_hz",
        "LFO Rate",
        ParamUnit::Hz,
        0.05,
        20.0,
        0.5,
        None,
    ),
    param(
        filter_params::LFO_DEPTH_PCT,
        "lfo_depth_pct",
        "LFO Depth",
        ParamUnit::Percent,
        0.0,
        100.0,
        30.0,
        None,
    ),
    param(
        filter_params::ENV_AMOUNT_PCT,
        "env_amount_pct",
        "Envelope",
        ParamUnit::Percent,
        -100.0,
        100.0,
        0.0,
        None,
    ),
    param(
        filter_params::MIX_PCT,
        "mix_pct",
        "Mix",
        ParamUnit::Percent,
        0.0,
        100.0,
        100.0,
        None,
    ),
];

const TAPE_PARAMS: &[ParamDescriptor] = &[
    param(
        tape_params::DRIVE_DB,
        "drive_db",
        "Drive",
        ParamUnit::Db,
        0.0,
        24.0,
        6.0,
        None,
    ),
    param(
        tape_params::WOW_PCT,
        "wow_pct",
        "Wow",
        ParamUnit::Percent,
        0.0,
        100.0,
        15.0,
        None,
    ),
    param(
        tape_params::FLUTTER_PCT,
        "flutter_pct",
        "Flutter",
        ParamUnit::Percent,
        0.0,
        100.0,
        15.0,
        None,
    ),
    param(
        tape_params::TONE_HZ,
        "tone_hz",
        "Tone",
        ParamUnit::Hz,
        1_000.0,
        20_000.0,
        12_000.0,
        None,
    ),
    param(
        tape_params::NOISE_PCT,
        "noise_pct",
        "Noise",
        ParamUnit::Percent,
        0.0,
        100.0,
        0.0,
        None,
    ),
    param(
        tape_params::MIX_PCT,
        "mix_pct",
        "Mix",
        ParamUnit::Percent,
        0.0,
        100.0,
        100.0,
        None,
    ),
];

const ARP_STYLES: &[Cow<'static, str>] = &[
    Cow::Borrowed("Up"),
    Cow::Borrowed("Down"),
    Cow::Borrowed("UpDown"),
    Cow::Borrowed("DownUp"),
    Cow::Borrowed("Order"),
    Cow::Borrowed("Random"),
    Cow::Borrowed("Chord"),
];

const ARP_RATES: &[Cow<'static, str>] = &[
    Cow::Borrowed("1/2"),
    Cow::Borrowed("1/4"),
    Cow::Borrowed("1/4T"),
    Cow::Borrowed("1/8"),
    Cow::Borrowed("1/8D"),
    Cow::Borrowed("1/8T"),
    Cow::Borrowed("1/16"),
    Cow::Borrowed("1/16T"),
    Cow::Borrowed("1/32"),
];

const ARP_RETRIGGERS: &[Cow<'static, str>] = &[
    Cow::Borrowed("Off"),
    Cow::Borrowed("Note"),
    Cow::Borrowed("Bar"),
];

const ARP_VELOCITIES: &[Cow<'static, str>] = &[
    Cow::Borrowed("Input"),
    Cow::Borrowed("Fixed"),
    Cow::Borrowed("Accent"),
];

const ARP_PARAMS: &[ParamDescriptor] = &[
    enum_param(
        arp_params::STYLE,
        "style",
        "Style",
        ARP_STYLES,
        arp_style::UP,
    ),
    enum_param(arp_params::RATE, "rate", "Rate", ARP_RATES, 6),
    param(
        arp_params::GATE_PCT,
        "gate_pct",
        "Gate",
        ParamUnit::Percent,
        5.0,
        200.0,
        65.0,
        None,
    ),
    param(
        arp_params::OCTAVES,
        "octaves",
        "Octaves",
        ParamUnit::Linear,
        1.0,
        4.0,
        1.0,
        Some(1.0),
    ),
    param(
        arp_params::SWING_PCT,
        "swing_pct",
        "Swing",
        ParamUnit::Percent,
        50.0,
        75.0,
        50.0,
        None,
    ),
    param(
        arp_params::LATCH,
        "latch",
        "Latch",
        ParamUnit::Bool,
        0.0,
        1.0,
        0.0,
        Some(1.0),
    ),
    enum_param(
        arp_params::RETRIGGER,
        "retrigger",
        "Retrigger",
        ARP_RETRIGGERS,
        arp_retrigger::NOTE,
    ),
    enum_param(
        arp_params::VELOCITY_MODE,
        "velocity_mode",
        "Velocity Mode",
        ARP_VELOCITIES,
        arp_velocity::INPUT,
    ),
    param(
        arp_params::FIXED_VEL,
        "fixed_vel",
        "Fixed Velocity",
        ParamUnit::Linear,
        1.0,
        127.0,
        100.0,
        Some(1.0),
    ),
];

const PITCH_CLASSES: &[Cow<'static, str>] = &[
    Cow::Borrowed("C"),
    Cow::Borrowed("C#"),
    Cow::Borrowed("D"),
    Cow::Borrowed("D#"),
    Cow::Borrowed("E"),
    Cow::Borrowed("F"),
    Cow::Borrowed("F#"),
    Cow::Borrowed("G"),
    Cow::Borrowed("G#"),
    Cow::Borrowed("A"),
    Cow::Borrowed("A#"),
    Cow::Borrowed("B"),
];

const SCALES: &[Cow<'static, str>] = &[
    Cow::Borrowed("Major"),
    Cow::Borrowed("Minor"),
    Cow::Borrowed("Dorian"),
    Cow::Borrowed("Phrygian"),
    Cow::Borrowed("Lydian"),
    Cow::Borrowed("Mixolydian"),
    Cow::Borrowed("Pent Maj"),
    Cow::Borrowed("Pent Min"),
    Cow::Borrowed("Blues"),
    Cow::Borrowed("Harmonic Min"),
];

const SCALE_MODES: &[Cow<'static, str>] = &[
    Cow::Borrowed("Snap Down"),
    Cow::Borrowed("Snap Up"),
    Cow::Borrowed("Fold"),
    Cow::Borrowed("Filter"),
];

const NOTE_LENGTHS: &[Cow<'static, str>] = &[
    Cow::Borrowed("1/32"),
    Cow::Borrowed("1/16"),
    Cow::Borrowed("1/8"),
    Cow::Borrowed("1/4"),
    Cow::Borrowed("1/2"),
    Cow::Borrowed("1/1"),
];

const NOTE_TRIGGERS: &[Cow<'static, str>] = &[Cow::Borrowed("Note On"), Cow::Borrowed("Note Off")];

const CHORD_PARAMS: &[ParamDescriptor] = &[
    param(
        chord_params::SHIFT_1,
        "shift_1",
        "Voice 1",
        ParamUnit::Linear,
        -24.0,
        24.0,
        4.0,
        Some(1.0),
    ),
    param(
        chord_params::SHIFT_2,
        "shift_2",
        "Voice 2",
        ParamUnit::Linear,
        -24.0,
        24.0,
        7.0,
        Some(1.0),
    ),
    param(
        chord_params::SHIFT_3,
        "shift_3",
        "Voice 3",
        ParamUnit::Linear,
        -24.0,
        24.0,
        0.0,
        Some(1.0),
    ),
    param(
        chord_params::SHIFT_4,
        "shift_4",
        "Voice 4",
        ParamUnit::Linear,
        -24.0,
        24.0,
        0.0,
        Some(1.0),
    ),
    param(
        chord_params::SHIFT_5,
        "shift_5",
        "Voice 5",
        ParamUnit::Linear,
        -24.0,
        24.0,
        0.0,
        Some(1.0),
    ),
    param(
        chord_params::VEL_SCALE_PCT,
        "vel_scale_pct",
        "Voice Velocity",
        ParamUnit::Percent,
        1.0,
        200.0,
        100.0,
        Some(1.0),
    ),
    param(
        chord_params::STRUM_MS,
        "strum_ms",
        "Strum",
        ParamUnit::Ms,
        0.0,
        80.0,
        0.0,
        None,
    ),
];

const SCALE_PARAMS: &[ParamDescriptor] = &[
    enum_param(scale_params::ROOT, "root", "Root", PITCH_CLASSES, 0),
    enum_param(scale_params::SCALE, "scale", "Scale", SCALES, 0),
    enum_param(
        scale_params::MODE,
        "mode",
        "Mode",
        SCALE_MODES,
        scale_mode::SNAP_DOWN,
    ),
    param(
        scale_params::TRANSPOSE_ST,
        "transpose_st",
        "Transpose",
        ParamUnit::Linear,
        -24.0,
        24.0,
        0.0,
        Some(1.0),
    ),
];

const VELOCITY_PARAMS: &[ParamDescriptor] = &[
    param(
        velocity_params::OUT_LOW,
        "out_low",
        "Lowest Velocity",
        ParamUnit::Linear,
        1.0,
        127.0,
        1.0,
        Some(1.0),
    ),
    param(
        velocity_params::OUT_HIGH,
        "out_high",
        "Highest Velocity",
        ParamUnit::Linear,
        1.0,
        127.0,
        127.0,
        Some(1.0),
    ),
    param(
        velocity_params::DRIVE,
        "drive",
        "Drive",
        ParamUnit::Percent,
        -100.0,
        100.0,
        0.0,
        Some(1.0),
    ),
    param(
        velocity_params::RANDOM,
        "random",
        "Random",
        ParamUnit::Linear,
        0.0,
        64.0,
        0.0,
        Some(1.0),
    ),
    param(
        velocity_params::FIXED_MODE,
        "fixed_mode",
        "Fixed",
        ParamUnit::Bool,
        0.0,
        1.0,
        0.0,
        Some(1.0),
    ),
];

const NOTE_LENGTH_PARAMS: &[ParamDescriptor] = &[
    param(
        note_length_params::SYNC,
        "sync",
        "Sync",
        ParamUnit::Bool,
        0.0,
        1.0,
        1.0,
        Some(1.0),
    ),
    enum_param(
        note_length_params::LENGTH_SYNC,
        "length_sync",
        "Synced Length",
        NOTE_LENGTHS,
        2,
    ),
    param(
        note_length_params::LENGTH_MS,
        "length_ms",
        "Length",
        ParamUnit::Ms,
        10.0,
        4000.0,
        250.0,
        None,
    ),
    param(
        note_length_params::GATE_PCT,
        "gate_pct",
        "Gate",
        ParamUnit::Percent,
        10.0,
        200.0,
        100.0,
        None,
    ),
    enum_param(
        note_length_params::TRIGGER,
        "trigger",
        "Trigger",
        NOTE_TRIGGERS,
        note_trigger::NOTE_ON,
    ),
];

/// Canonical v0.1 built-in studio plugin registry (single source of truth across all crates).
pub const BUILTIN_PLUGINS: &[PluginDescriptor] = &[
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_EQ4),
        name: Cow::Borrowed("4-Band EQ"),
        category: PluginCategory::Eq,
        latency_samples: 0,
        params: Cow::Borrowed(EQ4_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_COMP),
        name: Cow::Borrowed("Compressor"),
        category: PluginCategory::Dynamics,
        latency_samples: 0,
        params: Cow::Borrowed(COMP_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_DELAY),
        name: Cow::Borrowed("Stereo Delay"),
        category: PluginCategory::Delay,
        latency_samples: 0,
        params: Cow::Borrowed(DELAY_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_REVERB),
        name: Cow::Borrowed("FDN Reverb"),
        category: PluginCategory::Reverb,
        latency_samples: 0,
        params: Cow::Borrowed(REVERB_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_SYNTH),
        name: Cow::Borrowed("Synth"),
        category: PluginCategory::Instrument,
        latency_samples: 0,
        params: Cow::Borrowed(SYNTH_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_DRUMS),
        name: Cow::Borrowed("Drum Machine"),
        category: PluginCategory::Instrument,
        latency_samples: 0,
        params: Cow::Borrowed(DRUM_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_LIMITER),
        name: Cow::Borrowed("True-Peak Limiter"),
        category: PluginCategory::Dynamics,
        latency_samples: LIMITER_LATENCY_SAMPLES,
        params: Cow::Borrowed(LIMITER_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_GATE),
        name: Cow::Borrowed("Noise Gate"),
        category: PluginCategory::Dynamics,
        latency_samples: 0,
        params: Cow::Borrowed(GATE_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_DRIVE),
        name: Cow::Borrowed("Amp & Drive"),
        category: PluginCategory::Dynamics,
        latency_samples: 0,
        params: Cow::Borrowed(DRIVE_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_MOD),
        name: Cow::Borrowed("Chorus / Tremolo"),
        category: PluginCategory::Delay,
        latency_samples: 0,
        params: Cow::Borrowed(MOD_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_UTILITY),
        name: Cow::Borrowed("Utility"),
        category: PluginCategory::Utility,
        latency_samples: 0,
        params: Cow::Borrowed(UTILITY_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_SAMPLER),
        name: Cow::Borrowed("Sampler"),
        category: PluginCategory::Instrument,
        latency_samples: 0,
        params: Cow::Borrowed(SAMPLER_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_FILTER),
        name: Cow::Borrowed("Auto-Filter"),
        category: PluginCategory::Eq,
        latency_samples: 0,
        params: Cow::Borrowed(FILTER_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_TAPE),
        name: Cow::Borrowed("Tape / Lo-Fi"),
        category: PluginCategory::Dynamics,
        latency_samples: 0,
        params: Cow::Borrowed(TAPE_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_SPECTRUM),
        name: Cow::Borrowed("Spectrum"),
        category: PluginCategory::Utility,
        latency_samples: 0,
        params: Cow::Borrowed(&[]),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_ARP),
        name: Cow::Borrowed("Arpeggiator"),
        category: PluginCategory::MidiEffect,
        latency_samples: 0,
        params: Cow::Borrowed(ARP_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_CHORD),
        name: Cow::Borrowed("Chord"),
        category: PluginCategory::MidiEffect,
        latency_samples: 0,
        params: Cow::Borrowed(CHORD_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_SCALE),
        name: Cow::Borrowed("Scale"),
        category: PluginCategory::MidiEffect,
        latency_samples: 0,
        params: Cow::Borrowed(SCALE_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_VELOCITY),
        name: Cow::Borrowed("Velocity"),
        category: PluginCategory::MidiEffect,
        latency_samples: 0,
        params: Cow::Borrowed(VELOCITY_PARAMS),
    },
    PluginDescriptor {
        uri: Cow::Borrowed(URI_BUILTIN_NOTE_LENGTH),
        name: Cow::Borrowed("Note Length"),
        category: PluginCategory::MidiEffect,
        latency_samples: 0,
        params: Cow::Borrowed(NOTE_LENGTH_PARAMS),
    },
];

/// Whether the detector of this plugin can listen to another track.
pub fn takes_sidechain(uri: &str) -> bool {
    matches!(uri, URI_BUILTIN_COMP | URI_BUILTIN_GATE)
}

/// Lookup a built-in plugin descriptor by canonical URI.
pub fn find_builtin(uri: &str) -> Option<&'static PluginDescriptor> {
    BUILTIN_PLUGINS.iter().find(|p| p.uri.as_ref() == uri)
}
