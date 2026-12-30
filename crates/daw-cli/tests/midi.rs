//! `daw import` of MIDI files and `daw export-midi` (ADR 0009 §2.10, BEN-96).

mod common;

use common::{Sandbox, actor, eid, offline_workspace};
use daw_crdt::{CrdtStore, materialize};
use daw_model::{FiniteF32, PluginInstance, Rank, SongState, Track, TrackKind};
use serde_json::{Value, json};

/// 90 BPM, 3/4, two beats of bass with running status and a sustain pedal, and a kick.
const TUNE: &[u8] = include_bytes!("../../../fixtures/midi/format1_480ppq.mid");
/// A piano note and a snare on one track.
const JAM: &[u8] = include_bytes!("../../../fixtures/midi/format0_96ppq.mid");

/// A Master and an empty synth track.
fn song() -> SongState {
    let (mut s, _) = materialize(&CrdtStore::new_seeded(actor(9), eid(1), eid(2)));
    let track = |name: &str, kind| Track {
        name: name.into(),
        kind,
        rank: Rank::first(),
        color_rgb: 0,
        gain_db: FiniteF32::ZERO,
        pan: FiniteF32::ZERO,
        mute: false,
        solo: false,
        output_track_id: Some(eid(1)),
        groove_mode: Default::default(),
        deleted: false,
    };
    s.tracks.insert(eid(10), track("Keys", TrackKind::Midi));
    s.tracks.insert(eid(11), track("Vox", TrackKind::Audio));
    let synth = PluginInstance {
        track_id: eid(10),
        slot_rank: Rank::first(),
        plugin_uri: "daw://builtin/synth".into(),
        bypass: false,
        deleted: false,
        sidechain_track_id: None,
        sidechain_pre_fader: false,
    };
    s.plugins.insert(eid(12), synth);
    s
}

fn file(sandbox: &Sandbox, name: &str, bytes: &[u8]) -> String {
    let path = sandbox.ws().join("..").join(name);
    std::fs::write(&path, bytes).unwrap();
    path.display().to_string()
}

fn notes(path: &str) -> Vec<Vec<(u64, u64, u8, u8)>> {
    let file = daw_midi::parse(&std::fs::read(path).unwrap()).unwrap();
    let tracks = file.tracks.iter().filter(|t| !t.notes.is_empty());
    tracks
        .map(|t| {
            let notes = t.notes.iter();
            notes
                .map(|n| (n.start_tick, n.end_tick, n.pitch, n.velocity))
                .collect()
        })
        .collect()
}

#[test]
fn a_file_becomes_tracks_and_comes_back() {
    let sandbox = Sandbox::new();
    offline_workspace(&sandbox, &song());
    let tune = file(&sandbox, "tune.mid", TUNE);
    let imported = sandbox.ok(&["import", &tune, "--at-bar", "1"]);
    assert_eq!(imported["notes"], 3);
    assert_eq!(imported["skipped_controllers"], true);
    assert_eq!(imported["tempo_changes"], 1);
    assert_eq!(imported["time_signature"], json!([3, 4]));
    let summary: Vec<_> = imported["clips"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            (
                c["name"].as_str().unwrap(),
                c["instrument"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(summary, [("Bass", "synth"), ("tune 2", "drums")]);

    let song_file = sandbox.read("song.toml");
    assert!(song_file.contains("90"), "{song_file}");
    let bass = [(0, 960, 0x28, 0x50), (960, 1_920, 0x2B, 0x51)].to_vec();
    let kick = [(0, 480, 0x24, 0x7F)].to_vec();
    let out = file(&sandbox, "out.mid", b"");
    let exported = sandbox.ok(&["export-midi", "--out", &out]);
    assert_eq!(
        (&exported["tracks"], &exported["notes"]),
        (&json!(2), &json!(3))
    );
    assert_eq!(notes(&out), [bass.clone(), kick]);
    let clip = imported["clips"][0]["clip_id"].as_str().unwrap();
    sandbox.ok(&["export-midi", "--out", &out, "--clip", clip]);
    assert_eq!(notes(&out), std::slice::from_ref(&bass));

    // The song has clips now, so its tempo stays. A file with one track goes where it is told.
    let again = sandbox.ok(&["import", &out, "--track", "Keys", "--at-ticks", "5760"]);
    assert_eq!(again["tempo_changes"], Value::Null);
    assert_eq!(again["clips"][0]["new_track"], false);
    sandbox.ok(&["export-midi", "--out", &out, "--track", "Keys"]);
    let later: Vec<_> = bass
        .iter()
        .map(|n| (n.0 + 5760, n.1 + 5760, n.2, n.3))
        .collect();
    assert_eq!(notes(&out), [later]);
    // Nothing of it is synced yet.
    let error = sandbox.fails(2, &["export-midi", "--out", &out, "--synced"]);
    assert_eq!(error["code"], "midi");
}

#[test]
fn a_format_0_file_is_split_by_channel() {
    let sandbox = Sandbox::new();
    offline_workspace(&sandbox, &song());
    let jam = file(&sandbox, "jam.mid", JAM);
    let imported = sandbox.ok(&["import", &jam, "--at-samples", "24000"]);
    assert_eq!(imported["start_tick"], 960);
    let names: Vec<_> = imported["clips"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| &c["name"])
        .collect();
    assert_eq!(names, ["Jam ch 1", "Jam drums"]);
    let out = file(&sandbox, "out.mid", b"");
    sandbox.ok(&["export-midi", "--out", &out]);
    let expected = [vec![(960, 1_920, 0x3C, 100)], vec![(960, 1_920, 0x26, 90)]];
    assert_eq!(notes(&out), expected);
}

#[test]
fn a_file_that_does_not_fit_changes_nothing() {
    let sandbox = Sandbox::new();
    offline_workspace(&sandbox, &song());
    let before = common::all_files(&sandbox.ws());
    let tune = file(&sandbox, "tune.mid", TUNE);
    let cut = file(&sandbox, "cut.mid", &TUNE[..TUNE.len() - 6]);
    let wrong = file(&sandbox, "wrong.midi", b"not a MIDI file");
    let huge = file(&sandbox, "huge.mid", &vec![0; daw_midi::MAX_FILE_BYTES + 1]);
    for (args, code) in [
        (&["import", &cut, "--at-bar", "1"][..], "midi"),
        (&["import", &wrong, "--at-bar", "1"], "midi"),
        (&["import", &huge, "--at-bar", "1"], "file_too_large"),
        (&["import", "gone.mid", "--at-bar", "1"], "no_file"),
        (&["import", &tune, "--at-ticks", "99999999"], "midi"),
        (
            &["import", &tune, "--track", "Keys", "--at-bar", "1"],
            "several_tracks",
        ),
        (
            &["import", &tune, "--track", "Vox", "--at-bar", "1"],
            "not_an_instrument_track",
        ),
        (
            &["import", &tune, "--track", "Keys", "--pad", "kick"],
            "usage",
        ),
        (&["import", "x.wav", "--at-bar", "1"], "usage"),
        (&["export-midi", "--out", &cut], "midi"),
        (
            &["export-midi", "--out", &cut, "--clip", "zzz"],
            "unknown_clip",
        ),
    ] {
        assert_eq!(sandbox.fails(2, args)["code"], code, "{args:?}");
    }
    let files = |files: Vec<(std::path::PathBuf, Vec<u8>)>| -> Vec<_> {
        let is_edit = |p: &std::path::Path| p.extension().is_some_and(|e| e == "toml");
        files.into_iter().filter(|(p, _)| is_edit(p)).collect()
    };
    assert_eq!(files(common::all_files(&sandbox.ws())), files(before));
}
