//! Native tests of the client engine: undo semantics, clock recovery, compile output, and
//! field-by-field agreement with the TypeScript DTOs.

use daw_client::Engine;
use daw_graph::{CompiledGraph, decode_graph_into};
use serde_json::{Value, json};
use std::collections::BTreeSet;

const ME: &str = "01900000-0000-7000-8000-0000000000aa";
const PEER: &str = "01900000-0000-7000-8000-0000000000bb";
const SERVER: &str = "01900000-0000-7000-8000-0000000000cc";
const MASTER: &str = "01900000-0000-7000-8000-000000000001";
const TEMPO: &str = "01900000-0000-7000-8000-000000000002";
const TRACK: &str = "01900000-0000-7000-8000-000000000010";
const PLUGIN: &str = "01900000-0000-7000-8000-000000000011";
const NOW: f64 = 1_700_000_000_000.0;

const GAIN: u32 = 4;

fn uuid(n: u32) -> String {
    format!("01900000-0000-7000-9000-{n:012x}")
}

/// Drives the engine the way `SyncClient` does.
struct Client {
    engine: Engine,
    batches: u32,
}

impl Client {
    fn new() -> Self {
        Self {
            engine: Engine::seeded(ME, SERVER, MASTER, TEMPO).unwrap(),
            batches: 0,
        }
    }

    fn next_id(&mut self) -> String {
        self.batches += 1;
        uuid(self.batches)
    }

    fn batch(&mut self, writes: Value) -> Value {
        let hlc: Value = serde_json::from_str(&self.engine.tick_hlc(NOW).unwrap()).unwrap();
        json!({"batch_id": self.next_id(), "hlc": hlc, "label": "Edit", "assets": [], "writes": writes})
    }

    fn edit(&mut self, writes: Value) -> Value {
        let batch = self.batch(writes);
        self.apply(&batch);
        batch
    }

    fn apply(&mut self, batch: &Value) {
        self.engine.apply_local_batch(&batch.to_string()).unwrap();
    }

    fn undo(&mut self) -> Option<Value> {
        let id = self.next_id();
        let batch = self.engine.build_selective_undo(&id, NOW).unwrap()?;
        self.engine.apply_local_batch(&batch).unwrap();
        Some(serde_json::from_str(&batch).unwrap())
    }

    fn redo(&mut self) -> Option<Value> {
        let id = self.next_id();
        let batch = self.engine.build_selective_redo(&id, NOW).unwrap()?;
        self.engine.apply_local_batch(&batch).unwrap();
        Some(serde_json::from_str(&batch).unwrap())
    }

    fn song(&mut self) -> Value {
        serde_json::from_str(&self.engine.song_state_json()).unwrap()
    }

    fn gain(&mut self) -> f64 {
        self.song()["tracks"][TRACK]["gain_db"].as_f64().unwrap()
    }

    fn remote(&mut self, field_id: u32, value: Value, wall_ms: f64) {
        let delta = json!({"from_seq": 0, "to_seq": 1, "has_more": false, "assets": [], "cells": [{
            "key": {"table": 2, "entity_id": TRACK, "field_id": field_id},
            "value": value,
            "hlc": {"wall_ms": wall_ms as u64, "counter": 0, "actor_id": PEER},
        }]});
        self.engine.merge_delta(&delta.to_string(), NOW).unwrap();
    }
}

fn cell(table: u32, id: &str, field_id: u32, value: Value) -> Value {
    json!([{"table": table, "entity_id": id, "field_id": field_id}, value])
}

fn f32_value(v: f64) -> Value {
    json!({"type": "finite_f32", "value": v})
}

fn set_gain(v: f64) -> Value {
    json!([cell(2, TRACK, GAIN, f32_value(v))])
}

fn create_track() -> Value {
    json!([
        cell(2, TRACK, 0, json!({"type": "str", "value": "Drums"})),
        cell(2, TRACK, 1, json!({"type": "enum_tag", "value": 0})),
        cell(2, TRACK, 2, json!({"type": "rank", "value": "A"})),
        cell(2, TRACK, 3, json!({"type": "u32", "value": 255})),
        cell(2, TRACK, 4, f32_value(0.0)),
        cell(2, TRACK, 5, f32_value(0.0)),
        cell(2, TRACK, 6, json!({"type": "bool", "value": false})),
        cell(2, TRACK, 7, json!({"type": "bool", "value": false})),
        cell(
            2,
            TRACK,
            8,
            json!({"type": "opt_entity_id", "value": MASTER})
        ),
        cell(2, TRACK, 9, json!({"type": "bool", "value": false})),
    ])
}

fn create_plugin(uri: &str) -> Value {
    json!([
        cell(4, PLUGIN, 0, json!({"type": "entity_id", "value": TRACK})),
        cell(4, PLUGIN, 1, json!({"type": "rank", "value": "V"})),
        cell(4, PLUGIN, 2, json!({"type": "str", "value": uri})),
        cell(4, PLUGIN, 3, json!({"type": "bool", "value": false})),
        cell(4, PLUGIN, 4, json!({"type": "bool", "value": false})),
    ])
}

#[test]
fn consecutive_edits_of_one_cell_undo_and_redo_step_by_step() {
    let mut c = Client::new();
    c.edit(create_track());
    c.edit(set_gain(-1.0));
    c.edit(set_gain(-2.0));
    c.edit(set_gain(-3.0));

    for round in 0..3 {
        for expected in [-2.0, -1.0, 0.0] {
            let batch = c.undo().unwrap();
            assert_eq!(batch["label"], "Undo: Edit");
            assert_eq!(c.gain(), expected, "undo, round {round}");
        }
        assert!(c.engine.can_redo());
        for expected in [-1.0, -2.0, -3.0] {
            let batch = c.redo().unwrap();
            assert_eq!(batch["label"], "Redo: Edit");
            assert_eq!(c.gain(), expected, "redo, round {round}");
        }
        assert!(!c.engine.can_redo());
        assert!(c.redo().is_none());
    }
}

#[test]
fn undoing_creation_deletes_and_redo_resurrects_the_whole_entity() {
    let mut c = Client::new();
    c.edit(create_track());
    c.edit(set_gain(-6.0));
    c.undo().unwrap();
    let batch = c.undo().unwrap();
    assert_eq!(
        batch["writes"],
        json!([cell(2, TRACK, 9, json!({"type": "bool", "value": true}))])
    );
    assert_eq!(c.song()["tracks"][TRACK]["deleted"], true);
    assert!(!c.engine.can_undo());

    c.redo().unwrap();
    assert_eq!(c.song()["tracks"][TRACK]["deleted"], false);
    assert_eq!(c.song()["tracks"][TRACK]["name"], "Drums");
    c.redo().unwrap();
    assert_eq!(c.gain(), -6.0);
}

#[test]
fn undo_unsets_new_plugin_params_and_restores_deleted_entities() {
    let mut c = Client::new();
    c.edit(create_track());
    c.edit(create_plugin("daw://builtin/eq4"));
    c.edit(json!([cell(5, PLUGIN, 4, f32_value(3.0))]));
    let key = format!("{PLUGIN}:4");
    assert_eq!(c.song()["plugin_params"][&key], 3.0);
    c.undo().unwrap();
    assert!(c.song()["plugin_params"].get(&key).is_none());
    c.redo().unwrap();
    assert_eq!(c.song()["plugin_params"][&key], 3.0);

    c.edit(json!([cell(
        4,
        PLUGIN,
        4,
        json!({"type": "bool", "value": true})
    )]));
    c.undo().unwrap();
    assert_eq!(c.song()["plugins"][PLUGIN]["deleted"], false);
}

#[test]
fn undo_skips_cells_a_collaborator_has_since_changed() {
    let mut c = Client::new();
    c.edit(create_track());
    c.edit(set_gain(-1.0));
    c.edit(json!([
        cell(2, TRACK, GAIN, f32_value(-2.0)),
        cell(2, TRACK, 5, f32_value(0.5)),
    ]));
    c.remote(GAIN, f32_value(-9.0), NOW + 10.0);

    let batch = c.undo().unwrap();
    assert_eq!(batch["writes"], json!([cell(2, TRACK, 5, f32_value(0.0))]));
    assert_eq!(c.gain(), -9.0);
    // The older gain edit is shadowed too, so the next undo deletes the track instead.
    c.undo().unwrap();
    assert_eq!(c.gain(), -9.0);
    assert_eq!(c.song()["tracks"][TRACK]["deleted"], true);
}

#[test]
fn building_without_applying_changes_nothing_and_new_edits_clear_redo() {
    let mut c = Client::new();
    c.edit(create_track());
    c.edit(set_gain(-1.0));
    for _ in 0..3 {
        let id = c.next_id();
        assert!(c.engine.build_selective_undo(&id, NOW).unwrap().is_some());
    }
    assert_eq!(c.gain(), -1.0);
    assert!(!c.engine.can_redo());
    c.undo().unwrap();
    assert!(c.engine.can_redo());
    c.edit(set_gain(-4.0));
    assert!(!c.engine.can_redo());
    c.undo().unwrap();
    assert_eq!(c.gain(), 0.0);
}

#[test]
fn remote_changes_are_not_undoable() {
    let mut c = Client::new();
    c.edit(create_track());
    c.undo().unwrap();
    c.redo().unwrap();
    c.remote(GAIN, f32_value(-9.0), NOW + 10.0);
    c.undo().unwrap();
    assert_eq!(c.gain(), -9.0);
    assert!(!c.engine.can_undo());
}

#[test]
fn clock_skew_retry_replaces_the_rejected_stamp() {
    let mut c = Client::new();
    c.edit(create_track());
    // A clock running a day fast stamps two edits the server will reject.
    let ahead = NOW + 86_400_000.0;
    let stamped = |wall: f64, counter: u32| json!({"wall_ms": wall as u64, "counter": counter, "actor_id": ME});
    let mut first = c.batch(set_gain(-1.0));
    first["hlc"] = stamped(ahead, 0);
    c.apply(&first);
    let mut second = c.batch(set_gain(-2.0));
    second["hlc"] = stamped(ahead, 1);
    c.apply(&second);

    first["hlc"] = stamped(NOW + 1.0, 0);
    c.apply(&first);
    assert_eq!(c.gain(), -2.0, "the later local edit still shows");
    second["hlc"] = stamped(NOW + 2.0, 0);
    c.apply(&second);
    assert_eq!(c.gain(), -2.0);
    let revision = c.engine.revision();
    c.apply(&second);
    assert_eq!(c.engine.revision(), revision, "an exact resend is a no-op");

    // The local clock came back too, and the retries are still two undo steps.
    let hlc: Value = serde_json::from_str(&c.engine.tick_hlc(NOW).unwrap()).unwrap();
    assert!(hlc["wall_ms"].as_f64().unwrap() < NOW + 1_000.0);
    c.undo().unwrap();
    assert_eq!(c.gain(), -1.0);
    c.undo().unwrap();
    assert_eq!(c.gain(), 0.0);
    c.redo().unwrap();
    assert_eq!(c.gain(), -1.0);

    // Later collaborator edits win again.
    c.remote(GAIN, f32_value(-9.0), NOW + 5_000.0);
    assert_eq!(c.gain(), -9.0);
}

fn discard(c: &mut Client, batch: &Value) -> bool {
    let id = batch["batch_id"].as_str().unwrap();
    c.engine.discard_local_batch(id).unwrap()
}

#[test]
fn discard_rolls_back_a_create_an_update_and_an_unset() {
    let mut c = Client::new();
    let seeded = c.song();
    let track = c.edit(create_track());
    assert!(discard(&mut c, &track));
    assert_eq!(c.song(), seeded);
    assert!(!c.engine.can_undo());

    c.edit(create_track());
    let update = c.edit(set_gain(-1.0));
    assert!(discard(&mut c, &update));
    assert!(!discard(&mut c, &update));
    assert_eq!(c.gain(), 0.0);

    c.edit(create_plugin("daw://builtin/eq4"));
    c.edit(json!([cell(5, PLUGIN, 4, f32_value(3.0))]));
    let unset = c.edit(json!([cell(5, PLUGIN, 4, json!({"type": "unset"}))]));
    let key = format!("{PLUGIN}:4");
    assert!(c.song()["plugin_params"].get(&key).is_none());
    assert!(discard(&mut c, &unset));
    assert_eq!(c.song()["plugin_params"][&key], 3.0);
}

#[test]
fn discard_under_a_later_local_batch_keeps_it_and_its_undo() {
    let mut c = Client::new();
    c.edit(create_track());
    c.edit(set_gain(-1.0));
    let rejected = c.edit(set_gain(-2.0));
    c.edit(set_gain(-3.0));
    assert!(discard(&mut c, &rejected));
    assert_eq!(c.gain(), -3.0);
    // Undo skips the value that no longer exists.
    c.undo().unwrap();
    assert_eq!(c.gain(), -1.0);
    c.undo().unwrap();
    assert_eq!(c.gain(), 0.0);
    c.redo().unwrap();
    c.redo().unwrap();
    assert_eq!(c.gain(), -3.0);
}

#[test]
fn discard_respects_remote_writes_on_either_side() {
    let mut c = Client::new();
    c.edit(create_track());
    let rejected = c.edit(json!([
        cell(2, TRACK, GAIN, f32_value(-2.0)),
        cell(2, TRACK, 5, f32_value(0.5)),
    ]));
    let hlc = &rejected["hlc"];
    // Newer on gain; older than the rejected write (but newer than the track) on pan.
    c.remote(GAIN, f32_value(-9.0), NOW + 10.0);
    let below = json!({"from_seq": 1, "to_seq": 2, "has_more": false, "assets": [], "cells": [{
        "key": {"table": 2, "entity_id": TRACK, "field_id": 5},
        "value": f32_value(-0.25),
        "hlc": {"wall_ms": hlc["wall_ms"], "counter": 0, "actor_id": PEER},
    }]});
    c.engine.merge_delta(&below.to_string(), NOW).unwrap();
    assert_eq!(c.song()["tracks"][TRACK]["pan"], 0.5);
    assert!(discard(&mut c, &rejected));
    assert_eq!(c.gain(), -9.0);
    assert_eq!(c.song()["tracks"][TRACK]["pan"], -0.25);
}

#[test]
fn discard_after_a_clock_skew_retry() {
    let mut c = Client::new();
    c.edit(create_track());
    let mut batch = c.batch(set_gain(-1.0));
    batch["hlc"]["wall_ms"] = json!((NOW + 86_400_000.0) as u64);
    c.apply(&batch);
    batch["hlc"]["wall_ms"] = json!((NOW + 5.0) as u64);
    c.apply(&batch);
    assert_eq!(c.gain(), -1.0);
    assert!(discard(&mut c, &batch));
    assert_eq!(c.gain(), 0.0);
    c.undo().unwrap();
    assert_eq!(c.song()["tracks"][TRACK]["deleted"], true);
}

#[test]
fn discarding_an_undo_or_redo_batch_puts_its_step_back() {
    let mut c = Client::new();
    c.edit(create_track());
    c.edit(set_gain(-1.0));
    let undo = c.undo().unwrap();
    assert!(discard(&mut c, &undo));
    assert_eq!(c.gain(), -1.0);
    assert!(!c.engine.can_redo());
    c.undo().unwrap();
    assert_eq!(c.gain(), 0.0);
    let redo = c.redo().unwrap();
    assert!(discard(&mut c, &redo));
    assert_eq!(c.gain(), 0.0);
    assert!(c.engine.can_redo());
    c.redo().unwrap();
    assert_eq!(c.gain(), -1.0);
}

#[test]
fn discarding_an_edit_that_was_already_undone_keeps_older_steps_usable() {
    let mut c = Client::new();
    c.edit(create_track());
    c.edit(set_gain(-1.0));
    let rejected = c.edit(set_gain(-2.0));
    c.undo().unwrap();
    assert!(discard(&mut c, &rejected));
    assert_eq!(c.gain(), -1.0);
    assert!(!c.engine.can_redo());
    c.undo().unwrap();
    assert_eq!(c.gain(), 0.0);
}

#[test]
fn acknowledged_echoed_and_unknown_batches_cannot_be_discarded() {
    let mut c = Client::new();
    c.edit(create_track());
    let acked = c.edit(set_gain(-1.0));
    let id = acked["batch_id"].as_str().unwrap();
    assert!(c.engine.ack_local_batch(id).unwrap());
    assert!(!c.engine.ack_local_batch(id).unwrap());
    let revision = c.engine.revision();
    assert!(!discard(&mut c, &acked));

    let echoed = c.edit(set_gain(-2.0));
    let delta = json!({"from_seq": 0, "to_seq": 1, "has_more": false, "assets": [], "cells": [{
        "key": echoed["writes"][0][0], "value": echoed["writes"][0][1], "hlc": echoed["hlc"],
    }]});
    c.engine.merge_delta(&delta.to_string(), NOW).unwrap();
    assert!(!discard(&mut c, &echoed));
    assert!(!c.engine.discard_local_batch(&uuid(999)).unwrap());
    assert!(c.engine.discard_local_batch("nope").is_err());
    assert_eq!(c.engine.revision(), revision + 1, "only the edit counted");

    // Acknowledged steps stay undoable, also after a rollback replays the log.
    let rejected = c.edit(set_gain(-3.0));
    assert!(discard(&mut c, &rejected));
    for expected in [-1.0, 0.0] {
        c.undo().unwrap();
        assert_eq!(c.gain(), expected);
    }
}

#[test]
fn clock_applies_the_server_offset_and_ignores_far_future_stamps() {
    let mut e = Engine::new(ME).unwrap();
    e.sync_server_clock(NOW + 5_000.0, NOW);
    assert_eq!(e.clock_offset_ms(), 5_000.0);
    let tick =
        |e: &mut Engine| -> Value { serde_json::from_str(&e.tick_hlc(NOW).unwrap()).unwrap() };
    let hlc = tick(&mut e);
    assert_eq!(
        hlc,
        json!({"wall_ms": 1_700_000_005_000u64, "counter": 0, "actor_id": ME})
    );
    assert_eq!(tick(&mut e)["counter"], 1);

    let remote = |ms: u64| json!({"wall_ms": ms, "counter": 7, "actor_id": PEER}).to_string();
    assert!(!e.observe_hlc(&remote(1_700_000_065_001), NOW).unwrap());
    assert!(e.observe_hlc(&remote(1_700_000_065_000), NOW).unwrap());
    assert_eq!(tick(&mut e)["counter"], 8);
}

#[test]
fn invalid_input_is_refused_without_side_effects() {
    let mut c = Client::new();
    let before = c.engine.song_state_json();
    let incomplete = c.batch(set_gain(-1.0));
    assert!(c.engine.apply_local_batch(&incomplete.to_string()).is_err());
    let master_kind = c.batch(json!([cell(
        2,
        MASTER,
        1,
        json!({"type": "enum_tag", "value": 0})
    )]));
    assert!(
        c.engine
            .apply_local_batch(&master_kind.to_string())
            .is_err()
    );
    assert!(c.engine.apply_local_batch("{").is_err());
    assert!(c.engine.merge_delta("[]", NOW).is_err());
    assert!(Engine::new("nope").is_err());
    assert_eq!(c.engine.song_state_json(), before);
    assert_eq!(c.engine.revision(), 0);
    assert!(!c.engine.can_undo());
}

#[test]
fn an_empty_store_fills_from_a_delta() {
    let mut e = Engine::new(ME).unwrap();
    let cells = [
        (0, json!({"type": "str", "value": "Song"})),
        (1, json!({"type": "u32", "value": 48_000})),
        (2, json!({"type": "u32", "value": 960})),
        (3, json!({"type": "u8", "value": 3})),
        (4, json!({"type": "u8", "value": 4})),
        (5, json!({"type": "entity_id", "value": MASTER})),
    ]
    .map(|(field_id, value)| {
        json!({
            "key": {"table": 0, "entity_id": uuid(0).replace("01900000-0000-7000-9000", "00000000-0000-0000-0000"), "field_id": field_id},
            "value": value,
            "hlc": {"wall_ms": 0, "counter": 0, "actor_id": SERVER},
        })
    });
    let delta =
        json!({"from_seq": 0, "to_seq": 1, "has_more": false, "assets": [], "cells": cells});
    assert_eq!(e.merge_delta(&delta.to_string(), NOW).unwrap(), 6);
    assert_eq!(e.merge_delta(&delta.to_string(), NOW).unwrap(), 0);
    assert_eq!(e.revision(), 1);
    let song: Value = serde_json::from_str(&e.song_state_json()).unwrap();
    assert_eq!(song["meta"]["title"], "Song");
    assert_eq!(song["meta"]["time_sig_num"], 3);
}

#[test]
fn time_conversion_covers_the_song_range_and_count_in() {
    let mut c = Client::new();
    // 120 BPM: 960 ticks are 24_000 samples.
    assert_eq!(c.engine.tick_to_sample(960.0), 24_000.0);
    assert_eq!(c.engine.sample_to_tick(24_000.0), 960.0);
    assert_eq!(c.engine.tick_to_sample(-960.0), -24_000.0);
    assert_eq!(c.engine.sample_to_tick(-24_000.0), -960.0);
    assert_eq!(c.engine.tick_to_sample(f64::NAN), 0.0);
    assert_eq!(c.engine.sample_to_tick(f64::MAX), 23_040_000.0);
    assert_eq!(c.engine.tick_to_sample(f64::MAX), 23_040_000.0 * 25.0);

    c.edit(json!([cell(
        1,
        TEMPO,
        1,
        json!({"type": "u32", "value": 60_000})
    )]));
    assert_eq!(c.engine.tick_to_sample(960.0), 48_000.0);
}

#[test]
fn compile_returns_a_decodable_graph_slots_and_diagnostics() {
    let mut c = Client::new();
    c.edit(create_track());
    c.edit(create_plugin("daw://missing"));
    let bytes = c.engine.compile_graph(None).unwrap();
    let mut graph = CompiledGraph::new_boxed();
    decode_graph_into(&bytes, &mut graph).unwrap();

    let slots: Value = serde_json::from_str(&c.engine.track_slots_json()).unwrap();
    assert_eq!(slots.as_object().unwrap().len(), 2);
    for (id, slot) in slots.as_object().unwrap() {
        let track = graph.tracks()[slot.as_u64().unwrap() as usize];
        assert_eq!(track.track_id.to_string(), *id);
    }
    let diagnostics: Value = serde_json::from_str(&c.engine.diagnostics_json()).unwrap();
    assert_eq!(
        diagnostics,
        json!([{"kind": "UnavailablePlugin", "entityId": PLUGIN, "message": "Unknown plugin daw://missing"}])
    );
    assert!(c.engine.compile_graph(Some(TRACK)).is_ok());
    assert!(c.engine.compile_graph(Some("nope")).is_err());
}

// ── DTO parity with web/src/contracts/types.ts ───────────────────────────────

/// Field names of `export interface <name> { ... }`.
fn ts_fields(name: &str) -> BTreeSet<String> {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../web/src/contracts/types.ts"
    );
    let source = std::fs::read_to_string(path).unwrap();
    let start = source
        .find(&format!("export interface {name} {{"))
        .expect(name);
    let body = &source[start..];
    body[..body.find("\n}").unwrap()]
        .lines()
        .skip(1)
        .filter(|line| !line.trim_start().starts_with('/'))
        .filter_map(|line| line.split_once(':'))
        .map(|(field, _)| field.trim().trim_start_matches("readonly ").to_string())
        .collect()
}

fn assert_shape(value: &Value, interface: &str) {
    let fields: BTreeSet<String> = value
        .as_object()
        .expect(interface)
        .keys()
        .cloned()
        .collect();
    // An optional field (`name?`) is only expected where the value has it.
    let expected: BTreeSet<String> = ts_fields(interface)
        .into_iter()
        .filter_map(|field| match field.strip_suffix('?') {
            Some(name) => fields.contains(name).then(|| name.to_string()),
            None => Some(field),
        })
        .collect();
    assert_eq!(fields, expected, "{interface}");
}

/// A song with at least one entity in every table, from the shared validation vectors.
fn song_with_every_table() -> (Engine, Value) {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../daw-crdt/tests/vectors/validation_v1.json"
    );
    let vectors: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let input = |name: &str| {
        let mut vectors = vectors["vectors"].as_array().unwrap().iter();
        let vector = vectors.find(|v| v["name"] == name).unwrap();
        vector["input_json"].as_str().unwrap()
    };
    let json = input("valid_create_entities_all_tables");
    let mut engine = Engine::seeded(ME, SERVER, MASTER, TEMPO).unwrap();
    engine.apply_local_batch(json).unwrap();
    // The vectors share a batch id, a stamp and a clip id.
    let notes = input("valid_midi_clip_and_note")
        .replace("0000000000ff", "0000000000fe")
        .replace("000000000020", "000000000021")
        .replace("\"counter\":0", "\"counter\":1");
    engine.apply_local_batch(&notes).unwrap();
    (engine, serde_json::from_str(json).unwrap())
}

#[test]
fn song_state_json_matches_the_typescript_interfaces() {
    let (mut engine, _) = song_with_every_table();
    let song: Value = serde_json::from_str(&engine.song_state_json()).unwrap();
    assert_shape(&song, "SongStateDto");
    assert_shape(&song["meta"], "SongMetaDto");
    for (table, interface) in [
        ("tempo_events", "TempoEventDto"),
        ("tracks", "TrackDto"),
        ("clips", "clip"),
        ("plugins", "PluginInstanceDto"),
        ("automation_points", "AutomationPointDto"),
        ("routes", "RouteDto"),
        ("notes", "NoteDto"),
    ] {
        let entities = song[table].as_object().unwrap();
        assert!(!entities.is_empty(), "{table} is empty");
        for (id, entity) in entities {
            let interface = match entity["kind"].as_str() {
                Some("audio") if table == "clips" => "AudioClipDto",
                Some("midi") if table == "clips" => "MidiClipDto",
                _ => interface,
            };
            assert_shape(entity, interface);
            assert_eq!(entity["id"], *id);
        }
    }
    let assets = song["audio_assets"].as_object().unwrap();
    assert!(!assets.is_empty());
    for (hash, asset) in assets {
        assert_shape(asset, "AudioAssetDto");
        assert_eq!(asset["hash"], *hash);
        assert!(["flac", "pcm_f32_le"].contains(&asset["codec"].as_str().unwrap()));
    }
    for (id, clip) in song["clips"].as_object().unwrap() {
        assert!(
            ["ticks", "samples"].contains(&clip["start"]["type"].as_str().unwrap()),
            "{id}"
        );
    }
}

#[test]
fn batches_and_plugins_match_the_typescript_interfaces() {
    let (mut engine, _) = song_with_every_table();
    let undo: Value = serde_json::from_str(
        &engine
            .build_selective_undo(&uuid(1), NOW + 1e9)
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_shape(&undo, "ChangeBatchDto");
    assert_shape(&undo["hlc"], "HlcDto");
    assert_shape(&undo["writes"][0][0], "CellKeyDto");

    let plugins: Value = serde_json::from_str(&daw_client::builtin_plugins_json()).unwrap();
    assert_eq!(plugins.as_array().unwrap().len(), 16);
    for plugin in plugins.as_array().unwrap() {
        assert_shape(plugin, "PluginDescriptorDto");
        assert!(
            [
                "eq",
                "dynamics",
                "delay",
                "reverb",
                "instrument",
                "midi_effect",
                "utility"
            ]
            .contains(&plugin["category"].as_str().unwrap())
        );
        for param in plugin["params"].as_array().unwrap() {
            assert_shape(param, "ParamDescriptorDto");
            assert_eq!(param["unit"] == "enum", param.get("enum_labels").is_some());
        }
    }
    let vectors = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../daw-model/tests/vectors/builtin_plugins_v1.json"
    );
    let canonical: Value =
        serde_json::from_str(&std::fs::read_to_string(vectors).unwrap()).unwrap();
    assert_eq!(plugins, canonical);
}
