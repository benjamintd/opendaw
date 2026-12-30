//! Zero-`Vec`, fixed-capacity POD `CompiledGraph` for lock-free double-buffered
//! real-time audio execution (ADR 0003 §2.5 & §3).

use crate::diagnostics::PdcTapPoint;
use daw_model::limits::{
    MAX_AUTOMATION_POINTS, MAX_CLIPS, MAX_DRUM_INSTANCES, MAX_NOTES, MAX_PLUGINS_PER_TRACK,
    MAX_ROUTES, MAX_TEMPO_SEGMENTS, MAX_TRACKS,
};
use daw_model::plugins::drum_pad;
use daw_model::{AssetHash, AutomationCurve, EntityId, TempoSegment, TrackKind};
use std::mem::MaybeUninit;
use std::ops::Range;
use std::ptr;

/// Maximum total compiled plugin instances across all tracks (`64 * 8 = 512`).
pub const MAX_TOTAL_PLUGINS: usize = MAX_TRACKS * MAX_PLUGINS_PER_TRACK;

/// Maximum total compiled plugin parameters across all plugins (`16_384`).
/// Covers all built-in plugins (`512 * 9 = 4_608`) plus custom/extended params while
/// keeping `size_of::<CompiledGraph>() <= 2.3 MB` and encoded binary `<= 3 MB`.
pub const MAX_TOTAL_COMPILED_PARAMS: usize = 16_384;

/// Maximum distinct compiled automation lanes (`4_096`).
pub const MAX_AUTOMATION_LANES: usize = 4_096;

/// Maximum multi-tap PDC delay-line pool slots (`64`, ADR 0003 §2.5.2 & §3).
pub const MAX_PDC_SLOTS: usize = 64;

/// Maximum samples on the pads of all playing drum machines.
pub const MAX_PAD_SAMPLES: usize = MAX_DRUM_INSTANCES * drum_pad::COUNT;

/// Dense half-open slice range `[start .. start + len)` into a `CompiledGraph` table.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct IndexRange {
    pub start: u32,
    pub len: u32,
}

impl IndexRange {
    pub const EMPTY: Self = Self { start: 0, len: 0 };

    #[inline]
    pub const fn new(start: u32, len: u32) -> Self {
        Self { start, len }
    }

    #[inline]
    pub const fn is_empty(self) -> bool {
        self.len == 0
    }

    #[inline]
    pub const fn as_range(self) -> Range<usize> {
        let start = self.start as usize;
        let end = start + (self.len as usize);
        start..end
    }
}

/// Resolved plugin implementation kind for `daw-dsp`.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum BuiltinPluginKind {
    /// Unknown/unavailable URI — executed as 0-latency transparent bypass.
    #[default]
    Unavailable = 0,
    /// `daw://builtin/eq4`
    Eq4 = 1,
    /// `daw://builtin/comp`
    Comp = 2,
    /// `daw://builtin/delay` (consumes 1 slot from `MAX_DELAY_INSTANCES = 16`)
    Delay = 3,
    /// `daw://builtin/reverb` (consumes 1 slot from `MAX_REVERB_INSTANCES = 16`)
    Reverb = 4,
    /// Feature-gated test plugin `daw://test/fixed_latency_64` (`latency_samples = 64`, 0 params).
    #[cfg(feature = "test-plugins")]
    TestFixedLatency64 = 5,
    /// `daw://builtin/synth` (consumes 1 slot from `MAX_SYNTH_INSTANCES`)
    Synth = 6,
    /// `daw://builtin/drums` (consumes 1 slot from `MAX_DRUM_INSTANCES`)
    Drums = 7,
    /// `daw://builtin/limiter` (64 samples of latency, 1 slot from `MAX_LIMITER_INSTANCES`)
    Limiter = 8,
    /// `daw://builtin/gate`
    Gate = 9,
    /// `daw://builtin/drive`
    Drive = 10,
    /// `daw://builtin/mod` (consumes 1 slot from `MAX_MOD_INSTANCES`)
    Mod = 11,
    /// `daw://builtin/utility`
    Utility = 12,
    /// `daw://builtin/sampler` (consumes 1 slot from `MAX_SAMPLER_INSTANCES`)
    Sampler = 13,
    /// `daw://builtin/filter`
    Filter = 14,
    /// `daw://builtin/tape` (consumes 1 slot from `MAX_TAPE_INSTANCES`)
    Tape = 15,
    /// `daw://builtin/spectrum` (zero-latency, zero-pool pass-through analyzer)
    Spectrum = 16,
    /// `daw://builtin/arp` (consumes 1 slot from `MAX_MIDI_FX_INSTANCES`)
    Arp = 17,
    /// `daw://builtin/chord` (as `Arp`)
    Chord = 18,
    /// `daw://builtin/scale` (as `Arp`)
    Scale = 19,
    /// `daw://builtin/velocity` (as `Arp`)
    Velocity = 20,
    /// `daw://builtin/note_length` (as `Arp`)
    NoteLength = 21,
}

impl BuiltinPluginKind {
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Unavailable),
            1 => Some(Self::Eq4),
            2 => Some(Self::Comp),
            3 => Some(Self::Delay),
            4 => Some(Self::Reverb),
            #[cfg(feature = "test-plugins")]
            5 => Some(Self::TestFixedLatency64),
            6 => Some(Self::Synth),
            7 => Some(Self::Drums),
            8 => Some(Self::Limiter),
            9 => Some(Self::Gate),
            10 => Some(Self::Drive),
            11 => Some(Self::Mod),
            12 => Some(Self::Utility),
            13 => Some(Self::Sampler),
            14 => Some(Self::Filter),
            15 => Some(Self::Tape),
            16 => Some(Self::Spectrum),
            17 => Some(Self::Arp),
            18 => Some(Self::Chord),
            19 => Some(Self::Scale),
            20 => Some(Self::Velocity),
            21 => Some(Self::NoteLength),
            _ => None,
        }
    }

    /// Whether this plugin plays notes instead of processing its input.
    pub const fn is_instrument(self) -> bool {
        matches!(self, Self::Synth | Self::Drums | Self::Sampler)
    }

    /// Whether this plugin changes notes ahead of the instrument, and never touches audio.
    pub const fn is_midi_effect(self) -> bool {
        matches!(
            self,
            Self::Arp | Self::Chord | Self::Scale | Self::Velocity | Self::NoteLength
        )
    }
}

/// Discriminant for `CompiledAutomationLane` target kind.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[repr(u8)]
pub enum AutomationTargetKind {
    #[default]
    TrackGain = 0,
    TrackPan = 1,
    PluginParam = 2,
    RouteGain = 3,
}

impl AutomationTargetKind {
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::TrackGain),
            1 => Some(Self::TrackPan),
            2 => Some(Self::PluginParam),
            3 => Some(Self::RouteGain),
            _ => None,
        }
    }
}

/// Compiled track entry stored in strict topological order (leaves -> buses -> Master).
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct CompiledTrack {
    pub track_id: EntityId,
    pub clip_range: IndexRange,
    pub plugin_range: IndexRange,
    pub send_range: IndexRange,
    pub gain_db: f32,
    pub pan: f32,
    pub output_pdc_delay: u32,
    pub cumulative_latency_samples: u32,
    pub output_track_idx: Option<u16>,
    pub output_pdc_slot: Option<u16>,
    pub post_fader_pdc_slot: Option<u16>,
    pub pre_fader_pdc_slot: Option<u16>,
    pub rank_order: u16,
    pub kind: TrackKind,
    pub audible: bool,
    /// The MIDI effects that the notes pass on their way to the instrument: bit `i` is the
    /// plugin at `plugin_range.start + i`. A track has at most `MAX_PLUGINS_PER_TRACK = 8`.
    pub midi_fx_mask: u8,
}

const _: () = assert!(MAX_PLUGINS_PER_TRACK <= u8::BITS as usize);

impl Default for CompiledTrack {
    fn default() -> Self {
        Self {
            track_id: EntityId::NIL,
            clip_range: IndexRange::EMPTY,
            plugin_range: IndexRange::EMPTY,
            send_range: IndexRange::EMPTY,
            gain_db: 0.0,
            pan: 0.0,
            output_pdc_delay: 0,
            cumulative_latency_samples: 0,
            output_track_idx: None,
            output_pdc_slot: None,
            post_fader_pdc_slot: None,
            pre_fader_pdc_slot: None,
            rank_order: 0,
            kind: TrackKind::Audio,
            audible: false,
            midi_fx_mask: 0,
        }
    }
}

/// Metadata for an allocated multi-tap PDC ring buffer slot, keyed by `(track_id, tap_point)`.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct CompiledPdcSlot {
    pub track_id: EntityId,
    pub max_delay_samples: u32,
    pub tap_point: PdcTapPoint,
}

impl Default for CompiledPdcSlot {
    fn default() -> Self {
        Self {
            track_id: EntityId::NIL,
            max_delay_samples: 0,
            tap_point: PdcTapPoint::PreFader,
        }
    }
}

/// Compiled timeline clip with resolved sample bounds, clamped fades, and voice priority rank.
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct CompiledClip {
    pub clip_id: EntityId,
    pub asset_hash: AssetHash,
    pub start_sample: u64,
    pub end_sample: u64,
    pub asset_offset_samples: u64,
    pub gain_db: f32,
    pub fade_in_samples: u32,
    pub fade_out_samples: u32,
    pub voice_priority_rank: u32,
    pub track_idx: u16,
    pub channels: u8,
}

impl Default for CompiledClip {
    fn default() -> Self {
        Self {
            clip_id: EntityId::NIL,
            asset_hash: AssetHash::ZERO,
            start_sample: 0,
            end_sample: 0,
            asset_offset_samples: 0,
            gain_db: 0.0,
            fade_in_samples: 0,
            fade_out_samples: 0,
            voice_priority_rank: 0,
            track_idx: 0,
            channels: 1,
        }
    }
}

/// Compiled serial plugin insert on a track (sorted by ascending `(slot_rank, plugin_id)`).
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct CompiledPlugin {
    pub plugin_id: EntityId,
    pub param_range: IndexRange,
    pub latency_samples: u32,
    pub pool_slot: Option<u8>,
    pub builtin_kind: BuiltinPluginKind,
    pub bypass: bool,
    pub effective_bypass: bool,
    pub sidechain: CompiledSidechain,
}

/// What drives the detector of a plugin, and how it stays aligned with the plugin's input.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct CompiledSidechain {
    /// Source track, always earlier in the order. `None` is the plugin's own input.
    pub src_track_idx: Option<u16>,
    /// Pre-fader slot of the source that holds the key while it waits for the plugin's input.
    pub key_pdc_slot: Option<u16>,
    pub key_pdc_delay: u32,
    /// Slot that holds the plugin's input while it waits for a later key.
    pub input_pdc_slot: Option<u16>,
    pub input_pdc_delay: u32,
    /// Without the fader and pan of the source.
    pub pre_fader: bool,
    /// The source is muted, which silences a post-fader key. Solo elsewhere does not.
    pub src_muted: bool,
}

impl Default for CompiledPlugin {
    fn default() -> Self {
        Self {
            plugin_id: EntityId::NIL,
            param_range: IndexRange::EMPTY,
            latency_samples: 0,
            pool_slot: None,
            builtin_kind: BuiltinPluginKind::Unavailable,
            bypass: false,
            effective_bypass: true,
            sidechain: CompiledSidechain::default(),
        }
    }
}

/// Resolved plugin parameter value (sorted by ascending `param_id` within a plugin's `param_range`).
#[derive(Copy, Clone, Debug, Default, PartialEq)]
pub struct CompiledPluginParam {
    pub param_id: u32,
    pub value: f32,
}

/// Compiled auxiliary send route grouped by source track.
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct CompiledRoute {
    pub route_id: EntityId,
    pub gain_db: f32,
    pub pdc_delay: u32,
    pub pdc_slot: Option<u16>,
    pub src_track_idx: u16,
    pub dst_track_idx: u16,
    pub pre_fader: bool,
    pub audible: bool,
}

impl Default for CompiledRoute {
    fn default() -> Self {
        Self {
            route_id: EntityId::NIL,
            gain_db: 0.0,
            pdc_delay: 0,
            pdc_slot: None,
            src_track_idx: 0,
            dst_track_idx: 0,
            pre_fader: false,
            audible: false,
        }
    }
}

/// Compiled automation lane pointing to a contiguous sorted range in `automation_points`.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct CompiledAutomationLane {
    pub entity_id: EntityId,
    pub point_range: IndexRange,
    pub param_id: u32,
    pub target_idx: u16,
    pub kind: AutomationTargetKind,
}

impl Default for CompiledAutomationLane {
    fn default() -> Self {
        Self {
            entity_id: EntityId::NIL,
            point_range: IndexRange::EMPTY,
            param_id: 0,
            target_idx: 0,
            kind: AutomationTargetKind::TrackGain,
        }
    }
}

/// Compiled automation breakpoint resolved to an exact sample frame and domain-clamped value.
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct CompiledAutomationPoint {
    pub sample_frame: u64,
    pub value: f32,
    pub curve: AutomationCurve,
}

impl Default for CompiledAutomationPoint {
    fn default() -> Self {
        Self {
            sample_frame: 0,
            value: 0.0,
            curve: AutomationCurve::Linear,
        }
    }
}

/// One audible note, resolved to samples. Sorted by `start_sample` over all tracks, because
/// the engine looks for the notes that start in the current quantum (ADR 0009 §2.3).
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct CompiledNote {
    /// `< MAX_SONG_SAMPLES`, which fits in `u32`.
    pub start_sample: u32,
    pub length_samples: u32,
    pub track_idx: u8,
    pub pitch: u8,
    pub velocity: u8,
}

impl CompiledNote {
    #[inline]
    pub const fn end_sample(&self) -> u32 {
        self.start_sample.saturating_add(self.length_samples)
    }
}

/// A sample that the user put on a pad, sorted by plugin and pad (ADR 0016 §2.2.A).
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct CompiledPadSample {
    pub asset_hash: AssetHash,
    /// `1..=MAX_PAD_SAMPLE_FRAMES`.
    pub frames: u32,
    pub plugin_idx: u16,
    pub pad: u8,
    pub channels: u8,
}

impl CompiledPadSample {
    pub const EMPTY: Self = Self {
        asset_hash: AssetHash::ZERO,
        frames: 0,
        plugin_idx: 0,
        pad: 0,
        channels: 1,
    };
}

/// Zero-`Vec`, fixed-capacity POD audio graph snapshot designed to live inside
/// `Box<CompiledGraph>` or `Box<[CompiledGraph; 2]>` for zero-alloc audio-thread swaps.
///
/// Never construct by value on the stack (exceeds `wasm32`'s 1 MB stack); use
/// [`CompiledGraph::new_boxed`] and populate via [`crate::compile_into`] or
/// [`crate::decode_graph_into`].
pub struct CompiledGraph {
    pub tracks: [CompiledTrack; MAX_TRACKS],
    pub track_len: u16,
    pub master_track_idx: u16,
    pub pdc_master_latency: u32,

    pub pdc_slots: [CompiledPdcSlot; MAX_PDC_SLOTS],
    pub pdc_slot_len: u16,

    pub clips: [CompiledClip; MAX_CLIPS],
    pub clip_len: u32,

    pub plugins: [CompiledPlugin; MAX_TOTAL_PLUGINS],
    pub plugin_len: u32,

    pub plugin_params: [CompiledPluginParam; MAX_TOTAL_COMPILED_PARAMS],
    pub plugin_param_len: u32,

    pub routes: [CompiledRoute; MAX_ROUTES],
    pub route_len: u32,

    pub automation_lanes: [CompiledAutomationLane; MAX_AUTOMATION_LANES],
    pub automation_lane_len: u32,

    pub automation_points: [CompiledAutomationPoint; MAX_AUTOMATION_POINTS],
    pub automation_point_len: u32,

    pub tempo_segments: [TempoSegment; MAX_TEMPO_SEGMENTS],
    pub tempo_segment_len: u16,

    pub notes: [CompiledNote; MAX_NOTES],
    pub note_len: u32,

    pub pad_samples: [CompiledPadSample; MAX_PAD_SAMPLES],
    pub pad_sample_len: u32,

    pub time_sig_num: u8,
    pub time_sig_den: u8,
}

/// Initializes a `CompiledGraph` directly in heap memory without creating a large
/// temporary on the call stack (safe on `wasm32`'s 1 MB stack).
unsafe fn init_compiled_graph_in_place(ptr: *mut CompiledGraph) {
    // SAFETY: Caller guarantees `ptr` is valid, aligned, and exclusively owned uninit memory.
    unsafe {
        let tracks_ptr = ptr::addr_of_mut!((*ptr).tracks).cast::<CompiledTrack>();
        for i in 0..MAX_TRACKS {
            tracks_ptr.add(i).write(CompiledTrack::default());
        }
        ptr::addr_of_mut!((*ptr).track_len).write(0);
        ptr::addr_of_mut!((*ptr).master_track_idx).write(0);
        ptr::addr_of_mut!((*ptr).pdc_master_latency).write(0);

        let pdc_ptr = ptr::addr_of_mut!((*ptr).pdc_slots).cast::<CompiledPdcSlot>();
        for i in 0..MAX_PDC_SLOTS {
            pdc_ptr.add(i).write(CompiledPdcSlot::default());
        }
        ptr::addr_of_mut!((*ptr).pdc_slot_len).write(0);

        let clips_ptr = ptr::addr_of_mut!((*ptr).clips).cast::<CompiledClip>();
        for i in 0..MAX_CLIPS {
            clips_ptr.add(i).write(CompiledClip::default());
        }
        ptr::addr_of_mut!((*ptr).clip_len).write(0);

        let plugins_ptr = ptr::addr_of_mut!((*ptr).plugins).cast::<CompiledPlugin>();
        for i in 0..MAX_TOTAL_PLUGINS {
            plugins_ptr.add(i).write(CompiledPlugin::default());
        }
        ptr::addr_of_mut!((*ptr).plugin_len).write(0);

        let params_ptr = ptr::addr_of_mut!((*ptr).plugin_params).cast::<CompiledPluginParam>();
        for i in 0..MAX_TOTAL_COMPILED_PARAMS {
            params_ptr.add(i).write(CompiledPluginParam::default());
        }
        ptr::addr_of_mut!((*ptr).plugin_param_len).write(0);

        let routes_ptr = ptr::addr_of_mut!((*ptr).routes).cast::<CompiledRoute>();
        for i in 0..MAX_ROUTES {
            routes_ptr.add(i).write(CompiledRoute::default());
        }
        ptr::addr_of_mut!((*ptr).route_len).write(0);

        let lanes_ptr = ptr::addr_of_mut!((*ptr).automation_lanes).cast::<CompiledAutomationLane>();
        for i in 0..MAX_AUTOMATION_LANES {
            lanes_ptr.add(i).write(CompiledAutomationLane::default());
        }
        ptr::addr_of_mut!((*ptr).automation_lane_len).write(0);

        let pts_ptr = ptr::addr_of_mut!((*ptr).automation_points).cast::<CompiledAutomationPoint>();
        for i in 0..MAX_AUTOMATION_POINTS {
            pts_ptr.add(i).write(CompiledAutomationPoint::default());
        }
        ptr::addr_of_mut!((*ptr).automation_point_len).write(0);

        let tempo_ptr = ptr::addr_of_mut!((*ptr).tempo_segments).cast::<TempoSegment>();
        let default_seg = TempoSegment {
            start_tick: 0,
            start_sample: 0,
            bpm_milli: daw_model::limits::DEFAULT_BPM_MILLI,
        };
        for i in 0..MAX_TEMPO_SEGMENTS {
            tempo_ptr.add(i).write(default_seg);
        }
        ptr::addr_of_mut!((*ptr).tempo_segment_len).write(0);

        let notes_ptr = ptr::addr_of_mut!((*ptr).notes).cast::<CompiledNote>();
        for i in 0..MAX_NOTES {
            notes_ptr.add(i).write(CompiledNote::default());
        }
        ptr::addr_of_mut!((*ptr).note_len).write(0);

        ptr::addr_of_mut!((*ptr).pad_samples).write([CompiledPadSample::EMPTY; MAX_PAD_SAMPLES]);
        ptr::addr_of_mut!((*ptr).pad_sample_len).write(0);

        ptr::addr_of_mut!((*ptr).time_sig_num).write(4);
        ptr::addr_of_mut!((*ptr).time_sig_den).write(4);
    }
}

impl CompiledGraph {
    /// Allocates and initializes an empty `CompiledGraph` directly on the heap
    /// without placing `CompiledGraph` on the stack (safe for `wasm32`'s 1 MB stack).
    pub fn new_boxed() -> Box<Self> {
        let mut uninit: Box<MaybeUninit<Self>> = Box::new_uninit();
        // SAFETY: `uninit` points to heap-allocated, properly aligned space for `CompiledGraph`.
        unsafe {
            init_compiled_graph_in_place(uninit.as_mut_ptr());
            uninit.assume_init()
        }
    }

    /// Allocates a double-buffered pair `Box<[CompiledGraph; 2]>` directly on the heap
    /// without placing either graph on the stack (for `daw-dsp`).
    pub fn new_boxed_pair() -> Box<[Self; 2]> {
        let mut uninit: Box<MaybeUninit<[Self; 2]>> = Box::new_uninit();
        // SAFETY: `uninit` points to heap-allocated, properly aligned space for `[CompiledGraph; 2]`.
        unsafe {
            let base = uninit.as_mut_ptr().cast::<Self>();
            init_compiled_graph_in_place(base);
            init_compiled_graph_in_place(base.add(1));
            uninit.assume_init()
        }
    }

    /// Resets all active entries and scalar metadata in-place with zero allocations.
    /// Runs in `O(active_elements)` time so real-time audio-thread graph swaps stay fast.
    pub fn reset_in_place(&mut self) {
        let t_len = (self.track_len as usize).min(MAX_TRACKS);
        self.tracks[..t_len].fill(CompiledTrack::default());
        self.track_len = 0;
        self.master_track_idx = 0;
        self.pdc_master_latency = 0;

        let pdc_len = (self.pdc_slot_len as usize).min(MAX_PDC_SLOTS);
        self.pdc_slots[..pdc_len].fill(CompiledPdcSlot::default());
        self.pdc_slot_len = 0;

        let c_len = (self.clip_len as usize).min(MAX_CLIPS);
        self.clips[..c_len].fill(CompiledClip::default());
        self.clip_len = 0;

        let p_len = (self.plugin_len as usize).min(MAX_TOTAL_PLUGINS);
        self.plugins[..p_len].fill(CompiledPlugin::default());
        self.plugin_len = 0;

        let pp_len = (self.plugin_param_len as usize).min(MAX_TOTAL_COMPILED_PARAMS);
        self.plugin_params[..pp_len].fill(CompiledPluginParam::default());
        self.plugin_param_len = 0;

        let r_len = (self.route_len as usize).min(MAX_ROUTES);
        self.routes[..r_len].fill(CompiledRoute::default());
        self.route_len = 0;

        let al_len = (self.automation_lane_len as usize).min(MAX_AUTOMATION_LANES);
        self.automation_lanes[..al_len].fill(CompiledAutomationLane::default());
        self.automation_lane_len = 0;

        let ap_len = (self.automation_point_len as usize).min(MAX_AUTOMATION_POINTS);
        self.automation_points[..ap_len].fill(CompiledAutomationPoint::default());
        self.automation_point_len = 0;

        let ts_len = (self.tempo_segment_len as usize).min(MAX_TEMPO_SEGMENTS);
        self.tempo_segments[..ts_len].fill(TempoSegment {
            start_tick: 0,
            start_sample: 0,
            bpm_milli: daw_model::limits::DEFAULT_BPM_MILLI,
        });
        self.tempo_segment_len = 0;

        let n_len = (self.note_len as usize).min(MAX_NOTES);
        self.notes[..n_len].fill(CompiledNote::default());
        self.note_len = 0;

        let ps_len = (self.pad_sample_len as usize).min(MAX_PAD_SAMPLES);
        self.pad_samples[..ps_len].fill(CompiledPadSample::EMPTY);
        self.pad_sample_len = 0;

        self.time_sig_num = 4;
        self.time_sig_den = 4;
    }

    #[inline]
    pub fn tracks(&self) -> &[CompiledTrack] {
        &self.tracks[..self.track_len as usize]
    }

    #[inline]
    pub fn pdc_slots(&self) -> &[CompiledPdcSlot] {
        &self.pdc_slots[..self.pdc_slot_len as usize]
    }

    #[inline]
    pub fn clips(&self) -> &[CompiledClip] {
        &self.clips[..self.clip_len as usize]
    }

    #[inline]
    pub fn track_clips(&self, track: &CompiledTrack) -> &[CompiledClip] {
        &self.clips[track.clip_range.as_range()]
    }

    #[inline]
    pub fn plugins(&self) -> &[CompiledPlugin] {
        &self.plugins[..self.plugin_len as usize]
    }

    #[inline]
    pub fn track_plugins(&self, track: &CompiledTrack) -> &[CompiledPlugin] {
        &self.plugins[track.plugin_range.as_range()]
    }

    #[inline]
    pub fn plugin_params(&self) -> &[CompiledPluginParam] {
        &self.plugin_params[..self.plugin_param_len as usize]
    }

    #[inline]
    pub fn plugin_params_for(&self, plugin: &CompiledPlugin) -> &[CompiledPluginParam] {
        &self.plugin_params[plugin.param_range.as_range()]
    }

    #[inline]
    pub fn routes(&self) -> &[CompiledRoute] {
        &self.routes[..self.route_len as usize]
    }

    #[inline]
    pub fn track_routes(&self, track: &CompiledTrack) -> &[CompiledRoute] {
        &self.routes[track.send_range.as_range()]
    }

    #[inline]
    pub fn automation_lanes(&self) -> &[CompiledAutomationLane] {
        &self.automation_lanes[..self.automation_lane_len as usize]
    }

    #[inline]
    pub fn automation_points(&self) -> &[CompiledAutomationPoint] {
        &self.automation_points[..self.automation_point_len as usize]
    }

    #[inline]
    pub fn lane_points(&self, lane: &CompiledAutomationLane) -> &[CompiledAutomationPoint] {
        &self.automation_points[lane.point_range.as_range()]
    }

    #[inline]
    pub fn tempo_segments(&self) -> &[TempoSegment] {
        &self.tempo_segments[..self.tempo_segment_len as usize]
    }

    #[inline]
    pub fn notes(&self) -> &[CompiledNote] {
        &self.notes[..self.note_len as usize]
    }

    #[inline]
    pub fn pad_samples(&self) -> &[CompiledPadSample] {
        &self.pad_samples[..self.pad_sample_len as usize]
    }

    /// The plugin that plays the notes of `track`, as an index into [`Self::plugins`].
    #[inline]
    pub fn track_instrument(&self, track: &CompiledTrack) -> Option<usize> {
        track.plugin_range.as_range().find(|&i| {
            self.plugins[i].builtin_kind.is_instrument() && !self.plugins[i].effective_bypass
        })
    }

    /// The MIDI effects of `track` in the order that notes pass them, as indices into
    /// [`Self::plugins`].
    #[inline]
    pub fn track_midi_fx(&self, track: &CompiledTrack) -> impl Iterator<Item = usize> + use<> {
        let mask = track.midi_fx_mask;
        track
            .plugin_range
            .as_range()
            .enumerate()
            .take(u8::BITS as usize)
            .filter_map(move |(i, p_idx)| (mask & (1 << i) != 0).then_some(p_idx))
    }

    /// Finds a compiled track index by stable `EntityId`.
    pub fn find_track_idx(&self, track_id: EntityId) -> Option<usize> {
        self.tracks().iter().position(|t| t.track_id == track_id)
    }

    /// Finds a compiled track reference by stable `EntityId`.
    pub fn find_track(&self, track_id: EntityId) -> Option<&CompiledTrack> {
        self.tracks().iter().find(|t| t.track_id == track_id)
    }
}

impl PartialEq for CompiledGraph {
    fn eq(&self, other: &Self) -> bool {
        self.master_track_idx == other.master_track_idx
            && self.pdc_master_latency == other.pdc_master_latency
            && self.time_sig_num == other.time_sig_num
            && self.time_sig_den == other.time_sig_den
            && self.tracks() == other.tracks()
            && self.pdc_slots() == other.pdc_slots()
            && self.clips() == other.clips()
            && self.plugins() == other.plugins()
            && self.plugin_params() == other.plugin_params()
            && self.routes() == other.routes()
            && self.automation_lanes() == other.automation_lanes()
            && self.automation_points() == other.automation_points()
            && self.tempo_segments() == other.tempo_segments()
            && self.notes() == other.notes()
            && self.pad_samples() == other.pad_samples()
    }
}

impl std::fmt::Debug for CompiledGraph {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CompiledGraph")
            .field("track_len", &self.track_len)
            .field("master_track_idx", &self.master_track_idx)
            .field("pdc_master_latency", &self.pdc_master_latency)
            .field("pdc_slot_len", &self.pdc_slot_len)
            .field("clip_len", &self.clip_len)
            .field("plugin_len", &self.plugin_len)
            .field("plugin_param_len", &self.plugin_param_len)
            .field("route_len", &self.route_len)
            .field("automation_lane_len", &self.automation_lane_len)
            .field("automation_point_len", &self.automation_point_len)
            .field("tempo_segment_len", &self.tempo_segment_len)
            .field("note_len", &self.note_len)
            .field("time_sig_num", &self.time_sig_num)
            .field("time_sig_den", &self.time_sig_den)
            .finish()
    }
}
