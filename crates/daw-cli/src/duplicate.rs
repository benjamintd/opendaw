//! `daw duplicate`: copies a range of bars to another place (PRD 0017 §3.5).
//!
//! The copy sounds like the original section, and nothing outside of it changes:
//! - A clip that crosses an edge of the range is cut there, in the copy only.
//! - Automation keeps its values up to the start of the copy, and gets them back after its end.
//! - A clip of a copied track that is in the way is an error, never deleted or doubled. So is
//!   automation of a copied lane, except on the first tick, where an earlier copy ends.

use crate::audio::bar_start_tick;
use crate::diff::{Write, new_clip_writes, new_note_write, new_point_writes};
use crate::error::{CliError, Result};
use crate::fsio;
use crate::output::{Output, counted, safe};
use crate::parse::find_track;
use crate::project::{self, target_track};
use crate::sync::{check_label, push_locked};
use crate::workspace::{Workspace, require_root};
use daw_crdt::{CellKey, CellValue, TableId, automation_field};
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, MAX_MIDI_VALUE, MAX_SONG_SAMPLES};
use daw_model::plugins::URI_BUILTIN_DRUMS;
use daw_model::{
    AutomationCurve, AutomationPoint, AutomationTarget, Clip, ClipKind, EntityId, FiniteF32, Note,
    PluginCategory, SongState, TempoMap, TimelinePos, find_builtin,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

/// Audio rarely ends exactly on a bar line. Less than this (1 ms) across an edge doesn't count.
const EDGE_TOLERANCE_SAMPLES: u64 = CANONICAL_SAMPLE_RATE_HZ as u64 / 1_000;
/// At most this many clips or lanes in the way are listed.
const MAX_LISTED: usize = 10;

pub struct DuplicateArgs<'a> {
    /// 1-based, end-exclusive.
    pub bars: (u64, u64),
    pub to_bar: u64,
    pub transpose: i32,
    /// Names or ids; all tracks if empty.
    pub tracks: &'a [String],
    /// `Some(label)` pushes right away.
    pub push: Option<&'a str>,
}

/// Where the copy comes from and goes to. The bars of a song are all equally long.
struct Section {
    from_tick: u64,
    end_tick: u64,
    to_tick: u64,
    tempo: TempoMap,
}

impl Section {
    fn new(v: &SongState, args: &DuplicateArgs<'_>) -> Result<Self> {
        let section = Self {
            from_tick: bar_start_tick(&v.meta, args.bars.0)?,
            end_tick: bar_start_tick(&v.meta, args.bars.1)?,
            to_tick: bar_start_tick(&v.meta, args.to_bar)?,
            tempo: TempoMap::from_events(&v.tempo_events),
        };
        let last = section
            .to_tick
            .saturating_add(section.end_tick - section.from_tick)
            .max(section.end_tick);
        let last_sample = section.tempo.tick_to_sample(last);
        if !last_sample.is_ok_and(|s| s <= MAX_SONG_SAMPLES) {
            return Err(CliError::invalid(
                "invalid_range",
                "the copy would end past the maximum song length",
            ));
        }
        Ok(section)
    }

    fn to_end_tick(&self) -> u64 {
        self.to_tick + (self.end_tick - self.from_tick)
    }

    fn moved(&self, tick: u64) -> u64 {
        tick - self.from_tick + self.to_tick
    }

    fn sample(&self, tick: u64) -> u64 {
        self.tempo.tick_to_sample(tick).unwrap_or(MAX_SONG_SAMPLES)
    }

    /// Whether `start..end`, in samples, reaches into the ticks `from..to`.
    fn overlaps(&self, (start, end): (u64, u64), from: u64, to: u64) -> bool {
        start + EDGE_TOLERANCE_SAMPLES < self.sample(to)
            && end > self.sample(from) + EDGE_TOLERANCE_SAMPLES
    }

    fn extent(&self, clip: &Clip) -> (u64, u64) {
        let start = match clip.start {
            TimelinePos::Samples(s) => s,
            TimelinePos::Ticks(t) => self.sample(t),
        };
        let end = match clip.kind {
            ClipKind::Audio { length_samples, .. } => start.saturating_add(length_samples),
            ClipKind::Midi { length_ticks, .. } => {
                self.sample(self.start_tick(clip).saturating_add(length_ticks))
            }
        };
        (start, end)
    }

    fn start_tick(&self, clip: &Clip) -> u64 {
        match clip.start {
            TimelinePos::Ticks(t) => t,
            TimelinePos::Samples(s) => self.tempo.sample_to_tick(s),
        }
    }

    /// The part of `clip` in the range at its new place, or `None` if there is none. The notes
    /// are the ones to copy, on their new places in the clip.
    fn copy_clip(&self, clip: &Clip, notes: &[Note]) -> Option<(Clip, Vec<Note>, bool)> {
        let mut copy = clip.clone();
        match &mut copy.kind {
            ClipKind::Midi {
                length_ticks,
                offset_ticks,
            } => {
                let start = self.start_tick(clip);
                let end = start.saturating_add(*length_ticks);
                let (from, to) = (start.max(self.from_tick), end.min(self.end_tick));
                if from >= to {
                    return None;
                }
                copy.start = TimelinePos::Ticks(self.moved(from));
                if (from, to) == (start, end) {
                    return Some((copy, notes.to_vec(), false));
                }
                // Only a note that starts in the window sounds. The part begins at its first tick,
                // so that positions in it count from its start.
                let window = *offset_ticks + (from - start)..*offset_ticks + (to - start);
                let notes = notes
                    .iter()
                    .filter(|n| window.contains(&u64::from(n.start_tick)))
                    .map(|n| Note {
                        start_tick: (u64::from(n.start_tick) - window.start) as u32,
                        ..*n
                    })
                    .collect();
                *length_ticks = to - from;
                *offset_ticks = 0;
                Some((copy, notes, true))
            }
            ClipKind::Audio {
                asset_offset_samples,
                length_samples,
                fade_in_samples,
                fade_out_samples,
                ..
            } => {
                let extent = self.extent(clip);
                if !self.overlaps(extent, self.from_tick, self.end_tick) {
                    return None;
                }
                let range = (self.sample(self.from_tick), self.sample(self.end_tick));
                let cut_start = extent.0 + EDGE_TOLERANCE_SAMPLES < range.0;
                let cut_end = extent.1 > range.1 + EDGE_TOLERANCE_SAMPLES;
                copy.start = match clip.start {
                    TimelinePos::Ticks(t) if !cut_start => {
                        TimelinePos::Ticks(self.moved(t.max(self.from_tick)))
                    }
                    TimelinePos::Ticks(_) => TimelinePos::Ticks(self.to_tick),
                    // Recordings keep their distance in time, and so stay together.
                    TimelinePos::Samples(s) => {
                        TimelinePos::Samples(self.sample(self.to_tick) + s.saturating_sub(range.0))
                    }
                };
                if cut_end {
                    *length_samples -= extent.1 - range.1;
                    *fade_out_samples = 0;
                }
                if cut_start {
                    let gone = range.0 - extent.0;
                    *asset_offset_samples += gone;
                    *length_samples -= gone;
                    *fade_in_samples = 0;
                }
                let length = u32::try_from(*length_samples).unwrap_or(u32::MAX);
                *fade_in_samples = (*fade_in_samples).min(length);
                *fade_out_samples = (*fade_out_samples).min(length - *fade_in_samples);
                Some((copy, Vec::new(), cut_start || cut_end))
            }
        }
    }
}

/// The points of one target by tick. On equal ticks the highest id counts, as in the compiler.
type Lane = BTreeMap<u64, (EntityId, AutomationPoint)>;

/// The value at `tick` and the curve that leads on from there. Mirrors the engine: a lane holds
/// its first value before it, and its last one after it.
fn lane_at(lane: &Lane, tick: u64) -> Option<(FiniteF32, AutomationCurve)> {
    let hold = AutomationCurve::Step;
    let next = lane.range(tick + 1..).next();
    let Some((&at, (_, point))) = lane.range(..=tick).next_back() else {
        return next.map(|(_, (_, p))| (p.value, hold));
    };
    let Some((&next_at, (_, next))) = next else {
        return Some((point.value, hold));
    };
    let t = point
        .curve
        .shape((tick - at) as f64 / (next_at - at) as f64);
    let (a, b) = (f64::from(point.value.get()), f64::from(next.value.get()));
    let value = FiniteF32::new((a + (b - a) * t) as f32).unwrap_or(point.value);
    Some((value, point.curve))
}

/// Whether the lane has a point in the section, or moves through it. A lane that only holds a value
/// there is not a part of the section.
fn has_automation(section: &Section, lane: &Lane) -> bool {
    let value = |tick| lane_at(lane, tick).map(|(value, _)| value);
    lane.range(section.from_tick..section.end_tick)
        .next()
        .is_some()
        || value(section.from_tick) != value(section.end_tick - 1)
}

/// The points that copy the section of a lane. Around them go those that keep the values
/// outside of the copy, except inside a curved segment: its parts only start and end right.
fn copy_lane(section: &Section, lane: &Lane) -> Vec<AutomationPoint> {
    let mut points = BTreeMap::new();
    let mut put = |tick, target, value, curve| {
        points.entry(tick).or_insert(AutomationPoint {
            target,
            tick,
            value,
            curve,
            deleted: false,
        });
    };
    let (from, end) = (section.from_tick, section.end_tick);
    let (to, to_end) = (section.to_tick, section.to_end_tick());
    for (&tick, (_, p)) in lane.range(from..end) {
        // The last value of the lane holds. In the copy there is something to move on to.
        let is_last = lane.range(tick + 1..).next().is_none();
        let curve = if is_last {
            AutomationCurve::Step
        } else {
            p.curve
        };
        put(section.moved(tick), p.target, p.value, curve);
    }
    let Some((_, (_, any))) = lane.first_key_value() else {
        return Vec::new();
    };
    let target = any.target;
    if let Some((value, curve)) = lane_at(lane, from) {
        put(to, target, value, curve);
    }
    // A ramp out of the section stops where it would be on the last tick.
    if let Some((value, curve)) = lane_at(lane, end - 1)
        && curve != AutomationCurve::Step
    {
        put(to_end - 1, target, value, AutomationCurve::Step);
    }
    // From the end on, the lane is what it was.
    if !lane.contains_key(&to_end)
        && let Some((value, curve)) = lane_at(lane, to_end)
    {
        put(to_end, target, value, curve);
    }
    if let Some(before) = to.checked_sub(1)
        && !lane.contains_key(&before)
        && let Some((value, _)) = lane_at(lane, before)
        && lane
            .range(..to)
            .next_back()
            .is_none_or(|(_, (_, p))| p.curve != AutomationCurve::Step)
    {
        put(before, target, value, AutomationCurve::Step);
    }
    points.into_values().collect()
}

/// The first active instrument of the track decides, as in the web app.
fn plays_drums(v: &SongState, track_id: EntityId) -> bool {
    let instrument = v
        .plugins
        .iter()
        .filter(|(_, p)| {
            p.track_id == track_id
                && find_builtin(&p.plugin_uri)
                    .is_some_and(|d| d.category == PluginCategory::Instrument)
        })
        .min_by_key(|(id, p)| (p.bypass, p.slot_rank.clone(), **id));
    instrument.is_some_and(|(_, p)| p.plugin_uri == URI_BUILTIN_DRUMS)
}

fn transposed(note: Note, by: i32, clip: &Clip) -> Result<Note> {
    let pitch = i32::from(note.pitch) + by;
    match u8::try_from(pitch) {
        Ok(pitch) if pitch <= MAX_MIDI_VALUE => Ok(Note { pitch, ..note }),
        _ => Err(CliError::invalid(
            "pitch_out_of_range",
            format!(
                "transposing pitch {} in clip {:?} by {by} gives {pitch}, outside 0..=127",
                note.pitch, clip.name
            ),
        )),
    }
}

#[derive(Default)]
struct Counts {
    clips: usize,
    cut_clips: usize,
    notes: usize,
    automation_points: usize,
    transposed: bool,
}

/// What `duplicate` does to a song, before anything is written.
struct Copy {
    writes: Vec<Write>,
    tracks: BTreeMap<EntityId, Counts>,
}

fn plan_copy(v: &SongState, section: &Section, args: &DuplicateArgs<'_>) -> Result<Copy> {
    let wanted: BTreeSet<EntityId> = args
        .tracks
        .iter()
        .map(|name| find_track(name, &v.tracks))
        .collect::<Result<_>>()?;
    let is_wanted = |id: &EntityId| wanted.is_empty() || wanted.contains(id);
    let mut notes: BTreeMap<EntityId, Vec<Note>> = BTreeMap::new();
    for note in v.notes.values() {
        notes.entry(note.clip_id).or_default().push(*note);
    }

    let mut writes = Vec::new();
    let mut tracks: BTreeMap<EntityId, Counts> = BTreeMap::new();
    let mut in_the_way: Vec<String> = Vec::new();
    let track_name = |id: &EntityId| v.tracks.get(id).map_or("", |t| t.name.as_str());

    let mut copies: Vec<(EntityId, Clip)> = Vec::new();
    for (id, clip) in v.clips.iter().filter(|(_, c)| is_wanted(&c.track_id)) {
        let from = notes.get(id).map_or(&[][..], Vec::as_slice);
        let Some((copy, copied_notes, is_cut)) = section.copy_clip(clip, from) else {
            continue;
        };
        let counts = tracks.entry(clip.track_id).or_default();
        let is_midi = matches!(clip.kind, ClipKind::Midi { .. });
        let transpose = args.transpose != 0 && is_midi && !plays_drums(v, clip.track_id);
        counts.transposed |= transpose;
        counts.clips += 1;
        counts.cut_clips += usize::from(is_cut);
        counts.notes += copied_notes.len();
        let clip_id = fsio::new_id()?;
        writes.extend(new_clip_writes(clip_id, &copy));
        for note in copied_notes {
            let note = Note { clip_id, ..note };
            let note = match transpose {
                true => transposed(note, args.transpose, clip)?,
                false => note,
            };
            writes.push(new_note_write(fsio::new_id()?, note));
        }
        copies.push((clip.track_id, copy));
    }
    for (id, clip) in &v.clips {
        let (start, end) = section.extent(clip);
        let is_hit = copies.iter().any(|(track_id, copy)| {
            let (copy_start, copy_end) = section.extent(copy);
            *track_id == clip.track_id
                && start + EDGE_TOLERANCE_SAMPLES < copy_end
                && end > copy_start + EDGE_TOLERANCE_SAMPLES
        });
        if is_hit {
            let track = track_name(&clip.track_id);
            in_the_way.push(format!("clip {:?} ({id}) on {track:?}", clip.name));
        }
    }

    let mut lanes: BTreeMap<AutomationTarget, Lane> = BTreeMap::new();
    for (&id, point) in &v.automation_points {
        // In order of ids, so the highest one stays.
        let lane = lanes.entry(point.target).or_default();
        lane.insert(point.tick, (id, point.clone()));
    }
    for (target, lane) in &lanes {
        let Some(track_id) = target_track(v, target).filter(is_wanted) else {
            continue;
        };
        if !has_automation(section, lane) {
            continue;
        }
        let (to, to_end) = (section.to_tick, section.to_end_tick());
        if lane.range(to + 1..to_end).next().is_some() {
            in_the_way.push(format!("automation on {:?}", track_name(&track_id)));
            continue;
        }
        let copies = copy_lane(section, lane);
        tracks.entry(track_id).or_default().automation_points += copies.len();
        for point in copies {
            writes.extend(new_point_writes(fsio::new_id()?, &point));
        }
        // All on this tick, also those that a higher id hides.
        let replaced = v
            .automation_points
            .iter()
            .filter(|(_, p)| p.target == *target && p.tick == to);
        for (&id, _) in replaced {
            let key = CellKey::new(TableId::Automation, id, automation_field::DELETED);
            writes.push((key, CellValue::Bool(true)));
        }
    }

    if !in_the_way.is_empty() {
        in_the_way.dedup();
        let listed: Vec<&str> = in_the_way
            .iter()
            .take(MAX_LISTED)
            .map(String::as_str)
            .collect();
        let end = args.to_bar + (args.bars.1 - args.bars.0);
        return Err(CliError::invalid(
            "destination_occupied",
            safe(&format!(
                "bars {}..{end} are not empty: {}; remove what is there, or choose other bars or tracks",
                args.to_bar,
                listed.join(", ")
            )),
        )
        .with_details(json!({ "in_the_way": listed, "count": in_the_way.len() })));
    }
    if writes.is_empty() {
        return Err(CliError::invalid(
            "nothing_to_copy",
            format!(
                "bars {}..{} hold no clips and no automation on these tracks",
                args.bars.0, args.bars.1
            ),
        ));
    }
    Ok(Copy { writes, tracks })
}

pub fn duplicate(start: &Path, args: &DuplicateArgs<'_>) -> Result<Output> {
    if let Some(label) = args.push {
        check_label(label)?;
    }
    let root = require_root(start)?;
    let _lock = Workspace::lock(&root, true)?;
    let mut ws = Workspace::load(&root)?;
    let plan = ws.plan()?;
    let view = project::view(&plan.desired);
    let section = Section::new(&view, args)?;
    let copy = plan_copy(&view, &section, args)?;
    // No limit here: the copy only changes files, and `push` divides what is too much for one batch.
    let next = ws.apply_local_edit(&plan, &copy.writes, None, usize::MAX)?;

    let total = |count: fn(&Counts) -> usize| copy.tracks.values().map(count).sum::<usize>();
    let (clips, notes) = (total(|c| c.clips), total(|c| c.notes));
    let points = total(|c| c.automation_points);
    let tracks: Vec<Value> = copy
        .tracks
        .iter()
        .map(|(id, c)| {
            json!({
                "id": id,
                "name": view.tracks[id].name,
                "clips": c.clips,
                "cut_clips": c.cut_clips,
                "notes": c.notes,
                "automation_points": c.automation_points,
                "transposed": c.transposed,
            })
        })
        .collect();
    let to_end = args.to_bar + (args.bars.1 - args.bars.0);
    let mut data = json!({
        "bars": [args.bars.0, args.bars.1],
        "to_bars": [args.to_bar, to_end],
        "transpose": args.transpose,
        "clips": clips,
        "notes": notes,
        "automation_points": points,
        "tracks": tracks,
        "write_count": next.writes.len(),
        "push": null,
    });
    let mut text = format!(
        "Copied bars {}..{} to {}..{to_end} on {}: {}, {}, {}",
        args.bars.0,
        args.bars.1,
        args.to_bar,
        counted(copy.tracks.len(), "track"),
        counted(clips, "clip"),
        counted(notes, "note"),
        counted(points, "automation point")
    );
    if args.transpose != 0 {
        let kept: Vec<String> = copy
            .tracks
            .iter()
            .filter(|(_, c)| c.clips > 0 && !c.transposed)
            .map(|(id, _)| safe(&view.tracks[id].name))
            .collect();
        if !kept.is_empty() {
            text.push_str(&format!("\nNot transposed: {}", kept.join(", ")));
        }
    }
    if let Some(label) = args.push {
        let pushed = push_locked(&mut ws, label)?;
        text.push_str(&format!("\n{}", pushed.text));
        data["push"] = pushed.data;
    }
    Ok(Output::new(data, text))
}
