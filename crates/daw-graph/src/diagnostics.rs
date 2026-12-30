//! Compiler diagnostics, edge identifiers, and PDC tap-point enums (ADR 0001 §2.5.B, ADR 0003 §2.5).

use daw_model::EntityId;
use std::fmt;

/// Identifies a directed routing edge in the song graph for cycle-breaking and validation diagnostics.
#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum EdgeId {
    /// Main output edge `Track.output_track_id` originating from the given track.
    TrackOutput(EntityId),
    /// Auxiliary send edge identified by its `Route` entity ID.
    SendRoute(EntityId),
    /// Sidechain into the detector of the given plugin, which falls back to its own input.
    Sidechain(EntityId),
}

/// Signal tap point on a track where a multi-tap PDC delay buffer is placed (ADR 0003 §2.5.2).
///
/// Ordering (`PreFader < PostFader`) defines deterministic PDC slot allocation priority.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[repr(u8)]
pub enum PdcTapPoint {
    /// Post-inserts, pre-fader tap (feeds pre-fader sends).
    #[default]
    PreFader = 0,
    /// Post-fader, post-pan tap (feeds main track output and post-fader sends).
    PostFader = 1,
    /// Input of a plugin that waits for a later sidechain. Its slot is keyed by the plugin's ID.
    PluginInput = 2,
}

impl PdcTapPoint {
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::PreFader),
            1 => Some(Self::PostFader),
            2 => Some(Self::PluginInput),
            _ => None,
        }
    }
}

/// Deterministic diagnostics emitted by `compile_into` when resolving CRDT conflicts,
/// invalid references, limit overflows, or DSP/PDC pool exhaustion.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CompileDiagnostic {
    /// A track main output or send route targeted an invalid/deleted/non-bus destination,
    /// or a route originated from an invalid/deleted/Master track.
    InvalidRouteTarget(EdgeId),
    /// A cycle-closing edge was deterministically suppressed to guarantee a strict DAG.
    CycleSuppressed(EdgeId),
    /// A clip had zero length, missing/invalid audio asset, or `asset_offset >= asset.total_samples`.
    ClipOutOfAssetBounds(EntityId),
    /// A clip's resolved start sample was at or beyond `MAX_SONG_SAMPLES` (or tick > `MAX_SONG_TICKS`).
    ClipPastSongEnd(EntityId),
    /// A clip's `fade_in_samples + fade_out_samples` exceeded its clamped length and was scaled proportionally.
    FadeClamped(EntityId),
    /// A static `MAX_*` table or latency bound was exceeded and deterministically truncated/clamped.
    LimitExceeded(&'static str),
    /// A non-bypassed Delay, Reverb, Synth, Drums or Sampler exceeded its `MAX_*_INSTANCES`
    /// and was deterministically bypassed.
    DspPoolExhausted(EntityId),
    /// The 64-slot multi-tap PDC pool was exhausted; the tap was left uncompensated (`0` delay).
    /// The ID is that of the track, or of the plugin for `PluginInput`.
    PdcPoolExhausted(EntityId, PdcTapPoint),
    /// An active plugin's `plugin_uri` is unknown/unavailable in this runtime; compiled as 0-latency bypass.
    UnavailablePlugin {
        plugin_id: EntityId,
        plugin_uri: String,
    },
    /// An active instrument that cannot play: it is not on a MIDI track, or not the first
    /// active instrument there. Compiled as a bypass.
    UnusedInstrument(EntityId),
    /// An active MIDI effect that no note can pass: it is not on a MIDI track, or it is after
    /// the instrument. Compiled as a bypass.
    UnusedMidiEffect(EntityId),
    /// A MIDI track has notes but no active instrument to play them.
    MissingInstrument(EntityId),
    /// The sample on this pad of a drum machine is missing or too long. The pad plays its kit.
    InvalidPadSample(EntityId, u32),
}

impl fmt::Display for CompileDiagnostic {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidRouteTarget(edge) => write!(f, "invalid route target on {edge:?}"),
            Self::CycleSuppressed(edge) => write!(f, "cycle suppressed on {edge:?}"),
            Self::ClipOutOfAssetBounds(id) => write!(f, "clip {id} out of asset bounds"),
            Self::ClipPastSongEnd(id) => write!(f, "clip {id} starts at or past song end"),
            Self::FadeClamped(id) => write!(f, "clip {id} fades proportionally clamped"),
            Self::LimitExceeded(limit) => write!(f, "static limit exceeded: {limit}"),
            Self::DspPoolExhausted(id) => write!(f, "DSP pool exhausted for plugin {id}"),
            Self::PdcPoolExhausted(id, tap) => {
                write!(f, "PDC pool exhausted for {id} ({tap:?})")
            }
            Self::UnavailablePlugin {
                plugin_id,
                plugin_uri,
            } => write!(f, "unavailable plugin {plugin_id} ({plugin_uri})"),
            Self::UnusedInstrument(id) => write!(
                f,
                "instrument {id} is unused; only the first one on a MIDI track plays"
            ),
            Self::UnusedMidiEffect(id) => write!(
                f,
                "MIDI effect {id} is unused; it works only on a MIDI track, before the instrument"
            ),
            Self::MissingInstrument(id) => write!(f, "MIDI track {id} has no instrument"),
            Self::InvalidPadSample(id, pad) => {
                write!(
                    f,
                    "the sample on pad {pad} of drum machine {id} is missing or too long"
                )
            }
        }
    }
}
