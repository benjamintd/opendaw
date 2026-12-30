//! `daw-model`: Pure domain model, dual integer timebase, grid quantization,
//! canonical built-in plugin registry, static limits, and validation invariants.
//!
//! Frozen contract: ADR 0001 (v3) & ADR 0004 (v3).

pub mod catalog;
#[macro_use]
pub mod drum_kit;
pub mod entities;
pub mod grooves;
pub mod limits;
pub mod packs;
pub mod patches;
pub mod plugins;
pub mod presets;
pub mod quantize;
pub mod timebase;
pub mod types;
pub mod validate;

pub use entities::{
    AudioAsset, AutomationPoint, AutomationTarget, Clip, ClipKind, Groove, GrooveMode, GrooveStep,
    Marker, Note, PluginInstance, Route, SongMeta, SongState, TempoEvent, Track,
};
pub use grooves::{
    ClipWindow, FactoryGroove, effective_groove, factory_groove, factory_grooves, groove_clip_note,
    groove_note, grooved_notes,
};
pub use patches::{FactoryPatch, factory_patches};
pub use plugins::{
    BUILTIN_PLUGINS, ParamDescriptor, ParamUnit, PluginCategory, PluginDescriptor, find_builtin,
    takes_sidechain,
};
pub use presets::{FactoryPreset, factory_presets};
pub use quantize::quantize_tick;
pub use timebase::{TempoMap, TempoSegment, TimebaseError};
pub use types::{
    ActorId, AssetHash, AudioCodec, AutomationCurve, EntityId, FiniteF32, FiniteF32Error,
    IdParseError, Rank, RankError, SampleFrame, SampleOffset, Tick, TickOffset, TimelinePos,
    TrackKind,
};
pub use validate::{
    ValidationError, validate_audio_asset, validate_automation_point, validate_clip,
    validate_groove, validate_groove_steps, validate_marker, validate_note,
    validate_plugin_instance, validate_route, validate_song, validate_song_meta,
    validate_tempo_event, validate_track,
};
