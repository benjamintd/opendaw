//! The real binary against an in-process mock of the Song Durable Object HTTP API.

mod common;

use common::{ASSET_TOKEN, EDITOR, Mock, SONG, Sandbox, VIEWER, all_files, blob_keys, eid, sine};
use daw_crdt::{CellKey, CellValue, TableId, materialize, track_field};
use daw_model::FiniteF32;
use serde_json::{Value, json};

/// Pulls and pushes one audio track called "Lead"; returns its file.
fn with_track(mock: &Mock, sandbox: &Sandbox) -> String {
    sandbox.pull(mock);
    sandbox.write("tracks/new.toml", "name = \"Lead\"\n");
    assert_eq!(sandbox.ok(&["push", "-m", "Add track"])["pushed"], true);
    sandbox.track_file("lead-")
}

fn clean(sandbox: &Sandbox) {
    assert_eq!(sandbox.ok(&["diff"])["write_count"], 0);
}

fn lead_gain(db: f32) -> CellValue {
    CellValue::FiniteF32(FiniteF32::new(db).unwrap())
}

fn lead_key(mock: &Mock, field: u32) -> CellKey {
    let (state, _) = materialize(&mock.song().store);
    let id = state
        .tracks
        .iter()
        .find(|(_, t)| t.name == "Lead")
        .unwrap()
        .0;
    CellKey::new(TableId::Track, *id, field)
}

#[test]
fn pull_import_edit_compare_push_history_revert() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    let pulled = sandbox.pull(&mock);
    assert_eq!(pulled["title"], "Untitled Song");
    assert_eq!(pulled["files"], json!(["song.toml", "tracks/master.toml"]));
    clean(&sandbox);

    sandbox.write("tracks/drums.toml", "name = \"Drums\"\n");
    // 2.5 s at 44.1 kHz becomes two 48 kHz chunks.
    let tone = sine(440.0, -12.0, 44_100, 110_250);
    let wav = sandbox.wav("Loop 1.wav", 44_100, &[tone.clone(), tone]);
    let imported = sandbox.ok(&["import", &wav, "--track", "Drums", "--at-bar", "2"]);
    assert_eq!(imported["total_samples"], 120_000);
    assert_eq!(
        (&imported["resampled"], &imported["chunks_total"]),
        (&json!(true), &json!(2))
    );
    assert_eq!(imported["chunks_uploaded"], 2);
    assert_eq!(imported["start"], json!({ "type": "ticks", "value": 3840 }));
    assert_eq!(blob_keys(&mock.song(), "chunks").len(), 2);
    assert_eq!(blob_keys(&mock.song(), "peaks").len(), 1);
    assert_eq!(mock.song().head, 1, "import alone commits nothing");
    let again = sandbox.ok(&["import", &wav, "--track", "Drums", "--at-samples", "0"]);
    assert_eq!(again["chunks_uploaded"], 0, "uploads are deduplicated");

    let pushed = sandbox.ok(&["push", "-m", "Add drums"]);
    assert_eq!(
        (&pushed["pushed"], &pushed["server_seq"]),
        (&json!(true), &json!(2))
    );
    // One track (10 cells), two clips (12 each), one shared asset.
    assert_eq!(
        (&pushed["write_count"], &pushed["applied_count"]),
        (&json!(34), &json!(35))
    );
    assert_eq!(pushed["superseded_cells"], json!([]));
    clean(&sandbox);
    assert_eq!(sandbox.ok(&["push", "-m", "Nothing"])["pushed"], false);

    let drums = sandbox.track_file("drums-");
    sandbox.edit(&drums, "gain_db = 0.0", "gain_db = -6");
    let diff = sandbox.ok(&["diff"]);
    assert_eq!(diff["write_count"], 1);
    let write = &diff["writes"][0];
    assert_eq!(
        (&write["field"], &write["entity_name"]),
        (&json!("gain_db"), &json!("Drums"))
    );
    assert_eq!(
        (&write["before"], &write["after"]),
        (&json!(0.0), &json!(-6.0))
    );

    let compare = sandbox.ok(&["compare", "--bars", "2..3", "--per-track"]);
    let near = |v: &Value| assert!((v.as_f64().unwrap() + 6.0).abs() < 0.01, "{v}");
    near(&compare["delta"]["rms_dbfs"]);
    near(&compare["delta"]["sample_peak_dbfs"]);
    near(&compare["delta"]["integrated_lufs"]);
    near(&compare["delta"]["bar_lufs"][0]["lufs"]);
    near(&compare["delta"]["per_track"][0]["rms_dbfs"]);
    let synced = sandbox.ok(&["render", "--synced"]);
    let local = sandbox.ok(&["render", "--local"]);
    assert_ne!(synced["render_sha256"], local["render_sha256"]);

    let quieter = sandbox.ok(&["push", "-m", "Quieter drums"]);
    assert_eq!(
        (&quieter["server_seq"], &quieter["applied_count"]),
        (&json!(3), &json!(1))
    );
    assert_eq!(
        sandbox.ok(&["render", "--synced"])["render_sha256"],
        local["render_sha256"]
    );

    let history = sandbox.ok(&["history", "--limit", "10"]);
    let labels: Vec<&str> = history["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["label"].as_str().unwrap())
        .collect();
    assert_eq!(labels, ["Quieter drums", "Add drums"]);
    assert_eq!(history["entries"][0]["batch_id"], quieter["batch_id"]);

    let id = quieter["batch_id"].as_str().unwrap();
    let reverted = sandbox.ok(&["revert", id, "-m", "Too quiet"]);
    assert_eq!(reverted["applied_count"], 1);
    assert!(sandbox.read(&drums).contains("gain_db = 0.0"));
    clean(&sandbox);
    assert_eq!(
        sandbox.ok(&["render"])["render_sha256"],
        synced["render_sha256"]
    );

    // A second machine sees the same song, and nothing secret was written anywhere.
    let other = Sandbox::new();
    let data = other.ok(&["pull", SONG, "--server", &mock.url, "--with-audio"]);
    assert_eq!(data["audio_chunks"], json!({ "total": 2, "downloaded": 2 }));
    assert_eq!(other.read(&drums), sandbox.read(&drums));
    assert_eq!(
        other.ok(&["render", "--offline"])["render_sha256"],
        synced["render_sha256"]
    );
    for (path, bytes) in all_files(sandbox.dir.path()) {
        for secret in [EDITOR, ASSET_TOKEN] {
            let found = bytes.windows(secret.len()).any(|w| w == secret.as_bytes());
            assert!(!found, "{} holds a token", path.display());
        }
    }
}

#[test]
fn a_lost_ack_is_resent_under_the_same_batch_id() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    sandbox.pull(&mock);
    sandbox.write("tracks/new.toml", "name = \"Lead\"\n");
    mock.song().drop_acks = 3;
    let e = sandbox.fails(1, &["push", "-m", "First"]);
    assert_eq!(e["code"], "network");
    assert_eq!(mock.song().head, 2, "the server did commit");
    assert_eq!(sandbox.fails(2, &["pull"])["code"], "dirty_workspace");

    // More edits before the retry go out in a second batch.
    let lead = sandbox.track_file("lead-");
    sandbox.edit(&lead, "pan = 0.0", "pan = 0.5");
    let pushed = sandbox.ok(&["push", "-m", "Second"]);
    assert_eq!(pushed["resent_batch_id"], e["details"]["pending_batch_id"]);
    assert_eq!(
        (&pushed["write_count"], &pushed["server_seq"]),
        (&json!(1), &json!(3))
    );
    let (state, _) = materialize(&mock.song().store);
    assert_eq!(state.tracks.len(), 2, "no duplicate track");
    clean(&sandbox);
}

#[test]
fn clock_skew_is_corrected_and_retried_once() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    let lead = with_track(&mock, &sandbox);
    for offset in [-600_000, 900_000] {
        // Our stored offset is now ten minutes ahead of, then far behind, the server.
        mock.song().clock_offset_ms = offset;
        let text = sandbox.read(&lead);
        let muted = text.contains("mute = true");
        sandbox.write(
            &lead,
            &text.replace(&format!("mute = {muted}"), &format!("mute = {}", !muted)),
        );
        let before = mock.song().requests.len();
        let run = sandbox.run(&["push", "-m", "Mute", "--json"]);
        let posts = mock.song().requests[before..]
            .iter()
            .filter(|r| r.starts_with("POST"))
            .count();
        assert!(posts <= 2, "at most one retry");
        if offset < 0 {
            // The server insists on per-actor monotonic HLCs, so after its own clock jumps
            // back ten minutes no stamp can satisfy both of its rules.
            assert_eq!((run.code, posts), (2, 2), "{run:?}");
            assert_eq!(run.json()["error"]["code"], "clock_skew_exceeded");
        } else {
            assert_eq!(run.code, 0, "{run:?}");
        }
    }
}

#[test]
fn a_fast_local_clock_recovers_from_skew() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    sandbox.pull(&mock);
    let path = ".daw/store.json";
    let mut store: Value = serde_json::from_str(&sandbox.read(path)).unwrap();
    store["clock_offset_ms"] = json!(3_600_000);
    sandbox.write(path, &store.to_string());
    sandbox.write("tracks/new.toml", "name = \"Lead\"\n");
    let pushed = sandbox.ok(&["push", "-m", "From the future"]);
    assert_eq!(pushed["applied_count"], 10);
    let requests = mock.song().requests.clone();
    assert_eq!(requests.iter().filter(|r| r.starts_with("POST")).count(), 2);
    let store: Value = serde_json::from_str(&sandbox.read(path)).unwrap();
    assert!(store["clock_offset_ms"].as_i64().unwrap().abs() < 60_000);
    clean(&sandbox);
}

#[test]
fn superseded_cells_are_loud_and_the_winner_lands_in_toml() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    let lead = with_track(&mock, &sandbox);
    let (gain, pan) = (
        lead_key(&mock, track_field::GAIN_DB),
        lead_key(&mock, track_field::PAN),
    );
    mock.song().collaborator_edit(
        vec![(gain, lead_gain(-9.0)), (pan, lead_gain(0.25))],
        30_000,
    );
    sandbox.edit(&lead, "gain_db = 0.0", "gain_db = 3");
    sandbox.edit(&lead, "mute = false", "mute = true");
    let pushed = sandbox.ok(&["push", "-m", "Race"]);
    let lost = pushed["superseded_cells"].as_array().unwrap();
    assert_eq!(lost.len(), 1);
    assert_eq!(
        (&lost[0]["field"], &lost[0]["entity_name"]),
        (&json!("gain_db"), &json!("Lead"))
    );
    assert_eq!(
        (&lost[0]["ours"], &lost[0]["theirs"]),
        (&json!(3.0), &json!(-9.0))
    );
    let text = sandbox.read(&lead);
    for line in ["gain_db = -9.0", "pan = 0.25", "mute = true"] {
        assert!(text.contains(line), "{line} missing in\n{text}");
    }
    clean(&sandbox);

    // The next edit is stamped after everything seen, so it wins.
    sandbox.edit(&lead, "gain_db = -9.0", "gain_db = 1");
    let pushed = sandbox.ok(&["push", "-m", "Again"]);
    assert_eq!(pushed["superseded_cells"], json!([]));
    mock.song()
        .collaborator_edit(vec![(gain, lead_gain(-1.0))], 40_000);
    sandbox.edit(&lead, "gain_db = 1.0", "gain_db = 2");
    let run = sandbox.run(&["push", "-m", "Human"]);
    assert_eq!(run.code, 0);
    assert!(
        run.stdout.contains("!! 1 OF YOUR CHANGES WERE SUPERSEDED"),
        "{run:?}"
    );
}

#[test]
fn concurrent_edits_to_other_cells_are_merged_not_undone() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    let lead = with_track(&mock, &sandbox);
    let pan = lead_key(&mock, track_field::PAN);
    mock.song()
        .collaborator_edit(vec![(pan, lead_gain(-0.5))], 0);
    sandbox.edit(&lead, "gain_db = 0.0", "gain_db = 3");
    let pushed = sandbox.ok(&["push", "-m", "Gain"]);
    assert_eq!(
        (&pushed["write_count"], &pushed["last_seen_seq"]),
        (&json!(1), &json!(4))
    );
    let text = sandbox.read(&lead);
    assert!(
        text.contains("pan = -0.5") && text.contains("gain_db = 3.0"),
        "{text}"
    );
    clean(&sandbox);
}

#[test]
fn files_edited_during_a_push_are_kept_and_undo_nothing() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    let lead = with_track(&mock, &sandbox);
    let pan = lead_key(&mock, track_field::PAN);
    mock.song()
        .collaborator_edit(vec![(pan, lead_gain(-0.5))], 0);
    sandbox.edit(&lead, "gain_db = 0.0", "gain_db = 3.0");
    let path = sandbox.ws().join(&lead);
    mock.song().during_batch = Some(Box::new(move || {
        let text = std::fs::read_to_string(&path).unwrap();
        std::fs::write(&path, text.replace("solo = false", "solo = true")).unwrap();
    }));
    let pushed = sandbox.ok(&["push", "-m", "Gain"]);
    assert_eq!(pushed["warnings"].as_array().unwrap().len(), 1);
    // Only the new edit is left; the collaborator's pan is not seen as a local change.
    let diff = sandbox.ok(&["diff"]);
    assert_eq!(
        (&diff["write_count"], &diff["writes"][0]["field"]),
        (&json!(1), &json!("solo"))
    );
    sandbox.ok(&["push", "-m", "Solo"]);
    let text = sandbox.read(&lead);
    for line in ["pan = -0.5", "gain_db = 3.0", "solo = true"] {
        assert!(text.contains(line), "{line} missing in\n{text}");
    }
    clean(&sandbox);
}

#[test]
fn pull_protects_local_edits_and_removes_stale_files() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    let lead = with_track(&mock, &sandbox);
    let name = lead_key(&mock, track_field::NAME);
    mock.song()
        .collaborator_edit(vec![(name, CellValue::Str("Solo".into()))], 0);
    sandbox.edit(&lead, "pan = 0.0", "pan = 1");
    for args in [&["pull"][..], &["revert", &eid(1).to_string()]] {
        assert_eq!(sandbox.fails(2, args)["code"], "dirty_workspace");
    }
    sandbox.edit(&lead, "pan = 1", "pan = = 1");
    assert_eq!(sandbox.fails(2, &["pull"])["code"], "dirty_workspace");
    assert_eq!(sandbox.fails(2, &["diff"])["code"], "invalid_toml");
    sandbox.ok(&["pull", "--force"]);
    assert!(!sandbox.ws().join(&lead).exists());
    assert!(
        sandbox
            .read(&sandbox.track_file("solo-"))
            .contains("pan = 0.0")
    );
    clean(&sandbox);
}

#[test]
fn pagination_catches_up_across_many_batches() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    with_track(&mock, &sandbox);
    let gain = lead_key(&mock, track_field::GAIN_DB);
    let pan = lead_key(&mock, track_field::PAN);
    for i in 0..60 {
        let key = if i % 2 == 0 { gain } else { pan };
        mock.song()
            .collaborator_edit(vec![(key, lead_gain(i as f32 / 100.0))], i);
    }
    mock.song().page_cells = 1;
    let other = Sandbox::new();
    assert_eq!(other.pull(&mock)["last_seen_seq"], 62);
    sandbox.ok(&["pull"]);
    let lead = sandbox.track_file("lead-");
    assert_eq!(sandbox.read(&lead), other.read(&lead));
    assert!(sandbox.read(&lead).contains("pan = 0.59"));
    let history = sandbox.ok(&["history", "--limit", "61"]);
    assert_eq!(history["entries"].as_array().unwrap().len(), 61);
}

#[test]
fn authentication_failures_exit_3() {
    let (mock, mut sandbox) = (Mock::start(), Sandbox::new());
    let pull = ["pull", SONG, "--server", &mock.url];
    sandbox.token = None;
    assert_eq!(sandbox.fails(3, &pull)["code"], "unauthenticated");
    sandbox.token = Some("daw_agent_wrong".into());
    let run = sandbox.run(&pull);
    assert_eq!(run.code, 3);
    assert!(!run.stderr.contains("daw_agent_wrong"));
    assert!(
        !sandbox.ws().join(".daw").exists(),
        "a failed first pull leaves nothing"
    );

    sandbox.token = Some(VIEWER.into());
    sandbox.ok(&pull);
    sandbox.write("tracks/new.toml", "name = \"Lead\"\n");
    assert_eq!(sandbox.fails(3, &["push", "-m", "No"])["code"], "forbidden");
    // The refused edit survives and an editor can push it.
    sandbox.token = Some(EDITOR.into());
    assert_eq!(sandbox.ok(&["push", "-m", "Yes"])["applied_count"], 10);
}

#[test]
fn chunks_are_fetched_lazily_verified_and_healed() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    with_track(&mock, &sandbox);
    let wav = sandbox.wav("a.wav", 48_000, &[sine(300.0, -9.0, 48_000, 200_000)]);
    let args = [
        "import",
        &wav,
        "--track",
        "Lead",
        "--at-samples",
        "0",
        "--push",
    ];
    let imported = sandbox.ok(&args);
    assert_eq!(imported["push"]["pushed"], true);
    let sha = sandbox.ok(&["render"])["render_sha256"].clone();

    let other = Sandbox::new();
    other.pull(&mock);
    assert_eq!(
        other.fails(4, &["render", "--offline"])["code"],
        "chunk_missing"
    );
    assert_eq!(
        other.ok(&["render", "--samples", "0..1000"])["chunks_downloaded"],
        1
    );
    let full = other.ok(&["render"]);
    assert_eq!(
        (&full["chunks_downloaded"], &full["render_sha256"]),
        (&json!(2), &sha)
    );

    // A damaged cache entry fails offline and is replaced online.
    let key = blob_keys(&mock.song(), "chunks")
        .into_iter()
        .next()
        .unwrap();
    let hash = key.strip_prefix("chunks/").unwrap().to_string();
    std::fs::write(other.chunk_path(&hash), b"junk").unwrap();
    assert_eq!(
        other.fails(4, &["render", "--offline"])["code"],
        "chunk_corrupt"
    );
    assert_eq!(other.ok(&["render"])["render_sha256"], sha);

    // Corrupt or missing on the server.
    std::fs::remove_file(other.chunk_path(&hash)).unwrap();
    let good = mock.song().blobs.insert(key.clone(), vec![0; 16]).unwrap();
    assert_eq!(other.fails(4, &["analyze"])["code"], "chunk_corrupt");
    assert!(
        !other.chunk_path(&hash).exists(),
        "corrupt data is never cached"
    );
    mock.song().blobs.remove(&key);
    assert_eq!(other.fails(4, &["analyze"])["code"], "chunk_missing");
    mock.song().blobs.insert(key, good);
    other.ok(&["analyze"]);
}

#[test]
fn every_usage_error_has_an_envelope_and_exits_2() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    assert_eq!(sandbox.fails(2, &["diff"])["code"], "not_a_workspace");
    with_track(&mock, &sandbox);
    let cases: &[&[&str]] = &[
        &[],
        &["nope"],
        &["push"],
        &["push", "-m", ""],
        &["render", "--bars", "0..2"],
        &["render", "--bars", "2..2"],
        &["render", "--bars", "1..2", "--seconds", "0..1"],
        &["render", "--seconds", "-1..1"],
        &["render", "--seconds", "nan..1"],
        &["render", "--samples", "0..999999999999"],
        &["render", "--bars", "1..99999999999"],
        &["render", "--local", "--synced"],
        &["render"],
        &["render", "--samples", "0..9", "--track", "Nope"],
        &["import", "x.wav", "--track", "Lead"],
        &[
            "import",
            "x.wav",
            "--track",
            "Lead",
            "--at-bar",
            "1",
            "--at-ticks",
            "1",
        ],
        &["import", "x.wav", "--track", "Lead", "--at-bar", "0"],
        &[
            "import", "x.wav", "--track", "Lead", "--at-bar", "1", "-m", "label",
        ],
        &["import", "x.wav", "--track", "Master", "--at-bar", "1"],
        &["detect-onsets", "--clip", "zzz", "--grid", "1/16"],
        &[
            "detect-onsets",
            "--clip",
            "11111111-1111-1111-1111-111111111111",
            "--grid",
            "1/7",
        ],
        &[
            "quantize", "--clip", "x", "--mode", "slice", "--grid", "1/16", "--swing", "80",
        ],
        &["history", "--limit", "0"],
        &["duplicate", "--bars", "2..2", "--to", "5"],
        &["duplicate", "--bars", "1..2", "--to", "0"],
        &[
            "duplicate",
            "--bars",
            "1..2",
            "--to",
            "5",
            "--track",
            "Nope",
        ],
        &["revert", "not-a-uuid"],
        &["revert", "11111111-1111-1111-1111-111111111111"],
        &["pull", "other-song"],
        &["pull", "bad/song"],
        &["pull", "--server", "ftp://x"],
    ];
    for args in cases {
        sandbox.fails(2, args);
    }
    let run = sandbox.run(&["render", "--samples", "0..9"]);
    assert_eq!(
        (run.code, run.stdout.as_str()),
        (2, ""),
        "human errors go to stderr"
    );
    let help = sandbox.run(&["--help"]);
    assert_eq!(help.code, 0);
    assert!(help.stdout.contains("Exit codes"));
}

#[test]
fn hostile_or_broken_servers_give_clean_errors() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    with_track(&mock, &sandbox);
    let replies = [
        (200, "not json", 1),
        (200, "{}", 1),
        (
            200,
            r#"{"delta":{"from_seq":0,"to_seq":0,"has_more":true,"assets":[],"cells":[]},"server_now_ms":0,"head_seq":0,"assigned_actor_id":"11111111-1111-1111-1111-111111111111","asset_token":""}"#,
            1,
        ),
        (302, "", 1),
        (404, "<html>\u{1b}[31m</html>", 2),
        (418, r#"{"code":7,"message":{}}"#, 2),
        (401, "", 3),
    ];
    for (status, body, exit) in replies {
        mock.song().garbage = vec![(status, body.to_string())];
        let run = sandbox.run(&["pull"]);
        assert_eq!(run.code, exit, "{status} {body}: {run:?}");
        assert!(!run.stderr.contains('\u{1b}'));
        mock.song().garbage.clear();
    }
    // Transient 5xx answers are retried.
    mock.song().garbage = vec![(503, String::new()), (500, "oops".into())];
    sandbox.ok(&["pull"]);
    clean(&sandbox);

    let bad = Sandbox::new();
    let e = bad.fails(1, &["pull", SONG, "--server", "http://127.0.0.1:1"]);
    assert_eq!(e["code"], "network");
}

#[test]
fn corrupt_local_state_is_reported_and_repaired_by_force() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    with_track(&mock, &sandbox);
    for junk in ["", "{", "[]", "{\"last_seen_seq\":-1}"] {
        sandbox.write(".daw/store.json", junk);
        assert_eq!(sandbox.fails(2, &["diff"])["code"], "corrupt_state");
        assert_eq!(sandbox.fails(2, &["pull"])["code"], "corrupt_state");
        sandbox.ok(&["pull", "--force"]);
        clean(&sandbox);
    }
}

#[test]
fn batch_limits_are_checked_before_anything_is_sent() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    with_track(&mock, &sandbox);
    // Every automation point is 5 cells, and a push can have 32 batches of 1,024.
    let id = lead_key(&mock, 0).entity_id;
    let mut points = format!("track_id = \"{id}\"\n");
    for tick in 0..6_600 {
        points.push_str(&format!(
            "[[points]]\ntarget = \"track_gain\"\ntick = {tick}\nvalue = 0.0\n"
        ));
    }
    std::fs::create_dir_all(sandbox.ws().join("automation")).unwrap();
    sandbox.write("automation/lead.toml", &points);
    let requests = mock.song().requests.len();
    let e = sandbox.fails(2, &["push", "-m", "Huge"]);
    assert_eq!(
        (&e["code"], &e["details"]["writes"]),
        (&json!("limit_exceeded"), &json!(33_000))
    );
    assert_eq!(mock.song().requests.len(), requests);
    assert!(
        sandbox.read("automation/lead.toml") == points,
        "the rejected edit is untouched"
    );

    sandbox.ok(&["pull", "--force"]);
    for i in 0..5 {
        let wav = sandbox.wav(
            &format!("{i}.wav"),
            48_000,
            &[vec![i as f32 / 10.0 + 0.1; 500]],
        );
        sandbox.ok(&["import", &wav, "--track", "Lead", "--at-bar", "1"]);
    }
    // A batch carries 4 new assets, so the fifth needs a second one.
    let pushed = sandbox.ok(&["push", "-m", "Assets"]);
    assert_eq!(
        (&pushed["batch_count"], &pushed["applied_count"]),
        (&json!(2), &json!(5 * 12 + 5))
    );
    clean(&sandbox);
}

#[test]
fn onsets_and_slice_quantize() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    with_track(&mock, &sandbox);
    // Four decaying hits, each late by a different amount against the 1/4 grid (24 000).
    let late = [0usize, 900, 1_300, 500];
    let mut audio = vec![0.0f32; 96_000];
    for (beat, late) in late.iter().enumerate() {
        for i in 0..8_000 {
            let t = i as f32 / 48_000.0;
            let hit = 0.8 * (-t * 40.0).exp() * (std::f32::consts::TAU * 1_800.0 * t).sin();
            audio[beat * 24_000 + late + i] += hit;
        }
    }
    let wav = sandbox.wav("hits.wav", 48_000, &[audio]);
    let args = [
        "import",
        &wav,
        "--track",
        "Lead",
        "--at-samples",
        "0",
        "--push",
        "-m",
        "Hits",
    ];
    let clip = sandbox.ok(&args)["clip_id"].as_str().unwrap().to_string();

    let found = sandbox.ok(&[
        "detect-onsets",
        "--clip",
        &clip,
        "--grid",
        "1/4",
        "--offline",
    ]);
    let onsets = found["onsets"].as_array().unwrap();
    assert_eq!(onsets.len(), 4, "{found}");
    for (o, late) in onsets.iter().zip(late) {
        let error = o["error_ms"].as_f64().unwrap() - late as f64 / 48.0;
        assert!(error.abs() <= 2.0, "{o}");
    }

    let args = [
        "quantize", "--clip", &clip, "--mode", "slice", "--grid", "1/4",
    ];
    let q = sandbox.ok(&[&args[..], &["--crossfade-ms", "5", "--push", "-m", "Tight"]].concat());
    assert_eq!(q["slice_count"], 4);
    assert_eq!(
        (&q["write_count"], &q["push"]["applied_count"]),
        (&json!(49), &json!(49))
    );
    let ticks: Vec<u64> = q["slices"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["quantized_tick"].as_u64().unwrap())
        .collect();
    assert_eq!(ticks, [0, 960, 1_920, 2_880]);
    clean(&sandbox);
    let (state, _) = materialize(&mock.song().store);
    let old = state
        .clips
        .iter()
        .find(|(id, _)| id.to_string() == clip)
        .unwrap()
        .1;
    assert!(old.deleted);
    assert_eq!(state.clips.values().filter(|c| !c.deleted).count(), 4);
    assert_eq!(sandbox.fails(2, &args)["code"], "clip_not_found");
}

#[test]
fn inspect_topics() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    let plugins = sandbox.ok(&["inspect", "plugins"]);
    let available = plugins["available"].as_array().unwrap();
    assert_eq!(available.len(), 20);
    let drive = available
        .iter()
        .find(|p| p["plugin_uri"] == "daw://builtin/drive")
        .unwrap();
    assert_eq!(drive["params"][0]["unit"], "enum");
    assert_eq!(drive["params"][0]["enum_labels"][2], "Tube");
    let lead = with_track(&mock, &sandbox);
    let plugin = "\n[[plugins]]\nplugin_uri = \"daw://builtin/eq4\"\n[plugins.params]\n";
    let key = plugins["available"][0]["params"][0]["key"]
        .as_str()
        .unwrap();
    let value = &plugins["available"][0]["params"][0]["default"];
    sandbox.write(
        &lead,
        &format!("{}{plugin}{key} = {value}\n", sandbox.read(&lead)),
    );
    let song = sandbox.ok(&["inspect"]);
    assert_eq!(
        (&song["uncommitted_writes"], &song["ticks_per_bar"]),
        (&json!(6), &json!(3_840))
    );
    assert_eq!(song["tracks"].as_array().unwrap().len(), 2);
    let track = sandbox.ok(&["inspect", "track", "Lead"]);
    assert_eq!(track["plugins"][0]["params"].as_object().unwrap().len(), 1);
    assert_eq!(
        sandbox.ok(&["inspect", "diagnostics"])["compile_diagnostics"],
        json!([])
    );
    // -C works from anywhere, and so does any directory below the workspace.
    let ws = sandbox.ws();
    let run = sandbox.run(&["-C", ws.join("tracks").to_str().unwrap(), "inspect", "song"]);
    assert_eq!(run.code, 0, "{run:?}");
}

#[test]
fn presets_are_listed_and_loaded() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    let all = sandbox.ok(&["preset", "list"]);
    let synth = sandbox.ok(&["preset", "list", "--plugin", "synth"]);
    let names: Vec<&str> = synth["presets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["name"].as_str().unwrap())
        .collect();
    let shipped = daw_model::factory_presets();
    let of_synth = shipped
        .iter()
        .filter(|p| p.plugin_uri == daw_model::plugins::URI_BUILTIN_SYNTH);
    assert_eq!(names.len(), of_synth.count());
    assert!(all["presets"].as_array().unwrap().len() > names.len());
    let plugins = sandbox.ok(&["inspect", "plugins"]);
    for plugin in plugins["available"].as_array().unwrap() {
        // A plugin without parameters, such as Spectrum, has nothing to preset.
        let has_params = !plugin["params"].as_array().unwrap().is_empty();
        assert_eq!(
            !plugin["presets"].as_array().unwrap().is_empty(),
            has_params
        );
    }

    let lead = with_track(&mock, &sandbox);
    let keys =
        "name = \"Keys\"\nkind = \"midi\"\n\n[[plugins]]\nplugin_uri = \"daw://builtin/eq4\"\n";
    sandbox.write("tracks/keys.toml", keys);
    sandbox.ok(&["push", "-m", "Add keys"]);
    let apply = |name: &str, track: &str| sandbox.ok(&["preset", "apply", name, "--track", track]);

    // Adds the synth in front of the effect, with every parameter.
    let synth_params = daw_model::plugins::find_builtin(daw_model::plugins::URI_BUILTIN_SYNTH)
        .unwrap()
        .params
        .len();
    let added = apply("fm e-piano", "Keys");
    assert_eq!(
        (&added["added"], &added["write_count"]),
        (&json!(true), &json!(5 + synth_params))
    );
    let track = sandbox.ok(&["inspect", "track", "Keys"]);
    assert_eq!(track["plugins"][0]["plugin_uri"], "daw://builtin/synth");
    assert_eq!(track["plugins"][0]["params"]["engine"], 1.0);

    // An arpeggiator goes in front of the synth, in the file too.
    apply("Swung Pluck", "Keys");
    let track = sandbox.ok(&["inspect", "track", "Keys"]);
    let uris: Vec<&Value> = track["plugins"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| &p["plugin_uri"])
        .collect();
    assert_eq!(
        uris,
        [
            "daw://builtin/arp",
            "daw://builtin/synth",
            "daw://builtin/eq4"
        ]
    );
    assert_eq!(track["plugins"][0]["params"]["swing_pct"], 62.0);
    let file = std::fs::read_dir(sandbox.ws().join("tracks"))
        .unwrap()
        .map(|entry| std::fs::read_to_string(entry.unwrap().path()).unwrap())
        .find(|text| text.contains("daw://builtin/arp"))
        .expect("a track file with the arpeggiator");
    let at = |text: &str| {
        file.find(text)
            .unwrap_or_else(|| panic!("{text} in {file}"))
    };
    assert!(at("daw://builtin/arp") < at("daw://builtin/synth"));
    assert!(at("swing_pct = 62") < at("daw://builtin/synth"));

    // So do the other MIDI effects, after those that are there.
    for name in ["Strummed Minor 9th", "A Minor", "Humanize", "Trigger 60 ms"] {
        apply(name, "Keys");
    }
    let track = sandbox.ok(&["inspect", "track", "Keys"]);
    let plugins = track["plugins"].as_array().unwrap();
    let of = |i: usize, uri: &str, param: &str| {
        assert_eq!(plugins[i]["plugin_uri"], format!("daw://builtin/{uri}"));
        plugins[i]["params"][param].clone()
    };
    assert_eq!(of(1, "chord", "strum_ms"), 28.0);
    assert_eq!(of(2, "scale", "root"), 9.0);
    assert_eq!(of(3, "velocity", "random"), 12.0);
    assert_eq!(of(4, "note_length", "length_ms"), 60.0);
    assert_eq!(plugins[5]["plugin_uri"], "daw://builtin/synth");

    // Then replaces its values, and only those that differ. A push is one undoable step.
    sandbox.ok(&["push", "-m", "Add a synth"]);
    let args = [
        "preset",
        "apply",
        "Koto String",
        "--track",
        "Keys",
        "--push",
    ];
    let swapped = sandbox.ok(&args);
    assert_eq!(swapped["added"], false);
    assert_eq!(swapped["plugin_id"], added["plugin_id"]);
    assert_eq!(swapped["push"]["pushed"], true);
    clean(&sandbox);
    assert_eq!(apply("Koto String", "Keys")["write_count"], 0);

    // Values that a preset leaves out go back to their defaults.
    apply("Loud Master", "Lead");
    apply("Safety", "Lead");
    let track = sandbox.ok(&["inspect", "track", "Lead"]);
    assert_eq!(track["plugins"].as_array().unwrap().len(), 1);
    assert_eq!(track["plugins"][0]["params"]["gain_db"], 0.0);

    let code = |args: &[&str]| sandbox.fails(2, args)["code"].clone();
    let args = |name, track| ["preset", "apply", name, "--track", track];
    assert_eq!(code(&args("Koto String", "Lead")), "not_a_midi_track");
    assert_eq!(code(&args("Swung Pluck", "Lead")), "not_a_midi_track");
    assert_eq!(code(&args("Nope", "Lead")), "preset_not_found");
    assert_eq!(code(&args("Safety", "Nope")), "track_not_found");
    assert_eq!(
        code(&["preset", "list", "--plugin", "nope"]),
        "plugin_not_found"
    );
    let block = "\n[[plugins]]\nplugin_uri = \"daw://builtin/limiter\"\n";
    sandbox.write(&lead, &format!("{}{block}", sandbox.read(&lead)));
    // Until then its id is a new one each time.
    sandbox.ok(&["push", "-m", "Two limiters"]);
    let ambiguous = sandbox.fails(2, &args("Safety", "Lead"));
    assert_eq!(ambiguous["code"], "ambiguous_plugin");
    let second = ambiguous["details"]["candidates"][1].as_str().unwrap();
    let mut args = args("Loud Master", "Lead").to_vec();
    args.extend(["--plugin-id", second]);
    assert_eq!(sandbox.ok(&args)["plugin_id"], second);
}

#[test]
fn patches_replace_the_whole_chain_and_round_trip() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    let shipped = daw_model::factory_patches();
    let count = |args: &[&str]| sandbox.ok(args)["patches"].as_array().unwrap().len();
    assert_eq!(count(&["patch", "list"]), shipped.len());
    let keys = shipped.iter().filter(|p| p.category == "Keys").count();
    assert_eq!(count(&["patch", "list", "--category", "keys"]), keys);

    let lead = with_track(&mock, &sandbox);
    let chain = "[[plugins]]\nplugin_uri = \"daw://builtin/drums\"\n\n[[plugins]]\nplugin_uri = \"daw://builtin/eq4\"\n";
    let track = format!("name = \"Keys\"\nkind = \"midi\"\n\n{chain}");
    sandbox.write("tracks/keys.toml", &track);
    sandbox.ok(&["push", "-m", "Add keys"]);
    let before = mock.song().head;

    let args = |name| ["patch", "apply", name, "--track", "Keys", "--push"];
    let applied = sandbox.ok(&args("dusty lo-fi rhodes"));
    assert_eq!(applied["patch"], "Dusty Lo-Fi Rhodes");
    assert_eq!(applied["removed_plugins"], 2);
    assert_eq!(applied["push"]["pushed"], true);
    // One batch, so one undo for everybody.
    assert_eq!(mock.song().head, before + 1);
    clean(&sandbox);

    let patch = shipped
        .iter()
        .find(|p| p.name == "Dusty Lo-Fi Rhodes")
        .unwrap();
    let on_track = || sandbox.ok(&["inspect", "track", "Keys"])["plugins"].clone();
    let is_patch = |plugins: &Value| {
        let plugins = plugins.as_array().unwrap();
        assert_eq!(plugins.len(), patch.devices.len());
        for (plugin, device) in plugins.iter().zip(&patch.devices) {
            assert_eq!(plugin["plugin_uri"], device.plugin_uri);
            for (key, value) in device.params.iter() {
                let is = plugin["params"][*key].as_f64().unwrap() as f32;
                assert!((is - value).abs() < 1e-3, "{key}: {is} is not {value}");
            }
        }
    };
    is_patch(&on_track());
    let (state, _) = materialize(&mock.song().store);
    let live = state.plugins.values().filter(|p| !p.deleted).count();
    assert_eq!(live, patch.devices.len());
    // The same again, after a pull too, changes nothing.
    sandbox.ok(&["pull"]);
    is_patch(&on_track());
    clean(&sandbox);
    let again = sandbox.ok(&["patch", "apply", patch.name, "--track", "Keys"]);
    assert_eq!(
        (&again["write_count"], &again["removed_plugins"]),
        (&json!(0), &json!(0))
    );
    sandbox.ok(&args("Ballad Grand"));
    clean(&sandbox);

    let file = sandbox.read(&lead);
    let code = |args: &[&str]| sandbox.fails(2, args)["code"].clone();
    let args = |name, track| ["patch", "apply", name, "--track", track];
    assert_eq!(code(&args("Ballad Grand", "Lead")), "not_a_midi_track");
    assert_eq!(code(&args("Nope", "Keys")), "patch_not_found");
    assert_eq!(code(&args("Ballad Grand", "Nope")), "track_not_found");
    assert_eq!(
        code(&["patch", "list", "--category", "nope"]),
        "category_not_found"
    );
    assert_eq!(sandbox.read(&lead), file);
}

#[test]
fn concurrent_commands_serialize_on_the_lock() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    with_track(&mock, &sandbox);
    let wavs: Vec<String> = (0..6)
        .map(|i| {
            sandbox.wav(
                &format!("c{i}.wav"),
                48_000,
                &[vec![0.1 * i as f32; 300 + i]],
            )
        })
        .collect();
    std::thread::scope(|s| {
        for wav in &wavs {
            let sandbox = &sandbox;
            s.spawn(move || {
                let args = ["import", wav, "--track", "Lead", "--at-bar", "1", "--push"];
                sandbox.ok(&args);
            });
        }
    });
    let (state, _) = materialize(&mock.song().store);
    assert_eq!(state.clips.len(), 6);
    assert_eq!(mock.song().head, 2 + 6);
    clean(&sandbox);
}

#[test]
fn pull_warns_when_the_site_has_other_plugins() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    let own = sandbox.ok(&["inspect", "plugins"])["catalog_hash"].clone();
    mock.song().catalog_hash = Some(own.as_str().unwrap().to_string());
    let quiet = sandbox.pull(&mock);
    assert!(quiet["catalog_mismatch"].is_null());

    sandbox.write(
        "tracks/new.toml",
        "name = \"New\"\nkind = \"midi\"\n[[plugins]]\nplugin_uri = \"daw://builtin/later\"\n",
    );
    sandbox.ok(&["push", "-m", "Add a plugin from the future"]);
    mock.song().catalog_hash = Some("0".repeat(64));
    let warned = &sandbox.ok(&["pull"])["catalog_mismatch"];
    assert_eq!(warned["unknown_plugins"], json!(["daw://builtin/later"]));
    assert!(warned["message"].as_str().unwrap().contains("/llms.txt"));
}

/// The examples in the site's `/llms.txt`, written to a new song and pushed at once.
#[test]
fn the_examples_on_the_site_work() {
    let page = include_str!("../../../workers/sync-server/src/llms.ts").replace("\\`", "`");
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    sandbox.pull(&mock);
    let mut files = Vec::new();
    for block in page.split("```toml\n").skip(1) {
        let text = block.split("```").next().unwrap();
        let path = text.lines().next().unwrap().strip_prefix("# ").unwrap();
        let text = text
            .replace("<new-uuid-1>", "3f2a9c01-7d1e-4b52-9a63-0c5d8e7f1a2b")
            .replace("<new-uuid-2>", "3f2a9c01-7d1e-4b52-9a63-0c5d8e7f1a2c");
        if path == "song.toml" {
            // These lines go into the file that is there.
            let song = sandbox.read(path);
            let straight = "[groove]\ndefault = \"none\"\namount_pct = 100\n";
            assert!(song.contains(straight), "{song}");
            sandbox.write(path, &(song.replace(straight, "") + "\n" + &text));
            continue;
        }
        std::fs::create_dir_all(sandbox.ws().join(path).parent().unwrap()).unwrap();
        sandbox.write(path, &text);
        files.push(path.to_string());
    }
    assert_eq!(files.len(), 5);

    let report = sandbox.ok(&["analyze", "--per-track"]);
    assert_eq!(report["compile_diagnostics"], json!([]), "{report}");
    let pushed = sandbox.ok(&["push", "-m", "Follow the docs"]);
    assert_eq!(pushed["compile_warnings"], json!([]));
    files.sort();
    assert_eq!(pushed["files_removed"], json!(files));
    assert_eq!(pushed["files_added"].as_array().unwrap().len(), 5);
    clean(&sandbox);

    let (state, _) = materialize(&mock.song().store);
    assert_eq!(state.automation_points.len(), 3);
    assert_eq!(state.routes.len(), 1);
    assert_eq!(state.grooves.len(), 1);
    assert!(state.meta.default_groove_id.is_some());
    let master = state.meta.master_track_id;
    for (id, track) in state.tracks.iter().filter(|(id, _)| **id != master) {
        assert_eq!(track.output_track_id, Some(master), "{} {id}", track.name);
    }
    let mut pitches: Vec<u8> = state.notes.values().map(|n| n.pitch).collect();
    pitches.sort_unstable();
    assert_eq!(pitches, [36, 36, 38, 38, 60, 65]);

    // The copy lands where the originals end.
    let copy = sandbox.ok(&["duplicate", "--bars", "1..3", "--to", "3", "--push"]);
    assert_eq!((&copy["clips"], &copy["notes"]), (&json!(2), &json!(6)));
    clean(&sandbox);
}

/// A section with everything in it: a drum track, a synth with a clip across the edge, and a ramp.
fn with_section(mock: &Mock, sandbox: &Sandbox) {
    sandbox.pull(mock);
    sandbox.write(
        "tracks/beat.toml",
        r#"name = "Beat"
kind = "midi"
[[plugins]]
plugin_uri = "daw://builtin/drums"
[[clips]]
name = "Beat"
start_bar = 1
length_bars = 2
notes = [
  { start_beat = 0, length_beats = 1, pitch = "kick", velocity = 110 },
  { start_beat = 4, length_beats = 1, pitch = "snare", velocity = 110 },
]
"#,
    );
    sandbox.write(
        "tracks/keys.toml",
        r#"id = "3f2a9c01-7d1e-4b52-9a63-0c5d8e7f1a2b"
name = "Keys"
kind = "midi"
output_track = "Master"
[[plugins]]
plugin_uri = "daw://builtin/synth"
[[clips]]
name = "Riff"
start_bar = 1
length_bars = 4
notes = [
  { start_beat = 0, length_beats = 1, pitch = "C4", velocity = 90 },
  { start_beat = 5, length_beats = 1, pitch = "D4", velocity = 90 },
  { start_beat = 9, length_beats = 1, pitch = "E4", velocity = 90 },
]
"#,
    );
    std::fs::create_dir_all(sandbox.ws().join("automation")).unwrap();
    sandbox.write(
        "automation/keys.toml",
        r#"track_id = "3f2a9c01-7d1e-4b52-9a63-0c5d8e7f1a2b"
[[points]]
target = "track_gain"
bar = 1
value = -12.0
[[points]]
target = "track_gain"
bar = 5
value = 0.0
"#,
    );
    sandbox.ok(&["push", "-m", "Section"]);
    clean(sandbox);
}

/// `daw duplicate`: cuts at the edges, transposes all but drums, and changes nothing else.
#[test]
fn duplicate_copies_a_section() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    with_section(&mock, &sandbox);
    let args = |extra: &[&'static str]| -> Vec<&'static str> {
        let mut args = vec!["duplicate", "--bars", "2..3", "--to", "9"];
        args.extend(extra);
        args
    };
    let copy = sandbox.ok(&args(&["--transpose", "2"]));
    assert_eq!((&copy["clips"], &copy["notes"]), (&json!(2), &json!(2)));
    assert_eq!(copy["to_bars"], json!([9, 10]));
    // The ramp has no point inside bar 2, but moves through it: a start, an end, and a guard on
    // each side.
    assert_eq!(copy["automation_points"], 4);
    let diff = sandbox.ok(&["diff"]);
    let tracks = diff["summary"]["tracks"].as_array().unwrap();
    assert_eq!(tracks.len(), 2, "{diff}");
    assert!(
        tracks
            .iter()
            .all(|t| t["clips"]["added"] == 1 && t["clips"]["changed"] == 0)
    );
    sandbox.ok(&["push", "-m", "Copy"]);
    clean(&sandbox);

    let (state, _) = materialize(&mock.song().store);
    let copies: Vec<_> = state
        .clips
        .iter()
        .filter(|(_, c)| c.start == daw_model::TimelinePos::Ticks(8 * 3_840))
        .collect();
    assert_eq!(copies.len(), 2);
    for (id, clip) in copies {
        assert!(matches!(
            clip.kind,
            daw_model::ClipKind::Midi {
                length_ticks: 3_840,
                offset_ticks: 0
            }
        ));
        let notes: Vec<_> = state.notes.values().filter(|n| n.clip_id == *id).collect();
        let expected = match clip.name.as_str() {
            "Beat" => (0, 38),
            _ => (960, 64),
        };
        assert_eq!(notes.len(), 1);
        assert_eq!((notes[0].start_tick, notes[0].pitch), expected);
    }

    // The same place is taken now. The files stay as they are.
    let refused = sandbox.fails(2, &args(&[]));
    assert_eq!(refused["code"], "destination_occupied");
    assert!(refused["message"].as_str().unwrap().contains("Riff"));
    clean(&sandbox);
    let high = [
        "duplicate",
        "--bars",
        "1..2",
        "--to",
        "20",
        "--transpose",
        "100",
    ];
    assert_eq!(sandbox.fails(2, &high)["code"], "pitch_out_of_range");
    let empty = ["duplicate", "--bars", "50..51", "--to", "60"];
    assert_eq!(sandbox.fails(2, &empty)["code"], "nothing_to_copy");
    let one = [
        "duplicate",
        "--bars",
        "1..3",
        "--to",
        "20",
        "--track",
        "Beat",
    ];
    assert_eq!(sandbox.ok(&one)["tracks"].as_array().unwrap().len(), 1);
}

/// A recording that starts before the range is cut at its start, in the copy only.
#[test]
fn duplicate_cuts_audio_at_the_edge() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    with_track(&mock, &sandbox);
    // A bar at 120 BPM is 96,000 samples.
    let wav = sandbox.wav("Take.wav", 48_000, &[sine(220.0, -12.0, 48_000, 120_000)]);
    sandbox.ok(&[
        "import",
        &wav,
        "--track",
        "Lead",
        "--at-samples",
        "96000",
        "--push",
    ]);
    let copy = sandbox.ok(&["duplicate", "--bars", "3..4", "--to", "6", "--push"]);
    assert_eq!(copy["tracks"][0]["cut_clips"], 1);
    clean(&sandbox);
    let (state, _) = materialize(&mock.song().store);
    let mut clips: Vec<_> = state
        .clips
        .values()
        .map(|c| match c.kind {
            daw_model::ClipKind::Audio {
                asset_offset_samples,
                length_samples,
                ..
            } => (c.start, asset_offset_samples, length_samples),
            daw_model::ClipKind::Midi { .. } => panic!("{c:?}"),
        })
        .collect();
    clips.sort_by_key(|c| c.1);
    let at = daw_model::TimelinePos::Samples;
    assert_eq!(
        clips,
        [(at(96_000), 0, 120_000), (at(480_000), 96_000, 24_000)]
    );
}

/// The copied automation has the values of the source, and those around it stay.
#[test]
fn duplicate_copies_automation_without_changing_the_rest() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    with_section(&mock, &sandbox);
    let gain_at = |tick: u64| -> f64 {
        let (state, _) = materialize(&mock.song().store);
        let mut points: Vec<_> = state.automation_points.values().collect();
        points.sort_by_key(|p| p.tick);
        let value = |p: &daw_model::AutomationPoint| f64::from(p.value.get());
        let Some(next) = points.iter().position(|p| p.tick > tick) else {
            return value(points[points.len() - 1]);
        };
        let Some(from) = next.checked_sub(1).map(|i| points[i]) else {
            return value(points[next]);
        };
        let to = points[next];
        let t = (tick - from.tick) as f64 / (to.tick - from.tick) as f64;
        value(from) + (value(to) - value(from)) * from.curve.shape(t)
    };
    let bar = 3_840;
    let before: Vec<f64> = (0..20).map(|i| gain_at(i * bar + 100)).collect();
    // Twice in a row: the second copy starts where the first one ends.
    for to in ["9", "11"] {
        sandbox.ok(&["duplicate", "--bars", "1..3", "--to", to, "--push"]);
        clean(&sandbox);
    }
    // Bar 3 has no point of its own.
    sandbox.ok(&["duplicate", "--bars", "3..4", "--to", "15", "--push"]);
    clean(&sandbox);
    for i in 0..20u64 {
        let source = match i {
            8..12 => (i - 8) % 2,
            14 => 2,
            _ => i,
        };
        let (is, was) = (gain_at(i * bar + 100), before[source as usize]);
        assert!((is - was).abs() < 0.01, "bar {}: {is}, not {was}", i + 1);
    }
}

/// `daw diff` says per track what changed; the text of a big edit leaves the writes out.
#[test]
fn diff_leads_with_a_summary() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    with_section(&mock, &sandbox);
    let keys = sandbox.track_file("keys-");
    sandbox.edit(&keys, "gain_db = 0.0", "gain_db = -3.0");
    sandbox.edit(&keys, "pitch = 60", "pitch = \"C5\"");
    let diff = sandbox.ok(&["diff"]);
    let tracks = diff["summary"]["tracks"].as_array().unwrap();
    assert_eq!(tracks.len(), 1);
    assert_eq!(tracks[0]["name"], "Keys");
    assert_eq!(tracks[0]["settings"], json!(["gain_db"]));
    assert_eq!(
        tracks[0]["notes"],
        json!({ "added": 0, "changed": 1, "removed": 0 })
    );
    assert_eq!(diff["writes"].as_array().unwrap().len(), 2);

    sandbox.ok(&["duplicate", "--bars", "1..5", "--to", "5"]);
    let text = |args: &[&str]| sandbox.run(args).stdout;
    let short = text(&["diff"]);
    assert!(
        short.contains("Keys: gain_db changed; 1 clip added; 3 notes added, 1 changed"),
        "{short}"
    );
    assert!(short.lines().count() < 8, "{short}");
    assert!(text(&["diff", "--cells"]).lines().count() > 20);
}

/// `daw inspect plugins` explains itself: engines, drums, limits and what a parameter does.
#[test]
fn the_catalog_explains_itself() {
    let sandbox = Sandbox::new();
    let catalog = sandbox.ok(&["inspect", "plugins"]);
    let plugin = |uri: &str| {
        let all = catalog["available"].as_array().unwrap();
        all.iter().find(|p| p["plugin_uri"] == uri).unwrap().clone()
    };
    let synth = plugin("daw://builtin/synth");
    assert_eq!(synth["max_instances"], 16);
    let engines = synth["engines"].as_array().unwrap();
    let names: Vec<&str> = engines.iter().filter_map(|e| e["name"].as_str()).collect();
    let engine = synth["params"].as_array().unwrap();
    let engine = engine.iter().find(|p| p["key"] == "engine").unwrap();
    assert_eq!(engine["enum_labels"], json!(names));
    assert!(names.contains(&"Supersaw"));
    let drums = plugin("daw://builtin/drums");
    assert_eq!(drums["max_instances"], 8);
    assert_eq!(drums["pads"].as_array().unwrap().len(), 16);
    assert_eq!(drums["pads"][0], json!({ "name": "kick", "pitch": 36 }));
}

/// A sample on a drum pad: imported, pushed, pulled by someone else, rendered and taken off.
#[test]
fn a_sample_on_a_pad_reaches_everyone_and_the_render() {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    sandbox.pull(&mock);
    let wav = sandbox.wav("Boom.wav", 48_000, &[sine(80.0, -6.0, 48_000, 24_000)]);
    let pad = ["import", &wav, "--track", "Beat", "--pad", "snare"];
    sandbox.write("tracks/beat.toml", "name = \"Beat\"\nkind = \"midi\"\n");
    assert_eq!(sandbox.fails(2, &pad)["code"], "no_drum_machine");
    sandbox.write(
        "tracks/beat.toml",
        r#"name = "Beat"
kind = "midi"

[[plugins]]
plugin_uri = "daw://builtin/drums"

[[clips]]
name = "Beat"
start_ticks = 0
length_ticks = 3840
notes = [{ start_tick = 0, length_ticks = 240, pitch = 38, velocity = 110 }]
"#,
    );
    sandbox.ok(&["push", "-m", "Beat"]);
    let electronic = sandbox.ok(&["render"])["render_sha256"].clone();

    let long = sandbox.wav("Long.wav", 48_000, &[vec![0.0; 192_001]]);
    let too_long = ["import", &long, "--track", "Beat", "--pad", "snare"];
    assert_eq!(sandbox.fails(2, &too_long)["code"], "sample_too_long");

    let imported = sandbox.ok(&pad);
    assert_eq!(imported["pad"], "snare");
    assert_eq!(imported["clip_id"], Value::Null);
    let diff = sandbox.ok(&["diff"]);
    assert_eq!(diff["write_count"], 1);
    assert_eq!(diff["writes"][0]["field"], "snare");
    assert_eq!(diff["writes"][0]["after"], imported["asset_hash"]);
    sandbox.ok(&["push", "-m", "Boom"]);
    clean(&sandbox);
    let with_sample = sandbox.ok(&["render"])["render_sha256"].clone();
    assert_ne!(with_sample, electronic);

    let other = Sandbox::new();
    other.pull(&mock);
    let file = other.track_file("beat-");
    let hash = imported["asset_hash"].as_str().unwrap();
    let line = format!("[plugins.pad_samples]\nsnare = \"{hash}\"\n");
    let text = other.read(&file);
    assert!(text.contains(&line), "{text}");
    assert_eq!(
        other.fails(4, &["render", "--offline"])["code"],
        "chunk_missing"
    );
    assert_eq!(other.ok(&["render"])["render_sha256"], with_sample);

    // An unknown sample or pad is refused, and removing the line gives the pad its kit back.
    other.write(&file, &text.replace(hash, &"ab".repeat(32)));
    assert_eq!(other.fails(2, &["diff"])["code"], "invalid_workspace");
    other.write(&file, &text.replace("\nsnare = ", "\nsnair = "));
    other.fails(2, &["diff"]);
    other.write(&file, &text.replace(&line, ""));
    assert_eq!(other.ok(&["diff"])["writes"][0]["after"], Value::Null);
    other.ok(&["push", "-m", "Kit"]);
    assert_eq!(other.ok(&["render"])["render_sha256"], electronic);
}
