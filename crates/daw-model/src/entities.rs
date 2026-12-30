//! Flat normalized entity tables and canonical `SongState` container (ADR 0001 §2.3).

use crate::types::{
    AssetHash, AudioCodec, AutomationCurve, EntityId, FiniteF32, Rank, Tick, TimelinePos, TrackKind,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Singleton song metadata.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SongMeta {
    pub title: String,
    pub sample_rate_hz: u32,
    pub ppq: u32,
    pub time_sig_num: u8,
    pub time_sig_den: u8,
    pub master_track_id: EntityId,
    /// Groove of every MIDI track that inherits (PRD 0020 §2.2). Songs from before it have none.
    #[serde(default)]
    pub default_groove_id: Option<EntityId>,
    /// Scales the timing, random and velocity of all grooves. 10_000 is 100%.
    #[serde(default = "full_groove")]
    pub groove_amount_bp: u16,
}

fn full_groove() -> u16 {
    10_000
}

/// Tempo marker anchored at a musical tick.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TempoEvent {
    pub tick: Tick,
    pub bpm_milli: u32,
    /// How the tempo moves to the next marker. `Step` where a song does not say.
    #[serde(default = "step")]
    pub curve: AutomationCurve,
    pub deleted: bool,
}

/// Arrangement marker / section divider anchored at a musical tick (PRD 0013 §2.4).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Marker {
    pub tick: Tick,
    pub name: String,
    pub color_rgb: u32,
    pub deleted: bool,
}

fn step() -> AutomationCurve {
    AutomationCurve::Step
}

/// Audio, Bus, or singleton Master track.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Track {
    pub name: String,
    pub kind: TrackKind,
    pub rank: Rank,
    pub color_rgb: u32,
    pub gain_db: FiniteF32,
    pub pan: FiniteF32,
    pub mute: bool,
    pub solo: bool,
    pub output_track_id: Option<EntityId>,
    pub deleted: bool,
    /// Songs from before grooves have no such field.
    #[serde(default)]
    pub groove_mode: GrooveMode,
}

/// Which groove a MIDI track plays (PRD 0020 §2.2).
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum GrooveMode {
    /// The song's default groove.
    #[default]
    Inherit,
    /// Straight, also when the song has a default groove.
    None,
    Custom(EntityId),
}

/// One grid position of a groove.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrooveStep {
    pub tick_offset: i16,
    pub velocity_delta: i8,
}

/// Repeating timing and velocity feel in the song's groove pool (PRD 0020 §2.4).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Groove {
    pub name: String,
    pub base_ticks: u16,
    pub steps: Vec<GrooveStep>,
    /// Straight quantization before the groove's own shift.
    pub quantize_bp: u16,
    pub timing_bp: u16,
    pub random_bp: u16,
    /// Negative values turn accents around.
    pub velocity_bp: i16,
    pub deleted: bool,
}

/// Immutable content-addressed audio asset descriptor (G-Set + `max(peaks_hash)` semilattice).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AudioAsset {
    pub hash: AssetHash,
    pub sample_rate_hz: u32,
    pub channels: u8,
    pub total_samples: u64,
    pub chunk_hashes: Vec<AssetHash>,
    pub peaks_hash: AssetHash,
    pub codec: AudioCodec,
}

/// Clip media payload. A track holds clips of its own kind only.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum ClipKind {
    Audio {
        asset_hash: AssetHash,
        asset_offset_samples: u64,
        length_samples: u64,
        gain_db: FiniteF32,
        fade_in_samples: u32,
        fade_out_samples: u32,
    },
    /// Window onto the clip's notes; notes outside it are kept but silent (ADR 0009 §2.1).
    /// The clip must start at `TimelinePos::Ticks`.
    Midi {
        length_ticks: Tick,
        /// Content tick that plays at the clip's start.
        offset_ticks: Tick,
    },
}

/// Non-destructive timeline clip on an audio or MIDI track.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Clip {
    pub track_id: EntityId,
    pub name: String,
    pub start: TimelinePos,
    pub mute: bool,
    pub kind: ClipKind,
    pub deleted: bool,
}

/// One note of a MIDI clip, stored as a single cell (ADR 0009 §2.1).
/// A note whose clip is deleted stays as it is, so undoing the deletion brings it back.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Note {
    pub clip_id: EntityId,
    /// Relative to the clip's content, not to its visible window.
    pub start_tick: u32,
    pub length_ticks: u32,
    pub pitch: u8,
    pub velocity: u8,
    pub deleted: bool,
}

/// Serial plugin insert on a track.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginInstance {
    pub track_id: EntityId,
    pub slot_rank: Rank,
    pub plugin_uri: String,
    pub bypass: bool,
    pub deleted: bool,
    /// Track whose signal drives the detector instead of the plugin's own input
    /// (`takes_sidechain`). Songs from before it have no such field.
    #[serde(default)]
    pub sidechain_track_id: Option<EntityId>,
    /// Takes that signal before the source's fader, so a muted track still drives it.
    #[serde(default)]
    pub sidechain_pre_fader: bool,
}

/// Target parameter of an `AutomationPoint` (canonical JSON tagging per ADR 0002 §2.1).
#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum AutomationTarget {
    TrackGain(EntityId),
    TrackPan(EntityId),
    PluginParam { plugin_id: EntityId, param_id: u32 },
    RouteGain(EntityId),
}

/// Single breakpoint on an automation lane.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AutomationPoint {
    pub target: AutomationTarget,
    pub tick: Tick,
    pub value: FiniteF32,
    pub curve: AutomationCurve,
    pub deleted: bool,
}

/// Auxiliary send route (`src_track_id -> dst_track_id`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Route {
    pub src_track_id: EntityId,
    pub dst_track_id: EntityId,
    pub gain_db: FiniteF32,
    pub pre_fader: bool,
    pub mute: bool,
    pub deleted: bool,
}

/// Canonical deterministic song container (`BTreeMap`-backed across native & `wasm32`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SongState {
    pub meta: SongMeta,
    pub tempo_events: BTreeMap<EntityId, TempoEvent>,
    pub tracks: BTreeMap<EntityId, Track>,
    pub audio_assets: BTreeMap<AssetHash, AudioAsset>,
    pub clips: BTreeMap<EntityId, Clip>,
    pub plugins: BTreeMap<EntityId, PluginInstance>,
    #[serde(with = "plugin_params_serde")]
    pub plugin_params: BTreeMap<(EntityId, u32), FiniteF32>,
    pub automation_points: BTreeMap<EntityId, AutomationPoint>,
    pub routes: BTreeMap<EntityId, Route>,
    /// Absent in snapshots written before ADR 0009.
    #[serde(default)]
    pub notes: BTreeMap<EntityId, Note>,
    /// Samples that the user put on the pads of a drum machine, by plugin and pad index
    /// (ADR 0016 §2.2.A). Absent in snapshots written before it.
    #[serde(default, with = "plugin_params_serde")]
    pub pad_samples: BTreeMap<(EntityId, u32), AssetHash>,
    /// Arrangement markers / section dividers (PRD 0013 §2.4). Absent in snapshots written before it.
    #[serde(default)]
    pub markers: BTreeMap<EntityId, Marker>,
    /// Groove pool (PRD 0020 §2.4). Absent in snapshots written before it.
    #[serde(default)]
    pub grooves: BTreeMap<EntityId, Groove>,
}

/// Maps by plugin and number, with `<uuid>:<u32>` keys in JSON.
mod plugin_params_serde {
    use super::*;
    use serde::{Deserializer, Serializer, de};
    use std::str::FromStr;

    pub fn serialize<S: Serializer, V: Serialize>(
        map: &BTreeMap<(EntityId, u32), V>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        if serializer.is_human_readable() {
            use serde::ser::SerializeMap;
            let mut s = serializer.serialize_map(Some(map.len()))?;
            for (&(plugin_id, param_id), val) in map {
                let key = format!("{plugin_id}:{param_id}");
                s.serialize_entry(&key, val)?;
            }
            s.end()
        } else {
            map.serialize(serializer)
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>, V: Deserialize<'de>>(
        deserializer: D,
    ) -> Result<BTreeMap<(EntityId, u32), V>, D::Error> {
        if deserializer.is_human_readable() {
            let raw = BTreeMap::<String, V>::deserialize(deserializer)?;
            let mut out = BTreeMap::new();
            for (k, v) in raw {
                let (id_str, param_str) = k
                    .split_once(':')
                    .ok_or_else(|| de::Error::custom("the key must be '<uuid>:<u32>'"))?;
                let plugin_id = EntityId::from_str(id_str).map_err(de::Error::custom)?;
                let param_id = param_str.parse::<u32>().map_err(de::Error::custom)?;
                out.insert((plugin_id, param_id), v);
            }
            Ok(out)
        } else {
            BTreeMap::<(EntityId, u32), V>::deserialize(deserializer)
        }
    }
}
