//! Song Markers TOML projection & `--section` CLI tests (PRD 0013 §2.4, BEN-49).

mod common;

use common::{Sandbox, actor, eid, offline_workspace};
use daw_crdt::{CrdtStore, compute_asset_hash, materialize};
use daw_model::{
    AssetHash, AudioAsset, AudioCodec, Clip, ClipKind, FiniteF32, Marker, Rank, SongState,
    TimelinePos, Track, TrackKind,
};

fn song_with_sections(sandbox: &Sandbox) -> SongState {
    let (mut s, _) = materialize(&CrdtStore::new_seeded(actor(9), eid(1), eid(2)));
    // 8 bars at 120 BPM (4/4) = 8 * 96_000 = 768_000 samples (8 chunks of 96_000)
    let frames = 768_000usize;
    let mut x = 7u32;
    let mut gen_chan = || -> Vec<f32> {
        (0..frames)
            .map(|i| {
                x = x.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                // Distinct amplitude per 2-bar section so each section has distinct LUFS/SHA.
                let section = i / 192_000;
                let amp = 0.05 * (section as f32 + 1.0);
                (((x >> 8) as f32 / 16_777_216.0) - 0.5) * amp
            })
            .collect()
    };
    let channels = [gen_chan(), gen_chan()];
    let chunk_hashes = (0..frames)
        .step_by(96_000)
        .map(|start| {
            let end = (start + 96_000).min(frames);
            let bytes: Vec<u8> = channels
                .iter()
                .flat_map(|c| &c[start..end])
                .flat_map(|v| v.to_le_bytes())
                .collect();
            sandbox.cache_chunk(&bytes)
        })
        .collect();
    let mut asset = AudioAsset {
        hash: AssetHash::ZERO,
        sample_rate_hz: 48_000,
        channels: 2,
        total_samples: frames as u64,
        chunk_hashes,
        peaks_hash: AssetHash::ZERO,
        codec: AudioCodec::PcmF32Le,
    };
    asset.hash = compute_asset_hash(&asset);
    s.audio_assets.insert(asset.hash, asset.clone());
    s.tracks.insert(
        eid(10),
        Track {
            name: "Drums".into(),
            kind: TrackKind::Audio,
            rank: Rank::first(),
            color_rgb: 0xd94f5c,
            gain_db: FiniteF32::ZERO,
            pan: FiniteF32::ZERO,
            mute: false,
            solo: false,
            output_track_id: Some(eid(1)),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    s.clips.insert(
        eid(20),
        Clip {
            track_id: eid(10),
            name: "Full".into(),
            start: TimelinePos::Ticks(0),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: asset.hash,
                asset_offset_samples: 0,
                length_samples: frames as u64,
                gain_db: FiniteF32::ZERO,
                fade_in_samples: 0,
                fade_out_samples: 0,
            },
            deleted: false,
        },
    );
    // Bars 1..3 = Intro (0..7680), Bars 3..5 = Verse (7680..15360), Bars 5..9 = Chorus (15360..end)
    s.markers.insert(
        eid(30),
        Marker {
            tick: 0,
            name: "Intro".into(),
            color_rgb: 0x3b82f6,
            deleted: false,
        },
    );
    s.markers.insert(
        eid(31),
        Marker {
            tick: 7_680,
            name: "Verse".into(),
            color_rgb: 0x2ea86f,
            deleted: false,
        },
    );
    s.markers.insert(
        eid(32),
        Marker {
            tick: 15_360,
            name: "Chorus".into(),
            color_rgb: 0xd9a438,
            deleted: false,
        },
    );
    s
}

#[test]
fn markers_round_trip_with_zero_diff_and_section_matches_bars_bit_for_bit() {
    let sandbox = Sandbox::new();
    let state = song_with_sections(&sandbox);
    offline_workspace(&sandbox, &state);

    // 0 diff writes right after pull/projection.
    let diff = sandbox.ok(&["diff"]);
    assert_eq!(diff["write_count"], 0);

    // `daw analyze --section` matches `--bars` bit-for-bit.
    let by_section = sandbox.ok(&["analyze", "--section", "Verse", "--offline"]);
    let by_bars = sandbox.ok(&["analyze", "--bars", "3..5", "--offline"]);
    assert_eq!(by_section, by_bars);

    // `daw render --section` matches `--bars` SHA-256 bit-for-bit.
    let render_section = sandbox.ok(&["render", "--section", "Verse", "--offline"]);
    let render_bars = sandbox.ok(&["render", "--bars", "3..5", "--offline"]);
    assert_eq!(
        render_section["render_sha256"],
        render_bars["render_sha256"]
    );
    assert_eq!(render_section["start_sample"], render_bars["start_sample"]);
    assert_eq!(render_section["end_sample"], render_bars["end_sample"]);

    // Last marker runs through song_end (bars 5..9).
    let chorus_section = sandbox.ok(&["analyze", "--section", "Chorus", "--offline"]);
    let chorus_bars = sandbox.ok(&["analyze", "--bars", "5..9", "--offline"]);
    assert_eq!(chorus_section, chorus_bars);
}

#[test]
fn same_tick_markers_end_at_first_strictly_greater_tick() {
    let sandbox = Sandbox::new();
    let mut state = song_with_sections(&sandbox);
    // Add another marker at the exact same tick as Verse (7680).
    state.markers.insert(
        eid(33),
        Marker {
            tick: 7_680,
            name: "Drop".into(),
            color_rgb: 0xe07a3c,
            deleted: false,
        },
    );
    offline_workspace(&sandbox, &state);

    let verse = sandbox.ok(&["render", "--section", "Verse", "--offline"]);
    let drop = sandbox.ok(&["render", "--section", "Drop", "--offline"]);
    let bars = sandbox.ok(&["render", "--bars", "3..5", "--offline"]);
    assert_eq!(verse["render_sha256"], bars["render_sha256"]);
    assert_eq!(drop["render_sha256"], bars["render_sha256"]);
}

#[test]
fn duplicate_and_unknown_sections_fail_clearly() {
    let sandbox = Sandbox::new();
    let mut state = song_with_sections(&sandbox);
    state.markers.insert(
        eid(34),
        Marker {
            tick: 23_040,
            name: "Chorus".into(),
            color_rgb: 0x8b5cf6,
            deleted: false,
        },
    );
    offline_workspace(&sandbox, &state);

    let dup = sandbox.fails(2, &["analyze", "--section", "Chorus", "--offline"]);
    assert_eq!(dup["code"], "ambiguous_section");
    let msg = dup["message"].as_str().unwrap();
    assert!(msg.contains("15360") && msg.contains("23040"), "{msg}");

    let missing = sandbox.fails(2, &["analyze", "--section", "Bridge", "--offline"]);
    assert_eq!(missing["code"], "section_not_found");
    let msg = missing["message"].as_str().unwrap();
    assert!(msg.contains("Bridge") && msg.contains("Intro"), "{msg}");
}

#[test]
fn compare_resolves_section_from_local_workspace() {
    let sandbox = Sandbox::new();
    let state = song_with_sections(&sandbox);
    offline_workspace(&sandbox, &state);

    // Add a brand-new local marker "Bridge" at bar 7 (tick 23040) that does not exist in synced.
    let mut song_toml = sandbox.read("song.toml");
    song_toml.push_str("\n[[markers]]\nbar = 7\nname = \"Bridge\"\n");
    sandbox.write("song.toml", &song_toml);

    let cmp = sandbox.ok(&["compare", "--section", "Bridge", "--offline"]);
    assert_eq!(cmp["local"]["start_sample"], 576_000);
    assert_eq!(cmp["local"]["end_sample"], 768_000);
    assert_eq!(cmp["synced"]["start_sample"], 576_000);
    assert_eq!(cmp["synced"]["end_sample"], 768_000);
}
