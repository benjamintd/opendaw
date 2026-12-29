//! Converged DST stores must compile to identical graphs and identical audio on every peer
//! (ADR 0006 Pillar 2, cross-crate half).

use daw_crdt::dst::SimWorld;
use daw_crdt::{MaterializeDiagnostic, materialize};
use daw_dsp::{AssetReader, EngineConfig, OfflineRenderer, hash_planar_stereo_f32, sha256_hex};
use daw_graph::{
    CompileDiagnostic, CompileOptions, CompiledGraph, compile_into, decode_graph_into,
    encode_graph_into, encoded_size,
};
use daw_model::{AssetHash, SongState};

/// Any asset, as noise derived from its hash.
struct NoiseAssets;

impl AssetReader for NoiseAssets {
    fn read_samples(
        &self,
        asset_hash: AssetHash,
        start_sample: u64,
        left: &mut [f32],
        right: &mut [f32],
    ) -> usize {
        let hash_bytes = asset_hash.as_bytes();
        let seed = u64::from_le_bytes(hash_bytes[..8].try_into().expect("8 bytes"));
        for (i, (l, r)) in left.iter_mut().zip(right.iter_mut()).enumerate() {
            let mixed = (start_sample + i as u64 + 1).wrapping_mul(seed | 1);
            *l = ((mixed >> 40) as f32 / (1u32 << 24) as f32) - 0.5;
            *r = -*l;
        }
        left.len()
    }
}

fn compile(song: &SongState, graph: &mut CompiledGraph) -> (Vec<u8>, Vec<CompileDiagnostic>) {
    let diagnostics = compile_into(song, CompileOptions::default(), graph);
    let mut bytes = vec![0u8; encoded_size(graph)];
    let len = encode_graph_into(graph, &mut bytes).expect("encodes within its own size");
    bytes.truncate(len);
    (bytes, diagnostics)
}

fn render(graph: &CompiledGraph) -> Option<(String, bool)> {
    let first = (0..graph.clip_len as usize)
        .map(|i| graph.clips[i].start_sample)
        .min()?;
    let out = OfflineRenderer::render_range(
        graph,
        &NoiseAssets,
        first,
        first + 4_096,
        None,
        EngineConfig::default(),
    );
    assert_eq!(out.nan_guard_faults, 0);
    let audible = out.left.iter().chain(&out.right).any(|s| *s != 0.0);
    Some((
        sha256_hex(&hash_planar_stereo_f32(&out.left, &out.right)),
        audible,
    ))
}

/// Everything a peer derives from its store. `audio` is the render's hash and audibility.
#[derive(PartialEq)]
struct Outcome {
    graph: Vec<u8>,
    diagnostics: Vec<CompileDiagnostic>,
    store_diagnostics: Vec<MaterializeDiagnostic>,
    audio: Option<(String, bool)>,
}

/// Returns (graph has clips, render is audible).
fn check_seed(seed: u64) -> (bool, bool) {
    let (_, stores) = SimWorld::new(seed).run_into_stores();
    let mut graph = CompiledGraph::new_boxed();
    let mut decoded = CompiledGraph::new_boxed();
    let mut hub: Option<Outcome> = None;

    for (n, store) in stores.iter().enumerate() {
        let (song, store_diagnostics) = materialize(store);
        let (bytes, diagnostics) = compile(&song, &mut graph);
        decode_graph_into(&bytes, &mut decoded).expect("own encoding decodes");
        // Render the decoded copy: that is what the browser plays.
        let audio = render(&decoded);
        let mine = Outcome {
            graph: bytes,
            diagnostics,
            store_diagnostics,
            audio,
        };
        match &hub {
            None => hub = Some(mine),
            Some(hub) => assert!(*hub == mine, "seed {seed}: peer {n} differs from the hub"),
        }
    }
    let audio = hub.expect("at least the hub").audio;
    (audio.is_some(), audio.is_some_and(|(_, audible)| audible))
}

#[test]
fn converged_peers_compile_and_render_identically() {
    let seeds: u64 = std::env::var("DST_SEEDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(500);
    let threads = std::thread::available_parallelism().map_or(4, usize::from) as u64;
    let (with_clips, audible) = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..threads)
            .map(|t| {
                scope.spawn(move || {
                    (t..seeds)
                        .step_by(threads as usize)
                        .map(check_seed)
                        .fold((0u64, 0u64), |acc, (clips, heard)| {
                            (acc.0 + u64::from(clips), acc.1 + u64::from(heard))
                        })
                })
            })
            .collect();
        workers.into_iter().fold((0, 0), |acc, worker| {
            let (clips, heard) = worker.join().expect("a seed failed, see above");
            (acc.0 + clips, acc.1 + heard)
        })
    });
    println!("{seeds} seeds: {with_clips} with clips, {audible} audible");
    // Guards against the comparison silently becoming empty-vs-empty.
    assert!(
        with_clips * 20 >= seeds,
        "too few simulated songs have clips"
    );
    assert!(
        audible * 40 >= seeds,
        "too few simulated songs make a sound"
    );
}
