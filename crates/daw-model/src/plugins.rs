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
];

/// Lookup a built-in plugin descriptor by canonical URI.
pub fn find_builtin(uri: &str) -> Option<&'static PluginDescriptor> {
    BUILTIN_PLUGINS.iter().find(|p| p.uri.as_ref() == uri)
}
