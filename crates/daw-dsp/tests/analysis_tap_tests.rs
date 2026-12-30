//! Unit tests for the zero-alloc plugin analysis tap (PRD 0022 Phase 1).

use daw_dsp::{AudioEngine, EngineConfig, QuantumTransport, VoiceSource};
use daw_graph::{BuiltinPluginKind, CompileOptions, CompiledClip, CompiledGraph, compile_into};
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, RENDER_QUANTUM_SAMPLES};
use daw_model::plugins::{URI_BUILTIN_EQ4, URI_BUILTIN_SPECTRUM, eq4_params};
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

fn asset_hash(n: u8) -> AssetHash {
    let mut b = [0u8; 32];
    b[31] = n;
    AssetHash::from_bytes(b)
}

struct SineVoice {
    freq_hz: f32,
    amp: f32,
}

impl VoiceSource for SineVoice {
    fn read_clip(
        &self,
        _clip: &CompiledClip,
        clip_timeline_sample: u64,
        _playback_clock_offset: usize,
        left: &mut [f32],
        right: &mut [f32],
    ) -> bool {
        let two_pi_f = 2.0 * core::f32::consts::PI * self.freq_hz / CANONICAL_SAMPLE_RATE_HZ as f32;
        for i in 0..left.len() {
            let s = self.amp * libm::sinf(two_pi_f * (clip_timeline_sample as usize + i) as f32);
            left[i] = s;
            right[i] = s * 0.5;
        }
        true
    }
}

fn build_eq4_song(bypass: bool, mid_gain_db: f32) -> (SongState, EntityId) {
    let master_id = id(1);
    let track_id = id(2);
    let eq_id = id(10);
    let clip_id = id(20);
    let hash = asset_hash(1);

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
    tracks.insert(
        track_id,
        Track {
            name: "Tone".into(),
            kind: TrackKind::Audio,
            rank: Rank::new("A").unwrap(),
            color_rgb: 0x003B_82F6,
            gain_db: FiniteF32::new(0.0).unwrap(),
            pan: FiniteF32::new(0.0).unwrap(),
            mute: false,
            solo: false,
            output_track_id: Some(master_id),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        },
    );

    let mut audio_assets = BTreeMap::new();
    audio_assets.insert(
        hash,
        AudioAsset {
            hash,
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            channels: 2,
            total_samples: 48_000,
            chunk_hashes: vec![hash],
            peaks_hash: hash,
            codec: AudioCodec::PcmF32Le,
        },
    );

    let mut clips = BTreeMap::new();
    clips.insert(
        clip_id,
        Clip {
            track_id,
            name: "Sine".into(),
            start: TimelinePos::Samples(0),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: hash,
                asset_offset_samples: 0,
                length_samples: 48_000,
                gain_db: FiniteF32::new(0.0).unwrap(),
                fade_in_samples: 0,
                fade_out_samples: 0,
            },
            deleted: false,
        },
    );

    let mut plugins = BTreeMap::new();
    plugins.insert(
        eq_id,
        PluginInstance {
            track_id,
            slot_rank: Rank::first(),
            plugin_uri: URI_BUILTIN_EQ4.into(),
            bypass,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );

    let mut plugin_params = BTreeMap::new();
    plugin_params.insert(
        (eq_id, eq4_params::MID_FREQ_HZ),
        FiniteF32::new(1_000.0).unwrap(),
    );
    plugin_params.insert(
        (eq_id, eq4_params::MID_GAIN_DB),
        FiniteF32::new(mid_gain_db).unwrap(),
    );
    plugin_params.insert((eq_id, eq4_params::MID_Q), FiniteF32::new(1.0).unwrap());

    let state = SongState {
        meta: SongMeta {
            title: "Analysis Tap Test".into(),
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            ppq: 960,
            time_sig_num: 4,
            time_sig_den: 4,
            master_track_id: master_id,
            default_groove_id: None,
            groove_amount_bp: 10_000,
        },
        tempo_events: BTreeMap::new(),
        markers: BTreeMap::new(),
        grooves: BTreeMap::new(),
        tracks,
        audio_assets,
        clips,
        plugins,
        plugin_params,
        pad_samples: BTreeMap::new(),
        automation_points: BTreeMap::new(),
        routes: BTreeMap::new(),
        notes: BTreeMap::new(),
    };
    (state, eq_id)
}

fn rms(samples: &[f32]) -> f32 {
    let sum: f32 = samples.iter().map(|&x| x * x).sum();
    libm::sqrtf(sum / samples.len() as f32)
}

#[test]
fn analysis_tap_captures_pre_and_post_without_altering_output() {
    let (song, eq_id) = build_eq4_song(false, 12.0);
    let mut graph = CompiledGraph::new_boxed();
    compile_into(&song, CompileOptions::default(), &mut graph);

    let mut engine_ref = AudioEngine::new(EngineConfig::default());
    let mut engine_tap = AudioEngine::new(EngineConfig::default());
    engine_ref.hydrate_graph_immediate(&graph, 0);
    engine_tap.hydrate_graph_immediate(&graph, 0);
    engine_tap.set_analysis_tap(Some(eq_id), true);

    let voices = SineVoice {
        freq_hz: 1_000.0,
        amp: 0.25,
    };
    let zeros = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let input: [&[f32]; 2] = [&zeros, &zeros];

    let mut ref_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut ref_r = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut tap_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut tap_r = [0.0f32; RENDER_QUANTUM_SAMPLES];

    for q in 0..8usize {
        let transport = QuantumTransport {
            transport_sample: (q * RENDER_QUANTUM_SAMPLES) as i64,
            playback_clock: (q * RENDER_QUANTUM_SAMPLES) as i32,
            is_playing: true,
            ..QuantumTransport::default()
        };
        engine_ref.process_quantum(transport, &input, &voices, &mut [&mut ref_l, &mut ref_r]);
        engine_tap.process_quantum(transport, &input, &voices, &mut [&mut tap_l, &mut tap_r]);

        // Output must be 100% bit-exact identical whether the tap is active or not.
        assert_eq!(ref_l, tap_l);
        assert_eq!(ref_r, tap_r);
    }

    let tap = engine_tap.analysis_tap();
    assert!(tap.captured);
    assert!(tap.has_pre);
    assert!(!engine_ref.analysis_tap().captured);

    // +12 dB mid bell at 1 kHz boosts post RMS by ~4x relative to pre RMS.
    let pre_rms = rms(&tap.pre[0]);
    let post_rms = rms(&tap.post[0]);
    assert!(
        pre_rms > 0.1,
        "expected non-silent pre signal, got {pre_rms}"
    );
    let gain_ratio = post_rms / pre_rms;
    assert!(
        (gain_ratio - 3.98).abs() < 0.35,
        "expected ~+12 dB (~4x) boost in post tap, got ratio {gain_ratio}"
    );
}

#[test]
fn bypassed_plugin_tap_reflects_identical_dry_signal() {
    let (song, eq_id) = build_eq4_song(true, 12.0);
    let mut graph = CompiledGraph::new_boxed();
    compile_into(&song, CompileOptions::default(), &mut graph);

    let mut engine = AudioEngine::new(EngineConfig::default());
    engine.hydrate_graph_immediate(&graph, 0);
    engine.set_analysis_tap(Some(eq_id), true);

    let voices = SineVoice {
        freq_hz: 440.0,
        amp: 0.3,
    };
    let zeros = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let input: [&[f32]; 2] = [&zeros, &zeros];
    let mut out_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut out_r = [0.0f32; RENDER_QUANTUM_SAMPLES];

    let transport = QuantumTransport {
        transport_sample: 0,
        playback_clock: 0,
        is_playing: true,
        ..QuantumTransport::default()
    };
    engine.process_quantum(transport, &input, &voices, &mut [&mut out_l, &mut out_r]);

    let tap = engine.analysis_tap();
    assert!(tap.captured);
    assert!(tap.has_pre);
    assert_eq!(tap.pre[0], tap.post[0]);
    assert_eq!(tap.pre[1], tap.post[1]);
    assert!(rms(&tap.post[0]) > 0.1);
}

#[test]
fn post_only_and_cleared_tap_flags_behave_cleanly() {
    let (song, eq_id) = build_eq4_song(false, -6.0);
    let mut graph = CompiledGraph::new_boxed();
    compile_into(&song, CompileOptions::default(), &mut graph);

    let mut engine = AudioEngine::new(EngineConfig::default());
    engine.hydrate_graph_immediate(&graph, 0);

    let voices = SineVoice {
        freq_hz: 1_000.0,
        amp: 0.25,
    };
    let zeros = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let input: [&[f32]; 2] = [&zeros, &zeros];
    let mut out_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut out_r = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let transport = QuantumTransport {
        transport_sample: 0,
        playback_clock: 0,
        is_playing: true,
        ..QuantumTransport::default()
    };

    engine.set_analysis_tap(Some(eq_id), false);
    engine.process_quantum(transport, &input, &voices, &mut [&mut out_l, &mut out_r]);
    assert!(engine.analysis_tap().captured);
    assert!(!engine.analysis_tap().has_pre);
    assert!(rms(&engine.analysis_tap().post[0]) > 0.05);

    engine.set_analysis_tap(None, false);
    engine.process_quantum(transport, &input, &voices, &mut [&mut out_l, &mut out_r]);
    assert!(!engine.analysis_tap().captured);
    assert!(!engine.analysis_tap().has_pre);
}

struct DualSineVoice {
    left_hz: f32,
    left_amp: f32,
    right_hz: f32,
    right_amp: f32,
    invert_right: bool,
}

impl VoiceSource for DualSineVoice {
    fn read_clip(
        &self,
        _clip: &CompiledClip,
        clip_timeline_sample: u64,
        _playback_clock_offset: usize,
        left: &mut [f32],
        right: &mut [f32],
    ) -> bool {
        let two_pi = 2.0 * core::f32::consts::PI / CANONICAL_SAMPLE_RATE_HZ as f32;
        for i in 0..left.len() {
            let n = (clip_timeline_sample as usize + i) as f32;
            left[i] = self.left_amp * libm::sinf(two_pi * self.left_hz * n);
            let r = self.right_amp * libm::sinf(two_pi * self.right_hz * n);
            right[i] = if self.invert_right { -r } else { r };
        }
        true
    }
}

#[test]
fn spectrum_plugin_is_bit_exact_zero_latency_passthrough_and_captures_stereo_tap() {
    let (mut song_ref, eq_id) = build_eq4_song(false, 6.0);
    let master_id = song_ref.meta.master_track_id;
    let track_id = song_ref.plugins[&eq_id].track_id;

    let mut song_with_spectrum = song_ref.clone();
    let track_spec_id = id(30);
    let master_spec_id = id(31);
    song_with_spectrum.plugins.insert(
        track_spec_id,
        PluginInstance {
            track_id,
            slot_rank: Rank::new("Z").unwrap(),
            plugin_uri: URI_BUILTIN_SPECTRUM.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    song_with_spectrum.plugins.insert(
        master_spec_id,
        PluginInstance {
            track_id: master_id,
            slot_rank: Rank::first(),
            plugin_uri: URI_BUILTIN_SPECTRUM.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );

    let mut graph_ref = CompiledGraph::new_boxed();
    let diags_ref = compile_into(&song_ref, CompileOptions::default(), &mut graph_ref);
    assert!(
        diags_ref.is_empty(),
        "unexpected diagnostics: {diags_ref:?}"
    );

    let mut graph_spec = CompiledGraph::new_boxed();
    let diags_spec = compile_into(
        &song_with_spectrum,
        CompileOptions::default(),
        &mut graph_spec,
    );
    assert!(
        diags_spec.is_empty(),
        "Spectrum plugin must compile with zero diagnostics: {diags_spec:?}"
    );

    let compiled_master_spec = graph_spec
        .plugins()
        .iter()
        .find(|p| p.plugin_id == master_spec_id)
        .expect("compiled master Spectrum plugin");
    assert_eq!(
        compiled_master_spec.builtin_kind,
        BuiltinPluginKind::Spectrum
    );
    assert_eq!(compiled_master_spec.latency_samples, 0);
    assert_eq!(compiled_master_spec.pool_slot, None);

    let mut engine_ref = AudioEngine::new(EngineConfig::default());
    let mut engine_spec = AudioEngine::new(EngineConfig::default());
    engine_ref.hydrate_graph_immediate(&graph_ref, 0);
    engine_spec.hydrate_graph_immediate(&graph_spec, 0);
    engine_spec.set_analysis_tap(Some(master_spec_id), true);

    let voices = DualSineVoice {
        left_hz: 440.0,
        left_amp: 0.4,
        right_hz: 1_000.0,
        right_amp: 0.2,
        invert_right: false,
    };
    let zeros = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let input: [&[f32]; 2] = [&zeros, &zeros];
    let mut ref_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut ref_r = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut spec_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
    let mut spec_r = [0.0f32; RENDER_QUANTUM_SAMPLES];

    for q in 0..8usize {
        let transport = QuantumTransport {
            transport_sample: (q * RENDER_QUANTUM_SAMPLES) as i64,
            playback_clock: (q * RENDER_QUANTUM_SAMPLES) as i32,
            is_playing: true,
            ..QuantumTransport::default()
        };
        engine_ref.process_quantum(transport, &input, &voices, &mut [&mut ref_l, &mut ref_r]);
        engine_spec.process_quantum(transport, &input, &voices, &mut [&mut spec_l, &mut spec_r]);

        // Inserting Spectrum on both track and Master is 100% bit-exact zero-latency passthrough.
        assert_eq!(ref_l.map(f32::to_bits), spec_l.map(f32::to_bits));
        assert_eq!(ref_r.map(f32::to_bits), spec_r.map(f32::to_bits));
    }

    // Master Spectrum tap captures exact stereo L/R signal (pre == post == output).
    let tap = engine_spec.analysis_tap();
    assert!(tap.captured);
    assert!(tap.has_pre);
    assert_eq!(tap.pre[0], tap.post[0]);
    assert_eq!(tap.pre[1], tap.post[1]);
    assert_eq!(tap.post[0], spec_l);
    assert_eq!(tap.post[1], spec_r);
    assert_ne!(
        tap.post[0], tap.post[1],
        "stereo L/R channels must stay distinct"
    );

    // Verify Mid/Side separation on mono center (L == R) vs inverted stereo (L == -R).
    song_ref.plugins.clear();
    song_ref.plugins.insert(
        track_spec_id,
        PluginInstance {
            track_id,
            slot_rank: Rank::first(),
            plugin_uri: URI_BUILTIN_SPECTRUM.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    compile_into(&song_ref, CompileOptions::default(), &mut graph_spec);
    engine_spec.hydrate_graph_immediate(&graph_spec, 0);
    engine_spec.set_analysis_tap(Some(track_spec_id), false);

    let mono_voices = DualSineVoice {
        left_hz: 440.0,
        left_amp: 0.5,
        right_hz: 440.0,
        right_amp: 0.5,
        invert_right: false,
    };
    let transport = QuantumTransport {
        transport_sample: 0,
        playback_clock: 0,
        is_playing: true,
        ..QuantumTransport::default()
    };
    engine_spec.process_quantum(
        transport,
        &input,
        &mono_voices,
        &mut [&mut spec_l, &mut spec_r],
    );
    let mono_tap = engine_spec.analysis_tap();
    assert!(mono_tap.captured);
    let mono_mid: Vec<f32> = (0..RENDER_QUANTUM_SAMPLES)
        .map(|i| 0.5 * (mono_tap.post[0][i] + mono_tap.post[1][i]))
        .collect();
    let mono_side: Vec<f32> = (0..RENDER_QUANTUM_SAMPLES)
        .map(|i| 0.5 * (mono_tap.post[0][i] - mono_tap.post[1][i]))
        .collect();
    assert!(rms(&mono_mid) > 0.25);
    assert_eq!(rms(&mono_side), 0.0);

    let side_voices = DualSineVoice {
        left_hz: 440.0,
        left_amp: 0.5,
        right_hz: 440.0,
        right_amp: 0.5,
        invert_right: true,
    };
    engine_spec.process_quantum(
        transport,
        &input,
        &side_voices,
        &mut [&mut spec_l, &mut spec_r],
    );
    let side_tap = engine_spec.analysis_tap();
    assert!(side_tap.captured);
    let inv_mid: Vec<f32> = (0..RENDER_QUANTUM_SAMPLES)
        .map(|i| 0.5 * (side_tap.post[0][i] + side_tap.post[1][i]))
        .collect();
    let inv_side: Vec<f32> = (0..RENDER_QUANTUM_SAMPLES)
        .map(|i| 0.5 * (side_tap.post[0][i] - side_tap.post[1][i]))
        .collect();
    assert_eq!(rms(&inv_mid), 0.0);
    assert!(rms(&inv_side) > 0.25);
}
