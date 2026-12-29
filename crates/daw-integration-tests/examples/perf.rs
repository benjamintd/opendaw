//! Worst-case engine benchmark (ADR 0006 Pillar 3.2).
//!
//!   cargo run --release -p daw-integration-tests --features test-plugins --example perf -- [graph output file] [fx]
//!
//! `fx` takes the mix of PRD 0016 §2.1 instead: 32 tracks with the seven studio effects.
//! Writes the encoded graph too, so `perf_wasm.mjs` can run the same song in WASM.

use daw_dsp::{AudioEngine, EngineConfig, QuantumTransport, VoiceSource};
use daw_graph::{
    CompileOptions, CompiledClip, CompiledGraph, compile_into, encode_graph_into, encoded_size,
};
use std::time::Instant;

const Q: usize = 128;
const WARMUP: usize = 2_000;
const MEASURED: usize = 18_000;
/// ADR 0006: at least 20x real time.
const TARGET_US: f64 = 133.0;
/// PRD 0016 §2.1, which asks for it in WASM.
const FX_TARGET_US: f64 = 1_200.0;

struct Noise(Vec<f32>);

impl VoiceSource for Noise {
    fn read_clip(
        &self,
        clip: &CompiledClip,
        at: u64,
        _: usize,
        left: &mut [f32],
        right: &mut [f32],
    ) -> bool {
        let salt = u64::from(clip.asset_hash.as_bytes()[31]) * 977;
        let from = ((at + salt) % (self.0.len() - 2 * Q) as u64) as usize;
        left.copy_from_slice(&self.0[from..from + left.len()]);
        right.copy_from_slice(&self.0[from + Q..from + Q + right.len()]);
        true
    }
}

fn main() {
    let mut graph = CompiledGraph::new_boxed();
    let is_fx = std::env::args().nth(2).as_deref() == Some("fx");
    let (song, latency, target_us) = if is_fx {
        (
            daw_integration_tests::fx_benchmark_song(),
            128,
            FX_TARGET_US,
        )
    } else {
        (daw_integration_tests::benchmark_song(), 64, TARGET_US)
    };
    let diagnostics = compile_into(&song, CompileOptions::default(), &mut graph);
    assert!(diagnostics.is_empty(), "{diagnostics:?}");
    assert_eq!((graph.track_len, graph.pdc_master_latency), (35, latency));
    let mut bytes = vec![0; encoded_size(&graph)];
    let len = encode_graph_into(&graph, &mut bytes).expect("encodes");
    bytes.truncate(len);
    if let Some(path) = std::env::args().nth(1) {
        std::fs::write(path, &bytes).expect("graph file is writable");
    }

    let mut state = 0x9E37_79B9u32;
    let noise = Noise(
        (0..65_536)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                (state as f32 / u32::MAX as f32 - 0.5) * 0.5
            })
            .collect(),
    );

    let mut engine = AudioEngine::new(EngineConfig::default());
    engine
        .decode_graph_into_inactive(&bytes, 1)
        .expect("decodes");
    engine.commit_inactive_graph();
    engine.reset_for_seek(0);

    let silence = [0.0f32; Q];
    let (mut left, mut right) = ([0.0f32; Q], [0.0f32; Q]);
    let mut times_us = Vec::with_capacity(MEASURED);
    let mut energy = 0.0f64;
    for quantum in 0..WARMUP + MEASURED {
        let transport = QuantumTransport {
            transport_sample: (quantum * Q) as i64,
            playback_clock: (quantum * Q) as i32,
            is_playing: true,
            ..QuantumTransport::default()
        };
        let start = Instant::now();
        engine.process_quantum(
            transport,
            &[&silence, &silence],
            &noise,
            &mut [&mut left, &mut right],
        );
        if quantum >= WARMUP {
            times_us.push(start.elapsed().as_secs_f64() * 1e6);
        }
        energy += left.iter().map(|s| f64::from(s * s)).sum::<f64>();
    }
    assert!(energy > 0.0, "the benchmark must make sound");
    assert_eq!(engine.nan_guard_faults(), 0);

    times_us.sort_by(f64::total_cmp);
    let at = |p: f64| times_us[(times_us.len() as f64 * p) as usize];
    let (p50, p95, p99) = (at(0.50), at(0.95), at(0.99));
    println!(
        "native: p50 {p50:.1} us, p95 {p95:.1} us, p99 {p99:.1} us per quantum ({:.0}x real time at p95, target {target_us} us)",
        2_666.7 / p95
    );
    assert!(p95 < target_us, "p95 is over the target");
}
