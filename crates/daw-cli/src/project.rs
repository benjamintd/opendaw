//! Lossless deterministic `SongState` to TOML projection (ADR 0005 §2.2).

use crate::groove;
use daw_model::drum_kit::{DRUM_PADS, FIRST_PAD_PARAM, pad_setting};
use daw_model::plugins::URI_BUILTIN_DRUMS;
use daw_model::{
    AssetHash, AutomationCurve, AutomationPoint, AutomationTarget, Clip, ClipKind, EntityId,
    FiniteF32, GrooveMode, Note, ParamDescriptor, ParamUnit, PluginInstance, SongState, TempoMap, TimelinePos,
    Track, TrackKind, find_builtin,
};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

/// Workspace files by relative `/`-separated path.
pub type Files = BTreeMap<String, String>;

pub const SONG_FILE: &str = "song.toml";
pub const MASTER_FILE: &str = "tracks/master.toml";

/// Track that owns an automation target, if the target exists.
pub fn target_track(state: &SongState, target: &AutomationTarget) -> Option<EntityId> {
    match target {
        AutomationTarget::TrackGain(id) | AutomationTarget::TrackPan(id) => Some(*id),
        AutomationTarget::PluginParam { plugin_id, .. } => {
            state.plugins.get(plugin_id).map(|p| p.track_id)
        }
        AutomationTarget::RouteGain(id) => state.routes.get(id).map(|r| r.src_track_id),
    }
}

/// The part of `state` the workspace represents: active entities whose owners are active.
/// Everything else (tombstones, orphans) is never projected and so never tombstoned.
pub fn view(state: &SongState) -> SongState {
    let mut v = state.clone();
    v.audio_assets.clear();
    v.tempo_events.retain(|_, e| !e.deleted);
    v.markers.retain(|_, m| !m.deleted);
    v.grooves.retain(|_, g| !g.deleted);
    v.tracks.retain(|_, t| !t.deleted);
    let tracks = &v.tracks;
    v.clips
        .retain(|_, c| !c.deleted && tracks.contains_key(&c.track_id));
    v.plugins
        .retain(|_, p| !p.deleted && tracks.contains_key(&p.track_id));
    v.routes
        .retain(|_, r| !r.deleted && tracks.contains_key(&r.src_track_id));
    let clips = &v.clips;
    v.notes.retain(|_, n| {
        !n.deleted
            && clips
                .get(&n.clip_id)
                .is_some_and(|c| matches!(c.kind, ClipKind::Midi { .. }))
    });
    let plugins = &v.plugins;
    v.plugin_params
        .retain(|(id, _), _| plugins.contains_key(id));
    v.pad_samples.retain(|(id, _), _| plugins.contains_key(id));
    let (tracks, plugins, routes) = (&v.tracks, &v.plugins, &v.routes);
    v.automation_points.retain(|_, a| {
        !a.deleted
            && match &a.target {
                AutomationTarget::TrackGain(id) | AutomationTarget::TrackPan(id) => {
                    tracks.contains_key(id)
                }
                AutomationTarget::PluginParam { plugin_id, .. } => plugins.contains_key(plugin_id),
                AutomationTarget::RouteGain(id) => routes.contains_key(id),
            }
    });
    v
}

/// Assets that the clips and drum pads of a [`view`] play.
pub fn used_assets(view: &SongState) -> BTreeSet<AssetHash> {
    let clips = view.clips.values().filter_map(|c| match &c.kind {
        ClipKind::Audio { asset_hash, .. } => Some(*asset_hash),
        ClipKind::Midi { .. } => None,
    });
    clips.chain(view.pad_samples.values().copied()).collect()
}

/// TOML basic string; every control character is escaped, so it is also safe in a comment.
pub fn toml_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if c.is_control() => {
                let _ = write!(out, "\\u{:04X}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Shortest TOML float that reads back (through `f64`) as exactly the same `f32`.
pub fn toml_f32(v: FiniteF32) -> String {
    let v = v.get();
    let mut s = v.to_string();
    if s.parse::<f64>().map(|d| d as f32) != Ok(v) {
        s = f64::from(v).to_string();
    }
    if !s.contains('.') {
        s.push_str(".0");
    }
    s
}

pub fn unit_label(unit: ParamUnit) -> &'static str {
    match unit {
        ParamUnit::Db => "dB",
        ParamUnit::Hz => "Hz",
        ParamUnit::Ms => "ms",
        ParamUnit::Percent => "%",
        ParamUnit::Ratio => "ratio",
        ParamUnit::Linear => "linear",
        ParamUnit::Bool => "bool",
        ParamUnit::Enum => "enum",
    }
}

/// The label of a choice, or the number.
fn param_value(param: &ParamDescriptor, value: FiniteF32) -> String {
    match param.enum_label(value.get()) {
        Some(label) => toml_string(label),
        None => toml_f32(value),
    }
}

/// Canonical TOML key for a parameter of the plugin at `uri`.
pub fn param_key(uri: &str, param_id: u32) -> String {
    match find_builtin(uri).and_then(|d| d.param_by_id(param_id)) {
        Some(p) => p.key.to_string(),
        None => format!("param_{param_id}"),
    }
}

pub fn kind_name(kind: TrackKind) -> &'static str {
    match kind {
        TrackKind::Audio => "audio",
        TrackKind::Bus => "bus",
        TrackKind::Master => "master",
        TrackKind::Midi => "midi",
    }
}

fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        let c = c.to_ascii_lowercase();
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    let out = out.trim_end_matches('-');
    if out.is_empty() { "track" } else { out }.to_string()
}

/// Unique file stem per track. A slug + tail collision falls back to the full id.
fn stems(v: &SongState) -> BTreeMap<EntityId, String> {
    let mut used: BTreeSet<String> = BTreeSet::from(["master".to_string()]);
    let mut out = BTreeMap::new();
    for (&id, track) in &v.tracks {
        if id == v.meta.master_track_id {
            out.insert(id, "master".to_string());
            continue;
        }
        let hex = id.to_string().replace('-', "");
        let slug = slug(&track.name);
        let mut stem = format!("{slug}-{}", &hex[24..]);
        if !used.insert(stem.clone()) {
            stem = format!("{slug}-{hex}");
            used.insert(stem.clone());
        }
        out.insert(id, stem);
    }
    out
}

fn track_ref(out: &mut String, key: &str, id: EntityId, v: &SongState) {
    let _ = write!(out, "{key} = \"{id}\"");
    let _ = match v.tracks.get(&id) {
        Some(t) => writeln!(out, " # {}", toml_string(&t.name)),
        None => writeln!(out, " # missing track"),
    };
}

fn song_file(v: &SongState) -> String {
    let mut o = String::new();
    let m = &v.meta;
    let _ = writeln!(o, "title = {}", toml_string(&m.title));
    let _ = writeln!(o, "sample_rate_hz = {}", m.sample_rate_hz);
    let _ = writeln!(o, "ppq = {}", m.ppq);
    let _ = writeln!(o, "time_sig_num = {}", m.time_sig_num);
    let _ = writeln!(o, "time_sig_den = {}", m.time_sig_den);
    let _ = writeln!(o, "master_track_id = \"{}\"", m.master_track_id);
    let default = m
        .default_groove_id
        .map_or("\"none\"".to_string(), |id| groove::reference(id, &v.grooves));
    let amount = groove::percent(m.groove_amount_bp.into());
    let _ = writeln!(o, "\n[groove]\ndefault = {default}\namount_pct = {amount}");
    for (id, g) in &v.grooves {
        let _ = writeln!(o, "\n[[grooves]]\nid = \"{id}\"");
        let _ = writeln!(o, "name = {}", toml_string(&g.name));
        let _ = writeln!(o, "base = \"{}\"", groove::base_name(g.base_ticks));
        for (key, bp) in [
            ("quantize_pct", g.quantize_bp.into()),
            ("timing_pct", g.timing_bp.into()),
            ("random_pct", g.random_bp.into()),
            ("velocity_pct", i32::from(g.velocity_bp)),
        ] {
            let _ = writeln!(o, "{key} = {}", groove::percent(bp));
        }
        let _ = writeln!(o, "steps = {}", groove::steps_toml(&g.steps));
    }
    let mut events: Vec<_> = v.tempo_events.iter().collect();
    events.sort_by_key(|(id, e)| (e.tick, **id));
    for (id, e) in events {
        let _ = writeln!(o, "\n[[tempo_events]]\nid = \"{id}\"");
        let _ = writeln!(o, "tick = {}\nbpm_milli = {}", e.tick, e.bpm_milli);
        let _ = writeln!(o, "curve = \"{}\"", curve_name(e.curve));
    }
    let mut markers: Vec<_> = v.markers.iter().collect();
    markers.sort_by_key(|(id, m)| (m.tick, **id));
    for (id, m) in markers {
        let _ = writeln!(o, "\n[[markers]]\nid = \"{id}\"");
        let _ = writeln!(o, "tick = {}", m.tick);
        let _ = writeln!(o, "name = {}", toml_string(&m.name));
        let _ = writeln!(o, "color_rgb = \"#{:06x}\"", m.color_rgb);
    }
    o
}

/// Notes of each clip, in playing order.
type NotesByClip<'a> = BTreeMap<EntityId, Vec<(EntityId, &'a Note)>>;

fn notes_by_clip(v: &SongState) -> NotesByClip<'_> {
    let mut out = NotesByClip::new();
    for (&id, note) in &v.notes {
        out.entry(note.clip_id).or_default().push((id, note));
    }
    for notes in out.values_mut() {
        notes.sort_by_key(|(id, n)| (n.start_tick, n.pitch, *id));
    }
    out
}

fn clip_block(o: &mut String, id: EntityId, clip: &Clip, notes: &NotesByClip<'_>) {
    let _ = writeln!(o, "\n[[clips]]\nid = \"{id}\"");
    let _ = writeln!(o, "name = {}", toml_string(&clip.name));
    let _ = match clip.start {
        TimelinePos::Ticks(t) => writeln!(o, "start_ticks = {t}"),
        TimelinePos::Samples(s) => writeln!(o, "start_samples = {s}"),
    };
    let _ = writeln!(o, "mute = {}", clip.mute);
    match &clip.kind {
        ClipKind::Audio {
            asset_hash,
            asset_offset_samples,
            length_samples,
            gain_db,
            fade_in_samples,
            fade_out_samples,
        } => {
            let _ = writeln!(o, "asset_hash = \"{asset_hash}\"");
            let _ = writeln!(o, "asset_offset_samples = {asset_offset_samples}");
            let _ = writeln!(o, "length_samples = {length_samples}");
            let _ = writeln!(o, "gain_db = {}", toml_f32(*gain_db));
            let _ = writeln!(o, "fade_in_samples = {fade_in_samples}");
            let _ = writeln!(o, "fade_out_samples = {fade_out_samples}");
        }
        ClipKind::Midi {
            length_ticks,
            offset_ticks,
        } => {
            let _ = writeln!(o, "length_ticks = {length_ticks}");
            let _ = writeln!(o, "offset_ticks = {offset_ticks}");
            let _ = writeln!(o, "notes = [");
            for (note_id, n) in notes.get(&id).into_iter().flatten() {
                let _ = writeln!(
                    o,
                    "  {{ start_tick = {}, length_ticks = {}, pitch = {}, velocity = {}, id = \"{note_id}\" }},",
                    n.start_tick, n.length_ticks, n.pitch, n.velocity
                );
            }
            let _ = writeln!(o, "]");
        }
    }
}

fn plugin_block(o: &mut String, id: EntityId, plugin: &PluginInstance, v: &SongState) {
    let uri = &plugin.plugin_uri;
    let _ = writeln!(o, "\n[[plugins]]\nid = \"{id}\"");
    let _ = writeln!(o, "plugin_uri = {}", toml_string(uri));
    let _ = writeln!(o, "bypass = {}", plugin.bypass);
    if let Some(source) = plugin.sidechain_track_id {
        track_ref(o, "sidechain", source, v);
    }
    if plugin.sidechain_track_id.is_some() || plugin.sidechain_pre_fader {
        let tap = if plugin.sidechain_pre_fader {
            "pre"
        } else {
            "post"
        };
        let _ = writeln!(o, "sidechain_tap = \"{tap}\"");
    }
    let set: Vec<(u32, FiniteF32)> = v
        .plugin_params
        .range((id, 0)..=(id, u32::MAX))
        .map(|(&(_, param_id), &value)| (param_id, value))
        .collect();
    let known = find_builtin(uri);
    let is_pad = |p: &ParamDescriptor| uri == URI_BUILTIN_DRUMS && p.param_id >= FIRST_PAD_PARAM;
    if set.is_empty() && known.is_none() {
        return;
    }
    let _ = writeln!(o, "\n[plugins.params]");
    for p in known.iter().flat_map(|d| d.params.iter()) {
        if let Some((_, value)) = set.iter().find(|(param_id, _)| *param_id == p.param_id) {
            let _ = writeln!(o, "{} = {}", p.key, param_value(p, *value));
        } else if !is_pad(p) {
            default_line(o, &p.key, p);
        }
    }
    // One line for each setting of a pad, not for each of the 16 pads.
    if let Some(first) = known.filter(|_| uri == URI_BUILTIN_DRUMS) {
        let _ = writeln!(o, "# <pad> is one of {}", pad_keys());
        for p in (0..pad_setting::COUNT).filter_map(|s| first.param_by_id(FIRST_PAD_PARAM + s)) {
            let setting = p.key.strip_prefix(DRUM_PADS[0].key).unwrap_or(&p.key);
            default_line(o, &format!("<pad>{setting}"), p);
        }
    }
    for (param_id, value) in set {
        if known.is_none_or(|d| d.param_by_id(param_id).is_none()) {
            let _ = writeln!(o, "param_{param_id} = {}", toml_f32(value));
        }
    }
    let mut pads = v
        .pad_samples
        .range((id, 0)..=(id, u32::MAX))
        .filter_map(|(&(_, pad), hash)| Some((DRUM_PADS.get(pad as usize)?.key, hash)))
        .peekable();
    if pads.peek().is_some() {
        let _ = writeln!(o, "\n[plugins.pad_samples]");
    }
    for (key, hash) in pads {
        let _ = writeln!(o, "{key} = \"{hash}\"");
    }
}

/// The keys of all drum pads, for messages.
pub fn pad_keys() -> String {
    DRUM_PADS.map(|p| p.key).join(", ")
}

fn default_line(o: &mut String, key: &str, p: &ParamDescriptor) {
    let default = param_value(p, FiniteF32::new(p.default).unwrap_or_default());
    let unit = if p.unit == ParamUnit::Enum {
        p.enum_labels.join(" | ")
    } else {
        unit_label(p.unit).to_string()
    };
    let _ = writeln!(o, "# {key} = {default}  # default ({unit})");
}

fn track_file(
    id: EntityId,
    track: &Track,
    v: &SongState,
    tempo: &TempoMap,
    notes: &NotesByClip<'_>,
) -> String {
    let mut o = String::new();
    let _ = writeln!(o, "id = \"{id}\"");
    let _ = writeln!(o, "name = {}", toml_string(&track.name));
    let _ = writeln!(o, "kind = \"{}\"", kind_name(track.kind));
    let _ = writeln!(o, "rank = \"{}\"", track.rank);
    let _ = writeln!(o, "color_rgb = \"#{:06x}\"", track.color_rgb);
    let _ = writeln!(o, "gain_db = {}", toml_f32(track.gain_db));
    let _ = writeln!(o, "pan = {}", toml_f32(track.pan));
    let _ = writeln!(o, "mute = {}\nsolo = {}", track.mute, track.solo);
    if let Some(dst) = track.output_track_id {
        track_ref(&mut o, "output_track_id", dst, v);
    }
    let groove = match track.groove_mode {
        GrooveMode::Inherit => format!("\"{}\"", groove::INHERIT),
        GrooveMode::None => format!("\"{}\"", groove::NONE),
        GrooveMode::Custom(id) => groove::reference(id, &v.grooves),
    };
    if track.kind == TrackKind::Midi || track.groove_mode != GrooveMode::Inherit {
        let _ = writeln!(o, "groove = {groove}");
    }

    let mut clips: Vec<_> = v.clips.iter().filter(|(_, c)| c.track_id == id).collect();
    clips.sort_by_key(|(clip_id, c)| {
        let start = match c.start {
            TimelinePos::Samples(s) => s,
            TimelinePos::Ticks(t) => tempo.tick_to_sample(t).unwrap_or(u64::MAX),
        };
        (start, **clip_id)
    });
    for (clip_id, clip) in clips {
        clip_block(&mut o, *clip_id, clip, notes);
    }

    let mut plugins: Vec<_> = v.plugins.iter().filter(|(_, p)| p.track_id == id).collect();
    plugins.sort_by(|a, b| (&a.1.slot_rank, a.0).cmp(&(&b.1.slot_rank, b.0)));
    for (plugin_id, plugin) in plugins {
        plugin_block(&mut o, *plugin_id, plugin, v);
    }

    for (route_id, route) in v.routes.iter().filter(|(_, r)| r.src_track_id == id) {
        let _ = writeln!(o, "\n[[routes]]\nid = \"{route_id}\"");
        track_ref(&mut o, "dst_track_id", route.dst_track_id, v);
        let _ = writeln!(o, "gain_db = {}", toml_f32(route.gain_db));
        let _ = writeln!(o, "pre_fader = {}\nmute = {}", route.pre_fader, route.mute);
    }
    o
}

fn automation_file(
    track_id: EntityId,
    points: &[(EntityId, &AutomationPoint)],
    v: &SongState,
) -> String {
    let mut o = String::new();
    track_ref(&mut o, "track_id", track_id, v);
    for (id, point) in points {
        let target = match &point.target {
            AutomationTarget::TrackGain(_) => "\"track_gain\"".to_string(),
            AutomationTarget::TrackPan(_) => "\"track_pan\"".to_string(),
            AutomationTarget::PluginParam {
                plugin_id,
                param_id,
            } => {
                let uri = v.plugins.get(plugin_id).map_or("", |p| &p.plugin_uri);
                let key = param_key(uri, *param_id);
                format!("{{ plugin = \"{plugin_id}\", param = \"{key}\" }}")
            }
            AutomationTarget::RouteGain(route_id) => format!("{{ route = \"{route_id}\" }}"),
        };
        let curve = curve_name(point.curve);
        let _ = writeln!(o, "\n[[points]]\nid = \"{id}\"\ntarget = {target}");
        let _ = writeln!(o, "tick = {}", point.tick);
        let _ = writeln!(o, "value = {}", toml_f32(point.value));
        let _ = writeln!(o, "curve = \"{curve}\"");
    }
    o
}

/// Renders every workspace file for `state` (which may contain tombstones and orphans).
pub fn project(state: &SongState) -> Files {
    let v = view(state);
    let tempo = TempoMap::from_events(&v.tempo_events);
    let stems = stems(&v);
    let notes = notes_by_clip(&v);
    let mut files = Files::new();
    files.insert(SONG_FILE.to_string(), song_file(&v));
    for (&id, track) in &v.tracks {
        let path = format!("tracks/{}.toml", stems[&id]);
        files.insert(path, track_file(id, track, &v, &tempo, &notes));
    }
    let mut by_track: BTreeMap<EntityId, Vec<(EntityId, &AutomationPoint)>> = BTreeMap::new();
    for (&id, point) in &v.automation_points {
        if let Some(track_id) = target_track(&v, &point.target) {
            by_track.entry(track_id).or_default().push((id, point));
        }
    }
    for (track_id, mut points) in by_track {
        points.sort_by_key(|(id, p)| (p.target, p.tick, *id));
        let path = format!("automation/{}.toml", stems[&track_id]);
        files.insert(path, automation_file(track_id, &points, &v));
    }
    files
}

pub const fn curve_name(curve: AutomationCurve) -> &'static str {
    match curve {
        AutomationCurve::Linear => "linear",
        AutomationCurve::Step => "step",
        AutomationCurve::Exponential => "exponential",
        AutomationCurve::Logarithmic => "logarithmic",
        AutomationCurve::Smooth => "smooth",
    }
}
