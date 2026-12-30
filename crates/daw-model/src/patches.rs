//! Factory patches (PRD 0024 §3): an instrument with the effects behind it, loaded onto a track in
//! one step, for the web app and `daw` alike.
//!
//! To add one, append a row to [`RECIPES`]. Each device names a factory preset and what the patch
//! changes about it, so a patch needs nothing that [`factory_presets`] does not have. Then run
//! `UPDATE_VECTORS=1 cargo test -p daw-model`, which rewrites the web app's copy.
//!
//! Loading a patch copies its values, so changing one here never changes a song.

use crate::plugins::{
    PluginCategory, URI_BUILTIN_COMP, URI_BUILTIN_DELAY, URI_BUILTIN_DRIVE, URI_BUILTIN_DRUMS,
    URI_BUILTIN_EQ4, URI_BUILTIN_FILTER, URI_BUILTIN_LIMITER, URI_BUILTIN_MOD, URI_BUILTIN_REVERB,
    URI_BUILTIN_SAMPLER, URI_BUILTIN_SYNTH, URI_BUILTIN_TAPE, URI_BUILTIN_UTILITY,
};
use crate::presets::{FactoryPreset, factory_presets};
use serde::Serialize;
use std::borrow::Cow;

/// The musical roles that sounds are browsed by, in the order of the browser.
pub const PATCH_CATEGORIES: [&str; 10] = [
    "Bass",
    "Drums",
    "Keys",
    "Strings",
    "Brass",
    "Guitars",
    "Leads",
    "Pads",
    "Plucks",
    "FX & Risers",
];

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct FactoryPatch {
    /// One of [`PATCH_CATEGORIES`].
    pub category: &'static str,
    /// Unique among all patches.
    pub name: &'static str,
    /// In the order of the track's chain: at most `MAX_PLUGINS_PER_TRACK`, one an instrument.
    /// Each is the preset it started from with the patch's own values in it.
    pub devices: Vec<FactoryPreset>,
}

/// Where a plugin goes in the chain of an instrument track: lower comes first.
pub const fn chain_zone(category: PluginCategory) -> u8 {
    match category {
        PluginCategory::MidiEffect => 0,
        PluginCategory::Instrument => 1,
        _ => 2,
    }
}

struct Device {
    plugin_uri: &'static str,
    preset: &'static str,
    changes: &'static [(&'static str, f32)],
}

struct Recipe {
    category: &'static str,
    name: &'static str,
    devices: &'static [Device],
}

/// All patches.
///
/// # Panics
///
/// If a recipe names a preset that does not exist, which a test rules out.
pub fn factory_patches() -> Vec<FactoryPatch> {
    let presets = factory_presets();
    let build = |device: &Device| {
        let mut built = presets
            .iter()
            .find(|p| p.plugin_uri == device.plugin_uri && p.name == device.preset)
            .unwrap_or_else(|| panic!("{} has no preset {}", device.plugin_uri, device.preset))
            .clone();
        let mut params = built.params.into_owned();
        params.retain(|(key, _)| !device.changes.iter().any(|(k, _)| k == key));
        params.extend(device.changes);
        built.params = Cow::Owned(params);
        built
    };
    RECIPES
        .iter()
        .map(|recipe| FactoryPatch {
            category: recipe.category,
            name: recipe.name,
            devices: recipe.devices.iter().map(build).collect(),
        })
        .collect()
}

const fn patch(category: &'static str, name: &'static str, devices: &'static [Device]) -> Recipe {
    Recipe {
        category,
        name,
        devices,
    }
}

const fn device(
    plugin_uri: &'static str,
    preset: &'static str,
    changes: &'static [(&'static str, f32)],
) -> Device {
    Device {
        plugin_uri,
        preset,
        changes,
    }
}

/// A delay's `sync` in dotted eighths.
const SYNC_1_8D: f32 = 3.0;

/// The levels are of the instruments, set by the loudness of the whole patch:
/// `daw-integration-tests` measures it.
#[rustfmt::skip]
const RECIPES: &[Recipe] = &[
    // ── Bass ──
    patch("Bass", "Studio Finger Bass", &[
        device(URI_BUILTIN_SAMPLER, "Fingered Bass", &[("level_db", 12.0)]),
        device(URI_BUILTIN_COMP, "Bass Steady", &[("makeup_db", 5.0)]),
        device(URI_BUILTIN_EQ4, "Bass Focus", &[]),
    ]),
    patch("Bass", "Garage Bass Amp", &[
        device(URI_BUILTIN_SAMPLER, "Fingered Bass", &[("level_db", 5.9)]),
        device(URI_BUILTIN_COMP, "Bass Steady", &[("makeup_db", 3.0)]),
        device(URI_BUILTIN_DRIVE, "Bass Grit", &[("cab_sim", 1.0), ("mix_pct", 65.0)]),
        device(URI_BUILTIN_REVERB, "Tight Room", &[("mix_pct", 8.0)]),
    ]),
    patch("Bass", "Trunk Rattler", &[
        device(URI_BUILTIN_SYNTH, "808 Glide Sub", &[("level_db", 0.9)]),
        device(URI_BUILTIN_DRIVE, "Tube Warmth", &[("drive_db", 12.0)]),
        device(URI_BUILTIN_UTILITY, "Mono Bass", &[]),
    ]),
    patch("Bass", "Acid Warehouse", &[
        device(URI_BUILTIN_SYNTH, "Acid 303 Squelch", &[("level_db", 5.0)]),
        device(URI_BUILTIN_DRIVE, "Garage Crunch", &[("cab_sim", 0.0), ("drive_db", 14.0)]),
        device(URI_BUILTIN_DELAY, "Slapback", &[("sync", SYNC_1_8D), ("feedback_pct", 30.0), ("mix_pct", 18.0)]),
    ]),

    // ── Drums ──
    patch("Drums", "Garage Rock Kit", &[
        device(URI_BUILTIN_DRUMS, "Acoustic Kit", &[("level_db", 4.8)]),
        device(URI_BUILTIN_COMP, "Drum Bus Glue", &[]),
        device(URI_BUILTIN_TAPE, "Warm Bus", &[]),
        device(URI_BUILTIN_REVERB, "Tight Room", &[]),
    ]),
    patch("Drums", "Dusty Break Kit", &[
        device(URI_BUILTIN_DRUMS, "Lo-Fi Dusty", &[("level_db", -1.2)]),
        device(URI_BUILTIN_TAPE, "Worn Cassette", &[("wow_pct", 10.0), ("noise_pct", 5.0)]),
        device(URI_BUILTIN_COMP, "Drum Bus Glue", &[]),
    ]),
    patch("Drums", "Warehouse 909", &[
        device(URI_BUILTIN_DRUMS, "909 Punch", &[("level_db", 0.4)]),
        device(URI_BUILTIN_DRIVE, "Tube Warmth", &[]),
        device(URI_BUILTIN_COMP, "Parallel Smash", &[]),
        device(URI_BUILTIN_REVERB, "Tight Room", &[("mix_pct", 10.0)]),
    ]),
    patch("Drums", "Trap House Kit", &[
        device(URI_BUILTIN_DRUMS, "808 Sub", &[("level_db", -5.8)]),
        device(URI_BUILTIN_EQ4, "Mix Air", &[]),
        device(URI_BUILTIN_LIMITER, "Drum Smash", &[("gain_db", 3.0)]),
    ]),

    // ── Keys ──
    patch("Keys", "Dusty Lo-Fi Rhodes", &[
        device(URI_BUILTIN_SAMPLER, "Electric Piano", &[("level_db", 5.3)]),
        device(URI_BUILTIN_TAPE, "Dusty Keys", &[]),
        device(URI_BUILTIN_EQ4, "Guitar Cleanup", &[]),
        device(URI_BUILTIN_REVERB, "Tight Room", &[]),
    ]),
    patch("Keys", "Stage Tremolo EP", &[
        device(URI_BUILTIN_SAMPLER, "Electric Piano", &[("level_db", 6.5)]),
        device(URI_BUILTIN_DRIVE, "Tube Warmth", &[]),
        device(URI_BUILTIN_MOD, "Surf Tremolo", &[("rate_hz", 4.5), ("depth_pct", 45.0)]),
        device(URI_BUILTIN_REVERB, "Vocal Plate", &[]),
    ]),
    patch("Keys", "Ballad Grand", &[
        device(URI_BUILTIN_SAMPLER, "Grand Piano", &[("level_db", 9.8)]),
        device(URI_BUILTIN_EQ4, "Mix Air", &[]),
        device(URI_BUILTIN_REVERB, "Large Hall", &[]),
    ]),
    patch("Keys", "Cathedral Organ", &[
        device(URI_BUILTIN_SYNTH, "Church Pipe Organ", &[("level_db", 4.9)]),
        device(URI_BUILTIN_MOD, "Wide Chorus", &[("mix_pct", 25.0)]),
        device(URI_BUILTIN_REVERB, "Large Hall", &[("mix_pct", 38.0)]),
    ]),

    // ── Strings ──
    patch("Strings", "Cinematic Swell", &[
        device(URI_BUILTIN_SYNTH, "Eighties Strings", &[("attack_ms", 900.0), ("level_db", 3.4)]),
        device(URI_BUILTIN_FILTER, "Slow Sweep", &[("cutoff_hz", 2200.0), ("resonance_pct", 10.0)]),
        device(URI_BUILTIN_REVERB, "Large Hall", &[]),
    ]),
    patch("Strings", "Vintage String Machine", &[
        device(URI_BUILTIN_SYNTH, "Solina Ensemble", &[("level_db", 3.0)]),
        device(URI_BUILTIN_MOD, "Wide Chorus", &[]),
        device(URI_BUILTIN_TAPE, "Warm Bus", &[]),
        device(URI_BUILTIN_REVERB, "Vocal Plate", &[]),
    ]),

    // ── Brass ──
    patch("Brass", "Eighties Brass Stack", &[
        device(URI_BUILTIN_SYNTH, "Juno Brass", &[("level_db", 7.9)]),
        device(URI_BUILTIN_MOD, "Wide Chorus", &[]),
        device(URI_BUILTIN_REVERB, "Vocal Plate", &[]),
    ]),
    patch("Brass", "Heroic Horns", &[
        device(URI_BUILTIN_SYNTH, "Orchestral Horns", &[("level_db", 6.1)]),
        device(URI_BUILTIN_EQ4, "Mix Air", &[]),
        device(URI_BUILTIN_REVERB, "Large Hall", &[]),
    ]),

    // ── Guitars ──
    patch("Guitars", "Wide Strummer", &[
        device(URI_BUILTIN_SAMPLER, "Acoustic Guitar", &[("level_db", 10.4)]),
        device(URI_BUILTIN_EQ4, "Guitar Cleanup", &[]),
        device(URI_BUILTIN_DELAY, "Wide Doubler", &[]),
        device(URI_BUILTIN_REVERB, "Tight Room", &[]),
    ]),
    patch("Guitars", "Indie Crunch Guitar", &[
        device(URI_BUILTIN_SAMPLER, "Acoustic Guitar", &[("level_db", 0.0)]),
        device(URI_BUILTIN_DRIVE, "Garage Crunch", &[("drive_db", 18.0)]),
        device(URI_BUILTIN_MOD, "Wide Chorus", &[("mix_pct", 35.0)]),
        device(URI_BUILTIN_REVERB, "Tight Room", &[]),
    ]),
    patch("Guitars", "Dream Pedalboard", &[
        device(URI_BUILTIN_SAMPLER, "Acoustic Guitar", &[("level_db", 7.3)]),
        device(URI_BUILTIN_DRIVE, "Edge of Breakup", &[]),
        device(URI_BUILTIN_MOD, "Wide Chorus", &[]),
        device(URI_BUILTIN_DELAY, "Vocal Throw", &[("sync", SYNC_1_8D), ("mix_pct", 28.0)]),
        device(URI_BUILTIN_REVERB, "Large Hall", &[]),
    ]),

    // ── Leads ──
    patch("Leads", "Festival Lead", &[
        device(URI_BUILTIN_SYNTH, "Supersaw Anthem", &[("level_db", 7.4)]),
        device(URI_BUILTIN_EQ4, "Mix Air", &[]),
        device(URI_BUILTIN_DELAY, "Vocal Throw", &[("sync", SYNC_1_8D)]),
        device(URI_BUILTIN_REVERB, "Large Hall", &[]),
    ]),
    patch("Leads", "Neon Solo", &[
        device(URI_BUILTIN_SYNTH, "Synthwave Saw", &[("level_db", 5.7)]),
        device(URI_BUILTIN_DRIVE, "Tube Warmth", &[]),
        device(URI_BUILTIN_DELAY, "Slapback", &[]),
        device(URI_BUILTIN_REVERB, "Vocal Plate", &[]),
    ]),
    patch("Leads", "Tape Flute", &[
        device(URI_BUILTIN_SYNTH, "Fluty Mono", &[("level_db", 6.9)]),
        device(URI_BUILTIN_TAPE, "Worn Cassette", &[("noise_pct", 5.0)]),
        device(URI_BUILTIN_REVERB, "Vocal Plate", &[]),
    ]),

    // ── Pads ──
    patch("Pads", "Midnight Juno", &[
        device(URI_BUILTIN_SYNTH, "Warm Juno Pad", &[("level_db", 4.4)]),
        device(URI_BUILTIN_MOD, "Wide Chorus", &[]),
        device(URI_BUILTIN_REVERB, "Large Hall", &[]),
    ]),
    patch("Pads", "Cassette Clouds", &[
        device(URI_BUILTIN_SYNTH, "Lo-Fi Tape Pad", &[("level_db", 2.0)]),
        device(URI_BUILTIN_TAPE, "Worn Cassette", &[("noise_pct", 5.0)]),
        device(URI_BUILTIN_REVERB, "Dark Cavern", &[]),
    ]),
    patch("Pads", "Drifting Shimmer", &[
        device(URI_BUILTIN_SYNTH, "Warm Shimmer", &[("level_db", 6.4)]),
        device(URI_BUILTIN_FILTER, "Slow Sweep", &[("cutoff_hz", 2500.0), ("resonance_pct", 15.0)]),
        device(URI_BUILTIN_DELAY, "Wide Doubler", &[]),
        device(URI_BUILTIN_REVERB, "Dark Cavern", &[]),
    ]),

    // ── Plucks ──
    patch("Plucks", "Island Echo", &[
        device(URI_BUILTIN_SYNTH, "Tropical Pluck", &[("level_db", 12.0)]),
        device(URI_BUILTIN_DELAY, "Vocal Throw", &[("sync", SYNC_1_8D), ("mix_pct", 30.0)]),
        device(URI_BUILTIN_REVERB, "Vocal Plate", &[]),
        device(URI_BUILTIN_UTILITY, "Wider", &[("gain_db", 4.0)]),
    ]),
    patch("Plucks", "Thumb Garden", &[
        device(URI_BUILTIN_SYNTH, "Kalimba FM", &[("level_db", 11.1)]),
        device(URI_BUILTIN_DELAY, "Wide Doubler", &[]),
        device(URI_BUILTIN_REVERB, "Large Hall", &[]),
    ]),

    // ── FX & Risers ──
    patch("FX & Risers", "Big Room Build", &[
        device(URI_BUILTIN_SYNTH, "Noise Riser", &[("level_db", 6.1)]),
        device(URI_BUILTIN_MOD, "Jet Flanger", &[]),
        device(URI_BUILTIN_REVERB, "Large Hall", &[]),
    ]),
    patch("FX & Risers", "Cavern Impact", &[
        device(URI_BUILTIN_SYNTH, "Sub Drop 808", &[("level_db", 12.0)]),
        device(URI_BUILTIN_DRIVE, "Tube Warmth", &[("drive_db", 14.0)]),
        device(URI_BUILTIN_REVERB, "Dark Cavern", &[]),
    ]),
    patch("FX & Risers", "Deep Space Alarm", &[
        device(URI_BUILTIN_SYNTH, "Sci-Fi Siren", &[("level_db", 8.9)]),
        device(URI_BUILTIN_DELAY, "Dub Echo", &[]),
        device(URI_BUILTIN_REVERB, "Dark Cavern", &[]),
    ]),
];
