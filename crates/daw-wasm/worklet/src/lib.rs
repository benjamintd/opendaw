//! `daw-worklet`: raw C-ABI WASM module that runs `daw-dsp` inside an `AudioWorklet`
//! (ADR 0003 §2.1). The frozen contract is `ABI.md`.
//!
//! [`Worklet`] is a fully safe, natively testable core. `ffi` is the only module with
//! `unsafe`, and it only exists on `wasm32`.

mod core;
#[cfg(target_arch = "wasm32")]
mod ffi;
mod resident;

pub use crate::core::{
    ABI_VERSION, AnalysisTapRegion, GRAPH_REGION_BYTES, Regions, STATUS_ACTIVE_GRAPH_SEQ,
    STATUS_MASTER_PDC_LATENCY, STATUS_NAN_GUARD_FAULTS, Worklet, param_kind, transport_word,
    voice_meta_word,
};
pub use resident::{RESIDENT_POOL_BYTES, RESIDENT_POOL_FLOATS, ResidentPool};
