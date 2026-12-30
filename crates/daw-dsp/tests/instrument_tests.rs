//! Notes and built-in instruments (ADR 0009 §2.2, §2.3).

use daw_dsp::{AudioEngine, EngineConfig, QuantumTransport, SilenceVoiceSource};
use daw_graph::{CompileOptions, CompiledGraph, compile_into};
use daw_model::limits::{
    CANONICAL_SAMPLE_RATE_HZ, MAX_INSTRUMENT_VOICES, RENDER_QUANTUM_SAMPLES as Q,
};
use daw_model::plugins::{
    URI_BUILTIN_ARP, URI_BUILTIN_CHORD, URI_BUILTIN_DRUMS, URI_BUILTIN_NOTE_LENGTH,
    URI_BUILTIN_SAMPLER, URI_BUILTIN_SCALE, URI_BUILTIN_SYNTH, URI_BUILTIN_VELOCITY, arp_params,
    chord_params, drum_pad, find_builtin, scale_mode, scale_params, sync_note, synth_engine,
    synth_params, synth_voice_mode,
};
use daw_model::{
    AutomationCurve, AutomationPoint, AutomationTarget, Clip, ClipKind, EntityId, FiniteF32, Note,
    PluginInstance, Rank, SongMeta, SongState, TimelinePos, Track, TrackKind,
};
use std::collections::BTreeMap;

/// Samples per tick at 120 BPM.
const TICK: usize = 25;
const MASTER: EntityId = EntityId([1; 16]);

fn id(group: u8, n: u32) -> EntityId {
    let mut b = [0u8; 16];
    b[0] = group;
    b[12..].copy_from_slice(&n.to_be_bytes());
    EntityId(b)
}

fn track(kind: TrackKind, rank: &str) -> Track {
    Track {
        name: "T".into(),
        kind,
        rank: Rank::new(rank).unwrap(),
        color_rgb: 0,
        gain_db: FiniteF32::ZERO,
        pan: FiniteF32::ZERO,
        mute: false,
        solo: false,
        output_track_id: (kind != TrackKind::Master).then_some(MASTER),
        deleted: false,
        groove_mode: daw_model::GrooveMode::Inherit,
    }
}

/// One MIDI track per instrument URI, each with one long clip from tick 0.
fn song(instruments: &[&str]) -> SongState {
    let mut song = SongState {
        meta: SongMeta {
            title: "Notes".into(),
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            ppq: 960,
            time_sig_num: 4,
            time_sig_den: 4,
            master_track_id: MASTER,
            default_groove_id: None,
            groove_amount_bp: 10_000,
        },
        tempo_events: BTreeMap::new(),
        tracks: BTreeMap::from([(MASTER, track(TrackKind::Master, "V"))]),
        audio_assets: BTreeMap::new(),
        clips: BTreeMap::new(),
        plugins: BTreeMap::new(),
        plugin_params: BTreeMap::new(),
        pad_samples: BTreeMap::new(),
        markers: BTreeMap::new(),
        grooves: BTreeMap::new(),
        automation_points: BTreeMap::new(),
        routes: BTreeMap::new(),
        notes: BTreeMap::new(),
    };
    for (i, uri) in instruments.iter().enumerate() {
        let i = i as u32;
        song.tracks.insert(id(2, i), track(TrackKind::Midi, "A"));
        song.plugins.insert(
            id(3, i),
            PluginInstance {
                track_id: id(2, i),
                slot_rank: Rank::first(),
                plugin_uri: (*uri).into(),
                bypass: false,
                deleted: false,
                sidechain_track_id: None,
                sidechain_pre_fader: false,
            },
        );
        song.clips.insert(
            id(4, i),
            Clip {
                track_id: id(2, i),
                name: "C".into(),
                start: TimelinePos::Ticks(0),
                mute: false,
                kind: ClipKind::Midi {
                    length_ticks: 960 * 400,
                    offset_ticks: 0,
                },
                deleted: false,
            },
        );
    }
    song
}

fn note(song: &mut SongState, n: u32, clip: u32, start: u32, length: u32, pitch: u8) {
    song.notes.insert(
        id(5, n),
        Note {
            clip_id: id(4, clip),
            start_tick: start,
            length_ticks: length,
            pitch,
            velocity: 127,
            deleted: false,
        },
    );
}

fn set(song: &mut SongState, instrument: u32, param: u32, value: f32) {
    song.plugin_params
        .insert((id(3, instrument), param), FiniteF32::new(value).unwrap());
}

struct Player {
    engine: Box<AudioEngine>,
    at: i64,
    transport: QuantumTransport,
    left: Vec<f32>,
    right: Vec<f32>,
}

fn compiled(song: &SongState) -> Vec<u8> {
    let mut graph = CompiledGraph::new_boxed();
    let _ = compile_into(song, CompileOptions::default(), &mut graph);
    let mut bytes = vec![0; daw_graph::encoded_size(&graph)];
    daw_graph::encode_graph_into(&graph, &mut bytes).unwrap();
    bytes
}

impl Player {
    fn new(song: &SongState) -> Self {
        let mut player = Self {
            engine: AudioEngine::new(EngineConfig::default()),
            at: 0,
            transport: QuantumTransport {
                is_playing: true,
                ..QuantumTransport::default()
            },
            left: Vec::new(),
            right: Vec::new(),
        };
        player.swap(song);
        player
    }

    fn swap(&mut self, song: &SongState) {
        let bytes = compiled(song);
        self.engine.decode_graph_into_inactive(&bytes, 1).unwrap();
        self.engine.commit_inactive_graph();
    }

    fn play(&mut self, quanta: usize) -> &mut Self {
        let silence = [0.0f32; Q];
        for _ in 0..quanta {
            let (mut l, mut r) = ([0.0f32; Q], [0.0f32; Q]);
            self.transport.transport_sample = self.at;
            self.engine.process_quantum(
                self.transport,
                &[&silence, &silence],
                &SilenceVoiceSource,
                &mut [&mut l, &mut r],
            );
            self.left.extend(l);
            self.right.extend(r);
            if self.transport.is_playing {
                self.at += Q as i64;
                let t = &self.transport;
                if t.loop_enabled && self.at >= t.loop_end as i64 {
                    self.at = t.loop_start as i64 + self.at - t.loop_end as i64;
                }
            }
        }
        assert_eq!(self.engine.nan_guard_faults(), 0);
        self
    }
}

fn peak(samples: &[f32]) -> f32 {
    samples.iter().fold(0.0, |m, x| m.max(x.abs()))
}

fn largest_step(samples: &[f32]) -> f32 {
    samples
        .windows(2)
        .fold(0.0, |m, w| m.max((w[1] - w[0]).abs()))
}

/// Energy at one frequency.
fn energy_at(samples: &[f32], hz: f32) -> f64 {
    let step = std::f64::consts::TAU * f64::from(hz) / 48_000.0;
    let (mut re, mut im) = (0.0, 0.0);
    for (i, x) in samples.iter().enumerate() {
        re += f64::from(*x) * (step * i as f64).cos();
        im += f64::from(*x) * (step * i as f64).sin();
    }
    (re * re + im * im) / samples.len() as f64
}

#[test]
fn notes_start_on_their_sample() {
    for uri in [URI_BUILTIN_SYNTH, URI_BUILTIN_DRUMS] {
        // Tick 37 is sample 925, which is 29 samples into a quantum.
        let mut song = song(&[uri]);
        set(&mut song, 0, synth_params::ATTACK_MS, 1.0);
        note(&mut song, 0, 0, 37, 960, drum_pad::SNARE);
        let mut player = Player::new(&song);
        let left = &player.play(20).left;
        assert_eq!(peak(&left[..37 * TICK]), 0.0, "{uri}");
        assert!(peak(&left[37 * TICK..][..8]) > 0.0, "{uri}");
    }
}

#[test]
fn every_engine_plays_in_tune_and_at_a_usable_level() {
    for engine in 0..4 {
        for pitch in [45u8, 69, 93, 117] {
            let hz = 440.0 * 2f32.powf((f32::from(pitch) - 69.0) / 12.0);
            let mut song = song(&[URI_BUILTIN_SYNTH]);
            set(&mut song, 0, synth_params::ENGINE, engine as f32);
            // Everything but the pitch neutral.
            for (param, value) in [
                (synth_params::HARMONICS_PCT, [50.0, 23.0, 50.0, 0.0][engine]),
                (synth_params::TIMBRE_PCT, 20.0),
                (synth_params::CUTOFF_HZ, 18_000.0),
                (synth_params::SUSTAIN_PCT, 100.0),
            ] {
                set(&mut song, 0, param, value);
            }
            note(&mut song, 0, 0, 0, 3840, pitch);
            let mut player = Player::new(&song);
            let left = &player.play(300).left[4800..];
            let level = peak(left);
            println!("engine {engine} pitch {pitch}: peak {level:.3}");
            assert!((0.03..1.0).contains(&level), "{engine} {pitch} {level}");
            let on = energy_at(left, hz);
            for cents in [-60.0f32, 60.0] {
                let off = energy_at(left, hz * 2f32.powf(cents / 1200.0));
                assert!(on > 4.0 * off, "engine {engine} pitch {pitch}: {on} {off}");
            }
        }
    }
}

#[test]
fn every_pad_sounds_and_ends() {
    for pitch in drum_pad::FIRST_PITCH..drum_pad::FIRST_PITCH + drum_pad::COUNT as u8 {
        let mut song = song(&[URI_BUILTIN_DRUMS]);
        note(&mut song, 0, 0, 0, 10, pitch);
        let mut player = Player::new(&song);
        player.play(40);
        assert_eq!(player.engine.active_instrument_voices(), 1, "{pitch}");
        let mut quanta = 40;
        while player.engine.active_instrument_voices() > 0 {
            player.play(1);
            quanta += 1;
            assert!(quanta < 375 * 12, "pad {pitch} never ends");
        }
        let level = peak(&player.left).max(peak(&player.right));
        println!(
            "pad {pitch}: peak {level:.3}, {:.2} s",
            quanta as f32 / 375.0
        );
        assert!((0.1..1.2).contains(&level), "pad {pitch}: {level}");
        player.left.clear();
        assert_eq!(peak(&player.play(20).left), 0.0);
    }
}

#[test]
fn closed_hat_chokes_the_open_hat() {
    let mut song = song(&[URI_BUILTIN_DRUMS]);
    note(&mut song, 0, 0, 0, 10, drum_pad::HAT_OPEN);
    let open = peak(&Player::new(&song).play(80).left[7000..]);
    note(&mut song, 1, 0, 200, 10, drum_pad::HAT_PEDAL);
    let mut player = Player::new(&song);
    player.play(80);
    // Only the pedal hat is left after 100 ms.
    note(&mut song, 0, 0, 200, 10, drum_pad::HAT_PEDAL);
    song.notes.remove(&id(5, 1));
    let pedal = peak(&Player::new(&song).play(80).left[7000..]);
    let choked = peak(&player.left[7000..]);
    assert!(open > 0.01, "{open}");
    assert!((choked - pedal).abs() < 0.1 * open, "{choked} {pedal}");
}

#[test]
fn stop_seek_and_edits_release_without_a_click() {
    let mut base = song(&[URI_BUILTIN_SYNTH]);
    // A pure tone, so a click would stand out.
    for (param, value) in [
        (synth_params::ENGINE, 1.0),
        (synth_params::TIMBRE_PCT, 0.0),
        (synth_params::RELEASE_MS, 50.0),
    ] {
        set(&mut base, 0, param, value);
    }
    note(&mut base, 0, 0, 0, 9600, 60);

    type Act = fn(&mut Player, &SongState);
    let cases: [(&str, Act); 6] = [
        ("stop", |p, _| p.transport.is_playing = false),
        ("seek", |p, _| p.at = 48_000 * 100),
        ("delete", |p, song| {
            let mut song = song.clone();
            song.notes.get_mut(&id(5, 0)).unwrap().deleted = true;
            p.swap(&song);
        }),
        ("move", |p, song| {
            let mut song = song.clone();
            song.notes.get_mut(&id(5, 0)).unwrap().start_tick = 5000;
            p.swap(&song);
        }),
        ("mute", |p, song| {
            let mut song = song.clone();
            song.tracks.get_mut(&id(2, 0)).unwrap().mute = true;
            p.swap(&song);
        }),
        ("shorten", |p, song| {
            let mut song = song.clone();
            song.notes.get_mut(&id(5, 0)).unwrap().length_ticks = 100;
            p.swap(&song);
        }),
    ];
    for (name, act) in cases {
        let mut player = Player::new(&base);
        player.play(100);
        assert_eq!(player.engine.held_note_count(), 1);
        let steady = largest_step(&player.left[6000..]);
        act(&mut player, &base);
        player.play(1);
        assert_eq!(player.engine.held_note_count(), 0, "{name}");
        player.play(100);
        assert_eq!(player.engine.active_instrument_voices(), 0, "{name}");
        let after = largest_step(&player.left[6000..]);
        assert!(after < 1.5 * steady, "{name}: {after} vs {steady}");
    }

    // Unrelated edits and a new length do not interrupt the note.
    let mut player = Player::new(&base);
    player.play(100);
    base.notes.get_mut(&id(5, 0)).unwrap().length_ticks = 4000;
    note(&mut base, 1, 0, 9000, 10, 72);
    player.swap(&base);
    player.play(100);
    assert_eq!(player.engine.held_note_count(), 1);
    assert_eq!(player.engine.active_instrument_voices(), 1);
    player.play(4000 * TICK / Q - 200 + 1);
    assert_eq!(player.engine.held_note_count(), 0);
}

#[test]
fn a_held_note_goes_on_while_a_groove_moves_it() {
    let mut song = song(&[URI_BUILTIN_SYNTH]);
    note(&mut song, 0, 0, 480, 9600, 60);
    let mut player = Player::new(&song);
    player.play(150); // 19,200 samples: tick 768
    // Earlier, later, and back, as when a knob is turned.
    for start in [440, 500, 520, 400, 480] {
        song.notes.get_mut(&id(5, 0)).unwrap().start_tick = start;
        player.swap(&song);
        player.play(2);
        assert_eq!(player.engine.held_note_count(), 1, "{start}");
        assert_eq!(player.engine.active_instrument_voices(), 1, "{start}");
    }
    // A deleted note ends, even if another of its pitch sounds.
    note(&mut song, 1, 0, 1_000, 9600, 60);
    player.swap(&song);
    player.play(60);
    assert_eq!(player.engine.held_note_count(), 2);
    song.notes.get_mut(&id(5, 0)).unwrap().deleted = true;
    player.swap(&song);
    player.play(1);
    assert_eq!(player.engine.held_note_count(), 1);
    // Moved past the playhead: it ends, and starts again when it is due.
    song.notes.get_mut(&id(5, 1)).unwrap().start_tick = 1_400;
    player.swap(&song);
    player.play(1);
    assert_eq!(player.engine.held_note_count(), 0);
    player.play(100);
    assert_eq!(player.engine.held_note_count(), 1);
    player.play(9600 * TICK / Q);
    assert_eq!(player.engine.held_note_count(), 0);
}

#[test]
fn a_looped_note_restarts_at_each_wrap() {
    let mut song = song(&[URI_BUILTIN_SYNTH]);
    note(&mut song, 0, 0, 0, 9600, 60);
    let mut player = Player::new(&song);
    player.transport.loop_enabled = true;
    player.transport.loop_end = 10_000; // not a multiple of the quantum
    for _ in 0..50 {
        player.play(20);
        assert_eq!(player.engine.held_note_count(), 1);
        assert!(player.engine.active_instrument_voices() <= 3);
    }
    // Seeking into a note stays silent.
    let mut player = Player::new(&song);
    player.at = 5_000;
    assert_eq!(peak(&player.play(50).left), 0.0);
}

#[test]
fn voices_are_capped_and_stolen_the_same_way_every_time() {
    let mut song = song(&[URI_BUILTIN_SYNTH; 6]);
    for i in 0..600u32 {
        note(&mut song, i, i % 6, i * 7, 4000, 30 + (i % 70) as u8);
    }
    let render = || {
        let mut player = Player::new(&song);
        let mut most = 0;
        for _ in 0..1200 {
            player.play(1);
            most = most.max(player.engine.active_instrument_voices());
            assert!(player.engine.held_note_count() <= MAX_INSTRUMENT_VOICES);
        }
        assert_eq!(most, MAX_INSTRUMENT_VOICES);
        (player.left, player.right)
    };
    assert_eq!(render(), render());
}

#[test]
fn bypassing_an_instrument_ends_its_voices() {
    let mut song = song(&[URI_BUILTIN_SYNTH]);
    note(&mut song, 0, 0, 0, 9600, 60);
    let mut player = Player::new(&song);
    player.play(50);
    assert_eq!(player.engine.active_instrument_voices(), 1);
    song.plugins.get_mut(&id(3, 0)).unwrap().bypass = true;
    player.swap(&song);
    player.play(1);
    assert_eq!(player.engine.active_instrument_voices(), 0);
    // The old voice does not come back with the instrument.
    song.plugins.get_mut(&id(3, 0)).unwrap().bypass = false;
    player.swap(&song);
    player.left.clear();
    assert_eq!(peak(&player.play(50).left), 0.0);
}

#[test]
fn live_notes_play_while_stopped_and_follow_only_their_key() {
    let mut s = song(&[URI_BUILTIN_SYNTH, URI_BUILTIN_DRUMS]);
    set(&mut s, 0, synth_params::SUSTAIN_PCT, 100.0);
    set(&mut s, 0, synth_params::RELEASE_MS, 20.0);
    let mut player = Player::new(&s);
    player.transport.is_playing = false;
    player.play(4);
    let level = |player: &mut Player, quanta: usize| {
        player.left.clear();
        peak(&player.play(quanta).left)
    };
    assert_eq!(level(&mut player, 4), 0.0);

    player.engine.live_note(id(2, 0), 60, 100);
    assert!(level(&mut player, 40) > 0.02);
    // Play, a loop wrap, an edit and Stop: the key is still down.
    player.transport.loop_enabled = true;
    player.transport.loop_end = 3_000;
    player.transport.is_playing = true;
    player.play(60);
    note(&mut s, 1, 0, 0, 100, 40);
    player.swap(&s);
    player.play(20);
    player.transport.is_playing = false;
    player.play(4);
    assert_eq!(player.engine.held_note_count(), 1);
    assert!(level(&mut player, 40) > 0.02);

    // Another key and another track do not release it; the same key again restarts it.
    player.engine.live_note(id(2, 0), 61, 0);
    player.engine.live_note(id(2, 1), 60, 0);
    player.engine.live_note(id(2, 0), 60, 100);
    assert_eq!(player.engine.held_note_count(), 1);
    player.engine.live_note(id(2, 0), 60, 0);
    assert_eq!(player.engine.held_note_count(), 0);
    player.play(200);
    assert_eq!(level(&mut player, 10), 0.0);

    // Tracks without an instrument, unknown tracks and impossible pitches do nothing.
    for (track, pitch) in [(MASTER, 60), (id(9, 9), 60), (id(2, 0), 200)] {
        player.engine.live_note(track, pitch, 100);
    }
    assert_eq!(level(&mut player, 10), 0.0);

    // Without its instrument a note ends.
    player.engine.live_note(id(2, 0), 60, 100);
    player.play(2);
    s.plugins.get_mut(&id(3, 0)).unwrap().deleted = true;
    player.swap(&s);
    assert_eq!(player.engine.held_note_count(), 0);
}

#[test]
fn a_tap_shorter_than_a_quantum_is_heard() {
    let mut player = Player::new(&song(&[URI_BUILTIN_SYNTH]));
    player.transport.is_playing = false;
    player.engine.live_note(id(2, 0), 60, 127);
    player.engine.live_note(id(2, 0), 60, 0);
    assert!(peak(&player.play(40).left) > 0.005);
}

const MIDI_EFFECTS: [&str; 5] = [
    URI_BUILTIN_ARP,
    URI_BUILTIN_CHORD,
    URI_BUILTIN_SCALE,
    URI_BUILTIN_VELOCITY,
    URI_BUILTIN_NOTE_LENGTH,
];
/// The instrument track of each MIDI effect in the fuzz test. Their plugins count from 10.
const FX_TRACKS: [u32; 8] = [0, 0, 0, 0, 1, 1, 2, 3];

fn set_random(song: &mut SongState, plugin: u32, random: &mut impl FnMut(u32) -> u32) {
    let descriptor = find_builtin(&song.plugins[&id(3, plugin)].plugin_uri).unwrap();
    let param = &descriptor.params[random(descriptor.params.len() as u32) as usize];
    let value = param.min + random((param.max - param.min) as u32 + 1) as f32;
    set(song, plugin, param.param_id, value);
}

/// Puts a MIDI effect ahead of the instrument of a track.
fn add_midi_effect(song: &mut SongState, plugin: u32, track: u32, rank: &str, uri: &str) {
    let instrument = song.plugins.get_mut(&id(3, track)).unwrap();
    instrument.slot_rank = Rank::new("k").unwrap();
    let mut effect = instrument.clone();
    effect.slot_rank = Rank::new(rank).unwrap();
    effect.plugin_uri = uri.to_string();
    song.plugins.insert(id(3, plugin), effect);
}

/// Random edits, seeks, loops, stops, restarts and live notes. Whatever happens, Stop must end every note.
#[test]
fn no_note_ever_hangs() {
    let seeds = std::env::var("NOTE_FUZZ_SEEDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(40u32);
    for seed in 0..seeds {
        let mut state = u64::from(seed).wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
        let mut random = move |n: u32| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            ((state >> 32) % u64::from(n)) as u32
        };
        let mut s = song(&[
            URI_BUILTIN_SYNTH,
            URI_BUILTIN_DRUMS,
            URI_BUILTIN_SYNTH,
            URI_BUILTIN_SAMPLER,
        ]);
        for i in [0, 2] {
            set(&mut s, i, synth_params::RELEASE_MS, 100.0);
            set(&mut s, i, synth_params::ENGINE, random(6) as f32);
            set(&mut s, i, synth_params::VOICE_MODE, random(3) as f32);
            set(&mut s, i, synth_params::GLIDE_MS, (random(3) * 60) as f32);
            set(
                &mut s,
                i,
                synth_params::SUB_LEVEL_PCT,
                (random(2) * 50) as f32,
            );
        }
        for (n, track) in (10..).zip(FX_TRACKS) {
            let uri = MIDI_EFFECTS[random(5) as usize];
            add_midi_effect(&mut s, n, track, ["A", "B", "C"][random(3) as usize], uri);
            for _ in 0..8 {
                set_random(&mut s, n, &mut random);
            }
        }
        for i in 0..200 {
            let (clip, at) = (random(4), random(8000));
            let (length, pitch) = (1 + random(1500), 30 + random(30) as u8);
            note(&mut s, i, clip, at, length, pitch);
        }
        let mut player = Player::new(&s);
        for _ in 0..400 {
            match random(28) {
                0 => player.at = i64::from(random(200_000)) - 5_000,
                1 => {
                    player.transport.loop_enabled = random(2) == 0;
                    player.transport.loop_start = u64::from(random(20_000));
                    player.transport.loop_end =
                        player.transport.loop_start + u64::from(random(5_000));
                }
                2 => player.transport.is_playing ^= true,
                3 => {
                    let i = random(4);
                    let plugin = s.plugins.get_mut(&id(3, i)).unwrap();
                    plugin.bypass ^= true;
                    player.swap(&s);
                }
                4 => {
                    let i = random(4);
                    let track = s.tracks.get_mut(&id(2, i)).unwrap();
                    track.mute ^= true;
                    player.swap(&s);
                }
                5 => {
                    let i = random(4);
                    let track = s.tracks.get_mut(&id(2, i)).unwrap();
                    track.deleted ^= true;
                    player.swap(&s);
                }
                6..=9 => {
                    let (n, clip, at) = (random(250), random(4), random(8000));
                    let (length, pitch) = (1 + random(1500), 30 + random(30) as u8);
                    note(&mut s, n, clip, at, length, pitch);
                    s.notes.get_mut(&id(5, n)).unwrap().deleted = random(3) == 0;
                    player.swap(&s);
                }
                10 => player.engine.reset_for_seek(player.at.unsigned_abs()),
                15 => {
                    let n = 10 + random(FX_TRACKS.len() as u32);
                    let plugin = s.plugins.get_mut(&id(3, n)).unwrap();
                    plugin.bypass ^= true;
                    player.swap(&s);
                }
                16 => {
                    set_random(&mut s, 10 + random(FX_TRACKS.len() as u32), &mut random);
                    player.swap(&s);
                }
                18 => {
                    // Another order of the chain.
                    let n = 10 + random(FX_TRACKS.len() as u32);
                    let rank = Rank::new(["A", "B", "C"][random(3) as usize]).unwrap();
                    s.plugins.get_mut(&id(3, n)).unwrap().slot_rank = rank;
                    player.swap(&s);
                }
                17 => player.engine.release_live_notes(),
                11..=14 => {
                    let velocity = random(2) as u8 * 100;
                    player
                        .engine
                        .live_note(id(2, random(5)), 30 + random(30) as u8, velocity);
                }
                _ => {}
            }
            player.play(1 + random(6) as usize);
            assert!(player.engine.active_instrument_voices() <= MAX_INSTRUMENT_VOICES);
        }
        player.transport.is_playing = false;
        player.play(1);
        if seed % 16 == 0 {
            // Without a panic: once every key is up and nothing latches, the last note runs out.
            for n in (10..).zip(FX_TRACKS).map(|(n, _)| n) {
                if s.plugins[&id(3, n)].plugin_uri == URI_BUILTIN_ARP {
                    set(&mut s, n, arp_params::LATCH, 0.0);
                }
            }
            player.swap(&s);
            for (track, pitch) in (0..5).flat_map(|t| (30..60).map(move |p| (t, p))) {
                player.engine.live_note(id(2, track), pitch, 0);
            }
            // A bar at twice the length, for each effect in a row.
            player.play(4 * 8 * 188 * 2);
            assert_eq!(player.engine.generated_note_count(), 0, "seed {seed}");
        }
        player.engine.release_live_notes();
        assert_eq!(player.engine.held_note_count(), 0, "seed {seed}");
        player.play(1);
        assert_eq!(player.engine.generated_note_count(), 0, "seed {seed}");
        player.play(375 * 12);
        assert_eq!(
            player.engine.active_instrument_voices(),
            0,
            "seed {seed}: a voice never ended"
        );
        player.left.clear();
        assert_eq!(peak(&player.play(10).left), 0.0, "seed {seed}");
    }
}

/// The five MIDI effects in each of their 120 orders: all play, and all stop.
#[test]
fn midi_effects_chain_in_any_order() {
    let mut rest: Vec<usize> = (0..5).collect();
    let mut orders = Vec::new();
    fn permute(rest: &mut Vec<usize>, k: usize, orders: &mut Vec<Vec<usize>>) {
        if k == rest.len() {
            orders.push(rest.clone());
        }
        for i in k..rest.len() {
            rest.swap(k, i);
            permute(rest, k + 1, orders);
            rest.swap(k, i);
        }
    }
    permute(&mut rest, 0, &mut orders);
    assert_eq!(orders.len(), 120);
    let mut player = Player::new(&song(&[URI_BUILTIN_SYNTH]));
    for order in orders {
        let mut s = song(&[URI_BUILTIN_SYNTH]);
        set(&mut s, 0, synth_params::RELEASE_MS, 10.0);
        for (n, (&effect, rank)) in order.iter().zip(["A", "B", "C", "D", "E"]).enumerate() {
            add_midi_effect(&mut s, 10 + n as u32, 0, rank, MIDI_EFFECTS[effect]);
        }
        note(&mut s, 1, 0, 0, 960, 61);
        player.swap(&s);
        player.engine.reset_for_seek(0);
        player.at = 0;
        player.transport.is_playing = true;
        player.left.clear();
        let mut most = 0;
        for _ in 0..100 {
            player.play(1);
            most = most.max(player.engine.generated_note_count());
        }
        assert!(peak(&player.left) > 0.01, "{order:?}");
        assert!(most > 0, "{order:?}");
        player.transport.is_playing = false;
        player.play(2);
        assert_eq!(player.engine.generated_note_count(), 0, "{order:?}");
    }
}

/// A chain that plays the same notes from any sample, also those of an automated transpose.
#[test]
fn a_midi_effect_takes_automation_at_the_note() {
    let mut s = song(&[URI_BUILTIN_SYNTH]);
    add_midi_effect(&mut s, 10, 0, "A", URI_BUILTIN_SCALE);
    set(&mut s, 10, scale_params::MODE, scale_mode::FILTER as f32);
    // At sample 500 the root moves from C to C sharp, and with it the only pitch that passes.
    for (n, tick, root) in [(1, 0, 0.0), (2, 20, 1.0)] {
        s.automation_points.insert(
            id(6, n),
            AutomationPoint {
                target: AutomationTarget::PluginParam {
                    plugin_id: id(3, 10),
                    param_id: scale_params::ROOT,
                },
                tick,
                value: FiniteF32::new(root).unwrap(),
                curve: AutomationCurve::Step,
                deleted: false,
            },
        );
    }
    note(&mut s, 1, 0, 20, 960, 61);
    for from in [0, 60, 120, 499, 500] {
        let mut player = Player::new(&s);
        player.at = from;
        player.play(100);
        assert!(peak(&player.left) > 0.01, "from {from}");
    }
    // D is in C major, and not in C sharp major.
    note(&mut s, 1, 0, 20, 960, 62);
    for from in [0, 60, 120, 499, 500] {
        let mut player = Player::new(&s);
        player.at = from;
        player.play(100);
        assert_eq!(peak(&player.left), 0.0, "from {from}");
    }
}

/// A chord of the song that a held key joins on one pitch: Stop takes the song's note only.
#[test]
fn a_held_key_keeps_its_pitch_when_the_song_stops() {
    let mut s = song(&[URI_BUILTIN_SYNTH]);
    add_midi_effect(&mut s, 10, 0, "A", URI_BUILTIN_CHORD);
    add_midi_effect(&mut s, 11, 0, "B", URI_BUILTIN_SCALE);
    set(&mut s, 10, chord_params::STRUM_MS, 5.0);
    note(&mut s, 1, 0, 0, 9_600, 60);
    let mut player = Player::new(&s);
    player.play(10);
    player.engine.live_note(id(2, 0), 61, 100);
    player.play(10);
    assert_eq!(player.engine.generated_note_count(), 6);
    player.transport.is_playing = false;
    player.play(2);
    assert_eq!(player.engine.generated_note_count(), 3);
    player.engine.live_note(id(2, 0), 61, 0);
    player.play(2);
    assert_eq!(player.engine.generated_note_count(), 0);
}

/// An edit elsewhere in the song: the effects of a track go on, and forget no note.
#[test]
fn an_edit_leaves_the_notes_of_midi_effects_alone() {
    for uri in MIDI_EFFECTS {
        let mut s = song(&[URI_BUILTIN_SYNTH]);
        add_midi_effect(&mut s, 10, 0, "A", uri);
        note(&mut s, 1, 0, 0, 480, 60);
        let mut player = Player::new(&s);
        // A quarter of a 1/16, so that also the arpeggiator has a note on.
        player.play(12);
        let sounding = player.engine.generated_note_count();
        assert!(sounding > 0, "{uri}");
        note(&mut s, 2, 0, 50_000, 480, 60);
        player.swap(&s);
        player.play(1);
        assert_eq!(player.engine.generated_note_count(), sounding, "{uri}");
        // Without a Stop, every note comes to its end.
        player.play(200);
        assert_eq!(player.engine.generated_note_count(), 0, "{uri}");
    }
}

/// Synth v2 features: Noise, Supersaw, Sub-Osc, Mono/Legato+Glide, LFO (free & synced), Pitch Env.
#[test]
fn synth_v2_noise_and_supersaw_engines() {
    // 1. Supersaw plays in tune across octaves and spreads stereo width.
    for pitch in [45u8, 69, 93] {
        let hz = 440.0 * 2f32.powf((f32::from(pitch) - 69.0) / 12.0);
        let mut s = song(&[URI_BUILTIN_SYNTH]);
        set(
            &mut s,
            0,
            synth_params::ENGINE,
            synth_engine::SUPERSAW as f32,
        );
        set(&mut s, 0, synth_params::HARMONICS_PCT, 20.0);
        set(&mut s, 0, synth_params::TIMBRE_PCT, 60.0);
        set(&mut s, 0, synth_params::MORPH_PCT, 50.0);
        set(&mut s, 0, synth_params::CUTOFF_HZ, 18_000.0);
        set(&mut s, 0, synth_params::SUSTAIN_PCT, 100.0);
        set(&mut s, 0, synth_params::SPREAD_PCT, 0.0);
        note(&mut s, 0, 0, 0, 3840, pitch);
        let mut player = Player::new(&s);
        player.play(300);
        let left = &player.left[4800..];
        let right = &player.right[4800..];
        let level = peak(left);
        assert!((0.03..1.0).contains(&level), "supersaw {pitch}: {level}");
        let on = energy_at(left, hz);
        for cents in [-120.0f32, 120.0] {
            let off = energy_at(left, hz * 2f32.powf(cents / 1200.0));
            assert!(on > 2.5 * off, "supersaw {pitch}: {on} vs {off}");
        }
        // Stereo detuned stack produces distinct L/R channels even with spread = 0.
        let diff: f32 = left
            .iter()
            .zip(right)
            .map(|(l, r)| (l - r).abs())
            .fold(0.0, f32::max);
        assert!(diff > 0.01, "supersaw should be stereo: {diff}");
    }

    // 2. Noise is deterministic, tilts spectrum with Harmonics, and decorrelates stereo with Morph.
    let render_noise = |harm: f32, timbre: f32, morph: f32| {
        let mut s = song(&[URI_BUILTIN_SYNTH]);
        set(&mut s, 0, synth_params::ENGINE, synth_engine::NOISE as f32);
        set(&mut s, 0, synth_params::HARMONICS_PCT, harm);
        set(&mut s, 0, synth_params::TIMBRE_PCT, timbre);
        set(&mut s, 0, synth_params::MORPH_PCT, morph);
        set(&mut s, 0, synth_params::CUTOFF_HZ, 18_000.0);
        set(&mut s, 0, synth_params::SUSTAIN_PCT, 100.0);
        set(&mut s, 0, synth_params::SPREAD_PCT, 0.0);
        note(&mut s, 0, 0, 0, 1920, 60);
        let mut p = Player::new(&s);
        p.play(200);
        (p.left, p.right)
    };
    let (wl1, wr1) = render_noise(0.0, 0.0, 0.0);
    let (wl2, wr2) = render_noise(0.0, 0.0, 0.0);
    assert_eq!(wl1, wl2, "noise must be bit-exact deterministic");
    assert_eq!(wr1, wr2);
    // Morph = 0% is mono (L == R).
    let mono_diff: f32 = wl1
        .iter()
        .zip(&wr1)
        .map(|(l, r)| (l - r).abs())
        .fold(0.0, f32::max);
    assert!(mono_diff < 1e-6, "morph 0% should be mono: {mono_diff}");

    // Morph = 100% is wide stereo (L != R).
    let (sl, sr) = render_noise(0.0, 0.0, 100.0);
    let stereo_diff: f32 = sl
        .iter()
        .zip(&sr)
        .map(|(l, r)| (l - r).abs())
        .fold(0.0, f32::max);
    assert!(
        stereo_diff > 0.05,
        "morph 100% should be wide stereo: {stereo_diff}"
    );

    // Harmonics = 0% (white) has far more high-frequency slope than Harmonics = 100% (brown).
    let (bl, _) = render_noise(100.0, 0.0, 0.0);
    let hf_ratio = |xs: &[f32]| -> f64 {
        let e: f64 = xs.iter().map(|x| f64::from(*x) * f64::from(*x)).sum();
        let d: f64 = xs
            .windows(2)
            .map(|w| {
                let diff = f64::from(w[1] - w[0]);
                diff * diff
            })
            .sum();
        d / e.max(1e-12)
    };
    assert!(
        hf_ratio(&wl1[2000..]) > 4.0 * hf_ratio(&bl[2000..]),
        "white noise must be brighter than brown tilt"
    );
}

#[test]
fn synth_v2_sub_osc_mono_legato_glide_lfo_and_pitch_env() {
    // 1. Sub-Oscillator adds strong -1 octave energy.
    let render_sub = |sub_pct: f32| {
        let mut s = song(&[URI_BUILTIN_SYNTH]);
        set(&mut s, 0, synth_params::ENGINE, synth_engine::FM as f32);
        set(&mut s, 0, synth_params::TIMBRE_PCT, 0.0);
        set(&mut s, 0, synth_params::CUTOFF_HZ, 18_000.0);
        set(&mut s, 0, synth_params::SUSTAIN_PCT, 100.0);
        set(&mut s, 0, synth_params::SUB_LEVEL_PCT, sub_pct);
        note(&mut s, 0, 0, 0, 1920, 69); // A4 = 440 Hz, sub = 220 Hz
        let mut p = Player::new(&s);
        p.play(200);
        energy_at(&p.left[4800..], 220.0)
    };
    assert!(render_sub(100.0) > 50.0 * render_sub(0.0).max(1e-9));

    // 2. Mono & Legato single-voice stack + last-note priority + glide.
    let mut s = song(&[URI_BUILTIN_SYNTH]);
    set(&mut s, 0, synth_params::ENGINE, synth_engine::FM as f32);
    set(&mut s, 0, synth_params::TIMBRE_PCT, 0.0);
    set(&mut s, 0, synth_params::ATTACK_MS, 50.0);
    set(&mut s, 0, synth_params::SUSTAIN_PCT, 100.0);
    set(&mut s, 0, synth_params::RELEASE_MS, 20.0);
    set(
        &mut s,
        0,
        synth_params::VOICE_MODE,
        synth_voice_mode::LEGATO as f32,
    );
    set(&mut s, 0, synth_params::GLIDE_MS, 150.0);
    // Hold A3 (57, 220 Hz) for 2 beats, overlap A4 (69, 440 Hz) in the middle.
    note(&mut s, 0, 0, 0, 1920, 57);
    note(&mut s, 1, 0, 480, 720, 69);
    let mut p = Player::new(&s);
    for _ in 0..450 {
        p.play(1);
        assert!(
            p.engine.active_instrument_voices() <= 1,
            "legato mode must stay monophonic"
        );
    }
    // After note 1 ends (tick 1200 = 30,000 samples) and glides back to A3 (57 = 220 Hz),
    // around sample 42,000..47,000 the still-held note 0 must be sounding strongly at 220 Hz!
    let back_to_low = energy_at(&p.left[40_000..46_000], 220.0);
    let still_high = energy_at(&p.left[40_000..46_000], 440.0);
    assert!(
        back_to_low > 4.0 * still_high,
        "releasing higher overlapping note must glide back to held lower note: {back_to_low} vs {still_high}"
    );
    // Once note 0 ends too, voice releases to silence.
    p.play(200);
    assert_eq!(p.engine.active_instrument_voices(), 0);

    // 3. LFO to cutoff modulates amplitude/brightness periodically, and LFO sync follows tempo.
    let render_lfo = |sync: u32, cutoff_mod: f32| {
        let mut s = song(&[URI_BUILTIN_SYNTH]);
        set(&mut s, 0, synth_params::ENGINE, synth_engine::ANALOG as f32);
        set(&mut s, 0, synth_params::CUTOFF_HZ, 500.0);
        set(&mut s, 0, synth_params::FILTER_ENV_PCT, 0.0);
        set(&mut s, 0, synth_params::SUSTAIN_PCT, 100.0);
        set(&mut s, 0, synth_params::LFO_RATE_HZ, 4.0);
        set(&mut s, 0, synth_params::LFO_SYNC, sync as f32);
        set(&mut s, 0, synth_params::LFO_TO_CUTOFF_PCT, cutoff_mod);
        note(&mut s, 0, 0, 0, 3840, 48);
        let mut p = Player::new(&s);
        p.play(350);
        p.left
    };
    let static_l = render_lfo(sync_note::FREE, 0.0);
    let mod_l = render_lfo(sync_note::EIGHTH, 80.0);
    let hf_chunks = |xs: &[f32]| -> (f32, f32) {
        let mut lo = f32::MAX;
        let mut hi = 0.0f32;
        for c in xs[4800..36_000].chunks(2400) {
            let r = (c
                .windows(2)
                .map(|w| {
                    let d = w[1] - w[0];
                    d * d
                })
                .sum::<f32>()
                / c.len() as f32)
                .sqrt();
            lo = lo.min(r);
            hi = hi.max(r);
        }
        (lo, hi)
    };
    let (s_lo, s_hi) = hf_chunks(&static_l);
    let (m_lo, m_hi) = hf_chunks(&mod_l);
    assert!(
        (m_hi / m_lo.max(1e-6)) > 4.0 * (s_hi / s_lo.max(1e-6)),
        "LFO cutoff modulation should create large brightness swing: static ({s_lo}..{s_hi}) vs mod ({m_lo}..{m_hi})"
    );

    // 4. Pitch Envelope starts higher and decays onto target pitch.
    let mut s = song(&[URI_BUILTIN_SYNTH]);
    set(&mut s, 0, synth_params::ENGINE, synth_engine::FM as f32);
    set(&mut s, 0, synth_params::TIMBRE_PCT, 0.0);
    set(&mut s, 0, synth_params::ATTACK_MS, 1.0);
    set(&mut s, 0, synth_params::SUSTAIN_PCT, 100.0);
    set(&mut s, 0, synth_params::PITCH_ENV_ST, 12.0);
    set(&mut s, 0, synth_params::PITCH_ENV_MS, 60.0);
    note(&mut s, 0, 0, 0, 1920, 57); // A3 = 220 Hz, starts at A4 = 440 Hz
    let mut p = Player::new(&s);
    p.play(250);
    // Settled tail is strictly at 220 Hz, while initial 25 ms has much less 220 Hz fundamental
    // than a non-pitch-enveloped note.
    let tail_220 = energy_at(&p.left[12_000..24_000], 220.0);
    let tail_440 = energy_at(&p.left[12_000..24_000], 440.0);
    assert!(
        tail_220 > 10.0 * tail_440,
        "pitch env must settle on target pitch"
    );
    let head_higher = energy_at(&p.left[0..1200], 350.0) + energy_at(&p.left[0..1200], 400.0);
    let tail_higher =
        energy_at(&p.left[12_000..13_200], 350.0) + energy_at(&p.left[12_000..13_200], 400.0);
    assert!(
        head_higher > 5.0 * tail_higher,
        "pitch env attack should sweep down from higher pitch: {head_higher} vs {tail_higher}"
    );
}

/// Cost of the worst case: 64 voices. Run with `--release -- --ignored --nocapture`.
/// `VOICE_GRAPH_DIR` also writes the graphs, for `crates/daw-integration-tests/perf_wasm.mjs`.
#[test]
#[ignore = "benchmark"]
fn voice_cost() {
    let report = |name: &str, song: &SongState| {
        if let Ok(dir) = std::env::var("VOICE_GRAPH_DIR") {
            let file = std::path::Path::new(&dir).join(name.replace(' ', "_"));
            std::fs::write(file, compiled(song)).unwrap();
        }
        let mut player = Player::new(song);
        player.play(8);
        let voices = player.engine.active_instrument_voices();
        let start = std::time::Instant::now();
        player.play(1000);
        let us = start.elapsed().as_secs_f64() * 1e3;
        println!("{name}: {us:.0} us per quantum with {voices} voices");
    };
    for engine in 0..4 {
        let mut song = song(&[URI_BUILTIN_SYNTH; 4]);
        for i in 0..4 {
            set(&mut song, i, synth_params::ENGINE, engine as f32);
            for k in 0..16 {
                note(&mut song, i * 16 + k, i, 0, 20_000, 40 + 3 * k as u8);
            }
        }
        report(&format!("synth engine {engine}"), &song);
    }
    let mut song = song(&[URI_BUILTIN_DRUMS; 4]);
    for i in 0..4 {
        for beat in 0..60 {
            for k in 0..16 {
                let n = (i * 60 + beat) * 16 + k;
                note(&mut song, n, i, beat * 100, 10, 36 + k as u8);
            }
        }
    }
    report("drums", &song);
    report("empty", &self::song(&[URI_BUILTIN_DRUMS; 4]));
}
