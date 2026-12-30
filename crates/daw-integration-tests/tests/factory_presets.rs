//! How the factory presets sound, in numbers (PRD 0016 §2.2).
//!
//! `cargo test -p daw-integration-tests --test factory_presets -- --nocapture` prints them.

use daw_analysis::{analyze_core, integrated_lufs, true_peak_dbtp};
use daw_dsp::{AssetReader, EngineConfig, OfflineRenderer};
use daw_graph::{CompileOptions, CompiledGraph, compile_into};
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, PPQ};
use daw_model::plugins::{URI_BUILTIN_DRUMS, URI_BUILTIN_SYNTH, find_builtin};
use daw_model::{
    AssetHash, Clip, ClipKind, EntityId, FactoryPreset, FiniteF32, Note, PluginInstance, Rank,
    SongMeta, SongState, TimelinePos, Track, TrackKind, factory_presets,
};
use std::collections::BTreeMap;

const BAR: u32 = 4 * PPQ;
/// Two bars at 120 BPM, and time for the notes to end.
const FRAMES: u64 = 5 * CANONICAL_SAMPLE_RATE_HZ as u64;

fn id(group: u8, n: usize) -> EntityId {
    let mut bytes = [0u8; 16];
    bytes[0] = group;
    bytes[14..].copy_from_slice(&(n as u16).to_be_bytes());
    EntityId::from_bytes(bytes)
}

struct NoAssets;

impl AssetReader for NoAssets {
    fn read_samples(&self, _: AssetHash, _: u64, _: &mut [f32], _: &mut [f32]) -> usize {
        0
    }
}

/// `(start, length, pitch, velocity)` of two bars that suit the sound.
fn phrase(preset: &FactoryPreset) -> Vec<(u32, u32, u8, u8)> {
    const EIGHTH: u32 = PPQ / 2;
    let line = |pitches: &[u8], step: u32, length: u32| {
        let steps = 2 * BAR / step;
        (0..steps)
            .map(|i| {
                let pitch = pitches[i as usize % pitches.len()];
                (i * step, length, pitch, 100)
            })
            .collect::<Vec<_>>()
    };
    let chords = |step: u32, length: u32| {
        let chords = [[57, 60, 64, 67], [53, 57, 60, 64]];
        (0..2 * BAR / step)
            .flat_map(|i| {
                let chord = chords[(i * step / BAR) as usize];
                chord.map(|pitch| (i * step, length, pitch, 90))
            })
            .collect::<Vec<_>>()
    };
    if preset.plugin_uri == URI_BUILTIN_DRUMS {
        let mut beat = line(&[42, 42, 42, 46], EIGHTH, EIGHTH / 2);
        beat.extend(line(&[36, 38], PPQ, EIGHTH));
        return beat;
    }
    match (preset.category, preset.name) {
        ("Bass", _) => line(&[33, 33, 45, 33, 36, 36, 40, 43], EIGHTH, EIGHTH * 3 / 4),
        ("Keys & Bells", _) => chords(2 * PPQ, PPQ * 3 / 2),
        ("Lead", _) => line(&[69, 72, 76, 74], PPQ, PPQ * 9 / 10),
        ("Pluck", _) => line(&[57, 64, 69, 72, 76, 72, 69, 64], EIGHTH, EIGHTH * 3 / 4),
        ("Pad & Strings", _) => chords(BAR, BAR),
        (
            _,
            "Laser Riser" | "White Noise" | "Pink Noise Bed" | "Brown Rumble" | "Noise Riser"
            | "Downlifter Sweep" | "Sub Drop 808" | "Sci-Fi Siren" | "Bitcrushed Radio"
            | "Rhythmic Chopper",
        ) => vec![(0, 2 * BAR, 48, 100)],
        ("Brass & FX", _) => chords(2 * PPQ, PPQ),
        (category, _) => panic!("no phrase for the category {category:?}"),
    }
}

fn song(preset: &FactoryPreset) -> SongState {
    let (master, track, plugin, clip) = (id(1, 0), id(2, 0), id(3, 0), id(4, 0));
    let new_track = |kind| Track {
        name: preset.name.into(),
        kind,
        rank: Rank::first(),
        color_rgb: 0,
        gain_db: FiniteF32::ZERO,
        pan: FiniteF32::ZERO,
        mute: false,
        solo: false,
        output_track_id: (kind != TrackKind::Master).then_some(master),
        deleted: false,
    };
    let descriptor = find_builtin(preset.plugin_uri).expect("a built-in plugin");
    SongState {
        meta: SongMeta {
            title: String::new(),
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            ppq: PPQ,
            time_sig_num: 4,
            time_sig_den: 4,
            master_track_id: master,
        },
        tempo_events: BTreeMap::new(),
        tracks: BTreeMap::from([
            (master, new_track(TrackKind::Master)),
            (track, new_track(TrackKind::Midi)),
        ]),
        audio_assets: BTreeMap::new(),
        clips: BTreeMap::from([(
            clip,
            Clip {
                track_id: track,
                name: String::new(),
                start: TimelinePos::Ticks(0),
                mute: false,
                kind: ClipKind::Midi {
                    length_ticks: u64::from(4 * BAR),
                    offset_ticks: 0,
                },
                deleted: false,
            },
        )]),
        plugins: BTreeMap::from([(
            plugin,
            PluginInstance {
                track_id: track,
                slot_rank: Rank::first(),
                plugin_uri: preset.plugin_uri.into(),
                bypass: false,
                deleted: false,
                sidechain_track_id: None,
                sidechain_pre_fader: false,
            },
        )]),
        plugin_params: preset
            .values(descriptor)
            .into_iter()
            .map(|(param, value)| ((plugin, param), FiniteF32::new(value).expect("finite")))
            .collect(),
        automation_points: BTreeMap::new(),
        pad_samples: BTreeMap::new(),
        markers: BTreeMap::new(),
        routes: BTreeMap::new(),
        notes: phrase(preset)
            .into_iter()
            .enumerate()
            .map(|(n, (start_tick, length_ticks, pitch, velocity))| {
                let note = Note {
                    clip_id: clip,
                    start_tick,
                    length_ticks,
                    pitch,
                    velocity,
                    deleted: false,
                };
                (id(5, n), note)
            })
            .collect(),
    }
}

struct Sound {
    name: &'static str,
    category: &'static str,
    lufs: f32,
    peak_db: f32,
    /// Level of each band relative to the loudest, -60 dB at the least.
    bands: [f32; 7],
    centroid_hz: f32,
    /// Level of each eighth note's time relative to the loudest, -60 dB at the least.
    envelope: Vec<f32>,
}

fn relative(levels: &[f32]) -> Vec<f32> {
    let top = levels.iter().copied().fold(f32::MIN, f32::max);
    levels.iter().map(|x| (x - top).max(-60.0)).collect()
}

fn measure(preset: &FactoryPreset) -> Sound {
    let mut graph = CompiledGraph::new_boxed();
    let diagnostics = compile_into(&song(preset), CompileOptions::default(), &mut graph);
    assert!(diagnostics.is_empty(), "{}: {diagnostics:?}", preset.name);
    let config = EngineConfig::default();
    let out = OfflineRenderer::render_range(&graph, &NoAssets, 0, FRAMES, None, config);
    assert_eq!(out.nan_guard_faults, 0, "{}", preset.name);
    let core = analyze_core(&out.left, &out.right);
    let s = core.spectrum_db;
    let bands = [
        s.sub_20_60hz,
        s.bass_60_250hz,
        s.low_mid_250_500hz,
        s.mid_500_2khz,
        s.upper_mid_2k_4khz,
        s.presence_4k_8khz,
        s.air_8k_20khz,
    ]
    .map(|x| x.unwrap_or(-200.0));
    // A sixteenth note at a time.
    let levels: Vec<f32> = out
        .left
        .chunks(6_000)
        .zip(out.right.chunks(6_000))
        .map(|(l, r)| {
            let sum: f32 = l.iter().chain(r).map(|x| x * x).sum();
            10.0 * (sum / (2.0 * l.len() as f32)).max(1e-12).log10()
        })
        .collect();
    Sound {
        name: preset.name,
        category: preset.category,
        lufs: integrated_lufs(&out.left, &out.right).expect("audible"),
        peak_db: true_peak_dbtp(&out.left, &out.right).expect("audible"),
        bands: relative(&bands).try_into().expect("seven bands"),
        centroid_hz: core.spectral_centroid_hz.expect("audible"),
        envelope: relative(&levels),
    }
}

/// Mean difference in the balance of the bands and in the shape over time, in dB.
fn distance(a: &Sound, b: &Sound) -> f32 {
    let mean = |x: &[f32], y: &[f32]| {
        x.iter().zip(y).map(|(x, y)| (x - y).abs()).sum::<f32>() / x.len() as f32
    };
    mean(&a.bands, &b.bands) + mean(&a.envelope, &b.envelope)
}

fn sounds(uri: &str) -> Vec<Sound> {
    let presets: Vec<FactoryPreset> = factory_presets()
        .into_iter()
        .filter(|p| p.plugin_uri == uri)
        // Silent here: its recordings are not in the repository.
        .filter(|p| p.name != "Acoustic Kit")
        .collect();
    let threads = std::thread::available_parallelism().map_or(1, usize::from);
    std::thread::scope(|scope| {
        let parts: Vec<_> = presets
            .chunks(presets.len().div_ceil(threads))
            .map(|part| scope.spawn(|| part.iter().map(measure).collect::<Vec<_>>()))
            .collect();
        parts
            .into_iter()
            .flat_map(|part| part.join().expect("measures"))
            .collect()
    })
}

/// Loudness of a two-bar phrase, for every preset of every instrument.
const TARGET_LUFS: f32 = -19.0;

#[test]
fn instrument_presets_are_level_do_not_clip_and_differ() {
    let mut problems = Vec::new();
    for uri in [URI_BUILTIN_SYNTH, URI_BUILTIN_DRUMS] {
        let sounds = sounds(uri);
        for (i, s) in sounds.iter().enumerate() {
            let (gap, nearest) = sounds
                .iter()
                .enumerate()
                .filter(|(j, _)| *j != i)
                .map(|(_, other)| (distance(s, other), other.name))
                .min_by(|a, b| a.0.total_cmp(&b.0))
                .expect("more than one preset");
            println!(
                "{:<14}{:<20}{:6.1} LUFS {:6.1} dBTP {:6.0} Hz  bands {:?}  {gap:.1} dB from {nearest}",
                s.category,
                s.name,
                s.lufs,
                s.peak_db,
                s.centroid_hz,
                s.bands.map(|x| x.round() as i32),
            );
            if (s.lufs - TARGET_LUFS).abs() >= 1.0 {
                problems.push(format!("{}: {} LUFS", s.name, s.lufs));
            }
            if s.peak_db >= -1.0 {
                problems.push(format!("{}: {} dBTP", s.name, s.peak_db));
            }
            if gap <= 4.0 {
                problems.push(format!("{} sounds like {nearest}: {gap} dB", s.name));
            }
        }
    }
    assert_eq!(problems, Vec::<String>::new());
}
