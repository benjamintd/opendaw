//! External sidechain of `comp` and `gate` (PRD 0016 §2.1c), through the compiler and the engine.

use daw_dsp::{
    AudioEngine, CompNode, DspNode, EngineConfig, GateNode, QuantumTransport, VoiceSource,
};
use daw_graph::{CompileDiagnostic, CompileOptions, CompiledClip, EdgeId, compile_into};
use daw_model::limits::CANONICAL_SAMPLE_RATE_HZ;
use daw_model::plugins::{
    LIMITER_LATENCY_SAMPLES, URI_BUILTIN_COMP, URI_BUILTIN_DRUMS, URI_BUILTIN_LIMITER, comp_params,
    gate_params,
};
use daw_model::{
    AssetHash, AudioAsset, AudioCodec, Clip, ClipKind, EntityId, FiniteF32, Note, PluginInstance,
    Rank, SongMeta, SongState, TimelinePos, Track, TrackKind,
};
use std::collections::BTreeMap;
use std::f64::consts::PI;

const Q: usize = 128;
const MASTER: u8 = 1;
/// The kick has no output, so only the bass is heard.
const KICK: u8 = 2;
const BASS: u8 = 3;
const COMP: u8 = 10;
const LATENCY: usize = LIMITER_LATENCY_SAMPLES as usize;

fn id(n: u8) -> EntityId {
    let mut bytes = [0; 16];
    bytes[0] = n;
    EntityId::from_bytes(bytes)
}

fn fin(v: f32) -> FiniteF32 {
    FiniteF32::new(v).unwrap()
}

fn track(kind: TrackKind, rank: &str, output: Option<u8>) -> Track {
    Track {
        name: "T".into(),
        kind,
        rank: Rank::new(rank).unwrap(),
        color_rgb: 0,
        gain_db: fin(0.0),
        pan: fin(-1.0),
        mute: false,
        solo: false,
        output_track_id: output.map(id),
        deleted: false,
        groove_mode: daw_model::GrooveMode::Inherit,
    }
}

fn plugin(track: u8, rank: &str, uri: &str, sidechain: Option<(u8, bool)>) -> PluginInstance {
    PluginInstance {
        track_id: id(track),
        slot_rank: Rank::new(rank).unwrap(),
        plugin_uri: uri.into(),
        bypass: false,
        deleted: false,
        sidechain_track_id: sidechain.map(|(source, _)| id(source)),
        sidechain_pre_fader: sidechain.is_some_and(|(_, pre)| pre),
    }
}

/// A steady bass whose compressor listens to a kick, which starts at sample 4000.
fn song(pre_fader: bool) -> SongState {
    let hash = AssetHash::from_bytes([7; 32]);
    let clip = |track, gain_db| Clip {
        track_id: id(track),
        name: String::new(),
        start: TimelinePos::Samples(0),
        mute: false,
        kind: ClipKind::Audio {
            asset_hash: hash,
            asset_offset_samples: 0,
            length_samples: 4_800_000,
            gain_db: fin(gain_db),
            fade_in_samples: 0,
            fade_out_samples: 0,
        },
        deleted: false,
    };
    SongState {
        meta: SongMeta {
            title: "Sidechain".into(),
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            ppq: 960,
            time_sig_num: 4,
            time_sig_den: 4,
            master_track_id: id(MASTER),
            default_groove_id: None,
            groove_amount_bp: 10_000,
        },
        tempo_events: BTreeMap::new(),
        tracks: BTreeMap::from([
            (id(MASTER), track(TrackKind::Master, "V", None)),
            (id(KICK), track(TrackKind::Audio, "B", None)),
            // Before the kick in the list: only the sidechain puts it after.
            (id(BASS), track(TrackKind::Audio, "A", Some(MASTER))),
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
        clips: BTreeMap::from([(id(20), clip(KICK, 0.0)), (id(21), clip(BASS, -20.0))]),
        plugins: BTreeMap::from([(
            id(COMP),
            plugin(BASS, "M", URI_BUILTIN_COMP, Some((KICK, pre_fader))),
        )]),
        plugin_params: BTreeMap::from([
            ((id(COMP), comp_params::ATTACK_MS), fin(0.5)),
            ((id(COMP), comp_params::RATIO), fin(20.0)),
        ]),
        automation_points: BTreeMap::new(),
        pad_samples: BTreeMap::new(),
        markers: BTreeMap::new(),
        grooves: BTreeMap::new(),
        routes: BTreeMap::new(),
        notes: BTreeMap::new(),
    }
}

/// The kick is on the loud clip, the bass on the quiet one.
struct Signals;

impl VoiceSource for Signals {
    fn read_clip(
        &self,
        clip: &CompiledClip,
        at: u64,
        _: usize,
        left: &mut [f32],
        right: &mut [f32],
    ) -> bool {
        let kick = clip.gain_db == 0.0;
        for (i, (l, r)) in left.iter_mut().zip(right).enumerate() {
            let at = at as usize + i;
            let phase = 2.0 * PI * at as f64 / 48_000.0;
            *l = if !kick {
                (phase * 220.0).sin() as f32
            } else if at >= 4_000 {
                0.5 * (phase * 60.0).cos() as f32
            } else {
                0.0
            };
            *r = *l;
        }
        true
    }
}

const QUANTA: usize = 100;

fn engine_for(
    song: &SongState,
    options: CompileOptions,
) -> (Box<AudioEngine>, Vec<CompileDiagnostic>) {
    let mut engine = AudioEngine::new(EngineConfig::default());
    let diagnostics = compile_into(song, options, engine.inactive_graph_mut());
    engine.commit_inactive_graph();
    engine.reset_for_seek(0);
    (engine, diagnostics)
}

fn play_on(engine: &mut AudioEngine, from: usize, quanta: usize) -> Vec<f32> {
    let mut out = Vec::new();
    for q in from..from + quanta {
        let (mut left, mut right) = ([0.0; Q], [0.0; Q]);
        engine.process_quantum(
            QuantumTransport {
                transport_sample: (q * Q) as i64,
                is_playing: true,
                ..QuantumTransport::default()
            },
            &[&[0.0; Q], &[0.0; Q]],
            &Signals,
            &mut [&mut left, &mut right],
        );
        out.extend_from_slice(&left);
    }
    out
}

fn play(song: &SongState) -> Vec<f32> {
    let (mut engine, diagnostics) = engine_for(song, CompileOptions::default());
    assert!(diagnostics.is_empty(), "{diagnostics:?}");
    play_on(&mut engine, 0, QUANTA)
}

fn peak(signal: &[f32]) -> f32 {
    signal.iter().fold(0.0, |max, s| s.abs().max(max))
}

const BEFORE: std::ops::Range<usize> = 1_000..4_000;
const AFTER: std::ops::Range<usize> = 8_000..12_000;

fn ducked(out: &[f32]) -> bool {
    assert!((peak(&out[BEFORE]) - 0.1).abs() < 0.001);
    let after = peak(&out[AFTER]);
    assert!(after < 0.04 || (after - 0.1).abs() < 0.001, "{after}");
    after < 0.04
}

#[test]
fn the_kick_ducks_the_bass() {
    let (post, pre) = (play(&song(false)), play(&song(true)));
    assert!(ducked(&post));
    assert_eq!(post[..4_000], pre[..4_000]);
    // At 0 dB and panned hard left, both taps hear nearly the same.
    assert!(ducked(&pre));

    let mut quiet = song(false);
    quiet.tracks.get_mut(&id(KICK)).unwrap().gain_db = fin(-60.0);
    assert!(!ducked(&play(&quiet)), "a post-fader key follows the fader");
    quiet
        .plugins
        .get_mut(&id(COMP))
        .unwrap()
        .sidechain_pre_fader = true;
    assert_eq!(play(&quiet), pre, "a pre-fader key does not");
}

#[test]
fn key_and_input_stay_aligned_whichever_is_late() {
    for pre_fader in [false, true] {
        let reference = play(&song(pre_fader));
        let limiter = |track| plugin(track, "A", URI_BUILTIN_LIMITER, None);
        for tracks in [vec![KICK], vec![BASS], vec![KICK, BASS]] {
            let mut song = song(pre_fader);
            for (n, &track) in (30..).zip(&tracks) {
                song.plugins.insert(id(n), limiter(track));
            }
            let (mut engine, _) = engine_for(&song, CompileOptions::default());
            let graph = engine.active_graph();
            assert_eq!(graph.pdc_master_latency as usize, LATENCY);
            let out = play_on(&mut engine, 0, QUANTA);
            // The limiter only delays what is far below its ceiling, up to rounding.
            let error = out[LATENCY..]
                .iter()
                .zip(&reference)
                .fold(0.0f32, |max, (a, b)| max.max((a - b).abs()));
            assert!(error < 1e-5, "{tracks:?}, pre {pre_fader}: {error}");
        }
    }
}

#[test]
fn an_armed_track_does_not_wait_for_a_late_key() {
    let mut song = song(false);
    let limiter = plugin(KICK, "A", URI_BUILTIN_LIMITER, None);
    song.plugins.insert(id(30), limiter);
    let options = CompileOptions {
        low_latency_armed_track: Some(id(BASS)),
    };
    let (mut engine, _) = engine_for(&song, options);
    assert_eq!(engine.active_graph().pdc_master_latency, 0);
    assert!(ducked(&play_on(&mut engine, 0, QUANTA)));
}

#[test]
fn mute_silences_a_post_fader_key_only() {
    for pre_fader in [false, true] {
        let heard = play(&song(pre_fader));
        let mut song = song(pre_fader);
        let kick = song.tracks.get_mut(&id(KICK)).unwrap();
        kick.mute = true;
        kick.output_track_id = Some(id(MASTER));
        let muted = play(&song);
        assert_eq!(ducked(&muted), pre_fader);
        if pre_fader {
            assert_eq!(muted, heard, "the kick itself is not heard");
        }
    }
}

#[test]
fn solo_keeps_the_key() {
    for pre_fader in [false, true] {
        let heard = play(&song(pre_fader));
        let mut song = song(pre_fader);
        song.tracks.get_mut(&id(KICK)).unwrap().output_track_id = Some(id(MASTER));
        song.tracks.get_mut(&id(BASS)).unwrap().solo = true;
        assert_eq!(play(&song), heard, "pre {pre_fader}");
    }
}

#[test]
fn a_muted_drum_machine_still_plays_for_a_pre_fader_key() {
    for (pre_fader, mute, solo) in [
        (true, true, false),
        (false, true, false),
        (false, false, true),
    ] {
        let mut song = song(pre_fader);
        song.clips.remove(&id(20));
        let kick = song.tracks.get_mut(&id(KICK)).unwrap();
        (kick.kind, kick.mute) = (TrackKind::Midi, mute);
        kick.gain_db = fin(12.0);
        song.tracks.get_mut(&id(BASS)).unwrap().solo = solo;
        let drums = plugin(KICK, "A", URI_BUILTIN_DRUMS, None);
        song.plugins.insert(id(30), drums);
        song.plugin_params
            .insert((id(COMP), comp_params::THRESHOLD_DB), fin(-50.0));
        song.clips.insert(
            id(22),
            Clip {
                track_id: id(KICK),
                name: String::new(),
                start: TimelinePos::Ticks(0),
                mute: false,
                kind: ClipKind::Midi {
                    length_ticks: 3_840,
                    offset_ticks: 0,
                },
                deleted: false,
            },
        );
        song.notes.insert(
            id(40),
            Note {
                clip_id: id(22),
                start_tick: 240,
                length_ticks: 120,
                pitch: 36,
                velocity: 127,
                deleted: false,
            },
        );
        let out = play(&song);
        let quietest = out[6_000..12_000].chunks(480).map(peak).fold(1.0, f32::min);
        assert_eq!(quietest < 0.05, pre_fader || solo, "{quietest}");
    }
}

#[test]
fn a_loop_or_a_missing_source_falls_back_to_the_own_signal() {
    let mut plain = song(false);
    plain.plugins.get_mut(&id(COMP)).unwrap().sidechain_track_id = None;
    let expected = play(&plain);
    let missing = CompileDiagnostic::InvalidRouteTarget(EdgeId::Sidechain(id(COMP)));
    let looped = CompileDiagnostic::CycleSuppressed(EdgeId::Sidechain(id(COMP)));

    let mut deleted = song(true);
    deleted.tracks.get_mut(&id(KICK)).unwrap().deleted = true;
    let of = |source: u8| {
        let mut song = song(true);
        song.plugins.get_mut(&id(COMP)).unwrap().sidechain_track_id = Some(id(source));
        song
    };
    for (song, diagnostic) in [
        (deleted, &missing),
        (of(99), &missing),
        (of(BASS), &looped),
        (of(MASTER), &looped),
    ] {
        let (mut engine, diagnostics) = engine_for(&song, CompileOptions::default());
        assert_eq!(diagnostics.as_slice(), std::slice::from_ref(diagnostic));
        assert_eq!(play_on(&mut engine, 0, QUANTA), expected);
    }

    // Two tracks that key each other: the plugin with the lower ID wins.
    let mut mutual = song(false);
    let back = plugin(KICK, "A", URI_BUILTIN_COMP, Some((BASS, false)));
    mutual.plugins.insert(id(COMP + 1), back);
    let (mut engine, diagnostics) = engine_for(&mutual, CompileOptions::default());
    let back = EdgeId::Sidechain(id(COMP + 1));
    assert_eq!(diagnostics, [CompileDiagnostic::CycleSuppressed(back)]);
    // The kick, now under its own compressor, still ducks the bass.
    assert!(peak(&play_on(&mut engine, 0, QUANTA)[AFTER]) < 0.08);

    // A bypassed plugin asks for nothing.
    mutual.plugins.get_mut(&id(COMP + 1)).unwrap().bypass = true;
    assert!(engine_for(&mutual, CompileOptions::default()).1.is_empty());
}

#[test]
fn changing_the_source_while_playing_does_not_click() {
    let mut with = song(false);
    // So that the attack itself is no step.
    with.plugin_params
        .insert((id(COMP), comp_params::ATTACK_MS), fin(20.0));
    let mut without = with.clone();
    without
        .plugins
        .get_mut(&id(COMP))
        .unwrap()
        .sidechain_track_id = None;
    let (mut engine, _) = engine_for(&with, CompileOptions::default());
    let mut out = play_on(&mut engine, 0, 90);
    for (at, song) in [(90, &without), (180, &with), (270, &without)] {
        compile_into(song, CompileOptions::default(), engine.inactive_graph_mut());
        engine.commit_inactive_graph();
        out.extend(play_on(&mut engine, at, 90));
    }
    // The bass at 0.1 makes steps of 0.0029.
    let step = out
        .windows(2)
        .fold(0.0f32, |max, w| max.max((w[1] - w[0]).abs()));
    assert!(step < 0.0032, "{step}");
}

fn sine_block(hz: f64, level: f32, q: usize) -> [f32; Q] {
    std::array::from_fn(|i| level * (2.0 * PI * hz * (q * Q + i) as f64 / 48_000.0).sin() as f32)
}

/// Settled gain of a node on a steady input, with a steady key.
fn gain(node: &mut dyn DspNode, key_hz: f64) -> f32 {
    let mut last = 0.0;
    for q in 0..400 {
        let key = sine_block(key_hz, 0.5, q);
        let (mut left, mut right) = ([0.1; Q], [0.1; Q]);
        node.process_stereo_sidechain(&mut left, &mut right, &key, &key);
        last = left[Q - 1] / 0.1;
    }
    last
}

#[test]
fn the_detector_filters_choose_what_the_detector_hears() {
    let comp = |params: &[(u32, f32)]| {
        let mut node = CompNode::new();
        node.set_param_immediate(comp_params::RELEASE_MS, 1_000.0);
        for &(param, value) in params {
            node.set_param_immediate(param, value);
        }
        node
    };
    let low_cut = &[(comp_params::SC_HPF_HZ, 400.0)];
    let high_cut = &[(comp_params::SC_LPF_HZ, 400.0)];
    assert!(gain(&mut comp(&[]), 50.0) < 0.5);
    assert!(gain(&mut comp(low_cut), 50.0) > 0.99);
    assert!(gain(&mut comp(low_cut), 4_000.0) < 0.5);
    assert!(gain(&mut comp(high_cut), 50.0) < 0.5);
    assert!(gain(&mut comp(high_cut), 4_000.0) > 0.99);

    let mut gate = GateNode::new();
    gate.set_param_immediate(gate_params::THRESHOLD_DB, -20.0);
    assert_eq!(gain(&mut gate, 50.0), 1.0);
    gate.set_param_immediate(gate_params::SC_HPF_HZ, 1_000.0);
    assert!(gain(&mut gate, 50.0) < 0.01);
}

#[test]
fn a_detector_filter_works_on_the_own_signal_and_survives_a_bad_key() {
    let mut node = CompNode::new();
    node.set_param_immediate(comp_params::SC_HPF_HZ, 2_000.0);
    node.set_param_immediate(comp_params::SC_LPF_HZ, 200.0);
    for q in 0..50 {
        let bad = [if q == 10 { f32::NAN } else { f32::INFINITY }; Q];
        let (mut left, mut right) = (sine_block(50.0, 0.5, q), [0.0; Q]);
        node.process_stereo_sidechain(&mut left, &mut right, &bad, &bad);
        assert!(left.iter().all(|s| s.is_finite()));
    }
    node.set_param(comp_params::SC_LPF_HZ, 20_000.0);
    for q in 0..400 {
        let dry = sine_block(50.0, 0.5, q);
        let (mut left, mut right) = (dry, dry);
        node.process_stereo(&mut left, &mut right);
        if q > 300 {
            assert!((peak(&left) - peak(&dry)).abs() < 0.001, "the bass passes");
        }
    }
}
