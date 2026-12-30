//! The parser. Its input is untrusted: every read is checked, each event takes at least one byte,
//! and what it keeps is bounded by the size of the file and by `MAX_NOTES`.

use crate::{MAX_FILE_BYTES, MidiError};
use daw_model::limits::{MAX_NOTES, PPQ};
use std::collections::{BTreeMap, VecDeque};

/// Longest text that is read as a name.
const MAX_TEXT_BYTES: usize = 256;

/// What a file holds, in ticks of `PPQ` per quarter note.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MidiFile {
    pub format: u16,
    /// All tracks, also those without notes.
    pub tracks: Vec<FileTrack>,
    /// In order of ticks; of several on one tick, the last one counts.
    pub tempos: Vec<FileTempo>,
    pub time_signatures: Vec<FileTimeSignature>,
    /// It has controllers, pitch bend or pressure, which are not read.
    pub has_controllers: bool,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct FileTempo {
    pub tick: u64,
    pub us_per_quarter: u32,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct FileTimeSignature {
    pub tick: u64,
    pub num: u8,
    /// `None` if it is too fine for a byte.
    pub den: Option<u8>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FileTrack {
    pub name: Option<String>,
    pub end_tick: u64,
    /// In order of start, pitch and end.
    pub notes: Vec<FileNote>,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct FileNote {
    pub start_tick: u64,
    /// After `start_tick`.
    pub end_tick: u64,
    pub channel: u8,
    pub pitch: u8,
    pub velocity: u8,
}

const CUT_SHORT: MidiError = MidiError::Damaged("it is cut short");

struct Reader<'a> {
    bytes: &'a [u8],
}

impl<'a> Reader<'a> {
    fn take(&mut self, len: usize) -> Result<&'a [u8], MidiError> {
        let (taken, rest) = self.bytes.split_at_checked(len).ok_or(CUT_SHORT)?;
        self.bytes = rest;
        Ok(taken)
    }

    fn u8(&mut self) -> Result<u8, MidiError> {
        Ok(self.take(1)?[0])
    }

    fn u16(&mut self) -> Result<u16, MidiError> {
        let b = self.take(2)?;
        Ok(u16::from_be_bytes([b[0], b[1]]))
    }

    fn u32(&mut self) -> Result<u32, MidiError> {
        let b = self.take(4)?;
        Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }

    /// A variable-length number: 7 bits per byte, 4 bytes at most.
    fn varlen(&mut self) -> Result<u32, MidiError> {
        let mut value = 0;
        for _ in 0..4 {
            let byte = self.u8()?;
            value = value << 7 | u32::from(byte & 0x7F);
            if byte < 0x80 {
                return Ok(value);
            }
        }
        Err(MidiError::Damaged("a number is too long"))
    }

    fn block(&mut self) -> Result<&'a [u8], MidiError> {
        let len = self.varlen()?;
        self.take(len as usize)
    }

    /// The type and content of the next chunk.
    fn chunk(&mut self) -> Result<(&'a [u8], &'a [u8]), MidiError> {
        let kind = self.take(4)?;
        let len = self.u32()?;
        Ok((kind, self.take(len as usize)?))
    }
}

/// A name as the file has it: UTF-8, or else Latin-1.
fn text(bytes: &[u8]) -> Option<String> {
    let bytes = &bytes[..bytes.len().min(MAX_TEXT_BYTES)];
    let text = match std::str::from_utf8(bytes) {
        Ok(text) => text.to_string(),
        // Cut inside a character.
        Err(e) if e.error_len().is_none() => {
            String::from_utf8_lossy(&bytes[..e.valid_up_to()]).into_owned()
        }
        Err(_) => bytes.iter().map(|&b| char::from(b)).collect(),
    };
    let text: String = text.chars().filter(|c| !c.is_control()).collect();
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

struct Scale {
    division: u64,
}

impl Scale {
    /// To ticks of the song, to the nearest one. File ticks stay below 2^50: 4 MB of deltas.
    fn tick(&self, file_tick: u64) -> u64 {
        (file_tick * u64::from(PPQ) * 2 + self.division) / (self.division * 2)
    }

    /// A note that is too short for the song's ticks gets one.
    fn note(&self, open: &Open, end: u64, channel: u8, pitch: u8) -> FileNote {
        let start_tick = self.tick(open.start);
        FileNote {
            start_tick,
            end_tick: self.tick(end).max(start_tick + 1),
            channel,
            pitch,
            velocity: open.velocity,
        }
    }
}

struct Open {
    start: u64,
    velocity: u8,
}

/// Reads a whole file, or nothing.
pub fn parse(bytes: &[u8]) -> Result<MidiFile, MidiError> {
    if bytes.len() > MAX_FILE_BYTES {
        return Err(MidiError::TooLarge);
    }
    if !bytes.starts_with(b"MThd") {
        return Err(MidiError::NotMidi);
    }
    let mut reader = Reader { bytes };
    let (_, header) = reader.chunk()?;
    let mut header = Reader { bytes: header };
    let (format, track_count, division) = (header.u16()?, header.u16()?, header.u16()?);
    if format > 1 {
        return Err(MidiError::Format(format));
    }
    if division & 0x8000 != 0 {
        return Err(MidiError::SmpteDivision);
    }
    if division == 0 {
        return Err(MidiError::Damaged("it has no time division"));
    }
    let scale = Scale {
        division: u64::from(division),
    };
    let mut file = MidiFile {
        format,
        ..MidiFile::default()
    };
    let mut notes_left = MAX_NOTES;
    while file.tracks.len() < usize::from(track_count) {
        let (kind, content) = reader.chunk()?;
        // Other chunks are allowed, and to be skipped.
        if kind == b"MTrk" {
            let track = read_track(content, &scale, &mut file, notes_left)?;
            notes_left -= track.notes.len();
            file.tracks.push(track);
        }
    }
    file.tempos.sort_by_key(|t| t.tick);
    file.time_signatures.sort_by_key(|t| t.tick);
    Ok(file)
}

fn read_track(
    content: &[u8],
    scale: &Scale,
    file: &mut MidiFile,
    max_notes: usize,
) -> Result<FileTrack, MidiError> {
    let mut reader = Reader { bytes: content };
    let mut track = FileTrack::default();
    // Notes that sound, oldest first: a note-off ends the oldest one of its pitch.
    let mut open: BTreeMap<(u8, u8), VecDeque<Open>> = BTreeMap::new();
    let mut open_count = 0;
    let mut now: u64 = 0;
    let mut running: Option<u8> = None;

    while !reader.bytes.is_empty() {
        now += u64::from(reader.varlen()?);
        let first = reader.u8()?;
        match first {
            0xFF => {
                let kind = reader.u8()?;
                let data = reader.block()?;
                match (kind, data) {
                    (0x2F, _) => break,
                    (0x03, name) if track.name.is_none() => track.name = text(name),
                    (0x51, &[a, b, c]) => {
                        let us_per_quarter = u32::from_be_bytes([0, a, b, c]);
                        if us_per_quarter > 0 {
                            file.tempos.push(FileTempo {
                                tick: scale.tick(now),
                                us_per_quarter,
                            });
                        }
                    }
                    (0x58, &[num, den_log2, ..]) => file.time_signatures.push(FileTimeSignature {
                        tick: scale.tick(now),
                        num,
                        den: 1u8.checked_shl(den_log2.into()),
                    }),
                    _ => {}
                }
                continue;
            }
            0xF0 | 0xF7 => {
                reader.block()?;
                continue;
            }
            0xF1..=0xFE => return Err(MidiError::Damaged("it has an unknown event")),
            _ => {}
        }

        let (status, data1) = if first >= 0x80 {
            running = Some(first);
            (first, reader.u8()?)
        } else {
            let status = running.ok_or(MidiError::Damaged("an event has no type"))?;
            (status, first)
        };
        let (kind, channel) = (status & 0xF0, status & 0x0F);
        // Program change and channel pressure have one data byte, the others two.
        let data2 = match kind {
            0xC0 | 0xD0 => 0,
            _ => reader.u8()?,
        };
        if data1 >= 0x80 || data2 >= 0x80 {
            return Err(MidiError::Damaged("an event has wrong values"));
        }
        match kind {
            0x90 if data2 > 0 => {
                if track.notes.len() + open_count >= max_notes {
                    return Err(MidiError::TooManyNotes);
                }
                open_count += 1;
                open.entry((channel, data1)).or_default().push_back(Open {
                    start: now,
                    velocity: data2,
                });
            }
            0x80 | 0x90 => {
                if let Some(note) = open
                    .get_mut(&(channel, data1))
                    .and_then(VecDeque::pop_front)
                {
                    open_count -= 1;
                    track.notes.push(scale.note(&note, now, channel, data1));
                }
            }
            0xA0 | 0xB0 | 0xD0 | 0xE0 => file.has_controllers = true,
            _ => {}
        }
    }

    // Notes that are never released last as long as the track does, but at least a 1/16.
    let shortest = (scale.division / 4).max(1);
    for ((channel, pitch), notes) in open {
        for note in notes {
            let end = now.max(note.start + shortest);
            track.notes.push(scale.note(&note, end, channel, pitch));
        }
    }
    track.end_tick = scale.tick(now);
    track
        .notes
        .sort_by_key(|n| (n.start_tick, n.pitch, n.end_tick, n.channel, n.velocity));
    Ok(track)
}
