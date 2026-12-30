//! The `ABI.md` exports. Thin wrappers over [`Worklet`]; all `unsafe` lives in [`with`]
//! and [`read_pack`].

use crate::core::{ABI_VERSION, Worklet};
use std::cell::UnsafeCell;

struct Instance(UnsafeCell<Option<Box<Worklet>>>);

// SAFETY: this module is compiled only for `wasm32-unknown-unknown` without the `atomics`
// feature, so an instance and its memory are only ever used by one thread.
unsafe impl Sync for Instance {}

#[link(wasm_import_module = "env")]
unsafe extern "C" {
    fn daw_read_pack(pack: i32, zone: i32, start: i32, frames: i32, out: *mut i16) -> i32;
}

pub fn read_pack(pack: usize, zone: usize, start: usize, out: &mut [[i16; 2]]) -> bool {
    // SAFETY: the host writes at most `frames` interleaved stereo frames to `out`, which is
    // borrowed exclusively here, and does not call back into this module (`ABI.md`).
    unsafe {
        daw_read_pack(
            pack as i32,
            zone as i32,
            start as i32,
            out.len() as i32,
            out.as_mut_ptr().cast(),
        ) != 0
    }
}

static INSTANCE: Instance = Instance(UnsafeCell::new(None));

fn with<R>(f: impl FnOnce(&mut Option<Box<Worklet>>) -> R) -> R {
    // SAFETY: single-threaded (see `Instance`), and no closure below calls another export, and the
    // one import (`read_pack`) does not either, so this exclusive borrow is never re-entered. JS only touches the
    // regions between calls, when no Rust reference is live.
    f(unsafe { &mut *INSTANCE.0.get() })
}

/// Runs `f` on the initialised worklet, or returns `default` before `daw_init`.
fn with_worklet<R>(default: R, f: impl FnOnce(&mut Worklet) -> R) -> R {
    with(|w| match w {
        Some(w) => f(w),
        None => default,
    })
}

fn address<T>(ptr: *const T) -> i32 {
    ptr as usize as i32
}

#[unsafe(no_mangle)]
pub extern "C" fn daw_init(debug_assert_finite: i32) -> i32 {
    with(|w| {
        // A second call must not allocate again or move the regions JS has cached.
        w.get_or_insert_with(|| Worklet::new(debug_assert_finite != 0));
    });
    ABI_VERSION
}

#[unsafe(no_mangle)]
pub extern "C" fn daw_region_ptr(region: i32) -> i32 {
    with_worklet(0, |w| {
        let r = &w.regions;
        match region {
            0 => address(r.transport.as_ptr()),
            1 => address(r.graph.as_ptr()),
            2 => address(r.input.as_ptr()),
            3 => address(r.output.as_ptr()),
            4 => address(r.voices.as_ptr()),
            5 => address(r.voice_meta.as_ptr()),
            6 => address(r.id.as_ptr()),
            7 => address(r.peaks.as_ptr()),
            8 => address(r.status.as_ptr()),
            9 => address(r.analysis_tap.meta.as_ptr()),
            _ => 0,
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn daw_decode_graph(byte_len: i32, write_seq: i32) -> i32 {
    with_worklet(-1, |w| w.decode_graph(byte_len, write_seq))
}

#[unsafe(no_mangle)]
pub extern "C" fn daw_seek(sample: i32) {
    with_worklet((), |w| w.seek(sample));
}

#[unsafe(no_mangle)]
pub extern "C" fn daw_set_param(kind: i32, param_id: i32, value: f32, graph_seq: i32) {
    with_worklet((), |w| w.set_param(kind, param_id, value, graph_seq));
}

#[unsafe(no_mangle)]
pub extern "C" fn daw_clear_param(kind: i32, param_id: i32) {
    with_worklet((), |w| w.clear_param(kind, param_id));
}

#[unsafe(no_mangle)]
pub extern "C" fn daw_live_note(pitch: i32, velocity: i32) {
    with_worklet((), |w| w.live_note(pitch, velocity));
}

#[unsafe(no_mangle)]
pub extern "C" fn daw_release_live_notes() {
    with_worklet((), Worklet::release_live_notes);
}

#[unsafe(no_mangle)]
pub extern "C" fn daw_set_analysis_tap(enabled: i32, capture_pre: i32) {
    with_worklet((), |w| w.set_analysis_tap(enabled, capture_pre));
}

#[unsafe(no_mangle)]
pub extern "C" fn daw_resident_alloc(channels: i32, frames: i32) -> i32 {
    with_worklet(0, |w| match w.resident_alloc(channels, frames) {
        Some(offset) => address(&raw const w.resident().samples()[offset]),
        None => 0,
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn daw_resident_commit() -> i32 {
    with_worklet(-1, Worklet::resident_commit)
}

#[unsafe(no_mangle)]
pub extern "C" fn daw_resident_evict() -> i32 {
    with_worklet(-1, Worklet::resident_evict)
}

#[unsafe(no_mangle)]
pub extern "C" fn daw_process() {
    with_worklet((), Worklet::process);
}
