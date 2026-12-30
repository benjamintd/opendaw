//! Musical words that the TOML files accept next to the exact fields (PRD 0017 §3.5): bars,
//! beats, BPM, note names and drum names. `project` never writes them.

use crate::audio::ticks_per_bar;
use crate::project::pad_keys;
use daw_model::drum_kit::pad_by_key;
use daw_model::limits::{MAX_MIDI_VALUE, MAX_SONG_TICKS};
use daw_model::plugins::{URI_BUILTIN_DRUMS, drum_pad};
use daw_model::{PluginCategory, SongMeta, find_builtin};
use toml::{Table, Value};

pub type Parsed<T> = Result<T, String>;

fn number(value: &Value) -> Parsed<f64> {
    match value {
        Value::Integer(i) => Ok(*i as f64),
        Value::Float(f) if f.is_finite() => Ok(*f),
        _ => Err("must be a finite number".to_string()),
    }
}

fn ticks(count: f64, ticks_each: u64) -> Parsed<u64> {
    if count < 0.0 {
        return Err("must not be negative".to_string());
    }
    let ticks = (count * ticks_each as f64).round();
    if ticks > MAX_SONG_TICKS as f64 {
        return Err("is past the maximum song length".to_string());
    }
    Ok(ticks as u64)
}

/// Tick of a 1-based bar. `2.5` is the middle of bar 2.
pub fn bar_position(meta: &SongMeta, value: &Value) -> Parsed<u64> {
    let bar = number(value)?;
    if bar < 1.0 {
        return Err("bars are numbered from 1".to_string());
    }
    ticks(bar - 1.0, ticks_per_bar(meta))
}

pub fn bar_length(meta: &SongMeta, value: &Value) -> Parsed<u64> {
    ticks(number(value)?, ticks_per_bar(meta))
}

/// Beats are quarter notes in every time signature. Used for lengths and 0-based positions.
pub fn beats(meta: &SongMeta, value: &Value) -> Parsed<u64> {
    ticks(number(value)?, u64::from(meta.ppq))
}

pub fn bpm_milli(value: &Value) -> Parsed<u64> {
    let milli = (number(value)? * 1_000.0).round();
    if (0.0..=f64::from(u32::MAX)).contains(&milli) {
        Ok(milli as u64)
    } else {
        Err("is out of range".to_string())
    }
}

/// Whether the notes of a track file go to a drum machine: its first active instrument decides,
/// as in the web app.
pub fn plays_drums(track: &Table) -> bool {
    let plugins = track.get("plugins").and_then(Value::as_array);
    let instruments: Vec<(&str, bool)> = plugins
        .into_iter()
        .flatten()
        .filter_map(|p| {
            let uri = p.get("plugin_uri")?.as_str()?;
            let bypass = p.get("bypass").and_then(Value::as_bool).unwrap_or(false);
            (find_builtin(uri)?.category == PluginCategory::Instrument).then_some((uri, bypass))
        })
        .collect();
    let first = instruments.iter().find(|(_, bypass)| !bypass);
    first.or(instruments.first()).map(|(uri, _)| *uri) == Some(URI_BUILTIN_DRUMS)
}

/// `D4`, `F#3` or `Bb-1` as a MIDI pitch. C4 is 60, as in the UI.
fn note_name(name: &str) -> Option<u8> {
    let mut rest = name.chars();
    let step = match rest.next()?.to_ascii_uppercase() {
        'C' => 0,
        'D' => 2,
        'E' => 4,
        'F' => 5,
        'G' => 7,
        'A' => 9,
        'B' => 11,
        _ => return None,
    };
    let rest = rest.as_str();
    let (octave, accidental) = if let Some(octave) = rest.strip_prefix(['#', '♯']) {
        (octave, 1)
    } else if let Some(octave) = rest.strip_prefix(['b', '♭']) {
        (octave, -1)
    } else {
        (rest, 0)
    };
    let octave = match octave.strip_prefix('-') {
        Some("1") => -1,
        Some(_) => return None,
        None if octave.len() == 1 => octave.parse::<i32>().ok()?,
        None => return None,
    };
    u8::try_from((octave + 1) * 12 + step + accidental)
        .ok()
        .filter(|pitch| *pitch <= MAX_MIDI_VALUE)
}

/// A pitch by name: a pad on a track that `drums`, or a note.
pub fn pitch(name: &str, drums: bool) -> Parsed<u8> {
    let pad = pad_by_key(name).map(|i| drum_pad::FIRST_PITCH + i as u8);
    if let Some(pitch) = pad.filter(|_| drums).or_else(|| note_name(name)) {
        return Ok(pitch);
    }
    const NOTE: &str = "a MIDI number from 0 to 127 or a note from \"C-1\" to \"G9\", \
         such as \"D4\", \"F#3\" or \"Bb2\" (\"C4\" is 60)";
    Err(if drums {
        format!("{name:?} is not a pitch; use one of {}, {NOTE}", pad_keys())
    } else if pad.is_some() {
        format!(
            "{name:?} is a drum, and this track's instrument is not {URI_BUILTIN_DRUMS}; use {NOTE}"
        )
    } else {
        format!("{name:?} is not a pitch; use {NOTE}")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn note_names_cover_the_midi_range() {
        for (name, midi) in [
            ("C-1", 0),
            ("C4", 60),
            ("d4", 62),
            ("F#3", 54),
            ("G♭3", 54),
            ("Bb2", 46),
            ("bb2", 46),
            ("Cb4", 59),
            ("B#3", 60),
            ("G9", 127),
        ] {
            assert_eq!(pitch(name, false), Ok(midi), "{name}");
        }
        for name in [
            "", "H4", "D", "4", "G#9", "Cb-1", "C10", "C-2", "C--1", "D4 ", "C+4", "é4",
        ] {
            assert!(pitch(name, true).is_err(), "{name}");
        }
    }

    #[test]
    fn drums_have_names_only_on_a_drum_track() {
        assert_eq!(pitch("kick", true), Ok(36));
        assert_eq!(pitch("ride", true), Ok(51));
        assert_eq!(pitch("C2", true), Ok(36));
        let unknown = pitch("cowbell", true).unwrap_err();
        assert!(unknown.contains("hat_closed") && unknown.contains("C4"));
        assert!(pitch("kick", false).unwrap_err().contains("is a drum"));
    }
}
