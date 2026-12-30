//! Chord, Scale, Velocity and Note Length on their own and in chains (PRD 0019, phase 2).

use daw_dsp::midi_fx::{MidiBlock, MidiCut, MidiEffectNode, MidiEvent, MidiEventBuf};
use daw_dsp::{ArpNode, ChordNode, NoteEvent, NoteLengthNode, ScaleNode, VelocityNode};
use daw_model::limits::RENDER_QUANTUM_SAMPLES as Q;
use daw_model::plugins::{
    SCALE_MASKS, chord_params, note_length_params, note_trigger, scale_mode, scale_params,
    velocity_params,
};
use std::collections::BTreeMap;

const MS: usize = 48;
/// At 120 BPM.
const BEAT: usize = 24_000;

type Effect = Box<dyn MidiEffectNode>;

#[derive(Clone, Debug, PartialEq)]
struct Played {
    at: usize,
    pitch: u8,
    velocity: u8,
    /// `None` while it sounds.
    length: Option<usize>,
}

/// Something that happens at a sample. A key is known by its number, whatever its pitch.
#[derive(Copy, Clone)]
enum Do {
    On(u32, u8, u8),
    Off(u32),
    /// Before the effect with this index sees the block. Takes effect at the start of a block.
    Set(usize, u32, f32),
    Cut(MidiCut),
}

const STOP: Do = Do::Cut(MidiCut {
    song: true,
    live: false,
    latched: true,
});

struct Rig {
    chain: Vec<Effect>,
    playing: bool,
    live: bool,
    /// The tempo from each sample on.
    tempos: Vec<(usize, f32)>,
}

fn with(mut effect: impl MidiEffectNode + 'static, params: &[(u32, f32)]) -> Effect {
    for (id, value) in params {
        effect.set_param(*id, *value);
    }
    Box::new(effect)
}

impl Rig {
    fn new(chain: Vec<Effect>) -> Self {
        Self {
            chain,
            playing: true,
            live: false,
            tempos: vec![(0, 120.0)],
        }
    }

    /// Plays from sample `from` to `to` in blocks that end at every multiple of 128 after `from`,
    /// and at each tempo change, as the engine does.
    fn run(&mut self, from: usize, to: usize, script: &[(usize, Do)]) -> Vec<Played> {
        let mut played: BTreeMap<u32, Played> = BTreeMap::new();
        let mut order = Vec::new();
        let mut next_id = 1_000;
        let mut script = script.to_vec();
        script.sort_by_key(|(at, _)| *at);
        let mut script = script
            .into_iter()
            .skip_while(|(at, _)| *at < from)
            .peekable();
        let mut start = from;
        while start < to {
            let quantum = from + (start - from) / Q * Q;
            let next_tempo = self.tempos.iter().map(|t| t.0).find(|&t| t > start);
            let end = next_tempo.unwrap_or(usize::MAX).min(quantum + Q);
            let (tempo_at, bpm) = *self.tempos.iter().rev().find(|t| t.0 <= start).unwrap();
            let mut bufs = [MidiEventBuf::new(), MidiEventBuf::new()];
            let mut cut = MidiCut::default();
            while let Some((at, what)) = script.next_if(|(at, _)| *at < end) {
                let kind = match what {
                    Do::On(note_id, pitch, velocity) => NoteEvent::On {
                        note_id,
                        pitch,
                        velocity,
                    },
                    Do::Off(note_id) => NoteEvent::Off { note_id },
                    Do::Set(effect, param, value) => {
                        self.chain[effect].set_param(param, value);
                        continue;
                    }
                    Do::Cut(c) => {
                        cut = c;
                        continue;
                    }
                };
                bufs[0].push(MidiEvent {
                    offset: (at - quantum) as u8,
                    kind,
                    live: self.live,
                });
            }
            for (i, effect) in self.chain.iter_mut().enumerate() {
                let beat = (start - tempo_at) as f64 * f64::from(bpm) / (60.0 * 48_000.0);
                let block = MidiBlock {
                    offset: (start - quantum) as u8,
                    len: (end - start) as u8,
                    bpm,
                    beat: self.playing.then_some(beat),
                    song_sample: self.playing.then_some(start as i64),
                    beats_per_bar: 4.0,
                    cut,
                    seed: 7 + i as u64,
                };
                let [input, out] = &mut bufs;
                out.clear();
                effect.process_midi(&block, input.as_slice(), out, &mut next_id);
                bufs.swap(0, 1);
            }
            let mut last = 0;
            for event in bufs[0].as_slice() {
                assert!(event.offset >= last, "events are in order");
                last = event.offset;
                let at = quantum + usize::from(event.offset);
                assert!((start..end).contains(&at));
                match event.kind {
                    NoteEvent::On {
                        note_id,
                        pitch,
                        velocity,
                    } => {
                        assert!((1..=127).contains(&velocity) && pitch <= 127);
                        let note = Played {
                            at,
                            pitch,
                            velocity,
                            length: None,
                        };
                        assert!(played.insert(note_id, note).is_none(), "a new ID");
                        order.push(note_id);
                    }
                    // Scale passes on the note-off of a note that it dropped.
                    NoteEvent::Off { note_id } => {
                        if let Some(note) = played.get_mut(&note_id) {
                            assert_eq!(note.length, None, "a note ends once");
                            note.length = Some(at - note.at);
                        }
                    }
                }
            }
            start = end;
        }
        order.iter().map(|id| played[id].clone()).collect()
    }
}

fn pitches(played: &[Played]) -> Vec<u8> {
    played.iter().map(|n| n.pitch).collect()
}

/// `(param, value)` of the shifts of a chord.
fn shifts(shifts: [f32; 5]) -> Vec<(u32, f32)> {
    (chord_params::SHIFT_1..).zip(shifts).collect()
}

#[test]
fn chord_adds_each_pitch_once_and_drops_those_out_of_range() {
    let play = |s: [f32; 5], pitch: u8| {
        let mut rig = Rig::new(vec![with(ChordNode::new(), &shifts(s))]);
        pitches(&rig.run(0, Q, &[(5, Do::On(1, pitch, 100))]))
    };
    assert_eq!(play([3.0, 7.0, 10.0, 0.0, 0.0], 60), [60, 63, 67, 70]);
    assert_eq!(play([0.0; 5], 60), [60]);
    assert_eq!(play([7.0, 7.0, -12.0, 0.0, 7.0], 60), [60, 67, 48]);
    assert_eq!(
        play([24.0, 7.0, -24.0, 1.0, 2.0], 120),
        [120, 127, 96, 121, 122]
    );
    assert_eq!(play([-24.0, -1.0, 12.0, 0.0, 0.0], 0), [0, 12]);
}

#[test]
fn chord_scales_the_velocity_of_added_notes_only() {
    let play = |pct: f32, velocity: u8| {
        let mut params = shifts([7.0, 0.0, 0.0, 0.0, 0.0]);
        params.push((chord_params::VEL_SCALE_PCT, pct));
        let mut rig = Rig::new(vec![with(ChordNode::new(), &params)]);
        let played = rig.run(0, Q, &[(0, Do::On(1, 60, velocity))]);
        [played[0].velocity, played[1].velocity]
    };
    assert_eq!(play(50.0, 100), [100, 50]);
    assert_eq!(play(200.0, 100), [100, 127]);
    assert_eq!(play(1.0, 1), [1, 1]);
}

fn strummed(ms: f32) -> Effect {
    let mut params = shifts([4.0, 0.0, 7.0, 0.0, 0.0]);
    params.push((chord_params::STRUM_MS, ms));
    with(ChordNode::new(), &params)
}

#[test]
fn a_strum_is_even_and_stops_with_its_key() {
    let mut rig = Rig::new(vec![strummed(10.0)]);
    let script = [(100, Do::On(1, 60, 100)), (100 + 50 * MS, Do::Off(1))];
    let played = rig.run(0, BEAT, &script);
    let starts: Vec<_> = played.iter().map(|n| (n.at, n.pitch)).collect();
    // A shift that is off takes no time.
    assert_eq!(
        starts,
        [(100, 60), (100 + 10 * MS, 64), (100 + 20 * MS, 67)]
    );
    for note in &played {
        assert_eq!(note.at + note.length.unwrap(), 100 + 50 * MS);
    }

    // Let go in between, and at the very sample where the last one was due.
    for (off, count) in [(15 * MS, 2), (20 * MS, 2), (20 * MS + 1, 3)] {
        let mut rig = Rig::new(vec![strummed(10.0)]);
        let played = rig.run(0, BEAT, &[(0, Do::On(1, 60, 100)), (off, Do::Off(1))]);
        assert_eq!(played.len(), count);
        assert!(played.iter().all(|n| n.at + n.length.unwrap() == off));
    }
}

#[test]
fn stop_ends_a_strum_of_the_song_and_leaves_a_held_key() {
    for live in [false, true] {
        let mut rig = Rig::new(vec![strummed(20.0)]);
        rig.live = live;
        let stop = 10 * Q;
        let played = rig.run(0, BEAT, &[(0, Do::On(1, 60, 100)), (stop, STOP)]);
        if live {
            assert_eq!(played.len(), 3);
            assert!(played.iter().all(|n| n.length.is_none()));
        } else {
            assert_eq!(played.len(), 2);
            assert!(played.iter().all(|n| n.at + n.length.unwrap() == stop));
        }
    }
}

fn mapped(params: &[(u32, f32)], pitch: u8) -> Option<u8> {
    let mut rig = Rig::new(vec![with(ScaleNode::new(), params)]);
    let script = [(0, Do::On(1, pitch, 100)), (9, Do::Off(1))];
    let played = rig.run(0, Q, &script);
    assert!(played.iter().all(|n| n.length == Some(9)));
    played.first().map(|n| n.pitch)
}

#[test]
fn scale_modes() {
    let octave = |params: &[(u32, f32)]| -> Vec<u8> {
        let all = (60..72).map(|p| mapped(params, p).unwrap_or(0));
        all.collect()
    };
    let mode = |mode: u32| (scale_params::MODE, mode as f32);
    // C major: every gap is one semitone wide, so Fold goes down in the lower half.
    assert_eq!(
        octave(&[mode(scale_mode::SNAP_DOWN)]),
        [60, 60, 62, 62, 64, 65, 65, 67, 67, 69, 69, 71]
    );
    assert_eq!(
        octave(&[mode(scale_mode::SNAP_UP)]),
        [60, 62, 62, 64, 64, 65, 67, 67, 69, 69, 71, 71]
    );
    assert_eq!(
        octave(&[mode(scale_mode::FOLD)]),
        [60, 60, 62, 62, 64, 65, 65, 67, 69, 69, 71, 71]
    );
    assert_eq!(
        octave(&[mode(scale_mode::FILTER)]),
        [60, 0, 62, 0, 64, 65, 0, 67, 0, 69, 0, 71]
    );
    // C minor pentatonic has wider gaps: C, Eb, F, G, Bb.
    assert_eq!(
        octave(&[(scale_params::SCALE, 7.0), mode(scale_mode::FOLD)]),
        [60, 60, 63, 63, 63, 65, 65, 67, 67, 70, 70, 72]
    );
}

#[test]
fn a_scale_lets_only_its_notes_out() {
    for (scale, mask) in SCALE_MASKS.iter().enumerate() {
        assert_eq!(mask & 1, 1, "the root");
        for mode in 0..4 {
            for transpose in [-24, -5, 0, 1, 24] {
                let root = (scale + mode) as i32 % 12;
                let params = [
                    (scale_params::ROOT, root as f32),
                    (scale_params::SCALE, scale as f32),
                    (scale_params::MODE, mode as f32),
                    (scale_params::TRANSPOSE_ST, transpose as f32),
                ];
                for pitch in 0..=127u8 {
                    let Some(out) = mapped(&params, pitch) else {
                        continue;
                    };
                    let out = i32::from(out);
                    assert_ne!(mask & (1 << (out - root).rem_euclid(12)), 0);
                    let moved = (out - i32::from(pitch) - transpose).unsigned_abs();
                    let most = if mode == scale_mode::FOLD as usize {
                        1
                    } else {
                        2
                    };
                    assert!(moved <= most, "{scale} {mode} {pitch} moved by {moved}");
                }
            }
        }
    }
}

#[test]
fn notes_on_one_pitch_each_keep_their_own_end() {
    // C and C sharp are both C.
    let mut rig = Rig::new(vec![with(ScaleNode::new(), &[])]);
    let script = [
        (0, Do::On(1, 60, 100)),
        (50, Do::On(2, 61, 90)),
        (300, Do::Off(2)),
        (900, Do::Off(1)),
    ];
    let played = rig.run(0, 8 * Q, &script);
    assert_eq!(pitches(&played), [60, 60]);
    assert_eq!(played[0].length, Some(900));
    assert_eq!(played[1].length, Some(250));
}

#[test]
fn a_change_of_settings_leaves_held_notes_alone() {
    // The scale moves and then drops the key's pitch; the chord loses its voices.
    let mut rig = Rig::new(vec![
        with(ScaleNode::new(), &[]),
        with(ChordNode::new(), &shifts([4.0, 7.0, 0.0, 0.0, 0.0])),
    ]);
    let script = [
        (0, Do::On(1, 61, 100)),
        (Q, Do::Set(0, scale_params::TRANSPOSE_ST, 5.0)),
        (Q, Do::Set(0, scale_params::MODE, scale_mode::FILTER as f32)),
        (Q, Do::Set(1, chord_params::SHIFT_1, 0.0)),
        (Q, Do::Set(1, chord_params::SHIFT_2, -3.0)),
        (3 * Q, Do::Off(1)),
        (4 * Q, Do::On(2, 60, 100)),
        (5 * Q, Do::Off(2)),
    ];
    let played = rig.run(0, 8 * Q, &script);
    assert_eq!(pitches(&played), [60, 64, 67, 65, 62]);
    assert!(played[..3].iter().all(|n| n.length == Some(3 * Q)));
    assert!(played[3..].iter().all(|n| n.length == Some(Q)));
}

#[test]
fn velocity_curve_range_and_fixed_mode() {
    let play = |params: &[(u32, f32)], velocity: u8| {
        let mut rig = Rig::new(vec![with(VelocityNode::new(), params)]);
        rig.run(0, Q, &[(0, Do::On(1, 60, velocity))])[0].velocity
    };
    use velocity_params::{DRIVE, FIXED_MODE, OUT_HIGH, OUT_LOW};
    for v in 1..=127 {
        assert_eq!(play(&[], v), v, "the defaults change nothing");
    }
    for drive in [-100.0, -30.0, 60.0, 100.0] {
        let curve: Vec<u8> = (1..=127).map(|v| play(&[(DRIVE, drive)], v)).collect();
        assert_eq!((curve[0], curve[126]), (1, 127));
        assert!(curve.windows(2).all(|w| w[0] <= w[1]));
        assert_eq!(curve[63] > 64, drive > 0.0);
    }
    let range = [(OUT_LOW, 40.0), (OUT_HIGH, 80.0)];
    assert_eq!([1, 64, 127].map(|v| play(&range, v)), [40, 60, 80]);
    let turned = [(OUT_LOW, 127.0), (OUT_HIGH, 1.0)];
    assert_eq!([1, 64, 127].map(|v| play(&turned, v)), [127, 64, 1]);
    let fixed = [(OUT_HIGH, 90.0), (FIXED_MODE, 1.0), (DRIVE, 50.0)];
    assert_eq!([1, 127].map(|v| play(&fixed, v)), [90, 90]);
}

#[test]
fn random_velocity_varies_within_its_range_and_repeats() {
    let play = |playing: bool| {
        let params = [(velocity_params::RANDOM, 20.0)];
        let mut rig = Rig::new(vec![with(VelocityNode::new(), &params)]);
        rig.playing = playing;
        let script: Vec<_> = (0..300)
            .map(|i| (i * 90, Do::On(i as u32, 60, 64)))
            .collect();
        let played = rig.run(0, BEAT + BEAT / 4, &script);
        played.iter().map(|n| n.velocity).collect::<Vec<_>>()
    };
    for playing in [true, false] {
        let velocities = play(playing);
        assert_eq!(velocities, play(playing));
        assert_eq!(velocities.iter().min(), Some(&44));
        assert_eq!(velocities.iter().max(), Some(&84));
    }
    // Loud notes stop at 127, and soft ones at 1: 0 would be a note-off.
    let params = [
        (velocity_params::RANDOM, 64.0),
        (velocity_params::OUT_HIGH, 1.0),
    ];
    let mut rig = Rig::new(vec![with(VelocityNode::new(), &params)]);
    let script: Vec<_> = (0..100)
        .map(|i| (i * 90, Do::On(i as u32, 60, 64)))
        .collect();
    let played = rig.run(0, BEAT, &script);
    assert!(played.iter().any(|n| n.velocity == 1) && played.iter().any(|n| n.velocity > 40));
}

#[test]
fn note_length_is_synced_or_in_ms_and_follows_the_gate() {
    use note_length_params::{GATE_PCT, LENGTH_MS, LENGTH_SYNC, SYNC};
    let play = |params: &[(u32, f32)], off: usize| {
        let mut rig = Rig::new(vec![with(NoteLengthNode::new(), params)]);
        let script = [(77, Do::On(1, 60, 100)), (off, Do::Off(1))];
        let played = rig.run(0, 9 * BEAT, &script);
        assert_eq!((played.len(), played[0].at), (1, 77));
        played[0].length.unwrap()
    };
    // Whether the key goes up before or after.
    for off in [100, 8 * BEAT] {
        for (choice, length) in [BEAT / 8, BEAT / 4, BEAT / 2, BEAT, 2 * BEAT, 4 * BEAT]
            .into_iter()
            .enumerate()
        {
            assert_eq!(play(&[(LENGTH_SYNC, choice as f32)], off), length);
        }
        assert_eq!(play(&[(LENGTH_SYNC, 3.0), (GATE_PCT, 50.0)], off), BEAT / 2);
        assert_eq!(play(&[(SYNC, 0.0), (LENGTH_MS, 30.0)], off), 30 * MS);
        let short = [(SYNC, 0.0), (LENGTH_MS, 10.0), (GATE_PCT, 10.0)];
        assert_eq!(play(&short, off), MS);
    }
}

#[test]
fn a_synced_length_follows_a_tempo_change() {
    // Half a beat at 120 BPM, and the other half at 60.
    let params = [(note_length_params::LENGTH_SYNC, 3.0)];
    for from in [0, 1, 77] {
        let mut rig = Rig::new(vec![with(NoteLengthNode::new(), &params)]);
        rig.tempos.push((BEAT / 2 + 1_000, 60.0));
        let played = rig.run(from, 3 * BEAT, &[(1_000, Do::On(1, 60, 100))]);
        assert_eq!(played[0].length, Some(BEAT / 2 + BEAT));
    }
}

#[test]
fn note_off_triggers_a_note() {
    use note_length_params::{LENGTH_SYNC, TRIGGER};
    let params = [(TRIGGER, note_trigger::NOTE_OFF as f32), (LENGTH_SYNC, 0.0)];
    let mut rig = Rig::new(vec![with(NoteLengthNode::new(), &params)]);
    let script = [(0, Do::On(1, 60, 77)), (700, Do::Off(1))];
    let expected = Played {
        at: 700,
        pitch: 60,
        velocity: 77,
        length: Some(BEAT / 8),
    };
    assert_eq!(rig.run(0, BEAT, &script), [expected]);

    // Stop also lets go of the keys of the song, but starts nothing.
    let mut rig = Rig::new(vec![with(NoteLengthNode::new(), &params)]);
    let script = [(0, Do::On(1, 60, 77)), (6 * Q, STOP), (6 * Q, Do::Off(1))];
    assert_eq!(rig.run(0, BEAT, &script), []);
}

#[test]
fn stop_ends_a_live_note_that_outlives_its_key() {
    for held in [false, true] {
        let params = [(note_length_params::LENGTH_SYNC, 5.0)];
        let mut rig = Rig::new(vec![with(NoteLengthNode::new(), &params)]);
        rig.live = true;
        let mut script = vec![(0, Do::On(1, 60, 100)), (20 * Q, STOP)];
        if !held {
            script.insert(1, (50, Do::Off(1)));
        }
        let length = rig.run(0, 5 * BEAT, &script)[0].length;
        assert_eq!(length, Some(if held { 4 * BEAT } else { 20 * Q }));
    }
}

/// A key that repeats on every beat, off the grid of the quanta.
fn beats(count: usize) -> Vec<(usize, Do)> {
    (0..count)
        .flat_map(|i| {
            let at = 2_000 + i * BEAT / 4;
            let (key, pitch) = (i as u32, 50 + (i * 5 % 24) as u8);
            [(at, Do::On(key, pitch, 90)), (at + BEAT / 3, Do::Off(key))]
        })
        .collect()
}

fn suite() -> Vec<Effect> {
    let mut chord = shifts([3.0, 7.0, 0.0, 12.0, -12.0]);
    chord.push((chord_params::STRUM_MS, 11.3));
    vec![
        with(ScaleNode::new(), &[(scale_params::TRANSPOSE_ST, 3.0)]),
        with(ChordNode::new(), &chord),
        with(
            NoteLengthNode::new(),
            &[(note_length_params::GATE_PCT, 83.7)],
        ),
        with(VelocityNode::new(), &[(velocity_params::RANDOM, 30.0)]),
    ]
}

#[test]
fn a_render_is_the_same_from_any_sample() {
    let render = |from: usize| {
        let mut rig = Rig::new(suite());
        rig.tempos.extend([(9_001, 97.3), (30_011, 151.9)]);
        let mut played = rig.run(from, 4 * BEAT, &beats(12));
        assert!(played.iter().all(|n| n.length.is_some()));
        // Notes at one sample have no order.
        played.sort_by_key(|n| (n.at, n.pitch, n.velocity));
        played
    };
    let whole = render(0);
    assert!(whole.len() > 50);
    for from in [1, 63, 127, 128, 777, 1_999] {
        assert_eq!(render(from), whole, "from {from}");
    }
}

#[test]
fn scale_chord_arp_and_velocity_chain() {
    let mut rig = Rig::new(vec![
        with(ScaleNode::new(), &[]),
        with(ChordNode::new(), &shifts([4.0, 7.0, 0.0, 0.0, 0.0])),
        with(ArpNode::new(), &[]),
        with(
            VelocityNode::new(),
            &[
                (velocity_params::FIXED_MODE, 1.0),
                (velocity_params::OUT_HIGH, 55.0),
            ],
        ),
    ]);
    // C sharp becomes C, then a C major chord, then sixteenths.
    let script = [(0, Do::On(1, 61, 100)), (BEAT, Do::Off(1))];
    let played = rig.run(0, 2 * BEAT, &script);
    assert_eq!(pitches(&played), [60, 64, 67, 60]);
    for (i, note) in played.iter().enumerate() {
        assert_eq!((note.at, note.velocity), (i * BEAT / 4, 55));
        assert!(note.length.is_some());
    }
}

/// Every key is up at the end, so every note is over, whatever the settings did meanwhile; and a
/// buffer that is full loses notes, never the end of one.
#[test]
fn full_buffers_and_random_settings_lose_no_note_off() {
    let mut state = 0x9E37_79B9_7F4A_7C15u64;
    let mut random = |n: u32| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        ((state >> 32) % u64::from(n)) as u32
    };
    let mut most = 0;
    for round in 0..120 {
        let mut chain: Vec<Effect> = Vec::new();
        for _ in 0..1 + random(4) {
            chain.push(match random(5) {
                0 => with(ChordNode::new(), &[]),
                1 => with(ScaleNode::new(), &[]),
                2 => with(VelocityNode::new(), &[]),
                3 => with(NoteLengthNode::new(), &[]),
                _ => with(ArpNode::new(), &[]),
            });
        }
        let mut script = Vec::new();
        let mut keys: Vec<u32> = Vec::new();
        let mut next_key = 0;
        for quantum in 0..60 {
            let at = quantum * Q;
            for _ in 0..random(4) {
                let effect = random(chain.len() as u32) as usize;
                let params = &chain[effect].descriptor().params;
                let param = &params[random(params.len() as u32) as usize];
                // A latch would hold the last chord for good.
                if param.key != "latch" {
                    let steps = (param.max - param.min) as u32 + 1;
                    let value = param.min + random(steps) as f32;
                    script.push((at, Do::Set(effect, param.param_id, value)));
                }
            }
            // As full as the engine makes it: room for the end of every key.
            let mut room = Q;
            let mut offsets: Vec<usize> = (0..room).map(|_| random(Q as u32) as usize).collect();
            offsets.sort_unstable();
            for offset in offsets {
                if random(2) == 0 && keys.len() + 2 <= room {
                    let pitch = random(128) as u8;
                    script.push((at + offset, Do::On(next_key, pitch, 1 + random(127) as u8)));
                    keys.push(next_key);
                    next_key += 1;
                    room -= 1;
                } else if !keys.is_empty() {
                    let key = keys.remove(random(keys.len() as u32) as usize);
                    script.push((at + offset, Do::Off(key)));
                    room -= 1;
                }
            }
        }
        script.extend(keys.drain(..).map(|key| (60 * Q, Do::Off(key))));
        let mut rig = Rig::new(chain);
        // The longest note is two bars long, and there can be four effects in a row.
        let played = rig.run(0, 40 * BEAT, &script);
        most = most.max(played.len());
        assert!(
            played.iter().all(|n| n.length.is_some()),
            "round {round}: a note hangs"
        );
    }
    assert!(most > 1_000);
}
