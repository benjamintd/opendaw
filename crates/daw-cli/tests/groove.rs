//! Grooves in the TOML files and `daw groove` (PRD 0020, BEN-46).

mod common;

use common::{Mock, Sandbox, actor, eid, offline_workspace};
use daw_crdt::{CrdtStore, materialize};
use daw_graph::{CompileOptions, CompiledGraph, compile_into};
use daw_model::plugins::URI_BUILTIN_SYNTH;
use daw_model::{
    Clip, ClipKind, FiniteF32, GrooveMode, Note, PluginInstance, Rank, SongState, TimelinePos,
    Track, TrackKind,
};
use serde_json::{Value, json};

const NOTES: u32 = 40;

/// A MIDI track "Keys" with a synth, straight sixteenths and a clip whose window cuts both ends,
/// and the empty tracks "Bass" (MIDI) and "Voice" (audio).
fn song(notes: u32) -> SongState {
    let (mut s, _) = materialize(&CrdtStore::new_seeded(actor(9), eid(1), eid(2)));
    let mut rank = Rank::first();
    for (id, name, kind) in [
        (10, "Keys", TrackKind::Midi),
        (11, "Bass", TrackKind::Midi),
        (12, "Voice", TrackKind::Audio),
    ] {
        rank = rank.after().unwrap();
        let track = Track {
            name: name.into(),
            kind,
            rank: rank.clone(),
            color_rgb: 0x12_3456,
            gain_db: FiniteF32::new(-12.0).unwrap(),
            pan: FiniteF32::ZERO,
            mute: false,
            solo: false,
            output_track_id: Some(eid(1)),
            deleted: false,
            groove_mode: GrooveMode::Inherit,
        };
        s.tracks.insert(eid(id), track);
    }
    let plugin = PluginInstance {
        track_id: eid(10),
        slot_rank: Rank::first(),
        plugin_uri: URI_BUILTIN_SYNTH.into(),
        bypass: false,
        deleted: false,
        sidechain_track_id: None,
        sidechain_pre_fader: false,
    };
    s.plugins.insert(eid(30), plugin);
    let clip = Clip {
        track_id: eid(10),
        name: "Riff".into(),
        start: TimelinePos::Ticks(960),
        mute: false,
        kind: ClipKind::Midi {
            length_ticks: u64::from(notes - 8) * 60 + 7,
            offset_ticks: 240,
        },
        deleted: false,
    };
    s.clips.insert(eid(20), clip);
    for i in 0..notes {
        let note = Note {
            clip_id: eid(20),
            start_tick: i * 60,
            length_ticks: 50 + i % 200,
            pitch: 48 + (i * 7 % 24) as u8,
            velocity: 60 + (i % 60) as u8,
            deleted: false,
        };
        s.notes.insert(eid(1_000 + i), note);
    }
    s
}

fn sandbox_with(state: &SongState) -> Sandbox {
    let sandbox = Sandbox::new();
    offline_workspace(&sandbox, state);
    sandbox
}

fn write_count(sandbox: &Sandbox) -> Value {
    sandbox.ok(&["diff"])["write_count"].clone()
}

fn sound(sandbox: &Sandbox) -> Value {
    sandbox.ok(&["render", "--offline"])["render_sha256"].clone()
}

#[test]
fn a_song_with_grooves_projects_and_parses_without_a_write() {
    let mut state = song(NOTES);
    let swing = daw_model::factory_groove("MPC 16 Swing 58").unwrap().groove;
    let mut odd = daw_model::factory_groove("Humanize Subtle").unwrap().groove;
    (odd.quantize_bp, odd.velocity_bp) = (1_234, -5);
    odd.name = "none".into();
    state.grooves.insert(eid(50), swing);
    state.grooves.insert(eid(51), odd);
    state.meta.default_groove_id = Some(eid(50));
    state.meta.groove_amount_bp = 8_750;
    state.tracks.get_mut(&eid(10)).unwrap().groove_mode = GrooveMode::Custom(eid(51));
    // Its groove is gone, which the files keep as it is.
    state.tracks.get_mut(&eid(11)).unwrap().groove_mode = GrooveMode::Custom(eid(59));
    let sandbox = sandbox_with(&state);
    assert_eq!(write_count(&sandbox), 0);

    let text = sandbox.read("song.toml");
    assert!(text.contains("[groove]\ndefault = \"MPC 16 Swing 58\"\namount_pct = 87.5\n"));
    assert!(text.contains("quantize_pct = 12.34\n"), "{text}");
    assert!(text.contains("velocity_pct = -0.05\n"), "{text}");
    assert!(text.contains("steps = [[0, 0], [38, -6],"), "{text}");
    let keys = sandbox.track_file("keys");
    // The name would read as the word, so this is by id.
    let by_id = format!("groove = \"{}\" # \"none\"", eid(51));
    assert!(sandbox.read(&keys).contains(&by_id));
    let bass = sandbox.track_file("bass");
    assert!(sandbox.read(&bass).contains("# missing groove"));
    let voice = sandbox.track_file("voice");
    assert!(!sandbox.read(&voice).contains("groove"));

    // Files that an older `daw` wrote have none of these lines, and change nothing.
    let strip = |path: &str| {
        let text = sandbox.read(path);
        let kept = text.lines().filter(|l| !l.starts_with("groove = "));
        sandbox.write(path, &(kept.collect::<Vec<_>>().join("\n") + "\n"));
    };
    strip(&keys);
    strip(&bass);
    sandbox.edit(
        "song.toml",
        "[groove]\ndefault = \"MPC 16 Swing 58\"\namount_pct = 87.5\n",
        "",
    );
    assert_eq!(write_count(&sandbox), 0);

    let info = sandbox.ok(&["inspect", "song"]);
    assert_eq!(info["groove"]["amount_pct"], 87.5);
    assert_eq!(info["grooves"][0]["base"], "1/16");
}

#[test]
fn a_groove_can_be_written_by_hand() {
    let sandbox = sandbox_with(&song(NOTES));
    let straight = sound(&sandbox);
    let song_toml = sandbox.read("song.toml");
    let grooves = "\n[[grooves]]\nname = \"Mine\"\nbase = \"1/16T\"\nsteps = [[0, 0], [30, -9]]\n";
    let with = |default: &str| song_toml.replace("default = \"none\"", default) + grooves;
    sandbox.write("song.toml", &with("default = \"Mine\""));
    // Eight cells of the groove, and one of the song.
    assert_eq!(write_count(&sandbox), 9);
    assert_ne!(sound(&sandbox), straight);

    let keys = sandbox.track_file("keys");
    sandbox.edit(&keys, "groove = \"inherit\"", "groove = \"none\"");
    assert_eq!(sound(&sandbox), straight);
    sandbox.edit(&keys, "groove = \"none\"", "groove = \"MPC 16 Swing 58\"");
    let error = sandbox.fails(2, &["diff"]);
    let message = error["message"].as_str().unwrap();
    assert!(message.contains("daw groove apply"), "{message}");
    sandbox.edit(&keys, "groove = \"MPC 16 Swing 58\"", "groove = \"Mine\"");

    for (from, to, problem) in [
        ("1/16T", "1/12", "must be one of"),
        ("[30, -9]", "[481, 0]", "tick_offset = 481 is outside"),
        ("[30, -9]", "[30]", "must be a list of"),
        ("[[0, 0], [30, -9]]", "[]", "groove.steps"),
        ("steps =", "timing_pct = 100.001\nsteps =", "two decimals"),
        (
            "steps =",
            "timing_pct = 101\nsteps =",
            "is outside 0..=10000",
        ),
        ("steps =", "swing = 3\nsteps =", "unknown key"),
        ("name = \"Mine\"", "name = \"\"", "must not be empty"),
        ("amount_pct = 100", "amount_pct = 131", "groove_amount_bp"),
    ] {
        sandbox.write(
            "song.toml",
            &with("default = \"none\"").replacen(from, to, 1),
        );
        let error = sandbox.fails(2, &["diff"]);
        let message = error["message"].as_str().unwrap();
        // The track's groove no longer resolves in the case without a name.
        let renamed = to == "name = \"\"" && message.contains("no groove of the song");
        assert!(message.contains(problem) || renamed, "{to}: {message}");
    }
}

#[test]
fn apply_copies_a_factory_groove_once_and_can_go_back() {
    let sandbox = sandbox_with(&song(NOTES));
    let straight = sound(&sandbox);
    let project = sandbox.ok(&["groove", "apply", "mpc 16 swing 66", "--project"]);
    assert_eq!(
        (&project["added"], &project["write_count"]),
        (&json!(true), &json!(9))
    );
    let swung = sound(&sandbox);
    assert_ne!(swung, straight);

    // Applied again, it is the groove of the pool, with the changes made to it.
    sandbox.edit("song.toml", "timing_pct = 100", "timing_pct = 40");
    let again = ["groove", "apply", "MPC 16 Swing 66", "--track", "Keys"];
    let track = sandbox.ok(&again);
    assert_eq!(track["added"], false);
    assert_eq!(track["groove_id"], project["groove_id"]);
    let keys = sandbox.track_file("keys");
    assert!(sandbox.read(&keys).contains("groove = \"MPC 16 Swing 66\""));
    assert!(sandbox.read("song.toml").contains("timing_pct = 40"));

    sandbox.ok(&["groove", "apply", "none", "--track", "Keys"]);
    assert_eq!(sound(&sandbox), straight);
    sandbox.ok(&["groove", "apply", "inherit", "--track", "Keys"]);
    assert_ne!(sound(&sandbox), straight);
    sandbox.ok(&["groove", "apply", "none", "--project"]);
    assert_eq!(sound(&sandbox), straight);

    let list = sandbox.ok(&["groove", "list"]);
    assert_eq!(list["factory"].as_array().unwrap().len(), 20);
    assert_eq!(list["song"]["grooves"].as_array().unwrap().len(), 1);

    let fails = |args: &[&str]| sandbox.fails(2, args)["code"].clone();
    assert_eq!(
        fails(&["groove", "apply", "Nope", "--project"]),
        "groove_not_found"
    );
    assert_eq!(fails(&["groove", "apply", "inherit", "--project"]), "usage");
    let on_audio = ["groove", "apply", "Pushed Rush", "--track", "Voice"];
    assert_eq!(fails(&on_audio), "not_a_midi_track");
    assert_eq!(fails(&["groove", "commit", "--track", "Keys"]), "no_groove");
    sandbox.fails(2, &["groove", "apply", "Pushed Rush"]);
}

/// The compiled notes, which are all that a groove can change.
fn compiled(sandbox: &Sandbox) -> Vec<daw_graph::CompiledNote> {
    let ws = daw_cli::workspace::Workspace::load(&sandbox.ws()).unwrap();
    let mut graph = CompiledGraph::new_boxed();
    compile_into(
        &ws.plan().unwrap().desired,
        CompileOptions::default(),
        &mut graph,
    );
    graph.notes().to_vec()
}

#[test]
fn a_committed_groove_sounds_the_same() {
    // Every factory groove, also exaggerated and with loose notes pulled to the grid first.
    for factory in daw_model::factory_grooves() {
        let sandbox = Sandbox::new();
        let mut state = song(NOTES);
        let mut groove = factory.groove;
        (groove.quantize_bp, groove.random_bp) = (7_000, 10_000);
        for note in state.notes.values_mut() {
            note.start_tick += note.start_tick % 23;
        }
        state.meta.groove_amount_bp = 13_000;
        state.meta.default_groove_id = Some(eid(50));
        state.grooves.insert(eid(50), groove);
        offline_workspace(&sandbox, &state);
        let before = compiled(&sandbox);
        assert!(!before.is_empty());
        let silent: Vec<_> = state
            .notes
            .iter()
            .filter(|(_, n)| n.start_tick < 240 || n.start_tick >= 240 + (NOTES - 8) * 60 + 7)
            .collect();
        assert!(!silent.is_empty());

        let done = sandbox.ok(&["groove", "commit", "--track", "Keys"]);
        assert!(done["notes_changed"].as_u64().unwrap() > 0);
        assert_eq!(compiled(&sandbox), before);
        let ws = daw_cli::workspace::Workspace::load(&sandbox.ws()).unwrap();
        let after = ws.plan().unwrap().desired;
        assert_eq!(after.tracks[&eid(10)].groove_mode, GrooveMode::None);
        for (id, note) in silent {
            assert_eq!(after.notes[id], *note, "a silent note stays as it is");
        }
    }
}

#[test]
fn a_commit_of_many_notes_is_one_step_in_the_history() {
    let mock = Mock::start();
    let sandbox = Sandbox::new();
    sandbox.pull(&mock);
    let mut toml = String::from("name = \"Keys\"\nkind = \"midi\"\n\n[[plugins]]\n");
    toml.push_str("plugin_uri = \"daw://builtin/synth\"\n\n[[clips]]\nstart_bar = 1\n");
    toml.push_str("length_bars = 100\nnotes = [\n");
    for i in 0..1_500 {
        toml.push_str(&format!(
            "  {{ start_tick = {}, length_ticks = 100, pitch = 60, velocity = 80 }},\n",
            i * 240
        ));
    }
    toml.push_str("]\n");
    sandbox.write("tracks/keys.toml", &toml);
    sandbox.ok(&["push", "-m", "Keys"]);
    let apply = [
        "groove",
        "apply",
        "MPC 16 Swing 62",
        "--track",
        "Keys",
        "--push",
    ];
    let applied = sandbox.ok(&apply);
    assert_eq!(applied["push"]["pushed"], true, "{applied}");
    assert_eq!(write_count(&sandbox), 0);
    let grooved = compiled(&sandbox);

    let commit = sandbox.ok(&["groove", "commit", "--track", "Keys", "--push"]);
    assert!(commit["write_count"].as_u64().unwrap() > 1_024, "{commit}");
    assert_eq!(compiled(&sandbox), grooved);
    assert_eq!(write_count(&sandbox), 0);
    let history = sandbox.ok(&["history"]);
    let newest = &history["entries"][0];
    assert_eq!(newest["label"], "Commit groove");
    assert!(newest["batch_count"].as_u64().unwrap() > 1);

    // One revert brings back both the notes and the groove.
    sandbox.ok(&["revert", newest["batch_id"].as_str().unwrap()]);
    sandbox.ok(&["pull"]);
    let keys = sandbox.track_file("keys");
    let text = sandbox.read(&keys);
    assert!(text.contains("groove = \"MPC 16 Swing 62\""));
    assert!(text.contains("start_tick = 240,"));
    assert_eq!(compiled(&sandbox), grooved);
}
