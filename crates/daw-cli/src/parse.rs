//! Strict TOML workspace parser: files in, projected `SongState` view out (ADR 0005 §2.2).
//!
//! Identity is the `id` inside each table, never the filename. Entities unknown to the base
//! state may omit fields that have a sensible default; existing entities must spell out every
//! field, so a deleted line is an error instead of a silent reset. Positions, lengths, tempos and
//! pitches may be given in musical words, see `shorthand`.

use crate::error::{CliError, Result};
use crate::groove;
use crate::project::{Files, SONG_FILE, curve_name, kind_name, pad_keys};
use crate::shorthand;
use daw_model::drum_kit::pad_by_key;
use daw_model::limits::MAX_COLOR_RGB;
use daw_model::{
    AssetHash, AudioAsset, AutomationCurve, AutomationPoint, AutomationTarget, Clip, ClipKind,
    EntityId, FiniteF32, Groove, GrooveMode, Marker, Note, ParamUnit, PluginInstance, Rank, Route, SongMeta, SongState,
    TempoEvent, TimelinePos, Track, TrackKind, find_builtin, takes_sidechain,
};
use serde_json::json;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::str::FromStr;
use toml::{Table, Value};

pub const DEFAULT_TRACK_COLOR_RGB: u32 = 0x4A_90D9;

/// Result of parsing a workspace.
#[derive(Clone, Debug)]
pub struct Parsed {
    /// Active entities only, as `project::view` would return them. No audio assets.
    pub view: SongState,
    /// Entities that had no `id` in TOML and were given one.
    pub minted: usize,
    /// Which file each track came from.
    pub track_files: BTreeMap<EntityId, String>,
}

/// One TOML table plus where it came from; remembers which keys were read.
struct Tbl<'a> {
    file: &'a str,
    path: String,
    table: &'a Table,
    seen: RefCell<BTreeSet<&'static str>>,
}

impl<'a> Tbl<'a> {
    fn new(file: &'a str, path: impl Into<String>, table: &'a Table) -> Self {
        Self {
            file,
            path: path.into(),
            table,
            seen: RefCell::default(),
        }
    }

    fn err(&self, key: &str, message: impl std::fmt::Display) -> CliError {
        let path = match (self.path.is_empty(), key.is_empty()) {
            (true, _) => key.to_string(),
            (false, true) => self.path.clone(),
            (false, false) => format!("{}.{key}", self.path),
        };
        let prefix = if path.is_empty() {
            self.file.to_string()
        } else {
            format!("{}: {path}", self.file)
        };
        CliError::invalid("invalid_workspace", format!("{prefix}: {message}"))
            .with_details(json!({ "file": self.file, "path": path }))
    }

    fn get(&self, key: &'static str) -> Option<&'a Value> {
        self.seen.borrow_mut().insert(key);
        self.table.get(key)
    }

    fn string(&self, key: &'static str) -> Result<Option<&'a str>> {
        self.get(key)
            .map(|v| v.as_str().ok_or_else(|| self.err(key, "must be a string")))
            .transpose()
    }

    fn boolean(&self, key: &'static str) -> Result<Option<bool>> {
        self.get(key)
            .map(|v| {
                v.as_bool()
                    .ok_or_else(|| self.err(key, "must be true or false"))
            })
            .transpose()
    }

    fn uint<T: TryFrom<i64>>(&self, key: &'static str) -> Result<Option<T>> {
        self.get(key)
            .map(|v| {
                let n = v
                    .as_integer()
                    .ok_or_else(|| self.err(key, "must be an integer"))?;
                T::try_from(n).map_err(|_| self.err(key, format!("{n} is out of range")))
            })
            .transpose()
    }

    /// An exact number under `exact`, or its musical form under `short` (PRD 0017 §3.5).
    fn uint_or<T: TryFrom<i64> + TryFrom<u64>>(
        &self,
        exact: &'static str,
        short: &'static str,
        read: impl Fn(&Value) -> shorthand::Parsed<u64>,
    ) -> Result<Option<T>> {
        let value = self.uint(exact)?;
        let Some(musical) = self.get(short) else {
            return Ok(value);
        };
        if value.is_some() {
            return Err(self.both(&[exact, short]));
        }
        let number = read(musical).map_err(|e| self.err(short, e))?;
        let number = T::try_from(number).map_err(|_| self.err(short, "is out of range"))?;
        Ok(Some(number))
    }

    /// Two forms of one thing: which entity, and which keys.
    fn both(&self, keys: &[&str]) -> CliError {
        let name = ["name", "id"]
            .iter()
            .find_map(|key| self.table.get(*key)?.as_str())
            .map(|name| format!(" for {name:?}"))
            .unwrap_or_default();
        self.err("", format!("set {}, not both{name}", keys.join(" or ")))
    }

    /// A percentage with at most two decimals, in basis points.
    fn percent<T: TryFrom<i32>>(&self, key: &'static str) -> Result<Option<T>> {
        self.get(key)
            .map(|v| {
                let bp = groove::parse_percent(v).ok_or_else(|| {
                    self.err(key, "must be a percentage with at most two decimals")
                })?;
                T::try_from(bp).map_err(|_| self.err(key, format!("{v} is out of range")))
            })
            .transpose()
    }

    fn float(&self, key: &'static str) -> Result<Option<FiniteF32>> {
        self.get(key)
            .map(|v| finite(v).ok_or_else(|| self.err(key, "must be a finite number")))
            .transpose()
    }

    fn parsed<T: FromStr>(&self, key: &'static str, what: &str) -> Result<Option<T>> {
        self.string(key)?
            .map(|s| {
                T::from_str(s).map_err(|_| self.err(key, format!("{s:?} is not a valid {what}")))
            })
            .transpose()
    }

    fn entity_id(&self, key: &'static str) -> Result<Option<EntityId>> {
        let id = self.parsed::<EntityId>(key, "UUID")?;
        if id == Some(EntityId::NIL) {
            return Err(self.err(key, "must not be the nil UUID"));
        }
        Ok(id)
    }

    /// `value`, else `default` for a new entity, else a missing-field error.
    fn or<T>(&self, key: &str, value: Option<T>, default: Option<T>) -> Result<T> {
        value
            .or(default)
            .ok_or_else(|| self.err(key, "missing required field"))
    }

    fn tables(&self, key: &'static str) -> Result<Vec<Tbl<'a>>> {
        let Some(value) = self.get(key) else {
            return Ok(Vec::new());
        };
        let shape = || self.err(key, format!("must be an array of tables ([[{key}]])"));
        value
            .as_array()
            .ok_or_else(shape)?
            .iter()
            .enumerate()
            .map(|(i, v)| {
                let table = v.as_table().ok_or_else(shape)?;
                let path = match self.path.as_str() {
                    "" => format!("{key}[{i}]"),
                    parent => format!("{parent}.{key}[{i}]"),
                };
                Ok(Tbl::new(self.file, path, table))
            })
            .collect()
    }

    fn finish(&self) -> Result<()> {
        let seen = self.seen.borrow();
        match self.table.keys().find(|k| !seen.contains(k.as_str())) {
            Some(key) => Err(self.err(key, "unknown key")),
            None => Ok(()),
        }
    }
}

fn finite(v: &Value) -> Option<FiniteF32> {
    let f = match v {
        Value::Float(f) => *f as f32,
        Value::Integer(i) => *i as f32,
        _ => return None,
    };
    FiniteF32::new(f).ok()
}

fn parse_color(s: &str) -> Option<u32> {
    let hex = s.strip_prefix('#')?;
    if hex.len() != 6 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    u32::from_str_radix(hex, 16)
        .ok()
        .filter(|c| *c <= MAX_COLOR_RGB)
}

/// Resolves a parameter key (`hpf_hz`), or `param_<id>` / `<id>` for undocumented ids.
fn param_id(uri: &str, key: &str) -> Option<u32> {
    if let Some(p) = find_builtin(uri).and_then(|d| d.param_by_key(key)) {
        return Some(p.param_id);
    }
    let digits = key.strip_prefix("param_").unwrap_or(key);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

fn known_keys(uri: &str) -> String {
    match find_builtin(uri) {
        Some(d) => {
            let keys: Vec<&str> = d.params.iter().map(|p| p.key.as_ref()).collect();
            format!("; known keys: {}", keys.join(", "))
        }
        None => "; use param_<id> for plugins this version does not know".to_string(),
    }
}

/// Reference to a track, resolved after all track files are read.
enum TrackRef {
    None,
    Id(EntityId),
    NameOrId(String),
}

struct PendingTrack<'a> {
    table: Tbl<'a>,
    id: EntityId,
    /// Had no `id` key: an unset output defaults to Master instead of "no output".
    anonymous: bool,
    track: Track,
    ranked: bool,
    output: TrackRef,
    plugin_order: Vec<EntityId>,
    sidechains: Vec<(Tbl<'a>, EntityId, String)>,
    routes: Vec<(Tbl<'a>, EntityId, TrackRef, Route)>,
}

struct Parser<'a> {
    base: &'a SongState,
    assets: &'a BTreeMap<AssetHash, AudioAsset>,
    new_id: &'a mut dyn FnMut() -> Result<EntityId>,
    view: SongState,
    minted: usize,
}

fn curve(t: &Tbl<'_>) -> Result<Option<AutomationCurve>> {
    let Some(name) = t.string("curve")? else {
        return Ok(None);
    };
    let known = AutomationCurve::ALL.into_iter();
    match known.clone().find(|c| curve_name(*c) == name) {
        Some(curve) => Ok(Some(curve)),
        None => {
            let names: Vec<_> = known.map(|c| format!("{:?}", curve_name(c))).collect();
            Err(t.err("curve", format!("must be one of {}", names.join(", "))))
        }
    }
}

fn duplicate(t: &Tbl<'_>, what: &str, id: EntityId) -> CliError {
    let mut e = t.err(
        "id",
        format!("duplicate {what} id {id}; each block needs its own id (omit it on a copy)"),
    );
    e.code = "duplicate_entity".to_string();
    e
}

impl<'a> Parser<'a> {
    fn id(&mut self, t: &Tbl<'_>) -> Result<(EntityId, bool)> {
        match t.entity_id("id")? {
            Some(id) => Ok((id, false)),
            None => {
                self.minted += 1;
                Ok(((self.new_id)()?, true))
            }
        }
    }

    fn song(&mut self, table: &Table) -> Result<()> {
        let t = Tbl::new(SONG_FILE, "", table);
        let title = t.string("title")?.map(str::to_string);
        self.view.meta = SongMeta {
            title: t.or("title", title, None)?,
            sample_rate_hz: t.or("sample_rate_hz", t.uint("sample_rate_hz")?, None)?,
            ppq: t.or("ppq", t.uint("ppq")?, None)?,
            time_sig_num: t.or("time_sig_num", t.uint("time_sig_num")?, None)?,
            time_sig_den: t.or("time_sig_den", t.uint("time_sig_den")?, None)?,
            master_track_id: t.or("master_track_id", t.entity_id("master_track_id")?, None)?,
            ..self.view.meta.clone()
        };
        self.grooves(&t)?;
        for e in t.tables("tempo_events")? {
            let (id, _) = self.id(&e)?;
            let tick = e.uint_or("tick", "bar", |v| {
                shorthand::bar_position(&self.view.meta, v)
            })?;
            let event = TempoEvent {
                tick: e.or("tick", tick, None)?,
                bpm_milli: e.or(
                    "bpm_milli",
                    e.uint_or("bpm_milli", "bpm", shorthand::bpm_milli)?,
                    None,
                )?,
                // Left out, it is what it was, or a step.
                curve: curve(&e)?.unwrap_or_else(|| {
                    let old = self.base.tempo_events.get(&id);
                    old.map_or(AutomationCurve::Step, |old| old.curve)
                }),
                deleted: false,
            };
            e.finish()?;
            if self.view.tempo_events.insert(id, event).is_some() {
                return Err(duplicate(&e, "tempo event", id));
            }
        }
        for m in t.tables("markers")? {
            let (id, _) = self.id(&m)?;
            let new = !self.base.markers.contains_key(&id);
            let tick = m.uint_or("tick", "bar", |v| {
                shorthand::bar_position(&self.view.meta, v)
            })?;
            let color = m
                .string("color_rgb")?
                .map(|s| {
                    parse_color(s).ok_or_else(|| m.err("color_rgb", "must look like \"#rrggbb\""))
                })
                .transpose()?;
            let marker = Marker {
                tick: m.or("tick", tick, None)?,
                name: m.or("name", m.string("name")?.map(str::to_string), None)?,
                color_rgb: m.or("color_rgb", color, new.then_some(DEFAULT_TRACK_COLOR_RGB))?,
                deleted: false,
            };
            m.finish()?;
            if self.view.markers.insert(id, marker).is_some() {
                return Err(duplicate(&m, "marker", id));
            }
        }
        t.finish()
    }

    /// The groove pool and the song's groove. What is left out of `[groove]` stays as it is, so
    /// files that an older `daw` pulled still work.
    fn grooves(&mut self, t: &Tbl<'_>) -> Result<()> {
        for g in t.tables("grooves")? {
            let (id, _) = self.id(&g)?;
            let new = !self.base.grooves.contains_key(&id);
            let base = g
                .string("base")?
                .map(|s| {
                    let expected = || format!("must be one of {}", groove::base_names());
                    groove::parse_base(s).ok_or_else(|| g.err("base", expected()))
                })
                .transpose()?;
            let steps = g
                .get("steps")
                .map(|v| {
                    let shape = "must be a list of [ticks, velocity], such as [[0, 0], [38, -12]]";
                    groove::parse_steps(v).ok_or_else(|| g.err("steps", shape))
                })
                .transpose()?;
            let full = daw_model::grooves::FULL_BP;
            let entry = Groove {
                name: g.or("name", g.string("name")?.map(str::to_string), None)?,
                base_ticks: g.or("base", base, new.then_some(240))?,
                steps: g.or("steps", steps, None)?,
                quantize_bp: g.or("quantize_pct", g.percent("quantize_pct")?, new.then_some(0))?,
                timing_bp: g.or("timing_pct", g.percent("timing_pct")?, new.then_some(full))?,
                random_bp: g.or("random_pct", g.percent("random_pct")?, new.then_some(0))?,
                velocity_bp: g.or("velocity_pct", g.percent("velocity_pct")?, new.then_some(0))?,
                deleted: false,
            };
            g.finish()?;
            if self.view.grooves.insert(id, entry).is_some() {
                return Err(duplicate(&g, "groove", id));
            }
        }
        let Some(value) = t.get("groove") else {
            return Ok(());
        };
        let table = value
            .as_table()
            .ok_or_else(|| t.err("groove", "must be a table ([groove])"))?;
        let settings = Tbl::new(t.file, "groove", table);
        if let Some(name) = settings.string("default")? {
            let before = self.base.meta.default_groove_id;
            self.view.meta.default_groove_id = match name {
                groove::NONE => None,
                _ => Some(self.groove_ref(&settings, "default", name, before)?),
            };
        }
        if let Some(amount) = settings.percent("amount_pct")? {
            self.view.meta.groove_amount_bp = amount;
        }
        settings.finish()
    }

    /// A groove of the pool by name or id. The one it was `before` may be missing.
    fn groove_ref(
        &self,
        t: &Tbl<'_>,
        key: &str,
        name: &str,
        before: Option<EntityId>,
    ) -> Result<EntityId> {
        match before {
            Some(id) if EntityId::from_str(name) == Ok(id) => Ok(id),
            _ => groove::find_groove(name, &self.view.grooves).map_err(|e| t.err(key, e.message)),
        }
    }

    fn clip(&mut self, t: &Tbl<'_>, track_id: EntityId, drums: bool) -> Result<()> {
        let (id, _) = self.id(t)?;
        let new = !self.base.clips.contains_key(&id);
        let start_ticks = t.uint_or("start_ticks", "start_bar", |v| {
            shorthand::bar_position(&self.view.meta, v)
        })?;
        let start = match (start_ticks, t.uint("start_samples")?) {
            (Some(ticks), None) => TimelinePos::Ticks(ticks),
            (None, Some(samples)) => TimelinePos::Samples(samples),
            (Some(_), Some(_)) => {
                let ticks = match t.table.contains_key("start_bar") {
                    true => "start_bar",
                    false => "start_ticks",
                };
                return Err(t.both(&[ticks, "start_samples"]));
            }
            (None, None) => {
                return Err(t.err("", "needs start_bar, start_ticks or start_samples"));
            }
        };
        // The length tells the kinds apart; a clip cannot have the fields of both.
        let length_ticks = t.uint_or("length_ticks", "length_bars", |v| {
            shorthand::bar_length(&self.view.meta, v)
        })?;
        if t.table.contains_key("length_bars") && t.table.contains_key("asset_hash") {
            return Err(t.err(
                "length_bars",
                "only clips with notes have it; set length_samples",
            ));
        }
        let kind = match length_ticks {
            Some(length_ticks) => self.midi_clip(t, id, new, length_ticks, drums)?,
            None => self.audio_clip(t, new)?,
        };
        let clip = Clip {
            track_id,
            name: t.or(
                "name",
                t.string("name")?.map(str::to_string),
                new.then(String::new),
            )?,
            start,
            mute: t.or("mute", t.boolean("mute")?, new.then_some(false))?,
            kind,
            deleted: false,
        };
        t.finish()?;
        if self.view.clips.insert(id, clip).is_some() {
            return Err(duplicate(t, "clip", id));
        }
        Ok(())
    }

    fn audio_clip(&self, t: &Tbl<'_>, new: bool) -> Result<ClipKind> {
        let asset_hash = t.or("asset_hash", t.parsed("asset_hash", "BLAKE3 hash")?, None)?;
        let asset_offset_samples = t.or(
            "asset_offset_samples",
            t.uint("asset_offset_samples")?,
            new.then_some(0),
        )?;
        let rest_of_asset = self
            .assets
            .get(&asset_hash)
            .and_then(|a| a.total_samples.checked_sub(asset_offset_samples))
            .filter(|_| new);
        Ok(ClipKind::Audio {
            asset_hash,
            asset_offset_samples,
            length_samples: t.or("length_samples", t.uint("length_samples")?, rest_of_asset)?,
            gain_db: t.or(
                "gain_db",
                t.float("gain_db")?,
                new.then_some(FiniteF32::ZERO),
            )?,
            fade_in_samples: t.or(
                "fade_in_samples",
                t.uint("fade_in_samples")?,
                new.then_some(0),
            )?,
            fade_out_samples: t.or(
                "fade_out_samples",
                t.uint("fade_out_samples")?,
                new.then_some(0),
            )?,
        })
    }

    fn midi_clip(
        &mut self,
        t: &Tbl<'_>,
        clip_id: EntityId,
        new: bool,
        length_ticks: u64,
        drums: bool,
    ) -> Result<ClipKind> {
        for n in t.tables("notes")? {
            let (id, _) = self.id(&n)?;
            let beats = |v: &Value| shorthand::beats(&self.view.meta, v);
            let start_tick = n.uint_or("start_tick", "start_beat", beats)?;
            let length_ticks = n.uint_or("length_ticks", "length_beats", beats)?;
            let pitch = match n.get("pitch") {
                Some(Value::String(name)) => {
                    Some(shorthand::pitch(name, drums).map_err(|e| n.err("pitch", e))?)
                }
                _ => n.uint("pitch")?,
            };
            let note = Note {
                clip_id,
                start_tick: n.or("start_tick", start_tick, None)?,
                length_ticks: n.or("length_ticks", length_ticks, None)?,
                pitch: n.or("pitch", pitch, None)?,
                velocity: n.or("velocity", n.uint("velocity")?, None)?,
                deleted: false,
            };
            n.finish()?;
            if self.view.notes.insert(id, note).is_some() {
                return Err(duplicate(&n, "note", id));
            }
        }
        Ok(ClipKind::Midi {
            length_ticks,
            offset_ticks: t.or("offset_ticks", t.uint("offset_ticks")?, new.then_some(0))?,
        })
    }

    fn plugin(&mut self, t: &Tbl<'_>, track_id: EntityId) -> Result<EntityId> {
        let (id, _) = self.id(t)?;
        let new = !self.base.plugins.contains_key(&id);
        let uri = t.or("plugin_uri", t.string("plugin_uri")?, None)?;
        let plugin = PluginInstance {
            track_id,
            // Replaced once the whole insert chain is known.
            slot_rank: Rank::first(),
            plugin_uri: uri.to_string(),
            bypass: t.or("bypass", t.boolean("bypass")?, new.then_some(false))?,
            deleted: false,
            // Resolved once all tracks are known.
            sidechain_track_id: None,
            sidechain_pre_fader: match t.string("sidechain_tap")? {
                None | Some("post") => false,
                Some("pre") => true,
                Some(_) => return Err(t.err("sidechain_tap", "must be \"pre\" or \"post\"")),
            },
        };
        let params = match t.get("params") {
            None => None,
            Some(v) => Some(
                v.as_table()
                    .ok_or_else(|| t.err("params", "must be a table ([plugins.params])"))?,
            ),
        };
        let pads =
            match t.get("pad_samples") {
                None => None,
                Some(v) => Some(v.as_table().ok_or_else(|| {
                    t.err("pad_samples", "must be a table ([plugins.pad_samples])")
                })?),
            };
        t.finish()?;
        for (key, value) in pads.into_iter().flatten() {
            let at = format!("pad_samples.{key}");
            let pad = pad_by_key(key)
                .ok_or_else(|| t.err(&at, format!("unknown pad; use one of {}", pad_keys())))?;
            let hash = value
                .as_str()
                .and_then(|s| AssetHash::from_str(s).ok())
                .ok_or_else(|| t.err(&at, "must be an asset hash; add one with `daw import`"))?;
            self.view.pad_samples.insert((id, pad as u32), hash);
        }
        if self.view.plugins.insert(id, plugin).is_some() {
            return Err(duplicate(t, "plugin", id));
        }
        for (key, value) in params.into_iter().flatten() {
            let at = format!("params.{key}");
            let param = param_id(uri, key)
                .ok_or_else(|| t.err(&at, format!("unknown parameter{}", known_keys(uri))))?;
            let descriptor = find_builtin(uri).and_then(|d| d.param_by_id(param));
            let number = match (value, descriptor) {
                (Value::Boolean(b), Some(p)) if p.unit == ParamUnit::Bool => {
                    FiniteF32::new(f32::from(u8::from(*b))).ok()
                }
                (Value::String(label), Some(p)) if p.unit == ParamUnit::Enum => {
                    let value = p.enum_value(label).ok_or_else(|| {
                        t.err(&at, format!("must be one of {}", p.enum_labels.join(", ")))
                    })?;
                    FiniteF32::new(value).ok()
                }
                _ => finite(value),
            }
            .ok_or_else(|| t.err(&at, "must be a finite number"))?;
            if self
                .view
                .plugin_params
                .insert((id, param), number)
                .is_some()
            {
                return Err(t.err(&at, "sets the same parameter twice"));
            }
        }
        Ok(id)
    }

    fn track_ref(t: &Tbl<'_>, id_key: &'static str, name_key: &'static str) -> Result<TrackRef> {
        match (t.entity_id(id_key)?, t.string(name_key)?) {
            (Some(_), Some(_)) => Err(t.err("", format!("set {id_key} or {name_key}, not both"))),
            (Some(id), None) => Ok(TrackRef::Id(id)),
            (None, Some(name)) => Ok(TrackRef::NameOrId(name.to_string())),
            (None, None) => Ok(TrackRef::None),
        }
    }

    fn track(&mut self, t: Tbl<'a>) -> Result<PendingTrack<'a>> {
        let (id, anonymous) = self.id(&t)?;
        let new = !self.base.tracks.contains_key(&id);
        let kind = match t.string("kind")? {
            Some("audio") => Some(TrackKind::Audio),
            Some("bus") => Some(TrackKind::Bus),
            Some("master") => Some(TrackKind::Master),
            Some("midi") => Some(TrackKind::Midi),
            Some(_) => {
                return Err(t.err("kind", "must be \"audio\", \"midi\", \"bus\" or \"master\""));
            }
            None => None,
        };
        let color = t
            .string("color_rgb")?
            .map(|s| parse_color(s).ok_or_else(|| t.err("color_rgb", "must look like \"#rrggbb\"")))
            .transpose()?;
        let rank = match t.string("rank")? {
            Some(s) => Some(Rank::new(s).map_err(|e| t.err("rank", e))?),
            None => None,
        };
        let ranked = rank.is_some();
        let track = Track {
            name: t.or("name", t.string("name")?.map(str::to_string), None)?,
            kind: t.or("kind", kind, new.then_some(TrackKind::Audio))?,
            rank: t.or("rank", rank, new.then(Rank::first))?,
            color_rgb: t.or("color_rgb", color, new.then_some(DEFAULT_TRACK_COLOR_RGB))?,
            gain_db: t.or(
                "gain_db",
                t.float("gain_db")?,
                new.then_some(FiniteF32::ZERO),
            )?,
            pan: t.or("pan", t.float("pan")?, new.then_some(FiniteF32::ZERO))?,
            mute: t.or("mute", t.boolean("mute")?, new.then_some(false))?,
            solo: t.or("solo", t.boolean("solo")?, new.then_some(false))?,
            output_track_id: None,
            deleted: false,
            groove_mode: match (t.string("groove")?, self.base.tracks.get(&id)) {
                (None, old) => old.map_or(GrooveMode::Inherit, |old| old.groove_mode),
                (Some(groove::INHERIT), _) => GrooveMode::Inherit,
                (Some(groove::NONE), _) => GrooveMode::None,
                (Some(name), old) => {
                    let before = old.and_then(|old| match old.groove_mode {
                        GrooveMode::Custom(id) => Some(id),
                        _ => None,
                    });
                    GrooveMode::Custom(self.groove_ref(&t, "groove", name, before)?)
                }
            },
        };
        let output = Self::track_ref(&t, "output_track_id", "output_track")?;
        let drums = shorthand::plays_drums(t.table);
        for clip in t.tables("clips")? {
            self.clip(&clip, id, drums)?;
        }
        let mut plugin_order = Vec::new();
        let mut sidechains = Vec::new();
        for plugin in t.tables("plugins")? {
            let sidechain = plugin.string("sidechain")?.map(str::to_string);
            let plugin_id = self.plugin(&plugin, id)?;
            plugin_order.push(plugin_id);
            if let Some(source) = sidechain {
                sidechains.push((plugin, plugin_id, source));
            }
        }
        let mut routes = Vec::new();
        for r in t.tables("routes")? {
            let (route_id, _) = self.id(&r)?;
            let new = !self.base.routes.contains_key(&route_id);
            let dst = Self::track_ref(&r, "dst_track_id", "dst_track")?;
            let route = Route {
                src_track_id: id,
                dst_track_id: EntityId::NIL,
                gain_db: r.or(
                    "gain_db",
                    r.float("gain_db")?,
                    new.then_some(FiniteF32::ZERO),
                )?,
                pre_fader: r.or("pre_fader", r.boolean("pre_fader")?, new.then_some(false))?,
                mute: r.or("mute", r.boolean("mute")?, new.then_some(false))?,
                deleted: false,
            };
            r.finish()?;
            routes.push((r, route_id, dst, route));
        }
        t.finish()?;
        Ok(PendingTrack {
            table: t,
            id,
            anonymous,
            track,
            ranked,
            output,
            plugin_order,
            sidechains,
            routes,
        })
    }

    fn automation(&mut self, file: &str, table: &Table) -> Result<()> {
        let t = Tbl::new(file, "", table);
        let track_id = t.or("track_id", t.entity_id("track_id")?, None)?;
        for p in t.tables("points")? {
            let (id, _) = self.id(&p)?;
            let new = !self.base.automation_points.contains_key(&id);
            let target = self.target(&p, track_id)?;
            let curve = curve(&p)?;
            let tick = p.uint_or("tick", "bar", |v| {
                shorthand::bar_position(&self.view.meta, v)
            })?;
            let point = AutomationPoint {
                target,
                tick: p.or("tick", tick, None)?,
                value: p.or("value", p.float("value")?, None)?,
                curve: p.or("curve", curve, new.then_some(AutomationCurve::Linear))?,
                deleted: false,
            };
            p.finish()?;
            if self.view.automation_points.insert(id, point).is_some() {
                return Err(duplicate(&p, "automation point", id));
            }
        }
        t.finish()
    }

    fn target(&self, p: &Tbl<'_>, track_id: EntityId) -> Result<AutomationTarget> {
        const SHAPE: &str = "must be \"track_gain\", \"track_pan\", \
             { plugin = \"<id>\", param = \"<key>\" } or { route = \"<id>\" }";
        let gone = |what: &str, id: EntityId| {
            p.err(
                "target",
                format!("{what} {id} is not in this workspace; delete its automation points too"),
            )
        };
        let target = p.or("target", p.get("target"), None)?;
        if let Some(name) = target.as_str() {
            let target = match name {
                "track_gain" => AutomationTarget::TrackGain(track_id),
                "track_pan" => AutomationTarget::TrackPan(track_id),
                _ => return Err(p.err("target", SHAPE)),
            };
            if !self.view.tracks.contains_key(&track_id) {
                return Err(gone("track", track_id));
            }
            return Ok(target);
        }
        let table = target.as_table().ok_or_else(|| p.err("target", SHAPE))?;
        let t = Tbl::new(p.file, format!("{}.target", p.path), table);
        let (plugin, route) = (t.entity_id("plugin")?, t.entity_id("route")?);
        let param = t.get("param");
        t.finish()?;
        match (plugin, param, route) {
            (None, None, Some(id)) => {
                if !self.view.routes.contains_key(&id) {
                    return Err(gone("route", id));
                }
                Ok(AutomationTarget::RouteGain(id))
            }
            (Some(plugin_id), Some(param), None) => {
                let plugin = self
                    .view
                    .plugins
                    .get(&plugin_id)
                    .ok_or_else(|| gone("plugin", plugin_id))?;
                let uri = &plugin.plugin_uri;
                let param_id = match param {
                    Value::Integer(n) => u32::try_from(*n).ok(),
                    Value::String(key) => param_id(uri, key),
                    _ => None,
                }
                .ok_or_else(|| t.err("param", format!("unknown parameter{}", known_keys(uri))))?;
                Ok(AutomationTarget::PluginParam {
                    plugin_id,
                    param_id,
                })
            }
            _ => Err(p.err("target", SHAPE)),
        }
    }
}

fn resolve(
    t: &Tbl<'_>,
    key: &'static str,
    reference: &TrackRef,
    tracks: &BTreeMap<EntityId, Track>,
) -> Result<Option<EntityId>> {
    match reference {
        TrackRef::None => Ok(None),
        TrackRef::Id(id) => Ok(Some(*id)),
        TrackRef::NameOrId(s) => find_track(s, tracks)
            .map(Some)
            .map_err(|e| t.err(key, e.message)),
    }
}

/// Finds a track by UUID or unambiguous exact name.
pub fn find_track(name_or_id: &str, tracks: &BTreeMap<EntityId, Track>) -> Result<EntityId> {
    if let Ok(id) = EntityId::from_str(name_or_id)
        && tracks.contains_key(&id)
    {
        return Ok(id);
    }
    let matches: Vec<EntityId> = tracks
        .iter()
        .filter(|(_, t)| !t.deleted && t.name == name_or_id)
        .map(|(id, _)| *id)
        .collect();
    match matches.as_slice() {
        [id] => Ok(*id),
        [] => Err(CliError::invalid(
            "track_not_found",
            format!("no track named or identified by {name_or_id:?}"),
        )),
        many => {
            let ids: Vec<String> = many.iter().take(10).map(EntityId::to_string).collect();
            Err(CliError::invalid(
                "ambiguous_track",
                format!(
                    "{} tracks are named {name_or_id:?}; use an id: {}",
                    many.len(),
                    ids.join(", ")
                ),
            )
            .with_details(json!({ "candidates": ids })))
        }
    }
}

/// Assigns `slot_rank`s matching TOML order while rewriting as few existing ranks as possible.
///
/// `chain` lists each plugin with its existing rank and whether it already lived on this track;
/// on equal cost the plugins that already lived here keep their rank.
pub fn slot_ranks(chain: &[(EntityId, Option<Rank>, bool)]) -> Option<Vec<Rank>> {
    // Heaviest strictly increasing subsequence by (rank, id): those keep their rank.
    let n = chain.len();
    let mut best: Vec<(u64, Option<usize>)> = vec![(0, None); n];
    let mut tail: Option<usize> = None;
    for i in 0..n {
        let Some(rank) = &chain[i].1 else { continue };
        let weight = 1_000_000 + u64::from(chain[i].2);
        best[i] = (weight, None);
        for j in 0..i {
            if chain[j]
                .1
                .as_ref()
                .is_some_and(|r| (r, chain[j].0) < (rank, chain[i].0))
                && best[j].0 + weight > best[i].0
            {
                best[i] = (best[j].0 + weight, Some(j));
            }
        }
        if tail.is_none_or(|t| best[i].0 > best[t].0) {
            tail = Some(i);
        }
    }
    let mut kept: Vec<Option<Rank>> = vec![None; n];
    while let Some(i) = tail {
        kept[i] = chain[i].1.clone();
        tail = best[i].1;
    }
    fill_ranks(&kept).or_else(|| {
        // No room between two neighbours: rebalance the whole chain.
        fill_ranks(&vec![None; n])
    })
}

fn fill_ranks(kept: &[Option<Rank>]) -> Option<Vec<Rank>> {
    let mut out: Vec<Rank> = Vec::with_capacity(kept.len());
    for (i, slot) in kept.iter().enumerate() {
        let rank = match slot {
            Some(rank) => rank.clone(),
            None => match (out.last(), kept[i..].iter().flatten().next()) {
                (None, None) => Rank::first(),
                (Some(lo), None) => lo.after()?,
                (None, Some(hi)) => hi.before()?,
                (Some(lo), Some(hi)) => Rank::between(lo, hi)?,
            },
        };
        out.push(rank);
    }
    Some(out)
}

/// Parses the whole workspace. `assets` are the known asset descriptors (synced and staged).
pub fn parse_workspace(
    files: &Files,
    base: &SongState,
    assets: &BTreeMap<AssetHash, AudioAsset>,
    new_id: &mut dyn FnMut() -> Result<EntityId>,
) -> Result<Parsed> {
    let mut tables: BTreeMap<&str, Table> = BTreeMap::new();
    for (path, text) in files {
        let table = text.parse::<Table>().map_err(|e| {
            CliError::invalid("invalid_toml", format!("{path}: {e}"))
                .with_details(json!({ "file": path }))
        })?;
        tables.insert(path, table);
    }
    let song = tables.get(SONG_FILE).ok_or_else(|| {
        CliError::invalid(
            "invalid_workspace",
            "song.toml is missing; run `daw pull --force` to restore it",
        )
    })?;

    let mut p = Parser {
        base,
        assets,
        new_id,
        view: SongState {
            meta: base.meta.clone(),
            tempo_events: BTreeMap::new(),
            tracks: BTreeMap::new(),
            audio_assets: BTreeMap::new(),
            clips: BTreeMap::new(),
            plugins: BTreeMap::new(),
            plugin_params: BTreeMap::new(),
            pad_samples: BTreeMap::new(),
            automation_points: BTreeMap::new(),
            routes: BTreeMap::new(),
            notes: BTreeMap::new(),
            markers: BTreeMap::new(),
            grooves: BTreeMap::new(),
        },
        minted: 0,
    };
    p.song(song)?;

    let mut pending = Vec::new();
    let mut track_files = BTreeMap::new();
    for (path, table) in &tables {
        if !path.starts_with("tracks/") {
            continue;
        }
        let track = p.track(Tbl::new(path, "", table))?;
        if p.view
            .tracks
            .insert(track.id, track.track.clone())
            .is_some()
        {
            return Err(duplicate(&track.table, "track", track.id));
        }
        track_files.insert(track.id, path.to_string());
        pending.push(track);
    }
    let master_id = base.meta.master_track_id;
    match p.view.tracks.get(&master_id) {
        None => {
            return Err(CliError::invalid(
                "immutable_field",
                format!(
                    "the master track ({master_id}) cannot be deleted; restore tracks/master.toml"
                ),
            ));
        }
        Some(t) if t.kind != TrackKind::Master => {
            return Err(CliError::invalid(
                "immutable_field",
                format!(
                    "the master track's kind cannot change to \"{}\"",
                    kind_name(t.kind)
                ),
            ));
        }
        Some(_) => {}
    }

    // Tracks without a rank go last, in file order.
    let mut last_rank = pending
        .iter()
        .filter(|t| t.ranked && t.id != master_id)
        .map(|t| t.track.rank.clone())
        .max();
    for t in &pending {
        if !t.ranked {
            let rank = match &last_rank {
                None => Rank::first(),
                Some(r) => r
                    .after()
                    .ok_or_else(|| t.table.err("rank", "no rank is left; set one explicitly"))?,
            };
            last_rank = Some(rank.clone());
            if let Some(track) = p.view.tracks.get_mut(&t.id) {
                track.rank = rank;
            }
        }
    }

    for t in &pending {
        let mut output = resolve(&t.table, "output_track", &t.output, &p.view.tracks)?;
        if output.is_none() && t.anonymous && t.track.kind != TrackKind::Master {
            output = Some(master_id);
        }
        if let Some(track) = p.view.tracks.get_mut(&t.id) {
            track.output_track_id = output;
        }
        for (table, id, dst, route) in &t.routes {
            let dst_track_id = resolve(table, "dst_track", dst, &p.view.tracks)?
                .ok_or_else(|| table.err("dst_track_id", "missing required field"))?;
            let route = Route {
                dst_track_id,
                ..route.clone()
            };
            if p.view.routes.insert(*id, route).is_some() {
                return Err(duplicate(table, "route", *id));
            }
        }
        for (table, plugin_id, source) in &t.sidechains {
            let kept = base
                .plugins
                .get(plugin_id)
                .and_then(|plugin| plugin.sidechain_track_id);
            // A source that was deleted after the pull stays as it is; compiling reports it.
            let source = match EntityId::from_str(source) {
                Ok(id) if kept == Some(id) => id,
                _ => find_track(source, &p.view.tracks)
                    .map_err(|e| table.err("sidechain", e.message))?,
            };
            if let Some(plugin) = p.view.plugins.get_mut(plugin_id) {
                if !takes_sidechain(&plugin.plugin_uri) && kept != Some(source) {
                    let message = "only a compressor or a gate takes a sidechain";
                    return Err(table.err("sidechain", message));
                }
                plugin.sidechain_track_id = Some(source);
            }
        }
        let chain: Vec<(EntityId, Option<Rank>, bool)> = t
            .plugin_order
            .iter()
            .map(|id| match base.plugins.get(id) {
                Some(b) => (
                    *id,
                    Some(b.slot_rank.clone()),
                    b.track_id == t.id && !b.deleted,
                ),
                None => (*id, None, false),
            })
            .collect();
        let ranks = slot_ranks(&chain).ok_or_else(|| {
            t.table
                .err("plugins", "too many plugins to rank on one track")
        })?;
        for (id, rank) in t.plugin_order.iter().zip(ranks) {
            if let Some(plugin) = p.view.plugins.get_mut(id) {
                plugin.slot_rank = rank;
            }
        }
    }

    for (path, table) in &tables {
        if path.starts_with("automation/") {
            p.automation(path, table)?;
        }
    }
    Ok(Parsed {
        view: p.view,
        minted: p.minted,
        track_files,
    })
}
