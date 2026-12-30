//! The warnings of PRD 0017 §3.6, shared with the TypeScript server through
//! `tests/vectors/batch_warnings_v1.json`. `UPDATE_VECTORS=1` rewrites that file.

use daw_crdt::{
    CellEntry, CellKey, CellValue, CrdtStore, Hlc, TableId, automation_field as af, batch_warnings,
    clip_field as cf, plugin_field as pf, route_field as rf, tempo_event_field as ef,
    track_field as tf,
};
use daw_model::limits::max_plugin_instances;
use daw_model::plugins::{URI_BUILTIN_DRUMS, URI_BUILTIN_EQ4, URI_BUILTIN_SYNTH, eq4_params};
use daw_model::{
    ActorId, AssetHash, AutomationTarget, BUILTIN_PLUGINS, EntityId, FiniteF32, Note, Rank,
    TimelinePos, TrackKind,
};
use serde_json::{Value, json};
use std::path::PathBuf;

type Write = (CellKey, CellValue);

fn id(kind: u8, n: u32) -> EntityId {
    let mut b = [0; 16];
    b[0] = kind;
    b[12..].copy_from_slice(&n.to_be_bytes());
    EntityId(b)
}

fn f(value: f32) -> CellValue {
    CellValue::FiniteF32(FiniteF32::new(value).unwrap())
}

fn track(n: u32, kind: TrackKind) -> Vec<Write> {
    let at = |field| CellKey::new(TableId::Track, id(2, n), field);
    vec![
        (at(tf::KIND), CellValue::EnumTag(kind as u8)),
        (at(tf::OUTPUT_TRACK_ID), CellValue::OptEntityId(None)),
        (at(tf::DELETED), CellValue::Bool(false)),
    ]
}

fn clip(n: u32, track: EntityId) -> Vec<Write> {
    let at = |field| CellKey::new(TableId::Clip, id(3, n), field);
    vec![
        (at(cf::TRACK_ID), CellValue::EntityId(track)),
        (at(cf::START), CellValue::TimelinePos(TimelinePos::Ticks(0))),
        (at(cf::DELETED), CellValue::Bool(false)),
    ]
}

fn plugin(n: u32, track: EntityId, uri: &str) -> Vec<Write> {
    let at = |field| CellKey::new(TableId::Plugin, id(4, n), field);
    vec![
        (at(pf::TRACK_ID), CellValue::EntityId(track)),
        (at(pf::SLOT_RANK), CellValue::Rank(Rank::new("V").unwrap())),
        (at(pf::PLUGIN_URI), CellValue::Str(uri.into())),
        (at(pf::BYPASS), CellValue::Bool(false)),
        (at(pf::DELETED), CellValue::Bool(false)),
    ]
}

fn param(plugin: u32, param_id: u32, value: f32) -> Write {
    (
        CellKey::new(TableId::PluginParam, id(4, plugin), param_id),
        f(value),
    )
}

fn note(n: u32, clip_id: EntityId, deleted: bool) -> Write {
    let note = Note {
        clip_id,
        start_tick: 0,
        length_ticks: 240,
        pitch: 60,
        velocity: 100,
        deleted,
    };
    (
        CellKey::new(TableId::Note, id(8, n), 0),
        CellValue::Note(note),
    )
}

fn automation(n: u32, target: AutomationTarget, value: f32) -> Vec<Write> {
    let at = |field| CellKey::new(TableId::Automation, id(6, n), field);
    vec![
        (at(af::TARGET), CellValue::AutomationTarget(target)),
        (at(af::TICK), CellValue::U64(0)),
        (at(af::VALUE), f(value)),
        (at(af::DELETED), CellValue::Bool(false)),
    ]
}

fn route(n: u32, src: EntityId, dst: EntityId) -> Vec<Write> {
    let at = |field| CellKey::new(TableId::Route, id(7, n), field);
    vec![
        (at(rf::SRC_TRACK_ID), CellValue::EntityId(src)),
        (at(rf::DST_TRACK_ID), CellValue::EntityId(dst)),
        (at(rf::DELETED), CellValue::Bool(false)),
    ]
}

fn tempo(n: u32, tick: u64, bpm_milli: u32) -> Vec<Write> {
    let at = |field| CellKey::new(TableId::TempoEvent, id(1, n), field);
    vec![
        (at(ef::TICK), CellValue::U64(tick)),
        (at(ef::BPM_MILLI), CellValue::U32(bpm_milli)),
        (at(ef::DELETED), CellValue::Bool(false)),
    ]
}

fn delete(table: TableId, id: EntityId) -> Write {
    let key = CellKey::new(table, id, table.deleted_field_id().unwrap());
    (key, CellValue::Bool(true))
}

fn warnings(before: &[Write], batch: &[Write]) -> Value {
    let mut store = CrdtStore::new();
    let hlc = Hlc::new(1, 0, ActorId([1; 16]));
    // The batch overwrites what was there, as a newer one does.
    for (key, value) in before.iter().chain(batch) {
        let (key, value) = (*key, value.clone());
        store.cells.insert(key, CellEntry { key, value, hlc });
    }
    json!(batch_warnings(&store, batch.iter().map(|(key, _)| key)))
}

/// Name, what the song holds, the batch, and the codes that must come out.
type Case = (&'static str, Vec<Write>, Vec<Write>, Vec<&'static str>);

fn cases() -> Vec<Case> {
    let (t1, t2, gone) = (id(2, 1), id(2, 2), id(2, 9));
    let midi = |n| track(n, TrackKind::Midi);
    let eq = |n| plugin(n, t1, URI_BUILTIN_EQ4);
    let synths = |range: std::ops::RangeInclusive<u32>| -> Vec<Write> {
        range
            .flat_map(|n| [midi(n), plugin(n, id(2, n), URI_BUILTIN_SYNTH)].concat())
            .collect()
    };
    let on_param = |param_id| AutomationTarget::PluginParam {
        plugin_id: id(4, 1),
        param_id,
    };
    let hpf = eq4_params::HPF_HZ;
    let mut bypassed = synths(17..=17);
    bypassed[6].1 = CellValue::Bool(true);
    assert_eq!(bypassed[6].0.field_id, pf::BYPASS);
    vec![
        (
            "nothing_wrong",
            midi(1),
            [
                clip(1, t1),
                vec![note(1, id(3, 1), false)],
                eq(1),
                vec![param(1, hpf, 80.0)],
            ]
            .concat(),
            vec![],
        ),
        (
            "parents_in_the_same_batch_in_any_order",
            vec![],
            [vec![note(1, id(3, 1), false)], clip(1, t1), midi(1)].concat(),
            vec![],
        ),
        (
            "param_too_high",
            [midi(1), eq(1)].concat(),
            vec![param(1, hpf, 1.0e6)],
            vec!["param_out_of_range"],
        ),
        (
            "param_too_low",
            [midi(1), eq(1)].concat(),
            vec![param(1, hpf, 0.1)],
            vec!["param_out_of_range"],
        ),
        (
            "param_unknown",
            [midi(1), eq(1)].concat(),
            vec![param(1, 999, 1.0)],
            vec!["unknown_param"],
        ),
        (
            "param_unset",
            [midi(1), eq(1)].concat(),
            vec![(param(1, 999, 1.0).0, CellValue::Unset)],
            vec![],
        ),
        (
            "param_of_an_unknown_plugin",
            midi(1),
            [plugin(1, t1, "daw://builtin/later"), vec![param(1, 1, 1.0)]].concat(),
            vec!["unknown_plugin"],
        ),
        (
            "param_without_a_plugin",
            vec![],
            vec![param(1, 1, 1.0), param(1, 2, 1.0)],
            vec!["missing_parent"],
        ),
        (
            "automation_out_of_range",
            [midi(1), eq(1), route(1, t1, t1)].concat(),
            [
                automation(1, on_param(hpf), -3.5),
                automation(2, AutomationTarget::TrackGain(t1), 30.0),
                automation(3, AutomationTarget::TrackPan(t1), -1.7),
                automation(4, AutomationTarget::RouteGain(id(7, 1)), 12.5),
                automation(5, on_param(999), 1.0),
            ]
            .concat(),
            vec![
                "param_out_of_range",
                "param_out_of_range",
                "param_out_of_range",
                "param_out_of_range",
                "unknown_param",
            ],
        ),
        (
            "automation_without_a_target",
            vec![],
            [
                automation(1, on_param(hpf), 80.0),
                automation(2, AutomationTarget::TrackGain(t1), 0.0),
                automation(3, AutomationTarget::RouteGain(id(7, 1)), 0.0),
            ]
            .concat(),
            vec!["missing_parent"; 3],
        ),
        (
            "notes_of_a_missing_clip_warn_once",
            vec![],
            (1..=40).map(|n| note(n, id(3, 1), false)).collect(),
            vec!["missing_parent"],
        ),
        (
            "a_deleted_note_needs_no_clip",
            vec![],
            vec![note(1, id(3, 1), true)],
            vec![],
        ),
        (
            "clip_on_a_deleted_track",
            [midi(1), vec![delete(TableId::Track, t1)]].concat(),
            clip(1, t1),
            vec!["missing_parent"],
        ),
        (
            "track_and_clip_deleted_together",
            [midi(1), clip(1, t1)].concat(),
            vec![delete(TableId::Track, t1), delete(TableId::Clip, id(3, 1))],
            vec![],
        ),
        (
            "route_output_and_sidechain_without_a_track",
            [midi(1), eq(1)].concat(),
            {
                let mut w = route(1, t1, gone);
                w.push((
                    CellKey::new(TableId::Track, t1, tf::OUTPUT_TRACK_ID),
                    CellValue::OptEntityId(Some(t2)),
                ));
                w.push((
                    CellKey::new(TableId::Plugin, id(4, 1), pf::SIDECHAIN_TRACK_ID),
                    CellValue::OptEntityId(Some(id(2, 8))),
                ));
                w
            },
            vec!["missing_parent"; 3],
        ),
        (
            "pad_sample_without_a_plugin",
            vec![],
            vec![(
                CellKey::new(TableId::PadSample, id(4, 1), 3),
                CellValue::AssetHash(AssetHash([7; 32])),
            )],
            vec!["missing_parent"],
        ),
        (
            "second_tempo_on_a_tick",
            tempo(1, 0, 120_000),
            tempo(2, 0, 92_500),
            vec!["duplicate_tempo_tick"],
        ),
        (
            "tempo_moved_off_the_tick",
            [tempo(1, 0, 120_000), tempo(2, 0, 92_000)].concat(),
            vec![tempo(2, 960, 92_000).remove(0)],
            vec![],
        ),
        (
            "tempo_replaces_a_deleted_one",
            tempo(1, 0, 120_000),
            [
                vec![delete(TableId::TempoEvent, id(1, 1))],
                tempo(2, 0, 92_000),
            ]
            .concat(),
            vec![],
        ),
        (
            "sixteen_synths_fit",
            synths(1..=15),
            synths(16..=16),
            vec![],
        ),
        (
            "the_seventeenth_synth",
            synths(1..=16),
            synths(17..=17),
            vec!["instance_limit"],
        ),
        (
            "a_bypassed_synth_does_not_count",
            synths(1..=16),
            bypassed,
            vec![],
        ),
        (
            "a_second_instrument_does_not_count",
            synths(1..=16),
            {
                let mut w = plugin(30, t1, URI_BUILTIN_SYNTH);
                w[1].1 = CellValue::Rank(Rank::new("k").unwrap());
                w
            },
            vec![],
        ),
        (
            "the_same_limit_warns_once",
            (1..=10)
                .flat_map(|n| [midi(n), plugin(n, id(2, n), URI_BUILTIN_DRUMS)].concat())
                .collect(),
            (1..=10)
                .flat_map(|n| plugin(n, id(2, n), URI_BUILTIN_DRUMS))
                .collect(),
            vec!["instance_limit"],
        ),
        (
            "at_most_32",
            [midi(1), eq(1)].concat(),
            (1_000..1_040).map(|p| param(1, p, 0.0)).collect(),
            vec!["unknown_param"; 32],
        ),
    ]
}

#[test]
fn warnings_match_the_vectors_shared_with_the_server() {
    let mut out = Vec::new();
    for (name, before, batch, codes) in cases() {
        let warnings = warnings(&before, &batch);
        let got: Vec<&str> = warnings
            .as_array()
            .unwrap()
            .iter()
            .map(|w| w["code"].as_str().unwrap())
            .collect();
        assert_eq!(got, codes, "{name}: {warnings}");
        out.push(json!({ "name": name, "before": before, "batch": batch, "warnings": warnings }));
    }
    let limits: serde_json::Map<String, Value> = BUILTIN_PLUGINS
        .iter()
        .filter_map(|p| Some((p.uri.to_string(), json!(max_plugin_instances(&p.uri)?))))
        .collect();
    let file = json!({ "version": 1, "max_plugin_instances": limits, "cases": out });
    let rendered = format!("{}\n", serde_json::to_string(&file).unwrap())
        .replace("{\"batch\":", "\n{\"batch\":");
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/vectors/batch_warnings_v1.json");
    if std::env::var("UPDATE_VECTORS").as_deref() == Ok("1") {
        std::fs::write(&path, &rendered).unwrap();
    }
    let on_disk =
        std::fs::read_to_string(&path).expect("run UPDATE_VECTORS=1 cargo test -p daw-crdt");
    assert!(on_disk == rendered, "batch_warnings_v1.json drifted");
}
