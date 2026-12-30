//! Native tests of the safe worklet core against `ABI.md`.

use daw_graph::{CompiledClip, CompiledGraph, decode_graph_into};
use daw_model::AssetHash;
use daw_model::limits::MAX_RESIDENT_ASSETS;
use daw_worklet::{
    RESIDENT_POOL_FLOATS, ResidentPool, STATUS_ACTIVE_GRAPH_SEQ, Worklet, param_kind,
    transport_word, voice_meta_word,
};
use std::path::PathBuf;

const Q: usize = 128;

fn fixture(name: &str) -> Vec<u8> {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../fixtures/golden");
    std::fs::read(root.join(name)).expect("golden fixture")
}

fn load_graph(w: &mut Worklet, bytes: &[u8], seq: i32) -> i32 {
    w.regions.graph[..bytes.len()].copy_from_slice(bytes);
    w.decode_graph(bytes.len() as i32, seq)
}

/// Loads `unity_passthrough` (hard-panned unity tracks) and returns its clips, which start at 0.
fn playing() -> (Box<Worklet>, Vec<CompiledClip>) {
    let bytes = fixture("unity_passthrough.dgrf");
    let mut graph = CompiledGraph::new_boxed();
    decode_graph_into(&bytes, &mut graph).unwrap();
    let mut w = Worklet::new(true);
    assert_eq!(load_graph(&mut w, &bytes, 1), 0);
    w.seek(0);
    w.regions.transport[transport_word::IS_PLAYING] = 1;
    (w, graph.clips().to_vec())
}

/// The clip heard on the left output at sample 0.
fn left_clip(w: &mut Worklet, clips: &[CompiledClip]) -> CompiledClip {
    for clip in clips.iter().filter(|c| c.start_sample == 0) {
        stage(w, 0, clip, 0, Q as i32, 0.5);
        w.process();
        let heard = w.regions.output[0][0] == 0.5;
        w.regions.voice_meta[0] = [0; 8];
        w.seek(0);
        if heard {
            // Run out the post-seek de-click so later assertions are exact.
            w.regions.transport[transport_word::IS_PLAYING] = 0;
            w.process();
            w.process();
            w.regions.transport[transport_word::IS_PLAYING] = 1;
            return *clip;
        }
    }
    panic!("no clip at sample 0 reaches the left output");
}

fn stage(w: &mut Worklet, slot: usize, clip: &CompiledClip, from: i32, to: i32, value: f32) {
    w.regions.voices[slot] = [[value; Q]; 2];
    let meta = &mut w.regions.voice_meta[slot];
    meta[voice_meta_word::ACTIVE] = 1;
    for (word, bytes) in meta[voice_meta_word::CLIP_ID..][..4]
        .iter_mut()
        .zip(clip.clip_id.as_bytes().chunks_exact(4))
    {
        *word = i32::from_le_bytes(bytes.try_into().unwrap());
    }
    meta[voice_meta_word::VALID_FROM] = from;
    meta[voice_meta_word::VALID_TO] = to;
}

fn add_resident(w: &mut Worklet, clip: &CompiledClip, channels: i32, value: f32) {
    let frames = (clip.asset_offset_samples + clip.end_sample) as i32;
    w.regions.id = *clip.asset_hash.as_bytes();
    let start = w.resident_alloc(channels, frames).unwrap();
    let len = (channels * frames) as usize;
    w.resident_mut().samples_mut()[start..start + len].fill(value);
}

#[test]
fn staging_slot_wins_over_resident_and_is_silent_past_valid_to() {
    let (mut w, clips) = playing();
    let clip = left_clip(&mut w, &clips);
    add_resident(&mut w, &clip, 1, 0.25);
    assert_eq!(w.resident_commit(), 0);
    stage(&mut w, 3, &clip, 0, 100, 0.5);
    w.process();
    assert_eq!(w.regions.output[0][..100], [0.5; 100]);
    assert_eq!(w.regions.output[0][100..], [0.0; 28]);
}

#[test]
fn slot_that_misses_the_segment_start_falls_back_to_resident() {
    let (mut w, clips) = playing();
    let clip = left_clip(&mut w, &clips);
    add_resident(&mut w, &clip, 1, 0.25);
    stage(&mut w, 0, &clip, 1, Q as i32, 0.5);

    w.process();
    assert_eq!(w.regions.output[0], [0.0; Q], "uncommitted asset is silent");
    assert_eq!(w.resident_commit(), 0);
    w.process();
    assert_eq!(w.regions.output[0], [0.25; Q], "mono resident asset");
    assert_eq!(w.resident_evict(), 0);
    w.process();
    assert_eq!(w.regions.output[0], [0.0; Q]);
    assert_eq!(w.resident_commit(), -1);
    assert_eq!(w.resident_evict(), -1);
}

#[test]
fn two_slots_serve_the_same_clip_across_a_loop_wrap() {
    let (mut w, clips) = playing();
    let clip = left_clip(&mut w, &clips);
    let t = &mut w.regions.transport;
    t[transport_word::TRANSPORT_SAMPLE] = 216;
    t[transport_word::LOOP_ENABLED] = 1;
    t[transport_word::LOOP_END] = 256;
    stage(&mut w, 0, &clip, 0, 40, 0.5);
    stage(&mut w, 1, &clip, 40, Q as i32, 0.25);
    w.process();
    assert_eq!(w.regions.output[0][..40], [0.5; 40]);
    assert_eq!(w.regions.output[0][40..], [0.25; 88]);
}

#[test]
fn bad_graph_keeps_the_active_one_and_good_graph_clears_stale_overrides() {
    let (mut w, clips) = playing();
    let clip = left_clip(&mut w, &clips);
    stage(&mut w, 0, &clip, 0, Q as i32, 0.5);

    // Hard-left the armed slot's track through a live gain override (-96 dB is silence).
    let bytes = fixture("unity_passthrough.dgrf");
    let mut graph = CompiledGraph::new_boxed();
    decode_graph_into(&bytes, &mut graph).unwrap();
    let track = graph.tracks[clip.track_idx as usize].track_id;
    w.regions.id[..16].copy_from_slice(track.as_bytes());
    w.set_param(param_kind::TRACK_GAIN, 0, -96.0, 2);
    w.process();
    w.process();
    assert_eq!(w.regions.output[0], [0.0; Q]);

    assert!(w.decode_graph(-1, 9) < 0);
    assert!(w.decode_graph(i32::MAX, 9) < 0);
    assert!(load_graph(&mut w, b"not a graph", 9) < 0);
    assert_eq!(w.regions.status[STATUS_ACTIVE_GRAPH_SEQ], 1);
    w.process();
    assert_eq!(w.regions.output[0], [0.0; Q], "override survives");

    assert_eq!(load_graph(&mut w, &bytes, 2), 0);
    assert_eq!(w.regions.status[STATUS_ACTIVE_GRAPH_SEQ], 2);
    w.process();
    w.process();
    assert_eq!(
        w.regions.output[0], [0.5; Q],
        "override cleared by the swap"
    );

    w.set_param(param_kind::TRACK_GAIN, 0, -96.0, 3);
    w.clear_param(param_kind::TRACK_GAIN, 0);
    w.process();
    assert_eq!(w.regions.output[0], [0.5; Q]);
}

#[test]
fn peaks_are_saturating_fixed_point_and_reset_every_quantum() {
    let (mut w, clips) = playing();
    let clip = left_clip(&mut w, &clips);
    let left = clip.track_idx as usize * 2;
    stage(&mut w, 0, &clip, 0, Q as i32, 0.5);
    w.process();
    assert_eq!(w.regions.peaks[left], 500_000);
    stage(&mut w, 0, &clip, 0, Q as i32, 1e9);
    w.process();
    assert!(w.regions.peaks[left] > 2_146_000_000);
    w.regions.transport[transport_word::IS_PLAYING] = 0;
    w.process();
    assert_eq!(w.regions.peaks, [0; 128]);
}

#[test]
fn negative_count_in_seek_and_unknown_param_kind_are_safe() {
    let (mut w, _) = playing();
    w.seek(-96_000);
    w.regions.transport[transport_word::TRANSPORT_SAMPLE] = -96_000;
    w.set_param(42, 0, 1.0, 1);
    w.clear_param(-1, 0);
    w.process();
    assert_eq!(w.regions.output, [[0.0; Q]; 2]);
}

fn hash(n: u16) -> AssetHash {
    let mut b = [0u8; 32];
    b[..2].copy_from_slice(&n.to_le_bytes());
    AssetHash::from_bytes(b)
}

#[test]
fn resident_pool_is_first_fit_and_reuses_evicted_space() {
    let mut p = ResidentPool::new();
    let quarter = RESIDENT_POOL_FLOATS / 4;
    for i in 0..4u16 {
        assert_eq!(p.alloc(hash(i), 1, quarter), Some(quarter * i as usize));
    }
    assert_eq!(p.alloc(hash(9), 1, 1), None, "full");
    assert!(p.evict(hash(1)));
    assert_eq!(p.alloc(hash(9), 2, quarter), None, "gap too small");
    assert_eq!(p.alloc(hash(5), 2, 100), Some(quarter));
    assert_eq!(p.alloc(hash(6), 1, 100), Some(quarter + 200));
    assert!(p.evict(hash(5)));
    assert_eq!(p.alloc(hash(7), 1, 200), Some(quarter));
    // Freed neighbours merge into one gap.
    assert!(p.evict(hash(6)) && p.evict(hash(7)) && p.evict(hash(2)));
    assert_eq!(p.alloc(hash(8), 2, quarter), Some(quarter));
}

#[test]
fn resident_pool_bounds_and_repeat_allocations() {
    let mut p = ResidentPool::new();
    assert_eq!(p.alloc(hash(0), 0, 10), None);
    assert_eq!(p.alloc(hash(0), 3, 10), None);
    assert_eq!(p.alloc(hash(0), 1, 0), None);
    assert_eq!(p.alloc(hash(0), 2, usize::MAX), None);
    assert_eq!(p.alloc(hash(0), 1, RESIDENT_POOL_FLOATS + 1), None);
    for i in 0..MAX_RESIDENT_ASSETS as u16 {
        assert!(p.alloc(hash(i), 1, 1).is_some());
    }
    assert_eq!(p.alloc(hash(999), 1, 1), None, "table full");
    assert_eq!(p.alloc(hash(7), 1, 1), Some(7), "same asset, same place");
    assert_eq!(p.alloc(hash(7), 1, 2), None, "same hash, different shape");
}

#[test]
fn resident_read_handles_stereo_offsets_and_the_tail() {
    let mut p = ResidentPool::new();
    let start = p.alloc(hash(1), 2, 4).unwrap();
    p.samples_mut()[start..start + 8].copy_from_slice(&[1., 2., 3., 4., 5., 6., 7., 8.]);
    p.commit(hash(1));
    let (mut l, mut r) = ([9.0; 3], [9.0; 3]);
    assert!(p.read(hash(1), 2, &mut l, &mut r));
    assert_eq!((l, r), ([3., 4., 0.], [7., 8., 0.]));
    assert!(!p.read(hash(1), 4, &mut l, &mut r));
    assert!(!p.read(hash(1), u64::MAX, &mut l, &mut r));
}

#[test]
fn analysis_tap_stages_pre_and_post_and_clears_when_disabled() {
    let bytes = fixture("full_channel_strip.dgrf");
    let mut graph = CompiledGraph::new_boxed();
    decode_graph_into(&bytes, &mut graph).unwrap();
    let plugin_id = graph.plugins()[0].plugin_id;
    let clip = graph.clips()[0];

    let mut w = Worklet::new(true);
    assert_eq!(load_graph(&mut w, &bytes, 1), 0);
    w.seek(0);
    w.regions.transport[transport_word::IS_PLAYING] = 1;
    stage(&mut w, 0, &clip, 0, Q as i32, 0.5);

    // Disabled by default.
    w.process();
    assert_eq!(w.regions.analysis_tap.meta[0], 0);
    assert_eq!(w.regions.analysis_tap.meta[1], 0);

    // Enable with pre + post capture.
    w.regions.id[..16].copy_from_slice(plugin_id.as_bytes());
    w.set_analysis_tap(1, 1);
    w.process();
    assert_eq!(w.regions.analysis_tap.meta[0], 1);
    assert_eq!(w.regions.analysis_tap.meta[1], 1);
    assert!(
        w.regions.analysis_tap.samples[0]
            .iter()
            .any(|&s| s.abs() > 1e-4)
            || w.regions.analysis_tap.samples[2]
                .iter()
                .any(|&s| s.abs() > 1e-4),
        "expected non-silent staged tap signal"
    );

    // Post-only mode clears has_pre flag.
    w.set_analysis_tap(1, 0);
    w.process();
    assert_eq!(w.regions.analysis_tap.meta[0], 1);
    assert_eq!(w.regions.analysis_tap.meta[1], 0);

    // Disabling tap clears captured flag.
    w.set_analysis_tap(0, 0);
    w.process();
    assert_eq!(w.regions.analysis_tap.meta[0], 0);
    assert_eq!(w.regions.analysis_tap.meta[1], 0);
}
