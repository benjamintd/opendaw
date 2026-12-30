//! Zero-allocation real-time `AudioEngine` (ADR 0003 §2.6 & ADR 0004 §2.2).
//!
//! All state (`Box<[CompiledGraph; 2]>`, track mix buffers, 64-slot multi-tap PDC pool,
//! `EntityId`-keyed DSP pools, live parameter override table, and smoothing tables) is
//! pre-allocated upfront inside [`AudioEngine::new`] without placing large structs on the stack.

use crate::arp::ArpNode;
use crate::auto_filter::FilterNode;
use crate::chord::ChordNode;
use crate::comp::CompNode;
use crate::delay::DelayNode;
use crate::drive::DriveNode;
use crate::eq4::Eq4Node;
use crate::gate::GateNode;
use crate::instruments::{
    NoteEvent, drums::DrumsNode, drums::PadSample, sampler::SamplerNode, synth::SynthNode,
};
use crate::limiter::LimiterNode;
use crate::math::{
    canonical_f32, constant_power_pan, db_to_linear, equal_power_fade_in, equal_power_fade_out,
    stereo_balance_pan,
};
use crate::metronome::Metronome;
use crate::midi_fx::{
    DownstreamNoteTracker, MAX_MIDI_EVENTS_PER_QUANTUM, MidiBlock, MidiCut, MidiEffectNode,
    MidiEvent, MidiEventBuf,
};
use crate::modulation::ModNode;
use crate::node::DspNode;
#[cfg(feature = "test-plugins")]
use crate::node::test_plugins::FixedLatency64Node;
use crate::note_length::NoteLengthNode;
use crate::pdc::PdcPool;
use crate::scale::ScaleNode;
use crate::tape::TapeNode;
use crate::utility::UtilityNode;
use crate::velocity::VelocityNode;
use daw_graph::{
    AutomationTargetKind, BuiltinPluginKind, CompiledAutomationLane, CompiledClip, CompiledGraph,
    CompiledNote, CompiledPlugin, CompiledRoute, CompiledSidechain, CompiledTrack, GraphCodecError,
    MAX_AUTOMATION_LANES, MAX_TOTAL_PLUGINS, decode_graph_into,
};
use daw_model::limits::{
    CANONICAL_SAMPLE_RATE_HZ, MASTER_SAFETY_CEILING_LINEAR, MAX_CLIP_GAIN_DB, MAX_DELAY_INSTANCES,
    MAX_DRUM_INSTANCES, MAX_INSTRUMENT_VOICES, MAX_LIMITER_INSTANCES, MAX_MIDI_FX_INSTANCES,
    MAX_MOD_INSTANCES, MAX_PAN, MAX_PLUGINS_PER_TRACK, MAX_REVERB_INSTANCES, MAX_ROUTE_GAIN_DB,
    MAX_ROUTES, MAX_SAMPLER_INSTANCES, MAX_SIMULTANEOUS_VOICES, MAX_SONG_SAMPLES,
    MAX_SYNTH_INSTANCES, MAX_TAPE_INSTANCES, MAX_TRACK_GAIN_DB, MAX_TRACKS, MIN_CLIP_GAIN_DB,
    MIN_PAN, MIN_ROUTE_GAIN_DB, MIN_TRACK_GAIN_DB, PPQ, RENDER_QUANTUM_SAMPLES,
};
use daw_model::plugins::drum_pad;
use daw_model::{AssetHash, AutomationCurve, EntityId, TempoSegment, TrackKind};
use std::mem::MaybeUninit;
use std::ptr;

const INV_QUANTUM: f32 = 1.0 / RENDER_QUANTUM_SAMPLES as f32;

/// Maximum simultaneous 60 Hz live parameter overrides held by the engine.
pub const MAX_PARAM_OVERRIDES: usize = 256;

/// Notes that can start in one quantum. Any further ones are dropped.
pub const MAX_NOTE_ONS_PER_QUANTUM: usize = 64;

/// One more than the highest `BuiltinPluginKind`.
const PLUGIN_KINDS: usize = 22;

/// Notes of all tracks on their way to the first MIDI effect, in one quantum.
const MAX_QUEUED_MIDI_EVENTS: usize = 2 * MAX_MIDI_EVENTS_PER_QUANTUM;

#[cfg(feature = "test-plugins")]
const MAX_TEST_FIXED_LATENCY_INSTANCES: usize = 16;

/// Furthest that a graph swap may move a note that sounds without ending it: one second.
const MAX_HELD_NOTE_MOVE_SAMPLES: u32 = 48_000;
/// Most notes that are looked at to find where one moved.
const MAX_MOVED_NOTE_CANDIDATES: usize = 1_024;

/// Engine safety configuration.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct EngineConfig {
    /// When `true` (default), non-finite samples reaching the Master safety guard
    /// trigger `debug_assert!` in addition to flushing to `0.0` and incrementing
    /// `nan_guard_faults`. Set `false` only in fault-injection tests.
    pub debug_assert_finite: bool,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            debug_assert_finite: true,
        }
    }
}

/// Per-quantum transport, loop, metronome, and live-input-monitoring state.
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct QuantumTransport {
    pub transport_sample: i64,
    pub playback_clock: i32,
    pub loop_enabled: bool,
    pub loop_start: u64,
    pub loop_end: u64,
    pub is_playing: bool,
    pub metronome_enabled: bool,
    pub metronome_gain: f32,
    pub armed_track_id: Option<EntityId>,
    pub input_monitoring: bool,
}

impl Default for QuantumTransport {
    fn default() -> Self {
        Self {
            transport_sample: 0,
            playback_clock: 0,
            loop_enabled: false,
            loop_start: 0,
            loop_end: 0,
            is_playing: false,
            metronome_enabled: false,
            metronome_gain: 0.7,
            armed_track_id: None,
            input_monitoring: false,
        }
    }
}

/// Zero-allocation audio sample provider for active clips during `process_quantum()`.
///
/// Implemented by both `OfflineRenderer` (backed by `AssetReader`) and `daw-worklet`
/// (backed by Playback SAB streaming slots + Resident one-shot pool).
pub trait VoiceSource {
    /// Reads `left.len()` (`<= 128`) stereo samples for `clip` starting at
    /// `clip_timeline_sample` (`clip.start_sample <= clip_timeline_sample` and
    /// `clip_timeline_sample + left.len() <= clip.end_sample`).
    ///
    /// `playback_clock_offset` is the sample offset within the current quantum (`0..128`).
    /// For mono clips (`clip.channels == 1`), implementations must populate both `left`
    /// and `right` with the duplicated mono channel.
    ///
    /// Returns `true` if audio samples were written, or `false` if silent/unhydrated.
    fn read_clip(
        &self,
        clip: &CompiledClip,
        clip_timeline_sample: u64,
        playback_clock_offset: usize,
        left: &mut [f32],
        right: &mut [f32],
    ) -> bool;

    /// Reads interleaved stereo frames `[start, start + out.len())` of a sample pack's zone
    /// (`daw_model::packs`). The range lies within the zone.
    ///
    /// Returns `false` if the zone is not loaded. An empty `out` only asks that.
    fn read_pack(&self, _pack: usize, _zone: usize, _start: usize, _out: &mut [[i16; 2]]) -> bool {
        false
    }

    /// Reads `left.len()` samples of a whole asset from `start` on, for a sample on a drum pad.
    /// The range lies within the asset. A mono asset fills both sides.
    ///
    /// Returns `false` if the asset is not loaded.
    fn read_asset(
        &self,
        _asset: AssetHash,
        _channels: u8,
        _start: u64,
        _left: &mut [f32],
        _right: &mut [f32],
    ) -> bool {
        false
    }
}

/// Trivial silent [`VoiceSource`] for tests, stopped playback, or monitoring-only quanta.
#[derive(Copy, Clone, Debug, Default)]
pub struct SilenceVoiceSource;

impl VoiceSource for SilenceVoiceSource {
    fn read_clip(
        &self,
        _clip: &CompiledClip,
        _clip_timeline_sample: u64,
        _playback_clock_offset: usize,
        _left: &mut [f32],
        _right: &mut [f32],
    ) -> bool {
        false
    }
}

/// Target address for a 60 Hz live parameter override (always stable `EntityId`, never positional index).
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub enum ParamOverrideTarget {
    TrackGain(EntityId),
    TrackPan(EntityId),
    RouteGain(EntityId),
    PluginParam { plugin_id: EntityId, param_id: u32 },
    ClipGain(EntityId),
}

/// Pre-allocated stereo pre/post staging buffer for the single inspected plugin (PRD 0022).
/// Untouched during offline renders or when no plugin is tapped.
#[derive(Copy, Clone, Debug)]
pub struct AnalysisTapBuffer {
    pub pre: [[f32; RENDER_QUANTUM_SAMPLES]; 2],
    pub post: [[f32; RENDER_QUANTUM_SAMPLES]; 2],
    pub has_pre: bool,
    pub captured: bool,
}

impl Default for AnalysisTapBuffer {
    fn default() -> Self {
        Self {
            pre: [[0.0; RENDER_QUANTUM_SAMPLES]; 2],
            post: [[0.0; RENDER_QUANTUM_SAMPLES]; 2],
            has_pre: false,
            captured: false,
        }
    }
}

#[derive(Copy, Clone, Debug)]
struct ParamOverrideEntry {
    target: ParamOverrideTarget,
    value: f32,
    graph_seq: i32,
}

#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
enum PluginTransition {
    #[default]
    SteadyBypassed,
    SteadyActive,
    FadeInFromBypass,
    FadeOutToBypass,
}

#[derive(Copy, Clone, Debug)]
struct PrevPluginState {
    plugin_id: EntityId,
    was_active: bool,
}

#[derive(Copy, Clone, Debug)]
struct TrackSmoothState {
    track_id: EntityId,
    gain_l: f32,
    gain_r: f32,
    /// The same for a post-fader sidechain, which solo on another track does not silence.
    key_gains: (f32, f32),
}

#[derive(Copy, Clone, Debug)]
struct RouteSmoothState {
    route_id: EntityId,
    gain_lin: f32,
}

#[derive(Copy, Clone, Debug, Default)]
struct PlaybackSegment {
    offset: usize,
    len: usize,
    start_sample: i64,
}

const LIVE_RELEASE_OFFSET: u8 = RENDER_QUANTUM_SAMPLES as u8 - 1;

/// A note between its note-on and its note-off.
#[derive(Copy, Clone, Debug)]
struct HeldNote {
    note_id: u32,
    track_id: EntityId,
    plugin_id: EntityId,
    plugin_kind: BuiltinPluginKind,
    pitch: u8,
    /// Played by hand: it ends with its key, not with the song.
    live: bool,
    /// It goes to the MIDI effects of its track, not straight to the instrument.
    through_fx: bool,
    start_sample: u32,
    end_sample: u32,
}

/// The MIDI effects of one track, and what they play in its instrument.
#[derive(Copy, Clone, Debug)]
struct MidiChain {
    track_id: EntityId,
    track_idx: usize,
    effects: [Option<(EntityId, BuiltinPluginKind)>; MAX_PLUGINS_PER_TRACK],
    instrument_id: EntityId,
    instrument_kind: BuiltinPluginKind,
    sounding: DownstreamNoteTracker,
}

/// Runs `$body` with the DSP pool of a MIDI effect. Other kinds are skipped.
macro_rules! with_midi_pool {
    ($engine:expr, $kind:expr, $pool:ident => $body:expr) => {
        match $kind {
            BuiltinPluginKind::Arp => {
                let $pool = &mut *$engine.arp_pool;
                $body
            }
            BuiltinPluginKind::Chord => {
                let $pool = &mut *$engine.chord_pool;
                $body
            }
            BuiltinPluginKind::Scale => {
                let $pool = &mut *$engine.scale_pool;
                $body
            }
            BuiltinPluginKind::Velocity => {
                let $pool = &mut *$engine.velocity_pool;
                $body
            }
            BuiltinPluginKind::NoteLength => {
                let $pool = &mut *$engine.note_length_pool;
                $body
            }
            _ => {}
        }
    };
}

/// Runs `$body` with the DSP pool of a plugin kind, or yields `$unavailable`.
macro_rules! with_pool {
    ($engine:expr, $kind:expr, $pool:ident => $body:expr, $unavailable:expr) => {
        match $kind {
            BuiltinPluginKind::Eq4 => {
                let $pool = &mut *$engine.eq4_pool;
                $body
            }
            BuiltinPluginKind::Comp => {
                let $pool = &mut *$engine.comp_pool;
                $body
            }
            BuiltinPluginKind::Delay => {
                let $pool = &mut *$engine.delay_pool;
                $body
            }
            BuiltinPluginKind::Reverb => {
                let $pool = &mut *$engine.reverb_pool;
                $body
            }
            BuiltinPluginKind::Synth => {
                let $pool = &mut *$engine.synth_pool;
                $body
            }
            BuiltinPluginKind::Drums => {
                let $pool = &mut *$engine.drums_pool;
                $body
            }
            BuiltinPluginKind::Limiter => {
                let $pool = &mut *$engine.limiter_pool;
                $body
            }
            BuiltinPluginKind::Gate => {
                let $pool = &mut *$engine.gate_pool;
                $body
            }
            BuiltinPluginKind::Drive => {
                let $pool = &mut *$engine.drive_pool;
                $body
            }
            BuiltinPluginKind::Mod => {
                let $pool = &mut *$engine.mod_pool;
                $body
            }
            BuiltinPluginKind::Utility => {
                let $pool = &mut *$engine.utility_pool;
                $body
            }
            BuiltinPluginKind::Sampler => {
                let $pool = &mut *$engine.sampler_pool;
                $body
            }
            BuiltinPluginKind::Filter => {
                let $pool = &mut *$engine.filter_pool;
                $body
            }
            BuiltinPluginKind::Tape => {
                let $pool = &mut *$engine.tape_pool;
                $body
            }
            BuiltinPluginKind::Arp => {
                let $pool = &mut *$engine.arp_pool;
                $body
            }
            BuiltinPluginKind::Chord => {
                let $pool = &mut *$engine.chord_pool;
                $body
            }
            BuiltinPluginKind::Scale => {
                let $pool = &mut *$engine.scale_pool;
                $body
            }
            BuiltinPluginKind::Velocity => {
                let $pool = &mut *$engine.velocity_pool;
                $body
            }
            BuiltinPluginKind::NoteLength => {
                let $pool = &mut *$engine.note_length_pool;
                $body
            }
            #[cfg(feature = "test-plugins")]
            BuiltinPluginKind::TestFixedLatency64 => {
                let $pool = &mut *$engine.fixed_lat64_pool;
                $body
            }
            BuiltinPluginKind::Spectrum | BuiltinPluginKind::Unavailable => $unavailable,
        }
    };
}

/// Fixed-capacity `EntityId`-keyed pool for pre-allocated DSP plugin instances.
struct EntityPool<T, const N: usize> {
    keys: [Option<EntityId>; N],
    items: [T; N],
}

impl<T, const N: usize> EntityPool<T, N> {
    /// Allocates and initializes the pool directly on the heap using an in-place initializer.
    fn new_boxed_with(init_item: unsafe fn(*mut T)) -> Box<Self> {
        let mut uninit: Box<MaybeUninit<Self>> = Box::new_uninit();
        // SAFETY: `uninit` points to heap-allocated, aligned memory for `EntityPool<T, N>`.
        unsafe {
            let dst = uninit.as_mut_ptr();
            ptr::addr_of_mut!((*dst).keys).write([None; N]);
            let items_ptr = ptr::addr_of_mut!((*dst).items).cast::<T>();
            for i in 0..N {
                init_item(items_ptr.add(i));
            }
            uninit.assume_init()
        }
    }

    #[inline]
    fn find_slot(&self, id: EntityId) -> Option<usize> {
        self.keys.iter().position(|&k| k == Some(id))
    }

    #[inline]
    fn alloc_free_slot(&mut self, id: EntityId) -> Option<usize> {
        let idx = self.keys.iter().position(|k| k.is_none())?;
        self.keys[idx] = Some(id);
        Some(idx)
    }

    fn release(&mut self, slot: usize)
    where
        T: DspNode,
    {
        self.keys[slot] = None;
        self.items[slot].reset();
    }

    /// Resets and frees every slot that is not marked in `used`.
    fn release_unused(&mut self, used: &[bool])
    where
        T: DspNode,
    {
        for ((key, item), used) in self.keys.iter_mut().zip(&mut self.items).zip(used) {
            if !used && key.take().is_some() {
                item.reset();
            }
        }
    }

    /// Items in use.
    fn occupied(&mut self) -> impl Iterator<Item = &mut T> {
        self.keys
            .iter()
            .zip(&mut self.items)
            .filter(|(key, _)| key.is_some())
            .map(|(_, item)| item)
    }

    fn reset_all(&mut self)
    where
        T: DspNode,
    {
        for i in 0..N {
            if self.keys[i].is_some() {
                self.items[i].reset();
                self.keys[i] = None;
            }
        }
    }
}

unsafe fn init_eq4_in_place(dst: *mut Eq4Node) {
    // SAFETY: Caller guarantees valid, aligned, writable uninit pointer.
    unsafe {
        dst.write(Eq4Node::new());
    }
}

unsafe fn init_comp_in_place(dst: *mut CompNode) {
    // SAFETY: Caller guarantees valid, aligned, writable uninit pointer.
    unsafe {
        dst.write(CompNode::new());
    }
}

unsafe fn init_default_in_place<T: Default>(dst: *mut T) {
    // SAFETY: Caller guarantees valid, aligned, writable uninit pointer.
    unsafe {
        dst.write(T::default());
    }
}

#[cfg(feature = "test-plugins")]
unsafe fn init_fixed_lat64_in_place(dst: *mut FixedLatency64Node) {
    // SAFETY: Caller guarantees valid, aligned, writable uninit pointer.
    unsafe {
        dst.write(FixedLatency64Node::new());
    }
}

/// Real-time zero-allocation audio engine executing double-buffered `CompiledGraph`s,
/// built-in channel-strip DSP, multi-tap PDC, live parameter overrides, metronome,
/// input monitoring, and Master safety limiting.
pub struct AudioEngine {
    config: EngineConfig,
    graphs: Box<[CompiledGraph; 2]>,
    active_graph_idx: usize,
    active_graph_seq: i32,
    pending_inactive_seq: Option<i32>,

    // Pre-allocated track mix buffers & scratch buffers (64 × 2 × 128)
    track_l: Box<[[f32; RENDER_QUANTUM_SAMPLES]; MAX_TRACKS]>,
    track_r: Box<[[f32; RENDER_QUANTUM_SAMPLES]; MAX_TRACKS]>,
    scratch_l: [f32; RENDER_QUANTUM_SAMPLES],
    scratch_r: [f32; RENDER_QUANTUM_SAMPLES],

    // Sidechain sources before their fader (64 KB), whether they are muted, their fader ramps
    // (start and end), and the key of the plugin that runs
    key_source: Box<[[[f32; RENDER_QUANTUM_SAMPLES]; 2]; MAX_TRACKS]>,
    key_source_muted: [Option<bool>; MAX_TRACKS],
    key_ramps: [[(f32, f32); 2]; MAX_TRACKS],
    key: [[f32; RENDER_QUANTUM_SAMPLES]; 2],

    // Tempo of this quantum, and where it starts in quarter notes while the song plays
    tempo_bpm: f32,
    song_beat: Option<f64>,

    // Multi-tap PDC pool (8.45 MB, keyed by stable (EntityId, PdcTapPoint))
    pdc_pool: Box<PdcPool>,

    // EntityId-keyed pre-allocated built-in DSP pools
    eq4_pool: Box<EntityPool<Eq4Node, MAX_TOTAL_PLUGINS>>,
    comp_pool: Box<EntityPool<CompNode, MAX_TOTAL_PLUGINS>>,
    delay_pool: Box<EntityPool<DelayNode, MAX_DELAY_INSTANCES>>,
    reverb_pool: Box<EntityPool<crate::reverb::ReverbNode, MAX_REVERB_INSTANCES>>,
    synth_pool: Box<EntityPool<SynthNode, MAX_SYNTH_INSTANCES>>,
    drums_pool: Box<EntityPool<DrumsNode, MAX_DRUM_INSTANCES>>,
    limiter_pool: Box<EntityPool<LimiterNode, MAX_LIMITER_INSTANCES>>,
    gate_pool: Box<EntityPool<GateNode, MAX_TOTAL_PLUGINS>>,
    drive_pool: Box<EntityPool<DriveNode, MAX_TOTAL_PLUGINS>>,
    mod_pool: Box<EntityPool<ModNode, MAX_MOD_INSTANCES>>,
    utility_pool: Box<EntityPool<UtilityNode, MAX_TOTAL_PLUGINS>>,
    sampler_pool: Box<EntityPool<SamplerNode, MAX_SAMPLER_INSTANCES>>,
    filter_pool: Box<EntityPool<FilterNode, MAX_TOTAL_PLUGINS>>,
    tape_pool: Box<EntityPool<TapeNode, MAX_TAPE_INSTANCES>>,
    arp_pool: Box<EntityPool<ArpNode, MAX_MIDI_FX_INSTANCES>>,
    chord_pool: Box<EntityPool<ChordNode, MAX_MIDI_FX_INSTANCES>>,
    scale_pool: Box<EntityPool<ScaleNode, MAX_MIDI_FX_INSTANCES>>,
    velocity_pool: Box<EntityPool<VelocityNode, MAX_MIDI_FX_INSTANCES>>,
    note_length_pool: Box<EntityPool<NoteLengthNode, MAX_MIDI_FX_INSTANCES>>,
    #[cfg(feature = "test-plugins")]
    fixed_lat64_pool: Box<EntityPool<FixedLatency64Node, MAX_TEST_FIXED_LATENCY_INSTANCES>>,

    // Per-compiled-plugin runtime binding & bypass-crossfade state
    plugin_pool_slot: [Option<u16>; MAX_TOTAL_PLUGINS],
    plugin_transitions: [PluginTransition; MAX_TOTAL_PLUGINS],
    prev_plugin_states: [Option<PrevPluginState>; MAX_TOTAL_PLUGINS],

    // EntityId-keyed per-quantum linear gain/pan smoothing states
    track_smooth: [Option<TrackSmoothState>; MAX_TRACKS],
    track_smooth_idx: [Option<u8>; MAX_TRACKS],
    route_smooth: [Option<RouteSmoothState>; MAX_ROUTES],
    route_smooth_idx: [Option<u16>; MAX_ROUTES],

    // Pre-indexed automation lane lookup tables (rebuilt on graph swap, zero alloc)
    track_gain_lane: [Option<u16>; MAX_TRACKS],
    track_pan_lane: [Option<u16>; MAX_TRACKS],
    route_gain_lane: [Option<u16>; MAX_ROUTES],
    plugin_auto_lanes: [u16; MAX_AUTOMATION_LANES],
    plugin_auto_lane_len: usize,

    // Fixed-capacity 60 Hz live parameter override table
    overrides: [Option<ParamOverrideEntry>; MAX_PARAM_OVERRIDES],
    override_write_cursor: usize,

    // Notes that sound, and where the timeline continues if nobody seeks
    held_notes: [Option<HeldNote>; MAX_INSTRUMENT_VOICES],
    next_note_id: u32,
    next_song_sample: Option<i64>,

    // MIDI effects: the tracks that have any, the notes on their way there, what to cut before
    // the next quantum, and buffers between two effects
    midi_chains: Box<[Option<MidiChain>; MAX_TRACKS]>,
    midi_queue: Box<[(EntityId, MidiEvent); MAX_QUEUED_MIDI_EVENTS]>,
    midi_queue_len: usize,
    midi_cut: MidiCut,
    midi_bufs: Box<[MidiEventBuf; 2]>,

    // Internal sample-accurate metronome
    metronome: Metronome,

    // Master topology swap de-click state
    has_processed_quantum: bool,
    topology_declick_pending: bool,
    prev_master_last: [f32; 2],

    // Per-quantum telemetry
    track_peaks: [[f32; 2]; MAX_TRACKS],
    nan_guard_faults: u32,

    // Single live plugin analysis tap (PRD 0022); None during offline renders
    analysis_tap_plugin_id: Option<EntityId>,
    analysis_tap_capture_pre: bool,
    analysis_tap: AnalysisTapBuffer,
}

impl AudioEngine {
    /// Pre-allocates the entire `AudioEngine` and all DSP/PDC/graph pools directly on the heap.
    /// After construction, all real-time methods perform **zero** heap allocations and **zero** frees.
    pub fn new(config: EngineConfig) -> Box<Self> {
        let graphs = CompiledGraph::new_boxed_pair();
        let track_l = Self::alloc_zeroed_track_bufs();
        let track_r = Self::alloc_zeroed_track_bufs();
        let pdc_pool = PdcPool::new_boxed();
        let key_source: Box<[[[f32; RENDER_QUANTUM_SAMPLES]; 2]; MAX_TRACKS]> =
            vec![[[0.0; RENDER_QUANTUM_SAMPLES]; 2]; MAX_TRACKS]
                .into_boxed_slice()
                .try_into()
                .expect("has MAX_TRACKS items");
        let eq4_pool = EntityPool::new_boxed_with(init_eq4_in_place);
        let comp_pool = EntityPool::new_boxed_with(init_comp_in_place);
        let delay_pool = EntityPool::new_boxed_with(DelayNode::init_in_place);
        let reverb_pool = EntityPool::new_boxed_with(crate::reverb::ReverbNode::init_in_place);
        let synth_pool = EntityPool::new_boxed_with(SynthNode::init_in_place);
        let drums_pool = EntityPool::new_boxed_with(DrumsNode::init_in_place);
        let limiter_pool = EntityPool::new_boxed_with(init_default_in_place::<LimiterNode>);
        let gate_pool = EntityPool::new_boxed_with(init_default_in_place::<GateNode>);
        let drive_pool = EntityPool::new_boxed_with(init_default_in_place::<DriveNode>);
        let mod_pool = EntityPool::new_boxed_with(init_default_in_place::<ModNode>);
        let utility_pool = EntityPool::new_boxed_with(init_default_in_place::<UtilityNode>);
        let sampler_pool = EntityPool::new_boxed_with(SamplerNode::init_in_place);
        let filter_pool = EntityPool::new_boxed_with(init_default_in_place::<FilterNode>);
        let tape_pool = EntityPool::new_boxed_with(init_default_in_place::<TapeNode>);
        let arp_pool = EntityPool::new_boxed_with(init_default_in_place::<ArpNode>);
        let chord_pool = EntityPool::new_boxed_with(init_default_in_place::<ChordNode>);
        let scale_pool = EntityPool::new_boxed_with(init_default_in_place::<ScaleNode>);
        let velocity_pool = EntityPool::new_boxed_with(init_default_in_place::<VelocityNode>);
        let note_length_pool = EntityPool::new_boxed_with(init_default_in_place::<NoteLengthNode>);
        #[cfg(feature = "test-plugins")]
        let fixed_lat64_pool = EntityPool::new_boxed_with(init_fixed_lat64_in_place);

        let mut uninit: Box<MaybeUninit<Self>> = Box::new_uninit();
        // SAFETY: All fields of `AudioEngine` are initialized directly in heap memory.
        unsafe {
            let dst = uninit.as_mut_ptr();
            ptr::addr_of_mut!((*dst).config).write(config);
            ptr::addr_of_mut!((*dst).graphs).write(graphs);
            ptr::addr_of_mut!((*dst).active_graph_idx).write(0);
            ptr::addr_of_mut!((*dst).active_graph_seq).write(0);
            ptr::addr_of_mut!((*dst).pending_inactive_seq).write(None);
            ptr::addr_of_mut!((*dst).track_l).write(track_l);
            ptr::addr_of_mut!((*dst).track_r).write(track_r);
            ptr::addr_of_mut!((*dst).scratch_l).write([0.0; RENDER_QUANTUM_SAMPLES]);
            ptr::addr_of_mut!((*dst).scratch_r).write([0.0; RENDER_QUANTUM_SAMPLES]);
            ptr::addr_of_mut!((*dst).key_source).write(key_source);
            ptr::addr_of_mut!((*dst).key_source_muted).write([None; MAX_TRACKS]);
            ptr::addr_of_mut!((*dst).key_ramps).write([[(0.0, 0.0); 2]; MAX_TRACKS]);
            ptr::addr_of_mut!((*dst).key).write([[0.0; RENDER_QUANTUM_SAMPLES]; 2]);
            ptr::addr_of_mut!((*dst).tempo_bpm).write(120.0);
            ptr::addr_of_mut!((*dst).song_beat).write(None);
            ptr::addr_of_mut!((*dst).pdc_pool).write(pdc_pool);
            ptr::addr_of_mut!((*dst).eq4_pool).write(eq4_pool);
            ptr::addr_of_mut!((*dst).comp_pool).write(comp_pool);
            ptr::addr_of_mut!((*dst).delay_pool).write(delay_pool);
            ptr::addr_of_mut!((*dst).reverb_pool).write(reverb_pool);
            ptr::addr_of_mut!((*dst).synth_pool).write(synth_pool);
            ptr::addr_of_mut!((*dst).drums_pool).write(drums_pool);
            ptr::addr_of_mut!((*dst).limiter_pool).write(limiter_pool);
            ptr::addr_of_mut!((*dst).gate_pool).write(gate_pool);
            ptr::addr_of_mut!((*dst).drive_pool).write(drive_pool);
            ptr::addr_of_mut!((*dst).mod_pool).write(mod_pool);
            ptr::addr_of_mut!((*dst).utility_pool).write(utility_pool);
            ptr::addr_of_mut!((*dst).sampler_pool).write(sampler_pool);
            ptr::addr_of_mut!((*dst).filter_pool).write(filter_pool);
            ptr::addr_of_mut!((*dst).tape_pool).write(tape_pool);
            ptr::addr_of_mut!((*dst).arp_pool).write(arp_pool);
            ptr::addr_of_mut!((*dst).chord_pool).write(chord_pool);
            ptr::addr_of_mut!((*dst).scale_pool).write(scale_pool);
            ptr::addr_of_mut!((*dst).velocity_pool).write(velocity_pool);
            ptr::addr_of_mut!((*dst).note_length_pool).write(note_length_pool);
            #[cfg(feature = "test-plugins")]
            ptr::addr_of_mut!((*dst).fixed_lat64_pool).write(fixed_lat64_pool);
            ptr::addr_of_mut!((*dst).plugin_pool_slot).write([None; MAX_TOTAL_PLUGINS]);
            ptr::addr_of_mut!((*dst).plugin_transitions)
                .write([PluginTransition::SteadyBypassed; MAX_TOTAL_PLUGINS]);
            ptr::addr_of_mut!((*dst).prev_plugin_states).write([None; MAX_TOTAL_PLUGINS]);
            ptr::addr_of_mut!((*dst).track_smooth).write([None; MAX_TRACKS]);
            ptr::addr_of_mut!((*dst).track_smooth_idx).write([None; MAX_TRACKS]);
            ptr::addr_of_mut!((*dst).route_smooth).write([None; MAX_ROUTES]);
            ptr::addr_of_mut!((*dst).route_smooth_idx).write([None; MAX_ROUTES]);
            ptr::addr_of_mut!((*dst).track_gain_lane).write([None; MAX_TRACKS]);
            ptr::addr_of_mut!((*dst).track_pan_lane).write([None; MAX_TRACKS]);
            ptr::addr_of_mut!((*dst).route_gain_lane).write([None; MAX_ROUTES]);
            ptr::addr_of_mut!((*dst).plugin_auto_lanes).write([0; MAX_AUTOMATION_LANES]);
            ptr::addr_of_mut!((*dst).plugin_auto_lane_len).write(0);
            ptr::addr_of_mut!((*dst).overrides).write([None; MAX_PARAM_OVERRIDES]);
            ptr::addr_of_mut!((*dst).override_write_cursor).write(0);
            ptr::addr_of_mut!((*dst).held_notes).write([None; MAX_INSTRUMENT_VOICES]);
            ptr::addr_of_mut!((*dst).next_note_id).write(0);
            ptr::addr_of_mut!((*dst).next_song_sample).write(None);
            ptr::addr_of_mut!((*dst).midi_chains).write(Box::new([None; MAX_TRACKS]));
            ptr::addr_of_mut!((*dst).midi_queue).write(Box::new(
                [(EntityId::NIL, MidiEvent::EMPTY); MAX_QUEUED_MIDI_EVENTS],
            ));
            ptr::addr_of_mut!((*dst).midi_queue_len).write(0);
            ptr::addr_of_mut!((*dst).midi_cut).write(MidiCut::default());
            ptr::addr_of_mut!((*dst).midi_bufs)
                .write(Box::new([MidiEventBuf::new(), MidiEventBuf::new()]));
            ptr::addr_of_mut!((*dst).metronome).write(Metronome::new());
            ptr::addr_of_mut!((*dst).has_processed_quantum).write(false);
            ptr::addr_of_mut!((*dst).topology_declick_pending).write(false);
            ptr::addr_of_mut!((*dst).prev_master_last).write([0.0, 0.0]);
            ptr::addr_of_mut!((*dst).track_peaks).write([[0.0; 2]; MAX_TRACKS]);
            ptr::addr_of_mut!((*dst).nan_guard_faults).write(0);
            ptr::addr_of_mut!((*dst).analysis_tap_plugin_id).write(None);
            ptr::addr_of_mut!((*dst).analysis_tap_capture_pre).write(false);
            ptr::addr_of_mut!((*dst).analysis_tap).write(AnalysisTapBuffer::default());
            uninit.assume_init()
        }
    }

    fn alloc_zeroed_track_bufs() -> Box<[[f32; RENDER_QUANTUM_SAMPLES]; MAX_TRACKS]> {
        let mut uninit: Box<MaybeUninit<[[f32; RENDER_QUANTUM_SAMPLES]; MAX_TRACKS]>> =
            Box::new_uninit();
        // SAFETY: Zeroing an array of `f32` produces valid `0.0_f32` values.
        unsafe {
            ptr::write_bytes(
                uninit.as_mut_ptr().cast::<f32>(),
                0,
                MAX_TRACKS * RENDER_QUANTUM_SAMPLES,
            );
            uninit.assume_init()
        }
    }

    #[inline]
    pub fn active_graph(&self) -> &CompiledGraph {
        &self.graphs[self.active_graph_idx]
    }

    #[inline]
    pub fn active_graph_seq(&self) -> i32 {
        self.active_graph_seq
    }

    #[inline]
    pub fn track_peaks(&self) -> &[[f32; 2]; MAX_TRACKS] {
        &self.track_peaks
    }

    #[inline]
    pub fn nan_guard_faults(&self) -> u32 {
        self.nan_guard_faults
    }

    pub fn clear_nan_guard_faults(&mut self) {
        self.nan_guard_faults = 0;
    }

    /// Configures the single live plugin analysis tap (PRD 0022). Passing `None` disables
    /// tapping so zero copy work happens during `process_quantum()`. Zero heap allocations.
    pub fn set_analysis_tap(&mut self, plugin_id: Option<EntityId>, capture_pre: bool) {
        self.analysis_tap_plugin_id = plugin_id;
        self.analysis_tap_capture_pre = plugin_id.is_some() && capture_pre;
        self.analysis_tap.captured = false;
        self.analysis_tap.has_pre = false;
    }

    /// Returns the last quantum's pre/post analysis tap capture (`captured == false` when
    /// inactive or when the tapped plugin is absent from the active graph).
    #[inline]
    pub fn analysis_tap(&self) -> &AnalysisTapBuffer {
        &self.analysis_tap
    }

    /// Decodes a binary `CompiledGraph` snapshot into the inactive buffer with zero heap allocations.
    /// Call [`Self::commit_inactive_graph`] (or [`Self::swap_graph`]) to atomically activate it.
    pub fn decode_graph_into_inactive(
        &mut self,
        bytes: &[u8],
        write_seq: i32,
    ) -> Result<(), GraphCodecError> {
        let inactive = 1 - self.active_graph_idx;
        decode_graph_into(bytes, &mut self.graphs[inactive])?;
        self.pending_inactive_seq = Some(write_seq);
        Ok(())
    }

    /// Provides mutable access to the inactive `CompiledGraph` slot so callers (e.g., native tests
    /// or `OfflineRenderer`) can populate it directly via `daw_graph::compile_into` with zero copies.
    pub fn inactive_graph_mut(&mut self) -> &mut CompiledGraph {
        let inactive = 1 - self.active_graph_idx;
        &mut self.graphs[inactive]
    }

    /// Swaps the inactive `CompiledGraph` into the active slot with zero heap allocations.
    ///
    /// - Clears all live parameter overrides with `override_graph_seq <= swapped_graph_seq`.
    /// - Preserves `EntityId`-keyed DSP state (reverb tails, delay lines, compressor envelopes,
    ///   EQ filters) and `(EntityId, PdcTapPoint)` PDC ring buffers across track inserts/deletes/reorders.
    /// - Arms the 128-sample master discontinuity de-click ramp if audio was previously rendered.
    pub fn commit_inactive_graph(&mut self) {
        self.active_graph_idx = 1 - self.active_graph_idx;
        if let Some(seq) = self.pending_inactive_seq.take() {
            self.active_graph_seq = seq;
        }

        // Clear stale overrides superseded by this graph sequence.
        let swapped_seq = self.active_graph_seq;
        for slot in &mut self.overrides {
            if let Some(entry) = slot
                && entry.graph_seq <= swapped_seq
            {
                *slot = None;
            }
        }

        self.reconcile_active_graph(false, 0);
        self.reconcile_held_notes();

        if self.has_processed_quantum {
            self.topology_declick_pending = true;
        }
    }

    /// Alias for [`Self::commit_inactive_graph`].
    #[inline]
    pub fn swap_graph(&mut self) {
        self.commit_inactive_graph();
    }

    /// Copies `graph` into the active slot and hydrates all DSP plugins, PDC buffers,
    /// and track/route smoothers immediately at `start_sample` (zero initial smoothing ramp,
    /// zero topology de-click). Used by `OfflineRenderer` and seek/reset paths.
    pub fn hydrate_graph_immediate(&mut self, graph: &CompiledGraph, start_sample: u64) {
        self.reset_all_dsp_state();
        self.copy_graph_into_active(graph);
        self.reconcile_active_graph(true, start_sample);
        self.has_processed_quantum = false;
        self.topology_declick_pending = false;
        self.prev_master_last = [0.0, 0.0];
    }

    /// Resets all internal DSP histories (plugins, PDC ring buffers, metronome) while
    /// keeping the currently active graph and hydrating immediately at `seek_sample`.
    pub fn reset_for_seek(&mut self, seek_sample: u64) {
        self.pdc_pool.reset_all();
        self.eq4_pool.reset_all();
        self.comp_pool.reset_all();
        self.delay_pool.reset_all();
        self.reverb_pool.reset_all();
        self.synth_pool.reset_all();
        self.drums_pool.reset_all();
        self.limiter_pool.reset_all();
        self.gate_pool.reset_all();
        self.drive_pool.reset_all();
        self.mod_pool.reset_all();
        self.utility_pool.reset_all();
        self.sampler_pool.reset_all();
        self.filter_pool.reset_all();
        self.tape_pool.reset_all();
        self.arp_pool.reset_all();
        self.chord_pool.reset_all();
        self.scale_pool.reset_all();
        self.velocity_pool.reset_all();
        self.note_length_pool.reset_all();
        self.held_notes.fill(None);
        self.midi_chains.fill(None);
        self.midi_queue_len = 0;
        self.midi_cut = MidiCut::default();
        self.next_song_sample = None;
        #[cfg(feature = "test-plugins")]
        self.fixed_lat64_pool.reset_all();
        self.prev_plugin_states.fill(None);
        self.track_smooth.fill(None);
        self.route_smooth.fill(None);
        self.metronome.reset();
        self.reconcile_active_graph(true, seek_sample);
        self.topology_declick_pending = self.has_processed_quantum;
    }

    fn reset_all_dsp_state(&mut self) {
        self.pdc_pool.reset_all();
        self.eq4_pool.reset_all();
        self.comp_pool.reset_all();
        self.delay_pool.reset_all();
        self.reverb_pool.reset_all();
        self.synth_pool.reset_all();
        self.drums_pool.reset_all();
        self.limiter_pool.reset_all();
        self.gate_pool.reset_all();
        self.drive_pool.reset_all();
        self.mod_pool.reset_all();
        self.utility_pool.reset_all();
        self.sampler_pool.reset_all();
        self.filter_pool.reset_all();
        self.tape_pool.reset_all();
        self.arp_pool.reset_all();
        self.chord_pool.reset_all();
        self.scale_pool.reset_all();
        self.velocity_pool.reset_all();
        self.note_length_pool.reset_all();
        self.held_notes.fill(None);
        self.midi_chains.fill(None);
        self.midi_queue_len = 0;
        self.midi_cut = MidiCut::default();
        self.next_song_sample = None;
        #[cfg(feature = "test-plugins")]
        self.fixed_lat64_pool.reset_all();
        self.prev_plugin_states.fill(None);
        self.plugin_pool_slot.fill(None);
        self.plugin_transitions
            .fill(PluginTransition::SteadyBypassed);
        self.track_smooth.fill(None);
        self.track_smooth_idx.fill(None);
        self.route_smooth.fill(None);
        self.route_smooth_idx.fill(None);
        self.metronome.reset();
        self.nan_guard_faults = 0;
    }

    fn copy_graph_into_active(&mut self, src: &CompiledGraph) {
        let dst = &mut self.graphs[self.active_graph_idx];
        dst.reset_in_place();

        let t_len = src.track_len as usize;
        dst.tracks[..t_len].copy_from_slice(&src.tracks[..t_len]);
        dst.track_len = src.track_len;
        dst.master_track_idx = src.master_track_idx;
        dst.pdc_master_latency = src.pdc_master_latency;

        let pdc_len = src.pdc_slot_len as usize;
        dst.pdc_slots[..pdc_len].copy_from_slice(&src.pdc_slots[..pdc_len]);
        dst.pdc_slot_len = src.pdc_slot_len;

        let c_len = src.clip_len as usize;
        dst.clips[..c_len].copy_from_slice(&src.clips[..c_len]);
        dst.clip_len = src.clip_len;

        let p_len = src.plugin_len as usize;
        dst.plugins[..p_len].copy_from_slice(&src.plugins[..p_len]);
        dst.plugin_len = src.plugin_len;

        let pp_len = src.plugin_param_len as usize;
        dst.plugin_params[..pp_len].copy_from_slice(&src.plugin_params[..pp_len]);
        dst.plugin_param_len = src.plugin_param_len;

        let r_len = src.route_len as usize;
        dst.routes[..r_len].copy_from_slice(&src.routes[..r_len]);
        dst.route_len = src.route_len;

        let al_len = src.automation_lane_len as usize;
        dst.automation_lanes[..al_len].copy_from_slice(&src.automation_lanes[..al_len]);
        dst.automation_lane_len = src.automation_lane_len;

        let ap_len = src.automation_point_len as usize;
        dst.automation_points[..ap_len].copy_from_slice(&src.automation_points[..ap_len]);
        dst.automation_point_len = src.automation_point_len;

        let ts_len = src.tempo_segment_len as usize;
        dst.tempo_segments[..ts_len].copy_from_slice(&src.tempo_segments[..ts_len]);
        dst.tempo_segment_len = src.tempo_segment_len;

        let n_len = src.note_len as usize;
        dst.notes[..n_len].copy_from_slice(&src.notes[..n_len]);
        dst.note_len = src.note_len;

        let ps_len = src.pad_sample_len as usize;
        dst.pad_samples[..ps_len].copy_from_slice(&src.pad_samples[..ps_len]);
        dst.pad_sample_len = src.pad_sample_len;

        dst.time_sig_num = src.time_sig_num;
        dst.time_sig_den = src.time_sig_den;
    }

    /// Sets a 60 Hz live parameter override stamped with the current `active_graph_seq`.
    /// Ignores non-finite values. Zero heap allocations.
    pub fn set_param_override(&mut self, target: ParamOverrideTarget, value: f32) {
        self.set_param_override_at_seq(target, value, self.active_graph_seq);
    }

    /// Sets a 60 Hz live parameter override tagged with an explicit `override_graph_seq`.
    /// Overrides with `override_graph_seq <= swapped_graph_seq` are cleared automatically
    /// on graph swap (ADR 0003 §2.2.3).
    pub fn set_param_override_at_seq(
        &mut self,
        target: ParamOverrideTarget,
        value: f32,
        override_graph_seq: i32,
    ) {
        if !value.is_finite() {
            return;
        }
        let val = canonical_f32(value);
        for slot in &mut self.overrides {
            if let Some(entry) = slot
                && entry.target == target
            {
                entry.value = val;
                entry.graph_seq = override_graph_seq;
                return;
            }
        }
        for slot in &mut self.overrides {
            if slot.is_none() {
                *slot = Some(ParamOverrideEntry {
                    target,
                    value: val,
                    graph_seq: override_graph_seq,
                });
                return;
            }
        }
        // Table full: overwrite round-robin slot deterministically (zero alloc).
        let idx = self.override_write_cursor % MAX_PARAM_OVERRIDES;
        self.override_write_cursor = self.override_write_cursor.wrapping_add(1);
        self.overrides[idx] = Some(ParamOverrideEntry {
            target,
            value: val,
            graph_seq: override_graph_seq,
        });
    }

    /// Clears a single active live parameter override.
    pub fn clear_param_override(&mut self, target: ParamOverrideTarget) {
        for slot in &mut self.overrides {
            if let Some(entry) = slot
                && entry.target == target
            {
                *slot = None;
                return;
            }
        }
    }

    /// Clears all active live parameter overrides.
    pub fn clear_all_param_overrides(&mut self) {
        self.overrides.fill(None);
    }

    #[inline]
    fn get_override(&self, target: ParamOverrideTarget) -> Option<f32> {
        for entry in self.overrides.iter().flatten() {
            if entry.target == target {
                return Some(entry.value);
            }
        }
        None
    }

    /// Reconciles `EntityId`-keyed DSP pools, PDC pool, automation lane indices,
    /// bypass crossfade transitions, and track/route smoothers against the active graph.
    /// Zero heap allocations.
    fn reconcile_active_graph(&mut self, immediate_hydrate: bool, hydrate_sample: u64) {
        let g_idx = self.active_graph_idx;

        // 1. Reconcile PDC pool keyed by (EntityId, PdcTapPoint).
        self.pdc_pool
            .sync_with_graph(self.graphs[g_idx].pdc_slots());

        self.key_source_muted.fill(None);
        for plugin in self.graphs[g_idx].plugins() {
            if let Some(src) = plugin.sidechain.src_track_idx {
                self.key_source_muted[src as usize] = Some(plugin.sidechain.src_muted);
            }
        }

        // 2. Rebuild O(1) automation lane lookup tables.
        self.track_gain_lane.fill(None);
        self.track_pan_lane.fill(None);
        self.route_gain_lane.fill(None);
        self.plugin_auto_lane_len = 0;

        let lane_len = self.graphs[g_idx].automation_lane_len as usize;
        for l_idx in 0..lane_len {
            let lane = self.graphs[g_idx].automation_lanes[l_idx];
            match lane.kind {
                AutomationTargetKind::TrackGain => {
                    let t = lane.target_idx as usize;
                    if t < MAX_TRACKS {
                        self.track_gain_lane[t] = Some(l_idx as u16);
                    }
                }
                AutomationTargetKind::TrackPan => {
                    let t = lane.target_idx as usize;
                    if t < MAX_TRACKS {
                        self.track_pan_lane[t] = Some(l_idx as u16);
                    }
                }
                AutomationTargetKind::RouteGain => {
                    let r = lane.target_idx as usize;
                    if r < MAX_ROUTES {
                        self.route_gain_lane[r] = Some(l_idx as u16);
                    }
                }
                AutomationTargetKind::PluginParam => {
                    if self.plugin_auto_lane_len < MAX_AUTOMATION_LANES {
                        self.plugin_auto_lanes[self.plugin_auto_lane_len] = l_idx as u16;
                        self.plugin_auto_lane_len += 1;
                    }
                }
            }
        }

        // 3. Reconcile EntityId-keyed DSP plugin pools & bypass transitions.
        let p_len = self.graphs[g_idx].plugin_len as usize;
        self.plugin_pool_slot.fill(None);
        self.plugin_transitions
            .fill(PluginTransition::SteadyBypassed);

        let mut used = [[false; MAX_TOTAL_PLUGINS]; PLUGIN_KINDS];

        let mut needs_alloc = [false; MAX_TOTAL_PLUGINS];
        let mut needs_immediate_hydrate = [false; MAX_TOTAL_PLUGINS];

        // Pass 1: match existing pool slots and determine bypass transitions.
        for p_idx in 0..p_len {
            let plugin = self.graphs[g_idx].plugins[p_idx];
            if matches!(
                plugin.builtin_kind,
                BuiltinPluginKind::Unavailable | BuiltinPluginKind::Spectrum
            ) {
                self.plugin_transitions[p_idx] = PluginTransition::SteadyBypassed;
                continue;
            }

            let prev_was_active = self
                .prev_plugin_states
                .iter()
                .flatten()
                .find(|s| s.plugin_id == plugin.plugin_id)
                .map(|s| s.was_active);

            let is_active = !plugin.effective_bypass;
            // Nothing to fade, and it must not forget its notes: `reconcile_midi_chains` ends
            // those, and `run_midi_effects` sets the parameters.
            let is_midi_effect = plugin.builtin_kind.is_midi_effect();
            let hydrate_existing = immediate_hydrate && !is_midi_effect;
            let immediate_hydrate = immediate_hydrate || is_midi_effect;

            let existing_slot: Option<usize> = with_pool!(
                self, plugin.builtin_kind, pool => pool.find_slot(plugin.plugin_id), None
            );

            if is_active {
                if let Some(slot) = existing_slot {
                    self.plugin_pool_slot[p_idx] = Some(slot as u16);
                    used[plugin.builtin_kind as usize][slot] = true;
                    if !immediate_hydrate && prev_was_active == Some(false) {
                        self.plugin_transitions[p_idx] = PluginTransition::FadeInFromBypass;
                        needs_immediate_hydrate[p_idx] = true;
                    } else {
                        self.plugin_transitions[p_idx] = PluginTransition::SteadyActive;
                        if hydrate_existing {
                            needs_immediate_hydrate[p_idx] = true;
                        }
                    }
                } else {
                    needs_alloc[p_idx] = true;
                    needs_immediate_hydrate[p_idx] = true;
                    if !immediate_hydrate && prev_was_active == Some(false) {
                        self.plugin_transitions[p_idx] = PluginTransition::FadeInFromBypass;
                    } else {
                        self.plugin_transitions[p_idx] = PluginTransition::SteadyActive;
                    }
                }
            } else if !immediate_hydrate
                && prev_was_active == Some(true)
                && let Some(slot) = existing_slot
            {
                // Active -> bypassed transition: retain the slot for 1 wet->dry crossfade quantum,
                // unless the pool needs it for the active plugins.
                let capacity = with_pool!(
                    self, plugin.builtin_kind, pool => pool.keys.len(), 0
                );
                let active = self.graphs[g_idx]
                    .plugins()
                    .iter()
                    .filter(|p| p.builtin_kind == plugin.builtin_kind && !p.effective_bypass)
                    .count();
                let can_keep_for_fadeout = active < capacity;
                if can_keep_for_fadeout {
                    self.plugin_pool_slot[p_idx] = Some(slot as u16);
                    used[plugin.builtin_kind as usize][slot] = true;
                    self.plugin_transitions[p_idx] = PluginTransition::FadeOutToBypass;
                } else {
                    self.plugin_transitions[p_idx] = PluginTransition::SteadyBypassed;
                }
            } else {
                self.plugin_transitions[p_idx] = PluginTransition::SteadyBypassed;
            }
        }

        // Release unused pool slots so newly inserted plugins can acquire them.
        for (kind, used) in used.iter().enumerate() {
            if let Some(kind) = BuiltinPluginKind::from_u8(kind as u8) {
                with_pool!(self, kind, pool => pool.release_unused(used), ());
            }
        }

        // Pass 2: allocate free pool slots for newly active plugins & immediate-hydrate them.
        for p_idx in 0..p_len {
            let plugin = self.graphs[g_idx].plugins[p_idx];
            if needs_alloc[p_idx] {
                let slot = with_pool!(
                    self, plugin.builtin_kind, pool => pool.alloc_free_slot(plugin.plugin_id), None
                );
                match slot {
                    Some(s) => self.plugin_pool_slot[p_idx] = Some(s as u16),
                    None => {
                        self.plugin_transitions[p_idx] = PluginTransition::SteadyBypassed;
                        needs_immediate_hydrate[p_idx] = false;
                    }
                }
            }

            if needs_immediate_hydrate[p_idx]
                && let Some(slot) = self.plugin_pool_slot[p_idx]
            {
                self.hydrate_plugin_immediate(g_idx, p_idx, slot as usize, hydrate_sample);
            }
        }

        self.assign_pad_samples(g_idx);
        self.reconcile_midi_chains(g_idx);

        // Snapshot current plugin active states for next swap's bypass transition detection.
        self.prev_plugin_states.fill(None);
        for p_idx in 0..p_len {
            let plugin = self.graphs[g_idx].plugins[p_idx];
            self.prev_plugin_states[p_idx] = Some(PrevPluginState {
                plugin_id: plugin.plugin_id,
                was_active: !plugin.effective_bypass,
            });
        }

        // 4. Reconcile EntityId-keyed track fader smoothers.
        let t_len = self.graphs[g_idx].track_len as usize;
        let mut t_used = [false; MAX_TRACKS];
        self.track_smooth_idx.fill(None);

        for t_idx in 0..t_len {
            let trk = self.graphs[g_idx].tracks[t_idx];
            if let Some(s_idx) = self
                .track_smooth
                .iter()
                .position(|s| s.is_some_and(|st| st.track_id == trk.track_id))
            {
                t_used[s_idx] = true;
                self.track_smooth_idx[t_idx] = Some(s_idx as u8);
                if immediate_hydrate {
                    self.track_smooth[s_idx] =
                        Some(self.track_smooth_target(g_idx, t_idx, hydrate_sample));
                }
            }
        }
        for (i, &u) in t_used.iter().enumerate() {
            if !u {
                self.track_smooth[i] = None;
            }
        }
        for t_idx in 0..t_len {
            if self.track_smooth_idx[t_idx].is_some() {
                continue;
            }
            if let Some(free_idx) = self.track_smooth.iter().position(|s| s.is_none()) {
                self.track_smooth[free_idx] =
                    Some(self.track_smooth_target(g_idx, t_idx, hydrate_sample));
                self.track_smooth_idx[t_idx] = Some(free_idx as u8);
            }
        }

        // 5. Reconcile EntityId-keyed route send gain smoothers.
        let r_len = self.graphs[g_idx].route_len as usize;
        let mut r_used = [false; MAX_ROUTES];
        self.route_smooth_idx.fill(None);

        for r_idx in 0..r_len {
            let route = self.graphs[g_idx].routes[r_idx];
            if let Some(s_idx) = self
                .route_smooth
                .iter()
                .position(|s| s.is_some_and(|st| st.route_id == route.route_id))
            {
                r_used[s_idx] = true;
                self.route_smooth_idx[r_idx] = Some(s_idx as u16);
                if immediate_hydrate {
                    let g = self.compute_route_target_gain(g_idx, r_idx, hydrate_sample);
                    self.route_smooth[s_idx] = Some(RouteSmoothState {
                        route_id: route.route_id,
                        gain_lin: g,
                    });
                }
            }
        }
        for (i, &u) in r_used.iter().enumerate() {
            if !u {
                self.route_smooth[i] = None;
            }
        }
        for r_idx in 0..r_len {
            if self.route_smooth_idx[r_idx].is_some() {
                continue;
            }
            if let Some(free_idx) = self.route_smooth.iter().position(|s| s.is_none()) {
                let route = self.graphs[g_idx].routes[r_idx];
                let g = self.compute_route_target_gain(g_idx, r_idx, hydrate_sample);
                self.route_smooth[free_idx] = Some(RouteSmoothState {
                    route_id: route.route_id,
                    gain_lin: g,
                });
                self.route_smooth_idx[r_idx] = Some(free_idx as u16);
            }
        }
    }

    fn hydrate_plugin_immediate(&mut self, g_idx: usize, p_idx: usize, slot: usize, sample: u64) {
        let plugin = self.graphs[g_idx].plugins[p_idx];
        let param_range = plugin.param_range.as_range();

        // First reset the node, then apply compiled defaults + automation + overrides immediately.
        with_pool!(self, plugin.builtin_kind, pool => pool.items[slot].reset(), return);

        for pp_idx in param_range {
            let pp = self.graphs[g_idx].plugin_params[pp_idx];
            let eff_val = self.resolve_plugin_param_value(
                g_idx,
                p_idx,
                plugin.plugin_id,
                pp.param_id,
                pp.value,
                sample,
            );
            self.set_pool_param(plugin.builtin_kind, slot, pp.param_id, eff_val, true);
        }

        // Also apply any overrides targeting this plugin that might not appear in compiled params.
        for o_idx in 0..MAX_PARAM_OVERRIDES {
            if let Some(entry) = self.overrides[o_idx]
                && let ParamOverrideTarget::PluginParam {
                    plugin_id,
                    param_id,
                } = entry.target
                && plugin_id == plugin.plugin_id
            {
                self.set_pool_param(plugin.builtin_kind, slot, param_id, entry.value, true);
            }
        }
    }

    /// Gives every drum machine the samples that the user put on its pads.
    fn assign_pad_samples(&mut self, g_idx: usize) {
        for p_idx in 0..self.graphs[g_idx].plugin_len as usize {
            if self.graphs[g_idx].plugins[p_idx].builtin_kind != BuiltinPluginKind::Drums {
                continue;
            }
            let Some(slot) = self.plugin_pool_slot[p_idx] else {
                continue;
            };
            let mut samples = [None; drum_pad::COUNT];
            for sample in self.graphs[g_idx].pad_samples() {
                if usize::from(sample.plugin_idx) == p_idx {
                    samples[usize::from(sample.pad)] = Some(PadSample {
                        asset: sample.asset_hash,
                        frames: sample.frames,
                        channels: sample.channels,
                    });
                }
            }
            self.drums_pool.items[slot as usize].set_pad_samples(samples);
        }
    }

    /// Whether a live gesture or automation moves any parameter of a plugin.
    fn has_moving_params(&self, g_idx: usize, p_idx: usize, id: EntityId) -> bool {
        self.overrides.iter().flatten().any(|entry| {
            matches!(entry.target, ParamOverrideTarget::PluginParam { plugin_id, .. } if plugin_id == id)
        }) || self.plugin_auto_lanes[..self.plugin_auto_lane_len]
            .iter()
            .any(|&l| self.graphs[g_idx].automation_lanes[l as usize].target_idx as usize == p_idx)
    }

    #[inline]
    fn set_pool_param(
        &mut self,
        kind: BuiltinPluginKind,
        slot: usize,
        param_id: u32,
        value: f32,
        immediate: bool,
    ) {
        with_pool!(self, kind, pool => {
            if immediate {
                pool.items[slot].set_param_immediate(param_id, value);
            } else {
                pool.items[slot].set_param(param_id, value);
            }
        }, ());
    }

    #[inline]
    fn resolve_plugin_param_value(
        &self,
        g_idx: usize,
        p_idx: usize,
        plugin_id: EntityId,
        param_id: u32,
        base_value: f32,
        sample: u64,
    ) -> f32 {
        if let Some(ov) = self.get_override(ParamOverrideTarget::PluginParam {
            plugin_id,
            param_id,
        }) {
            return ov;
        }
        for i in 0..self.plugin_auto_lane_len {
            let lane_idx = self.plugin_auto_lanes[i] as usize;
            let lane = &self.graphs[g_idx].automation_lanes[lane_idx];
            if lane.target_idx as usize == p_idx && lane.param_id == param_id {
                if let Some(v) = eval_automation_lane(&self.graphs[g_idx], lane, sample) {
                    return v;
                }
                break;
            }
        }
        base_value
    }

    #[inline]
    fn track_smooth_target(&self, g_idx: usize, t_idx: usize, sample: u64) -> TrackSmoothState {
        let trk = &self.graphs[g_idx].tracks[t_idx];
        // A track that only solo silences keeps its fader for the detectors that listen to it.
        let plays_key = trk.audible || self.key_source_muted[t_idx] == Some(false);
        let key_gains = if plays_key {
            self.compute_fader_gains(g_idx, t_idx, sample)
        } else {
            (0.0, 0.0)
        };
        let (gain_l, gain_r) = if trk.audible { key_gains } else { (0.0, 0.0) };
        TrackSmoothState {
            track_id: trk.track_id,
            gain_l,
            gain_r,
            key_gains,
        }
    }

    /// Fader and pan of a track, whether or not it is audible.
    fn compute_fader_gains(&self, g_idx: usize, t_idx: usize, sample: u64) -> (f32, f32) {
        let trk: &CompiledTrack = &self.graphs[g_idx].tracks[t_idx];
        let gain_db =
            if let Some(ov) = self.get_override(ParamOverrideTarget::TrackGain(trk.track_id)) {
                ov.clamp(MIN_TRACK_GAIN_DB, MAX_TRACK_GAIN_DB)
            } else if let Some(lane_idx) = self.track_gain_lane[t_idx] {
                let lane = &self.graphs[g_idx].automation_lanes[lane_idx as usize];
                eval_automation_lane(&self.graphs[g_idx], lane, sample)
                    .unwrap_or(trk.gain_db)
                    .clamp(MIN_TRACK_GAIN_DB, MAX_TRACK_GAIN_DB)
            } else {
                trk.gain_db
            };

        let pan = if let Some(ov) = self.get_override(ParamOverrideTarget::TrackPan(trk.track_id)) {
            ov.clamp(MIN_PAN, MAX_PAN)
        } else if let Some(lane_idx) = self.track_pan_lane[t_idx] {
            let lane = &self.graphs[g_idx].automation_lanes[lane_idx as usize];
            eval_automation_lane(&self.graphs[g_idx], lane, sample)
                .unwrap_or(trk.pan)
                .clamp(MIN_PAN, MAX_PAN)
        } else {
            trk.pan
        };

        let gain_lin = db_to_linear(gain_db);
        if gain_lin == 0.0 {
            return (0.0, 0.0);
        }

        let (pan_l, pan_r) = match trk.kind {
            TrackKind::Audio | TrackKind::Midi => constant_power_pan(pan),
            TrackKind::Bus | TrackKind::Master => stereo_balance_pan(pan),
        };
        (gain_lin * pan_l, gain_lin * pan_r)
    }

    #[inline]
    fn compute_route_target_gain(&self, g_idx: usize, r_idx: usize, sample: u64) -> f32 {
        let route: &CompiledRoute = &self.graphs[g_idx].routes[r_idx];
        if !route.audible {
            return 0.0;
        }
        let gain_db =
            if let Some(ov) = self.get_override(ParamOverrideTarget::RouteGain(route.route_id)) {
                ov.clamp(MIN_ROUTE_GAIN_DB, MAX_ROUTE_GAIN_DB)
            } else if let Some(lane_idx) = self.route_gain_lane[r_idx] {
                let lane = &self.graphs[g_idx].automation_lanes[lane_idx as usize];
                eval_automation_lane(&self.graphs[g_idx], lane, sample)
                    .unwrap_or(route.gain_db)
                    .clamp(MIN_ROUTE_GAIN_DB, MAX_ROUTE_GAIN_DB)
            } else {
                route.gain_db
            };
        db_to_linear(gain_db)
    }

    /// Processes a single 128-sample stereo audio quantum with **zero heap allocations**.
    pub fn process_quantum(
        &mut self,
        transport: QuantumTransport,
        input: &[&[f32]; 2],
        voices: &dyn VoiceSource,
        output: &mut [&mut [f32]; 2],
    ) {
        self.process_quantum_internal(transport, input, voices, output, &mut |_, _, _| {});
    }

    /// Same as [`Self::process_quantum`], additionally invoking `on_post_fader` once per
    /// compiled track with its post-fader 128-sample stereo block (used by `OfflineRenderer`
    /// to implement single-pass PDC-trimmed `TrackTap`). Zero heap allocations.
    pub(crate) fn process_quantum_with_tap<F>(
        &mut self,
        transport: QuantumTransport,
        input: &[&[f32]; 2],
        voices: &dyn VoiceSource,
        output: &mut [&mut [f32]; 2],
        mut on_post_fader: F,
    ) where
        F: FnMut(usize, &[f32; RENDER_QUANTUM_SAMPLES], &[f32; RENDER_QUANTUM_SAMPLES]),
    {
        self.process_quantum_internal(transport, input, voices, output, &mut on_post_fader);
    }

    fn process_quantum_internal<F>(
        &mut self,
        transport: QuantumTransport,
        input: &[&[f32]; 2],
        voices: &dyn VoiceSource,
        output: &mut [&mut [f32]; 2],
        on_post_fader: &mut F,
    ) where
        F: FnMut(usize, &[f32; RENDER_QUANTUM_SAMPLES], &[f32; RENDER_QUANTUM_SAMPLES]),
    {
        let g_idx = self.active_graph_idx;
        let track_len = self.graphs[g_idx].track_len as usize;

        // 1. Clear track mix buffers, per-quantum peaks, and analysis tap flags.
        for t_idx in 0..track_len {
            self.track_l[t_idx].fill(0.0);
            self.track_r[t_idx].fill(0.0);
        }
        self.track_peaks.fill([0.0, 0.0]);
        self.analysis_tap.captured = false;
        self.analysis_tap.has_pre = false;

        if track_len == 0 {
            let out_len_l = output[0].len().min(RENDER_QUANTUM_SAMPLES);
            let out_len_r = output[1].len().min(RENDER_QUANTUM_SAMPLES);
            output[0][..out_len_l].fill(0.0);
            output[1][..out_len_r].fill(0.0);
            if !transport.is_playing {
                self.metronome.reset();
            }
            return;
        }

        // 2. Build loop-split playback segments (only voice/clip + metronome split across loop_end).
        let (segments, seg_count) = build_playback_segments(&transport);

        // Automation sample coordinate for this quantum (clamped to valid timeline range).
        let auto_sample: u64 = if transport.transport_sample <= 0 {
            0
        } else {
            (transport.transport_sample as u64).min(MAX_SONG_SAMPLES)
        };

        // 3. Render overlapping clips for each playback segment (bounded by MAX_SIMULTANEOUS_VOICES).
        if transport.is_playing {
            for seg in &segments[..seg_count] {
                self.mix_clips_for_segment(g_idx, *seg, voices);
            }
            let jumps = self.play_notes(g_idx, &segments[..seg_count]);
            self.run_midi_effects(g_idx, &segments[..seg_count], jumps, true, auto_sample);
        } else {
            self.metronome.reset();
            self.release_held_notes(0, |n| !n.live);
            if self.next_song_sample.take().is_some() {
                self.midi_cut.song = true;
                self.midi_cut.latched = true;
            }
            let rest = PlaybackSegment {
                offset: 0,
                len: RENDER_QUANTUM_SAMPLES,
                start_sample: transport.transport_sample,
            };
            self.run_midi_effects(g_idx, &[rest], 0, false, auto_sample);
        }

        for sampler in self.sampler_pool.occupied() {
            sampler.render(voices);
        }
        for drums in self.drums_pool.occupied() {
            drums.render(voices);
        }

        // 4. Same-quantum live input monitoring on armed track.
        if transport.input_monitoring
            && let Some(armed_id) = transport.armed_track_id
            && let Some(t_idx) = self.graphs[g_idx].find_track_idx(armed_id)
        {
            let n_l = input[0].len().min(RENDER_QUANTUM_SAMPLES);
            let n_r = input[1].len().min(RENDER_QUANTUM_SAMPLES);
            for (dst, &src) in self.track_l[t_idx]
                .iter_mut()
                .zip(input[0].iter())
                .take(n_l)
            {
                *dst += src;
            }
            for (dst, &src) in self.track_r[t_idx]
                .iter_mut()
                .zip(input[1].iter())
                .take(n_r)
            {
                *dst += src;
            }
        }

        let (bpm, beat) = tempo_at(
            self.graphs[g_idx].tempo_segments(),
            transport.transport_sample,
        );
        self.tempo_bpm = bpm;
        self.song_beat = transport.is_playing.then_some(beat);

        // 5. Execute track graph in strict topological order (leaves -> buses -> Master).
        for t_idx in 0..track_len {
            let trk = self.graphs[g_idx].tracks[t_idx];

            // 5a. Serial insert plugins (once on the full 128-sample block).
            let p_start = trk.plugin_range.start as usize;
            let p_end = p_start + (trk.plugin_range.len as usize);
            for p_idx in p_start..p_end {
                let plugin: CompiledPlugin = self.graphs[g_idx].plugins[p_idx];
                self.align_sidechain(t_idx, plugin.sidechain);
                let tap_match = self.analysis_tap_plugin_id == Some(plugin.plugin_id);
                if tap_match && self.analysis_tap_capture_pre {
                    self.analysis_tap.pre[0].copy_from_slice(&self.track_l[t_idx]);
                    self.analysis_tap.pre[1].copy_from_slice(&self.track_r[t_idx]);
                    self.analysis_tap.has_pre = true;
                }
                self.process_track_plugin(g_idx, t_idx, p_idx, plugin, auto_sample);
                if tap_match {
                    self.analysis_tap.post[0].copy_from_slice(&self.track_l[t_idx]);
                    self.analysis_tap.post[1].copy_from_slice(&self.track_r[t_idx]);
                    self.analysis_tap.captured = true;
                }
            }

            // 5b. Pre-fader PDC tap (post-inserts, pre-fader) & pre-fader sends.
            if let Some(pdc_slot) = trk.pre_fader_pdc_slot
                && let Some(ring) = self.pdc_pool.slot_mut(pdc_slot)
            {
                ring.write_block(&self.track_l[t_idx], &self.track_r[t_idx]);
            }

            if self.key_source_muted[t_idx].is_some() {
                self.key_source[t_idx] = [self.track_l[t_idx], self.track_r[t_idx]];
            }

            let r_start = trk.send_range.start as usize;
            let r_end = r_start + (trk.send_range.len as usize);
            for r_idx in r_start..r_end {
                let route = self.graphs[g_idx].routes[r_idx];
                if route.pre_fader {
                    self.process_send_route(g_idx, t_idx, r_idx, route, auto_sample);
                }
            }

            // 5c. Track fader (gain + pan) with per-quantum linear smoothing.
            let end = self.track_smooth_target(g_idx, t_idx, auto_sample);
            let (gl_end, gr_end) = (end.gain_l, end.gain_r);
            let key_start = self.track_smooth_idx[t_idx]
                .and_then(|s_idx| self.track_smooth[s_idx as usize])
                .map_or(end.key_gains, |st| st.key_gains);
            self.key_ramps[t_idx] = [key_start, end.key_gains];
            let (gl_start, gr_start) = if let Some(s_idx) = self.track_smooth_idx[t_idx]
                && let Some(st) = self.track_smooth[s_idx as usize]
            {
                (st.gain_l, st.gain_r)
            } else {
                (gl_end, gr_end)
            };

            apply_channel_gain_ramp(&mut self.track_l[t_idx], gl_start, gl_end);
            apply_channel_gain_ramp(&mut self.track_r[t_idx], gr_start, gr_end);

            if let Some(s_idx) = self.track_smooth_idx[t_idx] {
                self.track_smooth[s_idx as usize] = Some(end);
            }

            // Measure per-track post-fader peak amplitudes.
            let mut peak_l = 0.0f32;
            let mut peak_r = 0.0f32;
            for i in 0..RENDER_QUANTUM_SAMPLES {
                let al = self.track_l[t_idx][i].abs();
                let ar = self.track_r[t_idx][i].abs();
                if al > peak_l {
                    peak_l = al;
                }
                if ar > peak_r {
                    peak_r = ar;
                }
            }
            self.track_peaks[t_idx] = [peak_l, peak_r];

            // Deliver post-fader samples to optional tap (OfflineRenderer).
            on_post_fader(t_idx, &self.track_l[t_idx], &self.track_r[t_idx]);

            // 5d. Post-fader PDC tap, post-fader sends & main output routing.
            if let Some(pdc_slot) = trk.post_fader_pdc_slot
                && let Some(ring) = self.pdc_pool.slot_mut(pdc_slot)
            {
                ring.write_block(&self.track_l[t_idx], &self.track_r[t_idx]);
            }

            for r_idx in r_start..r_end {
                let route = self.graphs[g_idx].routes[r_idx];
                if !route.pre_fader {
                    self.process_send_route(g_idx, t_idx, r_idx, route, auto_sample);
                }
            }

            if let Some(dst_u16) = trk.output_track_idx {
                let dst = dst_u16 as usize;
                if dst < track_len && dst != t_idx {
                    if trk.output_pdc_delay > 0
                        && let Some(slot) = trk.output_pdc_slot
                        && let Some(ring) = self.pdc_pool.slot(slot)
                    {
                        ring.read_delayed_add(
                            trk.output_pdc_delay,
                            &mut self.track_l[dst],
                            &mut self.track_r[dst],
                        );
                    } else {
                        for i in 0..RENDER_QUANTUM_SAMPLES {
                            self.track_l[dst][i] += self.track_l[t_idx][i];
                            self.track_r[dst][i] += self.track_r[t_idx][i];
                        }
                    }
                }
            }
        }

        // 6. Copy Master bus into output buffers, apply topology de-click, mix metronome,
        //    and enforce Master safety guard (NaN/Inf -> 0.0 + ±2.0 hard clamp).
        let master_idx = (self.graphs[g_idx].master_track_idx as usize).min(track_len - 1);
        let mut out_l = self.track_l[master_idx];
        let mut out_r = self.track_r[master_idx];

        if self.topology_declick_pending {
            let delta_l = if out_l[0].is_finite() {
                self.prev_master_last[0] - out_l[0]
            } else {
                0.0
            };
            let delta_r = if out_r[0].is_finite() {
                self.prev_master_last[1] - out_r[0]
            } else {
                0.0
            };
            for i in 0..RENDER_QUANTUM_SAMPLES {
                let scale = ((RENDER_QUANTUM_SAMPLES - 1 - i) as f32) * INV_QUANTUM;
                out_l[i] += delta_l * scale;
                out_r[i] += delta_r * scale;
            }
            self.topology_declick_pending = false;
        }

        if transport.is_playing && transport.metronome_enabled {
            let tempo_segs = self.graphs[g_idx].tempo_segments();
            let ts_num = self.graphs[g_idx].time_sig_num;
            let ts_den = self.graphs[g_idx].time_sig_den;
            for seg in &segments[..seg_count] {
                self.metronome.mix_segment(
                    tempo_segs,
                    ts_num,
                    ts_den,
                    seg.start_sample,
                    seg.offset,
                    seg.len,
                    transport.metronome_gain,
                    &mut out_l,
                    &mut out_r,
                );
            }
        }

        // Master safety guard (ADR 0001 §2.5.B.5 & ADR 0003 §2.6).
        for i in 0..RENDER_QUANTUM_SAMPLES {
            out_l[i] = self.guard_master_sample(out_l[i]);
            out_r[i] = self.guard_master_sample(out_r[i]);
        }

        self.prev_master_last = [
            out_l[RENDER_QUANTUM_SAMPLES - 1],
            out_r[RENDER_QUANTUM_SAMPLES - 1],
        ];
        self.has_processed_quantum = true;

        let copy_l = output[0].len().min(RENDER_QUANTUM_SAMPLES);
        let copy_r = output[1].len().min(RENDER_QUANTUM_SAMPLES);
        output[0][..copy_l].copy_from_slice(&out_l[..copy_l]);
        output[1][..copy_r].copy_from_slice(&out_r[..copy_r]);
    }

    #[inline]
    fn guard_master_sample(&mut self, s: f32) -> f32 {
        if !s.is_finite() {
            self.nan_guard_faults = self.nan_guard_faults.saturating_add(1);
            if self.config.debug_assert_finite {
                debug_assert!(false, "non-finite sample reached Master safety guard");
            }
            return 0.0;
        }
        let clamped = s.clamp(-MASTER_SAFETY_CEILING_LINEAR, MASTER_SAFETY_CEILING_LINEAR);
        canonical_f32(clamped)
    }

    /// Sends the note-ons and note-offs of one quantum. No note may hang: every note that
    /// starts is held until its end, the next jump of the timeline, or Stop.
    ///
    /// Returns the segments that start with a jump, one bit for each.
    fn play_notes(&mut self, g_idx: usize, segments: &[PlaybackSegment]) -> u32 {
        let mut note_ons = 0usize;
        let mut jumps = 0;
        for (seg_idx, seg) in segments.iter().enumerate() {
            let offset_of = |sample: i64| (seg.offset as i64 + sample - seg.start_sample) as u8;
            // A seek or a loop wrap.
            if self.next_song_sample.is_some_and(|s| s != seg.start_sample) {
                self.release_held_notes(seg.offset as u8, |n| !n.live);
                jumps |= 1 << seg_idx;
            }
            let end = seg.start_sample + seg.len as i64;
            self.next_song_sample = Some(end);

            let notes = self.graphs[g_idx].notes();
            let first = notes.partition_point(|n| i64::from(n.start_sample) < seg.start_sample);
            let last = notes.partition_point(|n| i64::from(n.start_sample) < end);
            for i in first..last {
                if note_ons >= MAX_NOTE_ONS_PER_QUANTUM {
                    break;
                }
                note_ons += 1;
                let note = self.graphs[g_idx].notes[i];
                let start = i64::from(note.start_sample);
                self.release_ended_notes(seg.start_sample, start, offset_of);
                self.start_note(g_idx, note, false, offset_of(start));
            }
            self.release_ended_notes(seg.start_sample, end - 1, offset_of);
        }
        jumps
    }

    /// After a graph swap: a track keeps what its MIDI effects do as long as they and the
    /// instrument stay the same. Otherwise everything that they play ends, and they start anew.
    fn reconcile_midi_chains(&mut self, g_idx: usize) {
        let mut kept = [false; MAX_TRACKS];
        for i in 0..self.midi_chains.len() {
            let Some(mut chain) = self.midi_chains[i].take() else {
                continue;
            };
            let next = self.graphs[g_idx]
                .find_track_idx(chain.track_id)
                .and_then(|t| self.compiled_midi_chain(g_idx, t));
            if let Some(next) = next
                && next.effects == chain.effects
                && next.instrument_id == chain.instrument_id
            {
                kept[next.track_idx] = true;
                self.midi_chains[i] = Some(MidiChain {
                    sounding: chain.sounding,
                    ..next
                });
                continue;
            }
            self.end_generated_notes(&mut chain, 0, true, true);
            for held in &mut self.held_notes {
                if held.is_some_and(|n| n.through_fx && n.track_id == chain.track_id) {
                    *held = None;
                }
            }
            self.drop_queued_notes(|track_id, _| track_id == chain.track_id);
        }

        for t_idx in 0..self.graphs[g_idx].track_len as usize {
            if kept[t_idx] {
                continue;
            }
            let Some(chain) = self.compiled_midi_chain(g_idx, t_idx) else {
                continue;
            };
            for &(id, kind) in chain.effects.iter().flatten() {
                with_midi_pool!(self, kind, pool => {
                    if let Some(slot) = pool.find_slot(id) {
                        pool.items[slot].reset();
                    }
                });
            }
            if let Some(free) = self.midi_chains.iter_mut().find(|c| c.is_none()) {
                *free = Some(chain);
            }
        }
    }

    fn compiled_midi_chain(&self, g_idx: usize, t_idx: usize) -> Option<MidiChain> {
        let graph = &self.graphs[g_idx];
        let track = &graph.tracks[t_idx];
        let instrument = &graph.plugins[graph.track_instrument(track)?];
        let mut effects = [None; MAX_PLUGINS_PER_TRACK];
        for (effect, p_idx) in effects.iter_mut().zip(graph.track_midi_fx(track)) {
            let plugin = &graph.plugins[p_idx];
            *effect = Some((plugin.plugin_id, plugin.builtin_kind));
        }
        effects[0]?;
        Some(MidiChain {
            track_id: track.track_id,
            track_idx: t_idx,
            effects,
            instrument_id: instrument.plugin_id,
            instrument_kind: instrument.builtin_kind,
            sounding: DownstreamNoteTracker::EMPTY,
        })
    }

    /// Takes the queued notes of every track through its MIDI effects, to its instrument.
    /// `jumps` has a bit for every segment where the song does not go on from the one before.
    fn run_midi_effects(
        &mut self,
        g_idx: usize,
        segments: &[PlaybackSegment],
        jumps: u32,
        is_playing: bool,
        auto_sample: u64,
    ) {
        let first_cut = core::mem::take(&mut self.midi_cut);
        for i in 0..self.midi_chains.len() {
            let Some(mut chain) = self.midi_chains[i] else {
                continue;
            };
            let track = self.graphs[g_idx].tracks[chain.track_idx];
            // A latched chord must not go on unheard.
            let is_muted = !track.audible && self.key_source_muted[chain.track_idx] != Some(false);
            let mask = track.midi_fx_mask;
            let first_plugin = track.plugin_range.start as usize;
            let effects = (0..u8::BITS as usize)
                .filter(|bit| mask & (1 << bit) != 0)
                .map(|bit| first_plugin + bit);

            for p_idx in effects.clone() {
                if let Some(slot) = self.plugin_pool_slot[p_idx] {
                    self.push_plugin_params(g_idx, p_idx, usize::from(slot), auto_sample, true);
                }
            }

            for (seg_idx, seg) in segments.iter().enumerate() {
                let mut cut = if seg_idx == 0 {
                    first_cut
                } else {
                    MidiCut::default()
                };
                cut.song |= is_muted || jumps & (1 << seg_idx) != 0;
                cut.latched |= is_muted;
                self.end_generated_notes(&mut chain, seg.offset as u8, cut.song, cut.live);

                self.run_midi_segment(g_idx, &mut chain, effects.clone(), *seg, is_playing, cut);
            }
            self.midi_chains[i] = Some(chain);
        }
        self.midi_queue_len = 0;
    }

    fn run_midi_segment(
        &mut self,
        g_idx: usize,
        chain: &mut MidiChain,
        effects: impl Iterator<Item = usize>,
        seg: PlaybackSegment,
        is_playing: bool,
        cut: MidiCut,
    ) {
        let [input, _] = &mut *self.midi_bufs;
        input.clear();
        for (track_id, event) in &self.midi_queue[..self.midi_queue_len] {
            let offset = usize::from(event.offset);
            if *track_id == chain.track_id && (seg.offset..seg.offset + seg.len).contains(&offset) {
                input.push(*event);
            }
        }

        let graph = &self.graphs[g_idx];
        let beats_per_bar =
            4.0 * f64::from(graph.time_sig_num.max(1)) / f64::from(graph.time_sig_den.max(1));
        for p_idx in effects {
            let Some(slot) = self.plugin_pool_slot[p_idx].map(usize::from) else {
                continue;
            };
            let plugin = self.graphs[g_idx].plugins[p_idx];
            // The arpeggiator takes the tempo and the parameters at the start of the quantum, as
            // its renders always did. For the others it does not matter where the quanta begin.
            let is_exact = is_playing && plugin.builtin_kind != BuiltinPluginKind::Arp;
            let is_moving = is_exact && self.has_moving_params(g_idx, p_idx, plugin.plugin_id);
            self.midi_bufs[1].clear();
            let mut first = 0;
            let mut rest = seg;
            let mut cut = cut;
            while rest.len > 0 {
                if is_moving {
                    let at = rest.start_sample.clamp(0, MAX_SONG_SAMPLES as i64) as u64;
                    self.push_plugin_params(g_idx, p_idx, slot, at, true);
                }
                let tempo_segments = self.graphs[g_idx].tempo_segments();
                let events = &self.midi_bufs[0].as_slice()[first..];
                let mut len = rest.len;
                if is_exact {
                    let next = tempo_segments
                        .partition_point(|s| s.start_sample as i64 <= rest.start_sample);
                    if let Some(next) = tempo_segments.get(next) {
                        let until = next.start_sample as i64 - rest.start_sample;
                        len = until.min(len as i64) as usize;
                    }
                }
                if is_moving {
                    let mut offsets = events.iter().map(|e| usize::from(e.offset));
                    if let Some(next) = offsets.find(|&o| o > rest.offset) {
                        len = len.min(next - rest.offset);
                    }
                }
                let end = rest.offset + len;
                let last = first + events.partition_point(|e| usize::from(e.offset) < end);
                let (bpm, beat) = tempo_at(tempo_segments, rest.start_sample);
                let block = MidiBlock {
                    offset: rest.offset as u8,
                    len: len as u8,
                    bpm,
                    beat: is_playing.then_some(beat),
                    song_sample: is_playing.then_some(rest.start_sample),
                    beats_per_bar,
                    cut: core::mem::take(&mut cut),
                    seed: seed_of(plugin.plugin_id),
                };
                let [input, output] = &mut *self.midi_bufs;
                with_midi_pool!(self, plugin.builtin_kind, pool => {
                    pool.items[slot].process_midi(
                        &block,
                        &input.as_slice()[first..last],
                        output,
                        &mut self.next_note_id,
                    );
                });
                first = last;
                rest.offset = end;
                rest.start_sample += len as i64;
                rest.len -= len;
            }
            self.midi_bufs.swap(0, 1);
        }

        for e in 0..self.midi_bufs[0].as_slice().len() {
            let event = self.midi_bufs[0].as_slice()[e];
            self.play_generated_note(chain, event);
        }
    }

    /// Sends what comes out of the last MIDI effect to the instrument.
    fn play_generated_note(&mut self, chain: &mut MidiChain, event: MidiEvent) {
        match event.kind {
            NoteEvent::On { note_id, pitch, .. } => {
                if chain.sounding.is_full()
                    && let Some(oldest) = chain.sounding.oldest()
                {
                    self.end_generated_note(chain, oldest, event.offset);
                }
                self.make_room_for_voice();
                let restrikes = chain.instrument_kind == BuiltinPluginKind::Sampler;
                chain.sounding.start(note_id, pitch, event.live, restrikes);
                self.send_generated(chain, event.offset, event.kind);
            }
            NoteEvent::Off { note_id } => self.end_generated_note(chain, note_id, event.offset),
        }
    }

    fn end_generated_note(&mut self, chain: &mut MidiChain, note_id: u32, offset: u8) {
        if let Some(voice) = chain.sounding.end(note_id) {
            self.send_generated(chain, offset, NoteEvent::Off { note_id: voice });
        }
    }

    fn end_generated_notes(&mut self, chain: &mut MidiChain, offset: u8, song: bool, live: bool) {
        let mut sounding = chain.sounding;
        sounding.end_all(song, live, |note_id| {
            self.send_generated(chain, offset, NoteEvent::Off { note_id });
        });
        chain.sounding = sounding;
    }

    fn send_generated(&mut self, chain: &MidiChain, offset: u8, event: NoteEvent) {
        self.send_to_instrument(chain.instrument_kind, chain.instrument_id, offset, event);
    }

    /// Notes that MIDI effects have started and not ended.
    pub fn generated_note_count(&self) -> usize {
        self.midi_chains
            .iter()
            .flatten()
            .map(|c| c.sounding.len())
            .sum()
    }

    /// Whether a note of `track_id` can go to its MIDI effects, and every note that is held can
    /// still end there in the same quantum.
    fn has_room_in_midi_queue(&self, track_id: EntityId) -> bool {
        let held = |of_track: bool| {
            self.held_notes
                .iter()
                .flatten()
                .filter(|n| n.through_fx && (!of_track || n.track_id == track_id))
                .count()
        };
        let queued = &self.midi_queue[..self.midi_queue_len];
        let queued_of_track = queued.iter().filter(|(id, _)| *id == track_id).count();
        queued.len() + held(false) + 2 <= MAX_QUEUED_MIDI_EVENTS
            && queued_of_track + held(true) + 2 <= MAX_MIDI_EVENTS_PER_QUANTUM
    }

    fn drop_queued_notes(&mut self, which: impl Fn(EntityId, &MidiEvent) -> bool) {
        let mut len = 0;
        for i in 0..self.midi_queue_len {
            let (track_id, event) = self.midi_queue[i];
            if !which(track_id, &event) {
                self.midi_queue[len] = (track_id, event);
                len += 1;
            }
        }
        self.midi_queue_len = len;
    }

    /// Releases the held notes that end at or before `until`.
    fn release_ended_notes(
        &mut self,
        segment_start: i64,
        until: i64,
        offset_of: impl Fn(i64) -> u8,
    ) {
        for i in 0..self.held_notes.len() {
            if let Some(note) = self.held_notes[i]
                && !note.live
                && i64::from(note.end_sample) <= until
            {
                let end = i64::from(note.end_sample).max(segment_start);
                self.held_notes[i] = None;
                self.send_note(
                    note,
                    offset_of(end),
                    NoteEvent::Off {
                        note_id: note.note_id,
                    },
                );
            }
        }
    }

    fn release_held_notes(&mut self, offset: u8, which: impl Fn(&HeldNote) -> bool) {
        for i in 0..self.held_notes.len() {
            if let Some(note) = self.held_notes[i]
                && which(&note)
            {
                self.held_notes[i] = None;
                self.send_note(
                    note,
                    offset,
                    NoteEvent::Off {
                        note_id: note.note_id,
                    },
                );
            }
        }
    }

    /// Plays a note by hand on a track's instrument, or releases it when `velocity` is 0.
    ///
    /// It sounds from the next quantum on, whether or not the transport moves. Stop, loop
    /// wraps and edits to other notes leave it alone; a seek silences it like everything else.
    pub fn live_note(&mut self, track_id: EntityId, pitch: u8, velocity: u8) {
        // One key cannot sound twice, so a repeated note-on starts the note again. Releasing at
        // the end of the quantum keeps a tap audible whose on and off arrive together.
        self.release_held_notes(LIVE_RELEASE_OFFSET, |n| {
            n.live && n.track_id == track_id && n.pitch == pitch
        });
        let g_idx = self.active_graph_idx;
        if velocity > 0
            && pitch < 128
            && let Some(track_idx) = self.graphs[g_idx].find_track_idx(track_id)
        {
            let note = CompiledNote {
                start_sample: 0,
                length_samples: 0,
                track_idx: track_idx as u8,
                pitch,
                velocity: velocity.min(127),
            };
            self.start_note(g_idx, note, true, 0);
        }
    }

    /// Releases every note that is played by hand, and those that a MIDI effect latched.
    pub fn release_live_notes(&mut self) {
        self.release_held_notes(LIVE_RELEASE_OFFSET, |n| n.live);
        self.drop_queued_notes(|_, event| event.live);
        self.midi_cut.live = true;
        self.midi_cut.latched = true;
    }

    fn start_note(&mut self, g_idx: usize, note: CompiledNote, live: bool, offset: u8) {
        let graph = &self.graphs[g_idx];
        let track = &graph.tracks[usize::from(note.track_idx)];
        let Some(p_idx) = graph.track_instrument(track) else {
            return;
        };
        let plugin = &graph.plugins[p_idx];
        let through_fx = track.midi_fx_mask != 0;
        if through_fx && !self.has_room_in_midi_queue(track.track_id) {
            return;
        }
        let held = HeldNote {
            note_id: self.next_note_id,
            track_id: track.track_id,
            plugin_id: plugin.plugin_id,
            plugin_kind: plugin.builtin_kind,
            pitch: note.pitch,
            live,
            through_fx,
            start_sample: note.start_sample,
            end_sample: note.end_sample(),
        };
        self.next_note_id = self.next_note_id.wrapping_add(1);

        if !through_fx {
            self.make_room_for_voice();
        }
        let slot = match self.held_notes.iter().position(Option::is_none) {
            Some(free) => free,
            None => {
                let oldest = self.held_notes.iter().flatten().map(|n| n.note_id).min();
                self.release_held_notes(offset, |n| Some(n.note_id) == oldest);
                match self.held_notes.iter().position(Option::is_none) {
                    Some(free) => free,
                    None => return,
                }
            }
        };
        self.held_notes[slot] = Some(held);
        self.send_note(
            held,
            offset,
            NoteEvent::On {
                note_id: held.note_id,
                pitch: note.pitch,
                velocity: note.velocity,
            },
        );
    }

    /// Keeps all instruments together within `MAX_INSTRUMENT_VOICES`: released voices go
    /// first, then the oldest.
    fn make_room_for_voice(&mut self) {
        let voices = self.active_instrument_voices();
        if voices < MAX_INSTRUMENT_VOICES {
            return;
        }
        let synths = self
            .synth_pool
            .occupied()
            .filter_map(|s| s.first_to_steal());
        let drums = self
            .drums_pool
            .occupied()
            .filter_map(|d| d.first_to_steal());
        let samplers = self
            .sampler_pool
            .occupied()
            .filter_map(|s| s.first_to_steal());
        if let Some((_, note_id)) = synths.chain(drums).chain(samplers).min() {
            self.synth_pool.occupied().for_each(|s| s.kill(note_id));
            self.drums_pool.occupied().for_each(|d| d.kill(note_id));
            self.sampler_pool.occupied().for_each(|s| s.kill(note_id));
        }
    }

    /// Voices that sound in all instruments, released ones included.
    pub fn active_instrument_voices(&mut self) -> usize {
        self.synth_pool
            .occupied()
            .map(|s| s.active_voices())
            .chain(self.drums_pool.occupied().map(|d| d.active_voices()))
            .chain(self.sampler_pool.occupied().map(|s| s.active_voices()))
            .sum()
    }

    /// Notes between their note-on and their note-off.
    pub fn held_note_count(&self) -> usize {
        self.held_notes.iter().flatten().count()
    }

    fn send_note(&mut self, note: HeldNote, offset: u8, event: NoteEvent) {
        if !note.through_fx {
            self.send_to_instrument(note.plugin_kind, note.plugin_id, offset, event);
            return;
        }
        // `start_note` leaves room for the end of every note.
        debug_assert!(self.midi_queue_len < MAX_QUEUED_MIDI_EVENTS);
        if let Some(entry) = self.midi_queue.get_mut(self.midi_queue_len) {
            let live = note.live;
            *entry = (
                note.track_id,
                MidiEvent {
                    offset,
                    kind: event,
                    live,
                },
            );
            self.midi_queue_len += 1;
        }
    }

    fn send_to_instrument(
        &mut self,
        kind: BuiltinPluginKind,
        plugin_id: EntityId,
        offset: u8,
        event: NoteEvent,
    ) {
        with_pool!(self, kind, pool => {
            if let Some(slot) = pool.find_slot(plugin_id) {
                pool.items[slot].note_event(offset, event);
            }
        }, ());
    }

    /// After a graph swap: a held note goes on if it is still there, with its new end. So does
    /// one that moved a little, as a groove does, and still spans the playhead. One that is
    /// played by hand only needs its instrument.
    /// Otherwise it was deleted, moved, muted or lost its instrument, and is released.
    fn reconcile_held_notes(&mut self) {
        for i in 0..self.held_notes.len() {
            let Some(held) = self.held_notes[i] else {
                continue;
            };
            let graph = &self.graphs[self.active_graph_idx];
            let span = graph
                .find_track_idx(held.track_id)
                .filter(|&t| (graph.tracks[t].midi_fx_mask != 0) == held.through_fx)
                .filter(|&t| {
                    graph
                        .track_instrument(&graph.tracks[t])
                        .is_some_and(|p| graph.plugins[p].plugin_id == held.plugin_id)
                })
                .and_then(|t| {
                    if held.live {
                        return Some((held.start_sample, held.end_sample));
                    }
                    let notes = graph.notes();
                    let is_alike =
                        |n: &&CompiledNote| usize::from(n.track_idx) == t && n.pitch == held.pitch;
                    let first = notes.partition_point(|n| n.start_sample < held.start_sample);
                    let same = notes[first..]
                        .iter()
                        .take_while(|n| n.start_sample == held.start_sample)
                        .find(is_alike);
                    // A note that starts from the playhead on will start by itself.
                    let playhead = u32::try_from(self.next_song_sample.unwrap_or(0)).unwrap_or(0);
                    let earliest = held.start_sample.saturating_sub(MAX_HELD_NOTE_MOVE_SAMPLES);
                    let latest = held.start_sample.saturating_add(MAX_HELD_NOTE_MOVE_SAMPLES);
                    let moved = || {
                        let first = notes.partition_point(|n| n.start_sample < earliest);
                        notes[first..]
                            .iter()
                            .take(MAX_MOVED_NOTE_CANDIDATES)
                            .take_while(|n| n.start_sample < playhead && n.start_sample <= latest)
                            .filter(|n| is_alike(n) && n.end_sample() > playhead)
                            .filter(|n| {
                                // Not a note that sounds already.
                                !self.held_notes.iter().flatten().any(|other| {
                                    other.track_id == held.track_id
                                        && other.pitch == held.pitch
                                        && other.start_sample == n.start_sample
                                        && !other.live
                                })
                            })
                            .min_by_key(|n| n.start_sample.abs_diff(held.start_sample))
                    };
                    same.or_else(moved)
                        .map(|n| (n.start_sample, n.end_sample()))
                });
            match span {
                Some((start_sample, end_sample)) => {
                    self.held_notes[i] = Some(HeldNote {
                        start_sample,
                        end_sample,
                        ..held
                    });
                }
                None => {
                    self.held_notes[i] = None;
                    self.send_note(
                        held,
                        0,
                        NoteEvent::Off {
                            note_id: held.note_id,
                        },
                    );
                }
            }
        }
    }

    fn mix_clips_for_segment(
        &mut self,
        g_idx: usize,
        seg: PlaybackSegment,
        voices: &dyn VoiceSource,
    ) {
        let seg_end_i64 = seg.start_sample + (seg.len as i64);
        if seg_end_i64 <= 0 || seg.start_sample >= MAX_SONG_SAMPLES as i64 {
            return;
        }
        let seg_u_start = seg.start_sample.max(0) as u64;
        let seg_u_end = (seg_end_i64 as u64).min(MAX_SONG_SAMPLES);
        if seg_u_start >= seg_u_end {
            return;
        }

        // Collect overlapping clips bounded by MAX_SIMULTANEOUS_VOICES (64) using voice_priority_rank.
        let mut active_indices = [0u16; MAX_SIMULTANEOUS_VOICES];
        let mut active_prios = [u32::MAX; MAX_SIMULTANEOUS_VOICES];
        let mut active_count = 0usize;

        let clip_len = self.graphs[g_idx].clip_len as usize;
        for c_idx in 0..clip_len {
            let clip = self.graphs[g_idx].clips[c_idx];
            if clip.end_sample <= seg_u_start || clip.start_sample >= seg_u_end {
                continue;
            }
            if active_count < MAX_SIMULTANEOUS_VOICES {
                active_indices[active_count] = c_idx as u16;
                active_prios[active_count] = clip.voice_priority_rank;
                active_count += 1;
            } else {
                // Keep lowest voice_priority_rank (highest priority).
                let mut worst_pos = 0usize;
                let mut worst_prio = active_prios[0];
                for (j, &prio) in active_prios.iter().enumerate().skip(1) {
                    if prio > worst_prio {
                        worst_prio = prio;
                        worst_pos = j;
                    }
                }
                if clip.voice_priority_rank < worst_prio {
                    active_indices[worst_pos] = c_idx as u16;
                    active_prios[worst_pos] = clip.voice_priority_rank;
                }
            }
        }

        for &c_u16 in &active_indices[..active_count] {
            let clip = self.graphs[g_idx].clips[c_u16 as usize];
            let t_idx = clip.track_idx as usize;
            if t_idx >= MAX_TRACKS {
                continue;
            }

            let ov_start = seg_u_start.max(clip.start_sample);
            let ov_end = seg_u_end.min(clip.end_sample);
            if ov_start >= ov_end {
                continue;
            }
            let n = (ov_end - ov_start) as usize;
            let q_off = seg.offset + ((ov_start as i64 - seg.start_sample) as usize);

            let effective_gain_db = self
                .get_override(ParamOverrideTarget::ClipGain(clip.clip_id))
                .map_or(clip.gain_db, |v| {
                    v.clamp(MIN_CLIP_GAIN_DB, MAX_CLIP_GAIN_DB)
                });
            let clip_gain = db_to_linear(effective_gain_db);
            if clip_gain == 0.0 {
                continue;
            }

            self.scratch_l[..n].fill(0.0);
            self.scratch_r[..n].fill(0.0);

            let has_audio = voices.read_clip(
                &clip,
                ov_start,
                q_off,
                &mut self.scratch_l[..n],
                &mut self.scratch_r[..n],
            );
            if !has_audio {
                continue;
            }

            let total_clip_len = clip.end_sample - clip.start_sample;
            let fade_in = clip.fade_in_samples;
            let fade_out = clip.fade_out_samples;
            let fade_out_start = total_clip_len.saturating_sub(u64::from(fade_out));
            let rel_start = ov_start - clip.start_sample;

            let no_fades_in_range = (fade_in == 0 || rel_start >= u64::from(fade_in))
                && (fade_out == 0 || rel_start + (n as u64) <= fade_out_start);

            if no_fades_in_range && clip_gain == 1.0 {
                for k in 0..n {
                    self.track_l[t_idx][q_off + k] += self.scratch_l[k];
                    self.track_r[t_idx][q_off + k] += self.scratch_r[k];
                }
            } else if no_fades_in_range {
                for k in 0..n {
                    self.track_l[t_idx][q_off + k] += self.scratch_l[k] * clip_gain;
                    self.track_r[t_idx][q_off + k] += self.scratch_r[k] * clip_gain;
                }
            } else {
                for k in 0..n {
                    let pos = rel_start + (k as u64);
                    let mut g = clip_gain;
                    if fade_in > 0 && pos < u64::from(fade_in) {
                        g *= equal_power_fade_in(pos as u32, fade_in);
                    }
                    if fade_out > 0 && pos >= fade_out_start {
                        g *= equal_power_fade_out((pos - fade_out_start) as u32, fade_out);
                    }
                    self.track_l[t_idx][q_off + k] += self.scratch_l[k] * g;
                    self.track_r[t_idx][q_off + k] += self.scratch_r[k] * g;
                }
            }
        }
    }

    fn process_track_plugin(
        &mut self,
        g_idx: usize,
        t_idx: usize,
        p_idx: usize,
        plugin: CompiledPlugin,
        auto_sample: u64,
    ) {
        if plugin.builtin_kind.is_midi_effect() {
            return;
        }
        let has_key = plugin.sidechain.src_track_idx.is_some();
        let transition = self.plugin_transitions[p_idx];
        if transition == PluginTransition::SteadyBypassed {
            return;
        }
        let Some(slot_u16) = self.plugin_pool_slot[p_idx] else {
            return;
        };
        let slot = slot_u16 as usize;

        // Push per-quantum parameter targets (override > automation > compiled param).
        if transition != PluginTransition::FadeOutToBypass {
            let immediate = transition == PluginTransition::FadeInFromBypass;
            self.push_plugin_params(g_idx, p_idx, slot, auto_sample, immediate);
        }

        with_pool!(
            self, plugin.builtin_kind,
            pool => pool.items[slot].set_tempo(self.tempo_bpm, self.song_beat), ()
        );

        // The input is ahead of the output of a plugin with latency, so mixing them would comb.
        // It switches at once instead, and the master de-click covers the step.
        let latency_samples = with_pool!(
            self, plugin.builtin_kind,
            pool => pool.items[slot].descriptor().latency_samples as usize, 0
        );
        match transition {
            PluginTransition::SteadyBypassed => {}
            PluginTransition::FadeInFromBypass if latency_samples > 0 => {
                self.run_pool_dsp(plugin.builtin_kind, slot, t_idx, has_key);
                // Nothing comes out before the latency is over, and then the signal would cut in.
                let fade_len = RENDER_QUANTUM_SAMPLES.saturating_sub(latency_samples);
                for i in 0..fade_len {
                    let gain = (i as f32 + 1.0) / fade_len as f32;
                    self.track_l[t_idx][latency_samples + i] *= gain;
                    self.track_r[t_idx][latency_samples + i] *= gain;
                }
                self.plugin_transitions[p_idx] = PluginTransition::SteadyActive;
            }
            PluginTransition::FadeOutToBypass if latency_samples > 0 => {
                self.release_bypassed_plugin(p_idx, plugin.builtin_kind, slot);
            }
            PluginTransition::SteadyActive => {
                self.run_pool_dsp(plugin.builtin_kind, slot, t_idx, has_key);
            }
            PluginTransition::FadeInFromBypass => {
                self.scratch_l.copy_from_slice(&self.track_l[t_idx]);
                self.scratch_r.copy_from_slice(&self.track_r[t_idx]);
                self.run_pool_dsp(plugin.builtin_kind, slot, t_idx, has_key);
                for i in 0..RENDER_QUANTUM_SAMPLES {
                    let wet_w = (i as f32 + 1.0) * INV_QUANTUM;
                    let dry_w = 1.0 - wet_w;
                    self.track_l[t_idx][i] =
                        self.scratch_l[i] * dry_w + self.track_l[t_idx][i] * wet_w;
                    self.track_r[t_idx][i] =
                        self.scratch_r[i] * dry_w + self.track_r[t_idx][i] * wet_w;
                }
                self.plugin_transitions[p_idx] = PluginTransition::SteadyActive;
            }
            PluginTransition::FadeOutToBypass => {
                self.scratch_l.copy_from_slice(&self.track_l[t_idx]);
                self.scratch_r.copy_from_slice(&self.track_r[t_idx]);
                self.run_pool_dsp(plugin.builtin_kind, slot, t_idx, has_key);
                for i in 0..RENDER_QUANTUM_SAMPLES {
                    let dry_w = (i as f32 + 1.0) * INV_QUANTUM;
                    let wet_w = 1.0 - dry_w;
                    self.track_l[t_idx][i] =
                        self.scratch_l[i] * dry_w + self.track_l[t_idx][i] * wet_w;
                    self.track_r[t_idx][i] =
                        self.scratch_r[i] * dry_w + self.track_r[t_idx][i] * wet_w;
                }
                self.release_bypassed_plugin(p_idx, plugin.builtin_kind, slot);
            }
        }
    }

    fn push_plugin_params(
        &mut self,
        g_idx: usize,
        p_idx: usize,
        slot: usize,
        auto_sample: u64,
        immediate: bool,
    ) {
        let plugin = self.graphs[g_idx].plugins[p_idx];
        let moving = self.has_moving_params(g_idx, p_idx, plugin.plugin_id);
        for pp_idx in plugin.param_range.as_range() {
            let pp = self.graphs[g_idx].plugin_params[pp_idx];
            let val = if moving {
                self.resolve_plugin_param_value(
                    g_idx,
                    p_idx,
                    plugin.plugin_id,
                    pp.param_id,
                    pp.value,
                    auto_sample,
                )
            } else {
                pp.value
            };
            self.set_pool_param(plugin.builtin_kind, slot, pp.param_id, val, immediate);
        }
    }

    /// Nothing may stay frozen in a bypassed plugin: voices would count as sounding, and an old
    /// tail would come back with the plugin.
    fn release_bypassed_plugin(&mut self, p_idx: usize, kind: BuiltinPluginKind, slot: usize) {
        self.plugin_transitions[p_idx] = PluginTransition::SteadyBypassed;
        self.plugin_pool_slot[p_idx] = None;
        with_pool!(self, kind, pool => pool.release(slot), ());
    }

    /// Puts the key of a plugin in `key`, and makes the earlier of key and input wait for the
    /// other (PRD 0016 §2.1c).
    fn align_sidechain(&mut self, t_idx: usize, sc: CompiledSidechain) {
        let Some(src) = sc.src_track_idx.map(usize::from) else {
            return;
        };
        if let Some(slot) = sc.input_pdc_slot
            && let Some(ring) = self.pdc_pool.slot_mut(slot)
        {
            let (left, right) = (&mut self.track_l[t_idx], &mut self.track_r[t_idx]);
            ring.write_block(left, right);
            ring.read_delayed_into(sc.input_pdc_delay, left, right);
        }

        let [key_l, key_r] = &mut self.key;
        if let Some(slot) = sc.key_pdc_slot
            && let Some(ring) = self.pdc_pool.slot(slot)
        {
            ring.read_delayed_into(sc.key_pdc_delay, key_l, key_r);
        } else {
            [*key_l, *key_r] = self.key_source[src];
        }
        if !sc.pre_fader {
            let [start, end] = self.key_ramps[src];
            apply_channel_gain_ramp(key_l, start.0, end.0);
            apply_channel_gain_ramp(key_r, start.1, end.1);
        }
    }

    #[inline]
    fn run_pool_dsp(&mut self, kind: BuiltinPluginKind, slot: usize, t_idx: usize, has_key: bool) {
        let left = &mut self.track_l[t_idx];
        let right = &mut self.track_r[t_idx];
        if has_key {
            let [key_l, key_r] = &self.key;
            with_pool!(
                self, kind,
                pool => pool.items[slot].process_stereo_sidechain(left, right, key_l, key_r), ()
            );
        } else {
            with_pool!(self, kind, pool => pool.items[slot].process_stereo(left, right), ());
        }
    }

    fn process_send_route(
        &mut self,
        g_idx: usize,
        src_t_idx: usize,
        r_idx: usize,
        route: CompiledRoute,
        auto_sample: u64,
    ) {
        let dst = route.dst_track_idx as usize;
        let track_len = self.graphs[g_idx].track_len as usize;
        if dst >= track_len || dst == src_t_idx {
            return;
        }

        let g_end = self.compute_route_target_gain(g_idx, r_idx, auto_sample);
        let g_start = if let Some(s_idx) = self.route_smooth_idx[r_idx]
            && let Some(st) = self.route_smooth[s_idx as usize]
        {
            st.gain_lin
        } else {
            g_end
        };

        if let Some(s_idx) = self.route_smooth_idx[r_idx] {
            self.route_smooth[s_idx as usize] = Some(RouteSmoothState {
                route_id: route.route_id,
                gain_lin: g_end,
            });
        }

        if g_start == 0.0 && g_end == 0.0 {
            return;
        }

        let use_pdc = route.pdc_delay > 0 && route.pdc_slot.is_some();
        if use_pdc
            && let Some(slot) = route.pdc_slot
            && let Some(ring) = self.pdc_pool.slot(slot)
        {
            ring.read_delayed_into(route.pdc_delay, &mut self.scratch_l, &mut self.scratch_r);
            accumulate_with_gain_ramp(
                &self.scratch_l,
                &self.scratch_r,
                g_start,
                g_end,
                &mut self.track_l[dst],
                &mut self.track_r[dst],
            );
        } else {
            // Direct send from src_t_idx into dst (guaranteed dst != src_t_idx).
            self.scratch_l.copy_from_slice(&self.track_l[src_t_idx]);
            self.scratch_r.copy_from_slice(&self.track_r[src_t_idx]);
            accumulate_with_gain_ramp(
                &self.scratch_l,
                &self.scratch_r,
                g_start,
                g_end,
                &mut self.track_l[dst],
                &mut self.track_r[dst],
            );
        }
    }
}

/// Evaluates a compiled automation lane at `sample` in `O(log N)` with zero heap allocations.
pub fn eval_automation_lane(
    graph: &CompiledGraph,
    lane: &CompiledAutomationLane,
    sample: u64,
) -> Option<f32> {
    let pts = graph.lane_points(lane);
    if pts.is_empty() {
        return None;
    }
    if sample <= pts[0].sample_frame {
        return Some(pts[0].value);
    }
    let last = pts.len() - 1;
    if sample >= pts[last].sample_frame {
        return Some(pts[last].value);
    }

    let idx = match pts.binary_search_by_key(&sample, |p| p.sample_frame) {
        Ok(i) => return Some(pts[i].value),
        Err(next) => next - 1,
    };

    let p0 = pts[idx];
    let p1 = pts[idx + 1];
    if p0.curve == AutomationCurve::Step {
        return Some(p0.value);
    }
    let span = p1.sample_frame.saturating_sub(p0.sample_frame);
    if span == 0 {
        return Some(p1.value);
    }
    let t = (sample - p0.sample_frame) as f64 / (span as f64);
    Some(p0.value + (p1.value - p0.value) * p0.curve.shape(t) as f32)
}

/// A number for the random choices of a plugin.
fn seed_of(plugin_id: EntityId) -> u64 {
    let id = u128::from_be_bytes(*plugin_id.as_bytes());
    (id >> 64) as u64 ^ id as u64
}

/// Tempo in BPM and song position in quarter notes at `sample`, which is negative in a count-in.
fn tempo_at(segments: &[TempoSegment], sample: i64) -> (f32, f64) {
    let next = segments.partition_point(|s| s.start_sample as i64 <= sample);
    let Some(segment) = segments.get(next.saturating_sub(1)) else {
        return (120.0, 0.0);
    };
    let bpm = f64::from(segment.bpm_milli) * 0.001;
    let seconds =
        (sample - segment.start_sample as i64) as f64 / f64::from(CANONICAL_SAMPLE_RATE_HZ);
    let beat = segment.start_tick as f64 / f64::from(PPQ) + seconds * bpm / 60.0;
    (bpm as f32, beat)
}

fn build_playback_segments(transport: &QuantumTransport) -> ([PlaybackSegment; 4], usize) {
    let mut segs = [PlaybackSegment::default(); 4];
    if !transport.is_playing {
        return (segs, 0);
    }

    let loop_active = transport.loop_enabled && transport.loop_end > transport.loop_start;
    if !loop_active {
        segs[0] = PlaybackSegment {
            offset: 0,
            len: RENDER_QUANTUM_SAMPLES,
            start_sample: transport.transport_sample,
        };
        return (segs, 1);
    }

    let mut cur_sample = transport.transport_sample;
    let mut offset = 0usize;
    let mut rem = RENDER_QUANTUM_SAMPLES;
    let mut count = 0usize;
    let loop_start = transport.loop_start as i64;
    let loop_end = transport.loop_end as i64;

    while rem > 0 && count < segs.len() {
        if cur_sample < loop_end && cur_sample + (rem as i64) > loop_end {
            let first = (loop_end - cur_sample) as usize;
            segs[count] = PlaybackSegment {
                offset,
                len: first,
                start_sample: cur_sample,
            };
            count += 1;
            offset += first;
            rem -= first;
            cur_sample = loop_start;
        } else {
            segs[count] = PlaybackSegment {
                offset,
                len: rem,
                start_sample: cur_sample,
            };
            count += 1;
            break;
        }
    }

    (segs, count)
}

#[inline]
fn apply_channel_gain_ramp(buf: &mut [f32; RENDER_QUANTUM_SAMPLES], g_start: f32, g_end: f32) {
    if g_start == g_end {
        if g_end == 0.0 {
            buf.fill(0.0);
        } else if g_end != 1.0 {
            for s in buf.iter_mut() {
                *s *= g_end;
            }
        }
        return;
    }

    let step = (g_end - g_start) * INV_QUANTUM;
    let mut g = g_start;
    for s in buf.iter_mut() {
        g += step;
        *s *= g;
    }
}

#[inline]
fn accumulate_with_gain_ramp(
    src_l: &[f32; RENDER_QUANTUM_SAMPLES],
    src_r: &[f32; RENDER_QUANTUM_SAMPLES],
    g_start: f32,
    g_end: f32,
    dst_l: &mut [f32; RENDER_QUANTUM_SAMPLES],
    dst_r: &mut [f32; RENDER_QUANTUM_SAMPLES],
) {
    if g_start == g_end {
        if g_end == 1.0 {
            for i in 0..RENDER_QUANTUM_SAMPLES {
                dst_l[i] += src_l[i];
                dst_r[i] += src_r[i];
            }
        } else {
            for i in 0..RENDER_QUANTUM_SAMPLES {
                dst_l[i] += src_l[i] * g_end;
                dst_r[i] += src_r[i] * g_end;
            }
        }
        return;
    }

    let step = (g_end - g_start) * INV_QUANTUM;
    let mut g = g_start;
    for i in 0..RENDER_QUANTUM_SAMPLES {
        g += step;
        dst_l[i] += src_l[i] * g;
        dst_r[i] += src_r[i] * g;
    }
}
