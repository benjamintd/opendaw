//! Ingress `ChangeBatch` validation enforcing ADR 0002 §2.3 & §2.7 rules.

use crate::asset::compute_asset_hash;
use crate::types::{
    CellKey, CellValue, ChangeBatch, ClipKindTag, MAX_ASSETS_PER_BATCH, MAX_BATCH_JSON_BYTES,
    MAX_CLOCK_DRIFT_MS, MAX_SAFE_JS_INT, MAX_WRITES_PER_BATCH, SyncErrorCode, TableId,
    automation_field, clip_field, groove_field, marker_field, note_field, plugin_field,
    route_field, song_meta_field, tempo_event_field, track_field,
};
use daw_model::grooves::FULL_BP;
use daw_model::limits::{
    MAX_ASSET_SAMPLES, MAX_BPM_MILLI, MAX_CLIP_GAIN_DB, MAX_COLOR_RGB, MAX_GROOVE_AMOUNT_BP,
    MAX_NAME_BYTES, MAX_PAN, MAX_ROUTE_GAIN_DB, MAX_SONG_SAMPLES, MAX_SONG_TICKS, MAX_STRING_BYTES,
    MAX_TIME_SIG_NUM, MAX_TRACK_GAIN_DB, MIN_BPM_MILLI, MIN_CLIP_GAIN_DB, MIN_PAN,
    MIN_ROUTE_GAIN_DB, MIN_TIME_SIG_NUM, MIN_TRACK_GAIN_DB, VALID_GROOVE_BASE_TICKS,
    VALID_TIME_SIG_DENS,
};
use daw_model::plugins::drum_pad;
use daw_model::{
    ActorId, AssetHash, AutomationCurve, EntityId, Rank, TimelinePos, TrackKind, ValidationError,
    validate_audio_asset, validate_groove_steps, validate_note,
};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

/// Structured error returned by `validate_batch` and `validate_batch_json`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BatchValidationError {
    FrameTooLarge {
        len: usize,
        max: usize,
    },
    MalformedJson(String),
    ActorMismatch {
        expected: ActorId,
        got: ActorId,
    },
    ClockSkewExceeded {
        batch_wall_ms: u64,
        server_now_ms: u64,
        max_drift_ms: u64,
    },
    UnsafeJsInt {
        field: &'static str,
        value: u64,
    },
    LimitExceeded {
        field: &'static str,
        len: usize,
        max: usize,
    },
    DuplicateCellKey(CellKey),
    InvalidEntityId {
        key: CellKey,
        reason: &'static str,
    },
    ImmutableField(CellKey),
    DuplicateMasterTrack(EntityId),
    UnknownFieldId(CellKey),
    TypeMismatch {
        key: CellKey,
        expected: &'static str,
    },
    StringTooLong {
        field: &'static str,
        len: usize,
        max: usize,
    },
    StringEmpty {
        field: &'static str,
    },
    StringContainsNul {
        field: &'static str,
    },
    InvalidRank {
        key: CellKey,
        reason: String,
    },
    OutOfRangeU64 {
        field: &'static str,
        value: u64,
        min: u64,
        max: u64,
    },
    OutOfRangeU32 {
        field: &'static str,
        value: u32,
        min: u32,
        max: u32,
    },
    OutOfRangeU8 {
        field: &'static str,
        value: u8,
        min: u8,
        max: u8,
    },
    OutOfRangeF32 {
        field: &'static str,
        value_bits: u32,
        min_bits: u32,
        max_bits: u32,
    },
    OutOfRangeI32 {
        field: &'static str,
        value: i32,
        min: i32,
        max: i32,
    },
    InvalidEnumTag {
        key: CellKey,
        tag: u8,
    },
    InvalidTimeSigDen {
        value: u8,
    },
    AssetHashMismatch {
        declared: AssetHash,
        computed: AssetHash,
    },
    InvalidAsset(ValidationError),
    InvalidNote(ValidationError),
    InvalidGrooveBase {
        value: u32,
    },
    InvalidGroove(ValidationError),
    IncompleteNewEntity {
        table: TableId,
        entity_id: EntityId,
        written: usize,
        required: usize,
    },
}

impl BatchValidationError {
    /// Maps this validation error to its canonical wire `SyncErrorCode` (ADR 0002 §2.5.B).
    pub const fn sync_error_code(&self) -> SyncErrorCode {
        match self {
            Self::FrameTooLarge { .. } => SyncErrorCode::FrameTooLarge,
            Self::ActorMismatch { .. } => SyncErrorCode::Forbidden,
            Self::ClockSkewExceeded { .. } => SyncErrorCode::ClockSkewExceeded,
            Self::LimitExceeded { .. } => SyncErrorCode::LimitExceeded,
            _ => SyncErrorCode::InvalidBatch,
        }
    }
}

impl fmt::Display for BatchValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for BatchValidationError {}

fn check_string(
    s: &str,
    field: &'static str,
    max: usize,
    allow_empty: bool,
) -> Result<(), BatchValidationError> {
    if !allow_empty && s.is_empty() {
        return Err(BatchValidationError::StringEmpty { field });
    }
    if s.len() > max {
        return Err(BatchValidationError::StringTooLong {
            field,
            len: s.len(),
            max,
        });
    }
    if s.as_bytes().contains(&0) {
        return Err(BatchValidationError::StringContainsNul { field });
    }
    Ok(())
}

fn check_safe_u64(v: u64, field: &'static str) -> Result<(), BatchValidationError> {
    if v > MAX_SAFE_JS_INT {
        return Err(BatchValidationError::UnsafeJsInt { field, value: v });
    }
    Ok(())
}

fn check_u64_range(
    v: u64,
    field: &'static str,
    min: u64,
    max: u64,
) -> Result<(), BatchValidationError> {
    check_safe_u64(v, field)?;
    if v < min || v > max {
        return Err(BatchValidationError::OutOfRangeU64 {
            field,
            value: v,
            min,
            max,
        });
    }
    Ok(())
}

fn check_u32_range(
    v: u32,
    field: &'static str,
    min: u32,
    max: u32,
) -> Result<(), BatchValidationError> {
    if v < min || v > max {
        return Err(BatchValidationError::OutOfRangeU32 {
            field,
            value: v,
            min,
            max,
        });
    }
    Ok(())
}

fn check_f32_range(
    v: f32,
    field: &'static str,
    min: f32,
    max: f32,
) -> Result<(), BatchValidationError> {
    if !(min..=max).contains(&v) {
        return Err(BatchValidationError::OutOfRangeF32 {
            field,
            value_bits: v.to_bits(),
            min_bits: min.to_bits(),
            max_bits: max.to_bits(),
        });
    }
    Ok(())
}

/// Validates a single `(CellKey, CellValue)` pair against schema types, domain bounds,
/// `MAX_SAFE_JS_INT`, and immutable/singleton-Master rules.
pub fn validate_cell_write(
    key: CellKey,
    value: &CellValue,
    master_track_id: EntityId,
) -> Result<(), BatchValidationError> {
    // SongMeta MUST use EntityId::NIL; all other tables MUST NOT use EntityId::NIL.
    if key.table == TableId::SongMeta && key.entity_id != EntityId::NIL {
        return Err(BatchValidationError::InvalidEntityId {
            key,
            reason: "SongMeta entity_id must be EntityId::NIL",
        });
    }
    if key.table != TableId::SongMeta && key.entity_id == EntityId::NIL {
        return Err(BatchValidationError::InvalidEntityId {
            key,
            reason: "non-SongMeta entity_id must not be EntityId::NIL",
        });
    }

    // Global JS safe integer check for raw U64 values.
    if let CellValue::U64(v) = *value {
        check_safe_u64(v, "cell.u64")?;
    }

    // Validate type & domain per table + field.
    match key.table {
        TableId::SongMeta => match key.field_id {
            song_meta_field::TITLE => match value {
                CellValue::Str(s) => check_string(s, "song_meta.title", MAX_STRING_BYTES, true)?,
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "str",
                    });
                }
            },
            song_meta_field::SAMPLE_RATE_HZ | song_meta_field::PPQ => match value {
                CellValue::U32(_) => return Err(BatchValidationError::ImmutableField(key)),
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "u32",
                    });
                }
            },
            song_meta_field::TIME_SIG_NUM => match value {
                CellValue::U8(v) => {
                    if !(MIN_TIME_SIG_NUM..=MAX_TIME_SIG_NUM).contains(v) {
                        return Err(BatchValidationError::OutOfRangeU8 {
                            field: "song_meta.time_sig_num",
                            value: *v,
                            min: MIN_TIME_SIG_NUM,
                            max: MAX_TIME_SIG_NUM,
                        });
                    }
                }
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "u8",
                    });
                }
            },
            song_meta_field::TIME_SIG_DEN => match value {
                CellValue::U8(v) => {
                    if !VALID_TIME_SIG_DENS.contains(v) {
                        return Err(BatchValidationError::InvalidTimeSigDen { value: *v });
                    }
                }
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "u8",
                    });
                }
            },
            song_meta_field::MASTER_TRACK_ID => match value {
                CellValue::EntityId(_) => return Err(BatchValidationError::ImmutableField(key)),
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "entity_id",
                    });
                }
            },
            song_meta_field::DEFAULT_GROOVE_ID => match value {
                CellValue::OptEntityId(_) => {}
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "opt_entity_id",
                    });
                }
            },
            song_meta_field::GROOVE_AMOUNT_BP => match value {
                CellValue::U32(v) => check_u32_range(
                    *v,
                    "song_meta.groove_amount_bp",
                    0,
                    MAX_GROOVE_AMOUNT_BP.into(),
                )?,
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "u32",
                    });
                }
            },
            _ => return Err(BatchValidationError::UnknownFieldId(key)),
        },

        TableId::TempoEvent => match key.field_id {
            tempo_event_field::TICK => match value {
                CellValue::U64(v) => check_u64_range(*v, "tempo_event.tick", 0, MAX_SONG_TICKS)?,
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "u64",
                    });
                }
            },
            tempo_event_field::BPM_MILLI => match value {
                CellValue::U32(v) => {
                    check_u32_range(*v, "tempo_event.bpm_milli", MIN_BPM_MILLI, MAX_BPM_MILLI)?
                }
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "u32",
                    });
                }
            },
            tempo_event_field::CURVE => match value {
                CellValue::EnumTag(tag) => {
                    if AutomationCurve::from_u8(*tag).is_none() {
                        return Err(BatchValidationError::InvalidEnumTag { key, tag: *tag });
                    }
                }
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "enum_tag",
                    });
                }
            },
            tempo_event_field::DELETED => match value {
                CellValue::Bool(_) => {}
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "bool",
                    });
                }
            },
            _ => return Err(BatchValidationError::UnknownFieldId(key)),
        },

        TableId::Track => {
            let is_master = key.entity_id == master_track_id;
            match key.field_id {
                track_field::NAME => match value {
                    CellValue::Str(s) => check_string(s, "track.name", MAX_NAME_BYTES, true)?,
                    _ => {
                        return Err(BatchValidationError::TypeMismatch {
                            key,
                            expected: "str",
                        });
                    }
                },
                track_field::KIND => match value {
                    CellValue::EnumTag(tag) => {
                        let Some(kind) = TrackKind::from_u8(*tag) else {
                            return Err(BatchValidationError::InvalidEnumTag { key, tag: *tag });
                        };
                        if is_master {
                            return Err(BatchValidationError::ImmutableField(key));
                        }
                        if kind == TrackKind::Master {
                            return Err(BatchValidationError::DuplicateMasterTrack(key.entity_id));
                        }
                    }
                    _ => {
                        return Err(BatchValidationError::TypeMismatch {
                            key,
                            expected: "enum_tag",
                        });
                    }
                },
                track_field::RANK => match value {
                    CellValue::Rank(r) => {
                        Rank::validate_str(r.as_str()).map_err(|e| {
                            BatchValidationError::InvalidRank {
                                key,
                                reason: e.to_string(),
                            }
                        })?;
                    }
                    _ => {
                        return Err(BatchValidationError::TypeMismatch {
                            key,
                            expected: "rank",
                        });
                    }
                },
                track_field::COLOR_RGB => match value {
                    CellValue::U32(c) => check_u32_range(*c, "track.color_rgb", 0, MAX_COLOR_RGB)?,
                    _ => {
                        return Err(BatchValidationError::TypeMismatch {
                            key,
                            expected: "u32",
                        });
                    }
                },
                track_field::GAIN_DB => match value {
                    CellValue::FiniteF32(g) => check_f32_range(
                        g.get(),
                        "track.gain_db",
                        MIN_TRACK_GAIN_DB,
                        MAX_TRACK_GAIN_DB,
                    )?,
                    _ => {
                        return Err(BatchValidationError::TypeMismatch {
                            key,
                            expected: "finite_f32",
                        });
                    }
                },
                track_field::PAN => match value {
                    CellValue::FiniteF32(p) => {
                        check_f32_range(p.get(), "track.pan", MIN_PAN, MAX_PAN)?
                    }
                    _ => {
                        return Err(BatchValidationError::TypeMismatch {
                            key,
                            expected: "finite_f32",
                        });
                    }
                },
                track_field::MUTE | track_field::SOLO => match value {
                    CellValue::Bool(_) => {}
                    _ => {
                        return Err(BatchValidationError::TypeMismatch {
                            key,
                            expected: "bool",
                        });
                    }
                },
                track_field::OUTPUT_TRACK_ID => match value {
                    CellValue::OptEntityId(_) => {
                        if is_master {
                            return Err(BatchValidationError::ImmutableField(key));
                        }
                    }
                    _ => {
                        return Err(BatchValidationError::TypeMismatch {
                            key,
                            expected: "opt_entity_id",
                        });
                    }
                },
                track_field::DELETED => match value {
                    CellValue::Bool(_) => {
                        if is_master {
                            return Err(BatchValidationError::ImmutableField(key));
                        }
                    }
                    _ => {
                        return Err(BatchValidationError::TypeMismatch {
                            key,
                            expected: "bool",
                        });
                    }
                },
                track_field::GROOVE_MODE => match value {
                    CellValue::GrooveMode(_) => {}
                    _ => {
                        return Err(BatchValidationError::TypeMismatch {
                            key,
                            expected: "groove_mode",
                        });
                    }
                },
                _ => return Err(BatchValidationError::UnknownFieldId(key)),
            }
        }

        TableId::Clip => match key.field_id {
            clip_field::TRACK_ID => match value {
                CellValue::EntityId(_) => {}
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "entity_id",
                    });
                }
            },
            clip_field::NAME => match value {
                CellValue::Str(s) => check_string(s, "clip.name", MAX_NAME_BYTES, true)?,
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "str",
                    });
                }
            },
            clip_field::START => match value {
                CellValue::TimelinePos(TimelinePos::Ticks(t)) => {
                    check_u64_range(*t, "clip.start.ticks", 0, MAX_SONG_TICKS)?;
                }
                CellValue::TimelinePos(TimelinePos::Samples(s)) => {
                    check_u64_range(*s, "clip.start.samples", 0, MAX_SONG_SAMPLES)?;
                }
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "timeline_pos",
                    });
                }
            },
            clip_field::MUTE | clip_field::DELETED => match value {
                CellValue::Bool(_) => {}
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "bool",
                    });
                }
            },
            clip_field::KIND_TAG => match value {
                CellValue::EnumTag(tag) => {
                    if ClipKindTag::from_u8(*tag).is_none() {
                        return Err(BatchValidationError::InvalidEnumTag { key, tag: *tag });
                    }
                }
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "enum_tag",
                    });
                }
            },
            clip_field::ASSET_HASH => match value {
                CellValue::AssetHash(_) => {}
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "asset_hash",
                    });
                }
            },
            clip_field::ASSET_OFFSET_SAMPLES => match value {
                CellValue::U64(v) => {
                    check_u64_range(*v, "clip.asset_offset_samples", 0, MAX_ASSET_SAMPLES)?
                }
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "u64",
                    });
                }
            },
            clip_field::LENGTH_SAMPLES => match value {
                CellValue::U64(v) => {
                    check_u64_range(*v, "clip.length_samples", 1, MAX_ASSET_SAMPLES)?
                }
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "u64",
                    });
                }
            },
            clip_field::GAIN_DB => match value {
                CellValue::FiniteF32(g) => {
                    check_f32_range(g.get(), "clip.gain_db", MIN_CLIP_GAIN_DB, MAX_CLIP_GAIN_DB)?
                }
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "finite_f32",
                    });
                }
            },
            clip_field::LENGTH_TICKS => match value {
                CellValue::U64(v) => check_u64_range(*v, "clip.length_ticks", 1, MAX_SONG_TICKS)?,
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "u64",
                    });
                }
            },
            clip_field::OFFSET_TICKS => match value {
                CellValue::U64(v) => check_u64_range(*v, "clip.offset_ticks", 0, MAX_SONG_TICKS)?,
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "u64",
                    });
                }
            },
            clip_field::FADE_IN_SAMPLES | clip_field::FADE_OUT_SAMPLES => match value {
                CellValue::U32(_) => {}
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "u32",
                    });
                }
            },
            _ => return Err(BatchValidationError::UnknownFieldId(key)),
        },

        TableId::Plugin => match key.field_id {
            plugin_field::TRACK_ID => match value {
                CellValue::EntityId(_) => {}
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "entity_id",
                    });
                }
            },
            plugin_field::SLOT_RANK => match value {
                CellValue::Rank(r) => {
                    Rank::validate_str(r.as_str()).map_err(|e| {
                        BatchValidationError::InvalidRank {
                            key,
                            reason: e.to_string(),
                        }
                    })?;
                }
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "rank",
                    });
                }
            },
            plugin_field::PLUGIN_URI => match value {
                CellValue::Str(s) => check_string(s, "plugin.plugin_uri", MAX_STRING_BYTES, false)?,
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "str",
                    });
                }
            },
            plugin_field::SIDECHAIN_TRACK_ID => match value {
                CellValue::OptEntityId(_) => {}
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "opt_entity_id",
                    });
                }
            },
            plugin_field::BYPASS | plugin_field::DELETED | plugin_field::SIDECHAIN_PRE_FADER => {
                match value {
                    CellValue::Bool(_) => {}
                    _ => {
                        return Err(BatchValidationError::TypeMismatch {
                            key,
                            expected: "bool",
                        });
                    }
                }
            }
            _ => return Err(BatchValidationError::UnknownFieldId(key)),
        },

        TableId::PluginParam => match value {
            CellValue::FiniteF32(_) | CellValue::Unset => {}
            _ => {
                return Err(BatchValidationError::TypeMismatch {
                    key,
                    expected: "finite_f32 | unset",
                });
            }
        },

        TableId::PadSample => match value {
            _ if key.field_id as usize >= drum_pad::COUNT => {
                return Err(BatchValidationError::UnknownFieldId(key));
            }
            CellValue::AssetHash(_) | CellValue::Unset => {}
            _ => {
                return Err(BatchValidationError::TypeMismatch {
                    key,
                    expected: "asset_hash | unset",
                });
            }
        },

        TableId::Automation => match key.field_id {
            automation_field::TARGET => match value {
                CellValue::AutomationTarget(_) => {}
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "automation_target",
                    });
                }
            },
            automation_field::TICK => match value {
                CellValue::U64(t) => check_u64_range(*t, "automation.tick", 0, MAX_SONG_TICKS)?,
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "u64",
                    });
                }
            },
            automation_field::VALUE => match value {
                CellValue::FiniteF32(_) => {}
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "finite_f32",
                    });
                }
            },
            automation_field::CURVE => match value {
                CellValue::EnumTag(tag) => {
                    if AutomationCurve::from_u8(*tag).is_none() {
                        return Err(BatchValidationError::InvalidEnumTag { key, tag: *tag });
                    }
                }
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "enum_tag",
                    });
                }
            },
            automation_field::DELETED => match value {
                CellValue::Bool(_) => {}
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "bool",
                    });
                }
            },
            _ => return Err(BatchValidationError::UnknownFieldId(key)),
        },

        TableId::Route => match key.field_id {
            route_field::SRC_TRACK_ID | route_field::DST_TRACK_ID => match value {
                CellValue::EntityId(_) => {}
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "entity_id",
                    });
                }
            },
            route_field::GAIN_DB => match value {
                CellValue::FiniteF32(g) => check_f32_range(
                    g.get(),
                    "route.gain_db",
                    MIN_ROUTE_GAIN_DB,
                    MAX_ROUTE_GAIN_DB,
                )?,
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "finite_f32",
                    });
                }
            },
            route_field::PRE_FADER | route_field::MUTE | route_field::DELETED => match value {
                CellValue::Bool(_) => {}
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "bool",
                    });
                }
            },
            _ => return Err(BatchValidationError::UnknownFieldId(key)),
        },

        TableId::Note => match (key.field_id, value) {
            (note_field::NOTE, CellValue::Note(note)) => {
                if note.clip_id == EntityId::NIL {
                    return Err(BatchValidationError::InvalidEntityId {
                        key,
                        reason: "note.clip_id must not be EntityId::NIL",
                    });
                }
                validate_note(note).map_err(BatchValidationError::InvalidNote)?;
            }
            (note_field::NOTE, _) => {
                return Err(BatchValidationError::TypeMismatch {
                    key,
                    expected: "note",
                });
            }
            _ => return Err(BatchValidationError::UnknownFieldId(key)),
        },

        TableId::Marker => match key.field_id {
            marker_field::TICK => match value {
                CellValue::U64(v) => check_u64_range(*v, "marker.tick", 0, MAX_SONG_TICKS)?,
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "u64",
                    });
                }
            },
            marker_field::NAME => match value {
                CellValue::Str(s) => check_string(s, "marker.name", MAX_NAME_BYTES, false)?,
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "str",
                    });
                }
            },
            marker_field::COLOR_RGB => match value {
                CellValue::U32(c) => check_u32_range(*c, "marker.color_rgb", 0, MAX_COLOR_RGB)?,
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "u32",
                    });
                }
            },
            marker_field::DELETED => match value {
                CellValue::Bool(_) => {}
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "bool",
                    });
                }
            },
            _ => return Err(BatchValidationError::UnknownFieldId(key)),
        },

        TableId::Groove => match key.field_id {
            groove_field::NAME => match value {
                CellValue::Str(s) => check_string(s, "groove.name", MAX_NAME_BYTES, false)?,
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "str",
                    });
                }
            },
            groove_field::BASE_TICKS => match value {
                CellValue::U32(v) => {
                    if !VALID_GROOVE_BASE_TICKS.iter().any(|b| u32::from(*b) == *v) {
                        return Err(BatchValidationError::InvalidGrooveBase { value: *v });
                    }
                }
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "u32",
                    });
                }
            },
            groove_field::STEPS => match value {
                CellValue::GrooveSteps(steps) => {
                    validate_groove_steps(steps).map_err(BatchValidationError::InvalidGroove)?;
                }
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "groove_steps",
                    });
                }
            },
            groove_field::QUANTIZE_BP | groove_field::TIMING_BP | groove_field::RANDOM_BP => {
                match value {
                    CellValue::U32(v) => check_u32_range(*v, "groove.bp", 0, FULL_BP.into())?,
                    _ => {
                        return Err(BatchValidationError::TypeMismatch {
                            key,
                            expected: "u32",
                        });
                    }
                }
            }
            groove_field::VELOCITY_BP => match value {
                CellValue::I32(v) => {
                    let max = i32::from(FULL_BP);
                    if !(-max..=max).contains(v) {
                        return Err(BatchValidationError::OutOfRangeI32 {
                            field: "groove.velocity_bp",
                            value: *v,
                            min: -max,
                            max,
                        });
                    }
                }
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "i32",
                    });
                }
            },
            groove_field::DELETED => match value {
                CellValue::Bool(_) => {}
                _ => {
                    return Err(BatchValidationError::TypeMismatch {
                        key,
                        expected: "bool",
                    });
                }
            },
            _ => return Err(BatchValidationError::UnknownFieldId(key)),
        },
    }

    Ok(())
}

/// Validates a `ChangeBatch` against all ADR 0002 §2.3 & §2.7 rules.
pub fn validate_batch(
    batch: &ChangeBatch,
    master_track_id: EntityId,
    expected_actor_id: ActorId,
    server_now_ms: u64,
    raw_json_len: usize,
) -> Result<(), BatchValidationError> {
    if raw_json_len > MAX_BATCH_JSON_BYTES {
        return Err(BatchValidationError::FrameTooLarge {
            len: raw_json_len,
            max: MAX_BATCH_JSON_BYTES,
        });
    }

    if batch.hlc.actor_id != expected_actor_id {
        return Err(BatchValidationError::ActorMismatch {
            expected: expected_actor_id,
            got: batch.hlc.actor_id,
        });
    }

    check_safe_u64(batch.hlc.wall_ms, "hlc.wall_ms")?;

    if batch.hlc.wall_ms > server_now_ms.saturating_add(MAX_CLOCK_DRIFT_MS) {
        return Err(BatchValidationError::ClockSkewExceeded {
            batch_wall_ms: batch.hlc.wall_ms,
            server_now_ms,
            max_drift_ms: MAX_CLOCK_DRIFT_MS,
        });
    }

    check_string(&batch.label, "batch.label", MAX_STRING_BYTES, true)?;

    if batch.assets.len() > MAX_ASSETS_PER_BATCH {
        return Err(BatchValidationError::LimitExceeded {
            field: "batch.assets",
            len: batch.assets.len(),
            max: MAX_ASSETS_PER_BATCH,
        });
    }

    if batch.writes.len() > MAX_WRITES_PER_BATCH {
        return Err(BatchValidationError::LimitExceeded {
            field: "batch.writes",
            len: batch.writes.len(),
            max: MAX_WRITES_PER_BATCH,
        });
    }

    for asset in &batch.assets {
        validate_audio_asset(asset).map_err(BatchValidationError::InvalidAsset)?;
        let computed = compute_asset_hash(asset);
        if asset.hash != computed {
            return Err(BatchValidationError::AssetHashMismatch {
                declared: asset.hash,
                computed,
            });
        }
    }

    let mut seen_keys = BTreeSet::new();
    for (key, value) in &batch.writes {
        validate_cell_write(*key, value, master_track_id)?;
        if !seen_keys.insert(*key) {
            return Err(BatchValidationError::DuplicateCellKey(*key));
        }
    }

    Ok(())
}

/// Checks ADR 0002 §2.3 entity-creation completeness: any newly created entity
/// (where `entity_exists(table, entity_id) == false`) MUST write every field of its table
/// in the same batch; for a clip, every field of its `ClipKindTag`. Assumes `validate_batch` has already verified unique valid keys.
pub fn validate_entity_completeness(
    batch: &ChangeBatch,
    mut entity_exists: impl FnMut(TableId, EntityId) -> bool,
) -> Result<(), BatchValidationError> {
    let mut counts: BTreeMap<(TableId, EntityId), usize> = BTreeMap::new();
    let mut clip_kinds: BTreeMap<EntityId, ClipKindTag> = BTreeMap::new();
    for (key, value) in &batch.writes {
        if let (TableId::Clip, clip_field::KIND_TAG, CellValue::EnumTag(tag)) =
            (key.table, key.field_id, value)
            && let Some(kind) = ClipKindTag::from_u8(*tag)
        {
            clip_kinds.insert(key.entity_id, kind);
        }
    }
    for (key, _) in &batch.writes {
        let count = counts.entry((key.table, key.entity_id)).or_insert(0);
        // Optional fields, and those of the other clip kind, are allowed but do not count.
        let counted = match key.table {
            TableId::Clip => clip_kinds
                .get(&key.entity_id)
                .is_none_or(|kind| kind.required_fields().contains(&key.field_id)),
            table => table.optional_default(key.field_id).is_none(),
        };
        *count += usize::from(counted);
    }
    for ((table, entity_id), written) in counts {
        let required = match table {
            // Without a kind the clip can never be complete.
            TableId::Clip => Some(
                clip_kinds
                    .get(&entity_id)
                    .map_or(usize::MAX, |kind| kind.required_fields().len()),
            ),
            _ => table.required_field_count(),
        };
        if let Some(required) = required
            && written < required
            && !entity_exists(table, entity_id)
        {
            return Err(BatchValidationError::IncompleteNewEntity {
                table,
                entity_id,
                written,
                required,
            });
        }
    }
    Ok(())
}

/// Parses raw JSON into a canonical `ChangeBatch` (canonicalizing `-0.0 -> 0.0` via
/// `FiniteF32`) and enforces all `validate_batch` rules, including `MAX_BATCH_JSON_BYTES`.
pub fn validate_batch_json(
    raw_json: &str,
    master_track_id: EntityId,
    expected_actor_id: ActorId,
    server_now_ms: u64,
) -> Result<ChangeBatch, BatchValidationError> {
    let raw_len = raw_json.len();
    if raw_len > MAX_BATCH_JSON_BYTES {
        return Err(BatchValidationError::FrameTooLarge {
            len: raw_len,
            max: MAX_BATCH_JSON_BYTES,
        });
    }
    let batch: ChangeBatch = serde_json::from_str(raw_json)
        .map_err(|e| BatchValidationError::MalformedJson(e.to_string()))?;
    validate_batch(
        &batch,
        master_track_id,
        expected_actor_id,
        server_now_ms,
        raw_len,
    )?;
    Ok(batch)
}
