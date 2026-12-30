//! Boundary validation functions returning structured, machine-readable
//! `ValidationError`s (ADR 0001 §2.5.A).

use crate::drum_kit::MAX_PAD_SAMPLE_FRAMES;
use crate::entities::{
    AudioAsset, AutomationPoint, Clip, ClipKind, Groove, GrooveStep, Marker, Note, PluginInstance,
    Route, SongMeta, SongState, TempoEvent, Track,
};
use crate::grooves::FULL_BP;
use crate::limits::{
    ASSET_CHUNK_SAMPLES, CANONICAL_SAMPLE_RATE_HZ, MAX_ASSET_SAMPLES, MAX_AUTOMATION_POINTS,
    MAX_BPM_MILLI, MAX_CHUNKS_PER_ASSET, MAX_CLIP_GAIN_DB, MAX_CLIPS, MAX_COLOR_RGB,
    MAX_GROOVE_AMOUNT_BP, MAX_GROOVE_STEP_OFFSET, MAX_GROOVE_STEPS, MAX_GROOVES, MAX_MARKERS,
    MAX_MIDI_VALUE, MAX_NAME_BYTES, MAX_NOTES, MAX_NOTES_PER_CLIP, MAX_PARAMS_PER_PLUGIN,
    MAX_PLUGINS_PER_TRACK, MAX_ROUTE_GAIN_DB, MAX_ROUTES, MAX_SONG_SAMPLES, MAX_SONG_TICKS,
    MAX_STRING_BYTES, MAX_TEMPO_EVENTS, MAX_TIME_SIG_NUM, MAX_TRACK_GAIN_DB, MAX_TRACKS,
    MIN_BPM_MILLI, MIN_CLIP_GAIN_DB, MIN_PAN, MIN_ROUTE_GAIN_DB, MIN_TIME_SIG_NUM,
    MIN_TRACK_GAIN_DB, PPQ, VALID_GROOVE_BASE_TICKS, VALID_TIME_SIG_DENS,
};
use crate::plugins::drum_pad;
use crate::types::{AssetHash, EntityId, Rank, TimelinePos, TrackKind};
use std::collections::BTreeMap;
use std::fmt;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ValidationError {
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
        field: &'static str,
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
    InvalidTimeSigDen {
        value: u8,
    },
    InvalidGrooveBase {
        value: u16,
    },
    NonCanonicalSampleRate {
        got: u32,
        expected: u32,
    },
    NonCanonicalPpq {
        got: u32,
        expected: u32,
    },
    InvalidChannels {
        got: u8,
    },
    ChunkCountMismatch {
        got: usize,
        expected: usize,
    },
    AssetHashKeyMismatch {
        key: AssetHash,
        asset_hash: AssetHash,
    },
    FadeSumExceedsClipLength {
        fade_sum: u64,
        length_samples: u64,
    },
    ClipExceedsAssetBounds {
        offset: u64,
        length: u64,
        asset_total: u64,
    },
    MissingMasterTrack {
        master_track_id: EntityId,
    },
    InvalidMasterTrack {
        track_id: EntityId,
        reason: &'static str,
    },
    DuplicateMasterTrack {
        track_id: EntityId,
    },
    InvalidClipTrack {
        clip_id: EntityId,
        track_id: EntityId,
    },
    MidiClipNotInTicks,
    InvalidNoteClip {
        note_id: EntityId,
        clip_id: EntityId,
    },
    MissingAudioAsset {
        clip_id: EntityId,
        asset_hash: AssetHash,
    },
    InvalidPadSample {
        plugin_id: EntityId,
        pad: u32,
        reason: &'static str,
    },
    InvalidRouteSource {
        route_id: EntityId,
        src_track_id: EntityId,
    },
    InvalidRouteTarget {
        entity_id: EntityId,
        dst_track_id: EntityId,
    },
    TableLimitExceeded {
        table: &'static str,
        count: usize,
        max: usize,
    },
}

impl fmt::Display for ValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for ValidationError {}

fn check_string(
    s: &str,
    field: &'static str,
    max: usize,
    allow_empty: bool,
) -> Result<(), ValidationError> {
    if !allow_empty && s.is_empty() {
        return Err(ValidationError::StringEmpty { field });
    }
    if s.len() > max {
        return Err(ValidationError::StringTooLong {
            field,
            len: s.len(),
            max,
        });
    }
    if s.as_bytes().contains(&0) {
        return Err(ValidationError::StringContainsNul { field });
    }
    Ok(())
}

fn check_f32_range(v: f32, field: &'static str, min: f32, max: f32) -> Result<(), ValidationError> {
    if !(min..=max).contains(&v) {
        return Err(ValidationError::OutOfRangeF32 {
            field,
            value_bits: v.to_bits(),
            min_bits: min.to_bits(),
            max_bits: max.to_bits(),
        });
    }
    Ok(())
}

fn check_u64_range(
    value: u64,
    field: &'static str,
    min: u64,
    max: u64,
) -> Result<(), ValidationError> {
    if !(min..=max).contains(&value) {
        return Err(ValidationError::OutOfRangeU64 {
            field,
            value,
            min,
            max,
        });
    }
    Ok(())
}

pub fn validate_song_meta(meta: &SongMeta) -> Result<(), ValidationError> {
    check_string(&meta.title, "song_meta.title", MAX_STRING_BYTES, true)?;
    if meta.sample_rate_hz != CANONICAL_SAMPLE_RATE_HZ {
        return Err(ValidationError::NonCanonicalSampleRate {
            got: meta.sample_rate_hz,
            expected: CANONICAL_SAMPLE_RATE_HZ,
        });
    }
    if meta.ppq != PPQ {
        return Err(ValidationError::NonCanonicalPpq {
            got: meta.ppq,
            expected: PPQ,
        });
    }
    if !(MIN_TIME_SIG_NUM..=MAX_TIME_SIG_NUM).contains(&meta.time_sig_num) {
        return Err(ValidationError::OutOfRangeU8 {
            field: "song_meta.time_sig_num",
            value: meta.time_sig_num,
            min: MIN_TIME_SIG_NUM,
            max: MAX_TIME_SIG_NUM,
        });
    }
    if !VALID_TIME_SIG_DENS.contains(&meta.time_sig_den) {
        return Err(ValidationError::InvalidTimeSigDen {
            value: meta.time_sig_den,
        });
    }
    check_u64_range(
        meta.groove_amount_bp.into(),
        "song_meta.groove_amount_bp",
        0,
        MAX_GROOVE_AMOUNT_BP.into(),
    )
}

pub fn validate_groove(groove: &Groove) -> Result<(), ValidationError> {
    check_string(&groove.name, "groove.name", MAX_NAME_BYTES, false)?;
    if !VALID_GROOVE_BASE_TICKS.contains(&groove.base_ticks) {
        return Err(ValidationError::InvalidGrooveBase {
            value: groove.base_ticks,
        });
    }
    validate_groove_steps(&groove.steps)?;
    for (field, value) in [
        ("groove.quantize_bp", groove.quantize_bp),
        ("groove.timing_bp", groove.timing_bp),
        ("groove.random_bp", groove.random_bp),
    ] {
        check_u64_range(value.into(), field, 0, FULL_BP.into())?;
    }
    check_signed("groove.velocity_bp", groove.velocity_bp, FULL_BP as i16)
}

fn check_signed(field: &'static str, value: i16, limit: i16) -> Result<(), ValidationError> {
    if !(-limit..=limit).contains(&value) {
        return Err(ValidationError::OutOfRangeI32 {
            field,
            value: value.into(),
            min: (-limit).into(),
            max: limit.into(),
        });
    }
    Ok(())
}

pub fn validate_groove_steps(steps: &[GrooveStep]) -> Result<(), ValidationError> {
    check_u64_range(
        steps.len() as u64,
        "groove.steps",
        1,
        MAX_GROOVE_STEPS as u64,
    )?;
    for step in steps {
        check_signed(
            "groove.steps.tick_offset",
            step.tick_offset,
            MAX_GROOVE_STEP_OFFSET,
        )?;
        check_signed(
            "groove.steps.velocity_delta",
            step.velocity_delta.into(),
            MAX_MIDI_VALUE.into(),
        )?;
    }
    Ok(())
}

pub fn validate_tempo_event(ev: &TempoEvent) -> Result<(), ValidationError> {
    if ev.tick > MAX_SONG_TICKS {
        return Err(ValidationError::OutOfRangeU64 {
            field: "tempo_event.tick",
            value: ev.tick,
            min: 0,
            max: MAX_SONG_TICKS,
        });
    }
    if !(MIN_BPM_MILLI..=MAX_BPM_MILLI).contains(&ev.bpm_milli) {
        return Err(ValidationError::OutOfRangeU32 {
            field: "tempo_event.bpm_milli",
            value: ev.bpm_milli,
            min: MIN_BPM_MILLI,
            max: MAX_BPM_MILLI,
        });
    }
    Ok(())
}

pub fn validate_marker(marker: &Marker) -> Result<(), ValidationError> {
    if marker.tick > MAX_SONG_TICKS {
        return Err(ValidationError::OutOfRangeU64 {
            field: "marker.tick",
            value: marker.tick,
            min: 0,
            max: MAX_SONG_TICKS,
        });
    }
    check_string(&marker.name, "marker.name", MAX_NAME_BYTES, false)?;
    if marker.color_rgb > MAX_COLOR_RGB {
        return Err(ValidationError::OutOfRangeU32 {
            field: "marker.color_rgb",
            value: marker.color_rgb,
            min: 0,
            max: MAX_COLOR_RGB,
        });
    }
    Ok(())
}

pub fn validate_track(track: &Track) -> Result<(), ValidationError> {
    check_string(&track.name, "track.name", MAX_NAME_BYTES, true)?;
    Rank::validate_str(track.rank.as_str()).map_err(|e| ValidationError::InvalidRank {
        field: "track.rank",
        reason: e.to_string(),
    })?;
    if track.color_rgb > MAX_COLOR_RGB {
        return Err(ValidationError::OutOfRangeU32 {
            field: "track.color_rgb",
            value: track.color_rgb,
            min: 0,
            max: MAX_COLOR_RGB,
        });
    }
    check_f32_range(
        track.gain_db.get(),
        "track.gain_db",
        MIN_TRACK_GAIN_DB,
        MAX_TRACK_GAIN_DB,
    )?;
    check_f32_range(
        track.pan.get(),
        "track.pan",
        MIN_PAN,
        crate::limits::MAX_PAN,
    )?;
    Ok(())
}

pub fn validate_audio_asset(asset: &AudioAsset) -> Result<(), ValidationError> {
    if asset.sample_rate_hz != CANONICAL_SAMPLE_RATE_HZ {
        return Err(ValidationError::NonCanonicalSampleRate {
            got: asset.sample_rate_hz,
            expected: CANONICAL_SAMPLE_RATE_HZ,
        });
    }
    if asset.channels != 1 && asset.channels != 2 {
        return Err(ValidationError::InvalidChannels {
            got: asset.channels,
        });
    }
    if asset.total_samples == 0 || asset.total_samples > MAX_ASSET_SAMPLES {
        return Err(ValidationError::OutOfRangeU64 {
            field: "audio_asset.total_samples",
            value: asset.total_samples,
            min: 1,
            max: MAX_ASSET_SAMPLES,
        });
    }
    let expected_chunks = asset.total_samples.div_ceil(u64::from(ASSET_CHUNK_SAMPLES)) as usize;
    if expected_chunks > MAX_CHUNKS_PER_ASSET || asset.chunk_hashes.len() != expected_chunks {
        return Err(ValidationError::ChunkCountMismatch {
            got: asset.chunk_hashes.len(),
            expected: expected_chunks,
        });
    }
    Ok(())
}

pub fn validate_clip(clip: &Clip) -> Result<(), ValidationError> {
    check_string(&clip.name, "clip.name", MAX_NAME_BYTES, true)?;
    match clip.start {
        TimelinePos::Ticks(t) if t > MAX_SONG_TICKS => {
            return Err(ValidationError::OutOfRangeU64 {
                field: "clip.start.ticks",
                value: t,
                min: 0,
                max: MAX_SONG_TICKS,
            });
        }
        TimelinePos::Samples(s) if s > MAX_SONG_SAMPLES => {
            return Err(ValidationError::OutOfRangeU64 {
                field: "clip.start.samples",
                value: s,
                min: 0,
                max: MAX_SONG_SAMPLES,
            });
        }
        _ => {}
    }
    match &clip.kind {
        ClipKind::Audio {
            asset_offset_samples,
            length_samples,
            gain_db,
            fade_in_samples,
            fade_out_samples,
            ..
        } => {
            if *length_samples == 0 || *length_samples > MAX_ASSET_SAMPLES {
                return Err(ValidationError::OutOfRangeU64 {
                    field: "clip.length_samples",
                    value: *length_samples,
                    min: 1,
                    max: MAX_ASSET_SAMPLES,
                });
            }
            if *asset_offset_samples > MAX_ASSET_SAMPLES {
                return Err(ValidationError::OutOfRangeU64 {
                    field: "clip.asset_offset_samples",
                    value: *asset_offset_samples,
                    min: 0,
                    max: MAX_ASSET_SAMPLES,
                });
            }
            check_f32_range(
                gain_db.get(),
                "clip.gain_db",
                MIN_CLIP_GAIN_DB,
                MAX_CLIP_GAIN_DB,
            )?;
            let fade_sum = u64::from(*fade_in_samples) + u64::from(*fade_out_samples);
            if fade_sum > *length_samples {
                return Err(ValidationError::FadeSumExceedsClipLength {
                    fade_sum,
                    length_samples: *length_samples,
                });
            }
        }
        ClipKind::Midi {
            length_ticks,
            offset_ticks,
        } => {
            if !matches!(clip.start, TimelinePos::Ticks(_)) {
                return Err(ValidationError::MidiClipNotInTicks);
            }
            check_u64_range(*length_ticks, "clip.length_ticks", 1, MAX_SONG_TICKS)?;
            check_u64_range(*offset_ticks, "clip.offset_ticks", 0, MAX_SONG_TICKS)?;
        }
    }
    Ok(())
}

pub fn validate_note(note: &Note) -> Result<(), ValidationError> {
    check_u64_range(note.start_tick.into(), "note.start_tick", 0, MAX_SONG_TICKS)?;
    check_u64_range(
        note.length_ticks.into(),
        "note.length_ticks",
        1,
        MAX_SONG_TICKS,
    )?;
    for (field, value, min) in [
        ("note.pitch", note.pitch, 0),
        ("note.velocity", note.velocity, 1),
    ] {
        if !(min..=MAX_MIDI_VALUE).contains(&value) {
            return Err(ValidationError::OutOfRangeU8 {
                field,
                value,
                min,
                max: MAX_MIDI_VALUE,
            });
        }
    }
    Ok(())
}

pub fn validate_plugin_instance(plugin: &PluginInstance) -> Result<(), ValidationError> {
    Rank::validate_str(plugin.slot_rank.as_str()).map_err(|e| ValidationError::InvalidRank {
        field: "plugin.slot_rank",
        reason: e.to_string(),
    })?;
    check_string(
        &plugin.plugin_uri,
        "plugin.plugin_uri",
        MAX_STRING_BYTES,
        false,
    )?;
    Ok(())
}

pub fn validate_automation_point(point: &AutomationPoint) -> Result<(), ValidationError> {
    if point.tick > MAX_SONG_TICKS {
        return Err(ValidationError::OutOfRangeU64 {
            field: "automation_point.tick",
            value: point.tick,
            min: 0,
            max: MAX_SONG_TICKS,
        });
    }
    Ok(())
}

pub fn validate_route(route: &Route) -> Result<(), ValidationError> {
    check_f32_range(
        route.gain_db.get(),
        "route.gain_db",
        MIN_ROUTE_GAIN_DB,
        MAX_ROUTE_GAIN_DB,
    )
}

/// Validates an entire `SongState` against ADR 0001 §2.5.A:
/// - Scalar/field invariants are checked on all entries.
/// - Cross-entity reference checks and `MAX_*` table caps are enforced on active (`!deleted`) entries.
pub fn validate_song(song: &SongState) -> Result<(), ValidationError> {
    validate_song_meta(&song.meta)?;

    // Audio assets (immutable G-Set).
    for (&key, asset) in &song.audio_assets {
        if key != asset.hash {
            return Err(ValidationError::AssetHashKeyMismatch {
                key,
                asset_hash: asset.hash,
            });
        }
        validate_audio_asset(asset)?;
    }

    // Tempo events.
    let mut active_tempo_events = 0usize;
    for ev in song.tempo_events.values() {
        validate_tempo_event(ev)?;
        if !ev.deleted {
            active_tempo_events += 1;
        }
    }
    if active_tempo_events > MAX_TEMPO_EVENTS {
        return Err(ValidationError::TableLimitExceeded {
            table: "tempo_events",
            count: active_tempo_events,
            max: MAX_TEMPO_EVENTS,
        });
    }

    // Arrangement markers.
    let mut active_markers = 0usize;
    for marker in song.markers.values() {
        validate_marker(marker)?;
        if !marker.deleted {
            active_markers += 1;
        }
    }
    if active_markers > MAX_MARKERS {
        return Err(ValidationError::TableLimitExceeded {
            table: "markers",
            count: active_markers,
            max: MAX_MARKERS,
        });
    }

    // Groove pool. A track may name a groove that is gone: it then plays straight.
    let mut active_grooves = 0usize;
    for groove in song.grooves.values() {
        validate_groove(groove)?;
        if !groove.deleted {
            active_grooves += 1;
        }
    }
    if active_grooves > MAX_GROOVES {
        return Err(ValidationError::TableLimitExceeded {
            table: "grooves",
            count: active_grooves,
            max: MAX_GROOVES,
        });
    }

    // Tracks + singleton Master invariant.
    let master_id = song.meta.master_track_id;
    let master = song
        .tracks
        .get(&master_id)
        .ok_or(ValidationError::MissingMasterTrack {
            master_track_id: master_id,
        })?;
    if master.deleted {
        return Err(ValidationError::InvalidMasterTrack {
            track_id: master_id,
            reason: "master track must not be deleted",
        });
    }
    if master.kind != TrackKind::Master {
        return Err(ValidationError::InvalidMasterTrack {
            track_id: master_id,
            reason: "master track must have TrackKind::Master",
        });
    }
    if master.output_track_id.is_some() {
        return Err(ValidationError::InvalidMasterTrack {
            track_id: master_id,
            reason: "master track output_track_id must be None",
        });
    }

    let mut active_tracks = 0usize;
    for (&track_id, track) in &song.tracks {
        validate_track(track)?;
        if track.kind == TrackKind::Master && track_id != master_id {
            return Err(ValidationError::DuplicateMasterTrack { track_id });
        }
        if !track.deleted {
            active_tracks += 1;
        }
    }
    if active_tracks > MAX_TRACKS {
        return Err(ValidationError::TableLimitExceeded {
            table: "tracks",
            count: active_tracks,
            max: MAX_TRACKS,
        });
    }

    // Active track output targets must reference active Bus | Master tracks.
    for (&track_id, track) in &song.tracks {
        if track.deleted {
            continue;
        }
        if let Some(dst_id) = track.output_track_id {
            let valid_dst = song.tracks.get(&dst_id).is_some_and(|dst| {
                !dst.deleted && matches!(dst.kind, TrackKind::Bus | TrackKind::Master)
            });
            if !valid_dst {
                return Err(ValidationError::InvalidRouteTarget {
                    entity_id: track_id,
                    dst_track_id: dst_id,
                });
            }
        }
    }

    // Clips.
    let mut active_clips = 0usize;
    for (&clip_id, clip) in &song.clips {
        validate_clip(clip)?;
        if clip.deleted {
            continue;
        }
        active_clips += 1;
        let track_kind = match clip.kind {
            ClipKind::Audio { .. } => TrackKind::Audio,
            ClipKind::Midi { .. } => TrackKind::Midi,
        };
        let valid_track = song
            .tracks
            .get(&clip.track_id)
            .is_some_and(|t| !t.deleted && t.kind == track_kind);
        if !valid_track {
            return Err(ValidationError::InvalidClipTrack {
                clip_id,
                track_id: clip.track_id,
            });
        }
        match &clip.kind {
            ClipKind::Audio {
                asset_hash,
                asset_offset_samples,
                length_samples,
                ..
            } => {
                let asset = song.audio_assets.get(asset_hash).ok_or(
                    ValidationError::MissingAudioAsset {
                        clip_id,
                        asset_hash: *asset_hash,
                    },
                )?;
                let end_ok = asset_offset_samples
                    .checked_add(*length_samples)
                    .is_some_and(|end| end <= asset.total_samples);
                if !end_ok {
                    return Err(ValidationError::ClipExceedsAssetBounds {
                        offset: *asset_offset_samples,
                        length: *length_samples,
                        asset_total: asset.total_samples,
                    });
                }
            }
            ClipKind::Midi { .. } => {}
        }
    }
    if active_clips > MAX_CLIPS {
        return Err(ValidationError::TableLimitExceeded {
            table: "clips",
            count: active_clips,
            max: MAX_CLIPS,
        });
    }

    // Notes. Those of a deleted clip are kept for undo and do not count.
    let mut active_notes = 0usize;
    let mut notes_per_clip: BTreeMap<EntityId, usize> = BTreeMap::new();
    for (&note_id, note) in &song.notes {
        validate_note(note)?;
        if note.deleted {
            continue;
        }
        let clip = song.clips.get(&note.clip_id);
        if clip.is_some_and(|c| c.deleted) {
            continue;
        }
        if !clip.is_some_and(|c| matches!(c.kind, ClipKind::Midi { .. })) {
            return Err(ValidationError::InvalidNoteClip {
                note_id,
                clip_id: note.clip_id,
            });
        }
        active_notes += 1;
        let count = notes_per_clip.entry(note.clip_id).or_insert(0);
        *count += 1;
        if *count > MAX_NOTES_PER_CLIP {
            return Err(ValidationError::TableLimitExceeded {
                table: "notes_per_clip",
                count: *count,
                max: MAX_NOTES_PER_CLIP,
            });
        }
    }
    if active_notes > MAX_NOTES {
        return Err(ValidationError::TableLimitExceeded {
            table: "notes",
            count: active_notes,
            max: MAX_NOTES,
        });
    }

    // Plugins & params per plugin.
    let mut plugins_per_track: BTreeMap<EntityId, usize> = BTreeMap::new();
    for plugin in song.plugins.values() {
        validate_plugin_instance(plugin)?;
        if !plugin.deleted {
            let count = plugins_per_track.entry(plugin.track_id).or_insert(0);
            *count += 1;
            if *count > MAX_PLUGINS_PER_TRACK {
                return Err(ValidationError::TableLimitExceeded {
                    table: "plugins_per_track",
                    count: *count,
                    max: MAX_PLUGINS_PER_TRACK,
                });
            }
        }
    }

    let mut params_per_plugin: BTreeMap<EntityId, usize> = BTreeMap::new();
    for &(plugin_id, _) in song.plugin_params.keys() {
        let count = params_per_plugin.entry(plugin_id).or_insert(0);
        *count += 1;
        if *count > MAX_PARAMS_PER_PLUGIN {
            return Err(ValidationError::TableLimitExceeded {
                table: "params_per_plugin",
                count: *count,
                max: MAX_PARAMS_PER_PLUGIN,
            });
        }
    }

    for (&(plugin_id, pad), hash) in &song.pad_samples {
        if pad as usize >= drum_pad::COUNT {
            return Err(ValidationError::InvalidPadSample {
                plugin_id,
                pad,
                reason: "there are 16 pads",
            });
        }
        if song.plugins.get(&plugin_id).is_none_or(|p| p.deleted) {
            continue;
        }
        let reason = match song.audio_assets.get(hash) {
            None => "the asset is missing",
            Some(a) if a.total_samples > MAX_PAD_SAMPLE_FRAMES => "longer than 4 seconds",
            Some(_) => continue,
        };
        return Err(ValidationError::InvalidPadSample {
            plugin_id,
            pad,
            reason,
        });
    }

    // Automation points.
    let mut active_auto = 0usize;
    for point in song.automation_points.values() {
        validate_automation_point(point)?;
        if !point.deleted {
            active_auto += 1;
        }
    }
    if active_auto > MAX_AUTOMATION_POINTS {
        return Err(ValidationError::TableLimitExceeded {
            table: "automation_points",
            count: active_auto,
            max: MAX_AUTOMATION_POINTS,
        });
    }

    // Routes.
    let mut active_routes = 0usize;
    for (&route_id, route) in &song.routes {
        validate_route(route)?;
        if route.deleted {
            continue;
        }
        active_routes += 1;
        if route.src_track_id == master_id
            || song
                .tracks
                .get(&route.src_track_id)
                .is_none_or(|t| t.deleted)
        {
            return Err(ValidationError::InvalidRouteSource {
                route_id,
                src_track_id: route.src_track_id,
            });
        }
        let valid_dst = song
            .tracks
            .get(&route.dst_track_id)
            .is_some_and(|t| !t.deleted && matches!(t.kind, TrackKind::Bus | TrackKind::Master));
        if !valid_dst {
            return Err(ValidationError::InvalidRouteTarget {
                entity_id: route_id,
                dst_track_id: route.dst_track_id,
            });
        }
    }
    if active_routes > MAX_ROUTES {
        return Err(ValidationError::TableLimitExceeded {
            table: "routes",
            count: active_routes,
            max: MAX_ROUTES,
        });
    }

    Ok(())
}
