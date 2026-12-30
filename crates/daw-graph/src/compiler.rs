//! Pure deterministic `SongState -> CompiledGraph` compiler:
//! - Strict DAG cycle breaking (zero HLC dependency)
//! - Exact Solo-in-Place (SIP) & Mute truth table
//! - Cross-field CRDT clamping (clips, fades in `u128`, same-tick automation dedup)
//! - Deterministic `MAX_*` truncations & `MAX_DELAY_INSTANCES`/`MAX_REVERB_INSTANCES` pool caps
//! - Mute/Solo-invariant 64-slot multi-tap PDC & `low_latency_armed_track`
//!
//! Frozen contracts: ADR 0001 §2.5.B, ADR 0003 §2.5, ADR 0004 §2.2–2.4, ADR 0006.

use crate::compiled::{
    AutomationTargetKind, BuiltinPluginKind, CompiledAutomationLane, CompiledAutomationPoint,
    CompiledClip, CompiledGraph, CompiledNote, CompiledPadSample, CompiledPdcSlot, CompiledPlugin,
    CompiledPluginParam, CompiledRoute, CompiledSidechain, CompiledTrack, IndexRange,
    MAX_AUTOMATION_LANES, MAX_PDC_SLOTS, MAX_TOTAL_COMPILED_PARAMS,
};
use crate::diagnostics::{CompileDiagnostic, EdgeId, PdcTapPoint};
use daw_model::drum_kit::MAX_PAD_SAMPLE_FRAMES;
use daw_model::limits::{
    MAX_AUTOMATION_POINTS, MAX_CLIP_GAIN_DB, MAX_CLIPS, MAX_DELAY_INSTANCES, MAX_DRUM_INSTANCES,
    MAX_LIMITER_INSTANCES, MAX_MIDI_FX_INSTANCES, MAX_MIDI_VALUE, MAX_MOD_INSTANCES, MAX_NOTES,
    MAX_NOTES_PER_CLIP, MAX_PAN, MAX_PARAMS_PER_PLUGIN, MAX_PLUGINS_PER_TRACK,
    MAX_REVERB_INSTANCES, MAX_ROUTE_GAIN_DB, MAX_ROUTES, MAX_SAMPLER_INSTANCES, MAX_SONG_SAMPLES,
    MAX_SONG_TICKS, MAX_SYNTH_INSTANCES, MAX_TAPE_INSTANCES, MAX_TEMPO_SEGMENTS, MAX_TIME_SIG_NUM,
    MAX_TOTAL_PDC_LATENCY_SAMPLES, MAX_TRACK_GAIN_DB, MAX_TRACKS, MIN_CLIP_GAIN_DB, MIN_PAN,
    MIN_ROUTE_GAIN_DB, MIN_TIME_SIG_NUM, MIN_TRACK_GAIN_DB, VALID_TIME_SIG_DENS,
};
use daw_model::plugins::{
    LIMITER_LATENCY_SAMPLES, URI_BUILTIN_ARP, URI_BUILTIN_CHORD, URI_BUILTIN_COMP,
    URI_BUILTIN_DELAY, URI_BUILTIN_DRIVE, URI_BUILTIN_DRUMS, URI_BUILTIN_EQ4, URI_BUILTIN_FILTER,
    URI_BUILTIN_GATE, URI_BUILTIN_LIMITER, URI_BUILTIN_MOD, URI_BUILTIN_NOTE_LENGTH,
    URI_BUILTIN_REVERB, URI_BUILTIN_SAMPLER, URI_BUILTIN_SCALE, URI_BUILTIN_SPECTRUM,
    URI_BUILTIN_SYNTH, URI_BUILTIN_TAPE, URI_BUILTIN_UTILITY, URI_BUILTIN_VELOCITY, drum_pad,
    takes_sidechain,
};
use daw_model::{
    AutomationCurve, AutomationTarget, ClipKind, ClipWindow, EntityId, Groove, PluginDescriptor,
    PluginInstance, Rank, Route, SongState, TempoMap, Tick, TimelinePos, Track, TrackKind,
    effective_groove, find_builtin, groove_clip_note,
};
use std::collections::BTreeMap;

/// Feature-gated test plugin URI for ADR 0006's `pdc_parallel_bus` golden fixture.
#[cfg(feature = "test-plugins")]
pub const URI_TEST_FIXED_LATENCY_64: &str = "daw://test/fixed_latency_64";

/// Compilation options that depend on local ephemeral session state (not persisted in CRDT).
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct CompileOptions {
    /// When set (Low-Latency Record Mode), plugins with `latency_samples > 0` along this
    /// track and its downstream main-output chain to Master are temporarily bypassed with
    /// `0` latency without mutating CRDT state (ADR 0003 §2.5.2).
    pub low_latency_armed_track: Option<EntityId>,
}

struct KeptTrack<'a> {
    id: EntityId,
    track: Option<&'a Track>,
    effective_kind: TrackKind,
    rank_order: u16,
    is_master: bool,
}

struct AcceptedRoute<'a> {
    id: EntityId,
    route: &'a Route,
    src_raw: usize,
    dst_raw: usize,
}

struct PendingPlugin<'a> {
    plugin_id: EntityId,
    slot_rank: &'a Rank,
    builtin_kind: BuiltinPluginKind,
    descriptor: Option<&'static PluginDescriptor>,
    bypass: bool,
    effective_bypass: bool,
    pool_slot: Option<u8>,
    latency_samples: u32,
    sidechain: CompiledSidechain,
}

/// The audible window of a MIDI clip.
struct MidiClip<'a> {
    topo_track: usize,
    window: ClipWindow,
    groove: Option<&'a Groove>,
    note_count: usize,
}

#[inline]
fn canonical_f32(v: f32) -> f32 {
    if v == 0.0 { 0.0 } else { v }
}

fn can_reach(adj: &[Vec<usize>], start: usize, target: usize) -> bool {
    if start == target {
        return true;
    }
    let mut visited = 0u64;
    let mut stack = [0usize; MAX_TRACKS];
    let mut sp = 0usize;
    visited |= 1u64 << start;
    stack[sp] = start;
    sp += 1;

    while sp > 0 {
        sp -= 1;
        let u = stack[sp];
        for &v in &adj[u] {
            if v == target {
                return true;
            }
            let bit = 1u64 << v;
            if (visited & bit) == 0 {
                visited |= bit;
                stack[sp] = v;
                sp += 1;
            }
        }
    }
    false
}

fn classify_plugin(uri: &str) -> (BuiltinPluginKind, Option<&'static PluginDescriptor>, u32) {
    match uri {
        URI_BUILTIN_EQ4 => {
            let desc = find_builtin(URI_BUILTIN_EQ4);
            let lat = desc.map_or(0, |d| d.latency_samples);
            (BuiltinPluginKind::Eq4, desc, lat)
        }
        URI_BUILTIN_COMP => {
            let desc = find_builtin(URI_BUILTIN_COMP);
            let lat = desc.map_or(0, |d| d.latency_samples);
            (BuiltinPluginKind::Comp, desc, lat)
        }
        URI_BUILTIN_DELAY => {
            let desc = find_builtin(URI_BUILTIN_DELAY);
            let lat = desc.map_or(0, |d| d.latency_samples);
            (BuiltinPluginKind::Delay, desc, lat)
        }
        URI_BUILTIN_REVERB => {
            let desc = find_builtin(URI_BUILTIN_REVERB);
            let lat = desc.map_or(0, |d| d.latency_samples);
            (BuiltinPluginKind::Reverb, desc, lat)
        }
        URI_BUILTIN_SAMPLER => (BuiltinPluginKind::Sampler, find_builtin(uri), 0),
        URI_BUILTIN_SYNTH => (BuiltinPluginKind::Synth, find_builtin(uri), 0),
        URI_BUILTIN_DRUMS => (BuiltinPluginKind::Drums, find_builtin(uri), 0),
        URI_BUILTIN_LIMITER => (
            BuiltinPluginKind::Limiter,
            find_builtin(uri),
            LIMITER_LATENCY_SAMPLES,
        ),
        URI_BUILTIN_GATE => (BuiltinPluginKind::Gate, find_builtin(uri), 0),
        URI_BUILTIN_DRIVE => (BuiltinPluginKind::Drive, find_builtin(uri), 0),
        URI_BUILTIN_MOD => (BuiltinPluginKind::Mod, find_builtin(uri), 0),
        URI_BUILTIN_UTILITY => (BuiltinPluginKind::Utility, find_builtin(uri), 0),
        URI_BUILTIN_FILTER => (BuiltinPluginKind::Filter, find_builtin(uri), 0),
        URI_BUILTIN_TAPE => (BuiltinPluginKind::Tape, find_builtin(uri), 0),
        URI_BUILTIN_SPECTRUM => (BuiltinPluginKind::Spectrum, find_builtin(uri), 0),
        URI_BUILTIN_ARP => (BuiltinPluginKind::Arp, find_builtin(uri), 0),
        URI_BUILTIN_CHORD => (BuiltinPluginKind::Chord, find_builtin(uri), 0),
        URI_BUILTIN_SCALE => (BuiltinPluginKind::Scale, find_builtin(uri), 0),
        URI_BUILTIN_VELOCITY => (BuiltinPluginKind::Velocity, find_builtin(uri), 0),
        URI_BUILTIN_NOTE_LENGTH => (BuiltinPluginKind::NoteLength, find_builtin(uri), 0),
        #[cfg(feature = "test-plugins")]
        URI_TEST_FIXED_LATENCY_64 => (BuiltinPluginKind::TestFixedLatency64, None, 64),
        _ => (BuiltinPluginKind::Unavailable, None, 0),
    }
}

/// Deterministically compiles `state` into pre-allocated `out` in-place (zero stack return).
///
/// Guarantees a strict topological DAG, deterministic SIP audibility, Mute/Solo-invariant
/// multi-tap PDC, cross-field CRDT clamping, and bounded pool/table limits with zero panics.
pub fn compile_into(
    state: &SongState,
    opts: CompileOptions,
    out: &mut CompiledGraph,
) -> Vec<CompileDiagnostic> {
    out.reset_in_place();
    let mut diagnostics: Vec<CompileDiagnostic> = Vec::new();

    // -------------------------------------------------------------------------
    // 1. TempoMap canonicalization & time signature metadata
    // -------------------------------------------------------------------------
    let tempo_map = TempoMap::from_events(&state.tempo_events);
    if tempo_map.was_truncated() {
        diagnostics.push(CompileDiagnostic::LimitExceeded("tempo_events"));
    }
    let segs = tempo_map.segments();
    let seg_count = segs.len().min(MAX_TEMPO_SEGMENTS);
    out.tempo_segments[..seg_count].copy_from_slice(&segs[..seg_count]);
    out.tempo_segment_len = seg_count as u16;

    out.time_sig_num = state
        .meta
        .time_sig_num
        .clamp(MIN_TIME_SIG_NUM, MAX_TIME_SIG_NUM);
    out.time_sig_den = if VALID_TIME_SIG_DENS.contains(&state.meta.time_sig_den) {
        state.meta.time_sig_den
    } else {
        4
    };

    // -------------------------------------------------------------------------
    // 2. Active tracks & MAX_TRACKS truncation (preserve master_track_id)
    // -------------------------------------------------------------------------
    let canonical_master_id = if state
        .tracks
        .get(&state.meta.master_track_id)
        .is_some_and(|t| !t.deleted)
    {
        state.meta.master_track_id
    } else if let Some((&id, _)) = state
        .tracks
        .iter()
        .find(|(_, t)| !t.deleted && t.kind == TrackKind::Master)
    {
        id
    } else {
        state.meta.master_track_id
    };

    let mut kept_ids: Vec<EntityId> = Vec::with_capacity(MAX_TRACKS);
    let mut non_master_active: Vec<EntityId> = Vec::new();
    let mut has_real_master = false;

    for (&id, track) in &state.tracks {
        if track.deleted {
            continue;
        }
        if id == canonical_master_id {
            has_real_master = true;
        } else {
            non_master_active.push(id);
        }
    }

    // Reserve 1 slot for Master; keep first MAX_TRACKS - 1 non-master active tracks by ascending EntityId.
    let max_non_master = MAX_TRACKS - 1;
    if non_master_active.len() > max_non_master {
        diagnostics.push(CompileDiagnostic::LimitExceeded("tracks"));
        non_master_active.truncate(max_non_master);
    }

    kept_ids.push(canonical_master_id);
    kept_ids.extend_from_slice(&non_master_active);
    // Sort kept_ids by ascending EntityId so raw indices 0..n are in canonical EntityId order.
    kept_ids.sort_unstable();

    let n = kept_ids.len();
    let mut id_to_raw: BTreeMap<EntityId, usize> = BTreeMap::new();
    let mut kept_tracks: Vec<KeptTrack<'_>> = Vec::with_capacity(n);

    for (raw_idx, &id) in kept_ids.iter().enumerate() {
        id_to_raw.insert(id, raw_idx);
        let is_master = id == canonical_master_id;
        let track_opt = if is_master && !has_real_master {
            None
        } else {
            state.tracks.get(&id)
        };
        let effective_kind = if is_master {
            TrackKind::Master
        } else {
            match track_opt.map(|t| t.kind).unwrap_or(TrackKind::Audio) {
                // Only canonical_master_id acts as Master; any corrupted duplicate Master degrades to Bus.
                TrackKind::Master => TrackKind::Bus,
                other => other,
            }
        };
        kept_tracks.push(KeptTrack {
            id,
            track: track_opt,
            effective_kind,
            rank_order: 0,
            is_master,
        });
    }

    // Compute deterministic rank_order by ascending (track.rank, track_id).
    let mut rank_indices: Vec<usize> = (0..n).collect();
    rank_indices.sort_by(|&a, &b| {
        let ra = kept_tracks[a].track.map(|t| t.rank.as_str()).unwrap_or("");
        let rb = kept_tracks[b].track.map(|t| t.rank.as_str()).unwrap_or("");
        ra.cmp(rb)
            .then_with(|| kept_tracks[a].id.cmp(&kept_tracks[b].id))
    });
    for (order, &raw_idx) in rank_indices.iter().enumerate() {
        kept_tracks[raw_idx].rank_order = order as u16;
    }

    let master_raw_idx = *id_to_raw
        .get(&canonical_master_id)
        .expect("canonical master is always kept");

    // -------------------------------------------------------------------------
    // 3. Strict DAG cycle breaking (main outputs first, then send routes)
    // -------------------------------------------------------------------------
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); n];
    let mut main_output_raw: Vec<Option<usize>> = vec![None; n];

    // 3a. Track.output_track_id in ascending src_track_id order (kept_tracks is sorted by EntityId).
    for (u, kt) in kept_tracks.iter().enumerate() {
        let Some(track) = kt.track else {
            continue;
        };
        let Some(dst_id) = track.output_track_id else {
            continue;
        };
        if kt.is_master {
            diagnostics.push(CompileDiagnostic::InvalidRouteTarget(EdgeId::TrackOutput(
                kt.id,
            )));
            continue;
        }
        let Some(&v) = id_to_raw.get(&dst_id) else {
            diagnostics.push(CompileDiagnostic::InvalidRouteTarget(EdgeId::TrackOutput(
                kt.id,
            )));
            continue;
        };
        if !matches!(
            kept_tracks[v].effective_kind,
            TrackKind::Bus | TrackKind::Master
        ) {
            diagnostics.push(CompileDiagnostic::InvalidRouteTarget(EdgeId::TrackOutput(
                kt.id,
            )));
            continue;
        }
        if can_reach(&adj, v, u) {
            diagnostics.push(CompileDiagnostic::CycleSuppressed(EdgeId::TrackOutput(
                kt.id,
            )));
            continue;
        }
        main_output_raw[u] = Some(v);
        adj[u].push(v);
    }

    // 3b. Active Routes in ascending route.id order (capped at MAX_ROUTES active records).
    let mut accepted_routes: Vec<AcceptedRoute<'_>> = Vec::new();
    let mut active_route_count = 0usize;

    for (&route_id, route) in &state.routes {
        if route.deleted {
            continue;
        }
        if active_route_count >= MAX_ROUTES {
            diagnostics.push(CompileDiagnostic::LimitExceeded("routes"));
            break;
        }
        active_route_count += 1;

        let Some(&u) = id_to_raw.get(&route.src_track_id) else {
            diagnostics.push(CompileDiagnostic::InvalidRouteTarget(EdgeId::SendRoute(
                route_id,
            )));
            continue;
        };
        if u == master_raw_idx {
            diagnostics.push(CompileDiagnostic::InvalidRouteTarget(EdgeId::SendRoute(
                route_id,
            )));
            continue;
        }
        let Some(&v) = id_to_raw.get(&route.dst_track_id) else {
            diagnostics.push(CompileDiagnostic::InvalidRouteTarget(EdgeId::SendRoute(
                route_id,
            )));
            continue;
        };
        if !matches!(
            kept_tracks[v].effective_kind,
            TrackKind::Bus | TrackKind::Master
        ) {
            diagnostics.push(CompileDiagnostic::InvalidRouteTarget(EdgeId::SendRoute(
                route_id,
            )));
            continue;
        }
        if can_reach(&adj, v, u) {
            diagnostics.push(CompileDiagnostic::CycleSuppressed(EdgeId::SendRoute(
                route_id,
            )));
            continue;
        }
        adj[u].push(v);
        accepted_routes.push(AcceptedRoute {
            id: route_id,
            route,
            src_raw: u,
            dst_raw: v,
        });
    }

    // 3c. Sidechains in ascending plugin.id order, last so that they never cost an audible route.
    let mut plugins_by_raw: Vec<Vec<(EntityId, &PluginInstance)>> = vec![Vec::new(); n];
    for (&plugin_id, plugin) in &state.plugins {
        if let Some(&raw_u) = id_to_raw.get(&plugin.track_id)
            && !plugin.deleted
        {
            plugins_by_raw[raw_u].push((plugin_id, plugin));
        }
    }
    let mut sidechain_requests: Vec<(EntityId, EntityId, usize)> = Vec::new();
    for (raw_u, list) in plugins_by_raw.iter_mut().enumerate() {
        list.sort_by(|(id_a, a), (id_b, b)| {
            a.slot_rank.cmp(&b.slot_rank).then_with(|| id_a.cmp(id_b))
        });
        for &(plugin_id, plugin) in list.iter().take(MAX_PLUGINS_PER_TRACK) {
            if let Some(source_id) = plugin.sidechain_track_id
                && !plugin.bypass
                && takes_sidechain(&plugin.plugin_uri)
            {
                sidechain_requests.push((plugin_id, source_id, raw_u));
            }
        }
    }
    sidechain_requests.sort_unstable();
    let mut sidechain_sources: BTreeMap<EntityId, usize> = BTreeMap::new();
    for (plugin_id, source_id, v) in sidechain_requests {
        let edge = EdgeId::Sidechain(plugin_id);
        let Some(&u) = id_to_raw.get(&source_id) else {
            diagnostics.push(CompileDiagnostic::InvalidRouteTarget(edge));
            continue;
        };
        // The master comes after everything, even after a track with no output.
        if u == master_raw_idx || can_reach(&adj, v, u) {
            diagnostics.push(CompileDiagnostic::CycleSuppressed(edge));
            continue;
        }
        adj[u].push(v);
        sidechain_sources.insert(plugin_id, u);
    }

    // -------------------------------------------------------------------------
    // 4. Deterministic Topological Sort (leaves -> buses -> Master)
    // -------------------------------------------------------------------------
    let mut in_degree = vec![0usize; n];
    for edges in &adj {
        for &v in edges {
            in_degree[v] += 1;
        }
    }

    let mut visited = vec![false; n];
    let mut topo_raw: Vec<usize> = Vec::with_capacity(n);
    for _ in 0..n {
        let mut best: Option<usize> = None;
        for u in 0..n {
            if visited[u] || in_degree[u] != 0 {
                continue;
            }
            best = match best {
                None => Some(u),
                Some(b) => {
                    let key_u = (
                        kept_tracks[u].is_master,
                        kept_tracks[u].rank_order,
                        kept_tracks[u].id,
                    );
                    let key_b = (
                        kept_tracks[b].is_master,
                        kept_tracks[b].rank_order,
                        kept_tracks[b].id,
                    );
                    if key_u < key_b { Some(u) } else { Some(b) }
                }
            };
        }
        let u = best.expect("accepted routing graph is strictly acyclic");
        visited[u] = true;
        topo_raw.push(u);
        for &v in &adj[u] {
            in_degree[v] -= 1;
        }
    }

    let mut raw_to_topo = vec![0usize; n];
    for (topo_idx, &raw_idx) in topo_raw.iter().enumerate() {
        raw_to_topo[raw_idx] = topo_idx;
    }
    let master_topo_idx = raw_to_topo[master_raw_idx];

    // Map main outputs and accepted routes into topological indices.
    let mut main_output_topo: Vec<Option<usize>> = vec![None; n];
    for (topo_u, &raw_u) in topo_raw.iter().enumerate() {
        main_output_topo[topo_u] = main_output_raw[raw_u].map(|raw_v| raw_to_topo[raw_v]);
    }

    // -------------------------------------------------------------------------
    // 5. Solo-in-Place (SIP) & Mute Truth Table (ADR 0001 §2.5.B.2)
    // -------------------------------------------------------------------------
    let master_muted = kept_tracks[master_raw_idx].track.is_none_or(|t| t.mute);

    let mut audible = vec![false; n];
    if !master_muted {
        let mut soloed = vec![false; n];
        let mut any_solo = false;
        for (topo_u, &raw_u) in topo_raw.iter().enumerate() {
            if topo_u == master_topo_idx {
                // Master.solo is ignored.
                continue;
            }
            if kept_tracks[raw_u].track.is_some_and(|t| t.solo) {
                soloed[topo_u] = true;
                any_solo = true;
            }
        }

        if !any_solo {
            for (topo_u, &raw_u) in topo_raw.iter().enumerate() {
                audible[topo_u] = kept_tracks[raw_u].track.is_some_and(|t| !t.mute);
            }
        } else {
            // Active SIP edges: accepted main outputs + accepted non-muted sends.
            let mut sip_out: Vec<Vec<usize>> = vec![Vec::new(); n];
            for (topo_u, &dst_opt) in main_output_topo.iter().enumerate() {
                if let Some(topo_v) = dst_opt {
                    sip_out[topo_u].push(topo_v);
                }
            }
            for ar in &accepted_routes {
                if !ar.route.mute {
                    let u = raw_to_topo[ar.src_raw];
                    let v = raw_to_topo[ar.dst_raw];
                    sip_out[u].push(v);
                }
            }

            // Descendants of soloed tracks (forward in topological order).
            let mut is_descendant = vec![false; n];
            for u in 0..n {
                if soloed[u] || is_descendant[u] {
                    for &v in &sip_out[u] {
                        is_descendant[v] = true;
                    }
                }
            }

            // Ancestors routing into a soloed bus (backward in reverse topological order).
            let mut is_ancestor = vec![false; n];
            for u in (0..n).rev() {
                for &v in &sip_out[u] {
                    if soloed[v] || is_ancestor[v] {
                        is_ancestor[u] = true;
                    }
                }
            }

            for (topo_u, &raw_u) in topo_raw.iter().enumerate() {
                let muted = kept_tracks[raw_u].track.is_none_or(|t| t.mute);
                if soloed[topo_u] {
                    // Solo overrides mute on the soloed track itself.
                    audible[topo_u] = true;
                } else if is_ancestor[topo_u] || is_descendant[topo_u] {
                    audible[topo_u] = !muted;
                } else {
                    audible[topo_u] = false;
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // 6. Plugins per track, URI resolution, instrument selection & DSP pool caps
    // -------------------------------------------------------------------------
    let mut pending_plugins_by_topo: Vec<Vec<PendingPlugin<'_>>> =
        (0..n).map(|_| Vec::new()).collect();
    for (topo_u, &raw_u) in topo_raw.iter().enumerate() {
        let mut list = plugins_by_raw[raw_u].as_slice();
        if list.len() > MAX_PLUGINS_PER_TRACK {
            diagnostics.push(CompileDiagnostic::LimitExceeded("plugins_per_track"));
            list = &list[..MAX_PLUGINS_PER_TRACK];
        }
        // The first active instrument of a MIDI track plays; any other is bypassed.
        let is_midi = kept_tracks[topo_raw[topo_u]].effective_kind == TrackKind::Midi;
        let mut needs_instrument = is_midi;
        let has_instrument = is_midi
            && list
                .iter()
                .any(|(_, p)| !p.bypass && classify_plugin(&p.plugin_uri).0.is_instrument());
        for &(plugin_id, plugin) in list {
            let (builtin_kind, descriptor, latency_samples) = classify_plugin(&plugin.plugin_uri);
            let effective_bypass = if builtin_kind == BuiltinPluginKind::Unavailable {
                diagnostics.push(CompileDiagnostic::UnavailablePlugin {
                    plugin_id,
                    plugin_uri: plugin.plugin_uri.clone(),
                });
                true
            } else if builtin_kind.is_instrument() && !plugin.bypass {
                let unused = !std::mem::take(&mut needs_instrument);
                if unused {
                    diagnostics.push(CompileDiagnostic::UnusedInstrument(plugin_id));
                }
                unused
            } else if builtin_kind.is_midi_effect() && !plugin.bypass {
                // Notes pass the MIDI effects before the instrument (PRD 0019 §2.1).
                let misplaced = !is_midi || (has_instrument && !needs_instrument);
                if misplaced {
                    diagnostics.push(CompileDiagnostic::UnusedMidiEffect(plugin_id));
                }
                misplaced || !has_instrument
            } else {
                plugin.bypass
            };
            pending_plugins_by_topo[topo_u].push(PendingPlugin {
                plugin_id,
                slot_rank: &plugin.slot_rank,
                builtin_kind,
                descriptor,
                bypass: plugin.bypass,
                effective_bypass,
                pool_slot: None,
                latency_samples,
                sidechain: sidechain_sources
                    .get(&plugin_id)
                    .map(|&src_raw| CompiledSidechain {
                        src_track_idx: Some(raw_to_topo[src_raw] as u16),
                        pre_fader: plugin.sidechain_pre_fader,
                        src_muted: kept_tracks[src_raw].track.is_none_or(|t| t.mute),
                        ..CompiledSidechain::default()
                    })
                    .unwrap_or_default(),
            });
        }
    }

    // Allocate the `MAX_*_INSTANCES` DSP pools deterministically
    // in ascending (track.rank, track.id, slot_rank, plugin.id), invariant to mute/solo.
    let mut pool_candidates: Vec<(u16, EntityId, &Rank, EntityId, usize, usize)> = Vec::new();
    for (topo_u, list) in pending_plugins_by_topo.iter().enumerate() {
        let kt = &kept_tracks[topo_raw[topo_u]];
        for (slot_i, p) in list.iter().enumerate() {
            if !p.effective_bypass
                && matches!(
                    p.builtin_kind,
                    BuiltinPluginKind::Delay
                        | BuiltinPluginKind::Reverb
                        | BuiltinPluginKind::Synth
                        | BuiltinPluginKind::Drums
                        | BuiltinPluginKind::Limiter
                        | BuiltinPluginKind::Mod
                        | BuiltinPluginKind::Sampler
                        | BuiltinPluginKind::Tape
                        | BuiltinPluginKind::Arp
                        | BuiltinPluginKind::Chord
                        | BuiltinPluginKind::Scale
                        | BuiltinPluginKind::Velocity
                        | BuiltinPluginKind::NoteLength
                )
            {
                pool_candidates.push((
                    kt.rank_order,
                    kt.id,
                    p.slot_rank,
                    p.plugin_id,
                    topo_u,
                    slot_i,
                ));
            }
        }
    }
    pool_candidates.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(b.2))
            .then_with(|| a.3.cmp(&b.3))
    });

    let mut next_delay_slot = 0u8;
    let mut next_reverb_slot = 0u8;
    let mut next_synth_slot = 0u8;
    let mut next_drum_slot = 0u8;
    let mut next_limiter_slot = 0u8;
    let mut next_mod_slot = 0u8;
    let mut next_sampler_slot = 0u8;
    let mut next_tape_slot = 0u8;
    let mut next_midi_fx_slot = 0u8;
    for (_, _, _, plugin_id, topo_u, slot_i) in pool_candidates {
        let p = &mut pending_plugins_by_topo[topo_u][slot_i];
        let (next_slot, max) = match p.builtin_kind {
            BuiltinPluginKind::Delay => (&mut next_delay_slot, MAX_DELAY_INSTANCES),
            BuiltinPluginKind::Reverb => (&mut next_reverb_slot, MAX_REVERB_INSTANCES),
            BuiltinPluginKind::Synth => (&mut next_synth_slot, MAX_SYNTH_INSTANCES),
            BuiltinPluginKind::Drums => (&mut next_drum_slot, MAX_DRUM_INSTANCES),
            BuiltinPluginKind::Limiter => (&mut next_limiter_slot, MAX_LIMITER_INSTANCES),
            BuiltinPluginKind::Mod => (&mut next_mod_slot, MAX_MOD_INSTANCES),
            BuiltinPluginKind::Sampler => (&mut next_sampler_slot, MAX_SAMPLER_INSTANCES),
            BuiltinPluginKind::Tape => (&mut next_tape_slot, MAX_TAPE_INSTANCES),
            BuiltinPluginKind::Arp
            | BuiltinPluginKind::Chord
            | BuiltinPluginKind::Scale
            | BuiltinPluginKind::Velocity
            | BuiltinPluginKind::NoteLength => (&mut next_midi_fx_slot, MAX_MIDI_FX_INSTANCES),
            _ => continue,
        };
        if usize::from(*next_slot) < max {
            p.pool_slot = Some(*next_slot);
            *next_slot += 1;
        } else {
            p.effective_bypass = true;
            diagnostics.push(CompileDiagnostic::DspPoolExhausted(plugin_id));
        }
    }

    // -------------------------------------------------------------------------
    // 7. Low-Latency Record Mode & Mute/Solo-Invariant Multi-Tap 64-Slot PDC
    // -------------------------------------------------------------------------
    let mut in_low_latency_chain = vec![false; n];
    if let Some(armed_id) = opts.low_latency_armed_track
        && let Some(&armed_raw) = id_to_raw.get(&armed_id)
    {
        let mut cur = Some(raw_to_topo[armed_raw]);
        while let Some(u) = cur {
            in_low_latency_chain[u] = true;
            cur = main_output_topo[u];
        }
    }

    for (topo_u, list) in pending_plugins_by_topo.iter_mut().enumerate() {
        if in_low_latency_chain[topo_u] {
            for p in list.iter_mut() {
                if !p.effective_bypass && p.latency_samples > 0 {
                    p.effective_bypass = true;
                    p.latency_samples = 0;
                }
            }
        }
    }

    // Collect incoming accepted edges per destination (both main outputs and sends,
    // regardless of mute/solo).
    let mut incoming_edges: Vec<Vec<usize>> = vec![Vec::new(); n];
    for (u, &dst_opt) in main_output_topo.iter().enumerate() {
        if let Some(v) = dst_opt {
            incoming_edges[v].push(u);
        }
    }
    for ar in &accepted_routes {
        let u = raw_to_topo[ar.src_raw];
        let v = raw_to_topo[ar.dst_raw];
        incoming_edges[v].push(u);
    }

    let mut incoming_max_latency = vec![0u32; n];
    let mut cumulative_latency = vec![0u32; n];
    let mut pdc_limit_reported = false;
    let mut pdc_slot_len = 0usize;

    for u in 0..n {
        let in_max = incoming_edges[u]
            .iter()
            .map(|&src| cumulative_latency[src])
            .max()
            .unwrap_or(0);
        incoming_max_latency[u] = in_max;

        // Latency at the input of each plugin. A key and its plugin's input meet at the later one.
        let mut raw_cum = in_max;
        for p in &mut pending_plugins_by_topo[u] {
            if p.effective_bypass {
                continue;
            }
            if let Some(src) = p.sidechain.src_track_idx {
                let key_latency = cumulative_latency[usize::from(src)];
                let input_wait = key_latency.saturating_sub(raw_cum);
                // An armed track stays direct, even if its key is then late.
                if input_wait > 0 && !in_low_latency_chain[u] {
                    // These slots go first, as the latency of the track counts on them.
                    if pdc_slot_len < MAX_PDC_SLOTS {
                        out.pdc_slots[pdc_slot_len] = CompiledPdcSlot {
                            track_id: p.plugin_id,
                            max_delay_samples: input_wait,
                            tap_point: PdcTapPoint::PluginInput,
                        };
                        p.sidechain.input_pdc_slot = Some(pdc_slot_len as u16);
                        p.sidechain.input_pdc_delay = input_wait;
                        pdc_slot_len += 1;
                        raw_cum = key_latency;
                    } else {
                        diagnostics.push(CompileDiagnostic::PdcPoolExhausted(
                            p.plugin_id,
                            PdcTapPoint::PluginInput,
                        ));
                    }
                }
                p.sidechain.key_pdc_delay = raw_cum
                    .saturating_sub(key_latency)
                    .min(MAX_TOTAL_PDC_LATENCY_SAMPLES);
            }
            raw_cum = raw_cum.saturating_add(p.latency_samples);
        }

        if raw_cum > MAX_TOTAL_PDC_LATENCY_SAMPLES {
            if !pdc_limit_reported {
                diagnostics.push(CompileDiagnostic::LimitExceeded("pdc_latency"));
                pdc_limit_reported = true;
            }
            cumulative_latency[u] = MAX_TOTAL_PDC_LATENCY_SAMPLES;
        } else {
            cumulative_latency[u] = raw_cum;
        }
    }

    let pdc_master_latency = cumulative_latency[master_topo_idx];

    // Compute required outgoing delays per track tap (PreFader vs PostFader).
    let mut max_pre_fader_delay = vec![0u32; n];
    let mut max_post_fader_delay = vec![0u32; n];
    let mut main_output_delay = vec![0u32; n];

    for u in 0..n {
        if let Some(v) = main_output_topo[u] {
            let d = incoming_max_latency[v]
                .saturating_sub(cumulative_latency[u])
                .min(MAX_TOTAL_PDC_LATENCY_SAMPLES);
            main_output_delay[u] = d;
            if d > max_post_fader_delay[u] {
                max_post_fader_delay[u] = d;
            }
        }
    }

    let mut route_delays: Vec<u32> = Vec::with_capacity(accepted_routes.len());
    for ar in &accepted_routes {
        let u = raw_to_topo[ar.src_raw];
        let v = raw_to_topo[ar.dst_raw];
        let d = incoming_max_latency[v]
            .saturating_sub(cumulative_latency[u])
            .min(MAX_TOTAL_PDC_LATENCY_SAMPLES);
        route_delays.push(d);
        if ar.route.pre_fader {
            if d > max_pre_fader_delay[u] {
                max_pre_fader_delay[u] = d;
            }
        } else if d > max_post_fader_delay[u] {
            max_post_fader_delay[u] = d;
        }
    }

    // Every key is taken before the fader: the engine applies the fader for a post-fader one.
    for sc in pending_plugins_by_topo
        .iter()
        .flatten()
        .map(|p| p.sidechain)
    {
        if let Some(src) = sc.src_track_idx {
            let max = &mut max_pre_fader_delay[usize::from(src)];
            *max = (*max).max(sc.key_pdc_delay);
        }
    }

    // Allocate 64-slot multi-tap PDC pool deterministically in ascending (track.rank, track.id, tap_point).
    let mut pdc_candidates: Vec<(u16, EntityId, PdcTapPoint, usize, u32)> = Vec::new();
    for (topo_u, &raw_u) in topo_raw.iter().enumerate() {
        let kt = &kept_tracks[raw_u];
        if max_pre_fader_delay[topo_u] > 0 {
            pdc_candidates.push((
                kt.rank_order,
                kt.id,
                PdcTapPoint::PreFader,
                topo_u,
                max_pre_fader_delay[topo_u],
            ));
        }
        if max_post_fader_delay[topo_u] > 0 {
            pdc_candidates.push((
                kt.rank_order,
                kt.id,
                PdcTapPoint::PostFader,
                topo_u,
                max_post_fader_delay[topo_u],
            ));
        }
    }
    pdc_candidates.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
    });

    let mut pre_fader_pdc_slot: Vec<Option<u16>> = vec![None; n];
    let mut post_fader_pdc_slot: Vec<Option<u16>> = vec![None; n];

    for (_, track_id, tap_point, topo_u, max_delay) in pdc_candidates {
        if pdc_slot_len < MAX_PDC_SLOTS {
            let slot_idx = pdc_slot_len as u16;
            out.pdc_slots[pdc_slot_len] = CompiledPdcSlot {
                track_id,
                max_delay_samples: max_delay,
                tap_point,
            };
            pdc_slot_len += 1;
            match tap_point {
                PdcTapPoint::PreFader => pre_fader_pdc_slot[topo_u] = Some(slot_idx),
                PdcTapPoint::PostFader => post_fader_pdc_slot[topo_u] = Some(slot_idx),
                PdcTapPoint::PluginInput => {}
            }
        } else {
            diagnostics.push(CompileDiagnostic::PdcPoolExhausted(track_id, tap_point));
        }
    }
    out.pdc_slot_len = pdc_slot_len as u16;

    // A muted or unsoloed track still has to play for the detectors that listen to it.
    let mut plays_key = vec![false; n];
    for sc in pending_plugins_by_topo
        .iter_mut()
        .flatten()
        .map(|p| &mut p.sidechain)
    {
        if let Some(src) = sc.src_track_idx.map(usize::from) {
            plays_key[src] |= sc.pre_fader || !sc.src_muted;
            if sc.key_pdc_delay > 0 {
                sc.key_pdc_slot = pre_fader_pdc_slot[src];
                if sc.key_pdc_slot.is_none() {
                    sc.key_pdc_delay = 0;
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // 8. Emit Plugins + Resolved Plugin Params into CompiledGraph
    // -------------------------------------------------------------------------
    let mut plugin_id_to_compiled: BTreeMap<EntityId, usize> = BTreeMap::new();
    let mut track_plugin_ranges = vec![IndexRange::EMPTY; n];
    let mut track_midi_fx_masks = vec![0u8; n];
    let mut plugin_cursor = 0usize;
    let mut param_cursor = 0usize;
    let mut global_params_truncated = false;
    let mut pad_sample_len = 0usize;

    for (topo_u, list) in pending_plugins_by_topo.iter().enumerate() {
        let p_start = plugin_cursor;
        for p in list {
            // Merge built-in defaults (if any) with explicit state.plugin_params (clamped),
            // preserving ascending param_id order and enforcing MAX_PARAMS_PER_PLUGIN.
            let mut merged_params: BTreeMap<u32, f32> = BTreeMap::new();
            if let Some(desc) = p.descriptor {
                for pd in desc.params.iter() {
                    merged_params.insert(pd.param_id, canonical_f32(pd.default));
                }
            }
            for (&(_, param_id), &val) in state
                .plugin_params
                .range((p.plugin_id, 0)..=(p.plugin_id, u32::MAX))
            {
                let clamped = if let Some(desc) = p.descriptor
                    && let Some(pd) = desc.param_by_id(param_id)
                {
                    val.get().clamp(pd.min, pd.max)
                } else {
                    val.get()
                };
                merged_params.insert(param_id, canonical_f32(clamped));
            }

            let pp_start = param_cursor;

            for (per_plugin_count, (param_id, value)) in merged_params.into_iter().enumerate() {
                if per_plugin_count >= MAX_PARAMS_PER_PLUGIN {
                    diagnostics.push(CompileDiagnostic::LimitExceeded("params_per_plugin"));
                    break;
                }
                if param_cursor >= MAX_TOTAL_COMPILED_PARAMS {
                    if !global_params_truncated {
                        diagnostics.push(CompileDiagnostic::LimitExceeded("plugin_params"));
                        global_params_truncated = true;
                    }
                    break;
                }
                out.plugin_params[param_cursor] = CompiledPluginParam { param_id, value };
                param_cursor += 1;
            }

            let compiled_idx = plugin_cursor;
            plugin_id_to_compiled.insert(p.plugin_id, compiled_idx);
            out.plugins[compiled_idx] = CompiledPlugin {
                plugin_id: p.plugin_id,
                param_range: IndexRange::new(pp_start as u32, (param_cursor - pp_start) as u32),
                latency_samples: p.latency_samples,
                pool_slot: p.pool_slot,
                builtin_kind: p.builtin_kind,
                bypass: p.bypass,
                effective_bypass: p.effective_bypass,
                sidechain: p.sidechain,
            };
            plugin_cursor += 1;

            // At most `MAX_DRUM_INSTANCES` drum machines play, so their samples always fit.
            if p.builtin_kind != BuiltinPluginKind::Drums || p.effective_bypass {
                continue;
            }
            for (&(_, pad), hash) in state
                .pad_samples
                .range((p.plugin_id, 0)..(p.plugin_id, drum_pad::COUNT as u32))
            {
                let Some(asset) = state.audio_assets.get(hash).filter(|a| {
                    (1..=MAX_PAD_SAMPLE_FRAMES).contains(&a.total_samples)
                        && matches!(a.channels, 1 | 2)
                }) else {
                    diagnostics.push(CompileDiagnostic::InvalidPadSample(p.plugin_id, pad));
                    continue;
                };
                out.pad_samples[pad_sample_len] = CompiledPadSample {
                    asset_hash: *hash,
                    frames: asset.total_samples as u32,
                    plugin_idx: compiled_idx as u16,
                    pad: pad as u8,
                    channels: asset.channels,
                };
                pad_sample_len += 1;
            }
        }
        // An instrument without a slot plays no notes, so there is nothing to change then.
        if let Some(instrument) = list
            .iter()
            .position(|p| p.builtin_kind.is_instrument() && !p.effective_bypass)
        {
            for (i, p) in list[..instrument].iter().enumerate() {
                if p.builtin_kind.is_midi_effect() && !p.effective_bypass {
                    track_midi_fx_masks[topo_u] |= 1 << i;
                }
            }
        }
        track_plugin_ranges[topo_u] =
            IndexRange::new(p_start as u32, (plugin_cursor - p_start) as u32);
    }
    out.plugin_len = plugin_cursor as u32;
    out.plugin_param_len = param_cursor as u32;
    out.pad_sample_len = pad_sample_len as u32;

    // -------------------------------------------------------------------------
    // 9. Emit Routes grouped by source track
    // -------------------------------------------------------------------------
    let mut routes_by_src: Vec<Vec<(usize, &AcceptedRoute<'_>)>> = vec![Vec::new(); n];
    for (idx, ar) in accepted_routes.iter().enumerate() {
        let src_topo = raw_to_topo[ar.src_raw];
        routes_by_src[src_topo].push((idx, ar));
    }

    let mut route_id_to_compiled: BTreeMap<EntityId, usize> = BTreeMap::new();
    let mut track_send_ranges = vec![IndexRange::EMPTY; n];
    let mut route_cursor = 0usize;

    for (topo_u, list) in routes_by_src.iter().enumerate() {
        let r_start = route_cursor;
        for &(orig_idx, ar) in list {
            let dst_topo = raw_to_topo[ar.dst_raw];
            let req_delay = route_delays[orig_idx];
            let tap_slot = if ar.route.pre_fader {
                pre_fader_pdc_slot[topo_u]
            } else {
                post_fader_pdc_slot[topo_u]
            };
            let (pdc_slot, pdc_delay) = if req_delay > 0 {
                match tap_slot {
                    Some(slot) => (Some(slot), req_delay),
                    None => (None, 0),
                }
            } else {
                (None, 0)
            };

            let compiled_idx = route_cursor;
            route_id_to_compiled.insert(ar.id, compiled_idx);
            out.routes[compiled_idx] = CompiledRoute {
                route_id: ar.id,
                gain_db: canonical_f32(
                    ar.route
                        .gain_db
                        .get()
                        .clamp(MIN_ROUTE_GAIN_DB, MAX_ROUTE_GAIN_DB),
                ),
                pdc_delay,
                pdc_slot,
                src_track_idx: topo_u as u16,
                dst_track_idx: dst_topo as u16,
                pre_fader: ar.route.pre_fader,
                audible: !ar.route.mute && audible[topo_u],
            };
            route_cursor += 1;
        }
        track_send_ranges[topo_u] =
            IndexRange::new(r_start as u32, (route_cursor - r_start) as u32);
    }
    out.route_len = route_cursor as u32;

    // -------------------------------------------------------------------------
    // 10. Resolve Clips, Cross-Field CRDT Clamping & Voice Priority Rank
    // -------------------------------------------------------------------------
    let mut compiled_clips: Vec<CompiledClip> = Vec::new();
    let mut midi_clips: BTreeMap<EntityId, MidiClip<'_>> = BTreeMap::new();
    let mut active_clip_count = 0usize;

    for (&clip_id, clip) in &state.clips {
        if clip.deleted {
            continue;
        }
        if active_clip_count >= MAX_CLIPS {
            diagnostics.push(CompileDiagnostic::LimitExceeded("clips"));
            break;
        }
        active_clip_count += 1;

        if clip.mute {
            continue;
        }

        let Some(&raw_u) = id_to_raw.get(&clip.track_id) else {
            continue;
        };
        let clip_track_kind = match clip.kind {
            ClipKind::Audio { .. } => TrackKind::Audio,
            ClipKind::Midi { .. } => TrackKind::Midi,
        };
        if kept_tracks[raw_u].effective_kind != clip_track_kind {
            continue;
        }
        let topo_u = raw_to_topo[raw_u];

        match &clip.kind {
            ClipKind::Audio {
                asset_hash,
                asset_offset_samples,
                length_samples,
                gain_db,
                fade_in_samples,
                fade_out_samples,
            } => {
                // Step 1: Asset bounds & length_samples == 0.
                let Some(asset) = state.audio_assets.get(asset_hash) else {
                    diagnostics.push(CompileDiagnostic::ClipOutOfAssetBounds(clip_id));
                    continue;
                };
                if *length_samples == 0
                    || asset.total_samples == 0
                    || (asset.channels != 1 && asset.channels != 2)
                    || *asset_offset_samples >= asset.total_samples
                {
                    diagnostics.push(CompileDiagnostic::ClipOutOfAssetBounds(clip_id));
                    continue;
                }
                let effective_len =
                    (*length_samples).min(asset.total_samples - *asset_offset_samples);

                // Step 2: Timeline bounds.
                let start_sample = match clip.start {
                    TimelinePos::Ticks(tick) => match tempo_map.tick_to_sample(tick) {
                        Ok(s) => s,
                        Err(_) => {
                            diagnostics.push(CompileDiagnostic::ClipPastSongEnd(clip_id));
                            continue;
                        }
                    },
                    TimelinePos::Samples(s) => s,
                };
                if start_sample >= MAX_SONG_SAMPLES {
                    diagnostics.push(CompileDiagnostic::ClipPastSongEnd(clip_id));
                    continue;
                }
                let end_sample = start_sample
                    .saturating_add(effective_len)
                    .min(MAX_SONG_SAMPLES);
                let clamped_len = end_sample - start_sample;
                if clamped_len == 0 {
                    continue;
                }

                // Step 3: Fade clamping against clamped_len using u128 proportional scaling.
                let fade_sum = u64::from(*fade_in_samples) + u64::from(*fade_out_samples);
                let (eff_in, eff_out) = if fade_sum > clamped_len {
                    diagnostics.push(CompileDiagnostic::FadeClamped(clip_id));
                    let eff_out = ((u128::from(*fade_out_samples) * u128::from(clamped_len))
                        / u128::from(fade_sum)) as u32;
                    let eff_in = (clamped_len as u32).saturating_sub(eff_out);
                    (eff_in, eff_out)
                } else {
                    (*fade_in_samples, *fade_out_samples)
                };

                compiled_clips.push(CompiledClip {
                    clip_id,
                    asset_hash: *asset_hash,
                    start_sample,
                    end_sample,
                    asset_offset_samples: *asset_offset_samples,
                    gain_db: canonical_f32(gain_db.get().clamp(MIN_CLIP_GAIN_DB, MAX_CLIP_GAIN_DB)),
                    fade_in_samples: eff_in,
                    fade_out_samples: eff_out,
                    voice_priority_rank: 0,
                    track_idx: topo_u as u16,
                    channels: asset.channels,
                });
            }
            ClipKind::Midi {
                length_ticks,
                offset_ticks,
            } => {
                // Validation asks for ticks, but two edits can still combine into samples.
                let start_tick = match clip.start {
                    TimelinePos::Ticks(tick) => tick,
                    TimelinePos::Samples(s) => tempo_map.sample_to_tick(s),
                };
                if start_tick >= MAX_SONG_TICKS {
                    diagnostics.push(CompileDiagnostic::ClipPastSongEnd(clip_id));
                    continue;
                }
                midi_clips.insert(
                    clip_id,
                    MidiClip {
                        topo_track: topo_u,
                        window: ClipWindow {
                            start_tick,
                            offset_ticks: *offset_ticks,
                            length_ticks: *length_ticks,
                        },
                        groove: kept_tracks[topo_raw[topo_u]]
                            .track
                            .and_then(|track| effective_groove(state, track)),
                        note_count: 0,
                    },
                );
            }
        }
    }

    // Assign voice_priority_rank in ascending (track.rank, track.id, clip.start_sample, clip.id).
    let mut prio_order: Vec<usize> = (0..compiled_clips.len()).collect();
    prio_order.sort_by(|&a, &b| {
        let ca = &compiled_clips[a];
        let cb = &compiled_clips[b];
        let ta = &kept_tracks[topo_raw[ca.track_idx as usize]];
        let tb = &kept_tracks[topo_raw[cb.track_idx as usize]];
        ta.rank_order
            .cmp(&tb.rank_order)
            .then_with(|| ta.id.cmp(&tb.id))
            .then_with(|| ca.start_sample.cmp(&cb.start_sample))
            .then_with(|| ca.clip_id.cmp(&cb.clip_id))
    });
    for (rank, &clip_vec_idx) in prio_order.iter().enumerate() {
        compiled_clips[clip_vec_idx].voice_priority_rank = rank as u32;
    }

    // Group clips by compiled track_idx and sort within each track by (start_sample, clip_id).
    compiled_clips.sort_by(|a, b| {
        a.track_idx
            .cmp(&b.track_idx)
            .then_with(|| a.start_sample.cmp(&b.start_sample))
            .then_with(|| a.clip_id.cmp(&b.clip_id))
    });

    let mut track_clip_ranges = vec![IndexRange::EMPTY; n];
    let mut clip_cursor = 0usize;
    while clip_cursor < compiled_clips.len() {
        let t_idx = compiled_clips[clip_cursor].track_idx as usize;
        let start = clip_cursor;
        while clip_cursor < compiled_clips.len()
            && compiled_clips[clip_cursor].track_idx as usize == t_idx
        {
            out.clips[clip_cursor] = compiled_clips[clip_cursor];
            clip_cursor += 1;
        }
        track_clip_ranges[t_idx] = IndexRange::new(start as u32, (clip_cursor - start) as u32);
    }
    out.clip_len = compiled_clips.len() as u32;

    // -------------------------------------------------------------------------
    // 10b. Notes: window, groove, tempo & limits (ADR 0009 §2.1, §2.3; PRD 0020 §2.3)
    // -------------------------------------------------------------------------
    let has_instrument: Vec<bool> = pending_plugins_by_topo
        .iter()
        .map(|list| {
            list.iter()
                .any(|p| p.builtin_kind.is_instrument() && !p.effective_bypass)
        })
        .collect();
    let mut missing_instrument = vec![false; n];
    // The entity ID breaks ties, so the order never depends on insertion.
    let mut compiled_notes: Vec<(CompiledNote, EntityId)> = Vec::new();
    let mut active_note_count = 0usize;
    let mut clip_notes_truncated = false;

    for (&note_id, note) in &state.notes {
        if note.deleted {
            continue;
        }
        let Some(clip) = midi_clips.get_mut(&note.clip_id) else {
            continue;
        };
        if active_note_count >= MAX_NOTES {
            diagnostics.push(CompileDiagnostic::LimitExceeded("notes"));
            break;
        }
        if clip.note_count >= MAX_NOTES_PER_CLIP {
            if !clip_notes_truncated {
                diagnostics.push(CompileDiagnostic::LimitExceeded("notes_per_clip"));
                clip_notes_truncated = true;
            }
            continue;
        }
        active_note_count += 1;
        clip.note_count += 1;

        let window = clip.window;
        // A note that starts outside the window is silent, even if it reaches into it.
        let Some(into_clip) = u64::from(note.start_tick).checked_sub(window.offset_ticks) else {
            continue;
        };
        if into_clip >= window.length_ticks {
            continue;
        }
        if !has_instrument[clip.topo_track] {
            missing_instrument[clip.topo_track] = true;
            continue;
        }
        // Muting removes the notes, so the engine releases those that sound (ADR 0009 §2.3).
        if !audible[clip.topo_track] && !plays_key[clip.topo_track] {
            continue;
        }
        let (content_tick, velocity) = clip
            .groove
            .and_then(|groove| {
                groove_clip_note(groove, state.meta.groove_amount_bp, note_id, note, window)
            })
            .unwrap_or((note.start_tick, note.velocity));
        let into_clip = u64::from(content_tick).saturating_sub(window.offset_ticks);
        let end_in_clip = into_clip
            .saturating_add(u64::from(note.length_ticks))
            .min(window.length_ticks);
        let start_tick = window.start_tick.saturating_add(into_clip);
        let end_tick = window
            .start_tick
            .saturating_add(end_in_clip)
            .min(MAX_SONG_TICKS);
        let (Ok(start), Ok(end)) = (
            tempo_map.tick_to_sample(start_tick),
            tempo_map.tick_to_sample(end_tick),
        ) else {
            continue;
        };
        let end = end.min(MAX_SONG_SAMPLES);
        if start >= end {
            continue;
        }
        compiled_notes.push((
            CompiledNote {
                start_sample: start as u32,
                length_samples: (end - start) as u32,
                track_idx: clip.topo_track as u8,
                pitch: note.pitch.min(MAX_MIDI_VALUE),
                velocity: velocity.clamp(1, MAX_MIDI_VALUE),
            },
            note_id,
        ));
    }
    for (topo_u, _) in missing_instrument.iter().enumerate().filter(|(_, m)| **m) {
        diagnostics.push(CompileDiagnostic::MissingInstrument(
            kept_tracks[topo_raw[topo_u]].id,
        ));
    }
    compiled_notes
        .sort_unstable_by_key(|(note, id)| (note.start_sample, note.track_idx, note.pitch, *id));
    for (slot, (note, _)) in out.notes.iter_mut().zip(&compiled_notes) {
        *slot = *note;
    }
    out.note_len = compiled_notes.len() as u32;

    // -------------------------------------------------------------------------
    // 11. Emit CompiledTracks in topological order
    // -------------------------------------------------------------------------
    for (topo_u, &raw_u) in topo_raw.iter().enumerate() {
        let kt = &kept_tracks[raw_u];
        let (gain_db, pan) = match kt.track {
            Some(t) => (
                canonical_f32(t.gain_db.get().clamp(MIN_TRACK_GAIN_DB, MAX_TRACK_GAIN_DB)),
                canonical_f32(t.pan.get().clamp(MIN_PAN, MAX_PAN)),
            ),
            None => (0.0, 0.0),
        };

        let req_out_delay = main_output_delay[topo_u];
        let (output_pdc_slot, output_pdc_delay) = if req_out_delay > 0 {
            match post_fader_pdc_slot[topo_u] {
                Some(slot) => (Some(slot), req_out_delay),
                None => (None, 0),
            }
        } else {
            (None, 0)
        };

        out.tracks[topo_u] = CompiledTrack {
            track_id: kt.id,
            clip_range: track_clip_ranges[topo_u],
            plugin_range: track_plugin_ranges[topo_u],
            send_range: track_send_ranges[topo_u],
            gain_db,
            pan,
            output_pdc_delay,
            cumulative_latency_samples: cumulative_latency[topo_u],
            output_track_idx: main_output_topo[topo_u].map(|v| v as u16),
            output_pdc_slot,
            post_fader_pdc_slot: post_fader_pdc_slot[topo_u],
            pre_fader_pdc_slot: pre_fader_pdc_slot[topo_u],
            rank_order: kt.rank_order,
            kind: kt.effective_kind,
            audible: audible[topo_u],
            midi_fx_mask: track_midi_fx_masks[topo_u],
        };
    }
    out.track_len = n as u16;
    out.master_track_idx = master_topo_idx as u16;
    out.pdc_master_latency = pdc_master_latency;

    // -------------------------------------------------------------------------
    // 12. Resolve Automation Lanes & Points (same-tick dedup + domain clamp)
    // -------------------------------------------------------------------------
    // Map: AutomationTarget -> (resolved_kind, entity_id, param_id, target_idx, points_by_tick)
    type LaneBucket = (
        AutomationTargetKind,
        EntityId,
        u32,
        u16,
        BTreeMap<Tick, (EntityId, u64, f32, AutomationCurve)>,
    );
    let mut lanes: BTreeMap<AutomationTarget, LaneBucket> = BTreeMap::new();
    let mut active_auto_count = 0usize;

    for (&point_id, point) in &state.automation_points {
        if point.deleted {
            continue;
        }
        if active_auto_count >= MAX_AUTOMATION_POINTS {
            diagnostics.push(CompileDiagnostic::LimitExceeded("automation_points"));
            break;
        }
        active_auto_count += 1;

        if point.tick > MAX_SONG_TICKS {
            continue;
        }
        let Ok(sample_frame) = tempo_map.tick_to_sample(point.tick) else {
            continue;
        };

        let resolved = match point.target {
            AutomationTarget::TrackGain(track_id) => id_to_raw.get(&track_id).map(|&raw| {
                let topo = raw_to_topo[raw] as u16;
                let clamped = point
                    .value
                    .get()
                    .clamp(MIN_TRACK_GAIN_DB, MAX_TRACK_GAIN_DB);
                (
                    AutomationTargetKind::TrackGain,
                    track_id,
                    0u32,
                    topo,
                    canonical_f32(clamped),
                )
            }),
            AutomationTarget::TrackPan(track_id) => id_to_raw.get(&track_id).map(|&raw| {
                let topo = raw_to_topo[raw] as u16;
                let clamped = point.value.get().clamp(MIN_PAN, MAX_PAN);
                (
                    AutomationTargetKind::TrackPan,
                    track_id,
                    0u32,
                    topo,
                    canonical_f32(clamped),
                )
            }),
            AutomationTarget::RouteGain(route_id) => {
                route_id_to_compiled.get(&route_id).map(|&route_idx| {
                    let clamped = point
                        .value
                        .get()
                        .clamp(MIN_ROUTE_GAIN_DB, MAX_ROUTE_GAIN_DB);
                    (
                        AutomationTargetKind::RouteGain,
                        route_id,
                        0u32,
                        route_idx as u16,
                        canonical_f32(clamped),
                    )
                })
            }
            AutomationTarget::PluginParam {
                plugin_id,
                param_id,
            } => plugin_id_to_compiled.get(&plugin_id).map(|&plugin_idx| {
                let clamped = state
                    .plugins
                    .get(&plugin_id)
                    .and_then(|pi| find_builtin(&pi.plugin_uri))
                    .and_then(|desc| desc.param_by_id(param_id))
                    .map_or(point.value.get(), |pd| {
                        point.value.get().clamp(pd.min, pd.max)
                    });
                (
                    AutomationTargetKind::PluginParam,
                    plugin_id,
                    param_id,
                    plugin_idx as u16,
                    canonical_f32(clamped),
                )
            }),
        };

        let Some((kind, entity_id, param_id, target_idx, clamped_val)) = resolved else {
            continue;
        };

        let bucket = lanes
            .entry(point.target)
            .or_insert_with(|| (kind, entity_id, param_id, target_idx, BTreeMap::new()));

        // Same-tick duplicate: keep highest EntityId.
        match bucket.4.get(&point.tick) {
            Some(&(existing_id, _, _, _)) if existing_id >= point_id => {}
            _ => {
                bucket.4.insert(
                    point.tick,
                    (point_id, sample_frame, clamped_val, point.curve),
                );
            }
        }
    }

    let mut lane_cursor = 0usize;
    let mut pt_cursor = 0usize;

    for (_, (kind, entity_id, param_id, target_idx, pts)) in lanes {
        if lane_cursor >= MAX_AUTOMATION_LANES {
            diagnostics.push(CompileDiagnostic::LimitExceeded("automation_lanes"));
            break;
        }
        let pt_start = pt_cursor;
        for (_, (_, sample_frame, value, curve)) in pts {
            // Bounded by MAX_AUTOMATION_POINTS because active_auto_count <= MAX_AUTOMATION_POINTS.
            out.automation_points[pt_cursor] = CompiledAutomationPoint {
                sample_frame,
                value,
                curve,
            };
            pt_cursor += 1;
        }
        out.automation_lanes[lane_cursor] = CompiledAutomationLane {
            entity_id,
            point_range: IndexRange::new(pt_start as u32, (pt_cursor - pt_start) as u32),
            param_id,
            target_idx,
            kind,
        };
        lane_cursor += 1;
    }
    out.automation_lane_len = lane_cursor as u32;
    out.automation_point_len = pt_cursor as u32;

    diagnostics
}
