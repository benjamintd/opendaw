//! Pushes that take several batches, and the warnings of `diff` and `push` (PRD 0017 §3.4, §3.6).

mod common;

use common::{Mock, NEW_EDITOR, Sandbox, eid};
use daw_crdt::{BatchAck, CellKey, CellValue, ChangeBatch, TableId, materialize, track_field};
use daw_model::SongState;
use serde_json::{Value, json};

/// Master and tempo exist, so this many new writes make up the song of the trial.
const TRIAL_WRITES: usize = 7_774;

/// Tracks with a synth, clips and notes, and automation: this many writes.
fn write_song(sandbox: &Sandbox, writes: usize) {
    // A track is 10 writes, a plugin 5, a parameter 1, a clip 8, a point 5 and a note 1.
    const TRACKS: usize = 9;
    const CLIPS: usize = 10;
    const POINTS: usize = 288;
    let fixed = TRACKS * (10 + 5 + 1 + CLIPS * 8) + POINTS * 5;
    let mut notes_left = writes - fixed;
    std::fs::create_dir_all(sandbox.ws().join("automation")).unwrap();
    for t in 0..TRACKS {
        let track = format!("3f2a9c01-7d1e-4b52-9a63-{t:012x}");
        let mut text = format!(
            "id = \"{track}\"\nname = \"Part {t}\"\nkind = \"midi\"\noutput_track = \"Master\"\n\n[[plugins]]\nplugin_uri = \"daw://builtin/synth\"\n[plugins.params]\ncutoff_hz = 900.0\n"
        );
        for c in 0..CLIPS {
            let clips_left = (TRACKS - t) * CLIPS - c;
            let notes = notes_left.div_ceil(clips_left);
            notes_left -= notes;
            text.push_str(&format!(
                "\n[[clips]]\nname = \"C{c}\"\nstart_ticks = {}\nlength_ticks = 15360\nnotes = [\n",
                c * 15_360
            ));
            for n in 0..notes {
                let (tick, pitch) = (n * 120, 36 + (n * 7 + t) % 48);
                text.push_str(&format!(
                    "  {{ start_tick = {tick}, length_ticks = 120, pitch = {pitch}, velocity = 100 }},\n"
                ));
            }
            text.push_str("]\n");
        }
        sandbox.write(&format!("tracks/part{t}.toml"), &text);
        let mut points = format!("track_id = \"{track}\"\n");
        for p in 0..POINTS / TRACKS {
            points.push_str(&format!(
                "\n[[points]]\ntarget = \"track_gain\"\ntick = {}\nvalue = -3.0\n",
                p * 960
            ));
        }
        sandbox.write(&format!("automation/part{t}.toml"), &points);
    }
    assert_eq!(notes_left, 0);
}

fn live(mock: &Mock) -> (usize, usize, usize, usize) {
    let (state, _): (SongState, _) = materialize(&mock.song().store);
    (
        state.tracks.values().filter(|t| !t.deleted).count(),
        state.clips.values().filter(|c| !c.deleted).count(),
        state.notes.values().filter(|n| !n.deleted).count(),
        state
            .automation_points
            .values()
            .filter(|p| !p.deleted)
            .count(),
    )
}

/// What `live` counts in a song of so many writes.
fn song_of(writes: usize) -> (usize, usize, usize, usize) {
    (10, 90, writes - 9 * 96 - 288 * 5, 288)
}

fn codes(output: &Value) -> Vec<&str> {
    let list = output["warnings"].as_array().unwrap();
    list.iter().map(|w| w["code"].as_str().unwrap()).collect()
}

#[test]
fn a_whole_song_goes_in_with_one_push_and_out_with_one_revert() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    sandbox.pull(&mock);
    write_song(&sandbox, TRIAL_WRITES);
    assert_eq!(sandbox.ok(&["diff"])["write_count"], TRIAL_WRITES);
    let pushed = sandbox.ok(&["push", "-m", "Whole song"]);
    assert_eq!(
        (
            &pushed["write_count"],
            &pushed["applied_count"],
            &pushed["warnings"]
        ),
        (&json!(TRIAL_WRITES), &json!(TRIAL_WRITES), &json!([]))
    );
    assert_eq!(pushed["batch_count"], 8);
    // Parents go first: each ack of the mock warns about those that are missing at that moment.
    assert_eq!(mock.song().warned, 0);
    assert_eq!(live(&mock), song_of(TRIAL_WRITES));
    assert_eq!(sandbox.ok(&["diff"])["write_count"], 0);

    let history = sandbox.ok(&["history"]);
    let entries = history["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(
        (
            &entries[0]["batch_id"],
            &entries[0]["batch_count"],
            &entries[0]["applied_count"]
        ),
        (&pushed["batch_id"], &json!(8), &json!(TRIAL_WRITES))
    );
    let text = sandbox.run(&["history"]).stdout;
    assert!(text.contains("Whole song (in 8 parts)"), "{text}");

    let reverted = sandbox.ok(&["revert", pushed["batch_id"].as_str().unwrap()]);
    assert_eq!(reverted["skipped_conflicts"], 0);
    assert_eq!(live(&mock), (1, 0, 0, 0));
    let (state, _) = materialize(&mock.song().store);
    assert!(state.plugins.values().all(|p| p.deleted));
    assert_eq!(sandbox.ok(&["diff"])["write_count"], 0);
    assert_eq!(
        sandbox.ok(&["history"])["entries"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn a_push_that_stops_halfway_says_so_and_the_next_one_finishes_it() {
    const WRITES: usize = 3_500;
    // The connection is lost before a batch arrives, or after it did.
    for ack_lost in [false, true] {
        let (mock, sandbox) = (Mock::start(), Sandbox::new());
        sandbox.pull(&mock);
        write_song(&sandbox, WRITES);
        // With a lost ack the third batch is committed, but no answer gets through.
        mock.song().offline_after = Some(3);
        mock.song().drop_ack_of = ack_lost.then_some(3);
        let e = sandbox.fails(1, &["push", "-m", "Whole song"]);
        let done = if ack_lost { 2 } else { 3 };
        assert_eq!(e["code"], "network");
        assert_eq!(
            (
                &e["details"]["progress"]["batches_done"],
                &e["details"]["progress"]["batches"]
            ),
            (&json!(done), &json!(4)),
            "{e}"
        );
        assert_eq!(e["details"]["progress"]["writes"], WRITES);
        let text = e["message"].as_str().unwrap();
        assert!(text.contains(&format!("{done} of the 4 parts")), "{text}");
        assert_eq!(mock.song().head, 1 + 3);
        assert_eq!(sandbox.fails(2, &["pull"])["code"], "dirty_workspace");

        // An edit made in between is a push of its own.
        mock.song().offline_after = None;
        mock.song().drop_ack_of = None;
        sandbox.edit("song.toml", "bpm_milli = 120000", "bpm_milli = 92000");
        let resumed = sandbox.ok(&["push", "-m", "Slower"]);
        assert_eq!(resumed["resent_batch_id"], e["details"]["pending_batch_id"]);
        assert_eq!(resumed["write_count"], 1);
        assert_eq!(live(&mock), song_of(WRITES));
        let history = sandbox.ok(&["history"]);
        let rows: Vec<(&str, u64)> = history["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| {
                (
                    e["label"].as_str().unwrap(),
                    e["applied_count"].as_u64().unwrap(),
                )
            })
            .collect();
        assert_eq!(rows, [("Slower", 1), ("Whole song", WRITES as u64)]);
        assert_eq!(sandbox.ok(&["diff"])["write_count"], 0);

        let id = history["entries"][1]["batch_id"].as_str().unwrap();
        sandbox.ok(&["revert", id]);
        assert_eq!(live(&mock), (1, 0, 0, 0));
        assert!(sandbox.read("song.toml").contains("bpm_milli = 92000"));
    }
}

#[test]
fn a_token_replaced_halfway_finishes_the_push_as_a_group_of_its_own() {
    const WRITES: usize = 3_500;
    let (mock, mut sandbox) = (Mock::start(), Sandbox::new());
    sandbox.pull(&mock);
    write_song(&sandbox, WRITES);
    mock.song().offline_after = Some(2);
    sandbox.fails(1, &["push", "-m", "Whole song"]);
    mock.song().offline_after = None;
    sandbox.token = Some(NEW_EDITOR.into());
    assert_eq!(sandbox.ok(&["push", "-m", "Rest"])["batch_count"], 2);
    assert_eq!(live(&mock), song_of(WRITES));
    let history = sandbox.ok(&["history"]);
    let entries = history["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    for entry in entries {
        assert_eq!(entry["batch_count"], 2);
        sandbox.ok(&["revert", entry["group_id"].as_str().unwrap()]);
    }
    assert_eq!(live(&mock), (1, 0, 0, 0));
}

#[test]
fn diff_and_push_give_the_same_warnings_and_need_none_from_the_server() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    mock.song().without_warnings = true;
    sandbox.pull(&mock);
    for n in 0..17 {
        sandbox.write(
            &format!("tracks/s{n}.toml"),
            &format!("name = \"S{n}\"\nkind = \"midi\"\n[[plugins]]\nplugin_uri = \"daw://builtin/synth\"\n"),
        );
    }
    sandbox.write(
        "tracks/later.toml",
        "name = \"Later\"\n[[plugins]]\nplugin_uri = \"daw://builtin/later\"\n",
    );
    let diff = sandbox.ok(&["diff"]);
    let mut seen = codes(&diff);
    seen.sort_unstable();
    assert_eq!(seen, ["instance_limit", "unknown_plugin"]);
    let text = sandbox.run(&["diff"]).stdout;
    assert!(
        text.contains("the song has 17 active Synth plugins and 16 can play"),
        "{text}"
    );
    let pushed = sandbox.ok(&["push", "-m", "Many"]);
    let mut seen = codes(&pushed);
    seen.sort_unstable();
    assert_eq!(seen, ["instance_limit", "unknown_plugin"]);
    assert_eq!(pushed["applied_count"], 18 * 15);
}

#[test]
fn a_parent_deleted_by_someone_else_is_a_warning() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    sandbox.pull(&mock);
    sandbox.write("tracks/a.toml", "name = \"A\"\nkind = \"midi\"\n");
    sandbox.ok(&["push", "-m", "A"]);
    let file = sandbox.track_file("a-");
    let (state, _) = materialize(&mock.song().store);
    let track = *state.tracks.iter().find(|(_, t)| t.name == "A").unwrap().0;
    let key = CellKey::new(TableId::Track, track, track_field::DELETED);
    mock.song()
        .collaborator_edit(vec![(key, CellValue::Bool(true))], 0);
    let clip = "\n[[clips]]\nname = \"C\"\nstart_ticks = 0\nlength_ticks = 960\nnotes = []\n";
    sandbox.write(&file, &format!("{}{clip}", sandbox.read(&file)));
    assert_eq!(codes(&sandbox.ok(&["diff"])), [""; 0]);
    assert_eq!(
        codes(&sandbox.ok(&["push", "-m", "Clip"])),
        ["missing_parent"]
    );
}

#[test]
fn a_second_tempo_on_one_tick_is_refused_but_old_songs_keep_theirs() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    sandbox.pull(&mock);
    let song = sandbox.read("song.toml");
    let with = |tick: u32| format!("{song}\n[[tempo_events]]\ntick = {tick}\nbpm_milli = 92000\n");
    sandbox.write("song.toml", &with(0));
    for args in [&["diff"][..], &["push", "-m", "Tempo"]] {
        let e = sandbox.fails(2, args);
        assert_eq!(e["code"], "invalid_workspace");
        let text = e["message"].as_str().unwrap();
        let there = format!("tick 0 already has tempo event {} with 120 BPM", eid(2));
        assert!(text.contains(&there), "{text}");
    }
    sandbox.write("song.toml", &with(960));
    sandbox.ok(&["push", "-m", "Tempo"]);
    let moved = sandbox.read("song.toml").replace("tick = 960", "tick = 0");
    sandbox.write("song.toml", &moved);
    sandbox.fails(2, &["diff"]);
    sandbox.ok(&["pull", "--force"]);

    // Someone else's client put two on one tick: this song still opens, plays and takes edits.
    let (state, _) = materialize(&mock.song().store);
    let second = *state.tempo_events.keys().find(|id| **id != eid(2)).unwrap();
    let tick = CellKey::new(
        TableId::TempoEvent,
        second,
        daw_crdt::tempo_event_field::TICK,
    );
    mock.song()
        .collaborator_edit(vec![(tick, CellValue::U64(0))], 0);
    sandbox.ok(&["pull"]);
    sandbox.edit("song.toml", "bpm_milli = 92000", "bpm_milli = 93000");
    sandbox.edit("song.toml", "title = \"Untitled Song\"", "title = \"Old\"");
    let pushed = sandbox.ok(&["push", "-m", "Edit an old song"]);
    assert_eq!(codes(&pushed), ["duplicate_tempo_tick"]);
}

/// Peers from before groups and warnings read and write these messages too.
#[test]
fn the_new_fields_are_optional_and_unknown_ones_are_ignored() {
    let batch = json!({
        "batch_id": eid(1), "hlc": { "wall_ms": 1, "counter": 0, "actor_id": eid(2) },
        "label": "x", "assets": [], "writes": [], "from_the_future": 1,
    });
    let parsed: ChangeBatch = serde_json::from_value(batch).unwrap();
    assert_eq!(parsed.group_id, None);
    assert!(!serde_json::to_string(&parsed).unwrap().contains("group_id"));
    let ack = json!({
        "batch_id": eid(1), "server_seq": 1, "applied_count": 0, "superseded_cells": [],
        "skipped_conflicts": 0, "from_the_future": 1,
    });
    let parsed: BatchAck = serde_json::from_value(ack).unwrap();
    assert!(parsed.warnings.is_empty());
}
