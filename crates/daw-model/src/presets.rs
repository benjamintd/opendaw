//! Factory presets of the built-in plugins (PRD 0016 §2.2), for the web app and `daw` alike.
//!
//! To add one, append a row to [`FACTORY_PRESETS`]: the plugin, a folder (empty for none), a name
//! that is unique within the plugin, and parameters by key. What a preset leaves out is at its
//! default. Then run `UPDATE_VECTORS=1 cargo test -p daw-model`, which rewrites the web app's copy.
//!
//! Loading a preset copies its values, so changing one here never changes a song.

use crate::packs::SAMPLE_PACKS;
use crate::plugins::{
    PluginDescriptor, URI_BUILTIN_ARP, URI_BUILTIN_CHORD, URI_BUILTIN_COMP, URI_BUILTIN_DELAY,
    URI_BUILTIN_DRIVE, URI_BUILTIN_DRUMS, URI_BUILTIN_EQ4, URI_BUILTIN_FILTER, URI_BUILTIN_GATE,
    URI_BUILTIN_LIMITER, URI_BUILTIN_MOD, URI_BUILTIN_NOTE_LENGTH, URI_BUILTIN_REVERB,
    URI_BUILTIN_SAMPLER, URI_BUILTIN_SCALE, URI_BUILTIN_SYNTH, URI_BUILTIN_TAPE,
    URI_BUILTIN_UTILITY, URI_BUILTIN_VELOCITY, find_builtin,
};
use serde::Serialize;
use serde::ser::{SerializeMap, Serializer};
use std::borrow::Cow;

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct FactoryPreset {
    pub plugin_uri: &'static str,
    /// Folder within the plugin, or empty.
    pub category: &'static str,
    pub name: &'static str,
    #[serde(serialize_with = "as_map")]
    pub params: Cow<'static, [(&'static str, f32)]>,
}

fn as_map<S: Serializer>(params: &[(&'static str, f32)], to: S) -> Result<S::Ok, S::Error> {
    let mut map = to.serialize_map(Some(params.len()))?;
    for (key, value) in params {
        map.serialize_entry(key, value)?;
    }
    map.end()
}

impl FactoryPreset {
    /// Every parameter of the plugin as `(param_id, value)`.
    pub fn values(&self, plugin: &PluginDescriptor) -> Vec<(u32, f32)> {
        plugin
            .params
            .iter()
            .map(|p| {
                let set = self.params.iter().find(|(key, _)| *key == p.key);
                (p.param_id, set.map_or(p.default, |(_, value)| *value))
            })
            .collect()
    }
}

const fn preset(
    plugin_uri: &'static str,
    category: &'static str,
    name: &'static str,
    params: &'static [(&'static str, f32)],
) -> FactoryPreset {
    FactoryPreset {
        plugin_uri,
        category,
        name,
        params: Cow::Borrowed(params),
    }
}

/// All presets, those of the sample packs included.
pub fn factory_presets() -> Vec<FactoryPreset> {
    let mut all = FACTORY_PRESETS.to_vec();
    all.extend(pack_presets());
    all
}

/// One preset per pack of the sampler. The packs after the first need its `pack` parameter.
fn pack_presets() -> Vec<FactoryPreset> {
    let choosable =
        find_builtin(URI_BUILTIN_SAMPLER).is_some_and(|d| d.param_by_key("pack").is_some());
    SAMPLE_PACKS
        .iter()
        .enumerate()
        .filter(|(i, _)| choosable || *i == 0)
        .map(|(i, pack)| FactoryPreset {
            plugin_uri: URI_BUILTIN_SAMPLER,
            category: "",
            name: pack.name,
            params: if choosable {
                Cow::Owned(vec![("pack", i as f32)])
            } else {
                Cow::Borrowed(&[])
            },
        })
        .collect()
}

// Values of the synth's `engine`.
const ANALOG: f32 = 0.0;
const FM: f32 = 1.0;
const WAVESHAPER: f32 = 2.0;
const STRINGS: f32 = 3.0;
const NOISE: f32 = 4.0;
const SUPERSAW: f32 = 5.0;

// Values of the synth's `voice_mode`.
const MONO: f32 = 1.0;
const LEGATO: f32 = 2.0;

// Values of `lfo_sync`.
const SYNC_1_4: f32 = 1.0;
const SYNC_1_8: f32 = 2.0;
const SYNC_1_8D: f32 = 3.0;
const SYNC_1_16: f32 = 4.0;

// FM's `harmonics_pct` is the ratio of the operators. These are the ones in tune.
const RATIO_1: f32 = 23.4;
const RATIO_2: f32 = 47.7;
const RATIO_3: f32 = 65.0;
const RATIO_4: f32 = 75.0;
/// FM's `morph_pct` without feedback.
const NO_FEEDBACK: f32 = 50.0;
/// Analog's `harmonics_pct` with both oscillators at one pitch.
const UNISON: f32 = 50.0;

// Values of the arpeggiator's `style`, `rate`, `retrigger` and `velocity_mode`.
const ARP_UP_DOWN: f32 = 2.0;
const ARP_ORDER: f32 = 4.0;
const ARP_RANDOM: f32 = 5.0;
const ARP_CHORD: f32 = 6.0;
const ARP_1_8: f32 = 3.0;
const ARP_FREE: f32 = 0.0;
const ARP_BAR: f32 = 2.0;
const ARP_FIXED: f32 = 1.0;
const ARP_ACCENT: f32 = 2.0;

// Values of `scale` and `mode` of the scale, and of `length_sync` and `trigger` of the note length.
const SCALE_MINOR: f32 = 1.0;
const SCALE_DORIAN: f32 = 2.0;
const SCALE_PENT_MAJ: f32 = 6.0;
const SCALE_PENT_MIN: f32 = 7.0;
const SCALE_BLUES: f32 = 8.0;
const SCALE_FOLD: f32 = 2.0;
const SCALE_FILTER: f32 = 3.0;
const LENGTH_1_16: f32 = 1.0;
const LENGTH_1_4: f32 = 3.0;
const LENGTH_1_1: f32 = 5.0;
const ON_NOTE_OFF: f32 = 1.0;

/// Levels are matched by loudness: `daw-integration-tests` measures every synth and drum preset.
#[rustfmt::skip]
pub const FACTORY_PRESETS: &[FactoryPreset] = &[
    // ── Synth ──
    preset(URI_BUILTIN_SYNTH, "Bass", "Sub Sine", &[
        ("engine", FM), ("harmonics_pct", RATIO_1), ("timbre_pct", 12.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 4.0), ("decay_ms", 600.0), ("sustain_pct", 85.0), ("release_ms", 120.0),
        ("cutoff_hz", 900.0), ("resonance_pct", 0.0), ("filter_env_pct", 0.0), ("spread_pct", 0.0), ("level_db", 4.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "FM Donk Bass", &[
        ("engine", FM), ("harmonics_pct", RATIO_2), ("timbre_pct", 58.0), ("morph_pct", 40.0),
        ("attack_ms", 1.0), ("decay_ms", 280.0), ("sustain_pct", 20.0), ("release_ms", 90.0),
        ("cutoff_hz", 220.0), ("resonance_pct", 25.0), ("filter_env_pct", 80.0), ("spread_pct", 0.0), ("level_db", 7.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "Reese Growl", &[
        ("engine", ANALOG), ("harmonics_pct", 52.6), ("timbre_pct", 45.0), ("morph_pct", 52.0),
        ("attack_ms", 8.0), ("decay_ms", 900.0), ("sustain_pct", 80.0), ("release_ms", 160.0),
        ("cutoff_hz", 700.0), ("resonance_pct", 30.0), ("filter_env_pct", 25.0), ("spread_pct", 0.0), ("level_db", 5.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "Acid Pluck", &[
        ("engine", ANALOG), ("harmonics_pct", UNISON), ("timbre_pct", 25.0), ("morph_pct", 50.0),
        ("attack_ms", 1.0), ("decay_ms", 420.0), ("sustain_pct", 35.0), ("release_ms", 70.0),
        ("cutoff_hz", 420.0), ("resonance_pct", 52.0), ("filter_env_pct", 65.0), ("spread_pct", 0.0), ("level_db", 8.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "West Coast Sub", &[
        ("engine", WAVESHAPER), ("harmonics_pct", 45.0), ("timbre_pct", 62.0), ("morph_pct", 8.0),
        ("attack_ms", 3.0), ("decay_ms", 700.0), ("sustain_pct", 75.0), ("release_ms", 140.0),
        ("cutoff_hz", 420.0), ("resonance_pct", 12.0), ("filter_env_pct", 45.0), ("spread_pct", 0.0), ("level_db", 5.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "808 Glide Sub", &[
        ("engine", FM), ("harmonics_pct", RATIO_1), ("timbre_pct", 5.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 2.0), ("decay_ms", 1400.0), ("sustain_pct", 45.0), ("release_ms", 380.0),
        ("cutoff_hz", 320.0), ("resonance_pct", 5.0), ("filter_env_pct", 10.0), ("spread_pct", 0.0), ("level_db", 4.5),
        ("sub_level_pct", 45.0), ("voice_mode", LEGATO), ("glide_ms", 140.0), ("pitch_env_st", 14.0), ("pitch_env_ms", 28.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "808 Distorted Slide", &[
        ("engine", WAVESHAPER), ("harmonics_pct", 76.0), ("timbre_pct", 88.0), ("morph_pct", 55.0),
        ("attack_ms", 1.0), ("decay_ms", 1400.0), ("sustain_pct", 82.0), ("release_ms", 480.0),
        ("cutoff_hz", 2400.0), ("resonance_pct", 18.0), ("filter_env_pct", 20.0), ("spread_pct", 0.0), ("level_db", 1.3),
        ("sub_level_pct", 90.0), ("voice_mode", LEGATO), ("glide_ms", 180.0), ("pitch_env_st", 18.0), ("pitch_env_ms", 22.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "Acid 303 Squelch", &[
        ("engine", ANALOG), ("harmonics_pct", UNISON), ("timbre_pct", 10.0), ("morph_pct", 48.0),
        ("attack_ms", 1.0), ("decay_ms", 340.0), ("sustain_pct", 38.0), ("release_ms", 85.0),
        ("cutoff_hz", 320.0), ("resonance_pct", 82.0), ("filter_env_pct", 92.0), ("spread_pct", 0.0), ("level_db", 10.5),
        ("voice_mode", MONO), ("glide_ms", 55.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "Moog Punch Bass", &[
        ("engine", ANALOG), ("harmonics_pct", 50.8), ("timbre_pct", 35.0), ("morph_pct", 45.0),
        ("attack_ms", 1.0), ("decay_ms", 155.0), ("sustain_pct", 22.0), ("release_ms", 45.0),
        ("cutoff_hz", 210.0), ("resonance_pct", 32.0), ("filter_env_pct", 85.0), ("spread_pct", 0.0), ("level_db", 11.5),
        ("sub_level_pct", 95.0), ("voice_mode", MONO), ("pitch_env_st", 8.0), ("pitch_env_ms", 18.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "UKG Organ Bass", &[
        ("engine", FM), ("harmonics_pct", RATIO_2), ("timbre_pct", 42.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 1.0), ("decay_ms", 220.0), ("sustain_pct", 22.0), ("release_ms", 70.0),
        ("cutoff_hz", 1800.0), ("resonance_pct", 10.0), ("filter_env_pct", 30.0), ("spread_pct", 0.0), ("level_db", 11.5),
        ("sub_level_pct", 30.0), ("voice_mode", MONO),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "Wobble Sub", &[
        ("engine", ANALOG), ("harmonics_pct", 52.0), ("timbre_pct", 55.0), ("morph_pct", 50.0),
        ("attack_ms", 5.0), ("decay_ms", 800.0), ("sustain_pct", 100.0), ("release_ms", 140.0),
        ("cutoff_hz", 220.0), ("resonance_pct", 55.0), ("filter_env_pct", 0.0), ("spread_pct", 0.0), ("level_db", 0.9),
        ("sub_level_pct", 90.0), ("voice_mode", MONO), ("lfo_sync", SYNC_1_8), ("lfo_to_cutoff_pct", 95.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "Dubstep Growl", &[
        ("engine", WAVESHAPER), ("harmonics_pct", 82.0), ("timbre_pct", 90.0), ("morph_pct", 70.0),
        ("attack_ms", 4.0), ("decay_ms", 900.0), ("sustain_pct", 85.0), ("release_ms", 120.0),
        ("cutoff_hz", 420.0), ("resonance_pct", 62.0), ("filter_env_pct", 15.0), ("spread_pct", 0.0), ("level_db", -0.5),
        ("sub_level_pct", 50.0), ("voice_mode", MONO), ("lfo_sync", SYNC_1_8D), ("lfo_to_cutoff_pct", 95.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "Funk Mono Bass", &[
        ("engine", ANALOG), ("harmonics_pct", 37.8), ("timbre_pct", 88.0), ("morph_pct", 92.0),
        ("attack_ms", 1.0), ("decay_ms", 160.0), ("sustain_pct", 55.0), ("release_ms", 65.0),
        ("cutoff_hz", 1800.0), ("resonance_pct", 45.0), ("filter_env_pct", 60.0), ("spread_pct", 0.0), ("level_db", 8.6),
        ("voice_mode", MONO), ("glide_ms", 35.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "Deep House Pluck", &[
        ("engine", FM), ("harmonics_pct", RATIO_3), ("timbre_pct", 26.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 1.0), ("decay_ms", 340.0), ("sustain_pct", 28.0), ("release_ms", 110.0),
        ("cutoff_hz", 850.0), ("resonance_pct", 10.0), ("filter_env_pct", 45.0), ("spread_pct", 0.0), ("level_db", 8.5),
        ("sub_level_pct", 65.0), ("voice_mode", MONO),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "Supersaw Bass", &[
        ("engine", SUPERSAW), ("harmonics_pct", 72.0), ("timbre_pct", 85.0), ("morph_pct", 15.0),
        ("attack_ms", 4.0), ("decay_ms", 600.0), ("sustain_pct", 82.0), ("release_ms", 130.0),
        ("cutoff_hz", 2000.0), ("resonance_pct", 15.0), ("filter_env_pct", 20.0), ("spread_pct", 0.0), ("level_db", 5.5),
        ("sub_level_pct", 95.0), ("voice_mode", MONO),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "Rubber Pitch Bass", &[
        ("engine", WAVESHAPER), ("harmonics_pct", 30.0), ("timbre_pct", 45.0), ("morph_pct", 22.0),
        ("attack_ms", 2.0), ("decay_ms", 240.0), ("sustain_pct", 25.0), ("release_ms", 90.0),
        ("cutoff_hz", 850.0), ("resonance_pct", 28.0), ("filter_env_pct", 35.0), ("spread_pct", 0.0), ("level_db", 11.3),
        ("voice_mode", MONO), ("pitch_env_st", -12.0), ("pitch_env_ms", 45.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "Lately FM Bass", &[
        ("engine", FM), ("harmonics_pct", RATIO_1), ("timbre_pct", 66.0), ("morph_pct", 84.0),
        ("attack_ms", 1.0), ("decay_ms", 320.0), ("sustain_pct", 22.0), ("release_ms", 95.0),
        ("cutoff_hz", 2600.0), ("resonance_pct", 0.0), ("filter_env_pct", 35.0), ("spread_pct", 0.0), ("level_db", 10.0),
        ("voice_mode", MONO),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "Neuro Reese", &[
        ("engine", SUPERSAW), ("harmonics_pct", 84.0), ("timbre_pct", 95.0), ("morph_pct", 50.0),
        ("attack_ms", 18.0), ("decay_ms", 1200.0), ("sustain_pct", 90.0), ("release_ms", 220.0),
        ("cutoff_hz", 1400.0), ("resonance_pct", 68.0), ("filter_env_pct", 0.0), ("spread_pct", 0.0), ("level_db", 3.5),
        ("sub_level_pct", 20.0), ("voice_mode", LEGATO), ("glide_ms", 90.0), ("lfo_rate_hz", 1.2), ("lfo_to_cutoff_pct", 72.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "Synthwave Octave", &[
        ("engine", ANALOG), ("harmonics_pct", 75.0), ("timbre_pct", 42.0), ("morph_pct", 48.0),
        ("attack_ms", 2.0), ("decay_ms", 340.0), ("sustain_pct", 60.0), ("release_ms", 110.0),
        ("cutoff_hz", 1600.0), ("resonance_pct", 18.0), ("filter_env_pct", 40.0), ("spread_pct", 0.0), ("level_db", 7.2),
        ("voice_mode", MONO),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "Taurus Sub Drone", &[
        ("engine", STRINGS), ("harmonics_pct", 42.0), ("timbre_pct", 20.0), ("morph_pct", 15.0),
        ("attack_ms", 45.0), ("decay_ms", 1500.0), ("sustain_pct", 92.0), ("release_ms", 600.0),
        ("cutoff_hz", 380.0), ("resonance_pct", 12.0), ("filter_env_pct", 0.0), ("spread_pct", 15.0), ("level_db", 5.2),
        ("sub_level_pct", 95.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Bass", "Sub Pluck 808", &[
        ("engine", FM), ("harmonics_pct", RATIO_1), ("timbre_pct", 0.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 1.0), ("decay_ms", 340.0), ("sustain_pct", 25.0), ("release_ms", 120.0),
        ("cutoff_hz", 180.0), ("resonance_pct", 0.0), ("filter_env_pct", 15.0), ("spread_pct", 0.0), ("level_db", 9.0),
        ("sub_level_pct", 100.0), ("voice_mode", MONO), ("pitch_env_st", 22.0), ("pitch_env_ms", 18.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Keys & Bells", "FM E-Piano", &[
        ("engine", FM), ("harmonics_pct", RATIO_1), ("timbre_pct", 42.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 1.0), ("decay_ms", 1800.0), ("sustain_pct", 8.0), ("release_ms", 260.0),
        ("cutoff_hz", 900.0), ("resonance_pct", 0.0), ("filter_env_pct", 55.0), ("spread_pct", 45.0), ("level_db", 3.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Keys & Bells", "Glass Marimba", &[
        ("engine", FM), ("harmonics_pct", RATIO_4), ("timbre_pct", 28.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 1.0), ("decay_ms", 420.0), ("sustain_pct", 0.0), ("release_ms", 260.0),
        ("cutoff_hz", 600.0), ("resonance_pct", 5.0), ("filter_env_pct", 75.0), ("spread_pct", 60.0), ("level_db", 6.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Keys & Bells", "DX Tine Bell", &[
        // A ratio of about 3.5, which no harmonic series has: a bell.
        ("engine", FM), ("harmonics_pct", 70.5), ("timbre_pct", 45.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 1.0), ("decay_ms", 2600.0), ("sustain_pct", 0.0), ("release_ms", 1800.0),
        ("cutoff_hz", 2500.0), ("resonance_pct", 0.0), ("filter_env_pct", 40.0), ("spread_pct", 70.0), ("level_db", 1.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Keys & Bells", "Wurlitzer Bite", &[
        ("engine", WAVESHAPER), ("harmonics_pct", 62.0), ("timbre_pct", 42.0), ("morph_pct", 30.0),
        ("attack_ms", 1.0), ("decay_ms", 1100.0), ("sustain_pct", 15.0), ("release_ms", 180.0),
        ("cutoff_hz", 700.0), ("resonance_pct", 10.0), ("filter_env_pct", 50.0), ("spread_pct", 35.0), ("level_db", 7.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Keys & Bells", "Toy Celeste", &[
        ("engine", FM), ("harmonics_pct", 100.0), ("timbre_pct", 24.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 1.0), ("decay_ms", 900.0), ("sustain_pct", 0.0), ("release_ms", 700.0),
        ("cutoff_hz", 6000.0), ("resonance_pct", 0.0), ("filter_env_pct", 20.0), ("spread_pct", 60.0), ("level_db", 5.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Keys & Bells", "Drawbar Organ", &[
        ("engine", STRINGS), ("harmonics_pct", 20.0), ("timbre_pct", 75.0), ("morph_pct", 82.0),
        ("attack_ms", 3.0), ("decay_ms", 500.0), ("sustain_pct", 100.0), ("release_ms", 45.0),
        ("cutoff_hz", 4200.0), ("resonance_pct", 0.0), ("filter_env_pct", 0.0), ("spread_pct", 25.0), ("level_db", 1.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Keys & Bells", "Jazz Organ", &[
        ("engine", FM), ("harmonics_pct", RATIO_2), ("timbre_pct", 34.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 2.0), ("decay_ms", 600.0), ("sustain_pct", 82.0), ("release_ms", 55.0),
        ("cutoff_hz", 1600.0), ("resonance_pct", 8.0), ("filter_env_pct", 18.0), ("spread_pct", 30.0), ("level_db", -3.0),
        ("lfo_rate_hz", 6.2), ("lfo_to_pitch_cents", 14.0), ("pitch_env_st", 12.0), ("pitch_env_ms", 8.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Keys & Bells", "Clavinet Bite", &[
        ("engine", WAVESHAPER), ("harmonics_pct", 88.0), ("timbre_pct", 76.0), ("morph_pct", 78.0),
        ("attack_ms", 1.0), ("decay_ms", 310.0), ("sustain_pct", 0.0), ("release_ms", 65.0),
        ("cutoff_hz", 2400.0), ("resonance_pct", 32.0), ("filter_env_pct", 55.0), ("spread_pct", 30.0), ("level_db", 8.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Keys & Bells", "Warm Rhodes FM", &[
        ("engine", FM), ("harmonics_pct", RATIO_1), ("timbre_pct", 18.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 2.0), ("decay_ms", 2200.0), ("sustain_pct", 25.0), ("release_ms", 420.0),
        ("cutoff_hz", 1200.0), ("resonance_pct", 0.0), ("filter_env_pct", 25.0), ("spread_pct", 55.0), ("level_db", 2.5),
        ("lfo_rate_hz", 4.4), ("lfo_to_cutoff_pct", 28.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Keys & Bells", "Music Box", &[
        ("engine", FM), ("harmonics_pct", RATIO_4), ("timbre_pct", 14.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 1.0), ("decay_ms", 1400.0), ("sustain_pct", 0.0), ("release_ms", 1100.0),
        ("cutoff_hz", 9500.0), ("resonance_pct", 0.0), ("filter_env_pct", 10.0), ("spread_pct", 65.0), ("level_db", 4.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Keys & Bells", "Synth Harpsichord", &[
        ("engine", ANALOG), ("harmonics_pct", UNISON), ("timbre_pct", 82.0), ("morph_pct", 18.0),
        ("attack_ms", 1.0), ("decay_ms", 520.0), ("sustain_pct", 0.0), ("release_ms", 90.0),
        ("cutoff_hz", 5200.0), ("resonance_pct", 15.0), ("filter_env_pct", 30.0), ("spread_pct", 40.0), ("level_db", 9.4),
    ]),
    preset(URI_BUILTIN_SYNTH, "Keys & Bells", "Supersaw Keys", &[
        ("engine", SUPERSAW), ("harmonics_pct", 32.0), ("timbre_pct", 65.0), ("morph_pct", 45.0),
        ("attack_ms", 4.0), ("decay_ms", 700.0), ("sustain_pct", 32.0), ("release_ms", 320.0),
        ("cutoff_hz", 1100.0), ("resonance_pct", 14.0), ("filter_env_pct", 55.0), ("spread_pct", 45.0), ("level_db", 8.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Keys & Bells", "Vibe Tremolo", &[
        ("engine", FM), ("harmonics_pct", RATIO_3), ("timbre_pct", 16.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 2.0), ("decay_ms", 1900.0), ("sustain_pct", 0.0), ("release_ms", 950.0),
        ("cutoff_hz", 1800.0), ("resonance_pct", 5.0), ("filter_env_pct", 20.0), ("spread_pct", 65.0), ("level_db", 3.8),
        ("lfo_rate_hz", 5.8), ("lfo_to_cutoff_pct", 52.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Keys & Bells", "Lo-Fi Toy Piano", &[
        ("engine", WAVESHAPER), ("harmonics_pct", 25.0), ("timbre_pct", 55.0), ("morph_pct", 88.0),
        ("attack_ms", 4.0), ("decay_ms", 540.0), ("sustain_pct", 26.0), ("release_ms", 260.0),
        ("cutoff_hz", 1800.0), ("resonance_pct", 14.0), ("filter_env_pct", 35.0), ("spread_pct", 40.0), ("level_db", 8.9),
        ("lfo_rate_hz", 2.4), ("lfo_to_pitch_cents", 22.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Keys & Bells", "Church Pipe Organ", &[
        ("engine", STRINGS), ("harmonics_pct", 35.0), ("timbre_pct", 96.0), ("morph_pct", 45.0),
        ("attack_ms", 25.0), ("decay_ms", 1000.0), ("sustain_pct", 100.0), ("release_ms", 550.0),
        ("cutoff_hz", 8500.0), ("resonance_pct", 0.0), ("filter_env_pct", 0.0), ("spread_pct", 55.0), ("level_db", -0.8),
        ("sub_level_pct", 65.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Sync Screamer", &[
        ("engine", ANALOG), ("harmonics_pct", UNISON), ("timbre_pct", 84.0), ("morph_pct", 94.0),
        ("attack_ms", 4.0), ("decay_ms", 500.0), ("sustain_pct", 85.0), ("release_ms", 180.0),
        ("cutoff_hz", 5000.0), ("resonance_pct", 30.0), ("filter_env_pct", 25.0), ("spread_pct", 10.0), ("level_db", 2.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Square Fifth Lead", &[
        // The saw a fifth above the square.
        ("engine", ANALOG), ("harmonics_pct", 62.2), ("timbre_pct", 50.0), ("morph_pct", 62.0),
        ("attack_ms", 6.0), ("decay_ms", 400.0), ("sustain_pct", 75.0), ("release_ms", 200.0),
        ("cutoff_hz", 3200.0), ("resonance_pct", 18.0), ("filter_env_pct", 20.0), ("spread_pct", 15.0), ("level_db", 3.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Folded Mono Lead", &[
        ("engine", WAVESHAPER), ("harmonics_pct", 80.0), ("timbre_pct", 72.0), ("morph_pct", 45.0),
        ("attack_ms", 5.0), ("decay_ms", 600.0), ("sustain_pct", 75.0), ("release_ms", 160.0),
        ("cutoff_hz", 3500.0), ("resonance_pct", 15.0), ("filter_env_pct", 20.0), ("spread_pct", 0.0), ("level_db", 2.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "FM Metallic Lead", &[
        ("engine", FM), ("harmonics_pct", RATIO_3), ("timbre_pct", 62.0), ("morph_pct", 78.0),
        ("attack_ms", 3.0), ("decay_ms", 700.0), ("sustain_pct", 70.0), ("release_ms", 220.0),
        ("cutoff_hz", 7000.0), ("resonance_pct", 10.0), ("filter_env_pct", 15.0), ("spread_pct", 20.0), ("level_db", -1.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Supersaw Anthem", &[
        ("engine", SUPERSAW), ("harmonics_pct", 78.0), ("timbre_pct", 95.0), ("morph_pct", 96.0),
        ("attack_ms", 4.0), ("decay_ms", 500.0), ("sustain_pct", 92.0), ("release_ms", 260.0),
        ("cutoff_hz", 16000.0), ("resonance_pct", 5.0), ("filter_env_pct", 0.0), ("spread_pct", 40.0), ("level_db", 2.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Portamento Sine", &[
        ("engine", FM), ("harmonics_pct", RATIO_1), ("timbre_pct", 6.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 14.0), ("decay_ms", 400.0), ("sustain_pct", 92.0), ("release_ms", 240.0),
        ("cutoff_hz", 4000.0), ("resonance_pct", 0.0), ("filter_env_pct", 0.0), ("spread_pct", 0.0), ("level_db", 1.0),
        ("voice_mode", LEGATO), ("glide_ms", 125.0), ("lfo_rate_hz", 5.4), ("lfo_to_pitch_cents", 22.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Retro Brass Lead", &[
        ("engine", ANALOG), ("harmonics_pct", 51.8), ("timbre_pct", 24.0), ("morph_pct", 46.0),
        ("attack_ms", 95.0), ("decay_ms", 450.0), ("sustain_pct", 78.0), ("release_ms", 380.0),
        ("cutoff_hz", 780.0), ("resonance_pct", 16.0), ("filter_env_pct", 75.0), ("spread_pct", 20.0), ("level_db", 5.0),
        ("sub_level_pct", 35.0), ("voice_mode", MONO), ("glide_ms", 40.0), ("lfo_rate_hz", 5.0), ("lfo_to_pitch_cents", 16.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Synthwave Saw", &[
        ("engine", SUPERSAW), ("harmonics_pct", 36.0), ("timbre_pct", 65.0), ("morph_pct", 35.0),
        ("attack_ms", 8.0), ("decay_ms", 550.0), ("sustain_pct", 75.0), ("release_ms", 280.0),
        ("cutoff_hz", 2400.0), ("resonance_pct", 22.0), ("filter_env_pct", 35.0), ("spread_pct", 25.0), ("level_db", 4.3),
        ("voice_mode", LEGATO), ("glide_ms", 50.0), ("lfo_rate_hz", 4.8), ("lfo_to_pitch_cents", 14.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Fluty Mono", &[
        ("engine", ANALOG), ("harmonics_pct", UNISON), ("timbre_pct", 0.0), ("morph_pct", 8.0),
        ("attack_ms", 55.0), ("decay_ms", 500.0), ("sustain_pct", 85.0), ("release_ms", 280.0),
        ("cutoff_hz", 2200.0), ("resonance_pct", 5.0), ("filter_env_pct", 0.0), ("spread_pct", 10.0), ("level_db", 8.9),
        ("voice_mode", LEGATO), ("glide_ms", 65.0), ("lfo_rate_hz", 5.2), ("lfo_to_pitch_cents", 28.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Detuned Pluck Lead", &[
        ("engine", SUPERSAW), ("harmonics_pct", 54.0), ("timbre_pct", 82.0), ("morph_pct", 55.0),
        ("attack_ms", 1.0), ("decay_ms", 260.0), ("sustain_pct", 25.0), ("release_ms", 160.0),
        ("cutoff_hz", 1100.0), ("resonance_pct", 18.0), ("filter_env_pct", 78.0), ("spread_pct", 30.0), ("level_db", 12.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Chiptune Square", &[
        ("engine", ANALOG), ("harmonics_pct", UNISON), ("timbre_pct", 18.0), ("morph_pct", 96.0),
        ("attack_ms", 1.0), ("decay_ms", 120.0), ("sustain_pct", 88.0), ("release_ms", 25.0),
        ("cutoff_hz", 12000.0), ("resonance_pct", 0.0), ("filter_env_pct", 0.0), ("spread_pct", 0.0), ("level_db", 6.5),
        ("voice_mode", MONO),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Trance Gate Lead", &[
        ("engine", SUPERSAW), ("harmonics_pct", 72.0), ("timbre_pct", 95.0), ("morph_pct", 60.0),
        ("attack_ms", 3.0), ("decay_ms", 400.0), ("sustain_pct", 95.0), ("release_ms", 180.0),
        ("cutoff_hz", 1400.0), ("resonance_pct", 30.0), ("filter_env_pct", 0.0), ("spread_pct", 40.0), ("level_db", 2.8),
        ("lfo_sync", SYNC_1_16), ("lfo_to_cutoff_pct", 92.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Acid Lead", &[
        ("engine", ANALOG), ("harmonics_pct", UNISON), ("timbre_pct", 22.0), ("morph_pct", 50.0),
        ("attack_ms", 2.0), ("decay_ms", 300.0), ("sustain_pct", 55.0), ("release_ms", 100.0),
        ("cutoff_hz", 850.0), ("resonance_pct", 78.0), ("filter_env_pct", 65.0), ("spread_pct", 0.0), ("level_db", 0.0),
        ("voice_mode", LEGATO), ("glide_ms", 75.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Laser Zap Lead", &[
        ("engine", WAVESHAPER), ("harmonics_pct", 60.0), ("timbre_pct", 65.0), ("morph_pct", 30.0),
        ("attack_ms", 1.0), ("decay_ms", 180.0), ("sustain_pct", 30.0), ("release_ms", 90.0),
        ("cutoff_hz", 3800.0), ("resonance_pct", 35.0), ("filter_env_pct", 40.0), ("spread_pct", 10.0), ("level_db", 8.7),
        ("voice_mode", MONO), ("pitch_env_st", 24.0), ("pitch_env_ms", 35.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Bowed FM Solo", &[
        ("engine", FM), ("harmonics_pct", RATIO_2), ("timbre_pct", 32.0), ("morph_pct", 62.0),
        ("attack_ms", 180.0), ("decay_ms", 900.0), ("sustain_pct", 80.0), ("release_ms", 420.0),
        ("cutoff_hz", 3000.0), ("resonance_pct", 10.0), ("filter_env_pct", 20.0), ("spread_pct", 20.0), ("level_db", 0.1),
        ("voice_mode", LEGATO), ("glide_ms", 95.0), ("lfo_rate_hz", 5.5), ("lfo_to_pitch_cents", 35.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Octave Supersaw", &[
        ("engine", SUPERSAW), ("harmonics_pct", 42.0), ("timbre_pct", 72.0), ("morph_pct", 5.0),
        ("attack_ms", 4.0), ("decay_ms", 600.0), ("sustain_pct", 88.0), ("release_ms", 350.0),
        ("cutoff_hz", 2800.0), ("resonance_pct", 10.0), ("filter_env_pct", 0.0), ("spread_pct", 40.0), ("level_db", 0.0),
        ("sub_level_pct", 85.0), ("voice_mode", LEGATO), ("glide_ms", 65.0), ("lfo_rate_hz", 5.0), ("lfo_to_pitch_cents", 18.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Nasal Reed Lead", &[
        ("engine", ANALOG), ("harmonics_pct", UNISON), ("timbre_pct", 34.0), ("morph_pct", 90.0),
        ("attack_ms", 12.0), ("decay_ms", 400.0), ("sustain_pct", 82.0), ("release_ms", 120.0),
        ("cutoff_hz", 1400.0), ("resonance_pct", 58.0), ("filter_env_pct", 10.0), ("spread_pct", 0.0), ("level_db", -2.3),
        ("voice_mode", MONO), ("glide_ms", 25.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Lo-Fi Warble Lead", &[
        ("engine", ANALOG), ("harmonics_pct", 51.2), ("timbre_pct", 30.0), ("morph_pct", 35.0),
        ("attack_ms", 18.0), ("decay_ms", 700.0), ("sustain_pct", 68.0), ("release_ms", 320.0),
        ("cutoff_hz", 1500.0), ("resonance_pct", 24.0), ("filter_env_pct", 15.0), ("spread_pct", 15.0), ("level_db", 4.0),
        ("voice_mode", LEGATO), ("glide_ms", 85.0), ("lfo_rate_hz", 3.2), ("lfo_to_pitch_cents", 32.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Bell Harmonics Lead", &[
        ("engine", FM), ("harmonics_pct", RATIO_4), ("timbre_pct", 44.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 2.0), ("decay_ms", 550.0), ("sustain_pct", 38.0), ("release_ms", 650.0),
        ("cutoff_hz", 8000.0), ("resonance_pct", 0.0), ("filter_env_pct", 20.0), ("spread_pct", 40.0), ("level_db", 3.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Lead", "Gritty Fold Solo", &[
        ("engine", WAVESHAPER), ("harmonics_pct", 92.0), ("timbre_pct", 88.0), ("morph_pct", 65.0),
        ("attack_ms", 3.0), ("decay_ms", 450.0), ("sustain_pct", 80.0), ("release_ms", 140.0),
        ("cutoff_hz", 2600.0), ("resonance_pct", 25.0), ("filter_env_pct", 25.0), ("spread_pct", 0.0), ("level_db", -0.6),
        ("sub_level_pct", 55.0), ("voice_mode", MONO), ("glide_ms", 70.0), ("pitch_env_st", 7.0), ("pitch_env_ms", 18.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pluck", "Koto String", &[
        ("engine", WAVESHAPER), ("harmonics_pct", 20.0), ("timbre_pct", 55.0), ("morph_pct", 75.0),
        ("attack_ms", 1.0), ("decay_ms", 700.0), ("sustain_pct", 0.0), ("release_ms", 350.0),
        ("cutoff_hz", 700.0), ("resonance_pct", 35.0), ("filter_env_pct", 70.0), ("spread_pct", 50.0), ("level_db", 6.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pluck", "Analog Zap", &[
        ("engine", ANALOG), ("harmonics_pct", 51.5), ("timbre_pct", 40.0), ("morph_pct", 50.0),
        ("attack_ms", 1.0), ("decay_ms", 230.0), ("sustain_pct", 0.0), ("release_ms", 120.0),
        ("cutoff_hz", 350.0), ("resonance_pct", 45.0), ("filter_env_pct", 90.0), ("spread_pct", 35.0), ("level_db", 10.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pluck", "Kalimba FM", &[
        ("engine", FM), ("harmonics_pct", 85.5), ("timbre_pct", 26.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 1.0), ("decay_ms", 750.0), ("sustain_pct", 0.0), ("release_ms", 450.0),
        ("cutoff_hz", 1200.0), ("resonance_pct", 0.0), ("filter_env_pct", 55.0), ("spread_pct", 55.0), ("level_db", 6.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pluck", "Muted Synth Guitar", &[
        ("engine", ANALOG), ("harmonics_pct", UNISON), ("timbre_pct", 22.0), ("morph_pct", 58.0),
        ("attack_ms", 1.0), ("decay_ms", 300.0), ("sustain_pct", 4.0), ("release_ms", 80.0),
        ("cutoff_hz", 900.0), ("resonance_pct", 20.0), ("filter_env_pct", 35.0), ("spread_pct", 25.0), ("level_db", 11.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pluck", "Harp Pluck", &[
        ("engine", FM), ("harmonics_pct", RATIO_2), ("timbre_pct", 24.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 2.0), ("decay_ms", 1050.0), ("sustain_pct", 0.0), ("release_ms", 750.0),
        ("cutoff_hz", 2200.0), ("resonance_pct", 0.0), ("filter_env_pct", 45.0), ("spread_pct", 65.0), ("level_db", 3.3),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pluck", "Marimba Wood", &[
        ("engine", FM), ("harmonics_pct", RATIO_4), ("timbre_pct", 22.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 1.0), ("decay_ms", 180.0), ("sustain_pct", 0.0), ("release_ms", 95.0),
        ("cutoff_hz", 650.0), ("resonance_pct", 10.0), ("filter_env_pct", 45.0), ("spread_pct", 45.0), ("level_db", 12.0),
        ("pitch_env_st", 4.0), ("pitch_env_ms", 10.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pluck", "Pizzicato Synth", &[
        ("engine", STRINGS), ("harmonics_pct", 25.0), ("timbre_pct", 20.0), ("morph_pct", 5.0),
        ("attack_ms", 1.0), ("decay_ms", 240.0), ("sustain_pct", 28.0), ("release_ms", 120.0),
        ("cutoff_hz", 1100.0), ("resonance_pct", 12.0), ("filter_env_pct", 35.0), ("spread_pct", 40.0), ("level_db", 11.2),
        ("sub_level_pct", 55.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pluck", "Tropical Pluck", &[
        ("engine", ANALOG), ("harmonics_pct", 75.0), ("timbre_pct", 8.0), ("morph_pct", 5.0),
        ("attack_ms", 1.0), ("decay_ms", 460.0), ("sustain_pct", 24.0), ("release_ms", 340.0),
        ("cutoff_hz", 2400.0), ("resonance_pct", 25.0), ("filter_env_pct", 45.0), ("spread_pct", 55.0), ("level_db", 12.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pluck", "Steel Drum FM", &[
        ("engine", FM), ("harmonics_pct", RATIO_3), ("timbre_pct", 50.0), ("morph_pct", 56.0),
        ("attack_ms", 1.0), ("decay_ms", 360.0), ("sustain_pct", 0.0), ("release_ms", 210.0),
        ("cutoff_hz", 3600.0), ("resonance_pct", 12.0), ("filter_env_pct", 30.0), ("spread_pct", 50.0), ("level_db", 6.1),
        ("pitch_env_st", 2.5), ("pitch_env_ms", 16.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pluck", "Trance Supersaw Pluck", &[
        ("engine", SUPERSAW), ("harmonics_pct", 88.0), ("timbre_pct", 100.0), ("morph_pct", 98.0),
        ("attack_ms", 1.0), ("decay_ms", 280.0), ("sustain_pct", 42.0), ("release_ms", 160.0),
        ("cutoff_hz", 5500.0), ("resonance_pct", 24.0), ("filter_env_pct", 60.0), ("spread_pct", 60.0), ("level_db", 8.6),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pluck", "Sitar Twang", &[
        ("engine", WAVESHAPER), ("harmonics_pct", 86.0), ("timbre_pct", 78.0), ("morph_pct", 82.0),
        ("attack_ms", 2.0), ("decay_ms", 550.0), ("sustain_pct", 0.0), ("release_ms", 260.0),
        ("cutoff_hz", 2400.0), ("resonance_pct", 52.0), ("filter_env_pct", 25.0), ("spread_pct", 35.0), ("level_db", 4.3),
        ("pitch_env_st", -3.0), ("pitch_env_ms", 50.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pluck", "Bubble Pluck", &[
        ("engine", ANALOG), ("harmonics_pct", UNISON), ("timbre_pct", 10.0), ("morph_pct", 25.0),
        ("attack_ms", 4.0), ("decay_ms", 340.0), ("sustain_pct", 38.0), ("release_ms", 140.0),
        ("cutoff_hz", 620.0), ("resonance_pct", 68.0), ("filter_env_pct", 65.0), ("spread_pct", 45.0), ("level_db", 9.5),
        ("pitch_env_st", 12.0), ("pitch_env_ms", 24.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pluck", "Lo-Fi Noise Pluck", &[
        ("engine", NOISE), ("harmonics_pct", 25.0), ("timbre_pct", 95.0), ("morph_pct", 65.0),
        ("attack_ms", 4.0), ("decay_ms", 280.0), ("sustain_pct", 12.0), ("release_ms", 140.0),
        ("cutoff_hz", 2600.0), ("resonance_pct", 32.0), ("filter_env_pct", 35.0), ("spread_pct", 40.0), ("level_db", 8.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Solina Ensemble", &[
        ("engine", STRINGS), ("harmonics_pct", 45.0), ("timbre_pct", 60.0), ("morph_pct", 5.0),
        ("attack_ms", 180.0), ("decay_ms", 1000.0), ("sustain_pct", 90.0), ("release_ms", 900.0),
        ("cutoff_hz", 6500.0), ("resonance_pct", 0.0), ("filter_env_pct", 0.0), ("spread_pct", 40.0), ("level_db", 0.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Warm Juno Pad", &[
        // The strings engine for its chorus.
        ("engine", STRINGS), ("harmonics_pct", 35.0), ("timbre_pct", 15.0), ("morph_pct", 35.0),
        ("attack_ms", 500.0), ("decay_ms", 1500.0), ("sustain_pct", 80.0), ("release_ms", 1400.0),
        ("cutoff_hz", 700.0), ("resonance_pct", 12.0), ("filter_env_pct", 20.0), ("spread_pct", 50.0), ("level_db", -1.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Hollow Fifth Pad", &[
        ("engine", ANALOG), ("harmonics_pct", 62.2), ("timbre_pct", 50.0), ("morph_pct", 30.0),
        ("attack_ms", 700.0), ("decay_ms", 2000.0), ("sustain_pct", 85.0), ("release_ms", 1600.0),
        ("cutoff_hz", 3000.0), ("resonance_pct", 25.0), ("filter_env_pct", 0.0), ("spread_pct", 60.0), ("level_db", 0.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Dark Fold Drone", &[
        ("engine", WAVESHAPER), ("harmonics_pct", 70.0), ("timbre_pct", 60.0), ("morph_pct", 60.0),
        ("attack_ms", 1200.0), ("decay_ms", 3000.0), ("sustain_pct", 90.0), ("release_ms", 2500.0),
        ("cutoff_hz", 350.0), ("resonance_pct", 35.0), ("filter_env_pct", 25.0), ("spread_pct", 40.0), ("level_db", 3.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Lush Supersaw Pad", &[
        ("engine", SUPERSAW), ("harmonics_pct", 68.0), ("timbre_pct", 85.0), ("morph_pct", 10.0),
        ("attack_ms", 900.0), ("decay_ms", 1800.0), ("sustain_pct", 88.0), ("release_ms", 2400.0),
        ("cutoff_hz", 900.0), ("resonance_pct", 10.0), ("filter_env_pct", 15.0), ("spread_pct", 60.0), ("level_db", -1.3),
        ("sub_level_pct", 45.0), ("lfo_rate_hz", 0.35), ("lfo_to_cutoff_pct", 32.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Lo-Fi Tape Pad", &[
        ("engine", ANALOG), ("harmonics_pct", 51.4), ("timbre_pct", 32.0), ("morph_pct", 40.0),
        ("attack_ms", 420.0), ("decay_ms", 1600.0), ("sustain_pct", 76.0), ("release_ms", 1200.0),
        ("cutoff_hz", 950.0), ("resonance_pct", 18.0), ("filter_env_pct", 10.0), ("spread_pct", 45.0), ("level_db", 1.8),
        ("lfo_rate_hz", 1.8), ("lfo_to_pitch_cents", 26.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Warm Shimmer", &[
        ("engine", SUPERSAW), ("harmonics_pct", 50.0), ("timbre_pct", 75.0), ("morph_pct", 92.0),
        ("attack_ms", 1400.0), ("decay_ms", 2400.0), ("sustain_pct", 92.0), ("release_ms", 2200.0),
        ("cutoff_hz", 7500.0), ("resonance_pct", 0.0), ("filter_env_pct", 0.0), ("spread_pct", 75.0), ("level_db", 0.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Dark Cinema Drone", &[
        ("engine", ANALOG), ("harmonics_pct", 38.0), ("timbre_pct", 45.0), ("morph_pct", 50.0),
        ("attack_ms", 2400.0), ("decay_ms", 3000.0), ("sustain_pct", 95.0), ("release_ms", 2800.0),
        ("cutoff_hz", 220.0), ("resonance_pct", 24.0), ("filter_env_pct", 10.0), ("spread_pct", 50.0), ("level_db", -0.6),
        ("sub_level_pct", 100.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Choir Synth", &[
        ("engine", STRINGS), ("harmonics_pct", 55.0), ("timbre_pct", 70.0), ("morph_pct", 85.0),
        ("attack_ms", 320.0), ("decay_ms", 1400.0), ("sustain_pct", 88.0), ("release_ms", 1300.0),
        ("cutoff_hz", 1850.0), ("resonance_pct", 68.0), ("filter_env_pct", 0.0), ("spread_pct", 65.0), ("level_db", -5.5),
        ("lfo_rate_hz", 4.8), ("lfo_to_pitch_cents", 18.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Pulse Sweep Pad", &[
        ("engine", SUPERSAW), ("harmonics_pct", 58.0), ("timbre_pct", 80.0), ("morph_pct", 50.0),
        ("attack_ms", 120.0), ("decay_ms", 1000.0), ("sustain_pct", 92.0), ("release_ms", 650.0),
        ("cutoff_hz", 900.0), ("resonance_pct", 32.0), ("filter_env_pct", 0.0), ("spread_pct", 60.0), ("level_db", -2.2),
        ("lfo_sync", SYNC_1_4), ("lfo_to_cutoff_pct", 78.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Glass FM Pad", &[
        ("engine", FM), ("harmonics_pct", RATIO_2), ("timbre_pct", 38.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 900.0), ("decay_ms", 2000.0), ("sustain_pct", 72.0), ("release_ms", 1900.0),
        ("cutoff_hz", 4800.0), ("resonance_pct", 0.0), ("filter_env_pct", 15.0), ("spread_pct", 70.0), ("level_db", -2.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Airy Noise Pad", &[
        ("engine", NOISE), ("harmonics_pct", 45.0), ("timbre_pct", 0.0), ("morph_pct", 100.0),
        ("attack_ms", 800.0), ("decay_ms", 1600.0), ("sustain_pct", 85.0), ("release_ms", 1500.0),
        ("cutoff_hz", 2400.0), ("resonance_pct", 40.0), ("filter_env_pct", 15.0), ("spread_pct", 50.0), ("level_db", 0.5),
        ("lfo_rate_hz", 0.25), ("lfo_to_cutoff_pct", 35.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Eighties Strings", &[
        ("engine", STRINGS), ("harmonics_pct", 78.0), ("timbre_pct", 100.0), ("morph_pct", 0.0),
        ("attack_ms", 35.0), ("decay_ms", 800.0), ("sustain_pct", 96.0), ("release_ms", 1800.0),
        ("cutoff_hz", 16000.0), ("resonance_pct", 0.0), ("filter_env_pct", 0.0), ("spread_pct", 60.0), ("level_db", -0.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Submerged Pad", &[
        ("engine", WAVESHAPER), ("harmonics_pct", 40.0), ("timbre_pct", 42.0), ("morph_pct", 25.0),
        ("attack_ms", 300.0), ("decay_ms", 2600.0), ("sustain_pct", 85.0), ("release_ms", 1800.0),
        ("cutoff_hz", 420.0), ("resonance_pct", 55.0), ("filter_env_pct", 10.0), ("spread_pct", 40.0), ("level_db", -4.5),
        ("lfo_sync", SYNC_1_4), ("lfo_to_cutoff_pct", 55.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Tremolo Swell", &[
        ("engine", ANALOG), ("harmonics_pct", 52.0), ("timbre_pct", 40.0), ("morph_pct", 50.0),
        ("attack_ms", 260.0), ("decay_ms", 1200.0), ("sustain_pct", 88.0), ("release_ms", 800.0),
        ("cutoff_hz", 650.0), ("resonance_pct", 26.0), ("filter_env_pct", 0.0), ("spread_pct", 55.0), ("level_db", 0.8),
        ("lfo_sync", SYNC_1_8), ("lfo_to_cutoff_pct", 85.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Hyper Saw Chord", &[
        ("engine", SUPERSAW), ("harmonics_pct", 76.0), ("timbre_pct", 96.0), ("morph_pct", 62.0),
        ("attack_ms", 10.0), ("decay_ms", 450.0), ("sustain_pct", 62.0), ("release_ms", 280.0),
        ("cutoff_hz", 3400.0), ("resonance_pct", 12.0), ("filter_env_pct", 70.0), ("spread_pct", 50.0), ("level_db", 1.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Octave Drift Pad", &[
        ("engine", ANALOG), ("harmonics_pct", 75.5), ("timbre_pct", 28.0), ("morph_pct", 35.0),
        ("attack_ms", 480.0), ("decay_ms", 1600.0), ("sustain_pct", 84.0), ("release_ms", 1400.0),
        ("cutoff_hz", 2200.0), ("resonance_pct", 15.0), ("filter_env_pct", 15.0), ("spread_pct", 65.0), ("level_db", 0.9),
        ("lfo_rate_hz", 0.6), ("lfo_to_cutoff_pct", 25.0), ("lfo_to_pitch_cents", 14.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Pitched Wind Pad", &[
        ("engine", NOISE), ("harmonics_pct", 68.0), ("timbre_pct", 88.0), ("morph_pct", 95.0),
        ("attack_ms", 950.0), ("decay_ms", 2000.0), ("sustain_pct", 82.0), ("release_ms", 1600.0),
        ("cutoff_hz", 950.0), ("resonance_pct", 52.0), ("filter_env_pct", 15.0), ("spread_pct", 50.0), ("level_db", -4.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Velvet Sub Pad", &[
        ("engine", FM), ("harmonics_pct", RATIO_1), ("timbre_pct", 10.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 360.0), ("decay_ms", 1500.0), ("sustain_pct", 90.0), ("release_ms", 1200.0),
        ("cutoff_hz", 620.0), ("resonance_pct", 0.0), ("filter_env_pct", 0.0), ("spread_pct", 45.0), ("level_db", -3.9),
        ("sub_level_pct", 75.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Pad & Strings", "Bell Swell Pad", &[
        ("engine", FM), ("harmonics_pct", 70.5), ("timbre_pct", 42.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 1200.0), ("decay_ms", 2400.0), ("sustain_pct", 65.0), ("release_ms", 2200.0),
        ("cutoff_hz", 3800.0), ("resonance_pct", 0.0), ("filter_env_pct", 20.0), ("spread_pct", 75.0), ("level_db", -2.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Brass & FX", "Polysynth Brass", &[
        ("engine", ANALOG), ("harmonics_pct", 52.2), ("timbre_pct", 18.0), ("morph_pct", 50.0),
        ("attack_ms", 55.0), ("decay_ms", 700.0), ("sustain_pct", 75.0), ("release_ms", 220.0),
        ("cutoff_hz", 450.0), ("resonance_pct", 12.0), ("filter_env_pct", 60.0), ("spread_pct", 35.0), ("level_db", 4.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Brass & FX", "Laser Riser", &[
        // The filter opens with the attack, which is as long as the rise.
        ("engine", ANALOG), ("harmonics_pct", 52.0), ("timbre_pct", 75.0), ("morph_pct", 50.0),
        ("attack_ms", 3500.0), ("decay_ms", 400.0), ("sustain_pct", 100.0), ("release_ms", 600.0),
        ("cutoff_hz", 200.0), ("resonance_pct", 70.0), ("filter_env_pct", 100.0), ("spread_pct", 40.0), ("level_db", 4.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Brass & FX", "White Noise", &[
        ("engine", NOISE), ("harmonics_pct", 0.0), ("timbre_pct", 0.0), ("morph_pct", 80.0),
        ("attack_ms", 5.0), ("decay_ms", 300.0), ("sustain_pct", 100.0), ("release_ms", 120.0),
        ("cutoff_hz", 18000.0), ("resonance_pct", 0.0), ("filter_env_pct", 0.0), ("spread_pct", 0.0), ("level_db", -1.2),
    ]),
    preset(URI_BUILTIN_SYNTH, "Brass & FX", "Pink Noise Bed", &[
        ("engine", NOISE), ("harmonics_pct", 50.0), ("timbre_pct", 0.0), ("morph_pct", 95.0),
        ("attack_ms", 300.0), ("decay_ms", 500.0), ("sustain_pct", 100.0), ("release_ms", 600.0),
        ("cutoff_hz", 8500.0), ("resonance_pct", 0.0), ("filter_env_pct", 0.0), ("spread_pct", 0.0), ("level_db", 4.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Brass & FX", "Brown Rumble", &[
        ("engine", NOISE), ("harmonics_pct", 100.0), ("timbre_pct", 0.0), ("morph_pct", 60.0),
        ("attack_ms", 200.0), ("decay_ms", 800.0), ("sustain_pct", 100.0), ("release_ms", 700.0),
        ("cutoff_hz", 420.0), ("resonance_pct", 12.0), ("filter_env_pct", 0.0), ("spread_pct", 0.0), ("level_db", 7.8),
    ]),
    preset(URI_BUILTIN_SYNTH, "Brass & FX", "Noise Riser", &[
        ("engine", NOISE), ("harmonics_pct", 15.0), ("timbre_pct", 0.0), ("morph_pct", 100.0),
        ("attack_ms", 3600.0), ("decay_ms", 300.0), ("sustain_pct", 100.0), ("release_ms", 500.0),
        ("cutoff_hz", 160.0), ("resonance_pct", 55.0), ("filter_env_pct", 100.0), ("spread_pct", 0.0), ("level_db", 1.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Brass & FX", "Downlifter Sweep", &[
        ("engine", NOISE), ("harmonics_pct", 20.0), ("timbre_pct", 0.0), ("morph_pct", 100.0),
        ("attack_ms", 5.0), ("decay_ms", 3400.0), ("sustain_pct", 8.0), ("release_ms", 800.0),
        ("cutoff_hz", 180.0), ("resonance_pct", 48.0), ("filter_env_pct", 100.0), ("spread_pct", 0.0), ("level_db", 11.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Brass & FX", "Sub Drop 808", &[
        ("engine", FM), ("harmonics_pct", RATIO_1), ("timbre_pct", 4.0), ("morph_pct", NO_FEEDBACK),
        ("attack_ms", 2.0), ("decay_ms", 2800.0), ("sustain_pct", 0.0), ("release_ms", 600.0),
        ("cutoff_hz", 360.0), ("resonance_pct", 0.0), ("filter_env_pct", 0.0), ("spread_pct", 0.0), ("level_db", 9.0),
        ("sub_level_pct", 80.0), ("voice_mode", MONO), ("pitch_env_st", 24.0), ("pitch_env_ms", 500.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Brass & FX", "Juno Brass", &[
        ("engine", ANALOG), ("harmonics_pct", 51.6), ("timbre_pct", 38.0), ("morph_pct", 48.0),
        ("attack_ms", 26.0), ("decay_ms", 520.0), ("sustain_pct", 62.0), ("release_ms", 180.0),
        ("cutoff_hz", 720.0), ("resonance_pct", 18.0), ("filter_env_pct", 76.0), ("spread_pct", 40.0), ("level_db", 2.8),
    ]),
    preset(URI_BUILTIN_SYNTH, "Brass & FX", "Synthwave Stab", &[
        ("engine", SUPERSAW), ("harmonics_pct", 55.0), ("timbre_pct", 88.0), ("morph_pct", 58.0),
        ("attack_ms", 4.0), ("decay_ms", 320.0), ("sustain_pct", 24.0), ("release_ms", 180.0),
        ("cutoff_hz", 1100.0), ("resonance_pct", 16.0), ("filter_env_pct", 74.0), ("spread_pct", 50.0), ("level_db", 10.5),
    ]),
    preset(URI_BUILTIN_SYNTH, "Brass & FX", "Orchestral Horns", &[
        ("engine", STRINGS), ("harmonics_pct", 38.0), ("timbre_pct", 42.0), ("morph_pct", 12.0),
        ("attack_ms", 140.0), ("decay_ms", 800.0), ("sustain_pct", 85.0), ("release_ms", 340.0),
        ("cutoff_hz", 1100.0), ("resonance_pct", 8.0), ("filter_env_pct", 48.0), ("spread_pct", 45.0), ("level_db", 2.6),
    ]),
    preset(URI_BUILTIN_SYNTH, "Brass & FX", "Rave Hoover", &[
        ("engine", SUPERSAW), ("harmonics_pct", 92.0), ("timbre_pct", 95.0), ("morph_pct", 30.0),
        ("attack_ms", 8.0), ("decay_ms", 500.0), ("sustain_pct", 80.0), ("release_ms", 220.0),
        ("cutoff_hz", 3600.0), ("resonance_pct", 24.0), ("filter_env_pct", 25.0), ("spread_pct", 40.0), ("level_db", 1.2),
        ("pitch_env_st", -12.0), ("pitch_env_ms", 180.0), ("lfo_rate_hz", 4.5), ("lfo_to_pitch_cents", 38.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Brass & FX", "Sci-Fi Siren", &[
        ("engine", FM), ("harmonics_pct", RATIO_2), ("timbre_pct", 46.0), ("morph_pct", 68.0),
        ("attack_ms", 12.0), ("decay_ms", 400.0), ("sustain_pct", 100.0), ("release_ms", 240.0),
        ("cutoff_hz", 4500.0), ("resonance_pct", 22.0), ("filter_env_pct", 0.0), ("spread_pct", 30.0), ("level_db", 1.8),
        ("voice_mode", MONO), ("lfo_rate_hz", 6.5), ("lfo_to_pitch_cents", 100.0),
    ]),
    preset(URI_BUILTIN_SYNTH, "Brass & FX", "Bitcrushed Radio", &[
        ("engine", NOISE), ("harmonics_pct", 5.0), ("timbre_pct", 92.0), ("morph_pct", 70.0),
        ("attack_ms", 5.0), ("decay_ms", 400.0), ("sustain_pct", 100.0), ("release_ms", 180.0),
        ("cutoff_hz", 6500.0), ("resonance_pct", 65.0), ("filter_env_pct", 0.0), ("spread_pct", 0.0), ("level_db", -0.4),
    ]),
    preset(URI_BUILTIN_SYNTH, "Brass & FX", "Rhythmic Chopper", &[
        ("engine", NOISE), ("harmonics_pct", 5.0), ("timbre_pct", 0.0), ("morph_pct", 90.0),
        ("attack_ms", 5.0), ("decay_ms", 400.0), ("sustain_pct", 100.0), ("release_ms", 120.0),
        ("cutoff_hz", 320.0), ("resonance_pct", 25.0), ("filter_env_pct", 0.0), ("spread_pct", 0.0), ("level_db", 10.4),
        ("lfo_sync", SYNC_1_8), ("lfo_to_cutoff_pct", 100.0),
    ]),

    // ── Drums ──
    preset(URI_BUILTIN_DRUMS, "", "Acoustic Kit", &[("kit", 1.0), ("level_db", 2.0)]),
    preset(URI_BUILTIN_DRUMS, "", "808 Sub", &[
        ("kick_hz", 46.0), ("kick_decay_pct", 82.0), ("kick_tone_pct", 15.0),
        ("snare_hz", 175.0), ("snare_decay_pct", 40.0), ("snare_snap_pct", 50.0),
        ("hat_hz", 380.0), ("hat_decay_pct", 28.0), ("hat_tone_pct", 50.0), ("tom_tune_st", -4.0), ("level_db", -2.5),
    ]),
    preset(URI_BUILTIN_DRUMS, "", "909 Punch", &[
        ("kick_hz", 56.0), ("kick_decay_pct", 42.0), ("kick_tone_pct", 70.0),
        ("snare_hz", 205.0), ("snare_decay_pct", 52.0), ("snare_snap_pct", 75.0),
        ("hat_hz", 470.0), ("hat_decay_pct", 42.0), ("hat_tone_pct", 72.0), ("tom_tune_st", 0.0), ("level_db", -2.0),
    ]),
    preset(URI_BUILTIN_DRUMS, "", "Electro Crisp", &[
        ("kick_hz", 62.0), ("kick_decay_pct", 28.0), ("kick_tone_pct", 85.0),
        ("snare_hz", 255.0), ("snare_decay_pct", 28.0), ("snare_snap_pct", 95.0),
        ("hat_hz", 620.0), ("hat_decay_pct", 15.0), ("hat_tone_pct", 92.0), ("tom_tune_st", 5.0), ("level_db", -2.0),
    ]),
    preset(URI_BUILTIN_DRUMS, "", "Lo-Fi Dusty", &[
        ("kick_hz", 52.0), ("kick_decay_pct", 38.0), ("kick_tone_pct", 22.0),
        ("snare_hz", 160.0), ("snare_decay_pct", 58.0), ("snare_snap_pct", 55.0),
        ("hat_hz", 270.0), ("hat_decay_pct", 26.0), ("hat_tone_pct", 10.0), ("tom_tune_st", -2.0), ("level_db", 0.5),
    ]),

    // ── Effects ──
    preset(URI_BUILTIN_EQ4, "", "Vocal Presence", &[
        ("hpf_enabled", 1.0), ("hpf_hz", 90.0), ("low_freq_hz", 220.0), ("low_gain_db", -2.0),
        ("mid_freq_hz", 3200.0), ("mid_gain_db", 2.5), ("mid_q", 0.9), ("high_freq_hz", 11000.0), ("high_gain_db", 2.5),
    ]),
    preset(URI_BUILTIN_EQ4, "", "Kick Punch", &[
        ("hpf_enabled", 1.0), ("hpf_hz", 30.0), ("low_freq_hz", 65.0), ("low_gain_db", 3.5),
        ("mid_freq_hz", 380.0), ("mid_gain_db", -5.0), ("mid_q", 1.2), ("high_freq_hz", 4000.0), ("high_gain_db", 3.0),
    ]),
    preset(URI_BUILTIN_EQ4, "", "Bass Focus", &[
        ("hpf_enabled", 1.0), ("hpf_hz", 35.0), ("low_freq_hz", 90.0), ("low_gain_db", 2.0),
        ("mid_freq_hz", 800.0), ("mid_gain_db", 2.0), ("mid_q", 0.8), ("high_freq_hz", 5000.0), ("high_gain_db", -4.0),
    ]),
    preset(URI_BUILTIN_EQ4, "", "Guitar Cleanup", &[
        ("hpf_enabled", 1.0), ("hpf_hz", 100.0), ("low_freq_hz", 200.0), ("low_gain_db", -2.0),
        ("mid_freq_hz", 500.0), ("mid_gain_db", -2.5), ("mid_q", 1.0), ("high_freq_hz", 9000.0), ("high_gain_db", -1.5),
    ]),
    preset(URI_BUILTIN_EQ4, "", "Mix Air", &[
        ("low_freq_hz", 70.0), ("low_gain_db", 1.0),
        ("mid_freq_hz", 400.0), ("mid_gain_db", -1.0), ("mid_q", 0.6), ("high_freq_hz", 12000.0), ("high_gain_db", 2.5),
    ]),
    preset(URI_BUILTIN_EQ4, "", "Telephone", &[
        ("hpf_enabled", 1.0), ("hpf_hz", 500.0), ("low_freq_hz", 400.0), ("low_gain_db", -18.0),
        ("mid_freq_hz", 1600.0), ("mid_gain_db", 7.0), ("mid_q", 0.8), ("high_freq_hz", 3200.0), ("high_gain_db", -18.0),
    ]),
    preset(URI_BUILTIN_COMP, "", "Vocal Leveler", &[
        ("threshold_db", -22.0), ("ratio", 3.0), ("attack_ms", 8.0), ("release_ms", 120.0), ("knee_db", 8.0), ("makeup_db", 4.0),
    ]),
    preset(URI_BUILTIN_COMP, "", "Drum Bus Glue", &[
        ("threshold_db", -16.0), ("ratio", 2.0), ("attack_ms", 30.0), ("release_ms", 150.0), ("knee_db", 6.0), ("makeup_db", 2.0),
    ]),
    preset(URI_BUILTIN_COMP, "", "Snare Snap", &[
        ("threshold_db", -20.0), ("ratio", 5.0), ("attack_ms", 18.0), ("release_ms", 80.0), ("knee_db", 3.0), ("makeup_db", 4.0),
    ]),
    preset(URI_BUILTIN_COMP, "", "Bass Steady", &[
        ("threshold_db", -24.0), ("ratio", 5.0), ("attack_ms", 20.0), ("release_ms", 180.0), ("knee_db", 6.0), ("makeup_db", 6.0),
    ]),
    preset(URI_BUILTIN_COMP, "", "Parallel Smash", &[
        ("threshold_db", -36.0), ("ratio", 12.0), ("attack_ms", 1.0), ("release_ms", 60.0), ("knee_db", 0.0), ("makeup_db", 12.0), ("mix_pct", 30.0),
    ]),
    preset(URI_BUILTIN_DELAY, "", "Slapback", &[
        ("time_l_ms", 105.0), ("time_r_ms", 115.0), ("feedback_pct", 5.0), ("high_cut_hz", 4500.0), ("mix_pct", 25.0),
    ]),
    preset(URI_BUILTIN_DELAY, "", "Wide Doubler", &[
        ("time_l_ms", 14.0), ("time_r_ms", 23.0), ("feedback_pct", 0.0), ("high_cut_hz", 9000.0), ("mix_pct", 35.0),
    ]),
    preset(URI_BUILTIN_DELAY, "", "Dub Echo", &[
        ("time_l_ms", 375.0), ("time_r_ms", 500.0), ("feedback_pct", 68.0), ("high_cut_hz", 1800.0), ("mix_pct", 35.0),
    ]),
    preset(URI_BUILTIN_DELAY, "", "Vocal Throw", &[
        ("time_l_ms", 500.0), ("time_r_ms", 500.0), ("feedback_pct", 40.0), ("high_cut_hz", 3500.0), ("mix_pct", 20.0),
    ]),
    preset(URI_BUILTIN_REVERB, "", "Tight Room", &[
        ("room_size_pct", 18.0), ("damping_hz", 6000.0), ("pre_delay_ms", 2.0), ("mix_pct", 18.0),
    ]),
    preset(URI_BUILTIN_REVERB, "", "Vocal Plate", &[
        ("room_size_pct", 52.0), ("damping_hz", 9000.0), ("pre_delay_ms", 25.0), ("mix_pct", 20.0),
    ]),
    preset(URI_BUILTIN_REVERB, "", "Large Hall", &[
        ("room_size_pct", 82.0), ("damping_hz", 4500.0), ("pre_delay_ms", 35.0), ("mix_pct", 28.0),
    ]),
    preset(URI_BUILTIN_REVERB, "", "Dark Cavern", &[
        ("room_size_pct", 97.0), ("damping_hz", 1500.0), ("pre_delay_ms", 50.0), ("mix_pct", 40.0),
    ]),
    preset(URI_BUILTIN_REVERB, "", "Send (100% Wet)", &[
        ("room_size_pct", 65.0), ("damping_hz", 6000.0), ("pre_delay_ms", 20.0), ("mix_pct", 100.0),
    ]),
    preset(URI_BUILTIN_LIMITER, "", "Safety", &[]),
    preset(URI_BUILTIN_LIMITER, "", "Loud Master", &[("gain_db", 6.0), ("release_ms", 80.0)]),
    preset(URI_BUILTIN_LIMITER, "", "Drum Smash", &[("gain_db", 12.0), ("ceiling_db", -3.0), ("release_ms", 20.0)]),
    preset(URI_BUILTIN_GATE, "", "Guitar Hum", &[
        ("threshold_db", -50.0), ("range_db", -40.0), ("hold_ms", 80.0), ("release_ms", 250.0),
    ]),
    preset(URI_BUILTIN_GATE, "", "Tight Drums", &[
        ("threshold_db", -30.0), ("attack_ms", 0.1), ("hold_ms", 30.0), ("release_ms", 60.0),
    ]),
    preset(URI_BUILTIN_GATE, "", "Vocal Bleed", &[
        ("threshold_db", -42.0), ("range_db", -15.0), ("attack_ms", 3.0), ("hold_ms", 150.0), ("release_ms", 300.0),
    ]),
    preset(URI_BUILTIN_DRIVE, "", "Edge of Breakup", &[
        ("model", 0.0), ("drive_db", 14.0), ("tone_hz", 7000.0), ("cab_sim", 1.0),
    ]),
    preset(URI_BUILTIN_DRIVE, "", "Garage Crunch", &[
        ("model", 1.0), ("drive_db", 22.0), ("tone_hz", 6000.0), ("cab_sim", 1.0), ("output_db", 2.0),
    ]),
    preset(URI_BUILTIN_DRIVE, "", "Tube Warmth", &[
        ("model", 2.0), ("drive_db", 8.0), ("tone_hz", 12000.0), ("mix_pct", 60.0),
    ]),
    preset(URI_BUILTIN_DRIVE, "", "Fuzz Face", &[
        ("model", 3.0), ("drive_db", 28.0), ("tone_hz", 5000.0), ("cab_sim", 1.0), ("output_db", 3.0),
    ]),
    preset(URI_BUILTIN_DRIVE, "", "Bass Grit", &[
        ("model", 2.0), ("drive_db", 20.0), ("tone_hz", 3000.0), ("mix_pct", 40.0),
    ]),
    preset(URI_BUILTIN_MOD, "", "Wide Chorus", &[
        ("mode", 0.0), ("rate_hz", 0.6), ("depth_pct", 45.0), ("mix_pct", 50.0),
    ]),
    preset(URI_BUILTIN_MOD, "", "Jet Flanger", &[
        ("mode", 1.0), ("rate_hz", 0.15), ("depth_pct", 90.0), ("mix_pct", 50.0),
    ]),
    preset(URI_BUILTIN_MOD, "", "Surf Tremolo", &[
        ("mode", 2.0), ("rate_hz", 6.0), ("depth_pct", 60.0), ("mix_pct", 100.0),
    ]),
    preset(URI_BUILTIN_UTILITY, "", "Mono", &[("width_pct", 0.0)]),
    preset(URI_BUILTIN_UTILITY, "", "Wider", &[("width_pct", 140.0), ("mono_below_hz", 150.0)]),
    preset(URI_BUILTIN_UTILITY, "", "Mono Bass", &[("mono_below_hz", 120.0)]),
    preset(URI_BUILTIN_FILTER, "", "Slow Sweep", &[
        ("mode", 0.0), ("cutoff_hz", 900.0), ("resonance_pct", 40.0), ("lfo_rate_hz", 0.12), ("lfo_depth_pct", 55.0),
    ]),
    preset(URI_BUILTIN_FILTER, "", "Auto-Wah", &[
        ("mode", 1.0), ("cutoff_hz", 450.0), ("resonance_pct", 45.0), ("lfo_depth_pct", 0.0), ("env_amount_pct", 60.0),
    ]),
    preset(URI_BUILTIN_FILTER, "", "Bass Wobble", &[
        ("mode", 0.0), ("cutoff_hz", 400.0), ("resonance_pct", 45.0), ("lfo_rate_hz", 4.0), ("lfo_depth_pct", 60.0),
    ]),
    preset(URI_BUILTIN_FILTER, "", "Behind the Door", &[
        ("mode", 0.0), ("cutoff_hz", 500.0), ("resonance_pct", 10.0), ("lfo_depth_pct", 0.0),
    ]),
    preset(URI_BUILTIN_FILTER, "", "Moving Notch", &[
        ("mode", 3.0), ("cutoff_hz", 1000.0), ("resonance_pct", 10.0), ("lfo_rate_hz", 0.25), ("lfo_depth_pct", 60.0),
    ]),
    preset(URI_BUILTIN_TAPE, "", "Warm Bus", &[
        ("drive_db", 4.0), ("wow_pct", 0.0), ("flutter_pct", 0.0), ("tone_hz", 16000.0),
    ]),
    preset(URI_BUILTIN_TAPE, "", "Hot Reel", &[
        ("drive_db", 14.0), ("wow_pct", 4.0), ("flutter_pct", 8.0), ("tone_hz", 11000.0),
    ]),
    preset(URI_BUILTIN_TAPE, "", "Worn Cassette", &[
        ("drive_db", 8.0), ("wow_pct", 40.0), ("flutter_pct", 40.0), ("tone_hz", 6500.0), ("noise_pct", 15.0),
    ]),
    preset(URI_BUILTIN_TAPE, "", "Dusty Keys", &[
        ("drive_db", 6.0), ("wow_pct", 55.0), ("flutter_pct", 15.0), ("tone_hz", 4000.0), ("noise_pct", 8.0),
    ]),
    preset(URI_BUILTIN_TAPE, "", "Broken Deck", &[
        ("drive_db", 10.0), ("wow_pct", 100.0), ("flutter_pct", 90.0), ("tone_hz", 3500.0), ("noise_pct", 35.0),
    ]),
    // ── Arpeggiator ──
    preset(URI_BUILTIN_ARP, "", "16th Up Classic", &[]),
    preset(URI_BUILTIN_ARP, "", "8th Acid Pulse", &[
        ("style", ARP_UP_DOWN), ("rate", ARP_1_8), ("gate_pct", 45.0), ("octaves", 2.0), ("velocity_mode", ARP_ACCENT),
    ]),
    preset(URI_BUILTIN_ARP, "", "Trance 3-Octave", &[
        ("octaves", 3.0), ("gate_pct", 80.0), ("retrigger", ARP_BAR), ("velocity_mode", ARP_ACCENT),
    ]),
    preset(URI_BUILTIN_ARP, "", "Chord Stab 1/8", &[
        ("style", ARP_CHORD), ("rate", ARP_1_8), ("gate_pct", 35.0),
    ]),
    preset(URI_BUILTIN_ARP, "", "Swung Pluck", &[
        ("style", ARP_ORDER), ("gate_pct", 40.0), ("swing_pct", 62.0),
    ]),
    preset(URI_BUILTIN_ARP, "", "Random Sparkle", &[
        ("style", ARP_RANDOM), ("gate_pct", 120.0), ("octaves", 3.0), ("retrigger", ARP_FREE),
        ("velocity_mode", ARP_FIXED), ("fixed_vel", 84.0),
    ]),
    // ── Chord ──
    preset(URI_BUILTIN_CHORD, "", "Major Triad", &[]),
    preset(URI_BUILTIN_CHORD, "", "Minor 7th", &[("shift_1", 3.0), ("shift_2", 7.0), ("shift_3", 10.0)]),
    preset(URI_BUILTIN_CHORD, "", "Major 9th", &[
        ("shift_1", 4.0), ("shift_2", 7.0), ("shift_3", 11.0), ("shift_4", 14.0),
    ]),
    preset(URI_BUILTIN_CHORD, "", "Power Fifth", &[("shift_1", 7.0), ("shift_2", 12.0)]),
    preset(URI_BUILTIN_CHORD, "", "Octave Stack", &[("shift_1", -12.0), ("shift_2", 12.0), ("vel_scale_pct", 80.0)]),
    preset(URI_BUILTIN_CHORD, "", "Sus2", &[("shift_1", 2.0), ("shift_2", 7.0)]),
    preset(URI_BUILTIN_CHORD, "", "Strummed Minor 9th", &[
        ("shift_1", 3.0), ("shift_2", 7.0), ("shift_3", 10.0), ("shift_4", 14.0), ("vel_scale_pct", 85.0), ("strum_ms", 28.0),
    ]),
    // ── Scale ──
    preset(URI_BUILTIN_SCALE, "", "C Major", &[]),
    preset(URI_BUILTIN_SCALE, "", "A Minor", &[("root", 9.0), ("scale", SCALE_MINOR), ("mode", SCALE_FOLD)]),
    preset(URI_BUILTIN_SCALE, "", "D Dorian", &[("root", 2.0), ("scale", SCALE_DORIAN), ("mode", SCALE_FOLD)]),
    preset(URI_BUILTIN_SCALE, "", "C Major Pentatonic", &[("scale", SCALE_PENT_MAJ), ("mode", SCALE_FOLD)]),
    preset(URI_BUILTIN_SCALE, "", "A Minor Pentatonic", &[("root", 9.0), ("scale", SCALE_PENT_MIN), ("mode", SCALE_FOLD)]),
    preset(URI_BUILTIN_SCALE, "", "E Blues", &[("root", 4.0), ("scale", SCALE_BLUES), ("mode", SCALE_FOLD)]),
    preset(URI_BUILTIN_SCALE, "", "Only C Major", &[("mode", SCALE_FILTER)]),
    // ── Velocity ──
    preset(URI_BUILTIN_VELOCITY, "", "Humanize", &[("random", 12.0)]),
    preset(URI_BUILTIN_VELOCITY, "", "Fixed 100", &[("out_high", 100.0), ("fixed_mode", 1.0)]),
    preset(URI_BUILTIN_VELOCITY, "", "Soft Touch", &[("out_high", 96.0), ("drive", -40.0)]),
    preset(URI_BUILTIN_VELOCITY, "", "Hard Hitter", &[("out_low", 50.0), ("drive", 50.0)]),
    preset(URI_BUILTIN_VELOCITY, "", "Even Out", &[("out_low", 72.0), ("out_high", 108.0)]),
    preset(URI_BUILTIN_VELOCITY, "", "Upside Down", &[("out_low", 127.0), ("out_high", 1.0)]),
    // ── Note Length ──
    preset(URI_BUILTIN_NOTE_LENGTH, "", "Even 8ths", &[]),
    preset(URI_BUILTIN_NOTE_LENGTH, "", "Staccato 16th", &[("length_sync", LENGTH_1_16), ("gate_pct", 50.0)]),
    preset(URI_BUILTIN_NOTE_LENGTH, "", "Legato Quarter", &[("length_sync", LENGTH_1_4), ("gate_pct", 105.0)]),
    preset(URI_BUILTIN_NOTE_LENGTH, "", "Whole Bar", &[("length_sync", LENGTH_1_1)]),
    preset(URI_BUILTIN_NOTE_LENGTH, "", "Trigger 60 ms", &[("sync", 0.0), ("length_ms", 60.0)]),
    preset(URI_BUILTIN_NOTE_LENGTH, "", "On Release", &[("trigger", ON_NOTE_OFF)]),
];
