use daw_graph::{
    AutomationTargetKind, BuiltinPluginKind, CompileDiagnostic, CompileOptions, CompiledGraph,
    CompiledNote, EdgeId, GraphCodecError, MAX_ENCODED_GRAPH_BYTES, compile_into,
    decode_graph_into, encode_graph_into, encoded_size,
};
use daw_model::drum_kit::MAX_PAD_SAMPLE_FRAMES;
use daw_model::limits::{
    ASSET_CHUNK_SAMPLES, CANONICAL_SAMPLE_RATE_HZ, MAX_DELAY_INSTANCES, MAX_NOTES_PER_CLIP,
    MAX_PARAMS_PER_PLUGIN, MAX_PLUGINS_PER_TRACK, MAX_REVERB_INSTANCES, MAX_SONG_SAMPLES,
    MAX_SONG_TICKS, MAX_SYNTH_INSTANCES, MAX_TEMPO_EVENTS, MAX_TRACKS, PPQ,
};
use daw_model::plugins::{
    URI_BUILTIN_ARP, URI_BUILTIN_COMP, URI_BUILTIN_DELAY, URI_BUILTIN_DRUMS, URI_BUILTIN_EQ4,
    URI_BUILTIN_REVERB, URI_BUILTIN_SYNTH, eq4_params,
};
use daw_model::{
    AssetHash, AudioAsset, AudioCodec, AutomationCurve, AutomationPoint, AutomationTarget, Clip,
    ClipKind, EntityId, FiniteF32, Groove, GrooveMode, GrooveStep, Note, PluginInstance, Rank,
    Route, SongMeta, SongState, TempoEvent, TimelinePos, Track, TrackKind,
};
use proptest::prelude::*;
use proptest::test_runner::{Config as ProptestConfig, RngAlgorithm, TestRng, TestRunner};
use std::cell::RefCell;
use std::collections::BTreeMap;

fn id(n: u32) -> EntityId {
    let mut b = [0u8; 16];
    b[12..16].copy_from_slice(&n.to_be_bytes());
    EntityId(b)
}

fn hash(n: u32) -> AssetHash {
    let mut b = [0u8; 32];
    b[28..32].copy_from_slice(&n.to_be_bytes());
    AssetHash(b)
}

fn rank_n(i: usize) -> Rank {
    // Valid base-62 ranks that never end with '0' and sort lexicographically by `i`.
    let mut s = String::new();
    let d1 = (i / 61) % 62;
    let d2 = (i % 61) + 1;
    const B62: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    s.push(B62[d1] as char);
    s.push(B62[d2] as char);
    Rank::new(s).expect("valid rank")
}

fn make_asset(n: u32, total_samples: u64, channels: u8) -> AudioAsset {
    let h = hash(n);
    let num_chunks = total_samples.div_ceil(u64::from(ASSET_CHUNK_SAMPLES)) as usize;
    AudioAsset {
        hash: h,
        sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
        channels,
        total_samples,
        chunk_hashes: vec![h; num_chunks.max(1)],
        peaks_hash: h,
        codec: AudioCodec::PcmF32Le,
    }
}

fn make_track(kind: TrackKind, rank: Rank, output_track_id: Option<EntityId>) -> Track {
    Track {
        name: "T".to_string(),
        kind,
        rank,
        color_rgb: 0x0011_2233,
        gain_db: FiniteF32::ZERO,
        pan: FiniteF32::ZERO,
        mute: false,
        solo: false,
        output_track_id,
        deleted: false,
        groove_mode: daw_model::GrooveMode::Inherit,
    }
}

fn base_song() -> (SongState, EntityId) {
    let master_id = id(1);
    let mut tracks = BTreeMap::new();
    tracks.insert(
        master_id,
        make_track(TrackKind::Master, Rank::first(), None),
    );
    let song = SongState {
        meta: SongMeta {
            title: "Test".to_string(),
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            ppq: PPQ,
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
    (song, master_id)
}

fn assert_strict_topological_dag(graph: &CompiledGraph) {
    let tracks = graph.tracks();
    assert!(!tracks.is_empty());
    let master_idx = graph.master_track_idx as usize;
    assert_eq!(master_idx, tracks.len() - 1);
    assert_eq!(tracks[master_idx].kind, TrackKind::Master);
    assert_eq!(tracks[master_idx].output_track_idx, None);
    assert!(graph.track_routes(&tracks[master_idx]).is_empty());

    for (u, t) in tracks.iter().enumerate() {
        if let Some(v) = t.output_track_idx {
            let v = v as usize;
            assert!(
                u < v,
                "main output edge {u} -> {v} violates topological order"
            );
            assert!(matches!(tracks[v].kind, TrackKind::Bus | TrackKind::Master));
        }
        for r in graph.track_routes(t) {
            assert_eq!(r.src_track_idx as usize, u);
            let v = r.dst_track_idx as usize;
            assert!(u < v, "send edge {u} -> {v} violates topological order");
            assert!(matches!(tracks[v].kind, TrackKind::Bus | TrackKind::Master));
        }
        for p in &graph.plugins()[t.plugin_range.as_range()] {
            let Some(src) = p.sidechain.src_track_idx.map(usize::from) else {
                continue;
            };
            assert!(src < u, "sidechain {src} -> {u} violates topological order");
            assert!(!p.effective_bypass);
            assert_eq!(
                p.sidechain.key_pdc_delay > 0,
                p.sidechain.key_pdc_slot.is_some()
            );
            assert_eq!(
                p.sidechain.input_pdc_delay > 0,
                p.sidechain.input_pdc_slot.is_some()
            );
        }
    }
}

#[test]
fn compiled_graph_size_and_heap_init() {
    let sz = std::mem::size_of::<CompiledGraph>();
    assert!(
        sz <= 2_300_000,
        "CompiledGraph size {sz} exceeds 2.3 MB budget"
    );
    const {
        assert!(
            MAX_ENCODED_GRAPH_BYTES <= 3 * 1024 * 1024,
            "MAX_ENCODED_GRAPH_BYTES exceeds 3 MB GraphTransferSAB"
        );
    }

    let mut g = CompiledGraph::new_boxed();
    assert_eq!(g.track_len, 0);
    g.reset_in_place();
    assert_eq!(g.track_len, 0);

    let pair = CompiledGraph::new_boxed_pair();
    assert_eq!(pair[0].track_len, 0);
    assert_eq!(pair[1].track_len, 0);
}

#[test]
fn cycle_breaking_self_loop_2bus_3bus_and_priority() {
    // 1. Self-loop on Bus (both main output and send).
    let (mut song, _master_id) = base_song();
    let bus_a = id(10);
    let self_route = id(5); // Smaller EntityId than bus_a, still processed after main outputs.
    song.tracks
        .insert(bus_a, make_track(TrackKind::Bus, rank_n(1), Some(bus_a)));
    song.routes.insert(
        self_route,
        Route {
            src_track_id: bus_a,
            dst_track_id: bus_a,
            gain_db: FiniteF32::ZERO,
            pre_fader: false,
            mute: false,
            deleted: false,
        },
    );

    let mut graph = CompiledGraph::new_boxed();
    let diags = compile_into(&song, CompileOptions::default(), &mut graph);
    assert_strict_topological_dag(&graph);
    assert!(
        diags.contains(&CompileDiagnostic::CycleSuppressed(EdgeId::TrackOutput(
            bus_a
        )))
    );
    assert!(
        diags.contains(&CompileDiagnostic::CycleSuppressed(EdgeId::SendRoute(
            self_route
        )))
    );
    // Suppressed output must be disconnected (None), never silently routed to Master!
    assert_eq!(graph.find_track(bus_a).unwrap().output_track_idx, None);
    assert!(graph.routes().is_empty());

    // 2. 2-bus cycle (bus_a < bus_b): bus_a -> bus_b accepted, bus_b -> bus_a suppressed.
    let (mut song, _master_id) = base_song();
    let bus_a = id(10);
    let bus_b = id(20);
    song.tracks
        .insert(bus_a, make_track(TrackKind::Bus, rank_n(1), Some(bus_b)));
    song.tracks
        .insert(bus_b, make_track(TrackKind::Bus, rank_n(2), Some(bus_a)));

    let diags = compile_into(&song, CompileOptions::default(), &mut graph);
    assert_strict_topological_dag(&graph);
    assert_eq!(
        diags,
        vec![CompileDiagnostic::CycleSuppressed(EdgeId::TrackOutput(
            bus_b
        ))]
    );
    let idx_a = graph.find_track_idx(bus_a).unwrap();
    let idx_b = graph.find_track_idx(bus_b).unwrap();
    assert_eq!(graph.tracks()[idx_a].output_track_idx, Some(idx_b as u16));
    assert_eq!(graph.tracks()[idx_b].output_track_idx, None);

    // 3. 3-bus cycle: bus_1 -> bus_2 -> bus_3 -> bus_1.
    let (mut song, _master_id) = base_song();
    let b1 = id(10);
    let b2 = id(20);
    let b3 = id(30);
    song.tracks
        .insert(b1, make_track(TrackKind::Bus, rank_n(1), Some(b2)));
    song.tracks
        .insert(b2, make_track(TrackKind::Bus, rank_n(2), Some(b3)));
    song.tracks
        .insert(b3, make_track(TrackKind::Bus, rank_n(3), Some(b1)));

    let diags = compile_into(&song, CompileOptions::default(), &mut graph);
    assert_strict_topological_dag(&graph);
    assert_eq!(
        diags,
        vec![CompileDiagnostic::CycleSuppressed(EdgeId::TrackOutput(b3))]
    );
    assert_eq!(graph.find_track(b3).unwrap().output_track_idx, None);

    // 4. Main-output vs Send priority: send b2 -> b1 has tiny EntityId (id(2)),
    // main output b1 -> b2 has larger EntityId (id(10)). Main output MUST win!
    let (mut song, master_id) = base_song();
    let b1 = id(10);
    let b2 = id(20);
    let send_back = id(2);
    song.tracks
        .insert(b1, make_track(TrackKind::Bus, rank_n(1), Some(b2)));
    song.tracks
        .insert(b2, make_track(TrackKind::Bus, rank_n(2), Some(master_id)));
    song.routes.insert(
        send_back,
        Route {
            src_track_id: b2,
            dst_track_id: b1,
            gain_db: FiniteF32::ZERO,
            pre_fader: false,
            mute: false,
            deleted: false,
        },
    );

    let diags = compile_into(&song, CompileOptions::default(), &mut graph);
    assert_strict_topological_dag(&graph);
    assert_eq!(
        diags,
        vec![CompileDiagnostic::CycleSuppressed(EdgeId::SendRoute(
            send_back
        ))]
    );
    let idx_1 = graph.find_track_idx(b1).unwrap();
    let idx_2 = graph.find_track_idx(b2).unwrap();
    assert_eq!(graph.tracks()[idx_1].output_track_idx, Some(idx_2 as u16));
    assert!(graph.routes().is_empty());

    // 5. Invalid targets: Audio track as target, Master as route src, dangling output.
    let (mut song, master_id) = base_song();
    let t_audio = id(10);
    let t_dangling = id(11);
    let r_from_master = id(100);
    let r_to_audio = id(101);
    song.tracks.insert(
        t_audio,
        make_track(TrackKind::Audio, rank_n(1), Some(master_id)),
    );
    song.tracks.insert(
        t_dangling,
        make_track(TrackKind::Audio, rank_n(2), Some(t_audio)), // invalid Audio target
    );
    song.routes.insert(
        r_from_master,
        Route {
            src_track_id: master_id,
            dst_track_id: master_id,
            gain_db: FiniteF32::ZERO,
            pre_fader: false,
            mute: false,
            deleted: false,
        },
    );
    song.routes.insert(
        r_to_audio,
        Route {
            src_track_id: t_dangling,
            dst_track_id: t_audio,
            gain_db: FiniteF32::ZERO,
            pre_fader: false,
            mute: false,
            deleted: false,
        },
    );

    let diags = compile_into(&song, CompileOptions::default(), &mut graph);
    assert_strict_topological_dag(&graph);
    assert!(
        diags.contains(&CompileDiagnostic::InvalidRouteTarget(EdgeId::TrackOutput(
            t_dangling
        )))
    );
    assert!(
        diags.contains(&CompileDiagnostic::InvalidRouteTarget(EdgeId::SendRoute(
            r_from_master
        )))
    );
    assert!(
        diags.contains(&CompileDiagnostic::InvalidRouteTarget(EdgeId::SendRoute(
            r_to_audio
        )))
    );
    assert_eq!(graph.find_track(t_dangling).unwrap().output_track_idx, None);
    let _ = master_id;
}

#[test]
fn sip_and_mute_complete_truth_table() {
    let (mut song, master) = base_song();
    let t1 = id(10); // -> bus_a
    let t2 = id(11); // -> bus_a (muted ancestor test)
    let t3 = id(12); // -> bus_b (sibling feeding downstream bus_b, NOT ancestor of bus_a)
    let t4 = id(13); // -> master, with pre-fader send to bus_fx
    let bus_a = id(20); // -> bus_b
    let bus_b = id(21); // -> master
    let bus_fx = id(22); // -> master
    let r_t4_prefader = id(30); // t4 -> bus_fx (pre_fader)
    let r_t3_to_bus_a = id(31); // t3 -> bus_a (muted send)

    song.tracks
        .insert(t1, make_track(TrackKind::Audio, rank_n(1), Some(bus_a)));
    song.tracks
        .insert(t2, make_track(TrackKind::Audio, rank_n(2), Some(bus_a)));
    song.tracks
        .insert(t3, make_track(TrackKind::Audio, rank_n(3), Some(bus_b)));
    song.tracks
        .insert(t4, make_track(TrackKind::Audio, rank_n(4), Some(master)));
    song.tracks
        .insert(bus_a, make_track(TrackKind::Bus, rank_n(5), Some(bus_b)));
    song.tracks
        .insert(bus_b, make_track(TrackKind::Bus, rank_n(6), Some(master)));
    song.tracks
        .insert(bus_fx, make_track(TrackKind::Bus, rank_n(7), Some(master)));

    song.routes.insert(
        r_t4_prefader,
        Route {
            src_track_id: t4,
            dst_track_id: bus_fx,
            gain_db: FiniteF32::ZERO,
            pre_fader: true,
            mute: false,
            deleted: false,
        },
    );
    song.routes.insert(
        r_t3_to_bus_a,
        Route {
            src_track_id: t3,
            dst_track_id: bus_a,
            gain_db: FiniteF32::ZERO,
            pre_fader: false,
            mute: true, // Muted send must NOT propagate SIP!
            deleted: false,
        },
    );

    let mut graph = CompiledGraph::new_boxed();
    let is_audible = |g: &CompiledGraph, tid: EntityId| g.find_track(tid).unwrap().audible;
    let route_audible = |g: &CompiledGraph, rid: EntityId| {
        g.routes()
            .iter()
            .find(|r| r.route_id == rid)
            .unwrap()
            .audible
    };

    // Case 1: Normal (no solo), t2 muted.
    song.tracks.get_mut(&t2).unwrap().mute = true;
    compile_into(&song, CompileOptions::default(), &mut graph);
    assert!(is_audible(&graph, t1));
    assert!(!is_audible(&graph, t2));
    assert!(is_audible(&graph, t3));
    assert!(is_audible(&graph, t4));
    assert!(is_audible(&graph, bus_a));
    assert!(is_audible(&graph, bus_b));
    assert!(is_audible(&graph, bus_fx));
    assert!(is_audible(&graph, master));
    assert!(route_audible(&graph, r_t4_prefader));
    assert!(!route_audible(&graph, r_t3_to_bus_a));

    // Case 2: Master.solo = true is ignored (same as Case 1).
    song.tracks.get_mut(&master).unwrap().solo = true;
    compile_into(&song, CompileOptions::default(), &mut graph);
    assert!(is_audible(&graph, t1));
    assert!(!is_audible(&graph, t2));
    assert!(is_audible(&graph, t4));
    assert!(is_audible(&graph, master));
    song.tracks.get_mut(&master).unwrap().solo = false;

    // Case 3: Solo audio track t1 (with t1.mute = true -> solo overrides mute!).
    // t4 is solo-muted -> its pre-fader send MUST also be silenced!
    song.tracks.get_mut(&t1).unwrap().solo = true;
    song.tracks.get_mut(&t1).unwrap().mute = true;
    compile_into(&song, CompileOptions::default(), &mut graph);
    assert!(
        is_audible(&graph, t1),
        "solo overrides mute on soloed track"
    );
    assert!(!is_audible(&graph, t2));
    assert!(!is_audible(&graph, t3));
    assert!(!is_audible(&graph, t4));
    assert!(is_audible(&graph, bus_a), "descendant bus of soloed t1");
    assert!(is_audible(&graph, bus_b), "descendant bus of soloed t1");
    assert!(!is_audible(&graph, bus_fx));
    assert!(is_audible(&graph, master));
    assert!(
        !route_audible(&graph, r_t4_prefader),
        "pre-fader send silenced when solo-muted"
    );

    // Case 4: Solo bus_a (t1 un-soloed, un-muted; t2 remains muted).
    // Ancestor t1 is audible, muted ancestor t2 stays silent,
    // t3 has only a MUTED send into bus_a and feeds descendant bus_b -> t3 stays silent!
    song.tracks.get_mut(&t1).unwrap().solo = false;
    song.tracks.get_mut(&t1).unwrap().mute = false;
    song.tracks.get_mut(&bus_a).unwrap().solo = true;
    compile_into(&song, CompileOptions::default(), &mut graph);
    assert!(is_audible(&graph, t1), "unmuted ancestor of soloed bus_a");
    assert!(!is_audible(&graph, t2), "muted ancestor stays silent");
    assert!(
        !is_audible(&graph, t3),
        "sibling feeding bus_b with muted send to bus_a stays silent"
    );
    assert!(!is_audible(&graph, t4));
    assert!(is_audible(&graph, bus_a));
    assert!(is_audible(&graph, bus_b));
    assert!(is_audible(&graph, master));

    // Unmuting send r_t3_to_bus_a makes t3 an ancestor of soloed bus_a -> audible!
    song.routes.get_mut(&r_t3_to_bus_a).unwrap().mute = false;
    compile_into(&song, CompileOptions::default(), &mut graph);
    assert!(
        is_audible(&graph, t3),
        "active send into soloed bus makes sender audible"
    );
    assert!(route_audible(&graph, r_t3_to_bus_a));

    // Muted descendant bus_b stays silent even though bus_a is soloed.
    song.tracks.get_mut(&bus_b).unwrap().mute = true;
    compile_into(&song, CompileOptions::default(), &mut graph);
    assert!(!is_audible(&graph, bus_b), "muted descendant stays silent");
    song.tracks.get_mut(&bus_b).unwrap().mute = false;

    // Case 5: Master.mute = true silences EVERYTHING, even soloed bus_a!
    song.tracks.get_mut(&master).unwrap().mute = true;
    compile_into(&song, CompileOptions::default(), &mut graph);
    for t in graph.tracks() {
        assert!(
            !t.audible,
            "Master mute must silence track {:?}",
            t.track_id
        );
    }
    for r in graph.routes() {
        assert!(
            !r.audible,
            "Master mute must silence route {:?}",
            r.route_id
        );
    }
}

#[test]
fn cross_field_clamping_fades_and_automation_dedup() {
    let (mut song, master) = base_song();
    let t_audio = id(10);
    song.tracks.insert(
        t_audio,
        make_track(TrackKind::Audio, rank_n(1), Some(master)),
    );
    let asset = make_asset(1, 1_000, 2);
    song.audio_assets.insert(asset.hash, asset.clone());

    // 1. Dropped: length == 0
    let c_zero = id(100);
    song.clips.insert(
        c_zero,
        Clip {
            track_id: t_audio,
            name: "zero".into(),
            start: TimelinePos::Samples(0),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: asset.hash,
                asset_offset_samples: 0,
                length_samples: 0,
                gain_db: FiniteF32::ZERO,
                fade_in_samples: 0,
                fade_out_samples: 0,
            },
            deleted: false,
        },
    );

    // 2. Dropped: offset >= asset.total_samples
    let c_oob = id(101);
    song.clips.insert(
        c_oob,
        Clip {
            track_id: t_audio,
            name: "oob".into(),
            start: TimelinePos::Samples(0),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: asset.hash,
                asset_offset_samples: 1_000,
                length_samples: 100,
                gain_db: FiniteF32::ZERO,
                fade_in_samples: 0,
                fade_out_samples: 0,
            },
            deleted: false,
        },
    );

    // 3. Dropped: start_sample >= MAX_SONG_SAMPLES
    let c_past = id(102);
    song.clips.insert(
        c_past,
        Clip {
            track_id: t_audio,
            name: "past".into(),
            start: TimelinePos::Samples(MAX_SONG_SAMPLES),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: asset.hash,
                asset_offset_samples: 0,
                length_samples: 100,
                gain_db: FiniteF32::ZERO,
                fade_in_samples: 0,
                fade_out_samples: 0,
            },
            deleted: false,
        },
    );

    // 4. Clamped against MAX_SONG_SAMPLES AND fades scaled proportionally in u128!
    // start = MAX_SONG_SAMPLES - 100, length = 1000 => clamped_len = 100.
    // fade_in = 300, fade_out = 100 => fade_sum = 400 > 100 => eff_out = 25, eff_in = 75.
    let c_fade_song_end = id(103);
    song.clips.insert(
        c_fade_song_end,
        Clip {
            track_id: t_audio,
            name: "fade_end".into(),
            start: TimelinePos::Samples(MAX_SONG_SAMPLES - 100),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: asset.hash,
                asset_offset_samples: 0,
                length_samples: 1_000,
                gain_db: FiniteF32::ZERO,
                fade_in_samples: 300,
                fade_out_samples: 100,
            },
            deleted: false,
        },
    );

    // 5. Huge u32::MAX fades clamped without u32/u64 overflow!
    let c_huge_fade = id(104);
    song.clips.insert(
        c_huge_fade,
        Clip {
            track_id: t_audio,
            name: "huge_fade".into(),
            start: TimelinePos::Samples(50),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: asset.hash,
                asset_offset_samples: 800, // effective_len = 200
                length_samples: 500,
                gain_db: FiniteF32::new(50.0).unwrap(), // clamped to +24.0
                fade_in_samples: u32::MAX,
                fade_out_samples: u32::MAX,
            },
            deleted: false,
        },
    );

    // Same-tick automation dedup (highest EntityId wins) + domain clamping.
    let ap_low = id(200);
    let ap_high = id(205);
    let ap_later = id(201);
    song.automation_points.insert(
        ap_low,
        AutomationPoint {
            target: AutomationTarget::TrackPan(t_audio),
            tick: 960,
            value: FiniteF32::new(-0.5).unwrap(),
            curve: AutomationCurve::Linear,
            deleted: false,
        },
    );
    song.automation_points.insert(
        ap_high,
        AutomationPoint {
            target: AutomationTarget::TrackPan(t_audio),
            tick: 960,
            value: FiniteF32::new(5.0).unwrap(), // clamped to +1.0
            curve: AutomationCurve::Step,
            deleted: false,
        },
    );
    song.automation_points.insert(
        ap_later,
        AutomationPoint {
            target: AutomationTarget::TrackPan(t_audio),
            tick: 1920,
            value: FiniteF32::new(-3.0).unwrap(), // clamped to -1.0
            curve: AutomationCurve::Linear,
            deleted: false,
        },
    );

    let mut graph = CompiledGraph::new_boxed();
    let diags = compile_into(&song, CompileOptions::default(), &mut graph);
    assert!(diags.contains(&CompileDiagnostic::ClipOutOfAssetBounds(c_zero)));
    assert!(diags.contains(&CompileDiagnostic::ClipOutOfAssetBounds(c_oob)));
    assert!(diags.contains(&CompileDiagnostic::ClipPastSongEnd(c_past)));
    assert!(diags.contains(&CompileDiagnostic::FadeClamped(c_fade_song_end)));
    assert!(diags.contains(&CompileDiagnostic::FadeClamped(c_huge_fade)));

    let clips = graph.clips();
    assert_eq!(clips.len(), 2);
    // Sorted by (start_sample, clip_id) within track: c_huge_fade (50) before c_fade_song_end.
    assert_eq!(clips[0].clip_id, c_huge_fade);
    assert_eq!(clips[0].start_sample, 50);
    assert_eq!(clips[0].end_sample, 250);
    assert_eq!(clips[0].gain_db, 24.0);
    assert_eq!(clips[0].fade_in_samples, 100);
    assert_eq!(clips[0].fade_out_samples, 100);

    assert_eq!(clips[1].clip_id, c_fade_song_end);
    assert_eq!(clips[1].start_sample, MAX_SONG_SAMPLES - 100);
    assert_eq!(clips[1].end_sample, MAX_SONG_SAMPLES);
    assert_eq!(clips[1].fade_in_samples, 75);
    assert_eq!(clips[1].fade_out_samples, 25);

    // Automation lane assertions.
    assert_eq!(graph.automation_lanes().len(), 1);
    let lane = &graph.automation_lanes()[0];
    assert_eq!(lane.kind, AutomationTargetKind::TrackPan);
    assert_eq!(lane.entity_id, t_audio);
    let pts = graph.lane_points(lane);
    assert_eq!(pts.len(), 2);
    assert_eq!(pts[0].sample_frame, 24_000); // 960 ticks @ 120 BPM = 24_000 samples
    assert_eq!(pts[0].value, 1.0); // highest EntityId won & clamped to +1.0
    assert_eq!(pts[0].curve, AutomationCurve::Step);
    assert_eq!(pts[1].sample_frame, 48_000);
    assert_eq!(pts[1].value, -1.0);
}

#[test]
fn dsp_pool_exhausted_and_unavailable_plugin_and_mute_solo_invariance() {
    let (mut song, master) = base_song();
    let t1 = id(10);
    let t2 = id(11);
    let t3 = id(12);
    // Deliberately make t2 have an earlier rank than t1 to prove rank ordering wins over EntityId!
    song.tracks
        .insert(t1, make_track(TrackKind::Audio, rank_n(2), Some(master)));
    song.tracks
        .insert(t2, make_track(TrackKind::Audio, rank_n(1), Some(master)));
    song.tracks
        .insert(t3, make_track(TrackKind::Audio, rank_n(3), Some(master)));

    // Put 17 delays and 17 reverbs across tracks (within MAX_PLUGINS_PER_TRACK = 8 per track).
    // We need 5 tracks total to fit 34 plugins (8*4 + 2 = 34).
    let t4 = id(13);
    let t5 = id(14);
    song.tracks
        .insert(t4, make_track(TrackKind::Audio, rank_n(4), Some(master)));
    song.tracks
        .insert(t5, make_track(TrackKind::Audio, rank_n(5), Some(master)));

    let ordered_tracks = [t2, t1, t3, t4, t5]; // in ascending rank order
    let mut delay_ids = Vec::new();
    let mut reverb_ids = Vec::new();
    let mut next_pid = 1000u32;

    for i in 0..(MAX_DELAY_INSTANCES + 1) {
        let tid = ordered_tracks[i / 4];
        let pid = id(next_pid);
        next_pid += 1;
        delay_ids.push(pid);
        song.plugins.insert(
            pid,
            PluginInstance {
                track_id: tid,
                slot_rank: rank_n(i % 4),
                plugin_uri: URI_BUILTIN_DELAY.to_string(),
                bypass: false,
                deleted: false,
                sidechain_track_id: None,
                sidechain_pre_fader: false,
            },
        );
    }

    for i in 0..(MAX_REVERB_INSTANCES + 1) {
        let tid = ordered_tracks[i / 4];
        let pid = id(next_pid);
        next_pid += 1;
        reverb_ids.push(pid);
        song.plugins.insert(
            pid,
            PluginInstance {
                track_id: tid,
                slot_rank: rank_n(4 + (i % 4)),
                plugin_uri: URI_BUILTIN_REVERB.to_string(),
                bypass: false,
                deleted: false,
                sidechain_track_id: None,
                sidechain_pre_fader: false,
            },
        );
    }

    // Add an unknown plugin on Master.
    let p_unknown = id(9000);
    song.plugins.insert(
        p_unknown,
        PluginInstance {
            track_id: master,
            slot_rank: Rank::first(),
            plugin_uri: "wclap://vendor/missing-synth".to_string(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );

    let mut graph_a = CompiledGraph::new_boxed();
    let diags_a = compile_into(&song, CompileOptions::default(), &mut graph_a);

    assert!(diags_a.contains(&CompileDiagnostic::DspPoolExhausted(
        *delay_ids.last().unwrap()
    )));
    assert!(diags_a.contains(&CompileDiagnostic::DspPoolExhausted(
        *reverb_ids.last().unwrap()
    )));
    assert!(diags_a.contains(&CompileDiagnostic::UnavailablePlugin {
        plugin_id: p_unknown,
        plugin_uri: "wclap://vendor/missing-synth".to_string(),
    }));

    // Verify first 16 delays got slots 0..16, 17th got None + effective_bypass = true.
    for (slot, &pid) in delay_ids.iter().enumerate() {
        let cp = graph_a
            .plugins()
            .iter()
            .find(|p| p.plugin_id == pid)
            .unwrap();
        assert_eq!(cp.builtin_kind, BuiltinPluginKind::Delay);
        if slot < MAX_DELAY_INSTANCES {
            assert_eq!(cp.pool_slot, Some(slot as u8));
            assert!(!cp.effective_bypass);
        } else {
            assert_eq!(cp.pool_slot, None);
            assert!(cp.effective_bypass);
        }
    }

    let cp_unk = graph_a
        .plugins()
        .iter()
        .find(|p| p.plugin_id == p_unknown)
        .unwrap();
    assert_eq!(cp_unk.builtin_kind, BuiltinPluginKind::Unavailable);
    assert_eq!(cp_unk.latency_samples, 0);
    assert!(cp_unk.effective_bypass);

    // Mute/Solo invariance of DSP pool allocation: mute t2 and solo t5 -> pool slots MUST NOT shift!
    song.tracks.get_mut(&t2).unwrap().mute = true;
    song.tracks.get_mut(&t5).unwrap().solo = true;
    let mut graph_b = CompiledGraph::new_boxed();
    let _ = compile_into(&song, CompileOptions::default(), &mut graph_b);

    let slots_a: Vec<_> = graph_a
        .plugins()
        .iter()
        .map(|p| (p.plugin_id, p.pool_slot, p.effective_bypass))
        .collect();
    let slots_b: Vec<_> = graph_b
        .plugins()
        .iter()
        .map(|p| (p.plugin_id, p.pool_slot, p.effective_bypass))
        .collect();
    assert_eq!(slots_a, slots_b);
}

#[test]
fn deterministic_limit_truncations() {
    let (mut song, master) = base_song();
    // 70 active tracks (> MAX_TRACKS = 64).
    for i in 10..80u32 {
        song.tracks.insert(
            id(i),
            make_track(TrackKind::Audio, rank_n(i as usize), Some(master)),
        );
    }
    // 10 plugins on track id(10) (> MAX_PLUGINS_PER_TRACK = 8).
    for i in 0..10u32 {
        song.plugins.insert(
            id(500 + i),
            PluginInstance {
                track_id: id(10),
                slot_rank: rank_n(i as usize),
                plugin_uri: URI_BUILTIN_EQ4.to_string(),
                bypass: false,
                deleted: false,
                sidechain_track_id: None,
                sidechain_pre_fader: false,
            },
        );
    }
    // 140 params on plugin id(500) (> MAX_PARAMS_PER_PLUGIN = 128).
    for p in 1..=140u32 {
        song.plugin_params
            .insert((id(500), p), FiniteF32::new(0.5).unwrap());
    }
    // 260 distinct alternating tempo events (> MAX_TEMPO_EVENTS = 256).
    for i in 0..260u32 {
        song.tempo_events.insert(
            id(1000 + i),
            TempoEvent {
                tick: u64::from(i) * 960,
                bpm_milli: if i % 2 == 0 { 120_000 } else { 130_000 },
                curve: daw_model::AutomationCurve::Step,
                deleted: false,
            },
        );
    }

    let mut graph = CompiledGraph::new_boxed();
    let diags = compile_into(&song, CompileOptions::default(), &mut graph);
    assert_strict_topological_dag(&graph);
    assert_eq!(graph.tracks().len(), MAX_TRACKS);
    assert!(graph.find_track(master).is_some());
    assert_eq!(graph.tempo_segments().len(), MAX_TEMPO_EVENTS);
    assert!(diags.contains(&CompileDiagnostic::LimitExceeded("tracks")));
    assert!(diags.contains(&CompileDiagnostic::LimitExceeded("plugins_per_track")));
    assert!(diags.contains(&CompileDiagnostic::LimitExceeded("params_per_plugin")));
    assert!(diags.contains(&CompileDiagnostic::LimitExceeded("tempo_events")));

    let t10 = graph.find_track(id(10)).unwrap();
    assert_eq!(graph.track_plugins(t10).len(), MAX_PLUGINS_PER_TRACK);
    let p500 = &graph.track_plugins(t10)[0];
    assert_eq!(graph.plugin_params_for(p500).len(), MAX_PARAMS_PER_PLUGIN);
    // Verify built-in EQ4 param clamping occurred too (e.g., hpf_hz min is 20.0, 0.5 clamped to 20.0).
    let hpf_hz = graph
        .plugin_params_for(p500)
        .iter()
        .find(|pp| pp.param_id == eq4_params::HPF_HZ)
        .unwrap();
    assert_eq!(hpf_hz.value, 20.0);
}

#[cfg(not(feature = "test-plugins"))]
#[test]
fn test_plugin_uri_is_unavailable_without_feature() {
    let (mut song, master) = base_song();
    let p = id(50);
    song.plugins.insert(
        p,
        PluginInstance {
            track_id: master,
            slot_rank: Rank::first(),
            plugin_uri: "daw://test/fixed_latency_64".to_string(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );

    let mut graph = CompiledGraph::new_boxed();
    let diags = compile_into(&song, CompileOptions::default(), &mut graph);
    assert!(diags.contains(&CompileDiagnostic::UnavailablePlugin {
        plugin_id: p,
        plugin_uri: "daw://test/fixed_latency_64".to_string(),
    }));
    assert_eq!(graph.pdc_master_latency, 0);
}

#[cfg(feature = "test-plugins")]
mod pdc_tests {
    use super::*;
    use daw_graph::{MAX_PDC_SLOTS, PdcTapPoint, URI_TEST_FIXED_LATENCY_64};
    use daw_model::limits::MAX_TOTAL_PDC_LATENCY_SAMPLES;

    fn add_latency64(song: &mut SongState, plugin_id: EntityId, track_id: EntityId, rank: Rank) {
        song.plugins.insert(
            plugin_id,
            PluginInstance {
                track_id,
                slot_rank: rank,
                plugin_uri: URI_TEST_FIXED_LATENCY_64.to_string(),
                bypass: false,
                deleted: false,
                sidechain_track_id: None,
                sidechain_pre_fader: false,
            },
        );
    }

    #[test]
    fn pdc_parallel_bus_and_mute_solo_invariance() {
        let (mut song, master) = base_song();
        let t_dry = id(10);
        let t_wet = id(11);
        let bus_lat = id(20);

        song.tracks
            .insert(t_dry, make_track(TrackKind::Audio, rank_n(1), Some(master)));
        song.tracks.insert(
            t_wet,
            make_track(TrackKind::Audio, rank_n(2), Some(bus_lat)),
        );
        song.tracks
            .insert(bus_lat, make_track(TrackKind::Bus, rank_n(3), Some(master)));
        add_latency64(&mut song, id(100), bus_lat, Rank::first());

        let mut g1 = CompiledGraph::new_boxed();
        let diags = compile_into(&song, CompileOptions::default(), &mut g1);
        assert!(diags.is_empty());
        assert_strict_topological_dag(&g1);
        assert_eq!(g1.pdc_master_latency, 64);
        assert_eq!(g1.pdc_slots().len(), 1);
        assert_eq!(g1.pdc_slots()[0].track_id, t_dry);
        assert_eq!(g1.pdc_slots()[0].tap_point, PdcTapPoint::PostFader);
        assert_eq!(g1.pdc_slots()[0].max_delay_samples, 64);

        let dry = g1.find_track(t_dry).unwrap();
        assert_eq!(dry.cumulative_latency_samples, 0);
        assert_eq!(dry.post_fader_pdc_slot, Some(0));
        assert_eq!(dry.output_pdc_slot, Some(0));
        assert_eq!(dry.output_pdc_delay, 64);
        assert_eq!(dry.pre_fader_pdc_slot, None);

        let bus = g1.find_track(bus_lat).unwrap();
        assert_eq!(bus.cumulative_latency_samples, 64);
        assert_eq!(bus.output_pdc_slot, None);
        assert_eq!(bus.output_pdc_delay, 0);

        // Mutate mute & solo across tracks/bus/master: PDC MUST stay bit-identical!
        song.tracks.get_mut(&bus_lat).unwrap().mute = true;
        song.tracks.get_mut(&t_dry).unwrap().solo = true;
        song.tracks.get_mut(&t_wet).unwrap().mute = true;
        song.tracks.get_mut(&master).unwrap().mute = true;

        let mut g2 = CompiledGraph::new_boxed();
        compile_into(&song, CompileOptions::default(), &mut g2);

        assert_eq!(g2.pdc_master_latency, g1.pdc_master_latency);
        assert_eq!(g2.pdc_slots(), g1.pdc_slots());
        for (a, b) in g1.tracks().iter().zip(g2.tracks().iter()) {
            assert_eq!(a.track_id, b.track_id);
            assert_eq!(a.cumulative_latency_samples, b.cumulative_latency_samples);
            assert_eq!(a.output_pdc_slot, b.output_pdc_slot);
            assert_eq!(a.output_pdc_delay, b.output_pdc_delay);
            assert_eq!(a.post_fader_pdc_slot, b.post_fader_pdc_slot);
            assert_eq!(a.pre_fader_pdc_slot, b.pre_fader_pdc_slot);
        }
    }

    #[test]
    fn pdc_multi_tap_pre_fader_and_post_fader_sends() {
        let (mut song, master) = base_song();
        let t_src = id(10); // 0 latency; main -> master, pre-fader send -> bus_128, post-fader send -> bus_64
        let t_lat64 = id(11); // 64 latency -> bus_64 -> master
        let t_lat128 = id(12); // 128 latency -> bus_128 -> master
        let bus_64 = id(20);
        let bus_128 = id(21);
        let r_pre = id(30);
        let r_post = id(31);

        song.tracks
            .insert(t_src, make_track(TrackKind::Audio, rank_n(1), Some(master)));
        song.tracks.insert(
            t_lat64,
            make_track(TrackKind::Audio, rank_n(2), Some(bus_64)),
        );
        song.tracks.insert(
            t_lat128,
            make_track(TrackKind::Audio, rank_n(3), Some(bus_128)),
        );
        song.tracks
            .insert(bus_64, make_track(TrackKind::Bus, rank_n(4), Some(master)));
        song.tracks
            .insert(bus_128, make_track(TrackKind::Bus, rank_n(5), Some(master)));

        add_latency64(&mut song, id(100), t_lat64, rank_n(1));
        add_latency64(&mut song, id(101), t_lat128, rank_n(1));
        add_latency64(&mut song, id(102), t_lat128, rank_n(2)); // 128 total

        song.routes.insert(
            r_pre,
            Route {
                src_track_id: t_src,
                dst_track_id: bus_128,
                gain_db: FiniteF32::ZERO,
                pre_fader: true,
                mute: true, // Even a muted send participates in PDC!
                deleted: false,
            },
        );
        song.routes.insert(
            r_post,
            Route {
                src_track_id: t_src,
                dst_track_id: bus_64,
                gain_db: FiniteF32::ZERO,
                pre_fader: false,
                mute: false,
                deleted: false,
            },
        );

        let mut graph = CompiledGraph::new_boxed();
        compile_into(&song, CompileOptions::default(), &mut graph);
        assert_strict_topological_dag(&graph);

        assert_eq!(graph.pdc_master_latency, 128);
        let src = graph.find_track(t_src).unwrap();
        // t_src needs BOTH PreFader (delay 128 to bus_128) and PostFader (max(128 to master, 64 to bus_64) = 128).
        assert_eq!(src.pre_fader_pdc_slot, Some(0)); // PreFader < PostFader
        assert_eq!(src.post_fader_pdc_slot, Some(1));
        assert_eq!(src.output_pdc_slot, Some(1));
        assert_eq!(src.output_pdc_delay, 128);

        let routes = graph.track_routes(src);
        let cr_pre = routes.iter().find(|r| r.route_id == r_pre).unwrap();
        let cr_post = routes.iter().find(|r| r.route_id == r_post).unwrap();
        assert_eq!(cr_pre.pdc_slot, Some(0));
        assert_eq!(cr_pre.pdc_delay, 128);
        assert!(!cr_pre.audible); // Muted send still gets PDC slot, not audible.

        assert_eq!(cr_post.pdc_slot, Some(1)); // Shared with main output's PostFader slot!
        assert_eq!(cr_post.pdc_delay, 64);
        assert!(cr_post.audible);
    }

    #[test]
    fn low_latency_armed_track_strips_direct_chain_only() {
        let (mut song, master) = base_song();
        let t_armed = id(10);
        let bus_chain = id(20);
        let bus_send_only = id(21);
        let r_send = id(30);

        song.tracks.insert(
            t_armed,
            make_track(TrackKind::Audio, rank_n(1), Some(bus_chain)),
        );
        song.tracks.insert(
            bus_chain,
            make_track(TrackKind::Bus, rank_n(2), Some(master)),
        );
        song.tracks.insert(
            bus_send_only,
            make_track(TrackKind::Bus, rank_n(3), Some(master)),
        );
        song.routes.insert(
            r_send,
            Route {
                src_track_id: t_armed,
                dst_track_id: bus_send_only,
                gain_db: FiniteF32::ZERO,
                pre_fader: false,
                mute: false,
                deleted: false,
            },
        );

        let p_armed = id(100);
        let p_bus = id(101);
        let p_master = id(102);
        let p_send_bus = id(103);
        add_latency64(&mut song, p_armed, t_armed, rank_n(1));
        add_latency64(&mut song, p_bus, bus_chain, rank_n(1));
        add_latency64(&mut song, p_master, master, rank_n(1));
        add_latency64(&mut song, p_send_bus, bus_send_only, rank_n(1));

        // Without low-latency mode: direct chain has 64 + 64 + 64 = 192 samples.
        let mut g_normal = CompiledGraph::new_boxed();
        compile_into(&song, CompileOptions::default(), &mut g_normal);
        assert_eq!(g_normal.pdc_master_latency, 192);

        // With low_latency_armed_track = Some(t_armed):
        // p_armed, p_bus, p_master are stripped to 0 latency + effective_bypass = true.
        // p_send_bus (only reached via send, NOT direct main-output chain) stays active!
        let mut g_ll = CompiledGraph::new_boxed();
        compile_into(
            &song,
            CompileOptions {
                low_latency_armed_track: Some(t_armed),
            },
            &mut g_ll,
        );
        let find_p = |pid: EntityId| g_ll.plugins().iter().find(|p| p.plugin_id == pid).unwrap();
        assert!(find_p(p_armed).effective_bypass);
        assert_eq!(find_p(p_armed).latency_samples, 0);
        assert!(find_p(p_bus).effective_bypass);
        assert_eq!(find_p(p_bus).latency_samples, 0);
        assert!(find_p(p_master).effective_bypass);
        assert_eq!(find_p(p_master).latency_samples, 0);
        assert!(!find_p(p_send_bus).effective_bypass);
        assert_eq!(find_p(p_send_bus).latency_samples, 64);
        assert_eq!(
            g_ll.find_track(t_armed).unwrap().cumulative_latency_samples,
            0
        );
        assert_eq!(
            g_ll.find_track(bus_chain)
                .unwrap()
                .cumulative_latency_samples,
            0
        );
        // Master still sees bus_send_only @ 64 samples, while Master's own 64-sample plugin is stripped.
        assert_eq!(g_ll.pdc_master_latency, 64);
    }

    #[test]
    fn pdc_latency_clamp_and_64_slot_pool_exhaustion() {
        // 1. MAX_TOTAL_PDC_LATENCY_SAMPLES clamp: chain of 34 buses each with 8 * 64 = 512 samples
        // -> 34 * 512 = 17_408 > 16_384.
        let (mut song, master) = base_song();
        let mut prev_bus: Option<EntityId> = None;
        let mut next_pid = 1000u32;
        for i in 0..34u32 {
            let bid = id(100 + i);
            let dst = if i == 33 { master } else { id(100 + i + 1) };
            song.tracks.insert(
                bid,
                make_track(TrackKind::Bus, rank_n(i as usize), Some(dst)),
            );
            for s in 0..8usize {
                add_latency64(&mut song, id(next_pid), bid, rank_n(s));
                next_pid += 1;
            }
            prev_bus = Some(bid);
        }
        let _ = prev_bus;

        let mut graph = CompiledGraph::new_boxed();
        let diags = compile_into(&song, CompileOptions::default(), &mut graph);
        assert!(diags.contains(&CompileDiagnostic::LimitExceeded("pdc_latency")));
        assert_eq!(graph.pdc_master_latency, MAX_TOTAL_PDC_LATENCY_SAMPLES);

        // 2. 64-slot multi-tap PDC pool exhaustion: 35 audio tracks each needing BOTH
        // PreFader (to bus_b) and PostFader (to master) delays => 70 taps > 64 slots!
        let (mut song, master) = base_song();
        let bus_lat_master = id(200);
        let bus_lat_send = id(201);
        let bus_send_target = id(202);
        song.tracks.insert(
            bus_lat_master,
            make_track(TrackKind::Bus, rank_n(50), Some(master)),
        );
        song.tracks.insert(
            bus_lat_send,
            make_track(TrackKind::Bus, rank_n(51), Some(bus_send_target)),
        );
        song.tracks.insert(
            bus_send_target,
            make_track(TrackKind::Bus, rank_n(52), Some(master)),
        );
        add_latency64(&mut song, id(900), bus_lat_master, Rank::first());
        add_latency64(&mut song, id(901), bus_lat_send, Rank::first());

        for i in 0..35u32 {
            let tid = id(10 + i);
            song.tracks.insert(
                tid,
                make_track(TrackKind::Audio, rank_n(i as usize), Some(master)),
            );
            song.routes.insert(
                id(500 + i),
                Route {
                    src_track_id: tid,
                    dst_track_id: bus_send_target,
                    gain_db: FiniteF32::ZERO,
                    pre_fader: true,
                    mute: false,
                    deleted: false,
                },
            );
        }

        let diags = compile_into(&song, CompileOptions::default(), &mut graph);
        assert_eq!(graph.pdc_slots().len(), MAX_PDC_SLOTS);
        let exhausted: Vec<_> = diags
            .iter()
            .filter(|d| matches!(d, CompileDiagnostic::PdcPoolExhausted(_, _)))
            .collect();
        // 35 * 2 = 70 taps needed -> 6 exhausted (tracks 32, 33, 34 each lose PreFader & PostFader).
        assert_eq!(exhausted.len(), 6);
        let t_last = graph.find_track(id(10 + 34)).unwrap();
        assert_eq!(t_last.pre_fader_pdc_slot, None);
        assert_eq!(t_last.post_fader_pdc_slot, None);
        assert_eq!(t_last.output_pdc_slot, None);
        assert_eq!(t_last.output_pdc_delay, 0);
        for r in graph.track_routes(t_last) {
            assert_eq!(r.pdc_slot, None);
            assert_eq!(r.pdc_delay, 0);
        }
    }
}

#[test]
fn binary_codec_round_trip_and_error_cases() {
    let (mut song, master) = base_song();
    let t1 = id(10);
    let bus = id(20);
    song.tracks
        .insert(t1, make_track(TrackKind::Audio, rank_n(1), Some(bus)));
    song.tracks
        .insert(bus, make_track(TrackKind::Bus, rank_n(2), Some(master)));
    let asset = make_asset(7, 48_000, 2);
    song.audio_assets.insert(asset.hash, asset.clone());
    song.clips.insert(
        id(100),
        Clip {
            track_id: t1,
            name: "stem".into(),
            start: TimelinePos::Ticks(960),
            mute: false,
            kind: ClipKind::Audio {
                asset_hash: asset.hash,
                asset_offset_samples: 128,
                length_samples: 10_000,
                gain_db: FiniteF32::new(-3.0).unwrap(),
                fade_in_samples: 64,
                fade_out_samples: 128,
            },
            deleted: false,
        },
    );
    let p_comp = id(200);
    song.plugins.insert(
        p_comp,
        PluginInstance {
            track_id: bus,
            slot_rank: Rank::first(),
            plugin_uri: URI_BUILTIN_COMP.to_string(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    song.plugin_params
        .insert((p_comp, 1), FiniteF32::new(-24.0).unwrap());
    song.routes.insert(
        id(300),
        Route {
            src_track_id: t1,
            dst_track_id: master,
            gain_db: FiniteF32::new(-6.0).unwrap(),
            pre_fader: true,
            mute: false,
            deleted: false,
        },
    );
    song.automation_points.insert(
        id(400),
        AutomationPoint {
            target: AutomationTarget::TrackGain(t1),
            tick: 0,
            value: FiniteF32::new(-2.0).unwrap(),
            curve: AutomationCurve::Linear,
            deleted: false,
        },
    );
    song.tempo_events.insert(
        id(500),
        TempoEvent {
            tick: 3840,
            bpm_milli: 140_000,
            curve: daw_model::AutomationCurve::Step,
            deleted: false,
        },
    );

    let mut graph = CompiledGraph::new_boxed();
    let diags = compile_into(&song, CompileOptions::default(), &mut graph);
    assert!(diags.is_empty());

    let need = encoded_size(&graph);
    let mut small = vec![0u8; need - 1];
    assert_eq!(
        encode_graph_into(&graph, &mut small),
        Err(GraphCodecError::BufferTooSmall {
            required: need,
            available: need - 1
        })
    );

    let mut buf = vec![0u8; need];
    let written = encode_graph_into(&graph, &mut buf).unwrap();
    assert_eq!(written, need);

    let mut decoded = CompiledGraph::new_boxed();
    decode_graph_into(&buf, &mut decoded).unwrap();
    assert_eq!(&*graph, &*decoded);

    // Corrupt magic.
    let mut bad = buf.clone();
    bad[0] = b'X';
    assert_eq!(
        decode_graph_into(&bad, &mut decoded),
        Err(GraphCodecError::InvalidMagic)
    );
    assert_eq!(decoded.track_len, 0, "error must reset out cleanly");

    // Corrupt version.
    let mut bad = buf.clone();
    bad[4..8].copy_from_slice(&99u32.to_le_bytes());
    assert_eq!(
        decode_graph_into(&bad, &mut decoded),
        Err(GraphCodecError::UnsupportedVersion(99))
    );

    // Truncated buffer.
    assert_eq!(
        decode_graph_into(&buf[..need - 1], &mut decoded),
        Err(GraphCodecError::UnexpectedEof)
    );

    // Trailing byte.
    let mut extra = buf.clone();
    extra.push(0);
    assert_eq!(
        decode_graph_into(&extra, &mut decoded),
        Err(GraphCodecError::TrailingBytes)
    );
}

fn insert_plugin(song: &mut SongState, plugin: EntityId, track: EntityId, slot: usize, uri: &str) {
    song.plugins.insert(
        plugin,
        PluginInstance {
            track_id: track,
            slot_rank: rank_n(slot),
            plugin_uri: uri.to_string(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
}

fn insert_note(song: &mut SongState, note: EntityId, clip: EntityId, at: u32, len: u32, pitch: u8) {
    song.notes.insert(
        note,
        Note {
            clip_id: clip,
            start_tick: at,
            length_ticks: len,
            pitch,
            velocity: 100,
            deleted: false,
        },
    );
}

/// One MIDI track (10) with a synth (200) and a clip (100) of `[480, 480 + 1920)` content
/// ticks at song tick 960. At 120 BPM one tick is 25 samples.
fn midi_song() -> SongState {
    let (mut song, master) = base_song();
    song.tracks
        .insert(id(10), make_track(TrackKind::Midi, rank_n(1), Some(master)));
    insert_plugin(&mut song, id(200), id(10), 1, URI_BUILTIN_SYNTH);
    song.clips.insert(
        id(100),
        Clip {
            track_id: id(10),
            name: "riff".into(),
            start: TimelinePos::Ticks(960),
            mute: false,
            kind: ClipKind::Midi {
                length_ticks: 1920,
                offset_ticks: 480,
            },
            deleted: false,
        },
    );
    song
}

fn compile(song: &SongState) -> (Box<CompiledGraph>, Vec<CompileDiagnostic>) {
    let mut graph = CompiledGraph::new_boxed();
    let diags = compile_into(song, CompileOptions::default(), &mut graph);
    (graph, diags)
}

#[test]
fn notes_follow_the_clip_window_tempo_and_order() {
    let mut song = midi_song();
    let clip = id(100);
    insert_note(&mut song, id(1000), clip, 479, 960, 60); // starts before the window: silent
    insert_note(&mut song, id(1001), clip, 2400, 10, 60); // starts at the window's end: silent
    insert_note(&mut song, id(1002), clip, 2300, 960, 62); // cut at the clip's end
    insert_note(&mut song, id(1003), clip, 480, 240, 67); // a chord: ordered by pitch
    insert_note(&mut song, id(1004), clip, 480, 240, 60);
    insert_note(&mut song, id(1005), clip, 480, 240, 64);
    song.notes.get_mut(&id(1005)).unwrap().deleted = true;

    let (graph, diags) = compile(&song);
    assert_eq!(diags, []);
    let track_idx = graph.find_track_idx(id(10)).unwrap() as u8;
    let note = |start_tick: u32, len_ticks: u32, pitch| CompiledNote {
        start_sample: start_tick * 25,
        length_samples: len_ticks * 25,
        track_idx,
        pitch,
        velocity: 100,
    };
    assert_eq!(
        graph.notes(),
        [note(960, 240, 60), note(960, 240, 67), note(2780, 100, 62)]
    );
    assert_eq!(graph.clip_len, 0);
    assert_eq!(
        graph.track_instrument(&graph.tracks()[track_idx as usize]),
        Some(0)
    );

    // Twice the tempo from the clip's start: half the samples.
    song.tempo_events.insert(
        id(500),
        TempoEvent {
            tick: 960,
            bpm_milli: 240_000,
            curve: daw_model::AutomationCurve::Step,
            deleted: false,
        },
    );
    let (graph, _) = compile(&song);
    assert_eq!(graph.notes()[0].start_sample, 24_000);
    assert_eq!(graph.notes()[0].length_samples, 3_000);

    // The codec keeps notes, and rejects any that the engine could not trust.
    let mut buf = vec![0u8; encoded_size(&graph)];
    encode_graph_into(&graph, &mut buf).unwrap();
    let mut decoded = CompiledGraph::new_boxed();
    decode_graph_into(&buf, &mut decoded).unwrap();
    assert_eq!(&*graph, &*decoded);
    let last = buf.len() - 11;
    for (offset, bytes) in [
        (0, &0u32.to_le_bytes()[..]), // out of order
        (8, &[200][..]),              // track
        (9, &[128][..]),              // pitch
    ] {
        let mut bad = buf.clone();
        bad[last + offset..][..bytes.len()].copy_from_slice(bytes);
        assert!(decode_graph_into(&bad, &mut decoded).is_err(), "{offset}");
        assert_eq!(decoded.note_len, 0);
    }
}

#[test]
fn midi_effects_work_only_before_the_instrument_of_a_midi_track() {
    let mut song = midi_song();
    insert_note(&mut song, id(1000), id(100), 480, 240, 60);
    // The synth of `midi_song` has rank 1; ranks sort as text.
    insert_plugin(&mut song, id(201), id(10), 0, URI_BUILTIN_ARP);
    insert_plugin(&mut song, id(202), id(10), 2, URI_BUILTIN_ARP);
    let (graph, diags) = compile(&song);
    assert_eq!(diags, [CompileDiagnostic::UnusedMidiEffect(id(202))]);
    let track = graph.find_track(id(10)).unwrap();
    assert_eq!(track.midi_fx_mask, 0b001);
    assert_eq!(graph.track_midi_fx(track).collect::<Vec<_>>(), [0]);
    let bypassed: Vec<bool> = graph.plugins().iter().map(|p| p.effective_bypass).collect();
    assert_eq!(bypassed, [false, false, true]);

    // The codec keeps the mask, and rejects a bit that is not on an active MIDI effect.
    let mut buf = vec![0u8; encoded_size(&graph)];
    encode_graph_into(&graph, &mut buf).unwrap();
    let mut decoded = CompiledGraph::new_boxed();
    decode_graph_into(&buf, &mut decoded).unwrap();
    assert_eq!(&*graph, &*decoded);
    let mut bad = CompiledGraph::new_boxed();
    for mask in [0b010, 0b100, 0b1000] {
        decode_graph_into(&buf, &mut bad).unwrap();
        let t = graph.find_track_idx(id(10)).unwrap();
        bad.tracks[t].midi_fx_mask = mask;
        encode_graph_into(&bad, &mut buf).unwrap();
        assert!(decode_graph_into(&buf, &mut decoded).is_err(), "{mask}");
        bad.tracks[t].midi_fx_mask = 0b001;
        encode_graph_into(&bad, &mut buf).unwrap();
    }

    // A bypassed one is out of the chain, and needs no warning anywhere.
    for n in [201, 202] {
        song.plugins.get_mut(&id(n)).unwrap().bypass = true;
    }
    let (graph, diags) = compile(&song);
    assert_eq!(diags, []);
    assert_eq!(graph.find_track(id(10)).unwrap().midi_fx_mask, 0);

    // On its own it waits for an instrument, which has its own diagnostic.
    song.plugins.get_mut(&id(201)).unwrap().bypass = false;
    song.plugins.get_mut(&id(200)).unwrap().deleted = true;
    let (graph, diags) = compile(&song);
    assert_eq!(diags, [CompileDiagnostic::MissingInstrument(id(10))]);
    assert_eq!(graph.find_track(id(10)).unwrap().midi_fx_mask, 0);

    let (mut song, master) = base_song();
    insert_plugin(&mut song, id(200), master, 1, URI_BUILTIN_ARP);
    let (graph, diags) = compile(&song);
    assert_eq!(diags, [CompileDiagnostic::UnusedMidiEffect(id(200))]);
    assert!(graph.plugins()[0].effective_bypass);
}

#[test]
fn muted_tracks_and_clips_have_no_notes() {
    let mut song = midi_song();
    insert_note(&mut song, id(1000), id(100), 480, 240, 60);
    assert_eq!(compile(&song).0.note_len, 1);
    song.tracks.get_mut(&id(10)).unwrap().mute = true;
    let (graph, diags) = compile(&song);
    assert_eq!((graph.note_len, diags), (0, vec![]));
    song.tracks.get_mut(&id(10)).unwrap().mute = false;
    song.clips.get_mut(&id(100)).unwrap().mute = true;
    assert_eq!(compile(&song).0.note_len, 0);
}

#[test]
fn only_the_first_active_instrument_of_a_midi_track_plays() {
    let mut song = midi_song();
    insert_note(&mut song, id(1000), id(100), 480, 240, 60);
    insert_plugin(&mut song, id(201), id(10), 2, URI_BUILTIN_DRUMS);
    let (graph, diags) = compile(&song);
    assert_eq!(diags, [CompileDiagnostic::UnusedInstrument(id(201))]);
    assert!(!graph.plugins()[0].effective_bypass);
    assert!(graph.plugins()[1].effective_bypass);
    assert_eq!(graph.plugins()[1].pool_slot, None);

    // Bypassing the first one hands the notes to the second.
    song.plugins.get_mut(&id(200)).unwrap().bypass = true;
    let (graph, diags) = compile(&song);
    assert_eq!(diags, []);
    let track = graph.find_track(id(10)).unwrap();
    assert_eq!(graph.track_instrument(track), Some(1));

    // No instrument: reported once for the track, and no notes.
    song.plugins.get_mut(&id(201)).unwrap().deleted = true;
    insert_note(&mut song, id(1001), id(100), 490, 240, 61);
    let (graph, diags) = compile(&song);
    assert_eq!(diags, [CompileDiagnostic::MissingInstrument(id(10))]);
    assert_eq!(graph.note_len, 0);

    // An instrument on another kind of track is bypassed.
    let (mut song, master) = base_song();
    insert_plugin(&mut song, id(200), master, 1, URI_BUILTIN_SYNTH);
    let (graph, diags) = compile(&song);
    assert_eq!(diags, [CompileDiagnostic::UnusedInstrument(id(200))]);
    assert!(graph.plugins()[0].effective_bypass);
}

#[test]
fn note_and_instrument_limits_are_reported() {
    let mut song = midi_song();
    for i in 0..MAX_NOTES_PER_CLIP as u32 + 5 {
        insert_note(&mut song, id(10_000 + i), id(100), 480 + i % 1900, 10, 60);
    }
    let (graph, diags) = compile(&song);
    assert_eq!(diags, [CompileDiagnostic::LimitExceeded("notes_per_clip")]);
    assert_eq!(graph.note_len as usize, MAX_NOTES_PER_CLIP);

    let (mut song, master) = base_song();
    for i in 0..=MAX_SYNTH_INSTANCES as u32 {
        song.tracks.insert(
            id(10 + i),
            make_track(TrackKind::Midi, rank_n(1 + i as usize), Some(master)),
        );
        insert_plugin(&mut song, id(200 + i), id(10 + i), 1, URI_BUILTIN_SYNTH);
    }
    let (_, diags) = compile(&song);
    let last = id(200 + MAX_SYNTH_INSTANCES as u32);
    assert_eq!(diags, [CompileDiagnostic::DspPoolExhausted(last)]);
}

#[test]
fn proptest_random_directed_graphs_always_compile_to_strict_dag() {
    let cases = std::env::var("PROPTEST_CASES")
        .ok()
        .and_then(|s| s.parse::<u32>().ok())
        .unwrap_or(128);

    let mut runner = TestRunner::new_with_rng(
        ProptestConfig {
            cases,
            ..ProptestConfig::default()
        },
        TestRng::from_seed(RngAlgorithm::ChaCha, &[0x5A; 32]),
    );

    let strategy = (
        1usize..=20, // number of non-master tracks
        prop::collection::vec(
            (0u8..3, 0u8..25, any::<bool>(), any::<bool>(), any::<bool>()),
            1..=20,
        ),
        prop::collection::vec(
            (
                0u8..25,
                0u8..25,
                any::<bool>(),
                any::<bool>(),
                any::<bool>(),
            ),
            0..=40,
        ),
        prop::collection::vec(
            (
                0u8..25,
                0u64..10_000,
                0u64..2_000,
                0u32..5_000,
                0u32..5_000,
                any::<bool>(),
            ),
            0..=30,
        ),
        prop::collection::vec((0u8..25, 0u8..6, any::<bool>()), 0..=25),
        prop::collection::vec(
            (
                0u8..25,
                0u64..=MAX_SONG_TICKS + 100,
                -200.0f32..200.0f32,
                any::<bool>(),
            ),
            0..=30,
        ),
    );

    let g1 = RefCell::new(CompiledGraph::new_boxed());
    let g2 = RefCell::new(CompiledGraph::new_boxed());
    let decoded = RefCell::new(CompiledGraph::new_boxed());
    let buf = RefCell::new(vec![0u8; 256 * 1024]);

    runner
        .run(
            &strategy,
            |(n_tracks, track_specs, route_specs, clip_specs, plugin_specs, auto_specs)| {
                let (mut song, master_id) = base_song();
                let mut all_ids = vec![master_id];
                let count = n_tracks.min(track_specs.len());

                for (i, &(kind_raw, out_raw, mute, solo, deleted)) in
                    track_specs.iter().take(count).enumerate()
                {
                    let tid = id(10 + i as u32);
                    all_ids.push(tid);
                    let kind = match kind_raw {
                        0 => TrackKind::Audio,
                        1 => TrackKind::Bus,
                        _ => TrackKind::Master, // intentionally inject illegal duplicate Master
                    };
                    let output_track_id = if out_raw == 0 {
                        None
                    } else if (out_raw as usize) <= count + 1 {
                        Some(if out_raw == 1 {
                            master_id
                        } else {
                            id(10 + (out_raw - 2) as u32)
                        })
                    } else {
                        Some(id(9999)) // dangling target
                    };
                    let mut tr = make_track(kind, rank_n(i + 1), output_track_id);
                    tr.mute = mute;
                    tr.solo = solo;
                    tr.deleted = deleted;
                    song.tracks.insert(tid, tr);
                }

                for (i, &(src_raw, dst_raw, pre_fader, mute, deleted)) in
                    route_specs.iter().enumerate()
                {
                    let src_id = all_ids[(src_raw as usize) % all_ids.len()];
                    let dst_id = if (dst_raw as usize) < all_ids.len() {
                        all_ids[dst_raw as usize]
                    } else {
                        id(8888) // dangling
                    };
                    song.routes.insert(
                        id(1000 + i as u32),
                        Route {
                            src_track_id: src_id,
                            dst_track_id: dst_id,
                            gain_db: FiniteF32::new(-3.0).unwrap(),
                            pre_fader,
                            mute,
                            deleted,
                        },
                    );
                }

                let asset = make_asset(1, 5_000, 2);
                song.audio_assets.insert(asset.hash, asset.clone());
                for (i, &(t_raw, offset, len, fin, fout, mute)) in clip_specs.iter().enumerate() {
                    let tid = all_ids[(t_raw as usize) % all_ids.len()];
                    song.clips.insert(
                        id(2000 + i as u32),
                        Clip {
                            track_id: tid,
                            name: "c".into(),
                            start: TimelinePos::Samples(offset),
                            mute,
                            kind: ClipKind::Audio {
                                asset_hash: asset.hash,
                                asset_offset_samples: offset,
                                length_samples: len,
                                gain_db: FiniteF32::ZERO,
                                fade_in_samples: fin,
                                fade_out_samples: fout,
                            },
                            deleted: false,
                        },
                    );
                }

                for (i, &(t_raw, kind_raw, bypass)) in plugin_specs.iter().enumerate() {
                    let tid = all_ids[(t_raw as usize) % all_ids.len()];
                    let uri = match kind_raw {
                        0 => URI_BUILTIN_EQ4,
                        1 => URI_BUILTIN_COMP,
                        2 => URI_BUILTIN_DELAY,
                        3 => URI_BUILTIN_REVERB,
                        4 => "daw://test/fixed_latency_64",
                        _ => "wclap://unknown/foo",
                    };
                    song.plugins.insert(
                        id(3000 + i as u32),
                        PluginInstance {
                            track_id: tid,
                            slot_rank: rank_n(i + 1),
                            plugin_uri: uri.to_string(),
                            bypass,
                            deleted: false,
                            sidechain_track_id: (i % 2 == 0)
                                .then(|| all_ids[(t_raw as usize / 7 + i) % all_ids.len()]),
                            sidechain_pre_fader: i % 4 == 0,
                        },
                    );
                }

                for (i, &(t_raw, tick, val, step)) in auto_specs.iter().enumerate() {
                    let tid = all_ids[(t_raw as usize) % all_ids.len()];
                    song.automation_points.insert(
                        id(4000 + i as u32),
                        AutomationPoint {
                            target: AutomationTarget::TrackGain(tid),
                            tick,
                            value: FiniteF32::new(val).unwrap(),
                            curve: if step {
                                AutomationCurve::Step
                            } else {
                                AutomationCurve::Linear
                            },
                            deleted: false,
                        },
                    );
                }

                let mut g1 = g1.borrow_mut();
                let mut g2 = g2.borrow_mut();
                let mut decoded = decoded.borrow_mut();
                let mut buf = buf.borrow_mut();

                let d1 = compile_into(&song, CompileOptions::default(), &mut g1);
                let d2 = compile_into(&song, CompileOptions::default(), &mut g2);
                prop_assert_eq!(d1, d2);
                prop_assert_eq!(&**g1, &**g2);

                assert_strict_topological_dag(&g1);

                // Every compiled clip has valid fade sum <= clamped_len and end <= MAX_SONG_SAMPLES.
                for c in g1.clips() {
                    prop_assert!(c.start_sample < c.end_sample);
                    prop_assert!(c.end_sample <= MAX_SONG_SAMPLES);
                    let len = c.end_sample - c.start_sample;
                    prop_assert!(
                        u64::from(c.fade_in_samples) + u64::from(c.fade_out_samples) <= len
                    );
                }

                // Every automation lane has strictly increasing sample_frames.
                for lane in g1.automation_lanes() {
                    let pts = g1.lane_points(lane);
                    for w in pts.windows(2) {
                        prop_assert!(w[0].sample_frame < w[1].sample_frame);
                    }
                }

                // Binary codec round-trip must succeed for every fuzzed graph.
                let need = encoded_size(&g1);
                if buf.len() < need {
                    buf.resize(need, 0);
                }
                let written = encode_graph_into(&g1, &mut buf[..need]).unwrap();
                prop_assert_eq!(written, need);
                decode_graph_into(&buf[..need], &mut decoded).unwrap();
                prop_assert_eq!(&**g1, &**decoded);

                Ok(())
            },
        )
        .expect("proptest DAG invariants failed");
}

#[test]
fn pad_samples_follow_their_drum_machine_and_survive_the_codec() {
    let mut song = midi_song();
    let (drums, other) = (id(200), id(201));
    song.plugins.get_mut(&drums).unwrap().plugin_uri = URI_BUILTIN_DRUMS.to_string();
    // A second instrument on the track does not play, so its samples are not needed.
    insert_plugin(&mut song, other, id(10), 2, URI_BUILTIN_DRUMS);
    for asset in [
        make_asset(1, 4_800, 1),
        make_asset(2, MAX_PAD_SAMPLE_FRAMES, 2),
        make_asset(3, MAX_PAD_SAMPLE_FRAMES + 1, 2),
    ] {
        song.audio_assets.insert(asset.hash, asset);
    }
    song.pad_samples = BTreeMap::from([
        ((drums, 0), hash(1)),
        ((drums, 2), hash(3)),
        ((drums, 5), hash(9)),
        ((drums, 15), hash(2)),
        ((other, 1), hash(1)),
    ]);

    let (graph, diags) = compile(&song);
    let pads: Vec<_> = graph
        .pad_samples()
        .iter()
        .map(|p| (p.plugin_idx, p.pad, p.asset_hash, p.frames, p.channels))
        .collect();
    let index = graph.plugins().iter().position(|p| p.plugin_id == drums);
    let index = index.unwrap() as u16;
    assert_eq!(
        pads,
        [
            (index, 0, hash(1), 4_800, 1),
            (index, 15, hash(2), MAX_PAD_SAMPLE_FRAMES as u32, 2),
        ]
    );
    // Too long, and not described by the song.
    for pad in [2, 5] {
        assert!(diags.contains(&CompileDiagnostic::InvalidPadSample(drums, pad)));
    }

    let mut buf = vec![0u8; encoded_size(&graph)];
    assert_eq!(encode_graph_into(&graph, &mut buf), Ok(buf.len()));
    let mut decoded = CompiledGraph::new_boxed();
    decode_graph_into(&buf, &mut decoded).unwrap();
    assert_eq!(&*graph, &*decoded);
    // The records are last: a pad outside the kit is refused.
    let at = buf.len() - 2;
    assert_eq!(buf[at], 15);
    buf[at] = 16;
    assert!(decode_graph_into(&buf, &mut decoded).is_err());

    song.plugins.get_mut(&drums).unwrap().bypass = true;
    let (graph, _) = compile(&song);
    assert!(graph.pad_samples().iter().all(|p| p.asset_hash == hash(1)));
}

/// `midi_song` with one groove (300) on 1/16 that shifts every second step.
fn grooved_song(even: (i16, i8), odd: (i16, i8)) -> SongState {
    let mut song = midi_song();
    let steps = [even, odd].map(|(tick_offset, velocity_delta)| GrooveStep {
        tick_offset,
        velocity_delta,
    });
    song.grooves.insert(
        id(300),
        Groove {
            name: "Swing".into(),
            base_ticks: 240,
            steps: steps.to_vec(),
            quantize_bp: 0,
            timing_bp: 10_000,
            random_bp: 0,
            velocity_bp: 10_000,
            deleted: false,
        },
    );
    insert_note(&mut song, id(1000), id(100), 480, 240, 60);
    insert_note(&mut song, id(1001), id(100), 720, 240, 60);
    song
}

/// Start, length and velocity of every compiled note, in ticks at 120 BPM.
fn played(song: &SongState) -> Vec<(u32, u32, u8)> {
    let (graph, diagnostics) = compile(song);
    assert_eq!(diagnostics, []);
    let in_ticks = |n: &CompiledNote| (n.start_sample / 25, n.length_samples / 25, n.velocity);
    graph.notes().iter().map(in_ticks).collect()
}

#[test]
fn grooves_shift_notes_by_song_and_track() {
    const STRAIGHT: [(u32, u32, u8); 2] = [(960, 240, 100), (1_200, 240, 100)];
    const SWUNG: [(u32, u32, u8); 2] = [(960, 240, 110), (1_240, 240, 88)];
    let mut song = grooved_song((0, 10), (40, -12));
    let mode =
        |song: &mut SongState, mode| song.tracks.get_mut(&id(10)).unwrap().groove_mode = mode;

    assert_eq!(
        played(&song),
        STRAIGHT,
        "a groove in the pool alone does nothing"
    );
    song.meta.default_groove_id = Some(id(300));
    assert_eq!(played(&song), SWUNG);
    mode(&mut song, GrooveMode::None);
    assert_eq!(played(&song), STRAIGHT);
    mode(&mut song, GrooveMode::Custom(id(300)));
    song.meta.default_groove_id = None;
    assert_eq!(played(&song), SWUNG);

    song.meta.groove_amount_bp = 5_000;
    assert_eq!(played(&song), [(960, 240, 105), (1_220, 240, 94)]);
    // At 0% nothing is left but the quantization.
    song.meta.groove_amount_bp = 0;
    assert_eq!(played(&song), STRAIGHT);
    insert_note(&mut song, id(1001), id(100), 700, 240, 60);
    song.grooves.get_mut(&id(300)).unwrap().quantize_bp = 5_000;
    assert_eq!(played(&song)[1], (1_190, 240, 100));
    song.meta.groove_amount_bp = 10_000;
    assert_eq!(played(&song)[1], (1_230, 240, 88));

    // A groove that was deleted or never arrived means straight timing, without a diagnostic.
    song.meta.default_groove_id = Some(id(300));
    song.grooves.get_mut(&id(300)).unwrap().deleted = true;
    assert_eq!(played(&song)[1], (1_180, 240, 100));
    mode(&mut song, GrooveMode::Custom(id(301)));
    assert_eq!(played(&song)[1], (1_180, 240, 100));
}

#[test]
fn grooved_notes_stay_in_the_clip_and_follow_the_tempo() {
    let mut song = grooved_song((-60, 0), (60, 0));
    song.meta.default_groove_id = Some(id(300));
    // The first note cannot leave the clip, and the last one can neither.
    insert_note(&mut song, id(1002), id(100), 2_399, 240, 60);
    assert_eq!(
        played(&song),
        [(960, 240, 100), (1_260, 240, 100), (2_819, 61, 100)]
    );
    insert_note(&mut song, id(1002), id(100), 2_160 + 235, 240, 60);
    song.grooves.get_mut(&id(300)).unwrap().steps[0].tick_offset = 480;
    assert_eq!(played(&song)[2], (2_879, 1, 100));

    // Also at the very start of the song.
    song.grooves.get_mut(&id(300)).unwrap().steps[0].tick_offset = -480;
    song.clips.get_mut(&id(100)).unwrap().start = TimelinePos::Ticks(0);
    assert_eq!(played(&song)[0], (0, 240, 100));

    // The shift is in ticks, so the tempo applies to it.
    song.tempo_events.insert(
        id(500),
        TempoEvent {
            tick: 0,
            bpm_milli: 240_000,
            curve: AutomationCurve::Step,
            deleted: false,
        },
    );
    let (graph, _) = compile(&song);
    assert_eq!(graph.notes()[1].start_sample * 2, 300 * 25);
}
