//! Bit-exact parity tests for PRD 0011 Phase 1:
//! - Streaming `LufsMeter` & `TruePeakMeter` vs batch `integrated_lufs` / `true_peak_dbtp`
//! - Streaming `OfflineExporter` (`wav16`, `wav24`, `wavf32`) vs `OfflineRenderer` + `encode_wav_bytes`
//! - All 6 golden fixtures in `fixtures/golden/manifest_v1.json`
//! - Fail-closed chunk length & BLAKE3 verification

use daw_analysis::{LufsMeter, TruePeakMeter, integrated_lufs, true_peak_dbtp};
use daw_dsp::{
    AssetReader, EngineConfig, OfflineRenderer, WavEncoding, encode_wav_bytes,
    hash_planar_stereo_f32, sha256_hex,
};
use daw_export::OfflineExporter;
use daw_graph::{CompiledGraph, decode_graph_into};
use daw_model::AssetHash;
use daw_model::limits::CANONICAL_SAMPLE_RATE_HZ;
use daw_model::packs::SAMPLE_PACKS;
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::str::FromStr;

fn golden_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .join("fixtures/golden")
}

/// Loads a golden fixture `.pcmf32le` (planar `[L..][R..]`) and converts to interleaved `PcmF32Le` chunk bytes.
fn load_fixture_interleaved_chunk(path: &Path, channels: usize, total_samples: usize) -> Vec<u8> {
    let raw = fs::read(path).expect("fixture asset file");
    assert_eq!(raw.len(), total_samples * 2 * 4);
    let mut left = Vec::with_capacity(total_samples);
    let mut right = Vec::with_capacity(total_samples);
    for w in raw[..total_samples * 4].chunks_exact(4) {
        left.push(f32::from_le_bytes([w[0], w[1], w[2], w[3]]));
    }
    for w in raw[total_samples * 4..].chunks_exact(4) {
        right.push(f32::from_le_bytes([w[0], w[1], w[2], w[3]]));
    }
    let mut out = Vec::with_capacity(total_samples * channels * 4);
    for i in 0..total_samples {
        out.extend_from_slice(&left[i].to_le_bytes());
        if channels == 2 {
            out.extend_from_slice(&right[i].to_le_bytes());
        }
    }
    out
}

struct FixtureAssetReader {
    assets: BTreeMap<AssetHash, (Vec<f32>, Vec<f32>)>,
}

impl AssetReader for FixtureAssetReader {
    fn read_samples(
        &self,
        asset_hash: AssetHash,
        start_sample: u64,
        left: &mut [f32],
        right: &mut [f32],
    ) -> usize {
        let Some((src_l, src_r)) = self.assets.get(&asset_hash) else {
            return 0;
        };
        let start = start_sample as usize;
        if start >= src_l.len() {
            return 0;
        }
        let n = left.len().min(src_l.len() - start);
        left[..n].copy_from_slice(&src_l[start..start + n]);
        right[..n].copy_from_slice(&src_r[start..start + n]);
        n
    }

    fn read_pack(&self, _pack: usize, zone: usize, start: usize, out: &mut [[i16; 2]]) -> bool {
        synthetic_pack(zone, start, out);
        true
    }
}

/// The same made-up recordings as in `golden_hashes.rs`.
fn synthetic_pack(zone: usize, start: usize, out: &mut [[i16; 2]]) {
    for (i, frame) in out.iter_mut().enumerate() {
        for (ch, sample) in frame.iter_mut().enumerate() {
            let phase = (start + i) * (97 + zone) + ch * 13_000;
            *sample = ((phase & 0x7FFF) as i32 - 0x4000) as i16;
        }
    }
}

#[test]
fn streaming_lufs_and_true_peak_match_batch_bit_for_bit() {
    let n = 48_000 * 2 + 137; // 2+ seconds, non-multiple of 128 and 4800
    let mut left = Vec::with_capacity(n);
    let mut right = Vec::with_capacity(n);
    for i in 0..n {
        let t = (i as f64) / 48_000.0;
        left.push((0.45 * (2.0 * std::f64::consts::PI * 997.0 * t).sin()) as f32);
        right.push((0.35 * (2.0 * std::f64::consts::PI * 1331.0 * t).cos()) as f32);
    }

    let batch_lufs = integrated_lufs(&left, &right);
    let batch_tp = true_peak_dbtp(&left, &right);

    for chunk_size in [1usize, 3, 17, 128, 1_000, 4_800, 10_000] {
        let mut lufs_m = LufsMeter::new();
        let mut tp_m = TruePeakMeter::new();
        let mut pos = 0;
        while pos < n {
            let end = (pos + chunk_size).min(n);
            lufs_m.push(&left[pos..end], &right[pos..end]);
            tp_m.push(&left[pos..end], &right[pos..end]);
            pos = end;
        }
        assert_eq!(
            lufs_m.finish().map(f32::to_bits),
            batch_lufs.map(f32::to_bits),
            "LUFS mismatch at chunk_size={chunk_size}"
        );
        assert_eq!(
            tp_m.finish().map(f32::to_bits),
            batch_tp.map(f32::to_bits),
            "TruePeak mismatch at chunk_size={chunk_size}"
        );
    }

    // Short buffer (< 6 samples) edge case
    let short_l = [0.25f32, -0.5, 0.75];
    let short_r = [-0.1f32, 0.3, -0.2];
    let mut tp_short = TruePeakMeter::new();
    tp_short.push(&short_l, &short_r);
    assert_eq!(
        tp_short.finish().map(f32::to_bits),
        true_peak_dbtp(&short_l, &short_r).map(f32::to_bits)
    );
}

#[test]
fn streaming_offline_exporter_matches_golden_fixtures_and_all_wav_formats_byte_for_byte() {
    let dir = golden_dir();
    let manifest: Value =
        serde_json::from_str(&fs::read_to_string(dir.join("manifest_v1.json")).expect("manifest"))
            .expect("json");
    let fixtures = manifest["fixtures"].as_array().expect("fixtures array");
    assert_eq!(fixtures.len(), 10, "expected all golden fixtures");
    let zones: Vec<Vec<i16>> = SAMPLE_PACKS[0]
        .zones
        .iter()
        .enumerate()
        .map(|(z, zone)| {
            let mut pcm = vec![[0i16; 2]; zone.frames as usize];
            synthetic_pack(z, 0, &mut pcm);
            pcm.into_flattened()
        })
        .collect();

    let mut checked = 0usize;
    for fx in fixtures {
        let name = fx["name"].as_str().unwrap();
        let requires_test = fx["requires_test_plugins"].as_bool().unwrap();
        if requires_test && !cfg!(feature = "test-plugins") {
            continue;
        }
        let start = fx["start_sample"].as_u64().unwrap();
        let end = fx["end_sample"].as_u64().unwrap();
        let expected_sha = fx["sha256"].as_str().unwrap();
        let expected_faults = fx["expected_nan_guard_faults"].as_u64().unwrap() as u32;
        let graph_bytes = fs::read(dir.join(fx["compiled_graph_file"].as_str().unwrap())).unwrap();

        let mut graph = CompiledGraph::new_boxed();
        decode_graph_into(&graph_bytes, &mut graph).unwrap();

        let mut batch_assets = FixtureAssetReader {
            assets: BTreeMap::new(),
        };
        let mut chunk_blobs = Vec::new();
        for asset in fx["assets"].as_array().unwrap() {
            let hash = AssetHash::from_str(asset["hash"].as_str().unwrap()).unwrap();
            let channels = asset["channels"].as_u64().unwrap() as usize;
            let total_samples = asset["total_samples"].as_u64().unwrap() as usize;
            let path = dir.join(asset["file"].as_str().unwrap());
            let raw = fs::read(&path).unwrap();
            let mut l = Vec::with_capacity(total_samples);
            let mut r = Vec::with_capacity(total_samples);
            for w in raw[..total_samples * 4].chunks_exact(4) {
                l.push(f32::from_le_bytes([w[0], w[1], w[2], w[3]]));
            }
            for w in raw[total_samples * 4..].chunks_exact(4) {
                r.push(f32::from_le_bytes([w[0], w[1], w[2], w[3]]));
            }
            batch_assets.assets.insert(hash, (l, r));
            let interleaved = load_fixture_interleaved_chunk(&path, channels, total_samples);
            let chunk_hash = AssetHash::from_bytes(*blake3::hash(&interleaved).as_bytes());
            chunk_blobs.push((
                hash,
                channels,
                total_samples as u64,
                chunk_hash,
                interleaved,
            ));
        }

        let batch_out = OfflineRenderer::render_range(
            &graph,
            &batch_assets,
            start,
            end,
            None,
            EngineConfig {
                debug_assert_finite: false,
            },
        );
        assert_eq!(
            sha256_hex(&hash_planar_stereo_f32(&batch_out.left, &batch_out.right)),
            expected_sha,
            "fixture {name} batch sha"
        );

        for enc in [
            WavEncoding::Wav16Tpdf,
            WavEncoding::Wav24,
            WavEncoding::WavF32,
        ] {
            let expected_wav = encode_wav_bytes(
                enc,
                CANONICAL_SAMPLE_RATE_HZ,
                &batch_out.left,
                &batch_out.right,
            );

            let mut exporter =
                OfflineExporter::from_graph_bytes(&graph_bytes, start, end, enc, None).unwrap();
            for (hash, ch, total, chunk_hash, bytes) in &chunk_blobs {
                exporter.register_asset(*hash, *ch, *total).unwrap();
                exporter
                    .load_chunk(*hash, 0, Some(*chunk_hash), bytes)
                    .unwrap();
            }

            let plays_pack = name == "sampler";
            if plays_pack {
                for (z, pcm) in zones.iter().enumerate() {
                    exporter.load_zone(0, z, pcm.clone()).unwrap();
                }
            }

            let mut streamed_wav = Vec::new();
            streamed_wav.extend_from_slice(&exporter.wav_header());
            loop {
                // Step by small non-power-of-two batch (3 quanta) to exercise chunked streaming.
                let step = exporter.step(3);
                streamed_wav.extend_from_slice(&step.wav_bytes);
                if step.done {
                    assert_eq!(step.frames_emitted, end - start);
                    assert_eq!(step.nan_guard_faults, expected_faults);
                    break;
                }
            }
            assert!(!exporter.is_missing_zone());
            assert!(!exporter.is_missing_chunk());
            let metrics = exporter.finish_metrics();
            assert_eq!(metrics.nan_guard_faults, expected_faults);
            assert_eq!(
                metrics.integrated_lufs.map(f32::to_bits),
                integrated_lufs(&batch_out.left, &batch_out.right).map(f32::to_bits),
                "fixture {name} LUFS mismatch"
            );
            assert_eq!(
                metrics.true_peak_dbtp.map(f32::to_bits),
                true_peak_dbtp(&batch_out.left, &batch_out.right).map(f32::to_bits),
                "fixture {name} TruePeak mismatch"
            );
            assert_eq!(
                streamed_wav, expected_wav,
                "fixture {name} ({enc:?}) WAV bytes diverged from daw render"
            );
        }
        checked += 1;
    }

    assert!(
        checked >= 7,
        "should check at least 7 fixtures (8 with test-plugins)"
    );
}

#[test]
fn chunk_loader_fails_closed_on_bad_length_or_blake3() {
    let dir = golden_dir();
    let graph_bytes = fs::read(dir.join("unity_passthrough.dgrf")).unwrap();
    let mut exporter =
        OfflineExporter::from_graph_bytes(&graph_bytes, 0, 1024, WavEncoding::Wav24, None).unwrap();
    let h = AssetHash::from_str("aa00000000000000000000000000000000000000000000000000000000000001")
        .unwrap();
    exporter.register_asset(h, 2, 100).unwrap();

    // Wrong byte length (expected 100 * 2 * 4 = 800)
    assert!(exporter.load_chunk(h, 0, None, &[0u8; 400]).is_err());
    // Wrong BLAKE3 hash
    let good_bytes = vec![0u8; 800];
    assert!(
        exporter
            .load_chunk(h, 0, Some(AssetHash::ZERO), &good_bytes)
            .is_err()
    );
    // Valid chunk passes
    let good_hash = AssetHash::from_bytes(*blake3::hash(&good_bytes).as_bytes());
    assert!(
        exporter
            .load_chunk(h, 0, Some(good_hash), &good_bytes)
            .is_ok()
    );
}

#[test]
fn a_recording_that_was_not_loaded_is_reported() {
    let graph_bytes = fs::read(golden_dir().join("sampler.dgrf")).unwrap();
    let mut exporter =
        OfflineExporter::from_graph_bytes(&graph_bytes, 0, 48_000, WavEncoding::Wav24, None)
            .unwrap();
    assert!(exporter.load_zone(0, 0, vec![0; 4]).is_err());
    assert!(exporter.load_zone(0, 9_999, Vec::new()).is_err());
    exporter.step(usize::MAX);
    assert!(exporter.is_missing_zone());
}

#[test]
fn audio_that_was_not_loaded_or_dropped_too_early_is_reported() {
    let dir = golden_dir();
    let manifest: Value =
        serde_json::from_str(&fs::read_to_string(dir.join("manifest_v1.json")).unwrap()).unwrap();
    let mut checked = 0;
    for fx in manifest["fixtures"].as_array().unwrap() {
        let Some(asset) = fx["assets"].as_array().unwrap().first() else {
            continue;
        };
        if fx["requires_test_plugins"].as_bool().unwrap() && !cfg!(feature = "test-plugins") {
            continue;
        }
        let graph = fs::read(dir.join(fx["compiled_graph_file"].as_str().unwrap())).unwrap();
        let hash = AssetHash::from_str(asset["hash"].as_str().unwrap()).unwrap();
        let channels = asset["channels"].as_u64().unwrap() as usize;
        let total = asset["total_samples"].as_u64().unwrap();
        let mut exporter = OfflineExporter::from_graph_bytes(
            &graph,
            0,
            fx["end_sample"].as_u64().unwrap(),
            WavEncoding::Wav24,
            None,
        )
        .unwrap();
        exporter.register_asset(hash, channels, total).unwrap();
        let bytes = vec![0; total as usize * channels * 4];
        exporter.load_chunk(hash, 0, None, &bytes).unwrap();
        exporter.drop_chunk(hash, 0);
        exporter.step(usize::MAX);
        assert!(exporter.is_missing_chunk(), "{}", fx["name"]);
        checked += 1;
    }
    assert!(checked > 0);
}
