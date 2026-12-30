use daw_model::limits::*;
use daw_model::plugins::{
    BUILTIN_PLUGINS, ParamUnit, URI_BUILTIN_COMP, URI_BUILTIN_DELAY, URI_BUILTIN_EQ4,
    URI_BUILTIN_REVERB, find_builtin,
};
use daw_model::{
    ActorId, AssetHash, AudioAsset, AudioCodec, AutomationCurve, AutomationPoint, AutomationTarget,
    Clip, ClipKind, ClipWindow, EntityId, FiniteF32, Groove, GrooveMode, GrooveStep, Note,
    PluginInstance, Rank, Route, SongMeta, SongState, TempoEvent, TempoMap, TimebaseError,
    TimelinePos, Track, TrackKind, ValidationError, effective_groove, factory_groove,
    factory_grooves, groove_clip_note, groove_note, quantize_tick, validate_groove, validate_song,
};
use proptest::prelude::*;
use proptest::test_runner::{Config as ProptestConfig, RngAlgorithm, TestRng, TestRunner};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::str::FromStr;

fn make_id(last_byte: u8) -> EntityId {
    let mut b = [0u8; 16];
    b[0] = 0x01;
    b[15] = last_byte;
    EntityId::from_bytes(b)
}

fn make_hash(byte: u8) -> AssetHash {
    AssetHash::from_bytes([byte; 32])
}

fn minimal_valid_song() -> SongState {
    let master_id = make_id(1);
    let mut tracks = BTreeMap::new();
    tracks.insert(
        master_id,
        Track {
            name: "Master".to_string(),
            kind: TrackKind::Master,
            rank: Rank::first(),
            color_rgb: MASTER_DEFAULT_COLOR_RGB,
            gain_db: FiniteF32::ZERO,
            pan: FiniteF32::ZERO,
            mute: false,
            solo: false,
            output_track_id: None,
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    let mut tempo_events = BTreeMap::new();
    tempo_events.insert(
        make_id(2),
        TempoEvent {
            tick: 0,
            bpm_milli: DEFAULT_BPM_MILLI,
            curve: daw_model::AutomationCurve::Step,
            deleted: false,
        },
    );
    SongState {
        meta: SongMeta {
            title: "Test Song".to_string(),
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            ppq: PPQ,
            time_sig_num: 4,
            time_sig_den: 4,
            master_track_id: master_id,
            default_groove_id: None,
            groove_amount_bp: 10_000,
        },
        tempo_events,
        tracks,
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
    }
}

#[test]
fn id_and_hash_serde_roundtrip() {
    let id = EntityId::from_str("019b65c0-1a2b-7000-8000-000000000003").unwrap();
    let json = serde_json::to_string(&id).unwrap();
    assert_eq!(json, "\"019b65c0-1a2b-7000-8000-000000000003\"");
    assert_eq!(serde_json::from_str::<EntityId>(&json).unwrap(), id);
    assert_eq!(
        EntityId::NIL.to_string(),
        "00000000-0000-0000-0000-000000000000"
    );

    let actor = ActorId::from_str("019b65c0-1a2b-7000-8000-abcdef012345").unwrap();
    assert_eq!(
        serde_json::from_str::<ActorId>(&serde_json::to_string(&actor).unwrap()).unwrap(),
        actor
    );

    let hash = make_hash(0xab);
    let hjson = serde_json::to_string(&hash).unwrap();
    assert_eq!(hjson.len(), 66); // 64 hex + 2 quotes
    assert_eq!(serde_json::from_str::<AssetHash>(&hjson).unwrap(), hash);
}

#[test]
fn repr_u8_discriminants_frozen() {
    assert_eq!(TrackKind::Audio as u8, 0);
    assert_eq!(TrackKind::Bus as u8, 1);
    assert_eq!(TrackKind::Master as u8, 2);
    assert_eq!(TrackKind::from_u8(0), Some(TrackKind::Audio));
    assert_eq!(TrackKind::from_u8(1), Some(TrackKind::Bus));
    assert_eq!(TrackKind::from_u8(2), Some(TrackKind::Master));
    assert_eq!(TrackKind::Midi as u8, 3);
    assert_eq!(TrackKind::from_u8(3), Some(TrackKind::Midi));
    assert_eq!(TrackKind::from_u8(4), None);

    assert_eq!(AudioCodec::Flac as u8, 0);
    assert_eq!(AudioCodec::PcmF32Le as u8, 1);
    assert_eq!(AudioCodec::from_u8(0), Some(AudioCodec::Flac));
    assert_eq!(AudioCodec::from_u8(1), Some(AudioCodec::PcmF32Le));
    assert_eq!(AudioCodec::from_u8(2), None);

    assert_eq!(AutomationCurve::Linear as u8, 0);
    assert_eq!(AutomationCurve::Step as u8, 1);
    assert_eq!(AutomationCurve::from_u8(0), Some(AutomationCurve::Linear));
    assert_eq!(AutomationCurve::from_u8(1), Some(AutomationCurve::Step));
    for (tag, curve) in (0..).zip(AutomationCurve::ALL) {
        assert_eq!(
            (curve as u8, AutomationCurve::from_u8(tag)),
            (tag, Some(curve))
        );
    }
    assert_eq!(AutomationCurve::from_u8(5), None);
}

#[test]
fn finite_f32_rejects_non_finite_and_canonicalizes_neg_zero() {
    assert!(FiniteF32::new(f32::NAN).is_err());
    assert!(FiniteF32::new(f32::INFINITY).is_err());
    assert!(FiniteF32::new(f32::NEG_INFINITY).is_err());

    let neg_zero = FiniteF32::new(-0.0).unwrap();
    assert_eq!(neg_zero.get().to_bits(), 0.0f32.to_bits());
    assert_eq!(neg_zero, FiniteF32::ZERO);

    let from_json: FiniteF32 = serde_json::from_str("-0.0").unwrap();
    assert_eq!(from_json.get().to_bits(), 0.0f32.to_bits());
}

#[test]
fn rank_extremes_and_ordering() {
    assert_eq!(Rank::first().as_str(), "V");
    assert!(Rank::new("").is_err());
    assert!(Rank::new("A0").is_err());
    assert!(Rank::new("0").is_err());
    assert!(Rank::new("a-b").is_err());
    assert!(Rank::new("a".repeat(MAX_RANK_BYTES + 1)).is_err());

    // 64-byte extremes return None on before/after.
    let min_64 = Rank::new(format!("{}1", "0".repeat(MAX_RANK_BYTES - 1))).unwrap();
    assert_eq!(min_64.before(), None);

    let max_64 = Rank::new("z".repeat(MAX_RANK_BYTES)).unwrap();
    assert_eq!(max_64.after(), None);

    // Adjacent 64-byte ranks return None on between.
    let a = Rank::new(format!("A{}", "z".repeat(MAX_RANK_BYTES - 1))).unwrap();
    let b = Rank::new("B").unwrap();
    assert_eq!(Rank::between(&a, &b), None);

    // a >= b returns None.
    let r = Rank::first();
    assert_eq!(Rank::between(&r, &r), None);
    let r2 = r.after().unwrap();
    assert_eq!(Rank::between(&r2, &r), None);
}

#[test]
fn tempomap_exact_120_bpm_and_400_bpm_galois_inverse() {
    let map120 = TempoMap::constant(120_000);
    assert_eq!(map120.tick_to_sample(0), Ok(0));
    assert_eq!(map120.tick_to_sample(960), Ok(24_000));
    assert_eq!(map120.tick_to_sample(1), Ok(25));
    assert_eq!(map120.sample_to_tick(24_000), 960);

    // 400 BPM has NUM/DEN = 7.5 (non-integer): naive inverse is off by -1, Galois inverse is exact.
    let map400 = TempoMap::constant(400_000);
    for t in 0..10_000u64 {
        let s = map400.tick_to_sample(t).unwrap();
        assert_eq!(map400.sample_to_tick(s), t);
    }

    assert_eq!(
        map400.tick_to_sample(MAX_SONG_TICKS + 1),
        Err(TimebaseError::TickOutOfBounds {
            tick: MAX_SONG_TICKS + 1,
            max: MAX_SONG_TICKS,
        })
    );
}

#[test]
fn tempomap_coalesces_redundant_same_bpm_events() {
    let mut events = BTreeMap::new();
    events.insert(
        make_id(1),
        TempoEvent {
            tick: 0,
            bpm_milli: 123_456,
            curve: daw_model::AutomationCurve::Step,
            deleted: false,
        },
    );
    let base = TempoMap::from_events(&events);

    // Insert redundant identical-BPM markers at arbitrary ticks.
    events.insert(
        make_id(2),
        TempoEvent {
            tick: 123,
            bpm_milli: 123_456,
            curve: daw_model::AutomationCurve::Step,
            deleted: false,
        },
    );
    events.insert(
        make_id(3),
        TempoEvent {
            tick: 9_876,
            bpm_milli: 123_456,
            curve: daw_model::AutomationCurve::Step,
            deleted: false,
        },
    );
    let with_dups = TempoMap::from_events(&events);
    assert_eq!(base.segments(), with_dups.segments());
    for t in [0, 1, 123, 960, 9_876, 100_000, MAX_SONG_TICKS] {
        assert_eq!(base.tick_to_sample(t), with_dups.tick_to_sample(t));
    }
}

#[test]
fn quantize_tick_swing_idempotency_and_edge_cases() {
    // grid == 0 never panics and clamps to MAX_SONG_TICKS.
    assert_eq!(quantize_tick(1_234, 0, 5_000, 10_000), 1_234);
    assert_eq!(
        quantize_tick(MAX_SONG_TICKS + 999, 0, 5_000, 10_000),
        MAX_SONG_TICKS
    );

    // 75% swing on 1/16 grid (240 ticks): pair = 480, swung_mid = 360.
    // Tick 240 is 120 from 360 and 240 from 0 -> snaps to 360; second call stays 360!
    let q1 = quantize_tick(240, 240, 7_500, 10_000);
    assert_eq!(q1, 360);
    let q2 = quantize_tick(q1, 240, 7_500, 10_000);
    assert_eq!(q2, 360);

    // Tie breaks upward: midpoint between 0 and 240 is 120 -> snaps to 240.
    assert_eq!(quantize_tick(120, 240, 5_000, 10_000), 240);

    // 0% strength = identity.
    assert_eq!(quantize_tick(137, 240, 6_600, 0), 137);
}

#[test]
fn validate_song_catches_invariants() {
    let song = minimal_valid_song();
    assert_eq!(validate_song(&song), Ok(()));

    // Singleton Master: second Master track rejected.
    let mut dup_master = song.clone();
    dup_master.tracks.insert(
        make_id(99),
        Track {
            name: "Fake Master".to_string(),
            kind: TrackKind::Master,
            rank: Rank::first().after().unwrap(),
            color_rgb: 0,
            gain_db: FiniteF32::ZERO,
            pan: FiniteF32::ZERO,
            mute: false,
            solo: false,
            output_track_id: None,
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    assert_eq!(
        validate_song(&dup_master),
        Err(ValidationError::DuplicateMasterTrack {
            track_id: make_id(99)
        })
    );

    // NUL byte rejected.
    let mut nul_song = song.clone();
    nul_song.meta.title = "bad\0title".to_string();
    assert_eq!(
        validate_song(&nul_song),
        Err(ValidationError::StringContainsNul {
            field: "song_meta.title"
        })
    );

    // u32 fade-sum overflow checked in u64.
    let mut fade_song = song.clone();
    let audio_track_id = make_id(10);
    fade_song.tracks.insert(
        audio_track_id,
        Track {
            name: "Audio 1".to_string(),
            kind: TrackKind::Audio,
            rank: Rank::first().before().unwrap(),
            color_rgb: 0x00D9_4F5C,
            gain_db: FiniteF32::ZERO,
            pan: FiniteF32::ZERO,
            mute: false,
            solo: false,
            output_track_id: Some(fade_song.meta.master_track_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    let asset_hash = make_hash(1);
    fade_song.audio_assets.insert(
        asset_hash,
        AudioAsset {
            hash: asset_hash,
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            channels: 2,
            total_samples: 96_000,
            chunk_hashes: vec![make_hash(2)],
            peaks_hash: make_hash(3),
            codec: AudioCodec::PcmF32Le,
        },
    );
    fade_song.clips.insert(
        make_id(20),
        Clip {
            track_id: audio_track_id,
            name: "Take 1".to_string(),
            start: TimelinePos::Ticks(0),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash,
                asset_offset_samples: 0,
                length_samples: 96_000,
                gain_db: FiniteF32::ZERO,
                fade_in_samples: u32::MAX,
                fade_out_samples: u32::MAX,
            },
            deleted: false,
        },
    );
    assert!(matches!(
        validate_song(&fade_song),
        Err(ValidationError::FadeSumExceedsClipLength { .. })
    ));

    // u64 asset-slice overflow checked cleanly.
    let mut slice_song = fade_song.clone();
    let ClipKind::Audio {
        asset_offset_samples,
        fade_in_samples,
        fade_out_samples,
        ..
    } = &mut slice_song.clips.get_mut(&make_id(20)).unwrap().kind
    else {
        panic!("audio clip")
    };
    *fade_in_samples = 0;
    *fade_out_samples = 0;
    *asset_offset_samples = 50_000;
    assert!(matches!(
        validate_song(&slice_song),
        Err(ValidationError::ClipExceedsAssetBounds { .. })
    ));

    // Route from Master rejected.
    let mut route_song = song.clone();
    route_song.routes.insert(
        make_id(30),
        Route {
            src_track_id: route_song.meta.master_track_id,
            dst_track_id: route_song.meta.master_track_id,
            gain_db: FiniteF32::ZERO,
            pre_fader: false,
            mute: false,
            deleted: false,
        },
    );
    assert!(matches!(
        validate_song(&route_song),
        Err(ValidationError::InvalidRouteSource { .. })
    ));

    // Non-canonical sample rate & chunk count rejected.
    let mut bad_rate = song.clone();
    bad_rate.meta.sample_rate_hz = 44_100;
    assert!(matches!(
        validate_song(&bad_rate),
        Err(ValidationError::NonCanonicalSampleRate { .. })
    ));

    // Valid full SongState JSON round-trip.
    let mut full = song;
    let t_id = make_id(10);
    full.tracks.insert(
        t_id,
        Track {
            name: "Guitar".to_string(),
            kind: TrackKind::Audio,
            rank: Rank::first().before().unwrap(),
            color_rgb: 0x00D9_4F5C,
            gain_db: FiniteF32::new(-3.5).unwrap(),
            pan: FiniteF32::new(-0.25).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(full.meta.master_track_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    let p_id = make_id(40);
    full.plugins.insert(
        p_id,
        PluginInstance {
            track_id: t_id,
            slot_rank: Rank::first(),
            plugin_uri: URI_BUILTIN_EQ4.to_string(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    full.plugin_params
        .insert((p_id, 2), FiniteF32::new(100.0).unwrap());
    full.automation_points.insert(
        make_id(50),
        AutomationPoint {
            target: AutomationTarget::PluginParam {
                plugin_id: p_id,
                param_id: 2,
            },
            tick: 960,
            value: FiniteF32::new(120.0).unwrap(),
            curve: AutomationCurve::Linear,
            deleted: false,
        },
    );
    assert_eq!(validate_song(&full), Ok(()));
    let json = serde_json::to_string(&full).unwrap();
    let decoded: SongState = serde_json::from_str(&json).unwrap();
    assert_eq!(decoded, full);
}

#[test]
fn builtin_plugins_self_validate_and_match_vector_file() {
    assert_eq!(BUILTIN_PLUGINS.len(), 16);
    assert!(find_builtin(URI_BUILTIN_EQ4).is_some());
    assert!(find_builtin(URI_BUILTIN_COMP).is_some());
    assert!(find_builtin(URI_BUILTIN_DELAY).is_some());
    assert!(find_builtin(URI_BUILTIN_REVERB).is_some());
    assert!(find_builtin(daw_model::plugins::URI_BUILTIN_SYNTH).is_some());
    assert!(find_builtin(daw_model::plugins::URI_BUILTIN_DRUMS).is_some());
    assert!(find_builtin(daw_model::plugins::URI_BUILTIN_SPECTRUM).is_some());
    assert!(find_builtin("daw://builtin/nonexistent").is_none());

    let mut seen_uris = BTreeSet::new();
    for plugin in BUILTIN_PLUGINS {
        assert!(!plugin.uri.is_empty());
        assert!(plugin.uri.len() <= MAX_STRING_BYTES);
        assert!(!plugin.name.is_empty());
        assert!(plugin.name.len() <= MAX_NAME_BYTES);
        assert!(
            seen_uris.insert(plugin.uri.as_ref()),
            "duplicate plugin URI"
        );
        assert!(plugin.params.len() <= MAX_PARAMS_PER_PLUGIN);

        let mut seen_ids = BTreeSet::new();
        let mut seen_keys = BTreeSet::new();
        for p in plugin.params.iter() {
            assert!(seen_ids.insert(p.param_id), "duplicate param_id");
            assert!(seen_keys.insert(p.key.as_ref()), "duplicate param key");
            assert!(!p.key.is_empty());
            assert!(
                p.key.bytes().enumerate().all(|(i, b)| if i == 0 {
                    b.is_ascii_lowercase()
                } else {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'
                }),
                "invalid snake_case key: {}",
                p.key
            );
            assert!(
                !(p.key.starts_with("param_") && p.key[6..].parse::<u32>().is_ok()),
                "key collides with fallback param_<u32>: {}",
                p.key
            );
            assert!(p.min.is_finite() && p.max.is_finite() && p.default.is_finite());
            assert!(p.min < p.max);
            assert!(p.min <= p.default && p.default <= p.max);
            if let Some(step) = p.step {
                assert!(step.is_finite() && step > 0.0);
            }
            if p.unit == ParamUnit::Bool {
                assert_eq!(p.min, 0.0);
                assert_eq!(p.max, 1.0);
            }
            if p.unit == ParamUnit::Enum {
                assert_eq!((p.min, p.step), (0.0, Some(1.0)));
                assert_eq!(p.enum_labels.len(), (p.max - p.min + 1.0) as usize);
                for (i, label) in p.enum_labels.iter().enumerate() {
                    assert!(!label.is_empty());
                    assert_eq!(p.enum_label(i as f32), Some(label.as_ref()));
                    assert_eq!(p.enum_value(&label.to_uppercase()), Some(i as f32));
                }
                assert_eq!(p.enum_label(p.max + 1.0), None);
                assert_eq!(p.enum_label(0.5), None);
                assert_eq!(p.enum_value("nonsense"), None);
            } else {
                assert!(p.enum_labels.is_empty());
            }
            assert_eq!(plugin.param_by_id(p.param_id), Some(p));
            assert_eq!(plugin.param_by_key(&p.key), Some(p));
        }
    }

    // Drift check against crates/daw-model/tests/vectors/builtin_plugins_v1.json
    let rendered = format!(
        "{}\n",
        serde_json::to_string_pretty(BUILTIN_PLUGINS).unwrap()
    );
    let vector_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("vectors")
        .join("builtin_plugins_v1.json");

    if std::env::var("UPDATE_VECTORS").as_deref() == Ok("1") {
        if let Some(parent) = vector_path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&vector_path, &rendered).unwrap();
    } else {
        let on_disk = std::fs::read_to_string(&vector_path).expect(
            "missing tests/vectors/builtin_plugins_v1.json; run UPDATE_VECTORS=1 cargo test -p daw-model",
        );
        assert_eq!(
            on_disk, rendered,
            "builtin_plugins_v1.json drifted from BUILTIN_PLUGINS"
        );
    }
}

#[test]
fn validate_song_checks_midi_clips_and_notes() {
    let mut song = minimal_valid_song();
    let (track_id, clip_id, note_id) = (make_id(20), make_id(21), make_id(22));
    let mut track = song.tracks[&make_id(1)].clone();
    track.kind = TrackKind::Midi;
    track.output_track_id = Some(make_id(1));
    song.tracks.insert(track_id, track);
    let clip = Clip {
        track_id,
        name: "Bass".to_string(),
        start: TimelinePos::Ticks(960),
        mute: false,
        kind: ClipKind::Midi {
            length_ticks: 3_840,
            offset_ticks: 0,
        },
        deleted: false,
    };
    let note = Note {
        clip_id,
        start_tick: 0,
        length_ticks: 480,
        pitch: 36,
        velocity: 100,
        deleted: false,
    };
    song.clips.insert(clip_id, clip.clone());
    song.notes.insert(note_id, note);
    assert_eq!(validate_song(&song), Ok(()));

    // Snapshots from before notes existed still load.
    let mut json = serde_json::to_value(&song).unwrap();
    json.as_object_mut().unwrap().remove("notes");
    let old: SongState = serde_json::from_value(json).unwrap();
    assert!(old.notes.is_empty());

    for bad in [
        Note {
            length_ticks: 0,
            ..note
        },
        Note { pitch: 128, ..note },
        Note {
            velocity: 0,
            ..note
        },
    ] {
        let mut s = song.clone();
        s.notes.insert(note_id, bad);
        assert!(validate_song(&s).is_err(), "{bad:?}");
    }

    let mut in_samples = song.clone();
    in_samples.clips.get_mut(&clip_id).unwrap().start = TimelinePos::Samples(0);
    assert_eq!(
        validate_song(&in_samples),
        Err(ValidationError::MidiClipNotInTicks)
    );

    let mut wrong_track = song.clone();
    wrong_track.tracks.get_mut(&track_id).unwrap().kind = TrackKind::Audio;
    assert_eq!(
        validate_song(&wrong_track),
        Err(ValidationError::InvalidClipTrack { clip_id, track_id })
    );

    let mut orphan = song.clone();
    orphan.clips.remove(&clip_id);
    assert_eq!(
        validate_song(&orphan),
        Err(ValidationError::InvalidNoteClip { note_id, clip_id })
    );
    // The notes of a deleted clip stay for undo.
    orphan.clips.insert(
        clip_id,
        Clip {
            deleted: true,
            ..clip
        },
    );
    assert_eq!(validate_song(&orphan), Ok(()));
}

fn arb_rank() -> impl Strategy<Value = Rank> {
    const ALPHA: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    const NON_ZERO: &[u8] = b"123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    (
        proptest::collection::vec(0usize..ALPHA.len(), 0..24),
        0usize..NON_ZERO.len(),
    )
        .prop_map(|(prefix, last)| {
            let mut s = String::with_capacity(prefix.len() + 1);
            for i in prefix {
                s.push(ALPHA[i] as char);
            }
            s.push(NON_ZERO[last] as char);
            Rank::new(s).unwrap()
        })
}

fn deterministic_runner(cases: u32) -> TestRunner {
    let config = ProptestConfig {
        cases,
        failure_persistence: None,
        ..ProptestConfig::default()
    };
    let rng = TestRng::from_seed(RngAlgorithm::ChaCha, &[0x44u8; 32]);
    TestRunner::new_with_rng(config, rng)
}

#[test]
fn proptest_tempomap_monotonic_and_exact_inverse() {
    let mut runner = deterministic_runner(256);
    let strategy = (
        proptest::collection::vec(
            (0u64..=MAX_SONG_TICKS, MIN_BPM_MILLI..=MAX_BPM_MILLI),
            0..16,
        ),
        proptest::collection::vec(0u64..=MAX_SONG_TICKS, 1..32),
    );
    runner
        .run(&strategy, |(raw_events, mut ticks)| {
            let mut map_events = BTreeMap::new();
            for (idx, (tick, bpm)) in raw_events.into_iter().enumerate() {
                let mut id = [0u8; 16];
                id[14] = (idx >> 8) as u8;
                id[15] = idx as u8;
                map_events.insert(
                    EntityId::from_bytes(id),
                    TempoEvent {
                        tick,
                        bpm_milli: bpm,
                        curve: AutomationCurve::ALL[idx % 5],
                        deleted: false,
                    },
                );
            }
            let tmap = TempoMap::from_events(&map_events);
            ticks.sort_unstable();
            ticks.dedup();
            let mut prev_sample: Option<u64> = None;
            for t in ticks {
                let s = tmap.tick_to_sample(t).unwrap();
                if let Some(ps) = prev_sample {
                    prop_assert!(s > ps, "not strictly monotonic at tick {t}: {s} <= {ps}");
                }
                prev_sample = Some(s);
                prop_assert_eq!(tmap.sample_to_tick(s), t);
            }
            Ok(())
        })
        .unwrap();
}

#[test]
fn proptest_rank_before_after_between() {
    let mut runner = deterministic_runner(512);
    runner
        .run(&(arb_rank(), arb_rank()), |(a, b)| {
            if let Some(lo) = a.before() {
                prop_assert!(lo < a);
                prop_assert!(Rank::validate_str(lo.as_str()).is_ok());
            }
            if let Some(hi) = a.after() {
                prop_assert!(hi > a);
                prop_assert!(Rank::validate_str(hi.as_str()).is_ok());
            }
            match a.cmp(&b) {
                std::cmp::Ordering::Less => {
                    if let Some(mid) = Rank::between(&a, &b) {
                        prop_assert!(a < mid && mid < b);
                        prop_assert!(Rank::validate_str(mid.as_str()).is_ok());
                    }
                }
                _ => {
                    prop_assert_eq!(Rank::between(&a, &b), None);
                }
            }
            Ok(())
        })
        .unwrap();
}

#[test]
fn proptest_quantize_tick_invariants() {
    let mut runner = deterministic_runner(512);
    let strategy = (
        0u64..=MAX_SONG_TICKS,
        0u64..=15_360u64,
        0u16..=10_000u16,
        0u16..=10_000u16,
    );
    runner
        .run(&strategy, |(tick, grid, swing, strength)| {
            let out = quantize_tick(tick, grid, swing, strength);
            prop_assert!(out <= MAX_SONG_TICKS);

            // Identity at strength == 0.
            prop_assert_eq!(quantize_tick(tick, grid, swing, 0), tick);

            // Idempotent at strength == 10_000.
            let q1 = quantize_tick(tick, grid, swing, 10_000);
            let q2 = quantize_tick(q1, grid, swing, 10_000);
            prop_assert_eq!(q1, q2);
            Ok(())
        })
        .unwrap();
}

#[test]
fn sample_packs_are_consistent_and_match_the_web_registry() {
    use daw_model::limits::MAX_SAMPLE_PACK_BYTES;
    use daw_model::packs::{DRUM_KITS, PACK_ACOUSTIC_KIT, SAMPLE_PACKS, pack};
    use daw_model::plugins::{URI_BUILTIN_SAMPLER, find_builtin, sampler_params};

    assert_eq!(pack(0).unwrap().key, "grand_piano");
    assert_eq!(pack(PACK_ACOUSTIC_KIT).unwrap().key, "acoustic_kit");
    assert!(pack(SAMPLE_PACKS.len() + DRUM_KITS.len()).is_none());
    for pack in SAMPLE_PACKS.iter().chain(DRUM_KITS) {
        let layers = pack.layer_velocities.len();
        assert!(layers > 0 && pack.zones.len().is_multiple_of(layers));
        assert!(pack.layer_velocities.is_sorted_by(|a, b| a < b));
        for root in pack.zones.chunks(layers) {
            assert!(root.iter().all(|z| z.root == root[0].root));
        }
        assert!(pack.zones.is_sorted_by_key(|z| z.root));
        assert!(pack.zones.iter().all(|z| z.frames > 0 && z.gain > 0.0));
        let bytes: usize = pack.zones.iter().map(|z| z.frames as usize * 4).sum();
        assert!(
            bytes <= MAX_SAMPLE_PACK_BYTES,
            "{}: {bytes} bytes",
            pack.key
        );
    }

    // A song stores the index, and every client shows the label.
    let sampler = find_builtin(URI_BUILTIN_SAMPLER).unwrap();
    let choice = sampler.param_by_id(sampler_params::PACK).unwrap();
    assert!(
        choice
            .enum_labels
            .iter()
            .eq(SAMPLE_PACKS.iter().map(|p| p.name))
    );
    assert_eq!(choice.default, 0.0);

    let piano = &SAMPLE_PACKS[0];
    assert_eq!(piano.zones[piano.zone_index(60, 2)].root, 60);
    assert_eq!(piano.zones[piano.zone_index(61, 0)].root, 60);
    assert_eq!(piano.zones[piano.zone_index(62, 0)].root, 63);
    assert_eq!(piano.zones[piano.zone_index(0, 0)].root, 21);
    assert_eq!(piano.zone_index(127, 3), piano.zones.len() - 1);
    assert_eq!(
        [1, 49, 51, 77, 109, 127].map(|v| piano.layer(v)),
        [0, 0, 1, 2, 3, 3]
    );

    check_pack_vectors("sample_packs_v1.json", SAMPLE_PACKS);
    check_pack_vectors("drum_kits_v1.json", DRUM_KITS);
}

fn check_pack_vectors(file: &str, packs: &[daw_model::packs::SamplePack]) {
    let packs: Vec<_> = packs
        .iter()
        .map(|p| {
            serde_json::json!({
                "key": p.key,
                "name": p.name,
                "credit": p.credit,
                "layer_velocities": p.layer_velocities,
                "zones": p.zones.iter().map(|z| serde_json::json!({
                    "root": z.root,
                    "frames": z.frames,
                    "flac_bytes": z.flac_bytes,
                    "flac_hash": z.flac_hash.to_string(),
                })).collect::<Vec<_>>(),
            })
        })
        .collect();
    let rendered = format!("{}\n", serde_json::to_string_pretty(&packs).unwrap());
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/vectors")
        .join(file);
    if std::env::var("UPDATE_VECTORS").as_deref() == Ok("1") {
        std::fs::write(&path, &rendered).unwrap();
    } else {
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            rendered,
            "{file} drifted"
        );
    }
}

#[test]
fn factory_presets_are_valid_and_match_the_web_registry() {
    use daw_model::packs::SAMPLE_PACKS;
    use daw_model::presets::factory_presets;

    let presets = factory_presets();
    let mut seen = BTreeSet::new();
    for preset in &presets {
        let name = preset.name;
        let plugin = find_builtin(preset.plugin_uri).expect("a built-in plugin");
        assert!(!name.is_empty() && name.len() <= MAX_NAME_BYTES);
        assert!(
            seen.insert((preset.plugin_uri, name.to_lowercase())),
            "two presets of {} are called {name}",
            plugin.name
        );
        let mut keys = BTreeSet::new();
        for (key, value) in preset.params.iter() {
            assert!(keys.insert(*key), "{name}: {key} is set twice");
            let p = plugin
                .param_by_key(key)
                .unwrap_or_else(|| panic!("{name}: {} has no parameter {key}", plugin.name));
            assert!(
                (p.min..=p.max).contains(value),
                "{name}: {key} = {value} is not in {}..={}",
                p.min,
                p.max
            );
            if matches!(p.unit, ParamUnit::Bool | ParamUnit::Enum) {
                assert_eq!(value.fract(), 0.0, "{name}: {key}");
            }
        }
        assert_eq!(preset.values(plugin).len(), plugin.params.len());
    }
    // A plugin without parameters, such as Spectrum, has nothing to preset.
    for plugin in BUILTIN_PLUGINS.iter().filter(|p| !p.params.is_empty()) {
        assert!(
            presets.iter().any(|p| p.plugin_uri == plugin.uri),
            "{} has no presets",
            plugin.name
        );
    }
    let synths = presets
        .iter()
        .filter(|p| p.plugin_uri == daw_model::plugins::URI_BUILTIN_SYNTH);
    assert!(synths.count() >= 100);
    assert!(presets.iter().any(|p| p.name == SAMPLE_PACKS[0].name));

    let rendered = format!("{}\n", serde_json::to_string_pretty(&presets).unwrap());
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/vectors/factory_presets_v1.json");
    if std::env::var("UPDATE_VECTORS").as_deref() == Ok("1") {
        std::fs::write(&path, &rendered).unwrap();
    } else {
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            rendered,
            "factory_presets_v1.json drifted; run UPDATE_VECTORS=1 cargo test -p daw-model"
        );
    }
}

#[test]
fn factory_patches_are_valid_and_match_the_web_registry() {
    use daw_model::PluginCategory;
    use daw_model::limits::MAX_PLUGINS_PER_TRACK;
    use daw_model::patches::{PATCH_CATEGORIES, chain_zone, factory_patches};

    let patches = factory_patches();
    let mut names = BTreeSet::new();
    for patch in &patches {
        let name = patch.name;
        assert!(!name.is_empty() && name.len() <= MAX_NAME_BYTES);
        assert!(names.insert(name.to_lowercase()), "two patches: {name}");
        assert!(PATCH_CATEGORIES.contains(&patch.category), "{name}");
        assert!((2..=MAX_PLUGINS_PER_TRACK).contains(&patch.devices.len()));
        let mut categories = Vec::new();
        for device in &patch.devices {
            let plugin = find_builtin(device.plugin_uri).expect("a built-in plugin");
            categories.push(plugin.category);
            for (key, value) in device.params.iter() {
                let p = plugin
                    .param_by_key(key)
                    .unwrap_or_else(|| panic!("{name}: {} has no parameter {key}", plugin.name));
                assert!((p.min..=p.max).contains(value), "{name}: {key} = {value}");
            }
        }
        assert!(
            categories.is_sorted_by_key(|c| chain_zone(*c)),
            "{name}: devices in the wrong order"
        );
        let instruments = categories
            .iter()
            .filter(|c| **c == PluginCategory::Instrument);
        assert_eq!(instruments.count(), 1, "{name}");
    }
    for category in PATCH_CATEGORIES {
        assert!(patches.iter().any(|p| p.category == category), "{category}");
    }

    let rendered = format!("{}\n", serde_json::to_string_pretty(&patches).unwrap());
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/vectors/factory_patches_v1.json");
    if std::env::var("UPDATE_VECTORS").as_deref() == Ok("1") {
        std::fs::write(&path, &rendered).unwrap();
    } else {
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            rendered,
            "factory_patches_v1.json drifted; run UPDATE_VECTORS=1 cargo test -p daw-model"
        );
    }
}

/// Events and their segments, which the web app's `TempoMap` must reproduce.
#[test]
fn tempo_ramps_match_their_vectors() {
    let song = |markers: &[(u64, u32, AutomationCurve)]| {
        let events: BTreeMap<EntityId, TempoEvent> = markers
            .iter()
            .enumerate()
            .map(|(i, &(tick, bpm_milli, curve))| {
                let mut id = [0; 16];
                id[14..].copy_from_slice(&(i as u16).to_be_bytes());
                let event = TempoEvent {
                    tick,
                    bpm_milli,
                    curve,
                    deleted: false,
                };
                (EntityId::from_bytes(id), event)
            })
            .collect();
        events
    };
    let mut cases = Vec::new();
    for curve in AutomationCurve::ALL {
        cases.push(song(&[
            (0, 60_000, curve),
            (3_840, 120_000, curve),
            (4_000, 93_333, curve),
            (400_000, 120_000, curve),
        ]));
    }
    // A flat stretch before a ramp stays flat, and the share of the limit shrinks.
    use AutomationCurve::{Linear, Step};
    cases.push(song(&[
        (0, 100_000, Step),
        (960, 100_000, Linear),
        (1_920, 50_000, Linear),
    ]));
    let many: Vec<_> = (0..256u32)
        .map(|i| (u64::from(i) * 9_600, 60_000 + i % 2 * 60_000, Linear))
        .collect();
    cases.push(song(&many));

    let mut out = Vec::new();
    for events in &cases {
        let map = TempoMap::from_events(events);
        assert!(!map.was_truncated());
        assert!(map.segments().len() <= MAX_TEMPO_SEGMENTS);
        let segments = map.segments().iter();
        out.push(serde_json::json!({
            "events": events.iter().map(|(id, e)| {
                let mut e = serde_json::to_value(e).unwrap();
                e["id"] = serde_json::json!(id);
                e
            }).collect::<Vec<_>>(),
            "segments": segments
                .map(|s| (s.start_tick, s.start_sample, s.bpm_milli))
                .collect::<Vec<_>>(),
        }));
    }
    // 60 to 120 BPM over 4 beats takes 4 * ln(2) seconds.
    let end = TempoMap::from_events(&cases[0])
        .tick_to_sample(3_840)
        .unwrap();
    let exact = 4.0 * std::f64::consts::LN_2 * 48_000.0;
    assert!((end as f64 - exact).abs() < 48.0, "{end} vs {exact}");
    let flat = TempoMap::from_events(&cases[5]);
    assert_eq!(flat.segments()[0].bpm_milli, 100_000);
    assert!(flat.segments()[1].start_tick >= 960);

    let text = serde_json::to_string(&out).unwrap() + "\n";
    let path =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/vectors/tempo_ramps_v1.json");
    if std::env::var_os("UPDATE_VECTORS").is_some() {
        std::fs::write(&path, &text).unwrap();
    }
    assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
}

/// The pads, and the parameters of each, which the web app reads from the vectors.
#[test]
fn drum_pads_match_the_parameters_the_kit_and_the_web_registry() {
    use daw_model::drum_kit::{
        DRUM_PADS, MAX_PAD_SAMPLE_FRAMES, MAX_PAD_SAMPLES_BYTES, acoustic_kit, pad_by_key,
        pad_param, pad_setting,
    };
    use daw_model::plugins::URI_BUILTIN_DRUMS;

    let drums = find_builtin(URI_BUILTIN_DRUMS).unwrap();
    // The engine finds a parameter by its position.
    assert!(
        (1..)
            .zip(drums.params.iter())
            .all(|(id, p)| p.param_id == id)
    );
    assert_eq!(drums.params.len(), 76);
    assert!(drums.params.len() <= daw_model::limits::MAX_PARAMS_PER_PLUGIN);

    let (_, kit) = acoustic_kit();
    for (i, pad) in DRUM_PADS.iter().enumerate() {
        assert_eq!(pad_by_key(pad.key), Some(i));
        for (setting, suffix) in [
            (pad_setting::GAIN_DB, "gain_db"),
            (pad_setting::PAN, "pan"),
            (pad_setting::TUNE_ST, "tune_st"),
            (pad_setting::CHOKE, "choke"),
        ] {
            let param = drums.param_by_id(pad_param(i, setting)).unwrap();
            assert_eq!(param.key, format!("{}_{suffix}", pad.key));
        }
        let zone = kit.zone_index(pad.acoustic_root, 0);
        assert_eq!(kit.zones[zone].root, pad.acoustic_root, "{}", pad.name);
    }

    let vectors = serde_json::json!({
        "first_pitch": daw_model::plugins::drum_pad::FIRST_PITCH,
        "first_pad_param": daw_model::drum_kit::FIRST_PAD_PARAM,
        "max_sample_frames": MAX_PAD_SAMPLE_FRAMES,
        "max_samples_bytes": MAX_PAD_SAMPLES_BYTES,
        "pads": DRUM_PADS.iter().map(|p| serde_json::json!({
            "key": p.key,
            "name": p.name,
            "acoustic_root": p.acoustic_root,
        })).collect::<Vec<_>>(),
    });
    let rendered = format!("{}\n", serde_json::to_string_pretty(&vectors).unwrap());
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/vectors/drum_pads_v1.json");
    if std::env::var("UPDATE_VECTORS").as_deref() == Ok("1") {
        std::fs::write(&path, &rendered).unwrap();
    } else {
        assert_eq!(std::fs::read_to_string(&path).unwrap(), rendered);
    }
}

#[test]
fn songs_without_pad_samples_load_and_pad_samples_round_trip() {
    let mut song = minimal_valid_song();
    let mut json = serde_json::to_value(&song).unwrap();
    json.as_object_mut().unwrap().remove("pad_samples");
    assert_eq!(
        serde_json::from_value::<SongState>(json).unwrap(),
        song,
        "a song from before pad samples loads"
    );
    song.pad_samples.insert(
        (EntityId::from_bytes([7; 16]), 3),
        AssetHash::from_bytes([9; 32]),
    );
    let json = serde_json::to_string(&song).unwrap();
    assert_eq!(serde_json::from_str::<SongState>(&json).unwrap(), song);
}

#[test]
fn markers_validate_and_round_trip() {
    use daw_model::limits::{MAX_COLOR_RGB, MAX_MARKERS, MAX_NAME_BYTES, MAX_SONG_TICKS};
    use daw_model::{Marker, validate_marker};

    let mut song = minimal_valid_song();
    let mut json = serde_json::to_value(&song).unwrap();
    json.as_object_mut().unwrap().remove("markers");
    assert_eq!(
        serde_json::from_value::<SongState>(json).unwrap(),
        song,
        "a song from before markers loads"
    );

    let good = Marker {
        tick: 3_840,
        name: "Chorus".into(),
        color_rgb: 0x00D9_A438,
        deleted: false,
    };
    assert!(validate_marker(&good).is_ok());

    // Empty name, oversized name, NUL byte, tick > MAX_SONG_TICKS, color > MAX_COLOR_RGB fail.
    assert!(
        validate_marker(&Marker {
            name: String::new(),
            ..good.clone()
        })
        .is_err()
    );
    assert!(
        validate_marker(&Marker {
            name: "a".repeat(MAX_NAME_BYTES + 1),
            ..good.clone()
        })
        .is_err()
    );
    assert!(
        validate_marker(&Marker {
            name: "a\0b".into(),
            ..good.clone()
        })
        .is_err()
    );
    assert!(
        validate_marker(&Marker {
            tick: MAX_SONG_TICKS + 1,
            ..good.clone()
        })
        .is_err()
    );
    assert!(
        validate_marker(&Marker {
            color_rgb: MAX_COLOR_RGB + 1,
            ..good.clone()
        })
        .is_err()
    );

    // Song-level MAX_MARKERS cap counts only active markers.
    for i in 0..MAX_MARKERS {
        let mut bytes = [0u8; 16];
        bytes[14..16].copy_from_slice(&(i as u16 + 1).to_be_bytes());
        song.markers
            .insert(EntityId::from_bytes(bytes), good.clone());
    }
    assert!(validate_song(&song).is_ok());
    // Tombstoned marker does not exceed MAX_MARKERS.
    let deleted_id = EntityId::from_bytes([0xFE; 16]);
    song.markers.insert(
        deleted_id,
        Marker {
            deleted: true,
            ..good.clone()
        },
    );
    assert!(validate_song(&song).is_ok());
    // One more active marker exceeds MAX_MARKERS.
    song.markers.insert(EntityId::from_bytes([0xFF; 16]), good);
    assert!(matches!(
        validate_song(&song),
        Err(ValidationError::TableLimitExceeded {
            table: "markers",
            ..
        })
    ));
}

fn swing_groove() -> Groove {
    Groove {
        name: "Swing".into(),
        base_ticks: 240,
        steps: vec![step(0, 10), step(40, -12)],
        quantize_bp: 0,
        timing_bp: 10_000,
        random_bp: 0,
        velocity_bp: 10_000,
        deleted: false,
    }
}

fn step(tick_offset: i16, velocity_delta: i8) -> GrooveStep {
    GrooveStep {
        tick_offset,
        velocity_delta,
    }
}

#[test]
fn grooves_validate_and_old_songs_load() {
    let song = minimal_valid_song();
    let mut json = serde_json::to_value(&song).unwrap();
    json.as_object_mut().unwrap().remove("grooves");
    let meta = json["meta"].as_object_mut().unwrap();
    meta.remove("default_groove_id");
    meta.remove("groove_amount_bp");
    for track in json["tracks"].as_object_mut().unwrap().values_mut() {
        track.as_object_mut().unwrap().remove("groove_mode");
    }
    assert_eq!(serde_json::from_value::<SongState>(json).unwrap(), song);

    let good = swing_groove();
    assert!(validate_groove(&good).is_ok());
    for bad in [
        Groove {
            name: String::new(),
            ..good.clone()
        },
        Groove {
            name: "a".repeat(MAX_NAME_BYTES + 1),
            ..good.clone()
        },
        Groove {
            base_ticks: 0,
            ..good.clone()
        },
        Groove {
            base_ticks: 200,
            ..good.clone()
        },
        Groove {
            steps: vec![],
            ..good.clone()
        },
        Groove {
            steps: vec![step(0, 0); MAX_GROOVE_STEPS + 1],
            ..good.clone()
        },
        Groove {
            steps: vec![step(481, 0)],
            ..good.clone()
        },
        Groove {
            steps: vec![step(-481, 0)],
            ..good.clone()
        },
        Groove {
            steps: vec![step(0, -128)],
            ..good.clone()
        },
        Groove {
            quantize_bp: 10_001,
            ..good.clone()
        },
        Groove {
            timing_bp: 10_001,
            ..good.clone()
        },
        Groove {
            random_bp: 10_001,
            ..good.clone()
        },
        Groove {
            velocity_bp: 10_001,
            ..good.clone()
        },
        Groove {
            velocity_bp: -10_001,
            ..good.clone()
        },
        Groove {
            velocity_bp: i16::MIN,
            ..good.clone()
        },
    ] {
        assert!(validate_groove(&bad).is_err(), "{bad:?}");
    }

    let mut song = song;
    song.meta.groove_amount_bp = MAX_GROOVE_AMOUNT_BP + 1;
    assert!(validate_song(&song).is_err());
    song.meta.groove_amount_bp = MAX_GROOVE_AMOUNT_BP;
    // A default groove that is gone is no error.
    song.meta.default_groove_id = Some(make_id(99));
    for i in 0..MAX_GROOVES as u8 {
        song.grooves.insert(make_id(i), good.clone());
    }
    let deleted = Groove {
        deleted: true,
        ..good.clone()
    };
    song.grooves.insert(make_id(200), deleted);
    assert!(validate_song(&song).is_ok());
    song.grooves.insert(make_id(201), good);
    let error = validate_song(&song).unwrap_err();
    assert!(matches!(
        error,
        ValidationError::TableLimitExceeded {
            table: "grooves",
            ..
        }
    ));
}

#[test]
fn a_groove_shifts_quantizes_and_accents() {
    let groove = swing_groove();
    let id = make_id(7);
    let at = |groove: &Groove, amount, tick| groove_note(groove, amount, id, tick, 100);

    assert_eq!(at(&groove, 10_000, 0), (0, 110));
    assert_eq!(at(&groove, 10_000, 240), (280, 88));
    // Loose playing keeps its distance from the grid, and belongs to the nearest step.
    assert_eq!(at(&groove, 10_000, 230), (270, 88));
    assert_eq!(at(&groove, 10_000, 119), (119, 110));
    assert_eq!(at(&groove, 10_000, 120), (160, 88));
    assert_eq!(at(&groove, 5_000, 240), (260, 94));
    assert_eq!(at(&groove, 13_000, 240), (292, 85));
    let half = Groove {
        timing_bp: 5_000,
        velocity_bp: -5_000,
        ..groove.clone()
    };
    assert_eq!(at(&half, 10_000, 240), (260, 106));
    let tight = Groove {
        quantize_bp: 10_000,
        ..groove.clone()
    };
    assert_eq!(at(&tight, 10_000, 230), (280, 88));
    // At an amount of 0% only the quantization is left.
    assert_eq!(at(&groove, 0, 230), (230, 100));
    assert_eq!(at(&tight, 0, 230), (240, 100));

    // Nothing leaves its range.
    let early = Groove {
        steps: vec![step(-480, -127)],
        ..groove.clone()
    };
    assert_eq!(groove_note(&early, 13_000, id, 0, 1), (0, 1));
    let late = Groove {
        steps: vec![step(480, 127)],
        ..groove.clone()
    };
    assert_eq!(
        groove_note(&late, 13_000, id, MAX_SONG_TICKS, 127),
        (MAX_SONG_TICKS, 127)
    );
    // An invalid groove does nothing.
    let empty = Groove {
        steps: vec![],
        ..groove.clone()
    };
    assert_eq!(at(&empty, 10_000, 240), (240, 100));
    let no_grid = Groove {
        base_ticks: 0,
        ..groove
    };
    assert_eq!(at(&no_grid, 10_000, 240), (240, 100));
}

#[test]
fn random_groove_timing_is_fixed_per_note_and_evenly_spread() {
    let groove = Groove {
        steps: vec![step(0, 0)],
        random_bp: 10_000,
        ..swing_groove()
    };
    let shifts: Vec<i64> = (0..4_000u32)
        .map(|n| {
            let mut bytes = [0; 16];
            bytes[12..].copy_from_slice(&n.to_be_bytes());
            let id = EntityId::from_bytes(bytes);
            let shifted = groove_note(&groove, 10_000, id, 9_600, 100);
            assert_eq!(shifted, groove_note(&groove, 10_000, id, 9_600, 100));
            assert_eq!(shifted.1, 100);
            shifted.0 as i64 - 9_600
        })
        .collect();
    assert!(shifts.iter().all(|s| s.abs() <= MAX_GROOVE_RANDOM_TICKS));
    assert!(shifts.iter().collect::<BTreeSet<_>>().len() > 55);
    let mean = shifts.iter().sum::<i64>() as f64 / shifts.len() as f64;
    assert!(mean.abs() < 1.5, "mean shift {mean}");
    // Frozen: another value would change how existing songs sound.
    let frozen: Vec<_> = [0, 240, 3_840]
        .map(|tick| groove_note(&groove, 10_000, make_id(7), tick + 960, 100).0)
        .to_vec();
    assert_eq!(frozen, [948, 1179, 4771]);
}

#[test]
fn a_grooved_note_stays_in_its_clip() {
    let id = make_id(7);
    let note = |start_tick| Note {
        clip_id: make_id(8),
        start_tick,
        length_ticks: 100,
        pitch: 60,
        velocity: 100,
        deleted: false,
    };
    let window = ClipWindow {
        start_tick: 960,
        offset_ticks: 480,
        length_ticks: 960,
    };
    let shifted = |offset, start, window| {
        let groove = Groove {
            steps: vec![step(offset, 0)],
            ..swing_groove()
        };
        groove_clip_note(&groove, 10_000, id, &note(start), window).map(|(tick, _)| tick)
    };
    assert_eq!(shifted(40, 480, window), Some(520));
    assert_eq!(
        shifted(-40, 480, window),
        Some(480),
        "not before the window"
    );
    assert_eq!(shifted(480, 1_430, window), Some(1_439), "not after it");
    assert_eq!(shifted(40, 479, window), None, "silent before the window");
    assert_eq!(shifted(-40, 1_440, window), None, "silent after it");
    assert_eq!(
        shifted(
            0,
            480,
            ClipWindow {
                length_ticks: 0,
                ..window
            }
        ),
        None
    );
    let at_the_end = ClipWindow {
        start_tick: MAX_SONG_TICKS,
        ..window
    };
    assert_eq!(shifted(40, 480, at_the_end), Some(480));
    assert_eq!(shifted(0, 481, at_the_end), None);
}

#[test]
fn a_track_resolves_its_groove() {
    let mut song = minimal_valid_song();
    let (a, b) = (make_id(10), make_id(11));
    song.grooves.insert(a, swing_groove());
    let other = Groove {
        name: "Other".into(),
        ..swing_groove()
    };
    song.grooves.insert(b, other);
    let mut track = song.tracks[&make_id(1)].clone();
    let name =
        |song: &SongState, track: &Track| effective_groove(song, track).map(|g| g.name.clone());

    assert_eq!(name(&song, &track), None);
    song.meta.default_groove_id = Some(a);
    assert_eq!(name(&song, &track).as_deref(), Some("Swing"));
    track.groove_mode = GrooveMode::None;
    assert_eq!(name(&song, &track), None);
    track.groove_mode = GrooveMode::Custom(b);
    assert_eq!(name(&song, &track).as_deref(), Some("Other"));
    song.grooves.get_mut(&b).unwrap().deleted = true;
    assert_eq!(name(&song, &track), None, "straight, not the default");
}

/// Also writes the web app's copy, which `web/src/contracts` imports.
#[test]
fn factory_grooves_are_valid_and_match_their_vectors() {
    let grooves = factory_grooves();
    assert_eq!(grooves.len(), 20);
    let names: BTreeSet<_> = grooves
        .iter()
        .map(|f| f.groove.name.to_lowercase())
        .collect();
    assert_eq!(names.len(), grooves.len(), "names are unique");
    for f in &grooves {
        validate_groove(&f.groove).unwrap();
        let does_something = |s: &GrooveStep| s.tick_offset != 0 || s.velocity_delta != 0;
        assert!(
            f.groove.steps.iter().any(does_something),
            "{}",
            f.groove.name
        );
    }
    let late = |name: &str| factory_groove(name).unwrap().groove.steps[1].tick_offset;
    assert_eq!(late("MPC 16 Swing 54"), 19);
    assert_eq!(late("mpc 16 swing 58"), 38);
    assert_eq!(late("MPC 16 Swing 70"), 96);
    assert_eq!(late("MPC 8 Swing 62"), 115);

    let rendered = format!("{}\n", serde_json::to_string_pretty(&grooves).unwrap());
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/vectors/factory_grooves_v1.json");
    if std::env::var("UPDATE_VECTORS").as_deref() == Ok("1") {
        std::fs::write(&path, &rendered).unwrap();
    } else {
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            rendered,
            "factory_grooves_v1.json drifted; run UPDATE_VECTORS=1 cargo test -p daw-model"
        );
    }
}
