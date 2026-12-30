//! Comprehensive verification tests for `daw-dsp` (ADR 0003 §4, ADR 0004 §2.2, ADR 0006 Pillar 3).

use daw_dsp::{
    AssetReader, AudioEngine, CompNode, DelayNode, DspNode, EngineConfig, Eq4Node, OfflineRenderer,
    PDC_RING_LEN, ParamOverrideTarget, PdcRingBuffer, QuantumTransport, ReverbNode,
    SilenceVoiceSource, TrackTap, VoiceSource, constant_power_pan, db_to_linear,
    equal_power_fade_in, equal_power_fade_out, flush_denormal,
};
use daw_graph::{CompileOptions, CompiledClip, CompiledGraph, compile_into, encode_graph_into};
use daw_model::limits::{
    CANONICAL_SAMPLE_RATE_HZ, MAX_TOTAL_PDC_LATENCY_SAMPLES, RENDER_QUANTUM_SAMPLES,
};
use daw_model::plugins::{
    URI_BUILTIN_DELAY, URI_BUILTIN_EQ4, URI_BUILTIN_REVERB, comp_params, delay_params, eq4_params,
    reverb_params,
};
use daw_model::{
    AssetHash, AudioAsset, AudioCodec, Clip, ClipKind, EntityId, FiniteF32, PluginInstance, Rank,
    SongMeta, SongState, TimelinePos, Track, TrackKind,
};
use std::collections::BTreeMap;

fn id(n: u8) -> EntityId {
    let mut b = [0u8; 16];
    b[15] = n;
    EntityId::from_bytes(b)
}

fn hash(n: u8) -> AssetHash {
    let mut b = [0u8; 32];
    b[31] = n;
    AssetHash::from_bytes(b)
}

struct MapAssets {
    data: BTreeMap<AssetHash, (Vec<f32>, Vec<f32>)>,
}

impl AssetReader for MapAssets {
    fn read_samples(
        &self,
        asset_hash: AssetHash,
        start_sample: u64,
        left: &mut [f32],
        right: &mut [f32],
    ) -> usize {
        let Some((src_l, src_r)) = self.data.get(&asset_hash) else {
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
}

struct CollectingTap {
    tracks: BTreeMap<EntityId, (Vec<f32>, Vec<f32>)>,
}

impl CollectingTap {
    fn new() -> Self {
        Self {
            tracks: BTreeMap::new(),
        }
    }
}

impl TrackTap for CollectingTap {
    fn on_track_samples(&mut self, track_id: EntityId, left: &[f32], right: &[f32]) {
        let entry = self.tracks.entry(track_id).or_default();
        entry.0.extend_from_slice(left);
        entry.1.extend_from_slice(right);
    }
}

fn make_base_song() -> (SongState, EntityId) {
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
    let state = SongState {
        meta: SongMeta {
            title: "Test".into(),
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
    };
    (state, master_id)
}

#[test]
fn unity_passthrough_is_bit_exact() {
    let (mut state, master_id) = make_base_song();
    let trk_l = id(2);
    let trk_r = id(3);
    let h = hash(1);

    // Track L panned hard left (-1.0) + Track R panned hard right (+1.0) at 0 dB -> exact unity L & R.
    state.tracks.insert(
        trk_l,
        Track {
            name: "L".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("A").unwrap(),
            color_rgb: 0x00FF_0000,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(-1.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    state.tracks.insert(
        trk_r,
        Track {
            name: "R".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("B").unwrap(),
            color_rgb: 0x0000_FF00,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(1.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );

    let total = 2048usize;
    let mut src_l = Vec::with_capacity(total);
    let mut src_r = Vec::with_capacity(total);
    for i in 0..total {
        let t = i as f32 / 48_000.0;
        src_l.push(0.75 * libm::sinf(2.0 * core::f32::consts::PI * 440.0 * t));
        src_r.push(0.50 * libm::cosf(2.0 * core::f32::consts::PI * 880.0 * t));
    }

    state.audio_assets.insert(
        h,
        AudioAsset {
            hash: h,
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            channels: 2,
            total_samples: total as u64,
            chunk_hashes: vec![h],
            peaks_hash: h,
            codec: AudioCodec::PcmF32Le,
        },
    );
    state.clips.insert(
        id(10),
        Clip {
            track_id: trk_l,
            name: "Clip L".into(),
            start: TimelinePos::Samples(0),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: h,
                asset_offset_samples: 256,
                length_samples: 1024,
                gain_db: FiniteF32::new(0.0).unwrap(),
                fade_in_samples: 0,
                fade_out_samples: 0,
            },
            deleted: false,
        },
    );
    state.clips.insert(
        id(11),
        Clip {
            track_id: trk_r,
            name: "Clip R".into(),
            start: TimelinePos::Samples(0),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: h,
                asset_offset_samples: 256,
                length_samples: 1024,
                gain_db: FiniteF32::new(0.0).unwrap(),
                fade_in_samples: 0,
                fade_out_samples: 0,
            },
            deleted: false,
        },
    );

    let mut graph = CompiledGraph::new_boxed();
    compile_into(&state, CompileOptions::default(), &mut graph);

    let mut assets = MapAssets {
        data: BTreeMap::new(),
    };
    assets.data.insert(h, (src_l.clone(), src_r.clone()));

    let mut tap = CollectingTap::new();
    let rendered = OfflineRenderer::render_range(
        &graph,
        &assets,
        0,
        1024,
        Some(&mut tap),
        EngineConfig::default(),
    );
    assert_eq!(rendered.nan_guard_faults, 0);
    assert_eq!(rendered.left.len(), 1024);
    assert_eq!(tap.tracks.get(&trk_l).expect("trk_l tap").0.len(), 1024);
    assert_eq!(tap.tracks.get(&trk_r).expect("trk_r tap").1.len(), 1024);

    for i in 0..1024 {
        let exp_l = if src_l[256 + i] == 0.0 {
            0.0
        } else {
            src_l[256 + i]
        };
        let exp_r = if src_r[256 + i] == 0.0 {
            0.0
        } else {
            src_r[256 + i]
        };
        assert_eq!(
            rendered.left[i].to_bits(),
            exp_l.to_bits(),
            "L mismatch at sample {i}"
        );
        assert_eq!(
            rendered.right[i].to_bits(),
            exp_r.to_bits(),
            "R mismatch at sample {i}"
        );
    }
}

#[test]
fn constant_power_pan_minus_3db_center_and_silence_floor() {
    let (pl, pr) = constant_power_pan(0.0);
    let db_l = 20.0 * libm::log10f(pl);
    let db_r = 20.0 * libm::log10f(pr);
    assert!(
        (db_l - (-3.0103)).abs() < 0.001,
        "expected -3.01 dB, got {db_l}"
    );
    assert!(
        (db_r - (-3.0103)).abs() < 0.001,
        "expected -3.01 dB, got {db_r}"
    );

    // Constant power across full [-1, +1] sweep: L² + R² == 1.0
    for step in -20..=20 {
        let pan = (step as f32) / 20.0;
        let (l, r) = constant_power_pan(pan);
        let power = l * l + r * r;
        assert!((power - 1.0).abs() < 1e-6, "pan {pan} power = {power}");
    }

    assert_eq!(constant_power_pan(-1.0), (1.0, 0.0));
    assert_eq!(constant_power_pan(1.0), (0.0, 1.0));
    assert_eq!(db_to_linear(-96.0), 0.0);
    assert_eq!(db_to_linear(-120.0), 0.0);
    assert_eq!(db_to_linear(0.0), 1.0);
}

#[test]
fn equal_power_crossfade_preserves_flat_energy() {
    let fade_len = 512u32;
    for i in 0..fade_len {
        let fi = equal_power_fade_in(i, fade_len);
        let fo = equal_power_fade_out(i, fade_len);
        let energy = fi * fi + fo * fo;
        assert!(
            (energy - 1.0).abs() < 1e-6,
            "crossfade energy at {i} = {energy}"
        );
    }
}

#[test]
fn pdc_ring_buffer_exact_max_delay_16384_zero_overwrite() {
    assert_eq!(
        PDC_RING_LEN,
        MAX_TOTAL_PDC_LATENCY_SAMPLES as usize + RENDER_QUANTUM_SAMPLES
    );
    let mut ring = PdcRingBuffer::new_boxed();
    let max_d = MAX_TOTAL_PDC_LATENCY_SAMPLES; // 16_384 = 128 quanta!

    // Feed 256 consecutive distinct quanta and read back at exact delay == 16_384.
    let mut out_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut out_r = [0.0f32; RENDER_QUANTUM_SAMPLES];

    for q in 0..256usize {
        let mut in_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
        let mut in_r = [0.0f32; RENDER_QUANTUM_SAMPLES];
        for i in 0..RENDER_QUANTUM_SAMPLES {
            let sample_idx = (q * RENDER_QUANTUM_SAMPLES + i) as f32;
            in_l[i] = sample_idx + 1.0;
            in_r[i] = -(sample_idx + 1.0);
        }

        ring.write_block(&in_l, &in_r);
        ring.read_delayed_into(max_d, &mut out_l, &mut out_r);

        for i in 0..RENDER_QUANTUM_SAMPLES {
            let cur_idx = q * RENDER_QUANTUM_SAMPLES + i;
            if cur_idx < max_d as usize {
                assert_eq!(out_l[i], 0.0, "expected initial silence at {cur_idx}");
                assert_eq!(out_r[i], 0.0, "expected initial silence at {cur_idx}");
            } else {
                let expected = (cur_idx - max_d as usize) as f32 + 1.0;
                assert_eq!(
                    out_l[i], expected,
                    "PDC ring overwrite or drift at sample {cur_idx}"
                );
                assert_eq!(out_r[i], -expected);
            }
        }
    }
}

#[test]
fn entity_id_keyed_dsp_state_persists_across_track_insert_reorder_and_delete() {
    let (mut song_a, master_id) = make_base_song();
    let trk_main = id(2);
    let trk_other = id(3);
    let delay_id = id(20);
    let reverb_id = id(21);

    song_a.tracks.insert(
        trk_main,
        Track {
            name: "Synth".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("M").unwrap(),
            color_rgb: 0x0011_2233,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(0.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    song_a.plugins.insert(
        delay_id,
        PluginInstance {
            track_id: trk_main,
            slot_rank: Rank::new("A").unwrap(),
            plugin_uri: URI_BUILTIN_DELAY.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    song_a.plugins.insert(
        reverb_id,
        PluginInstance {
            track_id: trk_main,
            slot_rank: Rank::new("B").unwrap(),
            plugin_uri: URI_BUILTIN_REVERB.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    song_a.plugin_params.insert(
        (delay_id, delay_params::TIME_L_MS),
        FiniteF32::new(20.0).unwrap(),
    );
    song_a.plugin_params.insert(
        (delay_id, delay_params::TIME_R_MS),
        FiniteF32::new(20.0).unwrap(),
    );
    song_a.plugin_params.insert(
        (delay_id, delay_params::FEEDBACK_PCT),
        FiniteF32::new(75.0).unwrap(),
    );
    song_a.plugin_params.insert(
        (delay_id, delay_params::MIX_PCT),
        FiniteF32::new(100.0).unwrap(),
    );
    song_a.plugin_params.insert(
        (reverb_id, reverb_params::ROOM_SIZE_PCT),
        FiniteF32::new(90.0).unwrap(),
    );
    song_a.plugin_params.insert(
        (reverb_id, reverb_params::MIX_PCT),
        FiniteF32::new(100.0).unwrap(),
    );

    // Build song_b with an inserted track ranked BEFORE trk_main (shifts trk_main's positional index!).
    let mut song_b = song_a.clone();
    song_b.tracks.insert(
        trk_other,
        Track {
            name: "Inserted First".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("A").unwrap(),
            color_rgb: 0x0044_5566,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(0.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );

    let mut ga = CompiledGraph::new_boxed();
    let mut gb = CompiledGraph::new_boxed();
    compile_into(&song_a, CompileOptions::default(), &mut ga);
    compile_into(&song_b, CompileOptions::default(), &mut gb);

    // Verify trk_main actually changed positional track_idx between graph A and graph B!
    assert_ne!(ga.find_track_idx(trk_main), gb.find_track_idx(trk_main));

    let mut enc_a = vec![0u8; daw_graph::encoded_size(&ga)];
    encode_graph_into(&ga, &mut enc_a).unwrap();
    let mut enc_b = vec![0u8; daw_graph::encoded_size(&gb)];
    encode_graph_into(&gb, &mut enc_b).unwrap();

    let mut engine = AudioEngine::new(EngineConfig::default());
    engine.decode_graph_into_inactive(&enc_a, 1).unwrap();
    engine.commit_inactive_graph();

    let mut out_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut out_r = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let silence = [0.0f32; RENDER_QUANTUM_SAMPLES];

    // Feed an impulse via live input monitoring to excite delay & reverb tails.
    let mut impulse = [0.0f32; RENDER_QUANTUM_SAMPLES];
    impulse[0] = 0.9;
    let transport_imp = QuantumTransport {
        armed_track_id: Some(trk_main),
        input_monitoring: true,
        is_playing: false,
        ..Default::default()
    };
    {
        let mut outs: [&mut [f32]; 2] = [&mut out_l, &mut out_r];
        engine.process_quantum(
            transport_imp,
            &[&impulse, &impulse],
            &SilenceVoiceSource,
            &mut outs,
        );
    }

    // Pump 20 quanta of silence so delay + reverb ring nicely.
    let transport_sil = QuantumTransport {
        armed_track_id: Some(trk_main),
        input_monitoring: true,
        is_playing: false,
        ..Default::default()
    };
    for _ in 0..20 {
        let mut outs: [&mut [f32]; 2] = [&mut out_l, &mut out_r];
        engine.process_quantum(
            transport_sil,
            &[&silence, &silence],
            &SilenceVoiceSource,
            &mut outs,
        );
    }

    // Swap in graph B (track inserted before trk_main, shifting trk_main's index).
    engine.decode_graph_into_inactive(&enc_b, 2).unwrap();
    engine.commit_inactive_graph();

    // Tail energy MUST survive the swap (proving EntityId-keyed DSP state persisted!).
    let mut tail_energy = 0.0f32;
    for _ in 0..10 {
        let mut outs: [&mut [f32]; 2] = [&mut out_l, &mut out_r];
        engine.process_quantum(
            transport_sil,
            &[&silence, &silence],
            &SilenceVoiceSource,
            &mut outs,
        );
        for i in 0..RENDER_QUANTUM_SAMPLES {
            tail_energy += out_l[i] * out_l[i] + out_r[i] * out_r[i];
        }
    }
    assert!(
        tail_energy > 1e-4,
        "expected delay/reverb tail to persist across track insert/reorder swap, got energy={tail_energy}"
    );
}

#[test]
fn subnormal_silence_decay_flushes_all_builtin_states_to_exact_zero() {
    assert_eq!(flush_denormal(1e-25), 0.0);
    assert_eq!(flush_denormal(-1e-30), 0.0);
    assert_eq!(flush_denormal(f32::NAN), 0.0);
    assert_eq!(flush_denormal(f32::INFINITY), 0.0);
    assert_eq!(flush_denormal(1e-10), 1e-10);

    // 1. Eq4Node
    let mut eq = Eq4Node::new();
    eq.set_param_immediate(eq4_params::HPF_ENABLED, 1.0);
    eq.set_param_immediate(eq4_params::MID_GAIN_DB, 12.0);
    eq.set_param_immediate(eq4_params::MID_Q, 8.0);
    let mut l = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut r = [0.0f32; RENDER_QUANTUM_SAMPLES];
    l[0] = 1.0;
    r[0] = -1.0;
    eq.process_stereo(&mut l, &mut r);
    for _ in 0..400 {
        l.fill(0.0);
        r.fill(0.0);
        eq.process_stereo(&mut l, &mut r);
    }
    assert!(
        eq.is_state_zero(),
        "Eq4Node state did not flush to exact 0.0"
    );

    // 2. CompNode
    let mut comp = CompNode::new();
    comp.set_param_immediate(comp_params::THRESHOLD_DB, -30.0);
    comp.set_param_immediate(comp_params::RELEASE_MS, 20.0);
    l.fill(0.8);
    r.fill(0.8);
    comp.process_stereo(&mut l, &mut r);
    for _ in 0..500 {
        l.fill(0.0);
        r.fill(0.0);
        comp.process_stereo(&mut l, &mut r);
    }
    assert!(
        comp.is_state_zero(),
        "CompNode envelope did not flush to exact 0.0"
    );

    // 3. DelayNode
    let mut delay = DelayNode::new_boxed();
    delay.set_param_immediate(delay_params::TIME_L_MS, 10.0);
    delay.set_param_immediate(delay_params::TIME_R_MS, 10.0);
    delay.set_param_immediate(delay_params::FEEDBACK_PCT, 50.0);
    l.fill(0.0);
    r.fill(0.0);
    l[0] = 0.8;
    r[0] = 0.8;
    delay.process_stereo(&mut l, &mut r);
    for _ in 0..1500 {
        l.fill(0.0);
        r.fill(0.0);
        delay.process_stereo(&mut l, &mut r);
    }
    assert!(
        delay.is_state_zero(),
        "DelayNode state did not flush to exact 0.0"
    );

    // 4. ReverbNode
    let mut reverb = ReverbNode::new_boxed();
    reverb.set_param_immediate(reverb_params::ROOM_SIZE_PCT, 10.0);
    reverb.set_param_immediate(reverb_params::PRE_DELAY_MS, 2.0);
    l.fill(0.0);
    r.fill(0.0);
    l[0] = 0.8;
    r[0] = 0.8;
    reverb.process_stereo(&mut l, &mut r);
    for _ in 0..1500 {
        l.fill(0.0);
        r.fill(0.0);
        reverb.process_stereo(&mut l, &mut r);
    }
    assert!(
        reverb.is_state_zero(),
        "ReverbNode FDN state did not flush to exact 0.0"
    );
}

#[test]
fn negative_transport_sample_triggers_count_in_metronome_clicks() {
    let (state, _master_id) = make_base_song();
    let mut graph = CompiledGraph::new_boxed();
    compile_into(&state, CompileOptions::default(), &mut graph);

    let mut engine = AudioEngine::new(EngineConfig::default());
    engine.hydrate_graph_immediate(&graph, 0);

    let silence = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut out_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut out_r = [0.0f32; RENDER_QUANTUM_SAMPLES];

    // At 120 BPM 4/4, 1 beat = 24_000 samples. 1-bar count-in starts at -96_000.
    // Beats fire at -96_000 (downbeat), -72_000, -48_000, -24_000, and 0 (Bar 1 Beat 1).
    let expected_beats: [i64; 5] = [-96_000, -72_000, -48_000, -24_000, 0];
    let mut detected_clicks = [false; 5];

    let mut pos = -96_000i64;
    while pos <= 1024 {
        let transport = QuantumTransport {
            transport_sample: pos,
            playback_clock: (pos + 96_000) as i32,
            is_playing: true,
            metronome_enabled: true,
            metronome_gain: 1.0,
            ..Default::default()
        };
        let mut outs: [&mut [f32]; 2] = [&mut out_l, &mut out_r];
        engine.process_quantum(
            transport,
            &[&silence, &silence],
            &SilenceVoiceSource,
            &mut outs,
        );

        let peak = out_l.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        for (idx, &beat_s) in expected_beats.iter().enumerate() {
            if beat_s >= pos && beat_s < pos + (RENDER_QUANTUM_SAMPLES as i64) && peak > 0.1 {
                detected_clicks[idx] = true;
            }
        }
        pos += RENDER_QUANTUM_SAMPLES as i64;
    }

    assert_eq!(
        detected_clicks,
        [true, true, true, true, true],
        "expected metronome clicks on all 4 count-in beats + Bar 1 Beat 1"
    );
}

#[test]
fn non_128_aligned_loop_wrap_splits_clip_playback_cleanly() {
    let (mut state, master_id) = make_base_song();
    let trk_id = id(2);
    let h = hash(7);

    state.tracks.insert(
        trk_id,
        Track {
            name: "Loop".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("A").unwrap(),
            color_rgb: 0x00AA_BBCC,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(-1.0).unwrap(), // hard-left => 1.0 exact on L
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );

    let total = 2000usize;
    let src: Vec<f32> = (0..total).map(|i| (i as f32) * 0.0005).collect();

    state.audio_assets.insert(
        h,
        AudioAsset {
            hash: h,
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            channels: 2,
            total_samples: total as u64,
            chunk_hashes: vec![h],
            peaks_hash: h,
            codec: AudioCodec::PcmF32Le,
        },
    );
    state.clips.insert(
        id(10),
        Clip {
            track_id: trk_id,
            name: "Ramp".into(),
            start: TimelinePos::Samples(0),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: h,
                asset_offset_samples: 0,
                length_samples: total as u64,
                gain_db: FiniteF32::new(0.0).unwrap(),
                fade_in_samples: 0,
                fade_out_samples: 0,
            },
            deleted: false,
        },
    );

    let mut graph = CompiledGraph::new_boxed();
    compile_into(&state, CompileOptions::default(), &mut graph);
    let mut engine = AudioEngine::new(EngineConfig::default());
    engine.hydrate_graph_immediate(&graph, 0);

    struct RampVoices(Vec<f32>);
    impl VoiceSource for RampVoices {
        fn read_clip(
            &self,
            _clip: &CompiledClip,
            clip_timeline_sample: u64,
            _playback_clock_offset: usize,
            left: &mut [f32],
            right: &mut [f32],
        ) -> bool {
            let s = clip_timeline_sample as usize;
            let n = left.len();
            left.copy_from_slice(&self.0[s..s + n]);
            right.copy_from_slice(&self.0[s..s + n]);
            true
        }
    }

    // Loop [100 .. 300): quantum starting at 256 straddles loop_end=300!
    // Samples 0..44 should come from timeline [256..300), samples 44..128 from [100..184).
    let transport = QuantumTransport {
        transport_sample: 256,
        playback_clock: 256,
        loop_enabled: true,
        loop_start: 100,
        loop_end: 300,
        is_playing: true,
        ..Default::default()
    };
    let silence = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut out_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut out_r = [0.0f32; RENDER_QUANTUM_SAMPLES];
    {
        let mut outs: [&mut [f32]; 2] = [&mut out_l, &mut out_r];
        engine.process_quantum(
            transport,
            &[&silence, &silence],
            &RampVoices(src.clone()),
            &mut outs,
        );
    }

    for i in 0..44 {
        assert_eq!(
            out_l[i].to_bits(),
            src[256 + i].to_bits(),
            "pre-wrap mismatch at {i}"
        );
    }
    for (i, &sample) in out_l.iter().enumerate().skip(44) {
        let wrapped_idx = 100 + (i - 44);
        assert_eq!(
            sample.to_bits(),
            src[wrapped_idx].to_bits(),
            "post-wrap mismatch at {i}"
        );
    }
}

#[test]
fn param_override_clears_automatically_when_swapped_graph_seq_supersedes() {
    let (mut state, master_id) = make_base_song();
    let trk_id = id(2);
    state.tracks.insert(
        trk_id,
        Track {
            name: "Mon".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("A").unwrap(),
            color_rgb: 0x0011_2233,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(-1.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );

    let mut graph = CompiledGraph::new_boxed();
    compile_into(&state, CompileOptions::default(), &mut graph);
    let mut enc = vec![0u8; daw_graph::encoded_size(&graph)];
    encode_graph_into(&graph, &mut enc).unwrap();

    let mut engine = AudioEngine::new(EngineConfig::default());
    engine.decode_graph_into_inactive(&enc, 5).unwrap();
    engine.commit_inactive_graph();
    assert_eq!(engine.active_graph_seq(), 5);

    // Override TrackGain to -96 dB (silence) at seq 5.
    engine.set_param_override(ParamOverrideTarget::TrackGain(trk_id), -96.0);

    let dc = [0.5f32; RENDER_QUANTUM_SAMPLES];
    let mut out_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut out_r = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let transport = QuantumTransport {
        armed_track_id: Some(trk_id),
        input_monitoring: true,
        ..Default::default()
    };

    // Process 2 quanta so gain ramp settles to 0.0.
    for _ in 0..2 {
        let mut outs: [&mut [f32]; 2] = [&mut out_l, &mut out_r];
        engine.process_quantum(transport, &[&dc, &dc], &SilenceVoiceSource, &mut outs);
    }
    assert_eq!(out_l[127], 0.0, "override should silence track");

    // Swap in graph seq 6 (>= 5): override must auto-clear and track returns to 0 dB!
    engine.decode_graph_into_inactive(&enc, 6).unwrap();
    engine.commit_inactive_graph();
    for _ in 0..2 {
        let mut outs: [&mut [f32]; 2] = [&mut out_l, &mut out_r];
        engine.process_quantum(transport, &[&dc, &dc], &SilenceVoiceSource, &mut outs);
    }
    assert!(
        (out_l[127] - 0.5).abs() < 1e-5,
        "expected track to return to 0.5 after override auto-cleared on seq 6 swap, got {}",
        out_l[127]
    );
}

#[cfg(feature = "test-plugins")]
#[test]
fn offline_renderer_pdc_alignment_and_trimmed_track_tap_at_start_zero() {
    use daw_graph::URI_TEST_FIXED_LATENCY_64;

    let (mut state, master_id) = make_base_song();
    let dry_id = id(2);
    let wet_src_id = id(3);
    let bus_id = id(4);
    let plug_id = id(20);
    let h = hash(9);

    state.tracks.insert(
        bus_id,
        Track {
            name: "Latent Bus".into(),
            kind: TrackKind::Bus,
            rank: Rank::new("M").unwrap(),
            color_rgb: 0x0011_99FF,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(0.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    state.tracks.insert(
        dry_id,
        Track {
            name: "Dry L".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("A").unwrap(),
            color_rgb: 0x00FF_0000,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(-1.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    state.tracks.insert(
        wet_src_id,
        Track {
            name: "Wet R".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("B").unwrap(),
            color_rgb: 0x0000_FF00,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(1.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(bus_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    state.plugins.insert(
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

    let len = 512usize;
    let mut sig = vec![0.0f32; len];
    sig[0] = 0.8;
    for (i, s) in sig.iter_mut().enumerate().skip(1) {
        *s = 0.4 * libm::sinf(2.0 * core::f32::consts::PI * 500.0 * (i as f32) / 48_000.0);
    }

    state.audio_assets.insert(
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
    for (cid, tid) in [(id(30), dry_id), (id(31), wet_src_id)] {
        state.clips.insert(
            cid,
            Clip {
                track_id: tid,
                name: "Test".into(),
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

    let mut graph = CompiledGraph::new_boxed();
    compile_into(&state, CompileOptions::default(), &mut graph);
    assert_eq!(graph.pdc_master_latency, 64);

    let mut assets = MapAssets {
        data: BTreeMap::new(),
    };
    assets.data.insert(h, (sig.clone(), sig.clone()));

    let mut tap = CollectingTap::new();
    let out = OfflineRenderer::render_range(
        &graph,
        &assets,
        0,
        len as u64,
        Some(&mut tap),
        EngineConfig::default(),
    );

    assert_eq!(out.left.len(), len);
    assert_eq!(out.right.len(), len);

    // Master L (dry delayed by PDC 64) and Master R (bus delayed by plugin 64) must match bit-for-bit from sample 0!
    for (i, &s) in sig.iter().enumerate() {
        let exp = if s == 0.0 { 0.0 } else { s };
        assert_eq!(
            out.left[i].to_bits(),
            exp.to_bits(),
            "Dry L mismatch at {i}"
        );
        assert_eq!(
            out.right[i].to_bits(),
            exp.to_bits(),
            "Wet R mismatch at {i}"
        );
    }

    // TrackTap must trim EVERY track strictly to [cumulative_latency(track) .. +len):
    // - dry_id has cumulative_latency == 0
    // - bus_id has cumulative_latency == 64
    // Both must have exact length `len` and match `sig` with zero leading/trailing PDC bleed!
    let (dry_tap_l, _) = tap.tracks.get(&dry_id).expect("dry track tap");
    let (_, bus_tap_r) = tap.tracks.get(&bus_id).expect("bus track tap");
    assert_eq!(dry_tap_l.len(), len);
    assert_eq!(bus_tap_r.len(), len);
    for i in 0..len {
        assert_eq!(
            dry_tap_l[i].to_bits(),
            sig[i].to_bits(),
            "dry tap mismatch at {i}"
        );
        assert_eq!(
            bus_tap_r[i].to_bits(),
            sig[i].to_bits(),
            "bus tap mismatch at {i}"
        );
    }
}

#[test]
fn dsp_node_ignores_non_finite_and_unknown_params_and_clamps() {
    let mut eq = Eq4Node::new();
    eq.set_param(eq4_params::MID_GAIN_DB, f32::NAN);
    eq.set_param(eq4_params::MID_GAIN_DB, f32::INFINITY);
    eq.set_param(9999, 42.0);
    eq.set_param_immediate(eq4_params::MID_GAIN_DB, 999.0); // clamped to +18 dB

    let mut l = [0.25f32; RENDER_QUANTUM_SAMPLES];
    let mut r = [0.25f32; RENDER_QUANTUM_SAMPLES];
    eq.process_stereo(&mut l, &mut r);
    assert!(l.iter().all(|x| x.is_finite()));
    assert!(r.iter().all(|x| x.is_finite()));

    // reset() preserves parameter targets while clearing histories.
    eq.reset();
    assert!(eq.is_state_zero());
}

#[test]
fn eq4_hpf_toggle_resets_state_and_crossfades_without_nan() {
    let mut eq = Eq4Node::new();
    eq.set_param_immediate(eq4_params::HPF_HZ, 200.0);
    let mut l = [0.5f32; RENDER_QUANTUM_SAMPLES];
    let mut r = [0.5f32; RENDER_QUANTUM_SAMPLES];
    eq.process_stereo(&mut l, &mut r);
    // HPF is off => DC passes unmodified.
    assert_eq!(l[127], 0.5);

    // Enable HPF -> 128-sample crossfade + subsequent DC rejection.
    eq.set_param(eq4_params::HPF_ENABLED, 1.0);
    for _ in 0..30 {
        l.fill(0.5);
        r.fill(0.5);
        eq.process_stereo(&mut l, &mut r);
    }
    assert!(l[127].abs() < 0.05, "HPF should reject DC, got {}", l[127]);
}

#[test]
fn bypass_transitions_crossfade_smoothly_without_clicks() {
    let (mut song_on, master_id) = make_base_song();
    let trk_id = id(2);
    let eq_id = id(10);

    song_on.tracks.insert(
        trk_id,
        Track {
            name: "T".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("A").unwrap(),
            color_rgb: 0x0011_2233,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(-1.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );
    song_on.plugins.insert(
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
    song_on.plugin_params.insert(
        (eq_id, eq4_params::LOW_GAIN_DB),
        FiniteF32::new(12.0).unwrap(),
    );

    let mut song_off = song_on.clone();
    song_off.plugins.get_mut(&eq_id).unwrap().bypass = true;

    let mut g_on = CompiledGraph::new_boxed();
    let mut g_off = CompiledGraph::new_boxed();
    compile_into(&song_on, CompileOptions::default(), &mut g_on);
    compile_into(&song_off, CompileOptions::default(), &mut g_off);

    let mut enc_on = vec![0u8; daw_graph::encoded_size(&g_on)];
    encode_graph_into(&g_on, &mut enc_on).unwrap();
    let mut enc_off = vec![0u8; daw_graph::encoded_size(&g_off)];
    encode_graph_into(&g_off, &mut enc_off).unwrap();

    let mut engine = AudioEngine::new(EngineConfig::default());
    engine.decode_graph_into_inactive(&enc_on, 1).unwrap();
    engine.commit_inactive_graph();

    let dc = [0.2f32; RENDER_QUANTUM_SAMPLES];
    let mut out_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut out_r = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let transport = QuantumTransport {
        armed_track_id: Some(trk_id),
        input_monitoring: true,
        ..Default::default()
    };

    for _ in 0..5 {
        let mut outs: [&mut [f32]; 2] = [&mut out_l, &mut out_r];
        engine.process_quantum(transport, &[&dc, &dc], &SilenceVoiceSource, &mut outs);
    }
    let active_level = out_l[127];
    assert!(
        active_level > 0.5,
        "EQ +12 dB low shelf should boost DC, got {active_level}"
    );

    // Transition active -> bypassed: should crossfade back to dry 0.2.
    engine.decode_graph_into_inactive(&enc_off, 2).unwrap();
    engine.commit_inactive_graph();
    for _ in 0..2 {
        let mut outs: [&mut [f32]; 2] = [&mut out_l, &mut out_r];
        engine.process_quantum(transport, &[&dc, &dc], &SilenceVoiceSource, &mut outs);
    }
    assert!(
        (out_l[127] - 0.2).abs() < 1e-5,
        "bypassed output should return to dry 0.2"
    );

    // Transition bypassed -> active: should crossfade smoothly back to boosted level.
    engine.decode_graph_into_inactive(&enc_on, 3).unwrap();
    engine.commit_inactive_graph();
    for _ in 0..5 {
        let mut outs: [&mut [f32]; 2] = [&mut out_l, &mut out_r];
        engine.process_quantum(transport, &[&dc, &dc], &SilenceVoiceSource, &mut outs);
    }
    assert!(out_l[127] > 0.5, "re-enabled EQ should boost again");
}
