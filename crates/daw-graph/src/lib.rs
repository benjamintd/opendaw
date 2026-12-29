//! `daw-graph`: Pure deterministic `SongState -> CompiledGraph` compiler,
//! strict DAG cycle breaking, Solo-in-Place (SIP), Mute/Solo-invariant multi-tap PDC,
//! fixed-capacity POD graph representation, and zero-alloc binary transfer codec.
//!
//! Frozen contracts: ADR 0001 §2.5.B, ADR 0003 §2.5, ADR 0004 §2.2–2.4, ADR 0006.

pub mod codec;
pub mod compiled;
pub mod compiler;
pub mod diagnostics;

pub use codec::{
    GraphCodecError, MAX_ENCODED_GRAPH_BYTES, decode_graph_into, encode_graph_into, encoded_size,
};
pub use compiled::{
    AutomationTargetKind, BuiltinPluginKind, CompiledAutomationLane, CompiledAutomationPoint,
    CompiledClip, CompiledGraph, CompiledNote, CompiledPadSample, CompiledPdcSlot, CompiledPlugin,
    CompiledPluginParam, CompiledRoute, CompiledSidechain, CompiledTrack, IndexRange,
    MAX_AUTOMATION_LANES, MAX_PAD_SAMPLES, MAX_PDC_SLOTS, MAX_TOTAL_COMPILED_PARAMS,
    MAX_TOTAL_PLUGINS,
};
#[cfg(feature = "test-plugins")]
pub use compiler::URI_TEST_FIXED_LATENCY_64;
pub use compiler::{CompileOptions, compile_into};
pub use diagnostics::{CompileDiagnostic, EdgeId, PdcTapPoint};
