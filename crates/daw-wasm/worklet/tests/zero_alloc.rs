//! Every function marked RT in `ABI.md` must neither allocate nor free.

use daw_graph::{CompiledGraph, decode_graph_into};
use daw_worklet::{Worklet, param_kind, transport_word};
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

struct Counting;

thread_local! {
    static HEAP_OPS: Cell<u64> = const { Cell::new(0) };
}

fn count() {
    HEAP_OPS.with(|n| n.set(n.get() + 1));
}

// SAFETY: every method forwards to `System` unchanged; counting never allocates.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        count();
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        count();
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static GLOBAL: Counting = Counting;

#[test]
fn rt_functions_never_touch_the_heap() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../fixtures/golden/full_channel_strip.dgrf"
    );
    let bytes = std::fs::read(path).unwrap();
    let mut graph = CompiledGraph::new_boxed();
    decode_graph_into(&bytes, &mut graph).unwrap();
    let clip = graph.clips()[0];
    let track_id = graph.tracks()[0].track_id;
    let plugin_id = graph.plugins()[0].plugin_id;

    let mut w = Worklet::new(true);
    w.regions.graph[..bytes.len()].copy_from_slice(&bytes);
    w.regions.transport[transport_word::IS_PLAYING] = 1;
    w.regions.transport[transport_word::METRONOME_ENABLED] = 1;

    let before = HEAP_OPS.with(Cell::get);
    for i in 0..200 {
        assert_eq!(w.decode_graph(bytes.len() as i32, i), 0);
        assert!(w.decode_graph(8, i) < 0);
        w.seek(0);
        w.regions.id = *clip.asset_hash.as_bytes();
        assert!(w.resident_alloc(2, 4_096).is_some());
        assert_eq!(w.resident_commit(), 0);
        w.regions.id[..16].copy_from_slice(track_id.as_bytes());
        w.set_param(param_kind::TRACK_GAIN, 0, -3.0, i + 1);
        w.live_note(60, 100);
        w.live_note(60, 0);
        w.release_live_notes();
        w.regions.id[..16].copy_from_slice(plugin_id.as_bytes());
        w.set_analysis_tap(1, 1);
        for q in 0..20 {
            w.regions.transport[transport_word::TRANSPORT_SAMPLE] = q * 128;
            w.process();
        }
        w.set_analysis_tap(0, 0);
        w.clear_param(param_kind::TRACK_GAIN, 0);
        w.regions.id = *clip.asset_hash.as_bytes();
        assert_eq!(w.resident_evict(), 0);
    }
    assert_eq!(HEAP_OPS.with(Cell::get) - before, 0);
}
