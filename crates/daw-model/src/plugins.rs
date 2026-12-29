//! Unified CLAP-aligned plugin descriptors and canonical v0.1 built-in registry
//! (ADR 0004 §2.1 & §2.1.1).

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
}

pub mod delay_params {
    pub const TIME_L_MS: u32 = 1;
    pub const TIME_R_MS: u32 = 2;
    pub const FEEDBACK_PCT: u32 = 3;
    pub const HIGH_CUT_HZ: u32 = 4;
    pub const MIX_PCT: u32 = 5;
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
}

/// Values of `synth_params::ENGINE`.
pub mod synth_engine {
    pub const ANALOG: u32 = 0;
    pub const FM: u32 = 1;
    pub const WAVESHAPER: u32 = 2;
    pub const STRINGS: u32 = 3;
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

#[allow(clippy::too_many_arguments)]
const fn param(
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
    }
}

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
    },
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
    },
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
    },
];

const SYNTH_PARAMS: &[ParamDescriptor] = &[
    param(
        synth_params::ENGINE,
        "engine",
        "Engine",
        ParamUnit::Linear,
        0.0,
        3.0,
        0.0,
        Some(1.0),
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
];

const DRUM_PARAMS: &[ParamDescriptor] = &[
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
        uri: Cow::Borrowed(URI_BUILTIN_SAMPLER),
        name: Cow::Borrowed("Grand Piano"),
        category: PluginCategory::Instrument,
        latency_samples: 0,
        params: Cow::Borrowed(SAMPLER_PARAMS),
    },
];

/// Lookup a built-in plugin descriptor by canonical URI.
pub fn find_builtin(uri: &str) -> Option<&'static PluginDescriptor> {
    BUILTIN_PLUGINS.iter().find(|p| p.uri.as_ref() == uri)
}
