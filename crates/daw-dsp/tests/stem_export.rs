//! Multi-stem export planning, null-test parity within -120 dBFS, muted selected-track fix,
//! Tape hiss retention, and sends-to-master detection (PRD 0011 Phase 2a).

use daw_dsp::{
    AssetReader, EngineConfig, OfflineSession, TrackTap, force_track_audible, plan_stems,
};
use daw_graph::{CompileOptions, CompiledGraph, compile_into};
use daw_model::limits::CANONICAL_SAMPLE_RATE_HZ;
use daw_model::plugins::{
    URI_BUILTIN_COMP, URI_BUILTIN_EQ4, URI_BUILTIN_LIMITER, URI_BUILTIN_REVERB, URI_BUILTIN_SYNTH,
    URI_BUILTIN_TAPE, comp_params, eq4_params, limiter_params, reverb_params, tape_params,
};
use daw_model::{
    AssetHash, AudioAsset, AudioCodec, AutomationCurve, Clip, ClipKind, EntityId, FiniteF32, Note,
    PluginInstance, Rank, Route, SongMeta, SongState, TempoEvent, TimelinePos, Track, TrackKind,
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

struct ToneAssets {
    buffers: BTreeMap<AssetHash, (Vec<f32>, Vec<f32>)>,
}

impl ToneAssets {
    fn new() -> Self {
        Self {
            buffers: BTreeMap::new(),
        }
    }

    fn add_sine(&mut self, hash: AssetHash, freq_hz: f64, amp: f32, frames: usize) {
        let mut l = Vec::with_capacity(frames);
        let mut r = Vec::with_capacity(frames);
        for i in 0..frames {
            let t = i as f64 / f64::from(CANONICAL_SAMPLE_RATE_HZ);
            let s = amp * (2.0 * std::f64::consts::PI * freq_hz * t).sin() as f32;
            l.push(s);
            r.push(s * 0.85);
        }
        self.buffers.insert(hash, (l, r));
    }

    fn add_pulse(&mut self, hash: AssetHash, period: usize, amp: f32, frames: usize) {
        let mut l = vec![0.0f32; frames];
        let mut r = vec![0.0f32; frames];
        for i in 0..frames {
            if (i % period) < period / 6 {
                let s = amp * ((i as f32 * 0.05).sin());
                l[i] = s;
                r[i] = s;
            }
        }
        self.buffers.insert(hash, (l, r));
    }
}

impl AssetReader for ToneAssets {
    fn read_samples(
        &self,
        hash: AssetHash,
        start_sample: u64,
        left: &mut [f32],
        right: &mut [f32],
    ) -> usize {
        let Some((src_l, src_r)) = self.buffers.get(&hash) else {
            return 0;
        };
        let start = start_sample as usize;
        if start >= src_l.len() {
            return 0;
        }
        let n = left.len().min(right.len()).min(src_l.len() - start);
        left[..n].copy_from_slice(&src_l[start..start + n]);
        right[..n].copy_from_slice(&src_r[start..start + n]);
        n
    }
}

struct MultiStemCollector {
    stems: BTreeMap<EntityId, (Vec<f32>, Vec<f32>)>,
}

impl MultiStemCollector {
    fn new(track_ids: &[EntityId], frames: usize) -> Self {
        let stems = track_ids
            .iter()
            .map(|&tid| {
                (
                    tid,
                    (Vec::with_capacity(frames), Vec::with_capacity(frames)),
                )
            })
            .collect();
        Self { stems }
    }
}

impl TrackTap for MultiStemCollector {
    fn on_track_samples(&mut self, track_id: EntityId, left: &[f32], right: &[f32]) {
        if let Some((dst_l, dst_r)) = self.stems.get_mut(&track_id) {
            dst_l.extend_from_slice(left);
            dst_r.extend_from_slice(right);
        }
    }
}

fn mk_track(
    name: &str,
    kind: TrackKind,
    rank: &str,
    gain_db: f32,
    pan: f32,
    mute: bool,
    output: Option<EntityId>,
) -> Track {
    Track {
        name: name.into(),
        kind,
        rank: Rank::new(rank).unwrap(),
        color_rgb: 0,
        gain_db: FiniteF32::new(gain_db).unwrap(),
        pan: FiniteF32::new(pan).unwrap(),
        mute,
        solo: false,
        output_track_id: output,
        deleted: false,
        groove_mode: daw_model::GrooveMode::Inherit,
    }
}

fn mk_asset(hash: AssetHash, frames: u64) -> AudioAsset {
    AudioAsset {
        hash,
        sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
        channels: 2,
        total_samples: frames,
        chunk_hashes: vec![hash],
        peaks_hash: hash,
        codec: AudioCodec::PcmF32Le,
    }
}

fn mk_clip(track_id: EntityId, hash: AssetHash, start: u64, len: u64) -> Clip {
    Clip {
        track_id,
        name: "Clip".into(),
        start: TimelinePos::Samples(start),
        mute: false,
        kind: ClipKind::Audio {
            asset_hash: hash,
            asset_offset_samples: 0,
            length_samples: len,
            gain_db: FiniteF32::ZERO,
            fade_in_samples: 0,
            fade_out_samples: 0,
        },
        deleted: false,
    }
}

/// Builds the PRD 0011 §7 #1 complex routing song:
/// - Bus with effects (Vocal Bus: EQ4 + Comp)
/// - Reverb bus fed by sends
/// - Muted pre-fader sidechain key (Kick Key -> Bass Comp)
/// - Limiter latency (64 samples on Bass)
/// - Unity Master fader, no Master effects, no clipping
fn build_null_test_song(with_sidechain: bool) -> (SongState, ToneAssets) {
    let frames = 24_000usize; // 0.5 s
    let master = id(1);
    let drums = id(2);
    let bass = id(3);
    let lead_vox = id(4);
    let harmony = id(5);
    let vox_bus = id(6);
    let rev_bus = id(7);
    let kick_key = id(8);

    let h_drums = asset_hash(1);
    let h_bass = asset_hash(2);
    let h_lead = asset_hash(3);
    let h_harm = asset_hash(4);
    let h_key = asset_hash(5);

    let mut assets = ToneAssets::new();
    assets.add_sine(h_drums, 220.0, 0.12, frames);
    assets.add_sine(h_bass, 110.0, 0.18, frames);
    assets.add_sine(h_lead, 440.0, 0.10, frames);
    assets.add_sine(h_harm, 554.37, 0.08, frames);
    assets.add_pulse(h_key, 2_400, 0.9, frames);

    let mut tracks = BTreeMap::new();
    tracks.insert(
        master,
        mk_track("Master", TrackKind::Master, "z", 0.0, 0.0, false, None),
    );
    tracks.insert(
        drums,
        mk_track(
            "Drums",
            TrackKind::Audio,
            "A",
            -2.0,
            -0.1,
            false,
            Some(master),
        ),
    );
    tracks.insert(
        bass,
        mk_track(
            "Bass",
            TrackKind::Audio,
            "B",
            -1.0,
            0.0,
            false,
            Some(master),
        ),
    );
    tracks.insert(
        lead_vox,
        mk_track(
            "Lead Vocal",
            TrackKind::Audio,
            "C",
            -3.0,
            0.15,
            false,
            Some(vox_bus),
        ),
    );
    tracks.insert(
        harmony,
        mk_track(
            "Harmony",
            TrackKind::Audio,
            "D",
            -4.0,
            -0.2,
            false,
            Some(vox_bus),
        ),
    );
    tracks.insert(
        vox_bus,
        mk_track(
            "Vocal Bus",
            TrackKind::Bus,
            "E",
            -1.5,
            0.0,
            false,
            Some(master),
        ),
    );
    tracks.insert(
        rev_bus,
        mk_track(
            "Reverb Bus",
            TrackKind::Bus,
            "F",
            -3.0,
            0.0,
            false,
            Some(master),
        ),
    );
    // Muted track that only keys the sidechain compressor on Bass.
    tracks.insert(
        kick_key,
        mk_track(
            "Kick Key",
            TrackKind::Audio,
            "G",
            0.0,
            0.0,
            true,
            Some(master),
        ),
    );

    let mut audio_assets = BTreeMap::new();
    for h in [h_drums, h_bass, h_lead, h_harm, h_key] {
        audio_assets.insert(h, mk_asset(h, frames as u64));
    }

    let mut clips = BTreeMap::new();
    clips.insert(id(20), mk_clip(drums, h_drums, 0, frames as u64));
    clips.insert(id(21), mk_clip(bass, h_bass, 0, frames as u64));
    clips.insert(id(22), mk_clip(lead_vox, h_lead, 0, frames as u64));
    clips.insert(id(23), mk_clip(harmony, h_harm, 0, frames as u64));
    clips.insert(id(24), mk_clip(kick_key, h_key, 0, frames as u64));

    let mut plugins = BTreeMap::new();
    // Bass: sidechained Comp + Limiter (64-sample latency).
    let bass_comp = id(30);
    plugins.insert(
        bass_comp,
        PluginInstance {
            track_id: bass,
            slot_rank: Rank::new("A").unwrap(),
            plugin_uri: URI_BUILTIN_COMP.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: with_sidechain.then_some(kick_key),
            sidechain_pre_fader: true,
        },
    );
    let bass_lim = id(31);
    plugins.insert(
        bass_lim,
        PluginInstance {
            track_id: bass,
            slot_rank: Rank::new("B").unwrap(),
            plugin_uri: URI_BUILTIN_LIMITER.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    // Vocal Bus: EQ4 + Comp.
    let vox_eq = id(32);
    plugins.insert(
        vox_eq,
        PluginInstance {
            track_id: vox_bus,
            slot_rank: Rank::new("A").unwrap(),
            plugin_uri: URI_BUILTIN_EQ4.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    let vox_comp = id(33);
    plugins.insert(
        vox_comp,
        PluginInstance {
            track_id: vox_bus,
            slot_rank: Rank::new("B").unwrap(),
            plugin_uri: URI_BUILTIN_COMP.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    // Reverb Bus: Reverb (100% wet).
    let rev_plug = id(34);
    plugins.insert(
        rev_plug,
        PluginInstance {
            track_id: rev_bus,
            slot_rank: Rank::new("A").unwrap(),
            plugin_uri: URI_BUILTIN_REVERB.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );

    let mut plugin_params = BTreeMap::new();
    plugin_params.insert(
        (bass_comp, comp_params::THRESHOLD_DB),
        FiniteF32::new(-30.0).unwrap(),
    );
    plugin_params.insert(
        (bass_comp, comp_params::RATIO),
        FiniteF32::new(8.0).unwrap(),
    );
    plugin_params.insert(
        (bass_comp, comp_params::ATTACK_MS),
        FiniteF32::new(1.0).unwrap(),
    );
    plugin_params.insert(
        (bass_lim, limiter_params::CEILING_DB),
        FiniteF32::new(-0.3).unwrap(),
    );
    plugin_params.insert(
        (vox_eq, eq4_params::MID_GAIN_DB),
        FiniteF32::new(2.5).unwrap(),
    );
    plugin_params.insert(
        (rev_plug, reverb_params::MIX_PCT),
        FiniteF32::new(100.0).unwrap(),
    );

    let mut routes = BTreeMap::new();
    routes.insert(
        id(40),
        Route {
            src_track_id: drums,
            dst_track_id: rev_bus,
            gain_db: FiniteF32::new(-9.0).unwrap(),
            pre_fader: false,
            mute: false,
            deleted: false,
        },
    );
    routes.insert(
        id(41),
        Route {
            src_track_id: vox_bus,
            dst_track_id: rev_bus,
            gain_db: FiniteF32::new(-6.0).unwrap(),
            pre_fader: false,
            mute: false,
            deleted: false,
        },
    );

    let mut tempo_events = BTreeMap::new();
    tempo_events.insert(
        id(50),
        TempoEvent {
            tick: 0,
            bpm_milli: 108_000,
            curve: AutomationCurve::Step,
            deleted: false,
        },
    );

    let state = SongState {
        meta: SongMeta {
            title: "Light Rock Demo".into(),
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            ppq: 960,
            time_sig_num: 4,
            time_sig_den: 4,
            master_track_id: master,
            default_groove_id: None,
            groove_amount_bp: 10_000,
        },
        tempo_events,
        tracks,
        audio_assets,
        clips,
        plugins,
        plugin_params,
        pad_samples: BTreeMap::new(),
        markers: BTreeMap::new(),
        grooves: BTreeMap::new(),
        automation_points: BTreeMap::new(),
        routes,
        notes: BTreeMap::new(),
    };

    (state, assets)
}

#[test]
fn top_level_stems_sum_to_mix_within_minus_120_dbfs() {
    let (state, assets) = build_null_test_song(true);
    let mut graph = CompiledGraph::new_boxed();
    compile_into(&state, CompileOptions::default(), &mut graph);
    assert_eq!(graph.pdc_master_latency, 64, "Limiter adds 64-sample PDC");

    let frames = 24_000u64;
    let plan = plan_stems(&state, &graph, 0, frames);
    assert_eq!(plan.archive_name, "light-rock-demo-108bpm-stems");
    assert!(!plan.sends_to_master);

    let paths: Vec<(&str, bool)> = plan
        .stems
        .iter()
        .map(|s| (s.relative_path.as_str(), s.top_level))
        .collect();
    assert_eq!(
        paths,
        vec![
            ("01-drums.wav", true),
            ("02-bass.wav", true),
            ("inside-buses/03-lead-vocal.wav", false),
            ("inside-buses/04-harmony.wav", false),
            ("05-vocal-bus.wav", true),
            ("06-reverb-bus.wav", true),
            // 07-kick-key is muted and only keys a sidechain -> omitted!
        ]
    );

    let stem_ids: Vec<EntityId> = plan.stems.iter().map(|s| s.track_id).collect();
    let mut collector = MultiStemCollector::new(&stem_ids, frames as usize);
    let mut mix_l = Vec::with_capacity(frames as usize);
    let mut mix_r = Vec::with_capacity(frames as usize);

    let mut session = OfflineSession::new(
        &graph,
        0,
        frames,
        EngineConfig {
            debug_assert_finite: true,
        },
    );
    let mut mix_sink = |l: &[f32], r: &[f32]| {
        mix_l.extend_from_slice(l);
        mix_r.extend_from_slice(r);
    };
    let step = session.step(usize::MAX, &assets, &mut mix_sink, Some(&mut collector));
    assert!(step.done);
    assert_eq!(step.nan_guard_faults, 0);
    assert_eq!(mix_l.len(), frames as usize);

    // Every stem has exact length matching mix.wav.
    for s in &plan.stems {
        let (sl, sr) = &collector.stems[&s.track_id];
        assert_eq!(sl.len(), frames as usize, "{}", s.relative_path);
        assert_eq!(sr.len(), frames as usize, "{}", s.relative_path);
    }

    // Sum top-level stems and verify null test against mix.wav within -120 dBFS (1e-6 linear).
    let mut sum_l = vec![0.0f64; frames as usize];
    let mut sum_r = vec![0.0f64; frames as usize];
    for s in plan.stems.iter().filter(|s| s.top_level) {
        let (sl, sr) = &collector.stems[&s.track_id];
        for i in 0..frames as usize {
            sum_l[i] += f64::from(sl[i]);
            sum_r[i] += f64::from(sr[i]);
        }
    }

    let mut max_diff = 0.0f64;
    let mut mix_peak = 0.0f32;
    for i in 0..frames as usize {
        mix_peak = mix_peak.max(mix_l[i].abs()).max(mix_r[i].abs());
        max_diff = max_diff
            .max((sum_l[i] - f64::from(mix_l[i])).abs())
            .max((sum_r[i] - f64::from(mix_r[i])).abs());
    }
    assert!(mix_peak > 0.05 && mix_peak < 1.0, "mix peak={mix_peak}");
    assert!(
        max_diff < 1e-6,
        "null test failed: max_diff={max_diff} ({:.1} dBFS)",
        20.0 * max_diff.max(1e-20).log10()
    );

    // Confirm muted Kick Key actually ducked Bass (compare with un-sidechained song).
    let (no_sc_state, no_sc_assets) = build_null_test_song(false);
    let mut no_sc_graph = CompiledGraph::new_boxed();
    compile_into(&no_sc_state, CompileOptions::default(), &mut no_sc_graph);
    let bass_id = id(3);
    let mut no_sc_collector = MultiStemCollector::new(&[bass_id], frames as usize);
    let mut no_sc_session = OfflineSession::new(
        &no_sc_graph,
        0,
        frames,
        EngineConfig {
            debug_assert_finite: true,
        },
    );
    no_sc_session.step(
        usize::MAX,
        &no_sc_assets,
        &mut |_, _| {},
        Some(&mut no_sc_collector),
    );
    let bass_sc = &collector.stems[&bass_id].0;
    let bass_plain = &no_sc_collector.stems[&bass_id].0;
    let sc_diff: f32 = bass_sc
        .iter()
        .zip(bass_plain)
        .map(|(a, b)| (a - b).abs())
        .fold(0.0, f32::max);
    assert!(
        sc_diff > 0.01,
        "muted pre-fader sidechain key must duck Bass (sc_diff={sc_diff})"
    );
}

#[test]
fn force_track_audible_renders_muted_audio_and_midi_tracks() {
    let master = id(1);
    let midi_trk = id(2);
    let other_trk = id(3);
    let synth_id = id(10);
    let clip_id = id(20);
    let note_id = id(21);

    let mut tracks = BTreeMap::new();
    tracks.insert(
        master,
        mk_track("Master", TrackKind::Master, "z", 0.0, 0.0, true, None), // Master muted too!
    );
    tracks.insert(
        midi_trk,
        mk_track(
            "Lead Synth",
            TrackKind::Midi,
            "A",
            0.0,
            0.0,
            true,
            Some(master),
        ), // Muted!
    );
    let mut other = mk_track(
        "Other",
        TrackKind::Audio,
        "B",
        0.0,
        0.0,
        false,
        Some(master),
    );
    other.solo = true; // Another track soloed!
    tracks.insert(other_trk, other);

    let mut plugins = BTreeMap::new();
    plugins.insert(
        synth_id,
        PluginInstance {
            track_id: midi_trk,
            slot_rank: Rank::first(),
            plugin_uri: URI_BUILTIN_SYNTH.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );

    let mut clips = BTreeMap::new();
    clips.insert(
        clip_id,
        Clip {
            track_id: midi_trk,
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
    let mut notes = BTreeMap::new();
    notes.insert(
        note_id,
        Note {
            clip_id,
            start_tick: 0,
            length_ticks: 960,
            pitch: 60,
            velocity: 110,
            deleted: false,
        },
    );

    let state = SongState {
        meta: SongMeta {
            title: "Muted Test".into(),
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            ppq: 960,
            time_sig_num: 4,
            time_sig_den: 4,
            master_track_id: master,
            default_groove_id: None,
            groove_amount_bp: 10_000,
        },
        tempo_events: BTreeMap::new(),
        tracks,
        audio_assets: BTreeMap::new(),
        clips,
        plugins,
        plugin_params: BTreeMap::new(),
        pad_samples: BTreeMap::new(),
        markers: BTreeMap::new(),
        grooves: BTreeMap::new(),
        automation_points: BTreeMap::new(),
        routes: BTreeMap::new(),
        notes,
    };

    let forced = force_track_audible(&state, midi_trk);
    let mut graph = CompiledGraph::new_boxed();
    compile_into(&forced, CompileOptions::default(), &mut graph);
    assert!(graph.find_track(midi_trk).unwrap().audible);
    assert_eq!(
        graph.note_len, 1,
        "forced audible MIDI track keeps its notes"
    );

    let frames = 12_000u64;
    let mut collector = MultiStemCollector::new(&[midi_trk], frames as usize);
    let assets = ToneAssets::new();
    let mut session = OfflineSession::new(&graph, 0, frames, EngineConfig::default());
    session.step(usize::MAX, &assets, &mut |_, _| {}, Some(&mut collector));
    let peak = collector.stems[&midi_trk]
        .0
        .iter()
        .map(|s| s.abs())
        .fold(0.0f32, f32::max);
    assert!(
        peak > 0.01,
        "forced audible muted MIDI track must produce sound (peak={peak})"
    );
}

#[test]
fn plan_stems_keeps_tape_hiss_skips_silent_tracks_and_flags_sends_to_master() {
    let master = id(1);
    let tape_trk = id(2);
    let empty_trk = id(3);
    let empty_bus = id(4);
    let send_trk = id(5);
    let h = asset_hash(9);

    let mut tracks = BTreeMap::new();
    tracks.insert(
        master,
        mk_track("Master", TrackKind::Master, "z", 0.0, 0.0, false, None),
    );
    tracks.insert(
        tape_trk,
        mk_track(
            "Tape Hiss",
            TrackKind::Audio,
            "A",
            0.0,
            0.0,
            false,
            Some(master),
        ),
    );
    tracks.insert(
        empty_trk,
        mk_track(
            "Empty",
            TrackKind::Audio,
            "B",
            0.0,
            0.0,
            false,
            Some(master),
        ),
    );
    tracks.insert(
        empty_bus,
        mk_track(
            "Empty Bus",
            TrackKind::Bus,
            "C",
            0.0,
            0.0,
            false,
            Some(master),
        ),
    );
    tracks.insert(
        send_trk,
        mk_track(
            "Direct Send",
            TrackKind::Audio,
            "D",
            0.0,
            0.0,
            false,
            Some(master),
        ),
    );

    let tape_id = id(30);
    let mut plugins = BTreeMap::new();
    plugins.insert(
        tape_id,
        PluginInstance {
            track_id: tape_trk,
            slot_rank: Rank::first(),
            plugin_uri: URI_BUILTIN_TAPE.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    let mut plugin_params = BTreeMap::new();
    plugin_params.insert(
        (tape_id, tape_params::NOISE_PCT),
        FiniteF32::new(30.0).unwrap(),
    );

    let mut audio_assets = BTreeMap::new();
    audio_assets.insert(h, mk_asset(h, 4_800));
    let mut clips = BTreeMap::new();
    clips.insert(id(40), mk_clip(send_trk, h, 0, 4_800));

    let mut routes = BTreeMap::new();
    routes.insert(
        id(50),
        Route {
            src_track_id: send_trk,
            dst_track_id: master,
            gain_db: FiniteF32::new(-6.0).unwrap(),
            pre_fader: false,
            mute: false,
            deleted: false,
        },
    );

    // Tempo change -> no BPM in archive name!
    let mut tempo_events = BTreeMap::new();
    tempo_events.insert(
        id(60),
        TempoEvent {
            tick: 0,
            bpm_milli: 120_000,
            curve: AutomationCurve::Step,
            deleted: false,
        },
    );
    tempo_events.insert(
        id(61),
        TempoEvent {
            tick: 960,
            bpm_milli: 140_000,
            curve: AutomationCurve::Step,
            deleted: false,
        },
    );

    let state = SongState {
        meta: SongMeta {
            title: "Tempo Shift!".into(),
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            ppq: 960,
            time_sig_num: 4,
            time_sig_den: 4,
            master_track_id: master,
            default_groove_id: None,
            groove_amount_bp: 10_000,
        },
        tempo_events,
        tracks,
        audio_assets,
        clips,
        plugins,
        plugin_params,
        pad_samples: BTreeMap::new(),
        markers: BTreeMap::new(),
        grooves: BTreeMap::new(),
        automation_points: BTreeMap::new(),
        routes,
        notes: BTreeMap::new(),
    };

    let mut graph = CompiledGraph::new_boxed();
    compile_into(&state, CompileOptions::default(), &mut graph);
    let plan = plan_stems(&state, &graph, 0, 4_800);

    assert_eq!(plan.archive_name, "tempo-shift-stems");
    assert!(plan.sends_to_master);
    let paths: Vec<&str> = plan
        .stems
        .iter()
        .map(|s| s.relative_path.as_str())
        .collect();
    assert_eq!(paths, vec!["01-tape-hiss.wav", "04-direct-send.wav"]);
}
