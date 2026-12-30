//! How the factory presets (PRD 0016 §2.2) and patches (PRD 0024 §3) sound, in numbers.
//!
//! `cargo test -p daw-integration-tests --test factory_presets -- --nocapture` prints them.
//!
//! The recordings of the sample packs are not in the repository. A tone stands in for each, unless
//! `DAW_PACK_PCM_DIR` names a folder of them as raw 16-bit stereo, called `<flac hash>.raw`.

use daw_analysis::{analyze_core, integrated_lufs, true_peak_dbtp};
use daw_dsp::{AssetReader, EngineConfig, OfflineRenderer};
use daw_graph::{CompileOptions, CompiledGraph, compile_into};
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, PPQ};
use daw_model::packs;
use daw_model::plugins::{URI_BUILTIN_DRUMS, URI_BUILTIN_SAMPLER, URI_BUILTIN_SYNTH, find_builtin};
use daw_model::{
    AssetHash, Clip, ClipKind, EntityId, FactoryPatch, FactoryPreset, FiniteF32, Note,
    PluginInstance, Rank, SongMeta, SongState, TimelinePos, Track, TrackKind, factory_patches,
    factory_presets,
};
use std::cell::RefCell;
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

type Frames = Vec<[i16; 2]>;

/// The recordings of the sample packs, or what stands in for them.
#[derive(Default)]
struct Packs(RefCell<BTreeMap<(usize, usize), Frames>>);

impl Packs {
    fn load(pack: usize, zone: usize) -> Frames {
        let zone = &packs::pack(pack).expect("a known pack").zones[zone];
        if let Some(dir) = std::env::var_os("DAW_PACK_PCM_DIR") {
            let path = std::path::Path::new(&dir).join(format!("{}.raw", zone.flac_hash));
            if let Ok(bytes) = std::fs::read(&path) {
                let sample = |b: &[u8]| i16::from_le_bytes([b[0], b[1]]);
                return bytes
                    .chunks_exact(4)
                    .map(|f| [sample(&f[..2]), sample(&f[2..])])
                    .collect();
            }
            println!("no {}", path.display());
        }
        // As loud as a recording, which peaks near full scale, and as long to fade.
        let rate_hz = zone.sample_rate_hz as f32;
        let pitch_hz = 440.0 * 2f32.powf((f32::from(zone.root) - 69.0) / 12.0);
        (0..zone.frames)
            .map(|i| {
                let phase = std::f32::consts::TAU * pitch_hz * i as f32 / rate_hz;
                let tone: f32 = (1..=5).map(|n| (phase * n as f32).sin() / n as f32).sum();
                let fade = (-3.0 * i as f32 / rate_hz).exp();
                [(tone * fade * 15_000.0) as i16; 2]
            })
            .collect()
    }
}

impl AssetReader for Packs {
    fn read_samples(&self, _: AssetHash, _: u64, _: &mut [f32], _: &mut [f32]) -> usize {
        0
    }

    fn read_pack(&self, pack: usize, zone: usize, start: usize, out: &mut [[i16; 2]]) -> bool {
        let mut loaded = self.0.borrow_mut();
        let frames = loaded
            .entry((pack, zone))
            .or_insert_with(|| Self::load(pack, zone));
        for (i, frame) in out.iter_mut().enumerate() {
            *frame = frames.get(start + i).copied().unwrap_or_default();
        }
        true
    }
}

/// `(start, length, pitch, velocity)`.
type Phrase = Vec<(u32, u32, u8, u8)>;

/// Two bars that suit the sound.
fn phrase(plugin_uri: &str, category: &str, name: &str) -> Phrase {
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
    if plugin_uri == URI_BUILTIN_DRUMS {
        let mut beat = line(&[42, 42, 42, 46], EIGHTH, EIGHTH / 2);
        beat.extend(line(&[36, 38], PPQ, EIGHTH));
        return beat;
    }
    match (category, name) {
        ("Bass", _) => line(&[33, 33, 45, 33, 36, 36, 40, 43], EIGHTH, EIGHTH * 3 / 4),
        ("Keys & Bells" | "Keys" | "Guitars", _) => chords(2 * PPQ, PPQ * 3 / 2),
        ("Lead" | "Leads", _) => line(&[69, 72, 76, 74], PPQ, PPQ * 9 / 10),
        ("Pluck" | "Plucks", _) => line(&[57, 64, 69, 72, 76, 72, 69, 64], EIGHTH, EIGHTH * 3 / 4),
        ("Pad & Strings" | "Pads" | "Strings", _) => chords(BAR, BAR),
        (
            _,
            "Laser Riser" | "White Noise" | "Pink Noise Bed" | "Brown Rumble" | "Noise Riser"
            | "Downlifter Sweep" | "Sub Drop 808" | "Sci-Fi Siren" | "Bitcrushed Radio"
            | "Rhythmic Chopper",
        )
        | ("FX & Risers", _) => vec![(0, 2 * BAR, 48, 100)],
        ("Brass & FX" | "Brass", _) => chords(2 * PPQ, PPQ),
        (category, _) => panic!("no phrase for the category {category:?}"),
    }
}

/// One track that plays the phrase through the devices.
fn song(devices: &[FactoryPreset], phrase: Phrase) -> SongState {
    let (master, track, clip) = (id(1, 0), id(2, 0), id(4, 0));
    let mut ranks = vec![Rank::first()];
    while ranks.len() < devices.len() {
        ranks.push(Rank::after(ranks.last().expect("a rank")).expect("room"));
    }
    let new_track = |kind| Track {
        name: devices[0].name.into(),
        kind,
        rank: Rank::first(),
        color_rgb: 0,
        gain_db: FiniteF32::ZERO,
        pan: FiniteF32::ZERO,
        mute: false,
        solo: false,
        output_track_id: (kind != TrackKind::Master).then_some(master),
        deleted: false,
        groove_mode: daw_model::GrooveMode::Inherit,
    };
    SongState {
        meta: SongMeta {
            title: String::new(),
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            ppq: PPQ,
            time_sig_num: 4,
            time_sig_den: 4,
            master_track_id: master,
            default_groove_id: None,
            groove_amount_bp: 10_000,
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
        plugins: devices
            .iter()
            .zip(ranks)
            .enumerate()
            .map(|(n, (device, slot_rank))| {
                let plugin = PluginInstance {
                    track_id: track,
                    slot_rank,
                    plugin_uri: device.plugin_uri.into(),
                    bypass: false,
                    deleted: false,
                    sidechain_track_id: None,
                    sidechain_pre_fader: false,
                };
                (id(3, n), plugin)
            })
            .collect(),
        plugin_params: devices
            .iter()
            .enumerate()
            .flat_map(|(n, device)| {
                let descriptor = find_builtin(device.plugin_uri).expect("a built-in plugin");
                let values = device.values(descriptor).into_iter();
                values.map(move |(param, value)| {
                    let value = FiniteF32::new(value).expect("finite");
                    ((id(3, n), param), value)
                })
            })
            .collect(),
        automation_points: BTreeMap::new(),
        pad_samples: BTreeMap::new(),
        markers: BTreeMap::new(),
        grooves: BTreeMap::new(),
        routes: BTreeMap::new(),
        notes: phrase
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

fn measure_preset(preset: &FactoryPreset) -> Sound {
    let phrase = phrase(preset.plugin_uri, preset.category, preset.name);
    measure(
        preset.category,
        preset.name,
        std::slice::from_ref(preset),
        phrase,
    )
}

fn measure_patch(patch: &FactoryPatch) -> Sound {
    let is_kit = patch.category == "Drums";
    let uri = if is_kit { URI_BUILTIN_DRUMS } else { "" };
    let phrase = phrase(uri, patch.category, patch.name);
    measure(patch.category, patch.name, &patch.devices, phrase)
}

fn measure(
    category: &'static str,
    name: &'static str,
    devices: &[FactoryPreset],
    phrase: Phrase,
) -> Sound {
    let mut graph = CompiledGraph::new_boxed();
    let diagnostics = compile_into(
        &song(devices, phrase),
        CompileOptions::default(),
        &mut graph,
    );
    assert!(diagnostics.is_empty(), "{name}: {diagnostics:?}");
    let config = EngineConfig::default();
    let out = OfflineRenderer::render_range(&graph, &Packs::default(), 0, FRAMES, None, config);
    assert_eq!(out.nan_guard_faults, 0, "{name}");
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
        name,
        category,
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

fn in_parallel<T: Sync>(items: &[T], measure: fn(&T) -> Sound) -> Vec<Sound> {
    let threads = std::thread::available_parallelism().map_or(1, usize::from);
    std::thread::scope(|scope| {
        let parts: Vec<_> = items
            .chunks(items.len().div_ceil(threads))
            .map(|part| scope.spawn(move || part.iter().map(measure).collect::<Vec<_>>()))
            .collect();
        parts
            .into_iter()
            .flat_map(|part| part.join().expect("measures"))
            .collect()
    })
}

fn sounds(uri: &str) -> Vec<Sound> {
    let presets: Vec<FactoryPreset> = factory_presets()
        .into_iter()
        .filter(|p| p.plugin_uri == uri)
        // Its recordings are not in the repository.
        .filter(|p| p.name != "Acoustic Kit")
        .collect();
    in_parallel(&presets, measure_preset)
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

/// Loudness that a patch may be away from the target. With the tones that stand in for recordings
/// it says little about a patch of the sampler, so those only have to be audible.
const PATCH_LUFS_RANGE: f32 = 1.5;

#[test]
fn patches_are_audible_and_level_and_do_not_clip() {
    let patches = factory_patches();
    let has_recordings = std::env::var_os("DAW_PACK_PCM_DIR").is_some();
    let mut problems = Vec::new();
    for (patch, s) in patches.iter().zip(in_parallel(&patches, measure_patch)) {
        println!(
            "{:<14}{:<24}{:6.1} LUFS {:6.1} dBTP {:6.0} Hz",
            s.category, s.name, s.lufs, s.peak_db, s.centroid_hz,
        );
        let is_recorded = patch
            .devices
            .iter()
            .any(|d| d.plugin_uri == URI_BUILTIN_SAMPLER || d.name == "Acoustic Kit");
        let range = if is_recorded && !has_recordings {
            15.0
        } else {
            PATCH_LUFS_RANGE
        };
        if (s.lufs - TARGET_LUFS).abs() >= range {
            problems.push(format!("{}: {} LUFS", s.name, s.lufs));
        }
        if s.peak_db >= -1.0 {
            problems.push(format!("{}: {} dBTP", s.name, s.peak_db));
        }
    }
    assert_eq!(problems, Vec::<String>::new());
}
