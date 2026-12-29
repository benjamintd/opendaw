//! Writes down what audio quantize finds and plans in native code, for the browser's WASM to
//! match bit for bit (`web/src/state/audioQuantizeWasm.test.ts`). `UPDATE_GOLDEN=1` rewrites it.

use daw_client::{Engine, OnsetAnalyzer};
use daw_crdt::compute_asset_hash;
use daw_model::{AssetHash, AudioAsset, AudioCodec};
use serde_json::{Value, json};
use std::path::PathBuf;

const ACTOR: &str = "01900000-0000-7000-8000-0000000000aa";
const TRACK: &str = "01900000-0000-7000-8000-000000000010";
const CLIP: &str = "01900000-0000-7000-8000-000000000011";
const FRAMES: usize = 480_000;

/// Decaying bursts of noise over a noise floor. The test in the browser has the same formula.
fn signal(seed: u32) -> Vec<f32> {
    let mut state = seed;
    let mut random = || {
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        state
    };
    let mut level = 0.0_f32;
    (0..FRAMES)
        .map(|_| {
            if random() % 9_000 == 0 {
                level = 0.2 + (random() % 600) as f32 / 1_000.0;
            }
            level *= 0.999_3;
            let noise = (random() % 65_536) as f32 / 32_768.0 - 1.0;
            noise * (level + 0.004)
        })
        .collect()
}

/// A song with one audio clip, as the server would send it.
fn delta() -> Value {
    let mut asset = AudioAsset {
        hash: AssetHash::ZERO,
        sample_rate_hz: 48_000,
        channels: 2,
        total_samples: FRAMES as u64 + 1_000,
        chunk_hashes: vec![AssetHash::from_bytes([1; 32]); 6],
        peaks_hash: AssetHash::from_bytes([2; 32]),
        codec: AudioCodec::PcmF32Le,
    };
    asset.hash = compute_asset_hash(&asset);
    let clip = [
        ("entity_id", json!(TRACK)),
        ("str", json!("Take é")),
        ("timeline_pos", json!({"type": "samples", "value": 30_011})),
        ("bool", json!(false)),
        ("enum_tag", json!(0)),
        ("asset_hash", json!(asset.hash)),
        ("u64", json!(1_000)),
        ("u64", json!(FRAMES)),
        ("finite_f32", json!(-3.0)),
        ("u32", json!(100)),
        ("u32", json!(2_000)),
        ("bool", json!(false)),
    ];
    let cells: Vec<Value> = clip
        .into_iter()
        .enumerate()
        .map(|(field_id, (kind, value))| {
            json!({
                "key": {"table": 3, "entity_id": CLIP, "field_id": field_id},
                "value": {"type": kind, "value": value},
                "hlc": {"wall_ms": 5, "counter": 0, "actor_id": ACTOR},
            })
        })
        .collect();
    json!({"from_seq": 0, "to_seq": 1, "has_more": false, "assets": [asset], "cells": cells})
}

fn engine() -> Engine {
    let mut engine = Engine::seeded(
        ACTOR,
        ACTOR,
        "01900000-0000-7000-8000-000000000001",
        "01900000-0000-7000-8000-000000000002",
    )
    .unwrap();
    engine.merge_delta(&delta().to_string(), 1e12).unwrap();
    engine
}

fn request(onsets: &[f64], audible: Option<f64>, params: [u64; 4]) -> Value {
    let [grid_ticks, swing_bp, strength_bp, crossfade_ms] = params;
    json!({
        "clip_id": CLIP,
        "onset_offsets_samples": onsets.iter().map(|&o| o as u64).collect::<Vec<_>>(),
        "first_audible_sample": audible.map(|a| a as u64),
        "grid_ticks": grid_ticks, "swing_bp": swing_bp,
        "strength_bp": strength_bp, "crossfade_ms": crossfade_ms,
    })
}

#[test]
fn browser_golden() {
    let (left, right) = (signal(1), signal(2));
    let mut analyzer = OnsetAnalyzer::new();
    for (l, r) in left.chunks(96_000).zip(right.chunks(96_000)) {
        analyzer.push(l, r);
    }
    analyzer.finish();
    let audible = analyzer.first_audible_sample();
    let onsets: Vec<Value> = [0.01, 0.03, 0.08, 0.15, 0.3, 0.5, 0.8]
        .iter()
        .map(|&threshold: &f32| {
            json!({"threshold_pct": (threshold * 100.0).round(), "offsets": analyzer.onsets(threshold)})
        })
        .collect();

    let mut engine = engine();
    let found = analyzer.onsets(0.15);
    let mut plans = Vec::new();
    for params in [
        [240, 5_000, 10_000, 10],
        [240, 6_200, 5_000, 0],
        [480, 5_000, 0, 50],
        [3_840, 5_000, 10_000, 8],
    ] {
        let request = request(&found, audible, params);
        let plan = engine.plan_audio_quantize(&request.to_string()).unwrap();
        let plan: Value = serde_json::from_str(&plan).unwrap();
        plans.push(json!({"request": request, "plan": plan}));
    }
    assert_eq!(plans[0]["plan"]["status"], "ready");
    let golden = json!({"frames": FRAMES, "delta": delta(), "first_audible_sample": audible, "onsets": onsets, "plans": plans});

    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../fixtures/golden/audio_quantize_v1.json");
    if std::env::var("UPDATE_GOLDEN").as_deref() == Ok("1") {
        std::fs::write(&path, format!("{golden}\n")).unwrap();
    }
    let expected: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    // Through text, as numbers like 1.0 and 1 are not equal in `serde_json`.
    let golden: Value = serde_json::from_str(&golden.to_string()).unwrap();
    assert!(golden == expected, "changed; see UPDATE_GOLDEN");
}

#[test]
fn says_why_there_is_no_plan() {
    let mut engine = engine();
    let mut plan = |onsets: &[f64], params| {
        let json = engine.plan_audio_quantize(&request(onsets, None, params).to_string());
        json.map(|json| serde_json::from_str::<Value>(&json).unwrap())
    };
    let straight = [60, 5_000, 0, 10];
    let many: Vec<f64> = (0..86).map(|n| f64::from(n) * 3_000.0).collect();
    assert_eq!(
        plan(&many, straight).unwrap(),
        json!({"status": "too_many_slices", "slice_count": 86})
    );
    let most = plan(&many[..85], straight).unwrap();
    assert_eq!(most["slices"].as_array().unwrap().len(), 85);
    assert_eq!(plan(&[], straight).unwrap(), json!({"status": "no_onsets"}));
    assert!(plan(&[0.0], [60, 5_000, 0, 51]).is_err());
}
