//! Single-threaded zero-allocation / zero-free real-time gate (ADR 0006 Pillar 3.1).
//!
//! Configured with `harness = false` in `Cargo.toml` so no multi-threaded test runner
//! threads interfere with the global allocator counters.
//!
//! NEVER panics inside `alloc` or `dealloc` — atomically counts events under a
//! `thread_local!` guard and asserts `(alloc_count, dealloc_count) == (0, 0)` after
//! turning the guard off.

use daw_dsp::{AudioEngine, EngineConfig, ParamOverrideTarget, QuantumTransport, VoiceSource};
use daw_graph::{CompileOptions, CompiledClip, CompiledGraph, compile_into, encode_graph_into};
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, RENDER_QUANTUM_SAMPLES};
use daw_model::plugins::{
    URI_BUILTIN_ARP, URI_BUILTIN_CHORD, URI_BUILTIN_COMP, URI_BUILTIN_DELAY, URI_BUILTIN_DRIVE,
    URI_BUILTIN_DRUMS, URI_BUILTIN_EQ4, URI_BUILTIN_FILTER, URI_BUILTIN_GATE, URI_BUILTIN_LIMITER,
    URI_BUILTIN_MOD, URI_BUILTIN_NOTE_LENGTH, URI_BUILTIN_REVERB, URI_BUILTIN_SAMPLER,
    URI_BUILTIN_SCALE, URI_BUILTIN_SPECTRUM, URI_BUILTIN_SYNTH, URI_BUILTIN_TAPE,
    URI_BUILTIN_UTILITY, URI_BUILTIN_VELOCITY, arp_params, chord_params, delay_params,
    drive_params, drum_params, eq4_params, filter_params, mod_params, tape_params, utility_params,
    velocity_params,
};
use daw_model::{
    AssetHash, AudioAsset, AudioCodec, AutomationCurve, AutomationPoint, AutomationTarget, Clip,
    ClipKind, EntityId, FiniteF32, Note, PluginInstance, Rank, Route, SongMeta, SongState,
    TimelinePos, Track, TrackKind,
};
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};

struct CountingAlloc;

static ALLOC_COUNT: AtomicUsize = AtomicUsize::new(0);
static DEALLOC_COUNT: AtomicUsize = AtomicUsize::new(0);

thread_local! {
    static GUARD_ACTIVE: Cell<bool> = const { Cell::new(false) };
}

// SAFETY: Delegates directly to `System` allocator; updates atomic counters without
// allocating, locking, or panicking.
unsafe impl GlobalAlloc for CountingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        GUARD_ACTIVE.with(|active| {
            if active.get() {
                ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            }
        });
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        GUARD_ACTIVE.with(|active| {
            if active.get() {
                DEALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            }
        });
        unsafe { System.dealloc(ptr, layout) }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        GUARD_ACTIVE.with(|active| {
            if active.get() {
                ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            }
        });
        unsafe { System.alloc_zeroed(layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        GUARD_ACTIVE.with(|active| {
            if active.get() {
                ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
                DEALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            }
        });
        unsafe { System.realloc(ptr, layout, new_size) }
    }
}

#[global_allocator]
static GLOBAL: CountingAlloc = CountingAlloc;

fn id(n: u8) -> EntityId {
    let mut b = [0u8; 16];
    b[15] = n;
    EntityId::from_bytes(b)
}

fn note_id(track: u8, k: u8) -> EntityId {
    let mut b = [0u8; 16];
    (b[14], b[15]) = (track + 1, k);
    EntityId::from_bytes(b)
}

fn asset_hash(n: u8) -> AssetHash {
    let mut b = [0u8; 32];
    b[31] = n;
    AssetHash::from_bytes(b)
}

struct ZeroAllocTestVoices {
    samples: [f32; RENDER_QUANTUM_SAMPLES],
}

impl VoiceSource for ZeroAllocTestVoices {
    fn read_clip(
        &self,
        _clip: &CompiledClip,
        _clip_timeline_sample: u64,
        _playback_clock_offset: usize,
        left: &mut [f32],
        right: &mut [f32],
    ) -> bool {
        let n = left.len().min(self.samples.len());
        left[..n].copy_from_slice(&self.samples[..n]);
        right[..n].copy_from_slice(&self.samples[..n]);
        true
    }

    fn read_pack(&self, _pack: usize, _zone: usize, _start: usize, out: &mut [[i16; 2]]) -> bool {
        out.fill([9_000, -9_000]);
        true
    }

    fn read_asset(&self, _: AssetHash, _: u8, _: u64, l: &mut [f32], r: &mut [f32]) -> bool {
        l.fill(0.1);
        r.fill(-0.1);
        true
    }
}

fn build_rich_song(alt_topology: bool) -> (SongState, EntityId, EntityId, EntityId) {
    let master_id = id(1);
    let bus_id = id(2);
    let track1_id = id(3);
    let track2_id = id(4);
    let eq_id = id(10);
    let comp_id = id(11);
    let delay_id = id(12);
    let reverb_id = id(13);
    let route_id = id(20);
    let clip1_id = id(30);
    let hash1 = asset_hash(1);

    let mut tracks = BTreeMap::new();
    tracks.insert(
        master_id,
        Track {
            name: "Master".into(),
            kind: TrackKind::Master,
            rank: Rank::new("V").unwrap(),
            color_rgb: 0x007B_8794,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(0.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: None,
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    tracks.insert(
        bus_id,
        Track {
            name: "FX Bus".into(),
            kind: TrackKind::Bus,
            rank: Rank::new("W").unwrap(),
            color_rgb: 0x0022_88FF,
            gain_db: FiniteF32::new(-1.0).unwrap(),
            pan: FiniteF32::new(0.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    tracks.insert(
        track1_id,
        Track {
            name: "Guitar".into(),
            kind: TrackKind::Audio,
            rank: Rank::new(if alt_topology { "B" } else { "A" }).unwrap(),
            color_rgb: 0x00FF_5522,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(-0.2).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    if alt_topology {
        tracks.insert(
            track2_id,
            Track {
                name: "Extra".into(),
                kind: TrackKind::Audio,
                rank: Rank::new("A").unwrap(),
                color_rgb: 0x0022_FF88,
                gain_db: FiniteF32::new(-3.0).unwrap(),
                pan: FiniteF32::new(0.25).unwrap(),
                mute: false,
                solo: false,
                output_track_id: Some(master_id),
                deleted: false,
                groove_mode: daw_model::GrooveMode::Inherit,
            },
        );
    }

    let mut audio_assets = BTreeMap::new();
    audio_assets.insert(
        hash1,
        AudioAsset {
            hash: hash1,
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            channels: 2,
            total_samples: 48_000 * 60,
            chunk_hashes: vec![hash1; 30],
            peaks_hash: hash1,
            codec: AudioCodec::PcmF32Le,
        },
    );

    let mut clips = BTreeMap::new();
    clips.insert(
        clip1_id,
        Clip {
            track_id: track1_id,
            name: "Loop".into(),
            start: TimelinePos::Samples(0),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: hash1,
                asset_offset_samples: 0,
                length_samples: 48_000 * 60,
                gain_db: FiniteF32::new(-3.0).unwrap(),
                fade_in_samples: 256,
                fade_out_samples: 256,
            },
            deleted: false,
        },
    );

    let mut plugins = BTreeMap::new();
    plugins.insert(
        eq_id,
        PluginInstance {
            track_id: track1_id,
            slot_rank: Rank::new("A").unwrap(),
            plugin_uri: URI_BUILTIN_EQ4.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    plugins.insert(
        comp_id,
        PluginInstance {
            track_id: track1_id,
            slot_rank: Rank::new("B").unwrap(),
            plugin_uri: URI_BUILTIN_COMP.into(),
            bypass: alt_topology,
            deleted: false,
            sidechain_track_id: Some(id(50)),
            sidechain_pre_fader: false,
        },
    );
    plugins.insert(
        delay_id,
        PluginInstance {
            track_id: bus_id,
            slot_rank: Rank::new("A").unwrap(),
            plugin_uri: URI_BUILTIN_DELAY.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    plugins.insert(
        reverb_id,
        PluginInstance {
            track_id: bus_id,
            slot_rank: Rank::new("B").unwrap(),
            plugin_uri: URI_BUILTIN_REVERB.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );

    // The effects of PRD 0016 + standalone Spectrum (PRD 0022), on Master so that they always have
    // a signal. Swaps bypass them, and change the models and modes.
    let fx = [
        (URI_BUILTIN_GATE, "A"),
        (URI_BUILTIN_DRIVE, "B"),
        (URI_BUILTIN_MOD, "C"),
        (URI_BUILTIN_UTILITY, "D"),
        (URI_BUILTIN_LIMITER, "E"),
        (URI_BUILTIN_FILTER, "F"),
        (URI_BUILTIN_TAPE, "G"),
        (URI_BUILTIN_SPECTRUM, "H"),
    ];
    for (n, (uri, rank)) in (80u8..).zip(fx) {
        plugins.insert(
            id(n),
            PluginInstance {
                track_id: master_id,
                slot_rank: Rank::new(rank).unwrap(),
                plugin_uri: uri.into(),
                bypass: alt_topology && n % 2 == 0,
                deleted: false,
                // Swaps turn the gate's sidechain on and off.
                sidechain_track_id: (n == 80 && !alt_topology).then_some(track1_id),
                sidechain_pre_fader: true,
            },
        );
    }

    let mut plugin_params = BTreeMap::new();
    for (n, param_id, value) in [
        (
            81,
            drive_params::MODEL,
            if alt_topology { 3.0 } else { 1.0 },
        ),
        (
            81,
            drive_params::CAB_SIM,
            if alt_topology { 1.0 } else { 0.0 },
        ),
        (81, drive_params::MIX_PCT, 70.0),
        (82, mod_params::SYNC, 2.0),
        (12, delay_params::SYNC, if alt_topology { 1.0 } else { 3.0 }),
        (
            85,
            filter_params::MODE,
            if alt_topology { 2.0 } else { 0.0 },
        ),
        (85, filter_params::ENV_AMOUNT_PCT, 50.0),
        (86, tape_params::NOISE_PCT, 40.0),
        (86, tape_params::MIX_PCT, 80.0),
        (82, mod_params::MODE, if alt_topology { 2.0 } else { 1.0 }),
        (
            83,
            utility_params::MONO_BELOW_HZ,
            if alt_topology { 0.0 } else { 120.0 },
        ),
    ] {
        plugin_params.insert((id(n), param_id), FiniteF32::new(value).unwrap());
    }
    plugin_params.insert(
        (eq_id, eq4_params::HPF_ENABLED),
        FiniteF32::new(1.0).unwrap(),
    );
    plugin_params.insert(
        (eq_id, eq4_params::MID_GAIN_DB),
        FiniteF32::new(3.0).unwrap(),
    );

    let mut routes = BTreeMap::new();
    routes.insert(
        route_id,
        Route {
            src_track_id: track1_id,
            dst_track_id: bus_id,
            gain_db: FiniteF32::new(-6.0).unwrap(),
            pre_fader: false,
            mute: false,
            deleted: false,
        },
    );

    let mut automation_points = BTreeMap::new();
    automation_points.insert(
        id(40),
        AutomationPoint {
            target: AutomationTarget::TrackGain(track1_id),
            tick: 0,
            value: FiniteF32::new(-3.0).unwrap(),
            curve: AutomationCurve::Linear,
            deleted: false,
        },
    );
    automation_points.insert(
        id(41),
        AutomationPoint {
            target: AutomationTarget::TrackGain(track1_id),
            tick: 3840,
            value: FiniteF32::new(1.5).unwrap(),
            curve: AutomationCurve::Linear,
            deleted: false,
        },
    );
    automation_points.insert(
        id(42),
        AutomationPoint {
            target: AutomationTarget::PluginParam {
                plugin_id: eq_id,
                param_id: eq4_params::MID_FREQ_HZ,
            },
            tick: 0,
            value: FiniteF32::new(500.0).unwrap(),
            curve: AutomationCurve::Linear,
            deleted: false,
        },
    );
    automation_points.insert(
        id(43),
        AutomationPoint {
            target: AutomationTarget::PluginParam {
                plugin_id: eq_id,
                param_id: eq4_params::MID_FREQ_HZ,
            },
            tick: 3840,
            value: FiniteF32::new(3000.0).unwrap(),
            curve: AutomationCurve::Linear,
            deleted: false,
        },
    );

    // Instruments: a synth per topology, so swaps also move held notes between instruments.
    let mut notes = BTreeMap::new();
    for (n, uri) in [
        (0u8, URI_BUILTIN_SYNTH),
        (1, URI_BUILTIN_DRUMS),
        (2, URI_BUILTIN_SAMPLER),
        // The acoustic kit, with samples of the user on two pads.
        (3, URI_BUILTIN_DRUMS),
    ] {
        let (track, clip) = (id(50 + n), id(60 + n));
        tracks.insert(
            track,
            Track {
                name: "Notes".into(),
                kind: TrackKind::Midi,
                rank: Rank::new("X").unwrap(),
                color_rgb: 0,
                gain_db: FiniteF32::new(-12.0).unwrap(),
                pan: FiniteF32::new(0.0).unwrap(),
                mute: false,
                solo: false,
                output_track_id: Some(master_id),
                deleted: false,
                groove_mode: daw_model::GrooveMode::Inherit,
            },
        );
        plugins.insert(
            id(70 + n + if alt_topology { 5 } else { 0 }),
            PluginInstance {
                track_id: track,
                slot_rank: Rank::new("k").unwrap(),
                plugin_uri: uri.into(),
                bypass: false,
                deleted: false,
                sidechain_track_id: None,
                sidechain_pre_fader: false,
            },
        );
        clips.insert(
            clip,
            Clip {
                track_id: track,
                name: "Notes".into(),
                start: TimelinePos::Ticks(0),
                mute: false,
                kind: ClipKind::Midi {
                    length_ticks: 1920,
                    offset_ticks: 0,
                },
                deleted: false,
            },
        );
        for k in 0..64u8 {
            notes.insert(
                note_id(n, k),
                Note {
                    clip_id: clip,
                    start_tick: u32::from(k) * 29,
                    length_ticks: 700,
                    pitch: 36 + k % 40,
                    velocity: 100,
                    deleted: false,
                },
            );
        }
    }

    // Arpeggiators ahead of the synth and the piano; swaps bypass one and change the other.
    for (n, track) in [(90u8, id(50)), (91, id(52))] {
        plugins.insert(
            id(n),
            PluginInstance {
                track_id: track,
                slot_rank: Rank::new("A").unwrap(),
                plugin_uri: URI_BUILTIN_ARP.into(),
                bypass: alt_topology && n == 91,
                deleted: false,
                sidechain_track_id: None,
                sidechain_pre_fader: false,
            },
        );
        for (param, value) in [
            (arp_params::STYLE, if alt_topology { 5.0 } else { 6.0 }),
            (arp_params::RATE, 8.0),
            (arp_params::GATE_PCT, 150.0),
            (arp_params::OCTAVES, 3.0),
            (arp_params::LATCH, 1.0),
        ] {
            plugin_params.insert((id(n), param), FiniteF32::new(value).unwrap());
        }
    }

    // The other MIDI effects around the first one, in another order after a swap.
    for (n, (uri, rank, other_rank)) in (92u8..).zip([
        (URI_BUILTIN_SCALE, "9", "B"),
        (URI_BUILTIN_CHORD, "9k", "8"),
        (URI_BUILTIN_VELOCITY, "B", "9"),
        (URI_BUILTIN_NOTE_LENGTH, "C", "7"),
    ]) {
        plugins.insert(
            id(n),
            PluginInstance {
                track_id: id(50),
                slot_rank: Rank::new(if alt_topology { other_rank } else { rank }).unwrap(),
                plugin_uri: uri.into(),
                bypass: false,
                deleted: false,
                sidechain_track_id: None,
                sidechain_pre_fader: false,
            },
        );
    }
    for (n, param, value) in [
        (93, chord_params::STRUM_MS, 7.0),
        (93, chord_params::SHIFT_3, 12.0),
        (94, velocity_params::RANDOM, 30.0),
    ] {
        plugin_params.insert((id(n), param), FiniteF32::new(value).unwrap());
    }

    let kit = id(73 + if alt_topology { 5 } else { 0 });
    plugin_params.insert((kit, drum_params::KIT), FiniteF32::new(1.0).unwrap());
    let sample = asset_hash(90);
    audio_assets.insert(
        sample,
        AudioAsset {
            hash: sample,
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            channels: 1,
            total_samples: 30_000,
            chunk_hashes: vec![sample],
            peaks_hash: sample,
            codec: AudioCodec::PcmF32Le,
        },
    );
    let pad_samples = BTreeMap::from([((kit, 2), sample), ((kit, 6), sample)]);

    let state = SongState {
        meta: SongMeta {
            title: "Zero Alloc Gate".into(),
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            ppq: 960,
            time_sig_num: 4,
            time_sig_den: 4,
            master_track_id: master_id,
            default_groove_id: None,
            groove_amount_bp: 10_000,
        },
        tempo_events: BTreeMap::new(),
        tracks,
        audio_assets,
        clips,
        plugins,
        plugin_params,
        pad_samples,
        markers: BTreeMap::new(),
        grooves: BTreeMap::new(),
        automation_points,
        routes,
        notes,
    };

    (state, track1_id, eq_id, route_id)
}

fn main() {
    // --- Pre-allocate EVERYTHING outside the zero-alloc guard ---
    let mut engine = AudioEngine::new(EngineConfig::default());

    let (song_a, track1_id, eq_id, route_id) = build_rich_song(false);
    let (song_b, _, _, _) = build_rich_song(true);

    let mut graph_a = CompiledGraph::new_boxed();
    let mut graph_b = CompiledGraph::new_boxed();
    compile_into(&song_a, CompileOptions::default(), &mut graph_a);
    compile_into(&song_b, CompileOptions::default(), &mut graph_b);

    assert_eq!((graph_a.pad_sample_len, graph_b.pad_sample_len), (2, 2));

    let mut encoded_a = vec![0u8; daw_graph::encoded_size(&graph_a)];
    let len_a = encode_graph_into(&graph_a, &mut encoded_a).expect("encode graph A");
    encoded_a.truncate(len_a);

    let mut encoded_b = vec![0u8; daw_graph::encoded_size(&graph_b)];
    let len_b = encode_graph_into(&graph_b, &mut encoded_b).expect("encode graph B");
    encoded_b.truncate(len_b);

    // Load initial graph before turning on the strict RT guard.
    engine
        .decode_graph_into_inactive(&encoded_a, 1)
        .expect("decode initial graph A");
    engine.commit_inactive_graph();

    let mut voice_samples = [0.0f32; RENDER_QUANTUM_SAMPLES];
    for (i, s) in voice_samples.iter_mut().enumerate() {
        *s = 0.25 * libm::sinf(2.0 * core::f32::consts::PI * 440.0 * (i as f32) / 48_000.0);
    }
    let voices = ZeroAllocTestVoices {
        samples: voice_samples,
    };

    let input_l = [0.05f32; RENDER_QUANTUM_SAMPLES];
    let input_r = [-0.05f32; RENDER_QUANTUM_SAMPLES];
    let input_slices: [&[f32]; 2] = [&input_l, &input_r];

    let mut out_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut out_r = [0.0f32; RENDER_QUANTUM_SAMPLES];

    let mut checksum = 0.0f64;
    let mut most_voices = 0;
    let mut most_generated = 0;

    // --- Flip strict zero-alloc guard ON ---
    ALLOC_COUNT.store(0, Ordering::SeqCst);
    DEALLOC_COUNT.store(0, Ordering::SeqCst);
    GUARD_ACTIVE.with(|active| active.set(true));

    let mut seq = 2i32;
    for q in 0..10_000usize {
        // Periodically exercise decode_graph_into_inactive + commit_inactive_graph hot swaps
        // (including track add/remove, rank reorder, and plugin bypass transitions).
        if q % 250 == 125 {
            let bytes = if (q / 250) % 2 == 0 {
                &encoded_b[..]
            } else {
                &encoded_a[..]
            };
            engine
                .decode_graph_into_inactive(bytes, seq)
                .expect("zero-alloc decode");
            engine.commit_inactive_graph();
            seq += 1;
        }

        // Exercise 60 Hz live parameter overrides & clears, plus analysis tap switching.
        if q % 16 == 0 {
            let val = -6.0 + ((q % 64) as f32) * 0.1;
            engine.set_param_override(ParamOverrideTarget::TrackGain(track1_id), val);
            engine.set_param_override(
                ParamOverrideTarget::PluginParam {
                    plugin_id: eq_id,
                    param_id: eq4_params::LOW_GAIN_DB,
                },
                2.0,
            );
            engine.set_param_override(ParamOverrideTarget::RouteGain(route_id), -9.0);
            let tap_target = if (q / 16) % 3 == 0 { id(87) } else { eq_id };
            engine.set_analysis_tap(Some(tap_target), (q / 16) % 2 == 0);
        } else if q % 16 == 8 {
            engine.clear_param_override(ParamOverrideTarget::TrackGain(track1_id));
            engine.set_analysis_tap(None, false);
        }

        // Chords by hand, latched and let go.
        match q % 40 {
            0..=5 => engine.live_note(id(50), 60 + (q % 40) as u8, 90),
            20..=25 => engine.live_note(id(50), 40 + (q % 40) as u8, 0),
            30 if q % 400 == 30 => engine.release_live_notes(),
            _ => {}
        }

        // Include negative count-in samples on first 64 quanta, then looping playback.
        let transport_sample = if q < 64 {
            (q as i64 - 64) * (RENDER_QUANTUM_SAMPLES as i64)
        } else {
            (((q - 64) * RENDER_QUANTUM_SAMPLES) % 48_000) as i64
        };

        let transport = QuantumTransport {
            transport_sample,
            playback_clock: (q * RENDER_QUANTUM_SAMPLES) as i32,
            loop_enabled: q >= 64,
            loop_start: 0,
            loop_end: 48_000,
            is_playing: true,
            metronome_enabled: true,
            metronome_gain: 0.5,
            armed_track_id: Some(track1_id),
            input_monitoring: true,
        };

        let mut out_slices: [&mut [f32]; 2] = [&mut out_l, &mut out_r];
        engine.process_quantum(transport, &input_slices, &voices, &mut out_slices);

        most_voices = most_voices.max(engine.active_instrument_voices());
        most_generated = most_generated.max(engine.generated_note_count());
        checksum += f64::from(out_l[0]) + f64::from(out_r[127]);
    }

    // --- Flip guard OFF before printing or asserting ---
    GUARD_ACTIVE.with(|active| active.set(false));

    let allocs = ALLOC_COUNT.load(Ordering::SeqCst);
    let deallocs = DEALLOC_COUNT.load(Ordering::SeqCst);

    assert!(most_voices >= 20, "the gate must play notes: {most_voices}");
    assert!(
        most_generated >= 20,
        "the MIDI effects must play: {most_generated}"
    );
    assert!(
        checksum.is_finite(),
        "expected finite accumulated output checksum, got {checksum}"
    );
    assert_eq!(
        engine.nan_guard_faults(),
        0,
        "unexpected NaN guard faults during zero_alloc run"
    );
    assert_eq!(
        (allocs, deallocs),
        (0, 0),
        "real-time audio path performed heap allocations/frees: allocs={allocs}, deallocs={deallocs}"
    );

    println!("zero_alloc gate PASSED: 10,000 quanta + 40 hot-swaps -> (0 allocs, 0 deallocs)");
}
