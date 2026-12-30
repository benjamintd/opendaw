//! `daw-dsp`: Zero-allocation real-time audio engine, pure-Rust `libm` built-in studio
//! channel strip (`eq4`, `comp`, `delay`, `reverb`, `limiter`, `gate`, `drive`, `mod`, `utility`, `filter`,
//! `tape`), built-in instruments (`synth`, `drums`), MIDI effects (`arp`, `chord`, `scale`,
//! `velocity`, `note_length`), multi-tap PDC pool, sample-accurate
//! metronome, and deterministic `OfflineRenderer`.
//!
//! Frozen contracts: ADR 0001 §2.1/§2.3/§2.5.B.5, ADR 0003 §2.6/§3, ADR 0004 §2.1–2.2,
//! ADR 0006 Pillar 3.

pub mod arp;
pub mod auto_filter;
pub mod chord;
pub mod comp;
pub mod delay;
mod detector;
pub mod drive;
pub mod engine;
pub mod eq4;
pub mod gate;
pub mod instruments;
pub mod limiter;
pub mod math;
pub mod metronome;
pub mod midi_fx;
pub mod modulation;
pub mod node;
pub mod note_length;
pub mod offline;
pub mod pdc;
pub mod reverb;
pub mod scale;
pub mod stems;
pub mod tape;
pub mod utility;
pub mod velocity;
pub mod wav;

pub use arp::ArpNode;
pub use auto_filter::FilterNode;
pub use chord::ChordNode;
pub use comp::CompNode;
pub use delay::DelayNode;
pub use drive::DriveNode;
pub use engine::{
    AnalysisTapBuffer, AudioEngine, EngineConfig, MAX_NOTE_ONS_PER_QUANTUM, MAX_PARAM_OVERRIDES,
    ParamOverrideTarget, QuantumTransport, SilenceVoiceSource, VoiceSource, eval_automation_lane,
};
pub use eq4::Eq4Node;
pub use gate::GateNode;
pub use instruments::{
    NoteEvent, drums::DrumsNode, drums::PadSample, sampler::SamplerNode, synth::SynthNode,
};
pub use limiter::LimiterNode;
pub use math::{
    Sha256, canonical_f32, constant_power_pan, db_to_linear, db_to_linear_unfloored,
    equal_power_fade_in, equal_power_fade_out, flush_denormal, hash_planar_stereo_f32,
    linear_to_db, sha256_hex, stereo_balance_pan,
};
pub use metronome::Metronome;
pub use modulation::ModNode;
#[cfg(feature = "test-plugins")]
pub use node::test_plugins::{
    DESCRIPTOR_FIXED_LATENCY_64, FIXED_LATENCY_64_SAMPLES, FixedLatency64Node,
};
pub use node::{DspNode, SmoothedParam};
pub use note_length::NoteLengthNode;
pub use offline::{
    AssetReader, OfflineRenderer, OfflineSession, RenderOutput, StepResult, TrackTap, align_up_128,
};
pub use pdc::{PDC_RING_LEN, PdcPool, PdcRingBuffer};
pub use reverb::ReverbNode;
pub use scale::ScaleNode;
pub use stems::{
    PlannedStem, StemPlan, force_track_audible, format_bpm_milli, plan_stems, sanitize_export_slug,
};
pub use tape::TapeNode;
pub use utility::UtilityNode;
pub use velocity::VelocityNode;
pub use wav::{TPDF_SEED, WavEncoding, WavStreamEncoder, encode_wav_bytes};
