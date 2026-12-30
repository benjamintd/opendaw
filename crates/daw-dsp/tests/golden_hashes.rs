//! Bit-exact Golden Audio Hash suite & manifest generator (ADR 0006 Pillar 3.3).
//!
//! - Normal `cargo test`: strictly read-only drift check against `fixtures/golden/manifest_v1.json`.
//! - `UPDATE_GOLDEN=1 cargo test -p daw-dsp --features test-plugins --release`:
//!   regenerates `fixtures/golden/manifest_v1.json` plus deterministic `.dgrf`, `.song.json`,
//!   and raw planar `.pcmf32le` fixture assets consumed identically by Chunk 5 (`worklet_golden.mjs`)
//!   and Chunk 8a (`daw-cli render`).

use daw_dsp::{
    AssetReader, EngineConfig, OfflineRenderer, Sha256, hash_planar_stereo_f32, sha256_hex,
};
use daw_graph::{CompileOptions, CompiledGraph, compile_into, encode_graph_into};
use daw_model::drum_kit::{pad_param, pad_setting};
use daw_model::limits::CANONICAL_SAMPLE_RATE_HZ;
use daw_model::plugins::{
    URI_BUILTIN_ARP, URI_BUILTIN_CHORD, URI_BUILTIN_COMP, URI_BUILTIN_DELAY, URI_BUILTIN_DRIVE,
    URI_BUILTIN_DRUMS, URI_BUILTIN_EQ4, URI_BUILTIN_FILTER, URI_BUILTIN_GATE, URI_BUILTIN_LIMITER,
    URI_BUILTIN_MOD, URI_BUILTIN_NOTE_LENGTH, URI_BUILTIN_REVERB, URI_BUILTIN_SAMPLER,
    URI_BUILTIN_SCALE, URI_BUILTIN_SYNTH, URI_BUILTIN_TAPE, URI_BUILTIN_UTILITY,
    URI_BUILTIN_VELOCITY, arp_params, chord_params, comp_params, delay_params, drive_params,
    drum_params, eq4_params, filter_params, gate_params, limiter_params, mod_params,
    note_length_params, reverb_params, sampler_params, scale_params, synth_params, tape_params,
    utility_params, velocity_params,
};
use daw_model::{
    AssetHash, AudioAsset, AudioCodec, AutomationCurve, AutomationPoint, AutomationTarget, Clip,
    ClipKind, EntityId, FiniteF32, Groove, GrooveMode, GrooveStep, Note, PluginInstance, Rank,
    SongMeta, SongState, TempoEvent, TimelinePos, Track, TrackKind,
};
use serde_json::Value;
#[cfg(feature = "test-plugins")]
use serde_json::json;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

fn id(n: u8) -> EntityId {
    let mut b = [0u8; 16];
    b[0] = 0x01;
    b[15] = n;
    EntityId::from_bytes(b)
}

fn asset_hash(tag: u8) -> AssetHash {
    let mut b = [0u8; 32];
    b[0] = 0xAA;
    b[31] = tag;
    AssetHash::from_bytes(b)
}

struct GoldenAssetStore {
    assets: BTreeMap<AssetHash, (u8, Vec<f32>, Vec<f32>)>,
}

impl GoldenAssetStore {
    fn new() -> Self {
        Self {
            assets: BTreeMap::new(),
        }
    }

    fn insert(&mut self, hash: AssetHash, channels: u8, left: Vec<f32>, right: Vec<f32>) {
        assert_eq!(left.len(), right.len());
        self.assets.insert(hash, (channels, left, right));
    }
}

impl AssetReader for GoldenAssetStore {
    fn read_samples(
        &self,
        asset_hash: AssetHash,
        start_sample: u64,
        left: &mut [f32],
        right: &mut [f32],
    ) -> usize {
        let Some((_ch, src_l, src_r)) = self.assets.get(&asset_hash) else {
            return 0;
        };
        let start = start_sample as usize;
        if start >= src_l.len() {
            return 0;
        }
        let n = left.len().min(src_l.len() - start);
        left[..n].copy_from_slice(&src_l[start..start + n]);
        right[..n].copy_from_slice(&src_r[start..start + n]);
        n
    }

    fn read_pack(&self, _pack: usize, zone: usize, start: usize, out: &mut [[i16; 2]]) -> bool {
        synthetic_pack(zone, start, out);
        true
    }
}

/// Made-up recordings; `worklet_golden.mjs` has the same formula.
fn synthetic_pack(zone: usize, start: usize, out: &mut [[i16; 2]]) {
    for (i, frame) in out.iter_mut().enumerate() {
        for (ch, sample) in frame.iter_mut().enumerate() {
            let phase = (start + i) * (97 + zone) + ch * 13_000;
            *sample = ((phase & 0x7FFF) as i32 - 0x4000) as i16;
        }
    }
}

struct GoldenCase {
    name: &'static str,
    #[cfg_attr(not(feature = "test-plugins"), allow(dead_code))]
    description: &'static str,
    #[cfg_attr(not(feature = "test-plugins"), allow(dead_code))]
    requires_test_plugins: bool,
    debug_assert_finite: bool,
    start_sample: u64,
    end_sample: u64,
    song: SongState,
    assets: GoldenAssetStore,
}

fn base_song(title: &str) -> (SongState, EntityId) {
    let master_id = id(1);
    let mut tracks = BTreeMap::new();
    tracks.insert(
        master_id,
        Track {
            name: "Master".into(),
            kind: TrackKind::Master,
            rank: Rank::new("V").unwrap(),
            color_rgb: 0x007B_8794,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(0.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: None,
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    (
        SongState {
            meta: SongMeta {
                title: title.into(),
                sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
                ppq: 960,
                time_sig_num: 4,
                time_sig_den: 4,
                master_track_id: master_id,
                default_groove_id: None,
                groove_amount_bp: 10_000,
            },
            tempo_events: BTreeMap::new(),
            tracks,
            audio_assets: BTreeMap::new(),
            clips: BTreeMap::new(),
            plugins: BTreeMap::new(),
            plugin_params: BTreeMap::new(),
            pad_samples: BTreeMap::new(),
            markers: BTreeMap::new(),
            grooves: BTreeMap::new(),
            automation_points: BTreeMap::new(),
            routes: BTreeMap::new(),
            notes: BTreeMap::new(),
        },
        master_id,
    )
}

fn synth_stereo_tone(len: usize, freq_l: f32, freq_r: f32, amp: f32) -> (Vec<f32>, Vec<f32>) {
    let mut l = Vec::with_capacity(len);
    let mut r = Vec::with_capacity(len);
    for i in 0..len {
        let t = (i as f32) / (CANONICAL_SAMPLE_RATE_HZ as f32);
        l.push(amp * libm::sinf(2.0 * core::f32::consts::PI * freq_l * t));
        r.push(amp * libm::cosf(2.0 * core::f32::consts::PI * freq_r * t));
    }
    (l, r)
}

fn build_unity_passthrough() -> GoldenCase {
    let (mut song, master_id) = base_song("unity_passthrough");
    let trk_l = id(2);
    let trk_r = id(3);
    let h = asset_hash(1);

    song.tracks.insert(
        trk_l,
        Track {
            name: "Left Unity".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("A").unwrap(),
            color_rgb: 0x00E0_5252,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(-1.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    song.tracks.insert(
        trk_r,
        Track {
            name: "Right Unity".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("B").unwrap(),
            color_rgb: 0x0052_E07A,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(1.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );

    let (l, r) = synth_stereo_tone(1536, 440.0, 660.0, 0.7);
    let mut assets = GoldenAssetStore::new();
    assets.insert(h, 2, l, r);

    song.audio_assets.insert(
        h,
        AudioAsset {
            hash: h,
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            channels: 2,
            total_samples: 1536,
            chunk_hashes: vec![h],
            peaks_hash: h,
            codec: AudioCodec::PcmF32Le,
        },
    );
    song.clips.insert(
        id(10),
        Clip {
            track_id: trk_l,
            name: "Slice L".into(),
            start: TimelinePos::Samples(0),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: h,
                asset_offset_samples: 128,
                length_samples: 1024,
                gain_db: FiniteF32::new(0.0).unwrap(),
                fade_in_samples: 0,
                fade_out_samples: 0,
            },
            deleted: false,
        },
    );
    song.clips.insert(
        id(11),
        Clip {
            track_id: trk_r,
            name: "Slice R".into(),
            start: TimelinePos::Samples(0),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: h,
                asset_offset_samples: 128,
                length_samples: 1024,
                gain_db: FiniteF32::new(0.0).unwrap(),
                fade_in_samples: 0,
                fade_out_samples: 0,
            },
            deleted: false,
        },
    );

    GoldenCase {
        name: "unity_passthrough",
        description: "Bit-exact clip slicing, unity gain, zero phase error",
        requires_test_plugins: false,
        debug_assert_finite: true,
        start_sample: 0,
        end_sample: 1024,
        song,
        assets,
    }
}

fn build_crossfade_and_pan() -> GoldenCase {
    let (mut song, master_id) = base_song("crossfade_and_pan");
    let trk1 = id(2);
    let trk2 = id(3);
    let h1 = asset_hash(2);
    let h2 = asset_hash(3);

    song.tracks.insert(
        trk1,
        Track {
            name: "Crossfade Track".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("A").unwrap(),
            color_rgb: 0x0044_88FF,
            gain_db: FiniteF32::new(-1.5).unwrap(),
            pan: FiniteF32::new(-0.35).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    song.tracks.insert(
        trk2,
        Track {
            name: "Counter Track".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("B").unwrap(),
            color_rgb: 0x00FF_AA33,
            gain_db: FiniteF32::new(-3.0).unwrap(),
            pan: FiniteF32::new(0.5).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );

    let (l1, r1) = synth_stereo_tone(1536, 330.0, 330.0, 0.65);
    let (l2, r2) = synth_stereo_tone(1536, 550.0, 770.0, 0.55);
    let mut assets = GoldenAssetStore::new();
    assets.insert(h1, 2, l1, r1);
    assets.insert(h2, 2, l2, r2);

    for (h, ch) in [(h1, 2u8), (h2, 2u8)] {
        song.audio_assets.insert(
            h,
            AudioAsset {
                hash: h,
                sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
                channels: ch,
                total_samples: 1536,
                chunk_hashes: vec![h],
                peaks_hash: h,
                codec: AudioCodec::PcmF32Le,
            },
        );
    }

    // Two overlapping clips on trk1 with equal-power quarter-sine crossfade [512..1024).
    song.clips.insert(
        id(10),
        Clip {
            track_id: trk1,
            name: "Clip A".into(),
            start: TimelinePos::Samples(0),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: h1,
                asset_offset_samples: 0,
                length_samples: 1024,
                gain_db: FiniteF32::new(0.0).unwrap(),
                fade_in_samples: 128,
                fade_out_samples: 512,
            },
            deleted: false,
        },
    );
    song.clips.insert(
        id(11),
        Clip {
            track_id: trk1,
            name: "Clip B".into(),
            start: TimelinePos::Samples(512),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: h2,
                asset_offset_samples: 0,
                length_samples: 1024,
                gain_db: FiniteF32::new(0.0).unwrap(),
                fade_in_samples: 512,
                fade_out_samples: 256,
            },
            deleted: false,
        },
    );
    song.clips.insert(
        id(12),
        Clip {
            track_id: trk2,
            name: "Clip C".into(),
            start: TimelinePos::Samples(256),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: h2,
                asset_offset_samples: 128,
                length_samples: 1280,
                gain_db: FiniteF32::new(-2.0).unwrap(),
                fade_in_samples: 256,
                fade_out_samples: 256,
            },
            deleted: false,
        },
    );

    GoldenCase {
        name: "crossfade_and_pan",
        description: "Overlapping clips with equal-power quarter-sine fades and constant-power pan",
        requires_test_plugins: false,
        debug_assert_finite: true,
        start_sample: 0,
        end_sample: 1536,
        song,
        assets,
    }
}

#[cfg(feature = "test-plugins")]
fn build_pdc_parallel_bus() -> GoldenCase {
    use daw_graph::URI_TEST_FIXED_LATENCY_64;

    let (mut song, master_id) = base_song("pdc_parallel_bus");
    let dry_id = id(2);
    let wet_src_id = id(3);
    let bus_id = id(4);
    let plug_id = id(20);
    let h = asset_hash(4);

    song.tracks.insert(
        bus_id,
        Track {
            name: "Latent Bus".into(),
            kind: TrackKind::Bus,
            rank: Rank::new("M").unwrap(),
            color_rgb: 0x0044_AAFF,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(0.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    song.tracks.insert(
        dry_id,
        Track {
            name: "Dry Path".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("A").unwrap(),
            color_rgb: 0x00FF_5555,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(-1.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    song.tracks.insert(
        wet_src_id,
        Track {
            name: "Delayed Bus Path".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("B").unwrap(),
            color_rgb: 0x0055_FF55,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(1.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(bus_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    song.plugins.insert(
        plug_id,
        PluginInstance {
            track_id: bus_id,
            slot_rank: Rank::new("A").unwrap(),
            plugin_uri: URI_TEST_FIXED_LATENCY_64.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );

    let len = 1024usize;
    let mut sig = Vec::with_capacity(len);
    for i in 0..len {
        let t = (i as f32) / (CANONICAL_SAMPLE_RATE_HZ as f32);
        let impulse = if i == 0 { 0.85 } else { 0.0 };
        sig.push(impulse + 0.35 * libm::sinf(2.0 * core::f32::consts::PI * 1000.0 * t));
    }

    let mut assets = GoldenAssetStore::new();
    assets.insert(h, 2, sig.clone(), sig);

    song.audio_assets.insert(
        h,
        AudioAsset {
            hash: h,
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            channels: 2,
            total_samples: len as u64,
            chunk_hashes: vec![h],
            peaks_hash: h,
            codec: AudioCodec::PcmF32Le,
        },
    );
    for (cid, tid) in [(id(10), dry_id), (id(11), wet_src_id)] {
        song.clips.insert(
            cid,
            Clip {
                track_id: tid,
                name: "Aligned Pulse".into(),
                start: TimelinePos::Samples(0),
                mute: false,
                kind: ClipKind::Audio {
                    asset_hash: h,
                    asset_offset_samples: 0,
                    length_samples: len as u64,
                    gain_db: FiniteF32::new(0.0).unwrap(),
                    fade_in_samples: 0,
                    fade_out_samples: 0,
                },
                deleted: false,
            },
        );
    }

    GoldenCase {
        name: "pdc_parallel_bus",
        description: "Dry track + parallel 64-sample latent bus proving exact phase alignment at start_sample=0",
        requires_test_plugins: true,
        debug_assert_finite: true,
        start_sample: 0,
        end_sample: len as u64,
        song,
        assets,
    }
}

fn build_full_channel_strip() -> GoldenCase {
    let (mut song, master_id) = base_song("full_channel_strip");
    let trk_id = id(2);
    let bus_id = id(3);
    let eq_id = id(20);
    let comp_id = id(21);
    let delay_id = id(22);
    let reverb_id = id(23);
    let h = asset_hash(5);

    song.tracks.insert(
        bus_id,
        Track {
            name: "Mix Bus".into(),
            kind: TrackKind::Bus,
            rank: Rank::new("M").unwrap(),
            color_rgb: 0x0044_99FF,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(0.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    song.tracks.insert(
        trk_id,
        Track {
            name: "Strip Track".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("A").unwrap(),
            color_rgb: 0x00FF_7733,
            gain_db: FiniteF32::new(-1.0).unwrap(),
            pan: FiniteF32::new(0.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(bus_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );

    song.plugins.insert(
        eq_id,
        PluginInstance {
            track_id: trk_id,
            slot_rank: Rank::new("A").unwrap(),
            plugin_uri: URI_BUILTIN_EQ4.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    song.plugins.insert(
        comp_id,
        PluginInstance {
            track_id: trk_id,
            slot_rank: Rank::new("B").unwrap(),
            plugin_uri: URI_BUILTIN_COMP.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    song.plugins.insert(
        delay_id,
        PluginInstance {
            track_id: trk_id,
            slot_rank: Rank::new("C").unwrap(),
            plugin_uri: URI_BUILTIN_DELAY.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    song.plugins.insert(
        reverb_id,
        PluginInstance {
            track_id: trk_id,
            slot_rank: Rank::new("D").unwrap(),
            plugin_uri: URI_BUILTIN_REVERB.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );

    // Explicit non-default channel-strip settings across all 4 built-in plugins.
    let params = [
        (eq_id, eq4_params::HPF_ENABLED, 1.0),
        (eq_id, eq4_params::HPF_HZ, 100.0),
        (eq_id, eq4_params::LOW_FREQ_HZ, 120.0),
        (eq_id, eq4_params::LOW_GAIN_DB, 3.0),
        (eq_id, eq4_params::MID_FREQ_HZ, 1200.0),
        (eq_id, eq4_params::MID_GAIN_DB, -2.5),
        (eq_id, eq4_params::MID_Q, 1.8),
        (eq_id, eq4_params::HIGH_FREQ_HZ, 6000.0),
        (eq_id, eq4_params::HIGH_GAIN_DB, 2.0),
        (comp_id, comp_params::THRESHOLD_DB, -18.0),
        (comp_id, comp_params::RATIO, 4.0),
        (comp_id, comp_params::ATTACK_MS, 5.0),
        (comp_id, comp_params::RELEASE_MS, 80.0),
        (comp_id, comp_params::KNEE_DB, 6.0),
        (comp_id, comp_params::MAKEUP_DB, 2.0),
        (comp_id, comp_params::MIX_PCT, 80.0),
        (delay_id, delay_params::TIME_L_MS, 25.0),
        (delay_id, delay_params::TIME_R_MS, 35.0),
        (delay_id, delay_params::FEEDBACK_PCT, 40.0),
        (delay_id, delay_params::HIGH_CUT_HZ, 5000.0),
        (delay_id, delay_params::MIX_PCT, 30.0),
        (reverb_id, reverb_params::ROOM_SIZE_PCT, 60.0),
        (reverb_id, reverb_params::DAMPING_HZ, 4500.0),
        (reverb_id, reverb_params::PRE_DELAY_MS, 10.0),
        (reverb_id, reverb_params::MIX_PCT, 25.0),
    ];
    for (pid, param_id, val) in params {
        song.plugin_params
            .insert((pid, param_id), FiniteF32::new(val).unwrap());
    }

    // Automation ramps (at 120 BPM, 1 tick = 25 samples => tick 160 = 4000 samples).
    song.automation_points.insert(
        id(40),
        AutomationPoint {
            target: AutomationTarget::TrackGain(trk_id),
            tick: 0,
            value: FiniteF32::new(-4.0).unwrap(),
            curve: AutomationCurve::Linear,
            deleted: false,
        },
    );
    song.automation_points.insert(
        id(41),
        AutomationPoint {
            target: AutomationTarget::TrackGain(trk_id),
            tick: 160,
            value: FiniteF32::new(1.0).unwrap(),
            curve: AutomationCurve::Linear,
            deleted: false,
        },
    );
    song.automation_points.insert(
        id(42),
        AutomationPoint {
            target: AutomationTarget::TrackPan(trk_id),
            tick: 0,
            value: FiniteF32::new(-0.5).unwrap(),
            curve: AutomationCurve::Linear,
            deleted: false,
        },
    );
    song.automation_points.insert(
        id(43),
        AutomationPoint {
            target: AutomationTarget::TrackPan(trk_id),
            tick: 160,
            value: FiniteF32::new(0.5).unwrap(),
            curve: AutomationCurve::Linear,
            deleted: false,
        },
    );
    song.automation_points.insert(
        id(44),
        AutomationPoint {
            target: AutomationTarget::PluginParam {
                plugin_id: eq_id,
                param_id: eq4_params::MID_FREQ_HZ,
            },
            tick: 0,
            value: FiniteF32::new(600.0).unwrap(),
            curve: AutomationCurve::Linear,
            deleted: false,
        },
    );
    song.automation_points.insert(
        id(45),
        AutomationPoint {
            target: AutomationTarget::PluginParam {
                plugin_id: eq_id,
                param_id: eq4_params::MID_FREQ_HZ,
            },
            tick: 160,
            value: FiniteF32::new(2400.0).unwrap(),
            curve: AutomationCurve::Linear,
            deleted: false,
        },
    );

    // Rich harmonic transient + sustained stereo source (4096 samples).
    let len = 4096usize;
    let mut l = Vec::with_capacity(len);
    let mut r = Vec::with_capacity(len);
    for i in 0..len {
        let t = (i as f32) / (CANONICAL_SAMPLE_RATE_HZ as f32);
        let env = libm::expf(-t * 8.0);
        let sl = env * 0.6 * libm::sinf(2.0 * core::f32::consts::PI * 220.0 * t)
            + 0.25 * libm::sinf(2.0 * core::f32::consts::PI * 1320.0 * t);
        let sr = env * 0.6 * libm::sinf(2.0 * core::f32::consts::PI * 330.0 * t)
            + 0.25 * libm::cosf(2.0 * core::f32::consts::PI * 1760.0 * t);
        l.push(sl);
        r.push(sr);
    }

    let mut assets = GoldenAssetStore::new();
    assets.insert(h, 2, l, r);

    song.audio_assets.insert(
        h,
        AudioAsset {
            hash: h,
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            channels: 2,
            total_samples: len as u64,
            chunk_hashes: vec![h],
            peaks_hash: h,
            codec: AudioCodec::PcmF32Le,
        },
    );
    song.clips.insert(
        id(10),
        Clip {
            track_id: trk_id,
            name: "Strip Input".into(),
            start: TimelinePos::Samples(0),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: h,
                asset_offset_samples: 0,
                length_samples: len as u64,
                gain_db: FiniteF32::new(0.0).unwrap(),
                fade_in_samples: 64,
                fade_out_samples: 64,
            },
            deleted: false,
        },
    );

    GoldenCase {
        name: "full_channel_strip",
        description: "eq4 + comp + delay + reverb + track gain/pan & plugin automation ramps",
        requires_test_plugins: false,
        debug_assert_finite: true,
        start_sample: 0,
        end_sample: len as u64,
        song,
        assets,
    }
}

fn build_fault_injection() -> GoldenCase {
    let (mut song, master_id) = base_song("fault_injection");
    let trk_id = id(2);
    let h = asset_hash(6);

    song.tracks.insert(
        trk_id,
        Track {
            name: "Fault Source".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("A").unwrap(),
            color_rgb: 0x00FF_2244,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(-1.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );

    let len = 512usize;
    let mut l = vec![0.25f32; len];
    let mut r = vec![-0.25f32; len];
    // Inject NaN, +Inf, -Inf, +5.0, -5.0, and -0.0 into raw PcmF32Le buffer.
    l[10] = f32::NAN;
    l[20] = f32::INFINITY;
    l[30] = f32::NEG_INFINITY;
    l[40] = 5.0;
    l[50] = -5.0;
    l[60] = -0.0;
    r[15] = f32::NAN;

    let mut assets = GoldenAssetStore::new();
    assets.insert(h, 2, l, r);

    song.audio_assets.insert(
        h,
        AudioAsset {
            hash: h,
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            channels: 2,
            total_samples: len as u64,
            chunk_hashes: vec![h],
            peaks_hash: h,
            codec: AudioCodec::PcmF32Le,
        },
    );
    song.clips.insert(
        id(10),
        Clip {
            track_id: trk_id,
            name: "Poisoned PCM".into(),
            start: TimelinePos::Samples(0),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: h,
                asset_offset_samples: 0,
                length_samples: len as u64,
                gain_db: FiniteF32::new(0.0).unwrap(),
                fade_in_samples: 0,
                fade_out_samples: 0,
            },
            deleted: false,
        },
    );

    GoldenCase {
        name: "fault_injection",
        description: "Injected NaN/Inf/over-range PCM verified finite, fault-counted, and clamped to +-2.0",
        requires_test_plugins: false,
        debug_assert_finite: false,
        start_sample: 0,
        end_sample: len as u64,
        song,
        assets,
    }
}

/// Every sound engine and every drum pad, with overlapping notes and releases.
fn build_instruments() -> GoldenCase {
    let (mut song, master_id) = base_song("instruments");
    for n in 0..5u8 {
        let (track, plugin, clip) = (id(2 + n), id(20 + n), id(30 + n));
        let drums = n == 4;
        song.tracks.insert(
            track,
            Track {
                name: if drums { "Drums" } else { "Synth" }.into(),
                kind: TrackKind::Midi,
                rank: Rank::new(["A", "B", "C", "D", "E"][usize::from(n)]).unwrap(),
                color_rgb: 0x0044_88FF,
                gain_db: FiniteF32::new(-9.0).unwrap(),
                pan: FiniteF32::new(0.0).unwrap(),
                mute: false,
                solo: false,
                output_track_id: Some(master_id),
                deleted: false,
                groove_mode: daw_model::GrooveMode::Inherit,
            },
        );
        let uri = if drums {
            URI_BUILTIN_DRUMS
        } else {
            URI_BUILTIN_SYNTH
        };
        song.plugins.insert(
            plugin,
            PluginInstance {
                track_id: track,
                slot_rank: Rank::first(),
                plugin_uri: uri.into(),
                bypass: false,
                deleted: false,
                sidechain_track_id: None,
                sidechain_pre_fader: false,
            },
        );
        if !drums {
            for (param, value) in [
                (synth_params::ENGINE, f32::from(n)),
                (synth_params::HARMONICS_PCT, 35.0),
                (synth_params::TIMBRE_PCT, 62.0),
                (synth_params::CUTOFF_HZ, 3_000.0),
            ] {
                song.plugin_params
                    .insert((plugin, param), FiniteF32::new(value).unwrap());
            }
        }
        song.clips.insert(
            clip,
            Clip {
                track_id: track,
                name: "Notes".into(),
                start: TimelinePos::Ticks(0),
                mute: false,
                kind: ClipKind::Midi {
                    length_ticks: 1920,
                    offset_ticks: 0,
                },
                deleted: false,
            },
        );
        for k in 0..16u8 {
            song.notes.insert(
                id(100 + 16 * n + k),
                Note {
                    clip_id: clip,
                    start_tick: u32::from(k) * 61,
                    length_ticks: 200,
                    pitch: if drums { 36 + k } else { 38 + 3 * k },
                    velocity: 60 + 4 * k,
                    deleted: false,
                },
            );
        }
    }
    GoldenCase {
        name: "instruments",
        description: "All synth engines and drum pads (ADR 0009)",
        requires_test_plugins: false,
        debug_assert_finite: true,
        start_sample: 0,
        end_sample: 36_000,
        song,
        assets: GoldenAssetStore::new(),
    }
}

/// Every drive model and mod mode, with gate, utility and a limiter on a bus. The last track goes
/// straight to Master, so it has to wait for the limiter.
fn build_studio_fx() -> GoldenCase {
    let (mut song, master_id) = base_song("studio_fx");
    let bus_id = id(2);
    let h = asset_hash(7);
    let len = 8_192usize;
    let fin = |v| FiniteF32::new(v).unwrap();
    let add_track = |song: &mut SongState, track, name: &str, rank: &str, kind, output| {
        song.tracks.insert(
            track,
            Track {
                name: name.into(),
                kind,
                rank: Rank::new(rank).unwrap(),
                color_rgb: 0x0044_88FF,
                gain_db: fin(-6.0),
                pan: fin(0.0),
                mute: false,
                solo: false,
                output_track_id: Some(output),
                deleted: false,
                groove_mode: daw_model::GrooveMode::Inherit,
            },
        );
    };
    let mut next_plugin = 20u8;
    let mut add_plugin = |song: &mut SongState, track_id, uri: &str, params: &[(u32, f32)]| {
        let plugin_id = id(next_plugin);
        next_plugin += 1;
        let rank = ["A", "B", "C", "D"][song
            .plugins
            .values()
            .filter(|p| p.track_id == track_id)
            .count()];
        song.plugins.insert(
            plugin_id,
            PluginInstance {
                track_id,
                slot_rank: Rank::new(rank).unwrap(),
                plugin_uri: uri.into(),
                bypass: false,
                deleted: false,
                sidechain_track_id: None,
                sidechain_pre_fader: false,
            },
        );
        for &(param, value) in params {
            song.plugin_params.insert((plugin_id, param), fin(value));
        }
    };

    add_track(
        &mut song,
        bus_id,
        "Loud Bus",
        "M",
        TrackKind::Bus,
        master_id,
    );
    add_plugin(
        &mut song,
        bus_id,
        URI_BUILTIN_LIMITER,
        &[
            (limiter_params::GAIN_DB, 9.0),
            (limiter_params::CEILING_DB, -3.0),
            (limiter_params::RELEASE_MS, 20.0),
        ],
    );
    for n in 0..4u8 {
        let track = id(3 + n);
        let rank = ["A", "B", "C", "D"][usize::from(n)];
        let output = if n == 3 { master_id } else { bus_id };
        add_track(&mut song, track, "FX", rank, TrackKind::Audio, output);
        add_plugin(
            &mut song,
            track,
            URI_BUILTIN_GATE,
            &[
                (gate_params::THRESHOLD_DB, -14.0),
                (gate_params::HOLD_MS, 15.0),
                (gate_params::RELEASE_MS, 20.0),
            ],
        );
        add_plugin(
            &mut song,
            track,
            URI_BUILTIN_DRIVE,
            &[
                (drive_params::MODEL, f32::from(n)),
                (drive_params::DRIVE_DB, 18.0),
                (drive_params::CAB_SIM, f32::from(n % 2)),
                (drive_params::MIX_PCT, 100.0 - 10.0 * f32::from(n)),
            ],
        );
        add_plugin(
            &mut song,
            track,
            URI_BUILTIN_MOD,
            &[
                (mod_params::MODE, f32::from(n % 3)),
                (mod_params::RATE_HZ, 4.0),
                (mod_params::DEPTH_PCT, 80.0),
            ],
        );
        add_plugin(
            &mut song,
            track,
            URI_BUILTIN_UTILITY,
            &[
                (utility_params::GAIN_DB, -3.0),
                (utility_params::INVERT_R, f32::from(n % 2)),
                (utility_params::WIDTH_PCT, 60.0 * f32::from(n)),
                (utility_params::MONO_BELOW_HZ, 90.0 * f32::from(n)),
            ],
        );
        song.clips.insert(
            id(10 + n),
            Clip {
                track_id: track,
                name: "Riff".into(),
                start: TimelinePos::Samples(u64::from(n) * 300),
                mute: false,
                kind: ClipKind::Audio {
                    asset_hash: h,
                    asset_offset_samples: 0,
                    length_samples: len as u64,
                    gain_db: fin(0.0),
                    fade_in_samples: 32,
                    fade_out_samples: 64,
                },
                deleted: false,
            },
        );
    }
    // The drive opens up during the clip.
    for (n, tick, value) in [(40, 0, 0.0), (41, 320, 30.0)] {
        song.automation_points.insert(
            id(n),
            AutomationPoint {
                target: AutomationTarget::PluginParam {
                    plugin_id: id(22),
                    param_id: drive_params::DRIVE_DB,
                },
                tick,
                value: fin(value),
                curve: AutomationCurve::Linear,
                deleted: false,
            },
        );
    }

    // Decays, so that the gates close.
    let (mut l, mut r) = synth_stereo_tone(len, 146.83, 220.0, 0.6);
    for (i, (l, r)) in l.iter_mut().zip(&mut r).enumerate() {
        let envelope = libm::expf(-(i as f32) / 2_400.0);
        *l *= envelope;
        *r *= envelope;
    }
    let mut assets = GoldenAssetStore::new();
    assets.insert(h, 2, l, r);
    song.audio_assets.insert(
        h,
        AudioAsset {
            hash: h,
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            channels: 2,
            total_samples: len as u64,
            chunk_hashes: vec![h],
            peaks_hash: h,
            codec: AudioCodec::PcmF32Le,
        },
    );

    GoldenCase {
        name: "studio_fx",
        description: "Gate, all drive models, all mod modes, utility and a latent limiter bus (PRD 0016)",
        requires_test_plugins: false,
        debug_assert_finite: true,
        start_sample: 0,
        end_sample: 9_600,
        song,
        assets,
    }
}

/// Every filter mode into tape that wobbles and hisses, with a synced delay and tremolo through a
/// tempo change.
fn build_filter_tape_sync() -> GoldenCase {
    let (mut song, master_id) = base_song("filter_tape_sync");
    let fin = |v| FiniteF32::new(v).unwrap();
    let h = asset_hash(8);
    let len = 9_600usize;
    for n in 0..4u8 {
        let track = id(3 + n);
        let mode = f32::from(n);
        song.tracks.insert(
            track,
            Track {
                name: "Sweep".into(),
                kind: TrackKind::Audio,
                rank: Rank::new(["A", "B", "C", "D"][usize::from(n)]).unwrap(),
                color_rgb: 0x0044_88FF,
                gain_db: fin(-9.0),
                pan: fin(-0.6 + 0.4 * mode),
                mute: false,
                solo: false,
                output_track_id: Some(master_id),
                deleted: false,
                groove_mode: daw_model::GrooveMode::Inherit,
            },
        );
        let chain: [(&str, Vec<(u32, f32)>); 3] = [
            (
                URI_BUILTIN_FILTER,
                vec![
                    (filter_params::MODE, mode),
                    (filter_params::CUTOFF_HZ, 900.0),
                    (filter_params::RESONANCE_PCT, 30.0 * mode),
                    (filter_params::LFO_RATE_HZ, 6.0),
                    (filter_params::LFO_DEPTH_PCT, 60.0),
                    (filter_params::ENV_AMOUNT_PCT, 40.0 - 30.0 * mode),
                ],
            ),
            (
                URI_BUILTIN_TAPE,
                vec![
                    (tape_params::DRIVE_DB, 6.0 * mode),
                    (tape_params::WOW_PCT, 80.0),
                    (tape_params::FLUTTER_PCT, 60.0),
                    (tape_params::TONE_HZ, 7_000.0),
                    (tape_params::NOISE_PCT, 50.0),
                    (tape_params::MIX_PCT, 100.0 - 20.0 * mode),
                ],
            ),
            if n < 2 {
                (
                    URI_BUILTIN_DELAY,
                    vec![
                        (delay_params::SYNC, 4.0 - mode),
                        (delay_params::MIX_PCT, 50.0),
                    ],
                )
            } else {
                (
                    URI_BUILTIN_MOD,
                    vec![
                        (mod_params::SYNC, 1.0 + mode),
                        (mod_params::MODE, 2.0 - f32::from(n % 2)),
                        (mod_params::DEPTH_PCT, 90.0),
                    ],
                )
            },
        ];
        for ((uri, params), slot) in chain.into_iter().zip(0u8..) {
            let plugin_id = id(20 + 3 * n + slot);
            song.plugins.insert(
                plugin_id,
                PluginInstance {
                    track_id: track,
                    slot_rank: Rank::new(["A", "B", "C"][usize::from(slot)]).unwrap(),
                    plugin_uri: uri.into(),
                    bypass: false,
                    deleted: false,
                    sidechain_track_id: None,
                    sidechain_pre_fader: false,
                },
            );
            for (param, value) in params {
                song.plugin_params.insert((plugin_id, param), fin(value));
            }
        }
        song.clips.insert(
            id(10 + n),
            Clip {
                track_id: track,
                name: "Chord".into(),
                start: TimelinePos::Samples(0),
                mute: false,
                kind: ClipKind::Audio {
                    asset_hash: h,
                    asset_offset_samples: 0,
                    length_samples: len as u64,
                    gain_db: fin(0.0),
                    fade_in_samples: 32,
                    fade_out_samples: 2_400,
                },
                deleted: false,
            },
        );
    }
    for (n, tick, bpm_milli) in [(50, 0, 120_000), (51, 480, 176_000)] {
        song.tempo_events.insert(
            id(n),
            TempoEvent {
                tick,
                bpm_milli,
                curve: AutomationCurve::Step,
                deleted: false,
            },
        );
    }

    let (l, r) = synth_stereo_tone(len, 110.0, 165.0, 0.5);
    let mut assets = GoldenAssetStore::new();
    assets.insert(h, 2, l, r);
    song.audio_assets.insert(
        h,
        AudioAsset {
            hash: h,
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            channels: 2,
            total_samples: len as u64,
            chunk_hashes: vec![h],
            peaks_hash: h,
            codec: AudioCodec::PcmF32Le,
        },
    );
    GoldenCase {
        name: "filter_tape_sync",
        description: "All filter modes, tape, and a synced delay and mod through a tempo change (PRD 0016)",
        requires_test_plugins: false,
        debug_assert_finite: true,
        start_sample: 0,
        end_sample: 24_000,
        song,
        assets,
    }
}

/// Compressors and gates that listen to a ghost kick, to a later track and to an earlier one.
fn build_sidechain() -> GoldenCase {
    let (mut song, master_id) = base_song("sidechain");
    let fin = |v| FiniteF32::new(v).unwrap();
    let h = asset_hash(9);
    let len = 19_200usize;
    let (kick, bass, pad, keys, late) = (id(3), id(4), id(5), id(6), id(7));
    for (track, rank, gain_db, start, mute) in [
        (kick, "D", -3.0, 0, true),
        (bass, "A", -6.0, 0, false),
        (pad, "B", -9.0, 1_000, false),
        (keys, "C", -9.0, 500, false),
        (late, "E", -12.0, 4_800, false),
    ] {
        song.tracks.insert(
            track,
            Track {
                name: "Track".into(),
                kind: TrackKind::Audio,
                rank: Rank::new(rank).unwrap(),
                color_rgb: 0x0044_88FF,
                gain_db: fin(gain_db),
                pan: fin(gain_db / 24.0),
                mute,
                solo: false,
                output_track_id: Some(master_id),
                deleted: false,
                groove_mode: daw_model::GrooveMode::Inherit,
            },
        );
        let mut clip_id = *track.as_bytes();
        clip_id[1] = 1;
        song.clips.insert(
            EntityId::from_bytes(clip_id),
            Clip {
                track_id: track,
                name: "Hits".into(),
                start: TimelinePos::Samples(start),
                mute: false,
                kind: ClipKind::Audio {
                    asset_hash: h,
                    asset_offset_samples: 0,
                    length_samples: len as u64,
                    gain_db: fin(0.0),
                    fade_in_samples: 32,
                    fade_out_samples: 480,
                },
                deleted: false,
            },
        );
    }
    type Slot<'a> = (
        EntityId,
        &'a str,
        &'a str,
        Option<(EntityId, bool)>,
        &'a [(u32, f32)],
    );
    let chain: [Slot<'_>; 6] = [
        // Ducked by the muted kick, through both detector filters.
        (
            bass,
            "A",
            URI_BUILTIN_COMP,
            Some((kick, true)),
            &[
                (comp_params::THRESHOLD_DB, -40.0),
                (comp_params::ATTACK_MS, 1.0),
                (comp_params::SC_HPF_HZ, 60.0),
                (comp_params::SC_LPF_HZ, 500.0),
            ],
        ),
        // The key waits for the limiter in front of the gate.
        (pad, "A", URI_BUILTIN_LIMITER, None, &[]),
        (
            pad,
            "B",
            URI_BUILTIN_GATE,
            Some((bass, false)),
            &[(gate_params::THRESHOLD_DB, -20.0)],
        ),
        // The input waits for the limiter of the key.
        (
            keys,
            "A",
            URI_BUILTIN_COMP,
            Some((late, false)),
            &[(comp_params::THRESHOLD_DB, -50.0)],
        ),
        (late, "A", URI_BUILTIN_LIMITER, None, &[]),
        // Its own signal, with a filter.
        (
            late,
            "B",
            URI_BUILTIN_GATE,
            None,
            &[(gate_params::SC_HPF_HZ, 200.0)],
        ),
    ];
    for ((track_id, rank, uri, sidechain, params), n) in chain.into_iter().zip(20u8..) {
        song.plugins.insert(
            id(n),
            PluginInstance {
                track_id,
                slot_rank: Rank::new(rank).unwrap(),
                plugin_uri: uri.into(),
                bypass: false,
                deleted: false,
                sidechain_track_id: sidechain.map(|(source, _)| source),
                sidechain_pre_fader: sidechain.is_some_and(|(_, pre)| pre),
            },
        );
        for &(param, value) in params {
            song.plugin_params.insert((id(n), param), fin(value));
        }
    }

    // Four hits, so that everything opens, closes, ducks and comes back.
    let (mut l, mut r) = synth_stereo_tone(len, 82.41, 329.63, 0.7);
    for (i, (l, r)) in l.iter_mut().zip(&mut r).enumerate() {
        let envelope = libm::expf(-((i % 4_800) as f32) / 900.0);
        *l *= envelope;
        *r *= envelope;
    }
    let mut assets = GoldenAssetStore::new();
    assets.insert(h, 2, l, r);
    song.audio_assets.insert(
        h,
        AudioAsset {
            hash: h,
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            channels: 2,
            total_samples: len as u64,
            chunk_hashes: vec![h],
            peaks_hash: h,
            codec: AudioCodec::PcmF32Le,
        },
    );
    GoldenCase {
        name: "sidechain",
        description: "Sidechained comps and gates: a ghost kick, latency on either side, detector filters (PRD 0016)",
        requires_test_plugins: false,
        debug_assert_finite: true,
        start_sample: 0,
        end_sample: 24_000,
        song,
        assets,
    }
}

/// The sampler over its whole range: every layer, restrikes, releases and undamped notes.
fn build_sampler() -> GoldenCase {
    let (mut song, master_id) = base_song("sampler");
    let (track, plugin, clip) = (id(2), id(20), id(30));
    song.tracks.insert(
        track,
        Track {
            name: "Piano".into(),
            kind: TrackKind::Midi,
            rank: Rank::first(),
            color_rgb: 0x0044_88FF,
            gain_db: FiniteF32::new(-9.0).unwrap(),
            pan: FiniteF32::new(0.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    song.plugins.insert(
        plugin,
        PluginInstance {
            track_id: track,
            slot_rank: Rank::first(),
            plugin_uri: URI_BUILTIN_SAMPLER.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    for (param, value) in [
        (sampler_params::RELEASE_MS, 120.0),
        (sampler_params::DYNAMICS_PCT, 130.0),
        (sampler_params::TONE_HZ, 6_000.0),
        (sampler_params::WIDTH_PCT, 70.0),
    ] {
        song.plugin_params
            .insert((plugin, param), FiniteF32::new(value).unwrap());
    }
    song.clips.insert(
        clip,
        Clip {
            track_id: track,
            name: "Notes".into(),
            start: TimelinePos::Ticks(0),
            mute: false,
            kind: ClipKind::Midi {
                length_ticks: 1920,
                offset_ticks: 0,
            },
            deleted: false,
        },
    );
    for k in 0..40u8 {
        song.notes.insert(
            id(100 + k),
            Note {
                clip_id: clip,
                start_tick: u32::from(k) * 31,
                length_ticks: 150,
                // Each pitch twice in a row, from below the pack's range to above it.
                pitch: 12 + 6 * (k / 2),
                velocity: 1 + (k % 8) * 18,
                deleted: false,
            },
        );
    }
    GoldenCase {
        name: "sampler",
        description: "Sample pack playback over a synthetic pack (ADR 0016)",
        requires_test_plugins: false,
        debug_assert_finite: true,
        start_sample: 0,
        end_sample: 48_000,
        song,
        assets: GoldenAssetStore::new(),
    }
}

/// The acoustic kit with a sample of the user on two pads, tuned, panned and choked.
fn build_drum_kit() -> GoldenCase {
    let sampler = build_sampler();
    let (mut song, plugin) = (sampler.song, id(20));
    song.meta.title = "drum_kit".into();
    song.tracks.get_mut(&id(2)).unwrap().name = "Drums".into();
    song.plugins.get_mut(&plugin).unwrap().plugin_uri = URI_BUILTIN_DRUMS.into();
    song.plugin_params.clear();
    let (kick, rim, snare) = (0, 1, 2);
    for (param, value) in [
        (drum_params::KIT, 1.0),
        (pad_param(kick, pad_setting::TUNE_ST), -3.0),
        (pad_param(rim, pad_setting::PAN), -0.6),
        (pad_param(rim, pad_setting::TUNE_ST), 5.0),
        (pad_param(rim, pad_setting::CHOKE), 2.0),
        (pad_param(snare, pad_setting::CHOKE), 2.0),
        (pad_param(snare, pad_setting::GAIN_DB), -4.0),
    ] {
        song.plugin_params
            .insert((plugin, param), FiniteF32::new(value).unwrap());
    }
    for (i, note) in song.notes.values_mut().enumerate() {
        note.pitch = 36 + (i as u8 * 5) % 16;
    }

    let mut assets = GoldenAssetStore::new();
    let (left, right) = synth_stereo_tone(9_600, 220.0, 330.0, 0.6);
    let mono = AudioAsset {
        hash: asset_hash(10),
        sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
        channels: 1,
        total_samples: 9_600,
        chunk_hashes: vec![asset_hash(10)],
        peaks_hash: asset_hash(10),
        codec: AudioCodec::PcmF32Le,
    };
    let stereo = AudioAsset {
        hash: asset_hash(11),
        channels: 2,
        ..mono.clone()
    };
    song.pad_samples = BTreeMap::from([((plugin, 1), mono.hash), ((plugin, 13), stereo.hash)]);
    assets.insert(mono.hash, 1, left.clone(), left.clone());
    assets.insert(stereo.hash, 2, left, right);
    song.audio_assets = BTreeMap::from([(mono.hash, mono), (stereo.hash, stereo)]);
    GoldenCase {
        name: "drum_kit",
        description: "Acoustic kit over a synthetic pack, with samples on two pads (ADR 0016)",
        song,
        assets,
        ..sampler
    }
}

/// The tracks of `instruments` on straight sixteenths: two take the song's default groove, one
/// another groove, one plays straight, and the last one's groove was deleted.
fn build_grooves() -> GoldenCase {
    let base = build_instruments();
    let mut song = base.song;
    song.meta.title = "grooves".into();
    let groove = |name: &str, base_ticks, steps: &[(i16, i8)], random_bp| Groove {
        name: name.into(),
        base_ticks,
        steps: steps
            .iter()
            .map(|&(tick_offset, velocity_delta)| GrooveStep {
                tick_offset,
                velocity_delta,
            })
            .collect(),
        quantize_bp: 5_000,
        timing_bp: 9_000,
        random_bp,
        velocity_bp: 10_000,
        deleted: false,
    };
    let swing = groove("Swing", 240, &[(0, 10), (58, -20)], 0);
    let mut drunk = groove(
        "Drunk",
        120,
        &[(-30, 20), (12, -40), (40, 0), (-8, -25), (22, 9)],
        4_000,
    );
    drunk.velocity_bp = -7_000;
    let deleted = Groove {
        deleted: true,
        ..swing.clone()
    };
    song.grooves = BTreeMap::from([(id(50), swing), (id(51), drunk), (id(52), deleted)]);
    song.meta.default_groove_id = Some(id(50));
    song.meta.groove_amount_bp = 11_500;
    for (track, mode) in [
        (id(3), GrooveMode::None),
        (id(5), GrooveMode::Custom(id(52))),
        (id(6), GrooveMode::Custom(id(51))),
    ] {
        song.tracks.get_mut(&track).unwrap().groove_mode = mode;
    }
    for note in song.notes.values_mut() {
        // Slightly loose, so that the quantization shows too.
        note.start_tick = note.start_tick / 61 * 120 + note.start_tick % 7;
        note.length_ticks = 100;
    }
    GoldenCase {
        name: "grooves",
        description: "Song and track grooves with random timing and accents (PRD 0020)",
        end_sample: 48_000,
        song,
        ..base
    }
}

/// Seven tracks, one for each arpeggiator style, with every rate, swing, retrigger and velocity
/// mode among them, and a tempo change.
fn build_midi_fx() -> GoldenCase {
    let (mut song, master_id) = base_song("midi_fx");
    for (n, bpm) in [(200u8, 126.5f32), (201, 97.0)] {
        song.tempo_events.insert(
            id(n),
            TempoEvent {
                tick: u64::from(n - 200) * 960,
                bpm_milli: (bpm * 1_000.0) as u32,
                curve: AutomationCurve::Step,
                deleted: false,
            },
        );
    }
    for n in 0..7u8 {
        let (track, synth, arp, clip) = (id(2 + n), id(20 + n), id(30 + n), id(40 + n));
        song.tracks.insert(
            track,
            Track {
                name: "Arp".into(),
                kind: TrackKind::Midi,
                rank: Rank::new(["A", "B", "C", "D", "E", "F", "G"][usize::from(n)]).unwrap(),
                color_rgb: 0x0044_88FF,
                gain_db: FiniteF32::new(-12.0).unwrap(),
                pan: FiniteF32::new(f32::from(n) * 0.25 - 0.75).unwrap(),
                mute: false,
                solo: false,
                output_track_id: Some(master_id),
                groove_mode: GrooveMode::Inherit,
                deleted: false,
            },
        );
        for (plugin, rank, uri) in [(arp, "A", URI_BUILTIN_ARP), (synth, "B", URI_BUILTIN_SYNTH)] {
            song.plugins.insert(
                plugin,
                PluginInstance {
                    track_id: track,
                    slot_rank: Rank::new(rank).unwrap(),
                    plugin_uri: uri.into(),
                    bypass: false,
                    deleted: false,
                    sidechain_track_id: None,
                    sidechain_pre_fader: false,
                },
            );
        }
        for (param, value) in [
            (arp_params::STYLE, f32::from(n)),
            (arp_params::RATE, f32::from(8 - n)),
            (arp_params::GATE_PCT, 30.0 + 25.0 * f32::from(n)),
            (arp_params::OCTAVES, f32::from(1 + n % 4)),
            (arp_params::SWING_PCT, 50.0 + 4.0 * f32::from(n)),
            (arp_params::LATCH, f32::from(n % 2)),
            (arp_params::RETRIGGER, f32::from(n % 3)),
            (arp_params::VELOCITY_MODE, f32::from((n + 1) % 3)),
        ] {
            song.plugin_params
                .insert((arp, param), FiniteF32::new(value).unwrap());
        }
        song.plugin_params.insert(
            (synth, synth_params::ENGINE),
            FiniteF32::new(f32::from(n % 4)).unwrap(),
        );
        song.clips.insert(
            clip,
            Clip {
                track_id: track,
                name: "Chords".into(),
                start: TimelinePos::Ticks(0),
                mute: false,
                kind: ClipKind::Midi {
                    length_ticks: 3840,
                    offset_ticks: 0,
                },
                deleted: false,
            },
        );
        for k in 0..6u8 {
            song.notes.insert(
                id(100 + 6 * n + k),
                Note {
                    clip_id: clip,
                    start_tick: if k < 3 { 0 } else { 1_100 },
                    length_ticks: 900,
                    pitch: 48 + [7, 0, 4, 5, 9, 12][usize::from(k)],
                    velocity: 70 + 8 * k,
                    deleted: false,
                },
            );
        }
    }
    GoldenCase {
        name: "midi_fx",
        description: "Arpeggiator in every style over a tempo change (ADR 0019)",
        requires_test_plugins: false,
        debug_assert_finite: true,
        start_sample: 0,
        end_sample: 72_000,
        song,
        assets: GoldenAssetStore::new(),
    }
}

/// Six tracks with the chord, scale, velocity and note length effects in different orders, once
/// around an arpeggiator, over a tempo change between two quanta, with an automated transpose.
fn build_midi_fx_suite() -> GoldenCase {
    const ORDERS: [&[&str]; 6] = [
        &[
            URI_BUILTIN_SCALE,
            URI_BUILTIN_CHORD,
            URI_BUILTIN_ARP,
            URI_BUILTIN_VELOCITY,
        ],
        &[URI_BUILTIN_CHORD, URI_BUILTIN_SCALE, URI_BUILTIN_VELOCITY],
        &[URI_BUILTIN_NOTE_LENGTH, URI_BUILTIN_CHORD],
        &[URI_BUILTIN_VELOCITY, URI_BUILTIN_SCALE],
        &[
            URI_BUILTIN_ARP,
            URI_BUILTIN_NOTE_LENGTH,
            URI_BUILTIN_VELOCITY,
        ],
        &[URI_BUILTIN_CHORD, URI_BUILTIN_NOTE_LENGTH],
    ];
    let (mut song, master_id) = base_song("midi_fx_suite");
    for (n, tick, bpm_milli) in [(200u8, 0, 123_400), (201, 1_005, 98_700)] {
        song.tempo_events.insert(
            id(n),
            TempoEvent {
                tick,
                bpm_milli,
                curve: AutomationCurve::Step,
                deleted: false,
            },
        );
    }
    for (n, uris) in (0u8..).zip(ORDERS) {
        let (track, synth, clip) = (id(2 + n), id(20 + n), id(40 + n));
        song.tracks.insert(
            track,
            Track {
                name: "MIDI effects".into(),
                kind: TrackKind::Midi,
                rank: Rank::new(["A", "B", "C", "D", "E", "F"][usize::from(n)]).unwrap(),
                color_rgb: 0x0044_88FF,
                gain_db: FiniteF32::new(-14.0).unwrap(),
                pan: FiniteF32::new(f32::from(n) * 0.3 - 0.75).unwrap(),
                mute: false,
                solo: false,
                output_track_id: Some(master_id),
                groove_mode: GrooveMode::Inherit,
                deleted: false,
            },
        );
        let chain = uris.iter().copied().chain([URI_BUILTIN_SYNTH]);
        for (k, uri) in (0u8..).zip(chain) {
            let plugin = if uri == URI_BUILTIN_SYNTH {
                synth
            } else {
                id(50 + 8 * n + k)
            };
            song.plugins.insert(
                plugin,
                PluginInstance {
                    track_id: track,
                    slot_rank: Rank::new(["A", "B", "C", "D", "E"][usize::from(k)]).unwrap(),
                    plugin_uri: uri.into(),
                    bypass: false,
                    deleted: false,
                    sidechain_track_id: None,
                    sidechain_pre_fader: false,
                },
            );
            let n = f32::from(n);
            let params: &[(u32, f32)] = match uri {
                URI_BUILTIN_SCALE => &[
                    (scale_params::ROOT, 2.0 * n),
                    (scale_params::SCALE, 3.0 * n),
                    (scale_params::MODE, n % 4.0),
                    (scale_params::TRANSPOSE_ST, n - 2.0),
                ],
                URI_BUILTIN_CHORD => &[
                    (chord_params::SHIFT_1, 3.0),
                    (chord_params::SHIFT_2, 7.0),
                    (chord_params::SHIFT_3, 10.0 + n),
                    (chord_params::SHIFT_5, -12.0),
                    (chord_params::VEL_SCALE_PCT, 60.0 + 10.0 * n),
                    (chord_params::STRUM_MS, 8.5 * n),
                ],
                URI_BUILTIN_VELOCITY => &[
                    (velocity_params::OUT_LOW, 20.0),
                    (velocity_params::OUT_HIGH, 120.0 - 5.0 * n),
                    (velocity_params::DRIVE, 40.0 * n - 80.0),
                    (velocity_params::RANDOM, 10.0 + 5.0 * n),
                ],
                URI_BUILTIN_NOTE_LENGTH => &[
                    (note_length_params::SYNC, f32::from(n < 5.0)),
                    (note_length_params::LENGTH_SYNC, 6.0 - n),
                    (note_length_params::LENGTH_MS, 90.0),
                    (note_length_params::GATE_PCT, 73.0),
                    (note_length_params::TRIGGER, f32::from(n == 2.0)),
                ],
                URI_BUILTIN_ARP => &[(arp_params::OCTAVES, 2.0)],
                _ => &[(synth_params::ENGINE, n % 4.0)],
            };
            for &(param, value) in params {
                song.plugin_params
                    .insert((plugin, param), FiniteF32::new(value).unwrap());
            }
        }
        song.clips.insert(
            clip,
            Clip {
                track_id: track,
                name: "Notes".into(),
                start: TimelinePos::Ticks(0),
                mute: false,
                kind: ClipKind::Midi {
                    length_ticks: 3840,
                    offset_ticks: 0,
                },
                deleted: false,
            },
        );
        for k in 0..8u8 {
            song.notes.insert(
                id(100 + 8 * n + k),
                Note {
                    clip_id: clip,
                    start_tick: 230 * u32::from(k),
                    length_ticks: 170 + 40 * u32::from(k),
                    pitch: 45 + (7 * k + n) % 25,
                    velocity: 30 + 12 * k,
                    deleted: false,
                },
            );
        }
    }
    // The scale of the second track moves in steps, one of them right at a note.
    for (n, tick, value) in [(210u8, 0, 0.0f32), (211, 690, 5.0), (212, 1_333, -7.0)] {
        song.automation_points.insert(
            id(n),
            AutomationPoint {
                target: AutomationTarget::PluginParam {
                    plugin_id: id(59),
                    param_id: scale_params::TRANSPOSE_ST,
                },
                tick,
                value: FiniteF32::new(value).unwrap(),
                curve: AutomationCurve::Step,
                deleted: false,
            },
        );
    }
    GoldenCase {
        name: "midi_fx_suite",
        description: "Chord, scale, velocity and note length in chains (ADR 0019, phase 2)",
        requires_test_plugins: false,
        debug_assert_finite: true,
        start_sample: 0,
        end_sample: 72_000,
        song,
        assets: GoldenAssetStore::new(),
    }
}

fn fixtures_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("fixtures")
        .join("golden")
}

#[cfg(feature = "test-plugins")]
fn encode_planar_pcm_f32_le(left: &[f32], right: &[f32]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity((left.len() + right.len()) * 4);
    for &s in left {
        bytes.extend_from_slice(&s.to_le_bytes());
    }
    for &s in right {
        bytes.extend_from_slice(&s.to_le_bytes());
    }
    bytes
}

#[test]
fn sha256_matches_nist_fips_180_4_vectors() {
    // NIST vector 1: "abc"
    let d1 = Sha256::digest(b"abc");
    assert_eq!(
        sha256_hex(&d1),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );

    // NIST vector 2: empty string ""
    let d2 = Sha256::digest(b"");
    assert_eq!(
        sha256_hex(&d2),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );

    // NIST vector 3: 56-byte multi-block message
    let d3 = Sha256::digest(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq");
    assert_eq!(
        sha256_hex(&d3),
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
    );

    // Canonical -0.0 -> +0.0 parity
    let h_pos = hash_planar_stereo_f32(&[0.0, 0.5], &[0.0, -0.5]);
    let h_neg = hash_planar_stereo_f32(&[-0.0, 0.5], &[-0.0, -0.5]);
    assert_eq!(h_pos, h_neg);
}

#[test]
fn golden_audio_hashes_match_manifest_v1() {
    let update = std::env::var("UPDATE_GOLDEN").as_deref() == Ok("1");
    let dir = fixtures_dir();
    let manifest_path = dir.join("manifest_v1.json");

    let cases = vec![
        build_unity_passthrough(),
        build_crossfade_and_pan(),
        #[cfg(feature = "test-plugins")]
        build_pdc_parallel_bus(),
        build_full_channel_strip(),
        build_fault_injection(),
        build_instruments(),
        build_studio_fx(),
        build_filter_tape_sync(),
        build_sidechain(),
        build_sampler(),
        build_drum_kit(),
        build_grooves(),
        build_midi_fx(),
        build_midi_fx_suite(),
    ];

    if update {
        #[cfg(not(feature = "test-plugins"))]
        {
            panic!(
                "UPDATE_GOLDEN=1 requires `--features test-plugins` so all golden fixtures are written"
            );
        }

        #[cfg(feature = "test-plugins")]
        {
            fs::create_dir_all(dir.join("assets")).expect("create fixtures/golden/assets");
            let mut fixture_entries = Vec::new();

            for case in &cases {
                let mut graph = CompiledGraph::new_boxed();
                compile_into(&case.song, CompileOptions::default(), &mut graph);

                let out = OfflineRenderer::render_range(
                    &graph,
                    &case.assets,
                    case.start_sample,
                    case.end_sample,
                    None,
                    EngineConfig {
                        debug_assert_finite: case.debug_assert_finite,
                    },
                );

                verify_case_semantics(case, &graph, &out);

                let digest = hash_planar_stereo_f32(&out.left, &out.right);
                let sha_hex = sha256_hex(&digest);

                // Export compiled graph (.dgrf), canonical SongState (.song.json), and planar PCM assets.
                let mut dgrf = vec![0u8; daw_graph::encoded_size(&graph)];
                let dgrf_len = encode_graph_into(&graph, &mut dgrf).expect("encode .dgrf");
                dgrf.truncate(dgrf_len);
                let dgrf_rel = format!("{}.dgrf", case.name);
                fs::write(dir.join(&dgrf_rel), &dgrf).expect("write .dgrf");

                let song_rel = format!("{}.song.json", case.name);
                let song_json =
                    serde_json::to_string_pretty(&case.song).expect("serialize SongState");
                fs::write(dir.join(&song_rel), song_json).expect("write .song.json");

                let mut asset_entries = Vec::new();
                for (&h, (ch, l, r)) in &case.assets.assets {
                    let h_hex = h.to_string();
                    let asset_rel = format!("assets/{h_hex}.pcmf32le");
                    let right: &[f32] = if *ch == 1 { &[] } else { r };
                    let pcm_bytes = encode_planar_pcm_f32_le(l, right);
                    fs::write(dir.join(&asset_rel), &pcm_bytes).expect("write .pcmf32le");
                    asset_entries.push(json!({
                        "hash": h_hex,
                        "channels": ch,
                        "total_samples": l.len(),
                        "file": asset_rel,
                    }));
                }

                fixture_entries.push(json!({
                    "name": case.name,
                    "description": case.description,
                    "requires_test_plugins": case.requires_test_plugins,
                    "debug_assert_finite": case.debug_assert_finite,
                    "start_sample": case.start_sample,
                    "end_sample": case.end_sample,
                    "pdc_master_latency": graph.pdc_master_latency,
                    "expected_nan_guard_faults": out.nan_guard_faults,
                    "layout": "planar_stereo_f32_le",
                    "sha256": sha_hex,
                    "compiled_graph_file": dgrf_rel,
                    "song_state_file": song_rel,
                    "assets": asset_entries,
                }));
            }

            let manifest = json!({
                "version": 1,
                "sample_rate_hz": CANONICAL_SAMPLE_RATE_HZ,
                "render_quantum_samples": daw_model::limits::RENDER_QUANTUM_SAMPLES,
                "hash_algorithm": "sha256_planar_stereo_f32_le_canonical_zero",
                "fixtures": fixture_entries,
            });
            let manifest_text =
                serde_json::to_string_pretty(&manifest).expect("serialize manifest") + "\n";
            fs::write(&manifest_path, manifest_text).expect("write manifest_v1.json");
            return;
        }
    }

    // Read-only CI drift verification against fixtures/golden/manifest_v1.json.
    let manifest_raw = fs::read_to_string(&manifest_path).unwrap_or_else(|e| {
        panic!(
            "failed to read {}: {e}. Run `UPDATE_GOLDEN=1 cargo test --offline -p daw-dsp --features test-plugins --release` to generate.",
            manifest_path.display()
        )
    });
    let manifest: Value = serde_json::from_str(&manifest_raw).expect("parse manifest_v1.json");
    let manifest_fixtures = manifest["fixtures"]
        .as_array()
        .expect("manifest.fixtures array");

    #[cfg(feature = "test-plugins")]
    assert_eq!(
        manifest_fixtures.len(),
        cases.len(),
        "manifest_v1.json must contain every golden fixture"
    );

    for case in &cases {
        let entry = manifest_fixtures
            .iter()
            .find(|v| v["name"].as_str() == Some(case.name))
            .unwrap_or_else(|| panic!("fixture `{}` missing from manifest_v1.json", case.name));

        let mut graph = CompiledGraph::new_boxed();
        compile_into(&case.song, CompileOptions::default(), &mut graph);

        let out = OfflineRenderer::render_range(
            &graph,
            &case.assets,
            case.start_sample,
            case.end_sample,
            None,
            EngineConfig {
                debug_assert_finite: case.debug_assert_finite,
            },
        );

        verify_case_semantics(case, &graph, &out);

        let actual_sha = sha256_hex(&hash_planar_stereo_f32(&out.left, &out.right));
        let expected_sha = entry["sha256"].as_str().expect("entry.sha256");
        let expected_faults = entry["expected_nan_guard_faults"]
            .as_u64()
            .expect("entry.expected_nan_guard_faults") as u32;
        let expected_pdc = entry["pdc_master_latency"]
            .as_u64()
            .expect("entry.pdc_master_latency") as u32;

        assert_eq!(
            graph.pdc_master_latency, expected_pdc,
            "fixture `{}` pdc_master_latency drifted",
            case.name
        );
        assert_eq!(
            out.nan_guard_faults, expected_faults,
            "fixture `{}` nan_guard_faults drifted",
            case.name
        );
        assert_eq!(
            actual_sha, expected_sha,
            "fixture `{}` SHA-256 drifted (expected {expected_sha}, got {actual_sha})",
            case.name
        );

        // Verify checked-in .dgrf artifact matches freshly compiled graph bit-for-bit.
        let dgrf_file = entry["compiled_graph_file"]
            .as_str()
            .expect("compiled_graph_file");
        let disk_dgrf = fs::read(dir.join(dgrf_file)).expect("read checked-in .dgrf");
        let mut actual_dgrf = vec![0u8; daw_graph::encoded_size(&graph)];
        encode_graph_into(&graph, &mut actual_dgrf).expect("encode graph");
        assert_eq!(
            actual_dgrf, disk_dgrf,
            "fixture `{}` .dgrf binary drifted from compiler output",
            case.name
        );
    }
}

fn verify_case_semantics(case: &GoldenCase, graph: &CompiledGraph, out: &daw_dsp::RenderOutput) {
    let expected_len = (case.end_sample - case.start_sample) as usize;
    assert_eq!(out.left.len(), expected_len);
    assert_eq!(out.right.len(), expected_len);

    // Master safety invariant: EVERY rendered sample is finite and within [-2.0, +2.0].
    for i in 0..expected_len {
        let l = out.left[i];
        let r = out.right[i];
        assert!(
            l.is_finite() && (-2.0..=2.0).contains(&l),
            "L out of bounds at {i}: {l}"
        );
        assert!(
            r.is_finite() && (-2.0..=2.0).contains(&r),
            "R out of bounds at {i}: {r}"
        );
        assert_ne!(
            l.to_bits(),
            (-0.0f32).to_bits(),
            "uncanonicalized -0.0 in L at {i}"
        );
        assert_ne!(
            r.to_bits(),
            (-0.0f32).to_bits(),
            "uncanonicalized -0.0 in R at {i}"
        );
    }

    match case.name {
        "unity_passthrough" => {
            assert_eq!(out.nan_guard_faults, 0);
            let h = asset_hash(1);
            let (_, src_l, src_r) = case.assets.assets.get(&h).unwrap();
            for i in 0..expected_len {
                let exp_l = if src_l[128 + i] == 0.0 {
                    0.0
                } else {
                    src_l[128 + i]
                };
                let exp_r = if src_r[128 + i] == 0.0 {
                    0.0
                } else {
                    src_r[128 + i]
                };
                assert_eq!(out.left[i].to_bits(), exp_l.to_bits());
                assert_eq!(out.right[i].to_bits(), exp_r.to_bits());
            }
        }
        "pdc_parallel_bus" => {
            assert_eq!(graph.pdc_master_latency, 64);
            assert_eq!(out.nan_guard_faults, 0);
            // Dry L and 64-sample-latent Bus R must be bit-for-bit identical at start_sample == 0!
            for i in 0..expected_len {
                assert_eq!(
                    out.left[i].to_bits(),
                    out.right[i].to_bits(),
                    "pdc_parallel_bus phase mismatch at sample {i}"
                );
            }
        }
        "fault_injection" => {
            assert!(
                out.nan_guard_faults >= 3,
                "expected >= 3 NaN/Inf faults, got {}",
                out.nan_guard_faults
            );
            assert_eq!(out.left[10], 0.0); // NaN flushed
            assert_eq!(out.left[20], 0.0); // +Inf flushed
            assert_eq!(out.left[30], 0.0); // -Inf flushed
            assert_eq!(out.left[40], 2.0); // +5.0 clamped to +2.0
            assert_eq!(out.left[50], -2.0); // -5.0 clamped to -2.0
            assert_eq!(out.left[60].to_bits(), 0.0f32.to_bits()); // -0.0 -> +0.0
        }
        _ => {
            assert_eq!(out.nan_guard_faults, 0);
        }
    }
}
