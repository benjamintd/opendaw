//! Fixtures shared by the cross-crate suites (ADR 0006 Wave 4b).

use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, PPQ};
use daw_model::plugins::{
    URI_BUILTIN_COMP, URI_BUILTIN_DELAY, URI_BUILTIN_DRIVE, URI_BUILTIN_EQ4, URI_BUILTIN_FILTER,
    URI_BUILTIN_GATE, URI_BUILTIN_LIMITER, URI_BUILTIN_MOD, URI_BUILTIN_REVERB, URI_BUILTIN_TAPE,
    URI_BUILTIN_UTILITY, drive_params, filter_params, limiter_params, mod_params, tape_params,
    utility_params,
};
use daw_model::{
    AssetHash, AudioAsset, AudioCodec, Clip, ClipKind, EntityId, FiniteF32, PluginInstance, Rank,
    SongMeta, SongState, TempoEvent, TimelinePos, Track, TrackKind,
};
use std::collections::BTreeMap;

/// Known to `daw-graph` only with its `test-plugins` feature.
const URI_TEST_LATENCY: &str = "daw://test/fixed_latency_64";

/// Tracks playing 60 s stems, one per streaming voice slot.
pub const STREAMING_TRACKS: usize = 16;
/// Tracks playing one-shots short enough for the resident pool.
pub const RESIDENT_TRACKS: usize = 16;
pub const STREAMING_FRAMES: u64 = 60 * CANONICAL_SAMPLE_RATE_HZ as u64;
pub const RESIDENT_FRAMES: u64 = 96_000;

fn id(kind: u8, n: usize) -> EntityId {
    let mut bytes = [0u8; 16];
    bytes[0] = kind;
    bytes[14..].copy_from_slice(&u16::try_from(n).expect("fits").to_be_bytes());
    EntityId::from_bytes(bytes)
}

fn db(value: f32) -> FiniteF32 {
    FiniteF32::new(value).expect("finite")
}

fn add_plugins(song: &mut SongState, track_id: EntityId, uris: &[&str]) {
    let mut slot_rank = Rank::first();
    for uri in uris {
        let plugin_id = id(4, song.plugins.len());
        let next = Rank::after(&slot_rank).expect("rank space");
        song.plugins.insert(
            plugin_id,
            PluginInstance {
                track_id,
                slot_rank: std::mem::replace(&mut slot_rank, next),
                plugin_uri: (*uri).into(),
                bypass: false,
                deleted: false,
                sidechain_track_id: None,
                sidechain_pre_fader: false,
            },
        );
    }
}

/// PRD 0016 §2.1: the same 32 tracks, each with the five effects of phase 1 and the cabinet on,
/// Auto-Filter and Tape, and a limiter on Master.
pub fn fx_benchmark_song() -> SongState {
    let mut song = benchmark_song();
    song.plugins.clear();
    for n in 0..STREAMING_TRACKS + RESIDENT_TRACKS {
        let first = song.plugins.len();
        add_plugins(
            &mut song,
            id(3, n),
            &[
                URI_BUILTIN_GATE,
                URI_BUILTIN_DRIVE,
                URI_BUILTIN_MOD,
                URI_BUILTIN_UTILITY,
                URI_BUILTIN_LIMITER,
                URI_BUILTIN_FILTER,
                URI_BUILTIN_TAPE,
            ],
        );
        let step = |n: usize| f32::from(u8::try_from(n).expect("fits"));
        for (slot, param, value) in [
            (1, drive_params::MODEL, step(n % 4)),
            (1, drive_params::CAB_SIM, 1.0),
            (1, drive_params::MIX_PCT, 80.0),
            (2, mod_params::MODE, step(n % 3)),
            (3, utility_params::MONO_BELOW_HZ, 120.0),
            (4, limiter_params::GAIN_DB, 12.0),
            (5, filter_params::ENV_AMOUNT_PCT, 50.0),
            (6, tape_params::NOISE_PCT, 20.0),
            (6, tape_params::MIX_PCT, 80.0),
        ] {
            song.plugin_params
                .insert((id(4, first + slot), param), db(value));
        }
    }
    let master = song.meta.master_track_id;
    add_plugins(&mut song, master, &[URI_BUILTIN_LIMITER]);
    song
}

/// ADR 0006 Pillar 3.2 worst case: 16 streaming tracks with the full channel strip, 16 resident
/// tracks with EQ and compressor, and two buses, one of them latent so PDC is active.
pub fn benchmark_song() -> SongState {
    let master = id(1, 0);
    let buses = [id(2, 0), id(2, 1)];
    let mut rank = Rank::first();
    let mut next_rank = || {
        let current = rank.clone();
        rank = Rank::after(&current).expect("rank space");
        current
    };
    let track = |name: String, kind, rank, output_track_id| Track {
        name,
        kind,
        rank,
        color_rgb: 0,
        gain_db: db(-12.0),
        pan: db(0.0),
        mute: false,
        solo: false,
        output_track_id,
        deleted: false,
        groove_mode: daw_model::GrooveMode::Inherit,
    };

    let mut song = SongState {
        meta: SongMeta {
            title: "Benchmark".into(),
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            ppq: PPQ,
            time_sig_num: 4,
            time_sig_den: 4,
            master_track_id: master,
            default_groove_id: None,
            groove_amount_bp: 10_000,
        },
        tempo_events: BTreeMap::new(),
        tracks: BTreeMap::new(),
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
    song.tempo_events.insert(
        id(6, 0),
        TempoEvent {
            tick: 0,
            bpm_milli: 120_000,
            curve: daw_model::AutomationCurve::Step,
            deleted: false,
        },
    );

    for n in 0..STREAMING_TRACKS + RESIDENT_TRACKS {
        let streaming = n < STREAMING_TRACKS;
        let track_id = id(3, n);
        let output = Some(buses[n % 2]);
        song.tracks.insert(
            track_id,
            track(format!("Track {n}"), TrackKind::Audio, next_rank(), output),
        );
        let strip = [
            URI_BUILTIN_EQ4,
            URI_BUILTIN_COMP,
            URI_BUILTIN_DELAY,
            URI_BUILTIN_REVERB,
        ];
        add_plugins(
            &mut song,
            track_id,
            if streaming { &strip } else { &strip[..2] },
        );

        let frames = if streaming {
            STREAMING_FRAMES
        } else {
            RESIDENT_FRAMES
        };
        let mut hash = [0u8; 32];
        hash[31] = u8::try_from(n + 1).expect("fits");
        let hash = AssetHash::from_bytes(hash);
        song.audio_assets.insert(
            hash,
            AudioAsset {
                hash,
                sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
                channels: 2,
                total_samples: frames,
                chunk_hashes: vec![hash; frames.div_ceil(96_000) as usize],
                peaks_hash: hash,
                codec: AudioCodec::PcmF32Le,
            },
        );
        // Resident one-shots repeat back to back, so all 32 tracks stay audible throughout.
        for repeat in 0..STREAMING_FRAMES / frames {
            let clip_id = id(5, song.clips.len());
            song.clips.insert(
                clip_id,
                Clip {
                    track_id,
                    name: String::new(),
                    start: TimelinePos::Samples(repeat * frames),
                    mute: false,
                    kind: ClipKind::Audio {
                        asset_hash: hash,
                        asset_offset_samples: 0,
                        length_samples: frames,
                        gain_db: db(0.0),
                        fade_in_samples: 0,
                        fade_out_samples: 0,
                    },
                    deleted: false,
                },
            );
        }
    }

    for (n, bus) in buses.into_iter().enumerate() {
        song.tracks.insert(
            bus,
            track(
                format!("Bus {n}"),
                TrackKind::Bus,
                next_rank(),
                Some(master),
            ),
        );
    }
    add_plugins(&mut song, buses[0], &[URI_TEST_LATENCY]);
    song.tracks.insert(
        master,
        track("Master".into(), TrackKind::Master, next_rank(), None),
    );
    song
}
