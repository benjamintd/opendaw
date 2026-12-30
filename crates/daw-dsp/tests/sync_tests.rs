//! Tempo sync of `delay` and `mod` (PRD 0016 §2.1c), on the nodes and in the engine.

use daw_dsp::delay::synced_delay_ms;
use daw_dsp::{
    AudioEngine, DelayNode, DspNode, EngineConfig, ModNode, QuantumTransport, VoiceSource,
};
use daw_graph::{CompileOptions, CompiledClip, compile_into};
use daw_model::limits::CANONICAL_SAMPLE_RATE_HZ;
use daw_model::plugins::{
    URI_BUILTIN_DELAY, URI_BUILTIN_MOD, delay_params, mod_mode, mod_params, sync_note,
};
use daw_model::{
    AssetHash, AudioAsset, AudioCodec, AutomationCurve, Clip, ClipKind, EntityId, FiniteF32,
    PluginInstance, Rank, SongMeta, SongState, TempoEvent, TimelinePos, Track, TrackKind,
};
use std::collections::BTreeMap;
use std::f64::consts::PI;

const Q: usize = 128;
const NOTES: [u32; 4] = [
    sync_note::QUARTER,
    sync_note::EIGHTH,
    sync_note::DOTTED_EIGHTH,
    sync_note::SIXTEENTH,
];

fn sine(i: usize) -> f32 {
    (0.5 * (2.0 * PI * 220.0 * i as f64 / 48_000.0).sin()) as f32
}

/// The largest step between two samples. A 220 Hz sine at 0.5 makes steps of 0.0144.
fn max_step(signal: &[f32]) -> f32 {
    signal
        .windows(2)
        .fold(0.0, |max, w| (w[1] - w[0]).abs().max(max))
}

fn synced_delay(note: u32, bpm: f32) -> Box<DelayNode> {
    let mut node = DelayNode::new_boxed();
    node.set_param_immediate(delay_params::SYNC, note as f32);
    node.set_param_immediate(delay_params::MIX_PCT, 100.0);
    node.set_param_immediate(delay_params::FEEDBACK_PCT, 0.0);
    node.set_tempo(bpm, None);
    node
}

#[test]
fn a_synced_time_is_the_note_and_always_fits_the_buffer() {
    let ms = |note, bpm| synced_delay_ms(note, bpm).unwrap();
    assert_eq!(ms(sync_note::QUARTER, 120.0), 500.0);
    assert_eq!(ms(sync_note::EIGHTH, 120.0), 250.0);
    assert_eq!(ms(sync_note::DOTTED_EIGHTH, 120.0), 375.0);
    assert_eq!(ms(sync_note::SIXTEENTH, 120.0), 125.0);
    assert_eq!(synced_delay_ms(sync_note::FREE, 120.0), None);
    // Exactly the buffer fits. A longer note is halved.
    assert_eq!(ms(sync_note::QUARTER, 30.0), 2_000.0);
    assert_eq!(ms(sync_note::QUARTER, 20.0), 1_500.0);
    assert_eq!(ms(sync_note::DOTTED_EIGHTH, 20.0), 1_125.0);
}

#[test]
fn both_echoes_land_on_the_note() {
    for (note, bpm, expected) in [
        (sync_note::EIGHTH, 120.0, 12_000),
        (sync_note::DOTTED_EIGHTH, 120.0, 18_000),
        (sync_note::QUARTER, 30.0, 96_000),
        (sync_note::QUARTER, 20.0, 72_000),
        (sync_note::SIXTEENTH, 400.0, 1_800),
    ] {
        let mut node = synced_delay(note, bpm);
        let mut found = [None; 2];
        for q in 0..=expected / Q {
            let mut left = [0.0; Q];
            let mut right = [0.0; Q];
            if q == 0 {
                (left[0], right[0]) = (1.0, 1.0);
            }
            node.process_stereo(&mut left, &mut right);
            for (found, block) in found.iter_mut().zip([&left, &right]) {
                let hit = block.iter().position(|s| s.abs() > 0.5);
                *found = found.or(hit.map(|i| q * Q + i));
            }
        }
        assert_eq!(found, [Some(expected); 2], "note {note} at {bpm}");
    }
}

#[test]
fn a_free_node_does_not_care_about_the_tempo() {
    let nodes: [fn() -> Box<dyn DspNode>; 2] = [|| DelayNode::new_boxed(), || ModNode::new_boxed()];
    for make in nodes {
        let (mut plain, mut told) = (make(), make());
        for q in 0..400 {
            let input: [f32; Q] = std::array::from_fn(|i| sine(q * Q + i));
            let (mut al, mut ar) = (input, input);
            let (mut bl, mut br) = (input, input);
            told.set_tempo(60.0 + q as f32, Some(q as f64 * 0.37));
            plain.process_stereo(&mut al, &mut ar);
            told.process_stereo(&mut bl, &mut br);
            assert_eq!((al, ar), (bl, br));
        }
    }
}

#[test]
fn tempo_and_sync_changes_do_not_click() {
    let mut node = synced_delay(sync_note::EIGHTH, 120.0);
    let mut out = Vec::new();
    for q in 0..3_000 {
        match q {
            600..1_400 => node.set_tempo(120.0 + (q - 600) as f32 * 0.05, None), // a ramp
            1_500 => node.set_tempo(80.0, None),
            1_800 => node.set_param(delay_params::SYNC, sync_note::SIXTEENTH as f32),
            2_100 => node.set_param(delay_params::SYNC, sync_note::FREE as f32),
            2_400 => node.set_param(delay_params::SYNC, sync_note::QUARTER as f32),
            _ => {}
        }
        let mut left: [f32; Q] = std::array::from_fn(|i| sine(q * Q + i));
        let mut right = left;
        node.process_stereo(&mut left, &mut right);
        out.extend_from_slice(&left);
    }
    // The first echo cuts in at a zero crossing of the sine.
    let step = max_step(&out);
    assert!(step < 0.025, "largest step {step}");
}

#[test]
fn a_synced_delay_follows_a_slow_ramp_to_the_new_note() {
    let mut node = synced_delay(sync_note::EIGHTH, 120.0);
    let mut silence = [0.0; Q];
    let mut run = |node: &mut DelayNode| {
        node.process_stereo(&mut silence.clone(), &mut silence);
    };
    for q in 0..2_000 {
        node.set_tempo(120.0 + q as f32 * 0.01, None);
        run(&mut node);
    }
    node.set_tempo(140.0, None);
    for _ in 0..200 {
        run(&mut node);
    }
    let expected = (synced_delay_ms(sync_note::EIGHTH, 140.0).unwrap() * 48.0).round() as usize;
    let mut found = None;
    for q in 0..200 {
        let mut left = [0.0; Q];
        if q == 0 {
            left[0] = 1.0;
        }
        let mut right = left;
        node.process_stereo(&mut left, &mut right);
        let hit = left.iter().position(|s| s.abs() > 0.4);
        found = found.or(hit.map(|i| q * Q + i));
    }
    assert!(
        found.unwrap().abs_diff(expected) <= 1,
        "{found:?} {expected}"
    );
}

// ─── In the engine ───────────────────────────────────────────────────────────

fn id(kind: u8) -> EntityId {
    let mut b = [0u8; 16];
    b[0] = kind;
    EntityId::from_bytes(b)
}

/// One track hard left, which is unity gain, with an endless clip and one plugin.
fn song(uri: &str, params: &[(u32, f32)], tempo: &[(u64, u32, AutomationCurve)]) -> SongState {
    let fin = |v| FiniteF32::new(v).unwrap();
    let hash = AssetHash::from_bytes([7; 32]);
    let track = |kind, pan, output_track_id| Track {
        name: "T".into(),
        kind,
        rank: Rank::first(),
        color_rgb: 0,
        gain_db: fin(0.0),
        pan: fin(pan),
        mute: false,
        solo: false,
        output_track_id,
        deleted: false,
        groove_mode: daw_model::GrooveMode::Inherit,
    };
    SongState {
        meta: SongMeta {
            title: "Sync".into(),
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            ppq: 960,
            time_sig_num: 4,
            time_sig_den: 4,
            master_track_id: id(1),
            default_groove_id: None,
            groove_amount_bp: 10_000,
        },
        tempo_events: tempo
            .iter()
            .zip(0u8..)
            .map(|(&(tick, bpm_milli, curve), n)| {
                let mut bytes = *id(6).as_bytes();
                bytes[15] = n;
                let event = TempoEvent {
                    tick,
                    bpm_milli,
                    curve,
                    deleted: false,
                };
                (EntityId::from_bytes(bytes), event)
            })
            .collect(),
        tracks: BTreeMap::from([
            (id(1), track(TrackKind::Master, 0.0, None)),
            (id(2), track(TrackKind::Audio, -1.0, Some(id(1)))),
        ]),
        audio_assets: BTreeMap::from([(
            hash,
            AudioAsset {
                hash,
                sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
                channels: 2,
                total_samples: 4_800_000,
                chunk_hashes: vec![hash; 50],
                peaks_hash: hash,
                codec: AudioCodec::PcmF32Le,
            },
        )]),
        clips: BTreeMap::from([(
            id(3),
            Clip {
                track_id: id(2),
                name: String::new(),
                start: TimelinePos::Samples(0),
                mute: false,
                kind: ClipKind::Audio {
                    asset_hash: hash,
                    asset_offset_samples: 0,
                    length_samples: 4_800_000,
                    gain_db: fin(0.0),
                    fade_in_samples: 0,
                    fade_out_samples: 0,
                },
                deleted: false,
            },
        )]),
        plugins: BTreeMap::from([(
            id(4),
            PluginInstance {
                track_id: id(2),
                slot_rank: Rank::first(),
                plugin_uri: uri.into(),
                bypass: false,
                deleted: false,
                sidechain_track_id: None,
                sidechain_pre_fader: false,
            },
        )]),
        plugin_params: params
            .iter()
            .map(|&(param, value)| ((id(4), param), fin(value)))
            .collect(),
        automation_points: BTreeMap::new(),
        pad_samples: BTreeMap::new(),
        markers: BTreeMap::new(),
        grooves: BTreeMap::new(),
        routes: BTreeMap::new(),
        notes: BTreeMap::new(),
    }
}

struct Signal(fn(usize) -> f32);

impl VoiceSource for Signal {
    fn read_clip(
        &self,
        _: &CompiledClip,
        at: u64,
        _: usize,
        left: &mut [f32],
        right: &mut [f32],
    ) -> bool {
        for (i, (l, r)) in left.iter_mut().zip(right).enumerate() {
            *l = (self.0)(at as usize + i);
            *r = *l;
        }
        true
    }
}

/// Plays `quanta` quanta from `start`, and jumps back `jump` samples half way.
fn play(song: &SongState, signal: &Signal, start: u64, quanta: usize, jump: i64) -> Vec<f32> {
    let mut engine = AudioEngine::new(EngineConfig::default());
    let diagnostics = compile_into(song, CompileOptions::default(), engine.inactive_graph_mut());
    assert!(diagnostics.is_empty(), "{diagnostics:?}");
    engine.commit_inactive_graph();
    engine.reset_for_seek(start);
    let mut out = Vec::new();
    let mut sample = start as i64;
    for q in 0..quanta {
        if q == quanta / 2 {
            sample -= jump;
        }
        let (mut left, mut right) = ([0.0; Q], [0.0; Q]);
        engine.process_quantum(
            QuantumTransport {
                transport_sample: sample,
                is_playing: true,
                ..QuantumTransport::default()
            },
            &[&[0.0; Q], &[0.0; Q]],
            signal,
            &mut [&mut left, &mut right],
        );
        sample += Q as i64;
        out.extend_from_slice(&left);
    }
    out
}

const TREMOLO: [(u32, f32); 4] = [
    (mod_params::MODE, mod_mode::TREMOLO as f32),
    (mod_params::DEPTH_PCT, 100.0),
    (mod_params::MIX_PCT, 100.0),
    (mod_params::SYNC, sync_note::QUARTER as f32),
];

#[test]
fn a_synced_tremolo_stays_on_the_beat_from_any_start_and_through_tempo_changes() {
    // 120 BPM, then 90 BPM from beat 4 (tick 3840, sample 96 000).
    let song = song(
        URI_BUILTIN_MOD,
        &TREMOLO,
        &[
            (0, 120_000, AutomationCurve::Step),
            (3_840, 90_000, AutomationCurve::Step),
        ],
    );
    let beat = |sample: f64| {
        if sample < 96_000.0 {
            sample / 24_000.0
        } else {
            4.0 + (sample - 96_000.0) / 32_000.0
        }
    };
    for start in [0u64, 40_064] {
        let out = play(&song, &Signal(|_| 0.5), start, 1_600, 0);
        // One quantum crossfades if the start is not on a beat.
        for (i, &x) in out.iter().enumerate().skip(Q) {
            let at = beat((start as usize + i) as f64);
            let expected = 0.25 * (1.0 + (2.0 * PI * at).sin());
            assert!(
                (f64::from(x) - expected).abs() < 0.005,
                "sample {i} from {start}: {x} is not {expected}"
            );
        }
    }
}

#[test]
fn a_synced_lfo_does_not_click_when_the_song_jumps() {
    for mode in [mod_mode::TREMOLO, mod_mode::CHORUS] {
        let mut params = TREMOLO;
        params[0].1 = mode as f32;
        let song = song(URI_BUILTIN_MOD, &params, &[]);
        // The jump is a whole number of periods of the sine, but not of beats.
        let out = play(&song, &Signal(sine), 0, 1_000, 48_000 * 3 / 20);
        let step = max_step(&out[4_800..]);
        assert!(step < 0.03, "mode {mode}: largest step {step}");
    }
}

#[test]
fn a_delay_in_a_song_with_a_tempo_ramp_does_not_click() {
    for note in NOTES {
        let song = song(
            URI_BUILTIN_DELAY,
            &[
                (delay_params::SYNC, note as f32),
                (delay_params::MIX_PCT, 100.0),
                (delay_params::FEEDBACK_PCT, 0.0),
            ],
            &[
                (0, 100_000, AutomationCurve::Linear),
                (15_360, 160_000, AutomationCurve::Step),
                (19_200, 70_000, AutomationCurve::Step),
            ],
        );
        let out = play(&song, &Signal(sine), 0, 4_500, 0);
        let step = max_step(&out);
        assert!(step < 0.03, "note {note}: largest step {step}");
    }
}
