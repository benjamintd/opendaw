//! Grooves (PRD 0020): the integer transform that the compiler and `daw groove commit` share, and
//! the factory grooves for the web app and `daw`.
//!
//! To add a factory groove, append it to [`factory_grooves`] and run
//! `UPDATE_VECTORS=1 cargo test -p daw-model`, which rewrites the web app's copy. Applying one
//! copies it into the song, so changing one here never changes a song.

use crate::entities::{ClipKind, Groove, GrooveMode, GrooveStep, Note, SongState, Track};
use crate::limits::{MAX_GROOVE_RANDOM_TICKS, MAX_MIDI_VALUE, MAX_SONG_TICKS};
use crate::timebase::TempoMap;
use crate::types::{EntityId, Tick, TimelinePos};
use serde::Serialize;

/// 100% in basis points.
pub const FULL_BP: u16 = 10_000;

/// The part of a MIDI clip that plays, and where.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct ClipWindow {
    /// Song tick of the clip's start.
    pub start_tick: Tick,
    /// Content tick that plays there.
    pub offset_ticks: Tick,
    pub length_ticks: Tick,
}

/// The groove that a track plays, if any. One that is deleted or missing means straight timing,
/// not the song's default.
pub fn effective_groove<'a>(song: &'a SongState, track: &Track) -> Option<&'a Groove> {
    let id = match track.groove_mode {
        GrooveMode::Inherit => song.meta.default_groove_id?,
        GrooveMode::None => return None,
        GrooveMode::Custom(id) => id,
    };
    song.grooves.get(&id).filter(|groove| !groove.deleted)
}

/// Song tick and velocity of a note after the groove (PRD 0020 §2.3).
pub fn groove_note(
    groove: &Groove,
    amount_bp: u16,
    note_id: EntityId,
    tick: Tick,
    velocity: u8,
) -> (Tick, u8) {
    let base = u64::from(groove.base_ticks);
    if base == 0 || groove.steps.is_empty() {
        return (tick, velocity);
    }
    let full = i64::from(FULL_BP);
    let amount = i64::from(amount_bp);
    let tick = tick.min(MAX_SONG_TICKS);

    let grid_idx = (tick + base / 2) / base;
    let step = groove.steps[(grid_idx % groove.steps.len() as u64) as usize];
    let from_grid = (grid_idx * base) as i64 - tick as i64;
    let quantized = tick as i64 + from_grid * i64::from(groove.quantize_bp) / full;

    let timing_bp = i64::from(groove.timing_bp) * amount / full;
    let timing_shift = i64::from(step.tick_offset) * timing_bp / full;

    let random_bp = i64::from(groove.random_bp) * amount / full;
    let random_shift =
        random_bp_of(note_id, grid_idx) * MAX_GROOVE_RANDOM_TICKS * random_bp / (full * full);

    let velocity_bp = i64::from(groove.velocity_bp) * amount / full;
    let velocity_shift = i64::from(step.velocity_delta) * velocity_bp / full;

    let tick = (quantized + timing_shift + random_shift).clamp(0, MAX_SONG_TICKS as i64);
    let velocity = (i64::from(velocity) + velocity_shift).clamp(1, i64::from(MAX_MIDI_VALUE));
    (tick as Tick, velocity as u8)
}

/// Content tick and velocity of a clip's note after the groove, or `None` if the note is silent
/// because it starts outside the window. The new start stays inside the window, so storing the
/// result and playing it straight sounds the same.
pub fn groove_clip_note(
    groove: &Groove,
    amount_bp: u16,
    note_id: EntityId,
    note: &Note,
    window: ClipWindow,
) -> Option<(u32, u8)> {
    let into_clip = u64::from(note.start_tick).checked_sub(window.offset_ticks)?;
    let last = window.length_ticks.checked_sub(1)?;
    let tick = window.start_tick.checked_add(into_clip)?;
    if into_clip > last || tick > MAX_SONG_TICKS {
        return None;
    }
    let (tick, velocity) = groove_note(groove, amount_bp, note_id, tick, note.velocity);
    let into_clip = tick.saturating_sub(window.start_tick).min(last);
    let start = (window.offset_ticks + into_clip).min(MAX_SONG_TICKS);
    Some((start as u32, velocity))
}

/// The notes of a track as its groove plays them, muted clips included, or `None` if it has no
/// groove. Notes that start outside the window of their clip are left out.
pub fn grooved_notes(
    song: &SongState,
    track_id: EntityId,
    tempo: &TempoMap,
) -> Option<Vec<(EntityId, Note)>> {
    let groove = effective_groove(song, song.tracks.get(&track_id)?)?;
    let amount = song.meta.groove_amount_bp;
    let played = song.notes.iter().filter_map(|(&note_id, note)| {
        let clip = song.clips.get(&note.clip_id)?;
        let ClipKind::Midi {
            length_ticks,
            offset_ticks,
        } = clip.kind
        else {
            return None;
        };
        if note.deleted || clip.deleted || clip.track_id != track_id {
            return None;
        }
        let window = ClipWindow {
            start_tick: match clip.start {
                TimelinePos::Ticks(tick) => tick,
                TimelinePos::Samples(sample) => tempo.sample_to_tick(sample),
            },
            offset_ticks,
            length_ticks,
        };
        let (start_tick, velocity) = groove_clip_note(groove, amount, note_id, note, window)?;
        let played = Note {
            start_tick,
            velocity,
            ..*note
        };
        Some((note_id, played))
    });
    Some(played.collect())
}

/// Pseudorandom value of a note at a grid position, evenly spread over `-10_000..=10_000`.
fn random_bp_of(note_id: EntityId, grid_idx: u64) -> i64 {
    let bytes = note_id.as_bytes();
    let (mut high, mut low) = ([0; 8], [0; 8]);
    high.copy_from_slice(&bytes[..8]);
    low.copy_from_slice(&bytes[8..]);
    let hash = split_mix(split_mix(u64::from_be_bytes(high)) ^ u64::from_be_bytes(low));
    let hash = split_mix(hash ^ grid_idx);
    (hash % (2 * u64::from(FULL_BP) + 1)) as i64 - i64::from(FULL_BP)
}

/// One output of `SplitMix64` for the given state.
fn split_mix(state: u64) -> u64 {
    let z = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
    let z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    let z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

/// A groove that every song can copy into its pool.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct FactoryGroove {
    /// Folder in a browser.
    pub category: &'static str,
    #[serde(flatten)]
    pub groove: Groove,
}

const N32: u16 = 120;
const N16: u16 = 240;
const N8: u16 = 480;

fn factory(
    category: &'static str,
    name: &str,
    base_ticks: u16,
    random_bp: u16,
    steps: Vec<(i16, i8)>,
) -> FactoryGroove {
    FactoryGroove {
        category,
        groove: Groove {
            name: name.to_string(),
            base_ticks,
            steps: steps
                .into_iter()
                .map(|(tick_offset, velocity_delta)| GrooveStep {
                    tick_offset,
                    velocity_delta,
                })
                .collect(),
            quantize_bp: 0,
            timing_bp: FULL_BP,
            random_bp,
            velocity_bp: FULL_BP as i16,
            deleted: false,
        },
    }
}

/// Delay of every second step when the first of a pair takes `percent` of it, to the nearest tick.
fn swing(base_ticks: u16, percent: u16) -> i16 {
    let pair = 2 * u32::from(base_ticks);
    ((pair * u32::from(percent) + 50) / 100) as i16 - base_ticks as i16
}

/// Swing over one bar of four beats, with accents that repeat over it.
fn swung(base_ticks: u16, percent: u16, accents: &[i8]) -> Vec<(i16, i8)> {
    let late = swing(base_ticks, percent);
    (0..3_840 / base_ticks)
        .map(usize::from)
        .map(|i| {
            (
                if i % 2 == 1 { late } else { 0 },
                accents[i % accents.len()],
            )
        })
        .collect()
}

/// About 20 grooves made from formulas and hand-picked offsets (PRD 0020 §2.5).
pub fn factory_grooves() -> Vec<FactoryGroove> {
    // Beats 2 and 4 a little louder, the notes between the eighths a little softer.
    const BACKBEAT: [i8; 8] = [0, -6, -2, -6, 6, -6, -2, -6];
    const EIGHTHS: [i8; 4] = [0, -8, 6, -8];

    let mut out = Vec::new();
    for percent in [54, 58, 62, 66, 70] {
        let name = format!("MPC 16 Swing {percent}");
        let steps = swung(N16, percent, &BACKBEAT);
        out.push(factory("MPC", &name, N16, 0, steps));
    }
    for percent in [56, 62, 68] {
        let name = format!("MPC 8 Swing {percent}");
        let steps = swung(N8, percent, &EIGHTHS);
        out.push(factory("MPC", &name, N8, 0, steps));
    }

    // A coarse clock: steps land on multiples of 1/96 note (40 ticks), some of them late.
    let crunch = [
        (0, 8),
        (40, -10),
        (0, -4),
        (40, -6),
        (0, 10),
        (40, -10),
        (0, -4),
        (0, -6),
    ];
    // A sixth and a half of the way from straight (50%) to a triplet (66.7%).
    let triplet = N16 as i16 / 3;
    out.push(factory(
        "Machines",
        "SP-1200 Crunch 16",
        N16,
        0,
        crunch.to_vec(),
    ));
    for (name, sixths) in [("Logic 16 Swing B", 1), ("Logic 16 Swing D", 3)] {
        let late = triplet * sixths / 6;
        out.push(factory("Machines", name, N16, 0, vec![(0, 0), (late, 0)]));
    }
    // Plays straight eighths as the first and last third of a beat.
    let shuffle = vec![(0, 0), (N8 as i16 / 3, -12), (0, 6), (N8 as i16 / 3, -12)];
    out.push(factory("Machines", "Triplet Shuffle", N8, 0, shuffle));

    // Two bars. The backbeat drags, the last sixteenths rush, and the second bar leans further.
    let drunk = (0..32i16)
        .map(|i| {
            let bar = i / 16;
            match i % 8 {
                0 => (bar * 6, 4),
                1 => (34 + bar * 10, -22),
                2 => (-8, -6),
                3 => (22, -26),
                4 => (26 + bar * 8, 8),
                5 => (44 - bar * 6, -24),
                6 => (12, -8),
                _ => (-14 + bar * 20, -18),
            }
        })
        .collect();
    out.push(factory("Pocket", "Dilla Drunk Pocket", N16, 1_500, drunk));
    let every_quarter = |quarter: [(i16, i8); 4]| -> Vec<(i16, i8)> {
        quarter
            .into_iter()
            .flat_map(|beat| [beat, (0, 0), (0, 0), (0, 0)])
            .collect()
    };
    let laid_back = every_quarter([(0, 0), (18, 4), (0, 0), (18, 4)]);
    out.push(factory("Pocket", "Laid-Back Snare", N16, 0, laid_back));
    let pushed = vec![(-10, 4), (-10, -4)];
    out.push(factory("Pocket", "Pushed Rush", N16, 0, pushed));
    let funk = [
        (0, 14),
        (6, -30),
        (0, -8),
        (8, 6),
        (4, 12),
        (6, -34),
        (0, -10),
        (8, 2),
        (0, -6),
        (6, -30),
        (-4, 10),
        (8, -26),
        (4, 14),
        (6, -34),
        (0, -4),
        (8, -20),
    ];
    out.push(factory(
        "Pocket",
        "Funk 16th Ghost",
        N16,
        500,
        funk.to_vec(),
    ));

    // Accents on the bossa nova clave, over one bar.
    let clave = (0..16)
        .map(|i| {
            let hit = matches!(i, 0 | 3 | 6 | 10 | 13);
            let late = if i % 4 == 3 { 10 } else { 0 };
            (late, if hit { 12 } else { -10 })
        })
        .collect();
    out.push(factory("World", "Bossa Clave 16", N16, 0, clave));
    // Twelve-pulse feel in 4/4: the "and" pushes and the last sixteenth waits.
    let afrobeat = vec![(0, 6), (20, -14), (-6, 8), (28, -10)];
    out.push(factory("World", "Afrobeat Bounce", N16, 400, afrobeat));
    // Swung 16ths, with the offbeat eighth, where the open hat is, as the loudest step.
    let late = swing(N16, 57);
    let garage = vec![(0, 0), (late, -16), (4, 10), (late + 6, -10)];
    out.push(factory("World", "House Garage 16", N16, 0, garage));

    // Nothing but small irregularities, on the finest grid so that fills get them too.
    let subtle = [2, -5, -1, -4, 0, -6, 1, -3]
        .map(|velocity| (0, velocity))
        .to_vec();
    out.push(factory("Humanize", "Humanize Subtle", N32, 2_500, subtle));
    out
}

pub fn factory_groove(name: &str) -> Option<FactoryGroove> {
    factory_grooves()
        .into_iter()
        .find(|f| f.groove.name.eq_ignore_ascii_case(name))
}
