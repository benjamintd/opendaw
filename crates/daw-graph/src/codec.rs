//! Zero-allocation flat little-endian binary codec for `CompiledGraph`
//! across `GraphTransferSAB` (`3 MB`, ADR 0003 §2.2.4, ADR 0009 §2.3).

use crate::compiled::{
    AutomationTargetKind, BuiltinPluginKind, CompiledAutomationLane, CompiledAutomationPoint,
    CompiledClip, CompiledGraph, CompiledNote, CompiledPadSample, CompiledPdcSlot, CompiledPlugin,
    CompiledPluginParam, CompiledRoute, CompiledSidechain, CompiledTrack, IndexRange,
    MAX_AUTOMATION_LANES, MAX_PAD_SAMPLES, MAX_PDC_SLOTS, MAX_TOTAL_COMPILED_PARAMS,
    MAX_TOTAL_PLUGINS,
};
use crate::diagnostics::PdcTapPoint;
use daw_model::drum_kit::MAX_PAD_SAMPLE_FRAMES;
use daw_model::limits::{
    MAX_AUTOMATION_POINTS, MAX_CLIPS, MAX_MIDI_VALUE, MAX_NOTES, MAX_ROUTES, MAX_TEMPO_SEGMENTS,
    MAX_TIME_SIG_NUM, MAX_TRACKS, MIN_TIME_SIG_NUM, VALID_TIME_SIG_DENS,
};
use daw_model::plugins::drum_pad;
use daw_model::{AssetHash, AutomationCurve, EntityId, TempoSegment, TrackKind};
use std::fmt;

const MAGIC: [u8; 4] = *b"DGRF";
const FORMAT_VERSION: u32 = 5;

const HEADER_BYTES: usize = 4 + 4 + 2 + 4 + 1 + 1 + (11 * 4); // 60 bytes
const TRACK_BYTES: usize = 16 + 8 + 8 + 8 + 4 + 4 + 4 + 4 + 2 + 2 + 2 + 2 + 2 + 1 + 1 + 1; // 69 bytes
const PDC_SLOT_BYTES: usize = 16 + 4 + 1; // 21 bytes
const CLIP_BYTES: usize = 16 + 32 + 8 + 8 + 8 + 4 + 4 + 4 + 4 + 2 + 1; // 91 bytes
const PLUGIN_BYTES: usize = 16 + 8 + 4 + 1 + 1 + 1 + 1 + 2 + 2 + 2 + 1 + 1 + 4 + 4; // 48 bytes
const PLUGIN_PARAM_BYTES: usize = 4 + 4; // 8 bytes
const ROUTE_BYTES: usize = 16 + 4 + 4 + 2 + 2 + 2 + 1 + 1; // 32 bytes
const AUTO_LANE_BYTES: usize = 16 + 8 + 4 + 2 + 1; // 31 bytes
const AUTO_POINT_BYTES: usize = 8 + 4 + 1; // 13 bytes
const TEMPO_SEG_BYTES: usize = 8 + 8 + 4; // 20 bytes
const NOTE_BYTES: usize = 4 + 4 + 1 + 1 + 1; // 11 bytes
const PAD_SAMPLE_BYTES: usize = 32 + 4 + 2 + 1 + 1; // 40 bytes

/// Errors returned by [`encode_graph_into`] and [`decode_graph_into`].
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum GraphCodecError {
    BufferTooSmall {
        required: usize,
        available: usize,
    },
    InvalidMagic,
    UnsupportedVersion(u32),
    UnexpectedEof,
    TrailingBytes,
    InvalidBool(u8),
    InvalidEnumTag {
        kind: &'static str,
        tag: u8,
    },
    NonFiniteFloat,
    InvalidTimeSignature {
        num: u8,
        den: u8,
    },
    CountExceedsLimit {
        table: &'static str,
        count: usize,
        max: usize,
    },
    InvalidIndex {
        field: &'static str,
        index: usize,
        len: usize,
    },
    InvalidRange {
        field: &'static str,
        start: u32,
        len: u32,
        table_len: usize,
    },
}

impl fmt::Display for GraphCodecError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for GraphCodecError {}

/// Returns the exact encoded byte length for `graph` in O(1) time.
pub const fn encoded_size(graph: &CompiledGraph) -> usize {
    HEADER_BYTES
        + (graph.track_len as usize) * TRACK_BYTES
        + (graph.pdc_slot_len as usize) * PDC_SLOT_BYTES
        + (graph.clip_len as usize) * CLIP_BYTES
        + (graph.plugin_len as usize) * PLUGIN_BYTES
        + (graph.plugin_param_len as usize) * PLUGIN_PARAM_BYTES
        + (graph.route_len as usize) * ROUTE_BYTES
        + (graph.automation_lane_len as usize) * AUTO_LANE_BYTES
        + (graph.automation_point_len as usize) * AUTO_POINT_BYTES
        + (graph.tempo_segment_len as usize) * TEMPO_SEG_BYTES
        + (graph.note_len as usize) * NOTE_BYTES
        + (graph.pad_sample_len as usize) * PAD_SAMPLE_BYTES
}

/// Maximum possible encoded size for a completely full `CompiledGraph`.
pub const MAX_ENCODED_GRAPH_BYTES: usize = HEADER_BYTES
    + MAX_TRACKS * TRACK_BYTES
    + MAX_PDC_SLOTS * PDC_SLOT_BYTES
    + MAX_CLIPS * CLIP_BYTES
    + MAX_TOTAL_PLUGINS * PLUGIN_BYTES
    + MAX_TOTAL_COMPILED_PARAMS * PLUGIN_PARAM_BYTES
    + MAX_ROUTES * ROUTE_BYTES
    + MAX_AUTOMATION_LANES * AUTO_LANE_BYTES
    + MAX_AUTOMATION_POINTS * AUTO_POINT_BYTES
    + MAX_TEMPO_SEGMENTS * TEMPO_SEG_BYTES
    + MAX_NOTES * NOTE_BYTES
    + MAX_PAD_SAMPLES * PAD_SAMPLE_BYTES;

struct Writer<'a> {
    buf: &'a mut [u8],
    pos: usize,
}

impl<'a> Writer<'a> {
    fn new(buf: &'a mut [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    #[inline]
    fn write_bytes(&mut self, src: &[u8]) {
        let end = self.pos + src.len();
        self.buf[self.pos..end].copy_from_slice(src);
        self.pos = end;
    }

    #[inline]
    fn write_u8(&mut self, v: u8) {
        self.buf[self.pos] = v;
        self.pos += 1;
    }

    #[inline]
    fn write_bool(&mut self, v: bool) {
        self.write_u8(u8::from(v));
    }

    #[inline]
    fn write_u16(&mut self, v: u16) {
        self.write_bytes(&v.to_le_bytes());
    }

    #[inline]
    fn write_opt_u16(&mut self, v: Option<u16>) {
        self.write_u16(v.unwrap_or(u16::MAX));
    }

    #[inline]
    fn write_opt_u8(&mut self, v: Option<u8>) {
        self.write_u8(v.unwrap_or(u8::MAX));
    }

    #[inline]
    fn write_u32(&mut self, v: u32) {
        self.write_bytes(&v.to_le_bytes());
    }

    #[inline]
    fn write_u64(&mut self, v: u64) {
        self.write_bytes(&v.to_le_bytes());
    }

    #[inline]
    fn write_f32(&mut self, v: f32) -> Result<(), GraphCodecError> {
        if !v.is_finite() {
            return Err(GraphCodecError::NonFiniteFloat);
        }
        let canonical = if v == 0.0 { 0.0 } else { v };
        self.write_bytes(&canonical.to_le_bytes());
        Ok(())
    }

    #[inline]
    fn write_range(&mut self, r: IndexRange) {
        self.write_u32(r.start);
        self.write_u32(r.len);
    }
}

struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    #[inline]
    fn read_exact<const N: usize>(&mut self) -> Result<[u8; N], GraphCodecError> {
        let end = self
            .pos
            .checked_add(N)
            .ok_or(GraphCodecError::UnexpectedEof)?;
        if end > self.buf.len() {
            return Err(GraphCodecError::UnexpectedEof);
        }
        let mut out = [0u8; N];
        out.copy_from_slice(&self.buf[self.pos..end]);
        self.pos = end;
        Ok(out)
    }

    #[inline]
    fn read_u8(&mut self) -> Result<u8, GraphCodecError> {
        Ok(self.read_exact::<1>()?[0])
    }

    #[inline]
    fn read_bool(&mut self) -> Result<bool, GraphCodecError> {
        match self.read_u8()? {
            0 => Ok(false),
            1 => Ok(true),
            other => Err(GraphCodecError::InvalidBool(other)),
        }
    }

    #[inline]
    fn read_u16(&mut self) -> Result<u16, GraphCodecError> {
        Ok(u16::from_le_bytes(self.read_exact::<2>()?))
    }

    #[inline]
    fn read_opt_u16(&mut self) -> Result<Option<u16>, GraphCodecError> {
        let raw = self.read_u16()?;
        Ok(if raw == u16::MAX { None } else { Some(raw) })
    }

    #[inline]
    fn read_opt_u8(&mut self) -> Result<Option<u8>, GraphCodecError> {
        let raw = self.read_u8()?;
        Ok(if raw == u8::MAX { None } else { Some(raw) })
    }

    #[inline]
    fn read_u32(&mut self) -> Result<u32, GraphCodecError> {
        Ok(u32::from_le_bytes(self.read_exact::<4>()?))
    }

    #[inline]
    fn read_u64(&mut self) -> Result<u64, GraphCodecError> {
        Ok(u64::from_le_bytes(self.read_exact::<8>()?))
    }

    #[inline]
    fn read_f32(&mut self) -> Result<f32, GraphCodecError> {
        let v = f32::from_le_bytes(self.read_exact::<4>()?);
        if !v.is_finite() {
            return Err(GraphCodecError::NonFiniteFloat);
        }
        Ok(if v == 0.0 { 0.0 } else { v })
    }

    #[inline]
    fn read_range(&mut self) -> Result<IndexRange, GraphCodecError> {
        let start = self.read_u32()?;
        let len = self.read_u32()?;
        Ok(IndexRange { start, len })
    }
}

fn check_range(
    field: &'static str,
    range: IndexRange,
    table_len: usize,
) -> Result<(), GraphCodecError> {
    let end = (range.start as usize).checked_add(range.len as usize);
    match end {
        Some(e) if e <= table_len => Ok(()),
        _ => Err(GraphCodecError::InvalidRange {
            field,
            start: range.start,
            len: range.len,
            table_len,
        }),
    }
}

fn check_opt_idx(field: &'static str, idx: Option<u16>, len: usize) -> Result<(), GraphCodecError> {
    if let Some(i) = idx
        && (i as usize) >= len
    {
        return Err(GraphCodecError::InvalidIndex {
            field,
            index: i as usize,
            len,
        });
    }
    Ok(())
}

/// Encodes `graph` into `buf` with zero heap allocations.
/// Returns the exact number of bytes written.
pub fn encode_graph_into(graph: &CompiledGraph, buf: &mut [u8]) -> Result<usize, GraphCodecError> {
    let required = encoded_size(graph);
    if buf.len() < required {
        return Err(GraphCodecError::BufferTooSmall {
            required,
            available: buf.len(),
        });
    }

    let mut w = Writer::new(buf);
    w.write_bytes(&MAGIC);
    w.write_u32(FORMAT_VERSION);
    w.write_u16(graph.master_track_idx);
    w.write_u32(graph.pdc_master_latency);
    w.write_u8(graph.time_sig_num);
    w.write_u8(graph.time_sig_den);

    w.write_u32(u32::from(graph.track_len));
    w.write_u32(u32::from(graph.pdc_slot_len));
    w.write_u32(graph.clip_len);
    w.write_u32(graph.plugin_len);
    w.write_u32(graph.plugin_param_len);
    w.write_u32(graph.route_len);
    w.write_u32(graph.automation_lane_len);
    w.write_u32(graph.automation_point_len);
    w.write_u32(u32::from(graph.tempo_segment_len));
    w.write_u32(graph.note_len);
    w.write_u32(graph.pad_sample_len);

    for t in graph.tracks() {
        w.write_bytes(t.track_id.as_bytes());
        w.write_range(t.clip_range);
        w.write_range(t.plugin_range);
        w.write_range(t.send_range);
        w.write_f32(t.gain_db)?;
        w.write_f32(t.pan)?;
        w.write_u32(t.output_pdc_delay);
        w.write_u32(t.cumulative_latency_samples);
        w.write_opt_u16(t.output_track_idx);
        w.write_opt_u16(t.output_pdc_slot);
        w.write_opt_u16(t.post_fader_pdc_slot);
        w.write_opt_u16(t.pre_fader_pdc_slot);
        w.write_u16(t.rank_order);
        w.write_u8(t.kind as u8);
        w.write_bool(t.audible);
        w.write_u8(t.midi_fx_mask);
    }

    for slot in graph.pdc_slots() {
        w.write_bytes(slot.track_id.as_bytes());
        w.write_u32(slot.max_delay_samples);
        w.write_u8(slot.tap_point as u8);
    }

    for c in graph.clips() {
        w.write_bytes(c.clip_id.as_bytes());
        w.write_bytes(c.asset_hash.as_bytes());
        w.write_u64(c.start_sample);
        w.write_u64(c.end_sample);
        w.write_u64(c.asset_offset_samples);
        w.write_f32(c.gain_db)?;
        w.write_u32(c.fade_in_samples);
        w.write_u32(c.fade_out_samples);
        w.write_u32(c.voice_priority_rank);
        w.write_u16(c.track_idx);
        w.write_u8(c.channels);
    }

    for p in graph.plugins() {
        w.write_bytes(p.plugin_id.as_bytes());
        w.write_range(p.param_range);
        w.write_u32(p.latency_samples);
        w.write_opt_u8(p.pool_slot);
        w.write_u8(p.builtin_kind as u8);
        w.write_bool(p.bypass);
        w.write_bool(p.effective_bypass);
        let sc = p.sidechain;
        w.write_opt_u16(sc.src_track_idx);
        w.write_opt_u16(sc.key_pdc_slot);
        w.write_opt_u16(sc.input_pdc_slot);
        w.write_bool(sc.pre_fader);
        w.write_bool(sc.src_muted);
        w.write_u32(sc.key_pdc_delay);
        w.write_u32(sc.input_pdc_delay);
    }

    for pp in graph.plugin_params() {
        w.write_u32(pp.param_id);
        w.write_f32(pp.value)?;
    }

    for r in graph.routes() {
        w.write_bytes(r.route_id.as_bytes());
        w.write_f32(r.gain_db)?;
        w.write_u32(r.pdc_delay);
        w.write_opt_u16(r.pdc_slot);
        w.write_u16(r.src_track_idx);
        w.write_u16(r.dst_track_idx);
        w.write_bool(r.pre_fader);
        w.write_bool(r.audible);
    }

    for lane in graph.automation_lanes() {
        w.write_bytes(lane.entity_id.as_bytes());
        w.write_range(lane.point_range);
        w.write_u32(lane.param_id);
        w.write_u16(lane.target_idx);
        w.write_u8(lane.kind as u8);
    }

    for pt in graph.automation_points() {
        w.write_u64(pt.sample_frame);
        w.write_f32(pt.value)?;
        w.write_u8(pt.curve as u8);
    }

    for seg in graph.tempo_segments() {
        w.write_u64(seg.start_tick);
        w.write_u64(seg.start_sample);
        w.write_u32(seg.bpm_milli);
    }

    for note in graph.notes() {
        w.write_u32(note.start_sample);
        w.write_u32(note.length_samples);
        w.write_u8(note.track_idx);
        w.write_u8(note.pitch);
        w.write_u8(note.velocity);
    }

    for s in graph.pad_samples() {
        w.write_bytes(s.asset_hash.as_bytes());
        w.write_u32(s.frames);
        w.write_u16(s.plugin_idx);
        w.write_u8(s.pad);
        w.write_u8(s.channels);
    }

    debug_assert_eq!(w.pos, required);
    Ok(w.pos)
}

/// Decodes a binary `CompiledGraph` snapshot directly into `out` with **zero heap allocations**.
///
/// On error, `out` is left safely reset (`*_len == 0`) so callers never observe a partially-decoded graph.
pub fn decode_graph_into(bytes: &[u8], out: &mut CompiledGraph) -> Result<(), GraphCodecError> {
    out.reset_in_place();
    let res = decode_graph_inner(bytes, out);
    if res.is_err() {
        out.reset_in_place();
    }
    res
}

fn decode_graph_inner(bytes: &[u8], out: &mut CompiledGraph) -> Result<(), GraphCodecError> {
    let mut r = Reader::new(bytes);

    let magic = r.read_exact::<4>()?;
    if magic != MAGIC {
        return Err(GraphCodecError::InvalidMagic);
    }
    let version = r.read_u32()?;
    if version != FORMAT_VERSION {
        return Err(GraphCodecError::UnsupportedVersion(version));
    }

    let master_track_idx = r.read_u16()?;
    let pdc_master_latency = r.read_u32()?;
    let time_sig_num = r.read_u8()?;
    let time_sig_den = r.read_u8()?;
    if !(MIN_TIME_SIG_NUM..=MAX_TIME_SIG_NUM).contains(&time_sig_num)
        || !VALID_TIME_SIG_DENS.contains(&time_sig_den)
    {
        return Err(GraphCodecError::InvalidTimeSignature {
            num: time_sig_num,
            den: time_sig_den,
        });
    }

    let track_len = r.read_u32()? as usize;
    let pdc_slot_len = r.read_u32()? as usize;
    let clip_len = r.read_u32()? as usize;
    let plugin_len = r.read_u32()? as usize;
    let plugin_param_len = r.read_u32()? as usize;
    let route_len = r.read_u32()? as usize;
    let automation_lane_len = r.read_u32()? as usize;
    let automation_point_len = r.read_u32()? as usize;
    let tempo_segment_len = r.read_u32()? as usize;
    let note_len = r.read_u32()? as usize;
    let pad_sample_len = r.read_u32()? as usize;

    check_count("tracks", track_len, MAX_TRACKS)?;
    check_count("pdc_slots", pdc_slot_len, MAX_PDC_SLOTS)?;
    check_count("clips", clip_len, MAX_CLIPS)?;
    check_count("plugins", plugin_len, MAX_TOTAL_PLUGINS)?;
    check_count("plugin_params", plugin_param_len, MAX_TOTAL_COMPILED_PARAMS)?;
    check_count("routes", route_len, MAX_ROUTES)?;
    check_count(
        "automation_lanes",
        automation_lane_len,
        MAX_AUTOMATION_LANES,
    )?;
    check_count(
        "automation_points",
        automation_point_len,
        MAX_AUTOMATION_POINTS,
    )?;
    check_count("tempo_segments", tempo_segment_len, MAX_TEMPO_SEGMENTS)?;
    check_count("notes", note_len, MAX_NOTES)?;
    check_count("pad_samples", pad_sample_len, MAX_PAD_SAMPLES)?;

    if track_len > 0 && (master_track_idx as usize) >= track_len {
        return Err(GraphCodecError::InvalidIndex {
            field: "master_track_idx",
            index: master_track_idx as usize,
            len: track_len,
        });
    }

    let expected_len = HEADER_BYTES
        + track_len * TRACK_BYTES
        + pdc_slot_len * PDC_SLOT_BYTES
        + clip_len * CLIP_BYTES
        + plugin_len * PLUGIN_BYTES
        + plugin_param_len * PLUGIN_PARAM_BYTES
        + route_len * ROUTE_BYTES
        + automation_lane_len * AUTO_LANE_BYTES
        + automation_point_len * AUTO_POINT_BYTES
        + tempo_segment_len * TEMPO_SEG_BYTES
        + note_len * NOTE_BYTES
        + pad_sample_len * PAD_SAMPLE_BYTES;
    if bytes.len() < expected_len {
        return Err(GraphCodecError::UnexpectedEof);
    }
    if bytes.len() > expected_len {
        return Err(GraphCodecError::TrailingBytes);
    }

    for i in 0..track_len {
        let track_id = EntityId::from_bytes(r.read_exact::<16>()?);
        let clip_range = r.read_range()?;
        let plugin_range = r.read_range()?;
        let send_range = r.read_range()?;
        let gain_db = r.read_f32()?;
        let pan = r.read_f32()?;
        let output_pdc_delay = r.read_u32()?;
        let cumulative_latency_samples = r.read_u32()?;
        let output_track_idx = r.read_opt_u16()?;
        let output_pdc_slot = r.read_opt_u16()?;
        let post_fader_pdc_slot = r.read_opt_u16()?;
        let pre_fader_pdc_slot = r.read_opt_u16()?;
        let rank_order = r.read_u16()?;
        let kind_tag = r.read_u8()?;
        let kind = TrackKind::from_u8(kind_tag).ok_or(GraphCodecError::InvalidEnumTag {
            kind: "TrackKind",
            tag: kind_tag,
        })?;
        let audible = r.read_bool()?;
        let midi_fx_mask = r.read_u8()?;

        check_range("track.clip_range", clip_range, clip_len)?;
        check_range("track.plugin_range", plugin_range, plugin_len)?;
        check_range("track.send_range", send_range, route_len)?;
        check_opt_idx("track.output_track_idx", output_track_idx, track_len)?;
        check_opt_idx("track.output_pdc_slot", output_pdc_slot, pdc_slot_len)?;
        check_opt_idx(
            "track.post_fader_pdc_slot",
            post_fader_pdc_slot,
            pdc_slot_len,
        )?;
        check_opt_idx("track.pre_fader_pdc_slot", pre_fader_pdc_slot, pdc_slot_len)?;

        out.tracks[i] = CompiledTrack {
            track_id,
            clip_range,
            plugin_range,
            send_range,
            gain_db,
            pan,
            output_pdc_delay,
            cumulative_latency_samples,
            output_track_idx,
            output_pdc_slot,
            post_fader_pdc_slot,
            pre_fader_pdc_slot,
            rank_order,
            kind,
            audible,
            midi_fx_mask,
        };
    }

    for i in 0..pdc_slot_len {
        let track_id = EntityId::from_bytes(r.read_exact::<16>()?);
        let max_delay_samples = r.read_u32()?;
        let tap_tag = r.read_u8()?;
        let tap_point = PdcTapPoint::from_u8(tap_tag).ok_or(GraphCodecError::InvalidEnumTag {
            kind: "PdcTapPoint",
            tag: tap_tag,
        })?;
        out.pdc_slots[i] = CompiledPdcSlot {
            track_id,
            max_delay_samples,
            tap_point,
        };
    }

    for i in 0..clip_len {
        let clip_id = EntityId::from_bytes(r.read_exact::<16>()?);
        let asset_hash = AssetHash::from_bytes(r.read_exact::<32>()?);
        let start_sample = r.read_u64()?;
        let end_sample = r.read_u64()?;
        let asset_offset_samples = r.read_u64()?;
        let gain_db = r.read_f32()?;
        let fade_in_samples = r.read_u32()?;
        let fade_out_samples = r.read_u32()?;
        let voice_priority_rank = r.read_u32()?;
        let track_idx = r.read_u16()?;
        let channels = r.read_u8()?;
        if (track_idx as usize) >= track_len {
            return Err(GraphCodecError::InvalidIndex {
                field: "clip.track_idx",
                index: track_idx as usize,
                len: track_len,
            });
        }
        out.clips[i] = CompiledClip {
            clip_id,
            asset_hash,
            start_sample,
            end_sample,
            asset_offset_samples,
            gain_db,
            fade_in_samples,
            fade_out_samples,
            voice_priority_rank,
            track_idx,
            channels,
        };
    }

    for i in 0..plugin_len {
        let plugin_id = EntityId::from_bytes(r.read_exact::<16>()?);
        let param_range = r.read_range()?;
        let latency_samples = r.read_u32()?;
        let pool_slot = r.read_opt_u8()?;
        let kind_tag = r.read_u8()?;
        let builtin_kind =
            BuiltinPluginKind::from_u8(kind_tag).ok_or(GraphCodecError::InvalidEnumTag {
                kind: "BuiltinPluginKind",
                tag: kind_tag,
            })?;
        let bypass = r.read_bool()?;
        let effective_bypass = r.read_bool()?;

        let sidechain = CompiledSidechain {
            src_track_idx: r.read_opt_u16()?,
            key_pdc_slot: r.read_opt_u16()?,
            input_pdc_slot: r.read_opt_u16()?,
            pre_fader: r.read_bool()?,
            src_muted: r.read_bool()?,
            key_pdc_delay: r.read_u32()?,
            input_pdc_delay: r.read_u32()?,
        };

        check_range("plugin.param_range", param_range, plugin_param_len)?;
        check_opt_idx(
            "plugin.sidechain.src_track_idx",
            sidechain.src_track_idx,
            track_len,
        )?;
        check_opt_idx(
            "plugin.sidechain.key_pdc_slot",
            sidechain.key_pdc_slot,
            pdc_slot_len,
        )?;
        check_opt_idx(
            "plugin.sidechain.input_pdc_slot",
            sidechain.input_pdc_slot,
            pdc_slot_len,
        )?;

        out.plugins[i] = CompiledPlugin {
            plugin_id,
            param_range,
            latency_samples,
            pool_slot,
            builtin_kind,
            bypass,
            effective_bypass,
            sidechain,
        };
    }

    for track in &out.tracks[..track_len] {
        let slots = track.plugin_range.as_range();
        for bit in (0..u8::BITS as usize).filter(|bit| track.midi_fx_mask & (1 << bit) != 0) {
            let is_midi_effect = out.plugins[..plugin_len]
                .get(slots.start + bit)
                .is_some_and(|p| p.builtin_kind.is_midi_effect() && !p.effective_bypass);
            if bit >= slots.len() || !is_midi_effect {
                return Err(GraphCodecError::InvalidIndex {
                    field: "track.midi_fx_mask",
                    index: bit,
                    len: slots.len(),
                });
            }
        }
    }

    for i in 0..plugin_param_len {
        let param_id = r.read_u32()?;
        let value = r.read_f32()?;
        out.plugin_params[i] = CompiledPluginParam { param_id, value };
    }

    for i in 0..route_len {
        let route_id = EntityId::from_bytes(r.read_exact::<16>()?);
        let gain_db = r.read_f32()?;
        let pdc_delay = r.read_u32()?;
        let pdc_slot = r.read_opt_u16()?;
        let src_track_idx = r.read_u16()?;
        let dst_track_idx = r.read_u16()?;
        let pre_fader = r.read_bool()?;
        let audible = r.read_bool()?;

        if (src_track_idx as usize) >= track_len {
            return Err(GraphCodecError::InvalidIndex {
                field: "route.src_track_idx",
                index: src_track_idx as usize,
                len: track_len,
            });
        }
        if (dst_track_idx as usize) >= track_len {
            return Err(GraphCodecError::InvalidIndex {
                field: "route.dst_track_idx",
                index: dst_track_idx as usize,
                len: track_len,
            });
        }
        check_opt_idx("route.pdc_slot", pdc_slot, pdc_slot_len)?;

        out.routes[i] = CompiledRoute {
            route_id,
            gain_db,
            pdc_delay,
            pdc_slot,
            src_track_idx,
            dst_track_idx,
            pre_fader,
            audible,
        };
    }

    for i in 0..automation_lane_len {
        let entity_id = EntityId::from_bytes(r.read_exact::<16>()?);
        let point_range = r.read_range()?;
        let param_id = r.read_u32()?;
        let target_idx = r.read_u16()?;
        let kind_tag = r.read_u8()?;
        let kind =
            AutomationTargetKind::from_u8(kind_tag).ok_or(GraphCodecError::InvalidEnumTag {
                kind: "AutomationTargetKind",
                tag: kind_tag,
            })?;

        check_range(
            "automation_lane.point_range",
            point_range,
            automation_point_len,
        )?;
        let target_table_len = match kind {
            AutomationTargetKind::TrackGain | AutomationTargetKind::TrackPan => track_len,
            AutomationTargetKind::PluginParam => plugin_len,
            AutomationTargetKind::RouteGain => route_len,
        };
        if (target_idx as usize) >= target_table_len {
            return Err(GraphCodecError::InvalidIndex {
                field: "automation_lane.target_idx",
                index: target_idx as usize,
                len: target_table_len,
            });
        }

        out.automation_lanes[i] = CompiledAutomationLane {
            entity_id,
            point_range,
            param_id,
            target_idx,
            kind,
        };
    }

    for i in 0..automation_point_len {
        let sample_frame = r.read_u64()?;
        let value = r.read_f32()?;
        let curve_tag = r.read_u8()?;
        let curve = AutomationCurve::from_u8(curve_tag).ok_or(GraphCodecError::InvalidEnumTag {
            kind: "AutomationCurve",
            tag: curve_tag,
        })?;
        out.automation_points[i] = CompiledAutomationPoint {
            sample_frame,
            value,
            curve,
        };
    }

    for i in 0..tempo_segment_len {
        let start_tick = r.read_u64()?;
        let start_sample = r.read_u64()?;
        let bpm_milli = r.read_u32()?;
        out.tempo_segments[i] = TempoSegment {
            start_tick,
            start_sample,
            bpm_milli,
        };
    }

    let mut last_start = 0;
    for i in 0..note_len {
        let note = CompiledNote {
            start_sample: r.read_u32()?,
            length_samples: r.read_u32()?,
            track_idx: r.read_u8()?,
            pitch: r.read_u8()?,
            velocity: r.read_u8()?,
        };
        if (note.track_idx as usize) >= track_len {
            return Err(GraphCodecError::InvalidIndex {
                field: "note.track_idx",
                index: note.track_idx as usize,
                len: track_len,
            });
        }
        let data = note.pitch.max(note.velocity);
        if data > MAX_MIDI_VALUE {
            return Err(GraphCodecError::InvalidIndex {
                field: "note.pitch_or_velocity",
                index: data as usize,
                len: MAX_MIDI_VALUE as usize + 1,
            });
        }
        // The engine finds notes by binary search.
        if note.start_sample < last_start {
            return Err(GraphCodecError::InvalidRange {
                field: "note.start_sample",
                start: note.start_sample,
                len: note.length_samples,
                table_len: note_len,
            });
        }
        last_start = note.start_sample;
        out.notes[i] = note;
    }

    for i in 0..pad_sample_len {
        let sample = CompiledPadSample {
            asset_hash: AssetHash::from_bytes(r.read_exact::<32>()?),
            frames: r.read_u32()?,
            plugin_idx: r.read_u16()?,
            pad: r.read_u8()?,
            channels: r.read_u8()?,
        };
        for (field, index, len) in [
            (
                "pad_sample.plugin_idx",
                sample.plugin_idx as usize,
                plugin_len,
            ),
            ("pad_sample.pad", sample.pad as usize, drum_pad::COUNT),
            (
                "pad_sample.frames",
                (sample.frames as usize).wrapping_sub(1),
                MAX_PAD_SAMPLE_FRAMES as usize,
            ),
            (
                "pad_sample.channels",
                (sample.channels as usize).wrapping_sub(1),
                2,
            ),
        ] {
            if index >= len {
                return Err(GraphCodecError::InvalidIndex { field, index, len });
            }
        }
        out.pad_samples[i] = sample;
    }

    debug_assert_eq!(r.pos, bytes.len());

    out.master_track_idx = master_track_idx;
    out.pdc_master_latency = pdc_master_latency;
    out.time_sig_num = time_sig_num;
    out.time_sig_den = time_sig_den;
    out.track_len = track_len as u16;
    out.pdc_slot_len = pdc_slot_len as u16;
    out.clip_len = clip_len as u32;
    out.plugin_len = plugin_len as u32;
    out.plugin_param_len = plugin_param_len as u32;
    out.route_len = route_len as u32;
    out.automation_lane_len = automation_lane_len as u32;
    out.automation_point_len = automation_point_len as u32;
    out.tempo_segment_len = tempo_segment_len as u16;
    out.note_len = note_len as u32;
    out.pad_sample_len = pad_sample_len as u32;

    Ok(())
}

fn check_count(table: &'static str, count: usize, max: usize) -> Result<(), GraphCodecError> {
    if count > max {
        return Err(GraphCodecError::CountExceedsLimit { table, count, max });
    }
    Ok(())
}
