//! What `daw diff` says first: the changes of each track, in the words of the TOML files
//! (PRD 0017 §3.5). The cell writes stay available below it.

use crate::diff::{Plan, field_name};
use crate::output::{counted, safe};
use crate::project::{self, target_track};
use daw_crdt::TableId;
use daw_model::{EntityId, SongState};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

/// The text lists at most this many cell writes, unless `--cells` asks for all of them.
pub const MAX_LISTED_WRITES: usize = 20;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Change {
    pub added: usize,
    pub changed: usize,
    pub removed: usize,
}

impl Change {
    const NONE: Self = Self {
        added: 0,
        changed: 0,
        removed: 0,
    };

    /// `3 notes added, 1 changed`, or `None` if nothing did.
    fn text(self, noun: &str) -> Option<String> {
        let all = [
            (self.added, "added"),
            (self.changed, "changed"),
            (self.removed, "removed"),
        ];
        let mut parts = all.iter().filter(|(n, _)| *n > 0);
        let (n, verb) = parts.next()?;
        let first = format!("{} {verb}", counted(*n, noun));
        let rest = parts.map(|(n, verb)| format!("{n} {verb}"));
        Some(
            std::iter::once(first)
                .chain(rest)
                .collect::<Vec<_>>()
                .join(", "),
        )
    }

    fn json(self) -> Value {
        json!({ "added": self.added, "changed": self.changed, "removed": self.removed })
    }
}

const KINDS: [(&str, &str); 5] = [
    ("clips", "clip"),
    ("notes", "note"),
    ("automation_points", "automation point"),
    ("plugins", "plugin"),
    ("sends", "send"),
];

/// Changes of the `KINDS`, by track. A thing that moved counts on its new track.
type ByTrack = BTreeMap<EntityId, [Change; KINDS.len()]>;

fn compare<T: PartialEq>(
    out: &mut ByTrack,
    kind: usize,
    before: &BTreeMap<EntityId, T>,
    after: &BTreeMap<EntityId, T>,
    track_of: impl Fn(&SongState, &T) -> Option<EntityId>,
    (old, new): (&SongState, &SongState),
    is_same: impl Fn(&EntityId) -> bool,
) {
    let mut count = |track: Option<EntityId>, add: fn(&mut Change)| {
        if let Some(track) = track {
            add(&mut out.entry(track).or_default()[kind]);
        }
    };
    for (id, entity) in after {
        match before.get(id) {
            None => count(track_of(new, entity), |c| c.added += 1),
            Some(was) if was != entity || !is_same(id) => {
                count(track_of(new, entity), |c| c.changed += 1);
            }
            Some(_) => {}
        }
    }
    for (_, entity) in before.iter().filter(|(id, _)| !after.contains_key(id)) {
        count(track_of(old, entity), |c| c.removed += 1);
    }
}

/// `{ "song": …, "tracks": […] }`: only what changed, tracks in the order of the song.
pub fn summary(plan: &Plan) -> Value {
    let (old, new) = (project::view(&plan.base), project::view(&plan.desired));
    let states = (&old, &new);
    let mut tracks = ByTrack::new();
    let clip_track = |s: &SongState, id: &EntityId| s.clips.get(id).map(|c| c.track_id);
    compare(
        &mut tracks,
        0,
        &old.clips,
        &new.clips,
        |_, c| Some(c.track_id),
        states,
        |_| true,
    );
    compare(
        &mut tracks,
        1,
        &old.notes,
        &new.notes,
        |s, n| clip_track(s, &n.clip_id),
        states,
        |_| true,
    );
    compare(
        &mut tracks,
        2,
        &old.automation_points,
        &new.automation_points,
        |s, p| target_track(s, &p.target),
        states,
        |_| true,
    );
    // The parameters and pad samples of a plugin belong to it.
    let touched: BTreeSet<EntityId> = plan
        .writes
        .iter()
        .filter(|(key, _)| matches!(key.table, TableId::PluginParam | TableId::PadSample))
        .map(|(key, _)| key.entity_id)
        .collect();
    let untouched = |id: &EntityId| !touched.contains(id);
    compare(
        &mut tracks,
        3,
        &old.plugins,
        &new.plugins,
        |_, p| Some(p.track_id),
        states,
        untouched,
    );
    compare(
        &mut tracks,
        4,
        &old.routes,
        &new.routes,
        |_, r| Some(r.src_track_id),
        states,
        |_| true,
    );

    let mut song_settings: Vec<String> = Vec::new();
    let mut settings: BTreeMap<EntityId, Vec<String>> = BTreeMap::new();
    for (key, _) in &plan.writes {
        let name = || field_name(key, &plan.desired);
        match key.table {
            TableId::SongMeta => song_settings.push(name()),
            TableId::Track => {
                tracks.entry(key.entity_id).or_default();
                let id = &key.entity_id;
                if old.tracks.contains_key(id) && new.tracks.contains_key(id) {
                    settings.entry(*id).or_default().push(name());
                }
            }
            _ => {}
        }
    }
    let mut tempo = ByTrack::new();
    let no_track = Some(EntityId::NIL);
    compare(
        &mut tempo,
        0,
        &old.tempo_events,
        &new.tempo_events,
        |_, _| no_track,
        states,
        |_| true,
    );
    let tempo = tempo.remove(&EntityId::NIL).map_or(Change::NONE, |c| c[0]);
    let mut markers = ByTrack::new();
    compare(
        &mut markers,
        0,
        &old.markers,
        &new.markers,
        |_, _| no_track,
        states,
        |_| true,
    );
    let markers = markers
        .remove(&EntityId::NIL)
        .map_or(Change::NONE, |c| c[0]);

    let mut grooves = ByTrack::new();
    compare(
        &mut grooves,
        0,
        &old.grooves,
        &new.grooves,
        |_, _| no_track,
        states,
        |_| true,
    );
    let grooves = grooves
        .remove(&EntityId::NIL)
        .map_or(Change::NONE, |c| c[0]);

    let track = |id: &EntityId| new.tracks.get(id).or(old.tracks.get(id));
    let mut order: Vec<EntityId> = tracks.keys().copied().collect();
    order.sort_by_key(|id| (track(id).map(|t| t.rank.clone()), *id));
    let rows: Vec<Value> = order
        .iter()
        .map(|id| {
            let change = match (old.tracks.contains_key(id), new.tracks.contains_key(id)) {
                (false, true) => "added",
                (true, false) => "removed",
                _ => "changed",
            };
            let mut row = json!({
                "track_id": id,
                "name": track(id).map(|t| &t.name),
                "change": change,
                "settings": settings.get(id).map_or(&[][..], Vec::as_slice),
            });
            for ((key, _), change) in KINDS.iter().zip(tracks[id]) {
                row[key] = change.json();
            }
            row
        })
        .collect();
    json!({
        "song": {
            "settings": song_settings,
            "tempo_events": tempo.json(),
            "markers": markers.json(),
            "grooves": grooves.json(),
        },
        "tracks": rows,
    })
}

/// One line for the song, if it changed, and one for each track.
pub fn lines(summary: &Value) -> Vec<String> {
    let change = |v: &Value| {
        let n = |key: &str| v[key].as_u64().unwrap_or(0) as usize;
        Change {
            added: n("added"),
            changed: n("changed"),
            removed: n("removed"),
        }
    };
    let settings = |v: &Value| {
        let names = v["settings"].as_array().into_iter().flatten();
        let names: Vec<&str> = names.filter_map(Value::as_str).collect();
        (!names.is_empty()).then(|| format!("{} changed", names.join(", ")))
    };
    let mut out = Vec::new();
    let song = &summary["song"];
    let parts: Vec<String> = settings(song)
        .into_iter()
        .chain(change(&song["tempo_events"]).text("tempo event"))
        .chain(change(&song["markers"]).text("marker"))
        .chain(change(&song["grooves"]).text("groove"))
        .collect();
    if !parts.is_empty() {
        out.push(format!("Song: {}", parts.join("; ")));
    }
    for row in summary["tracks"].as_array().into_iter().flatten() {
        let parts: Vec<String> = settings(row)
            .into_iter()
            .chain(
                KINDS
                    .iter()
                    .filter_map(|(key, noun)| change(&row[*key]).text(noun)),
            )
            .collect();
        let name = safe(row["name"].as_str().unwrap_or("?"));
        let note = match row["change"].as_str() {
            Some("added") => " (new track)",
            Some("removed") => " (track removed)",
            _ => "",
        };
        let colon = if parts.is_empty() { "" } else { ": " };
        out.push(format!("{name}{note}{colon}{}", parts.join("; ")));
    }
    out
}
