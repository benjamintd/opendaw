//! Render parity with `OfflineRenderer`, fail-closed audio and telemetry (ADR 0005 §3).

mod common;

use common::{Mock, Sandbox, eid, offline_workspace, sine};
use daw_cli::audio::render_sha256;
use daw_cli::import::{Pcm, decode, peaks_blob, to_canonical_rate};
use daw_crdt::{CrdtStore, compute_asset_hash, materialize};
use daw_dsp::{AssetReader, EngineConfig, OfflineRenderer};
use daw_graph::{CompileOptions, CompiledGraph, compile_into};
use daw_model::plugins::URI_BUILTIN_DRUMS;
use daw_model::{
    AssetHash, AudioAsset, AudioCodec, Clip, ClipKind, FiniteF32, PluginInstance, Rank, SongState,
    TimelinePos, Track, TrackKind,
};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::PathBuf;

struct Memory(BTreeMap<AssetHash, [Vec<f32>; 2]>);

impl AssetReader for Memory {
    fn read_samples(&self, hash: AssetHash, start: u64, l: &mut [f32], r: &mut [f32]) -> usize {
        let [left, right] = &self.0[&hash];
        let start = (start as usize).min(left.len());
        let n = l.len().min(left.len() - start);
        l[..n].copy_from_slice(&left[start..start + n]);
        r[..n].copy_from_slice(&right[start..start + n]);
        n
    }
}

fn reference_sha(state: &SongState, audio: &Memory, start: u64, end: u64) -> String {
    let mut graph = CompiledGraph::new_boxed();
    compile_into(state, CompileOptions::default(), &mut graph);
    let config = EngineConfig {
        debug_assert_finite: false,
    };
    let out = OfflineRenderer::render_range(&graph, audio, start, end, None, config);
    render_sha256(&out.left, &out.right)
}

#[test]
fn golden_fixtures_render_bit_exactly() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/golden");
    let read = |name: &str| std::fs::read(dir.join(name)).unwrap();
    let manifest: Value = serde_json::from_slice(&read("manifest_v1.json")).unwrap();
    let mut checked = 0;
    for f in manifest["fixtures"].as_array().unwrap() {
        if f["requires_test_plugins"] == true && !cfg!(feature = "test-plugins") {
            continue;
        }
        if f["name"] == "sampler" || f["name"] == "drum_kit" {
            // Made-up recordings, which no pack has.
            continue;
        }
        let sandbox = Sandbox::new();
        let mut state: SongState =
            serde_json::from_slice(&read(f["song_state_file"].as_str().unwrap())).unwrap();
        // Fixture hashes are symbolic; the CLI verifies real ones.
        let mut renamed = BTreeMap::new();
        for a in f["assets"].as_array().unwrap() {
            let bytes = read(a["file"].as_str().unwrap());
            let old: AssetHash = serde_json::from_value(a["hash"].clone()).unwrap();
            let mut asset = state.audio_assets.remove(&old).unwrap();
            asset.codec = AudioCodec::PcmF32Le;
            asset.chunk_hashes = vec![sandbox.cache_chunk(&bytes)];
            asset.hash = compute_asset_hash(&asset);
            renamed.insert(old, asset.hash);
            state.audio_assets.insert(asset.hash, asset);
        }
        for clip in state.clips.values_mut() {
            if let ClipKind::Audio { asset_hash, .. } = &mut clip.kind {
                *asset_hash = renamed[asset_hash];
            }
        }
        offline_workspace(&sandbox, &state);
        let range = format!("{}..{}", f["start_sample"], f["end_sample"]);
        let data = sandbox.ok(&["render", "--samples", &range, "--offline"]);
        assert_eq!(data["render_sha256"], f["sha256"], "{}", f["name"]);
        assert_eq!(data["nan_guard_faults"], f["expected_nan_guard_faults"]);
        assert_eq!(data["pdc_master_latency"], f["pdc_master_latency"]);
        checked += 1;
    }
    assert_eq!(checked, if cfg!(feature = "test-plugins") { 9 } else { 8 });
}

/// One stereo clip of noise starting at sample `at`, cached as real chunks.
fn noise_song(sandbox: &Sandbox, frames: usize, at: u64) -> (SongState, Memory) {
    let (mut s, _) = materialize(&CrdtStore::new_seeded(common::actor(9), eid(1), eid(2)));
    let mut x = 1u32;
    let mut noise = || -> Vec<f32> {
        (0..frames)
            .map(|_| {
                x = x.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                (x >> 8) as f32 / 16_777_216.0 - 0.5
            })
            .collect()
    };
    let channels = [noise(), noise()];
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
    let track = Track {
        name: "Noise".into(),
        kind: TrackKind::Audio,
        rank: Rank::first(),
        color_rgb: 0,
        gain_db: FiniteF32::new(-3.0).unwrap(),
        pan: FiniteF32::new(0.25).unwrap(),
        mute: false,
        solo: false,
        output_track_id: Some(eid(1)),
        deleted: false,
    };
    s.tracks.insert(eid(10), track);
    let clip = Clip {
        track_id: eid(10),
        name: "Noise".into(),
        start: TimelinePos::Samples(at),
        mute: false,
        kind: ClipKind::Audio {
            asset_hash: asset.hash,
            asset_offset_samples: 0,
            length_samples: frames as u64,
            gain_db: FiniteF32::ZERO,
            fade_in_samples: 100,
            fade_out_samples: 200,
        },
        deleted: false,
    };
    s.clips.insert(eid(20), clip);
    let memory = Memory(BTreeMap::from([(asset.hash, channels)]));
    s.audio_assets.insert(asset.hash, asset);
    offline_workspace(sandbox, &s);
    (s, memory)
}

#[test]
fn multi_chunk_render_matches_the_renderer_and_the_written_wav() {
    let sandbox = Sandbox::new();
    let (state, memory) = noise_song(&sandbox, 250_000, 777);
    let whole = sandbox.ok(&["render", "--offline"]);
    assert_eq!(whole["end_sample"], 250_777);
    assert_eq!(
        whole["render_sha256"],
        reference_sha(&state, &memory, 0, 250_777)
    );

    let out = sandbox.dir.path().join("out.wav");
    let out = out.to_str().unwrap();
    let args = [
        "render",
        "--samples",
        "95001..193003",
        "--offline",
        "--format",
        "wavf32",
    ];
    let part = sandbox.ok(&[&args[..], &["--out", out]].concat());
    assert_eq!(
        part["render_sha256"],
        reference_sha(&state, &memory, 95_001, 193_003)
    );
    let samples: Vec<f32> = hound::WavReader::open(out)
        .unwrap()
        .samples::<f32>()
        .map(Result::unwrap)
        .collect();
    let side = |i| {
        samples
            .iter()
            .skip(i)
            .step_by(2)
            .copied()
            .collect::<Vec<f32>>()
    };
    assert_eq!(part["render_sha256"], render_sha256(&side(0), &side(1)));

    sandbox.ok(&["render", "--samples", "0..4800", "--offline", "--out", out]);
    let spec = hound::WavReader::open(out).unwrap().spec();
    assert_eq!(
        (spec.bits_per_sample, spec.channels, spec.sample_rate),
        (24, 2, 48_000)
    );

    // The only track runs at unity into Master, so its stem equals the mix.
    let stem = sandbox.ok(&["render", "--offline", "--track", "Noise"]);
    assert_eq!(stem["render_sha256"], whole["render_sha256"]);
}

#[test]
fn a_missing_or_corrupt_chunk_exits_4_even_in_the_tail() {
    let sandbox = Sandbox::new();
    let (state, _) = noise_song(&sandbox, 200_000, 10);
    let asset = state.audio_assets.values().next().unwrap();
    let second = sandbox.chunk_path(&asset.chunk_hashes[1].to_string());
    let good = std::fs::read(&second).unwrap();
    // Chunk 1 starts at sample 96_010: outside 0..96_005 but inside its aligned window.
    let tail = ["analyze", "--samples", "0..96005", "--offline"];
    sandbox.ok(&tail);

    std::fs::remove_file(&second).unwrap();
    for command in ["analyze", "render", "compare"] {
        let e = sandbox.fails(4, &[command, "--samples", "0..96005", "--offline"]);
        assert_eq!(e["code"], "chunk_missing");
        assert_eq!(
            e["details"]["chunk_hash"],
            asset.chunk_hashes[1].to_string()
        );
    }
    sandbox.ok(&["analyze", "--samples", "0..95000", "--offline"]);

    let mut bad = good.clone();
    bad[12_345] ^= 1;
    for bytes in [&bad[..], &good[..100], &[]] {
        std::fs::write(&second, bytes).unwrap();
        assert_eq!(sandbox.fails(4, &tail)["code"], "chunk_corrupt");
    }
    std::fs::write(&second, &good).unwrap();
    sandbox.ok(&tail);
}

#[cfg(feature = "test-plugins")]
#[test]
fn a_missing_chunk_in_the_pdc_tail_exits_4() {
    let sandbox = Sandbox::new();
    let (mut state, _) = noise_song(&sandbox, 200_000, 0);
    let plugin = daw_model::PluginInstance {
        track_id: eid(10),
        slot_rank: Rank::first(),
        plugin_uri: daw_graph::URI_TEST_FIXED_LATENCY_64.into(),
        bypass: false,
        deleted: false,
        sidechain_track_id: None,
        sidechain_pre_fader: false,
    };
    state.plugins.insert(eid(30), plugin);
    offline_workspace(&sandbox, &state);
    // Both ends are quantum aligned, so only the 64 samples of latency reach chunk 1.
    let args = ["render", "--samples", "0..96000", "--offline"];
    assert_eq!(sandbox.ok(&args)["pdc_master_latency"], 64);
    let asset = state.audio_assets.values().next().unwrap();
    std::fs::remove_file(sandbox.chunk_path(&asset.chunk_hashes[1].to_string())).unwrap();
    assert_eq!(sandbox.fails(4, &args)["code"], "chunk_missing");
}

/// Imports a file onto a fresh audio track and returns the analysis of the whole song.
fn analyze_audio(rate: u32, channels: &[Vec<f32>], extra: &[&str]) -> Value {
    let (mock, sandbox) = (Mock::start(), Sandbox::new());
    sandbox.pull(&mock);
    // Audio tracks use a constant-power pan law, -3.01 dB at the center; undo it.
    sandbox.write("tracks/new.toml", "name = \"T\"\ngain_db = 3.0103\n");
    let wav = sandbox.wav("in.wav", rate, channels);
    sandbox.ok(&["import", &wav, "--track", "T", "--at-samples", "0"]);
    sandbox.ok(&[&["analyze"], extra].concat())
}

fn near(v: &Value, expected: f64, tolerance: f64) {
    let x = v
        .as_f64()
        .unwrap_or_else(|| panic!("{v} should be near {expected}"));
    assert!(
        (x - expected).abs() <= tolerance,
        "{x} should be near {expected}"
    );
}

#[test]
fn sine_telemetry() {
    let tone = sine(1_000.0, -14.0, 48_000, 4 * 48_000);
    let t = analyze_audio(48_000, &[tone.clone(), tone.clone()], &["--per-track"]);
    near(&t["sample_peak_dbfs"], -14.0, 0.02);
    near(&t["true_peak_dbtp"], -14.0, 0.1);
    near(&t["rms_dbfs"], -17.01, 0.02);
    near(&t["crest_factor_db"], 3.01, 0.02);
    near(&t["integrated_lufs"], -14.0, 0.2);
    near(&t["short_term_lufs_max"], -14.0, 0.2);
    near(&t["stereo"]["correlation"], 1.0, 1e-6);
    near(&t["stereo"]["lr_balance_db"], 0.0, 1e-6);
    assert_eq!(
        (&t["clipped_samples"], &t["nan_guard_faults"]),
        (&0.into(), &0.into())
    );
    // 4 s at 120 BPM in 4/4.
    let bars = t["bar_lufs"].as_array().unwrap();
    assert_eq!(
        bars.iter()
            .map(|b| b["bar"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        [1, 2]
    );
    for row in t["per_track"].as_array().unwrap() {
        near(&row["sample_peak_dbfs"], -14.0, 0.02);
        near(&row["rms_dbfs"], -17.01, 0.02);
        near(
            &row["spectral_centroid_hz"],
            t["spectral_centroid_hz"].as_f64().unwrap(),
            0.1,
        );
    }

    let inverted: Vec<f32> = tone.iter().map(|x| -x).collect();
    let t = analyze_audio(48_000, &[tone, inverted], &[]);
    near(&t["stereo"]["correlation"], -1.0, 1e-6);
}

#[test]
fn silence_is_valid_finite_json() {
    let t = analyze_audio(48_000, &[vec![0.0; 1_000]], &["--per-track"]);
    for key in [
        "sample_peak_dbfs",
        "rms_dbfs",
        "integrated_lufs",
        "short_term_lufs_max",
        "true_peak_dbtp",
    ] {
        assert!(t[key].is_null(), "{key}");
    }
    assert!(t["stereo"]["lr_balance_db"].is_null() && t["stereo"]["side_to_mid_db"].is_null());
    assert_eq!(t["stereo"]["correlation"].as_f64(), Some(0.0));
    assert_eq!(t["crest_factor_db"].as_f64(), Some(0.0));
    assert!(
        t["spectrum_db"]
            .as_object()
            .unwrap()
            .values()
            .all(Value::is_null)
    );
    assert!(t["per_track"][0]["rms_dbfs"].is_null());
}

#[test]
fn spectrum_isolates_bass_from_presence() {
    let band = |t: &Value, k: &str| t["spectrum_db"][k].as_f64().unwrap_or(-200.0);
    let low = analyze_audio(48_000, &[sine(100.0, -12.0, 48_000, 48_000)], &[]);
    assert!(band(&low, "bass_60_250hz") > band(&low, "presence_4k_8khz") + 60.0);
    let high = analyze_audio(48_000, &[sine(6_000.0, -12.0, 48_000, 48_000)], &[]);
    assert!(band(&high, "presence_4k_8khz") > band(&high, "bass_60_250hz") + 60.0);
}

#[test]
fn resampling_keeps_length_level_and_timing() {
    for rate in [8_000, 22_050, 44_100, 88_200, 96_000, 192_000] {
        let frames = rate as usize;
        let mut click = sine(200.0, -20.0, rate, frames);
        let at = frames / 2;
        click[at] = 0.9;
        let pcm = Pcm {
            channels: vec![click],
            sample_rate_hz: rate,
            warning: None,
        };
        let out = to_canonical_rate(pcm).unwrap();
        assert_eq!(out[0].len(), 48_000, "{rate}");
        let ideal = sine(200.0, -20.0, 48_000, 48_000);
        let worst = (1_000..20_000)
            .map(|i| (out[0][i] - ideal[i]).abs())
            .fold(0.0, f32::max);
        assert!(worst < 2e-3, "{rate}: off by {worst}");
        let peak = (20_000..28_000)
            .max_by(|a, b| out[0][*a].total_cmp(&out[0][*b]))
            .unwrap();
        assert!(peak.abs_diff(24_000) <= 3, "{rate}: click at {peak}");
    }
}

#[test]
fn decodes_flac() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/data/tone_44100.flac");
    let pcm = decode(&path).unwrap();
    assert_eq!((pcm.sample_rate_hz, pcm.channels.len()), (44_100, 2));
    assert_eq!(pcm.channels[0].len(), 22_050);
    assert_eq!(pcm.channels[0], pcm.channels[1]);
    assert!(pcm.warning.is_none());
}

#[test]
fn peaks_layout_is_interleaved_i16_min_max() {
    let left: Vec<f32> = (0..300).map(|i| if i == 5 { -1.0 } else { 0.5 }).collect();
    let right = vec![0.0; 300];
    let blob = peaks_blob(&[left, right]);
    let values: Vec<i16> = blob
        .chunks_exact(2)
        .map(|b| i16::from_le_bytes([b[0], b[1]]))
        .collect();
    assert_eq!(values, [-32_767, 16_384, 0, 0, 16_384, 16_384, 0, 0]);
}

#[test]
fn an_unknown_asset_never_renders_as_silence() {
    let sandbox = Sandbox::new();
    let (mut state, _) = noise_song(&sandbox, 1_000, 0);
    state.audio_assets.clear();
    offline_workspace(&sandbox, &state);
    assert_eq!(
        sandbox.fails(4, &["render", "--offline"])["code"],
        "asset_missing"
    );
}

#[test]
fn a_pad_whose_sample_the_song_does_not_describe_stops_the_render() {
    let sandbox = Sandbox::new();
    let (mut state, _) = noise_song(&sandbox, 1_000, 0);
    let track = state.tracks.get_mut(&eid(10)).unwrap();
    track.kind = TrackKind::Midi;
    state.clips.clear();
    state.plugins.insert(
        eid(30),
        PluginInstance {
            track_id: eid(10),
            slot_rank: Rank::first(),
            plugin_uri: URI_BUILTIN_DRUMS.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    state
        .pad_samples
        .insert((eid(30), 0), AssetHash::from_bytes([3; 32]));
    offline_workspace(&sandbox, &state);
    let error = sandbox.fails(4, &["render", "--samples", "0..1000", "--offline"]);
    assert_eq!(error["code"], "asset_missing");
}
