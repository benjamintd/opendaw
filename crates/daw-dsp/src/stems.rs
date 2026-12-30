//! Deterministic multi-stem export planning and forced-audible track snapshot helpers
//! (PRD 0011 §3.2 & §3.5).
//!
//! Shared by `daw-cli` (`daw render --stems`), `daw-wasm/export`, and `daw-dsp` tests.

use daw_graph::{AutomationTargetKind, BuiltinPluginKind, CompiledGraph};
use daw_model::limits::MAX_TRACKS;
use daw_model::plugins::tape_params;
use daw_model::{EntityId, SongState, TrackKind};

/// One non-Master track planned for multi-stem export.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlannedStem {
    pub track_id: EntityId,
    /// 1-based position in display order among live non-Master tracks.
    pub track_number: usize,
    /// Relative path inside the stems directory / ZIP root:
    /// `"01-drums.wav"` for Master-feeding stems, or `"inside-buses/03-lead-vocal.wav"`.
    pub relative_path: String,
    /// `true` when this track's main output feeds Master directly (top-level stem).
    pub top_level: bool,
}

/// Complete multi-stem export plan for a compiled graph over `[start_sample, end_sample)`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StemPlan {
    /// Archive / root folder base name, e.g. `"light-rock-demo-108bpm-stems"` or `"my-song-stems"`.
    pub archive_name: String,
    /// Non-Master stems in display order (`track_number` ascending).
    pub stems: Vec<PlannedStem>,
    /// `true` if any active audible track has an audible send route straight to Master.
    pub sends_to_master: bool,
}

/// Sanitizes a song or track title into a clean ASCII filename slug (`[a-z0-9-]`, max 48 chars).
/// Matches `sanitizeExportSlug` in `web/src/audio/export/exportJob.ts` identically.
pub fn sanitize_export_slug(raw: &str, fallback: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        let c = ch.to_ascii_lowercase();
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
            prev_dash = false;
        } else if !out.is_empty() && !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.len() > 48 {
        out.truncate(48);
        while out.ends_with('-') {
            out.pop();
        }
    }
    if out.is_empty() {
        fallback.to_string()
    } else {
        out
    }
}

/// Formats `bpm_milli` cleanly (e.g. `108_000` -> `"108"`, `108_500` -> `"108.5"`).
pub fn format_bpm_milli(bpm_milli: u32) -> String {
    let whole = bpm_milli / 1000;
    let frac = bpm_milli % 1000;
    if frac == 0 {
        return whole.to_string();
    }
    let mut s = format!("{whole}.{frac:03}");
    while s.ends_with('0') {
        s.pop();
    }
    s
}

/// Returns a temporary `SongState` snapshot forcing `target_track_id` audible
/// (clearing `solo` across all tracks and clearing `mute` on the target track and Master)
/// so exporting a muted `Selected track` renders its audio predictably (PRD 0011 §3.2).
pub fn force_track_audible(state: &SongState, target_track_id: EntityId) -> SongState {
    let mut snapshot = state.clone();
    let master_id = snapshot.meta.master_track_id;
    for (&id, track) in &mut snapshot.tracks {
        track.solo = false;
        if id == target_track_id || id == master_id || track.kind == TrackKind::Master {
            track.mute = false;
        }
    }
    snapshot
}

fn canonical_master_id(state: &SongState) -> EntityId {
    if state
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
    }
}

/// Returns `true` if `track_idx` has an active (non-bypassed) Tape plugin whose `noise_pct`
/// and `mix_pct` can both be non-zero (either statically or via automation).
fn track_has_tape_hiss(graph: &CompiledGraph, track_idx: usize) -> bool {
    let trk = &graph.tracks[track_idx];
    for p_idx in trk.plugin_range.as_range() {
        let plugin = &graph.plugins[p_idx];
        if plugin.builtin_kind != BuiltinPluginKind::Tape || plugin.effective_bypass {
            continue;
        }
        let mut noise_pct = 0.0f32;
        let mut mix_pct = 100.0f32;
        for pp in graph.plugin_params_for(plugin) {
            if pp.param_id == tape_params::NOISE_PCT {
                noise_pct = pp.value;
            } else if pp.param_id == tape_params::MIX_PCT {
                mix_pct = pp.value;
            }
        }
        let mut has_noise = noise_pct > 0.0;
        let mut has_mix = mix_pct > 0.0;
        for lane in graph.automation_lanes() {
            if lane.kind == AutomationTargetKind::PluginParam
                && usize::from(lane.target_idx) == p_idx
            {
                if lane.param_id == tape_params::NOISE_PCT
                    && graph.lane_points(lane).iter().any(|pt| pt.value > 0.0)
                {
                    has_noise = true;
                } else if lane.param_id == tape_params::MIX_PCT
                    && graph.lane_points(lane).iter().any(|pt| pt.value > 0.0)
                {
                    has_mix = true;
                }
            }
        }
        if has_noise && has_mix {
            return true;
        }
    }
    false
}

/// Computes the canonical multi-stem export plan for `(state, graph)` over `[start_sample, end_sample)`
/// (PRD 0011 §3.5).
pub fn plan_stems(
    state: &SongState,
    graph: &CompiledGraph,
    start_sample: u64,
    end_sample: u64,
) -> StemPlan {
    let song_slug = sanitize_export_slug(&state.meta.title, "mix");
    let segs = graph.tempo_segments();
    let constant_bpm_milli = match segs.first() {
        None => Some(daw_model::limits::DEFAULT_BPM_MILLI),
        Some(first) if segs.iter().all(|s| s.bpm_milli == first.bpm_milli) => Some(first.bpm_milli),
        Some(_) => None,
    };
    let archive_name = match constant_bpm_milli {
        Some(bpm_milli) => format!("{song_slug}-{}bpm-stems", format_bpm_milli(bpm_milli)),
        None => format!("{song_slug}-stems"),
    };

    let n = graph.track_len as usize;
    if n == 0 || end_sample <= start_sample {
        return StemPlan {
            archive_name,
            stems: Vec::new(),
            sends_to_master: false,
        };
    }

    let master_idx = (graph.master_track_idx as usize).min(n - 1);
    if !graph.tracks[master_idx].audible {
        return StemPlan {
            archive_name,
            stems: Vec::new(),
            sends_to_master: false,
        };
    }

    // 1. Backward reachability to Master through audible tracks and audible routes.
    let mut reaches_master = [false; MAX_TRACKS];
    reaches_master[master_idx] = true;
    for u in (0..n).rev() {
        if u == master_idx {
            continue;
        }
        let trk = &graph.tracks[u];
        if !trk.audible {
            continue;
        }
        let mut reaches = trk
            .output_track_idx
            .is_some_and(|dst| reaches_master[usize::from(dst)]);
        if !reaches {
            for r in graph.track_routes(trk) {
                if r.audible && reaches_master[usize::from(r.dst_track_idx)] {
                    reaches = true;
                    break;
                }
            }
        }
        reaches_master[u] = reaches;
    }

    // 2. Forward activity propagation in strict topological order (leaves -> buses -> Master).
    let mut has_own_sound = [false; MAX_TRACKS];
    for u in 0..n {
        if u == master_idx {
            continue;
        }
        let trk = &graph.tracks[u];
        if !trk.audible {
            continue;
        }
        let own = match trk.kind {
            TrackKind::Audio => graph
                .track_clips(trk)
                .iter()
                .any(|c| c.start_sample < end_sample && c.end_sample > start_sample),
            TrackKind::Midi => {
                graph.track_instrument(trk).is_some()
                    && graph.notes().iter().any(|note| {
                        usize::from(note.track_idx) == u
                            && u64::from(note.start_sample) >= start_sample
                            && u64::from(note.start_sample) < end_sample
                    })
            }
            TrackKind::Bus | TrackKind::Master => false,
        };
        has_own_sound[u] = own || track_has_tape_hiss(graph, u);
    }

    let mut fed_by_active = [false; MAX_TRACKS];
    let mut active = [false; MAX_TRACKS];
    let mut sends_to_master = false;

    for u in 0..n {
        if u == master_idx {
            continue;
        }
        let trk = &graph.tracks[u];
        if !trk.audible {
            continue;
        }
        let is_active = has_own_sound[u] || fed_by_active[u];
        active[u] = is_active;
        if !is_active {
            continue;
        }
        if let Some(dst) = trk.output_track_idx {
            let dst = usize::from(dst);
            if dst != master_idx {
                fed_by_active[dst] = true;
            }
        }
        for r in graph.track_routes(trk) {
            if !r.audible {
                continue;
            }
            let dst = usize::from(r.dst_track_idx);
            if dst == master_idx {
                sends_to_master = true;
            } else {
                fed_by_active[dst] = true;
            }
        }
    }

    // 3. Assign 1-based screen numbers by display order: live non-Master tracks sorted by (rank, id).
    let master_id = canonical_master_id(state);
    let mut screen_tracks: Vec<(EntityId, &str, &str)> = state
        .tracks
        .iter()
        .filter(|&(&id, t)| !t.deleted && id != master_id && t.kind != TrackKind::Master)
        .map(|(&id, t)| (id, t.rank.as_str(), t.name.as_str()))
        .collect();
    screen_tracks.sort_by(|a, b| a.1.cmp(b.1).then_with(|| a.0.cmp(&b.0)));

    let mut stems = Vec::new();
    for (idx, (track_id, _, name)) in screen_tracks.into_iter().enumerate() {
        let Some(u) = graph.find_track_idx(track_id) else {
            continue;
        };
        if u == master_idx || !active[u] || !reaches_master[u] {
            continue;
        }
        let trk = &graph.tracks[u];
        let track_number = idx + 1;
        let slug = sanitize_export_slug(name, "track");
        let top_level = trk.output_track_idx == Some(master_idx as u16);
        let relative_path = if top_level {
            format!("{track_number:02}-{slug}.wav")
        } else {
            format!("inside-buses/{track_number:02}-{slug}.wav")
        };
        stems.push(PlannedStem {
            track_id,
            track_number,
            relative_path,
            top_level,
        });
    }

    StemPlan {
        archive_name,
        stems,
        sends_to_master,
    }
}
