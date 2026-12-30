//! The groove preview of the piano roll and Commit Groove against what the compiler plays
//! (PRD 0020 §2.6).

use daw_client::Engine;
use daw_graph::{CompiledGraph, CompiledNote, decode_graph_into};
use serde_json::{Value, json};

const TRACK: &str = "01900000-0000-7000-8000-000000000010";
const PLUGIN: &str = "01900000-0000-7000-8000-000000000011";
const CLIP: &str = "01900000-0000-7000-8000-000000000012";
const GROOVE: &str = "01900000-0000-7000-8000-000000000013";
const NIL: &str = "00000000-0000-0000-0000-000000000000";
const NOW: f64 = 1_700_000_000_000.0;
const CLIP_START: u64 = 3_840 + 60;
const CLIP_OFFSET: u64 = 100;
const CLIP_LENGTH: u64 = 15_360;

struct Client {
    engine: Engine,
    batches: u32,
}

fn write(table: u32, entity_id: &str, field_id: u32, kind: &str, value: Value) -> Value {
    json!([{"table": table, "entity_id": entity_id, "field_id": field_id}, {"type": kind, "value": value}])
}

fn note_id(n: u32) -> String {
    format!("01900000-0000-7000-9000-{n:012x}")
}

fn note_write(n: u32, start_tick: u64, velocity: u64) -> Value {
    let value = json!({"clip_id": CLIP, "start_tick": start_tick, "length_ticks": 200,
        "pitch": 40 + n % 40, "velocity": velocity, "deleted": false});
    write(8, &note_id(n), 0, "note", value)
}

impl Client {
    fn edit(&mut self, writes: Vec<Value>) {
        self.batches += 1;
        let hlc: Value = serde_json::from_str(&self.engine.tick_hlc(NOW).unwrap()).unwrap();
        let id = format!("01900000-0000-7000-a000-{:012x}", self.batches);
        let batch =
            json!({"batch_id": id, "hlc": hlc, "label": "Edit", "assets": [], "writes": writes});
        self.engine.apply_local_batch(&batch.to_string()).unwrap();
    }

    fn song(&mut self) -> Value {
        serde_json::from_str(&self.engine.song_state_json()).unwrap()
    }

    fn compiled(&mut self, preview: Option<&str>) -> Vec<CompiledNote> {
        let bytes = self
            .engine
            .compile_graph_with_groove(None, preview)
            .unwrap();
        let mut graph = CompiledGraph::new_boxed();
        decode_graph_into(&bytes, &mut graph).unwrap();
        graph.notes().to_vec()
    }

    fn grooved(&mut self, preview: Option<&str>) -> Value {
        serde_json::from_str(&self.engine.grooved_notes_json(TRACK, preview).unwrap()).unwrap()
    }

    /// Start sample, pitch and velocity of each note as the piano roll shows it.
    fn ghosts(&mut self, preview: Option<&str>) -> Vec<(u32, u8, u8)> {
        let song = self.song();
        let grooved = self.grooved(preview);
        let mut out: Vec<_> = grooved
            .as_object()
            .unwrap()
            .iter()
            .map(|(id, at)| {
                let tick = CLIP_START + at[0].as_u64().unwrap() - CLIP_OFFSET;
                let pitch = song["notes"][id]["pitch"].as_u64().unwrap() as u8;
                let sample = self.engine.tick_to_sample(tick as f64) as u32;
                (sample, pitch, at[1].as_u64().unwrap() as u8)
            })
            .collect();
        out.sort_unstable();
        out
    }
}

fn heard(notes: &[CompiledNote]) -> Vec<(u32, u8, u8)> {
    let mut out: Vec<_> = notes
        .iter()
        .map(|n| (n.start_sample, n.pitch, n.velocity))
        .collect();
    out.sort_unstable();
    out
}

/// A swung track with sloppy notes, in a clip that starts off the grid and hides its first ticks.
fn client() -> Client {
    let engine = Engine::seeded(
        "01900000-0000-7000-8000-0000000000aa",
        "01900000-0000-7000-8000-0000000000cc",
        "01900000-0000-7000-8000-000000000001",
        "01900000-0000-7000-8000-000000000002",
    );
    let mut client = Client {
        engine: engine.unwrap(),
        batches: 0,
    };
    let steps = json!([
        {"tick_offset": -30, "velocity_delta": 9},
        {"tick_offset": 44, "velocity_delta": -25},
        {"tick_offset": 0, "velocity_delta": 0},
    ]);
    let mut writes = vec![
        write(2, TRACK, 0, "str", json!("Keys")),
        write(2, TRACK, 1, "enum_tag", json!(3)),
        write(2, TRACK, 2, "rank", json!("V")),
        write(2, TRACK, 3, "u32", json!(0)),
        write(2, TRACK, 4, "finite_f32", json!(0.0)),
        write(2, TRACK, 5, "finite_f32", json!(0.0)),
        write(2, TRACK, 6, "bool", json!(false)),
        write(2, TRACK, 7, "bool", json!(false)),
        write(
            2,
            TRACK,
            8,
            "opt_entity_id",
            json!("01900000-0000-7000-8000-000000000001"),
        ),
        write(2, TRACK, 9, "bool", json!(false)),
        write(4, PLUGIN, 0, "entity_id", json!(TRACK)),
        write(4, PLUGIN, 1, "rank", json!("V")),
        write(4, PLUGIN, 2, "str", json!("daw://builtin/synth")),
        write(4, PLUGIN, 3, "bool", json!(false)),
        write(4, PLUGIN, 4, "bool", json!(false)),
        write(13, GROOVE, 0, "str", json!("Mine")),
        write(13, GROOVE, 1, "u32", json!(240)),
        write(13, GROOVE, 2, "groove_steps", steps),
        write(13, GROOVE, 3, "u32", json!(4_000)),
        write(13, GROOVE, 4, "u32", json!(9_000)),
        write(13, GROOVE, 5, "u32", json!(5_000)),
        write(13, GROOVE, 6, "i32", json!(8_000)),
        write(13, GROOVE, 7, "bool", json!(false)),
        write(0, NIL, 6, "opt_entity_id", json!(GROOVE)),
    ];
    for (field, kind, value) in [
        (0, "entity_id", json!(TRACK)),
        (1, "str", json!("Clip")),
        (
            2,
            "timeline_pos",
            json!({"type": "ticks", "value": CLIP_START}),
        ),
        (3, "bool", json!(false)),
        (4, "enum_tag", json!(1)),
        (11, "bool", json!(false)),
        (12, "u64", json!(CLIP_LENGTH)),
        (13, "u64", json!(CLIP_OFFSET)),
    ] {
        writes.push(write(3, CLIP, field, kind, value));
    }
    // From before the window to after it, at uneven distances.
    writes.extend((0..200).map(|n| note_write(n, u64::from(n) * 83, 1 + u64::from(n * 37 % 127))));
    client.edit(writes);
    client
}

#[test]
fn the_preview_shows_what_the_compiler_plays() {
    let mut client = client();
    let plain = heard(&client.compiled(None));
    assert!(plain.len() > 180);
    assert_eq!(client.ghosts(None), plain);

    let mut groove = client.song()["grooves"][GROOVE].clone();
    groove["timing_bp"] = json!(2_000);
    groove["quantize_bp"] = json!(10_000);
    let previews = [
        json!({"amount_bp": 0}),
        json!({"amount_bp": 13_000}),
        json!({"groove": groove}),
        json!({"amount_bp": 5_000, "groove": groove}),
    ];
    for preview in previews.map(|p| p.to_string()) {
        let previewed = heard(&client.compiled(Some(&preview)));
        assert_ne!(previewed, plain, "{preview}");
        assert_eq!(client.ghosts(Some(&preview)), previewed, "{preview}");
    }
    // Nothing of it stays.
    assert_eq!(heard(&client.compiled(None)), plain);

    // What the preview sounds like is what the committed values sound like.
    let preview = json!({"groove": groove}).to_string();
    let previewed = client.compiled(Some(&preview));
    client.edit(vec![
        write(13, GROOVE, 4, "u32", json!(2_000)),
        write(13, GROOVE, 3, "u32", json!(10_000)),
    ]);
    assert_eq!(client.compiled(None), previewed);
}

#[test]
fn a_preview_of_a_groove_that_is_gone_changes_nothing() {
    let mut client = client();
    let groove = client.song()["grooves"][GROOVE].clone();
    let preview = json!({"groove": groove}).to_string();
    client.edit(vec![write(13, GROOVE, 7, "bool", json!(true))]);
    let straight = client.compiled(None);
    assert_eq!(client.compiled(Some(&preview)), straight);
    assert_eq!(client.grooved(Some(&preview)), Value::Null);
    assert!(
        client
            .engine
            .compile_graph_with_groove(None, Some("{"))
            .is_err()
    );
}

#[test]
fn committed_notes_play_the_same_without_the_groove() {
    let mut client = client();
    let before = client.compiled(None);
    let song = client.song();
    let mut writes = vec![write(2, TRACK, 10, "groove_mode", json!({"type": "none"}))];
    for (id, at) in client.grooved(None).as_object().unwrap() {
        let mut note = song["notes"][id].clone();
        note.as_object_mut().unwrap().remove("id");
        note["start_tick"] = at[0].clone();
        note["velocity"] = at[1].clone();
        writes.push(write(8, id, 0, "note", note));
    }
    client.edit(writes);
    assert_eq!(client.compiled(None), before);
    assert_eq!(client.grooved(None), Value::Null);

    let undo = client
        .engine
        .build_selective_undo(&note_id(9_999), NOW)
        .unwrap();
    client.engine.apply_local_batch(&undo.unwrap()).unwrap();
    // The song from before had no value for the mode, and gets the default.
    assert_eq!(client.song(), song);
    assert_eq!(client.compiled(None), before);
}
