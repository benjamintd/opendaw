//! The writer: format 1, `PPQ` ticks per quarter note, no running status.

use crate::DRUM_CHANNEL;
use daw_model::limits::PPQ;

pub struct Conductor<'a> {
    pub title: &'a str,
    /// Tick and tempo, in order.
    pub tempos: Vec<(u64, u32)>,
    pub time_signature: (u8, u8),
    pub end_tick: u64,
}

pub struct Track<'a> {
    pub name: &'a str,
    pub channel: u8,
    pub end_tick: u64,
    pub notes: Vec<Note>,
}

/// Ordered by start, then end.
#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Note {
    pub start_tick: u64,
    pub end_tick: u64,
    pub pitch: u8,
    pub velocity: u8,
}

fn varlen(out: &mut Vec<u8>, value: u32) {
    for shift in [21, 14, 7] {
        if value >> shift > 0 {
            out.push((value >> shift & 0x7F) as u8 | 0x80);
        }
    }
    out.push((value & 0x7F) as u8);
}

/// A track chunk that is being written.
struct Chunk {
    bytes: Vec<u8>,
    tick: u64,
}

impl Chunk {
    fn new(name: &str) -> Self {
        let mut chunk = Self {
            bytes: Vec::new(),
            tick: 0,
        };
        chunk.meta(0, 0x03, name.as_bytes());
        chunk
    }

    /// Ticks of a song always fit: `MAX_SONG_TICKS` is below 2^28.
    fn advance(&mut self, tick: u64) {
        let tick = tick.max(self.tick);
        varlen(&mut self.bytes, (tick - self.tick) as u32);
        self.tick = tick;
    }

    fn meta(&mut self, tick: u64, kind: u8, data: &[u8]) {
        self.advance(tick);
        self.bytes.extend([0xFF, kind]);
        varlen(&mut self.bytes, data.len() as u32);
        self.bytes.extend(data);
    }

    fn finish(mut self, end_tick: u64, out: &mut Vec<u8>) {
        self.meta(end_tick, 0x2F, &[]);
        out.extend(b"MTrk");
        out.extend((self.bytes.len() as u32).to_be_bytes());
        out.extend(self.bytes);
    }
}

/// A note-off ends the oldest note of its pitch on its channel, so a note that ends before an
/// older one of the same pitch goes to another channel. Drums have only one.
fn channels(track: &Track<'_>) -> Vec<u8> {
    let mut choices = vec![track.channel];
    if track.channel != DRUM_CHANNEL {
        choices.extend((0..16).filter(|&c| c != track.channel && c != DRUM_CHANNEL));
    }
    let mut last_end = [[0u64; 128]; 16];
    track
        .notes
        .iter()
        .map(|note| {
            let pitch = usize::from(note.pitch & 0x7F);
            let free = |c: &&u8| last_end[usize::from(**c)][pitch] <= note.end_tick;
            let channel = *choices.iter().find(free).unwrap_or(&track.channel);
            let end = &mut last_end[usize::from(channel)][pitch];
            *end = note.end_tick.max(*end);
            channel
        })
        .collect()
}

pub fn write(conductor: &Conductor<'_>, tracks: &[Track<'_>]) -> Vec<u8> {
    let mut out = b"MThd\0\0\0\x06\0\x01".to_vec();
    out.extend((tracks.len() as u16 + 1).to_be_bytes());
    out.extend((PPQ as u16).to_be_bytes());

    let mut chunk = Chunk::new(conductor.title);
    let (num, den) = conductor.time_signature;
    // Clicks of the metronome per beat, in 24ths of a quarter note, and 1/32s per quarter note.
    let click = (96 / u32::from(den.max(1))).max(1) as u8;
    chunk.meta(0, 0x58, &[num, den.max(1).trailing_zeros() as u8, click, 8]);
    for &(tick, bpm_milli) in &conductor.tempos {
        let bpm_milli = u64::from(bpm_milli.max(1));
        let us = ((60_000_000_000 + bpm_milli / 2) / bpm_milli).min(0xFF_FFFF) as u32;
        chunk.meta(tick, 0x51, &us.to_be_bytes()[1..]);
    }
    chunk.finish(conductor.end_tick, &mut out);

    for track in tracks {
        let mut chunk = Chunk::new(track.name);
        // Ends go before starts on the same tick, so that a repeated note is played again.
        let mut events: Vec<(u64, bool, [u8; 3])> = Vec::with_capacity(track.notes.len() * 2);
        for (note, channel) in track.notes.iter().zip(channels(track)) {
            let on = [0x90 | channel, note.pitch, note.velocity];
            events.push((note.start_tick, true, on));
            events.push((note.end_tick, false, [0x80 | channel, note.pitch, 0x40]));
        }
        // Stable: notes that start together stay in order.
        events.sort_by_key(|&(tick, is_on, _)| (tick, is_on));
        for (tick, _, event) in events {
            chunk.advance(tick);
            chunk.bytes.extend(event);
        }
        chunk.finish(track.end_tick, &mut out);
    }
    out
}
