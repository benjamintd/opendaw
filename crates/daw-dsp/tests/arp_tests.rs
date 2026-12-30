//! MIDI effects ahead of an instrument, and the arpeggiator (PRD 0019).

use daw_dsp::midi_fx::{MidiBlock, MidiCut, MidiEffectNode, MidiEvent, MidiEventBuf};
use daw_dsp::{ArpNode, DspNode, NoteEvent};
use daw_model::limits::RENDER_QUANTUM_SAMPLES as Q;
use daw_model::plugins::{arp_params, arp_retrigger, arp_style, arp_velocity};

/// 1/16 at 120 BPM.
const STEP: usize = 6_000;
const BEAT: usize = 24_000;

#[derive(Clone, Debug, PartialEq)]
struct Played {
    at: usize,
    pitch: u8,
    velocity: u8,
    length: usize,
}

/// Something that happens at a sample.
#[derive(Copy, Clone)]
enum Do {
    On(u8, u8),
    Off(u8),
    Cut(MidiCut),
}

const STOP: Do = Do::Cut(MidiCut {
    song: true,
    live: false,
    latched: true,
});

struct Rig {
    arp: ArpNode,
    playing: bool,
    live: bool,
}

impl Rig {
    fn new(params: &[(u32, f32)]) -> Self {
        let mut arp = ArpNode::new();
        for (id, value) in params {
            arp.set_param(*id, *value);
        }
        Self {
            arp,
            playing: true,
            live: false,
        }
    }

    /// Runs quanta from sample `from` to `to`, and returns the notes that started.
    fn run(&mut self, from: usize, to: usize, script: &[(usize, Do)]) -> Vec<Played> {
        let mut played: Vec<(u32, Played)> = Vec::new();
        let mut next_id = 1_000;
        for start in (from..to).step_by(Q) {
            let mut input = MidiEventBuf::new();
            let mut cut = MidiCut::default();
            for (at, what) in script
                .iter()
                .filter(|(at, _)| (start..start + Q).contains(at))
            {
                let kind = match *what {
                    Do::On(pitch, velocity) => NoteEvent::On {
                        note_id: u32::from(pitch),
                        pitch,
                        velocity,
                    },
                    Do::Off(pitch) => NoteEvent::Off {
                        note_id: u32::from(pitch),
                    },
                    Do::Cut(c) => {
                        cut = c;
                        continue;
                    }
                };
                input.push(MidiEvent {
                    offset: (at - start) as u8,
                    kind,
                    live: self.live,
                });
            }
            let block = MidiBlock {
                offset: 0,
                len: Q as u8,
                bpm: 120.0,
                beat: self.playing.then_some(start as f64 / BEAT as f64),
                song_sample: self.playing.then_some(start as i64),
                beats_per_bar: 4.0,
                cut,
                seed: 7,
            };
            let mut out = MidiEventBuf::new();
            self.arp
                .process_midi(&block, input.as_slice(), &mut out, &mut next_id);
            for event in out.as_slice() {
                let at = start + usize::from(event.offset);
                match event.kind {
                    NoteEvent::On {
                        note_id,
                        pitch,
                        velocity,
                    } => played.push((
                        note_id,
                        Played {
                            at,
                            pitch,
                            velocity,
                            length: 0,
                        },
                    )),
                    NoteEvent::Off { note_id } => {
                        let note = played.iter_mut().find(|(id, _)| *id == note_id);
                        let note = &mut note.expect("only notes that started end").1;
                        assert_eq!(note.length, 0, "a note ends once");
                        note.length = at - note.at;
                    }
                }
            }
        }
        // The last quantum may reach beyond the end.
        played
            .into_iter()
            .map(|(_, note)| note)
            .filter(|note| note.at < to)
            .collect()
    }

    fn pitches(&mut self, steps: usize, script: &[(usize, Do)]) -> Vec<u8> {
        let played = self.run(0, steps * STEP, script);
        played.iter().map(|n| n.pitch).collect()
    }
}

/// C, G, E: pressed in this order.
fn chord(at: usize) -> Vec<(usize, Do)> {
    vec![
        (at, Do::On(60, 100)),
        (at, Do::On(67, 80)),
        (at, Do::On(64, 90)),
    ]
}

#[test]
fn styles_order_the_notes() {
    let up2 = [60, 64, 67, 72, 76, 79];
    for (style, octaves, expected) in [
        (arp_style::UP, 1, vec![60, 64, 67, 60, 64, 67, 60]),
        (arp_style::UP, 2, [&up2[..], &[60]].concat()),
        (arp_style::DOWN, 1, vec![67, 64, 60, 67, 64, 60, 67]),
        (arp_style::UP_DOWN, 1, vec![60, 64, 67, 64, 60, 64, 67]),
        (arp_style::DOWN_UP, 1, vec![67, 64, 60, 64, 67, 64, 60]),
        (arp_style::ORDER, 1, vec![60, 67, 64, 60, 67, 64, 60]),
    ] {
        let mut rig = Rig::new(&[
            (arp_params::STYLE, style as f32),
            (arp_params::OCTAVES, octaves as f32),
        ]);
        assert_eq!(rig.pitches(7, &chord(0)), expected, "style {style}");
    }
}

#[test]
fn chord_style_plays_all_notes_at_once_and_climbs_octaves() {
    let mut rig = Rig::new(&[
        (arp_params::STYLE, arp_style::CHORD as f32),
        (arp_params::OCTAVES, 2.0),
    ]);
    let played = rig.run(0, 3 * STEP, &chord(0));
    let at = |step: usize| -> Vec<u8> {
        let of_step = played.iter().filter(|n| n.at == step * STEP);
        of_step.map(|n| n.pitch).collect()
    };
    assert_eq!(at(0), [60, 64, 67]);
    assert_eq!(at(1), [72, 76, 79]);
    assert_eq!(at(2), [60, 64, 67]);
}

#[test]
fn random_is_the_same_every_time_and_reaches_every_note() {
    let play = || {
        Rig::new(&[
            (arp_params::STYLE, arp_style::RANDOM as f32),
            (arp_params::OCTAVES, 2.0),
        ])
        .pitches(100, &chord(0))
    };
    let pitches = play();
    assert_eq!(pitches, play());
    for pitch in [60, 64, 67, 72, 76, 79] {
        assert!(pitches.contains(&pitch), "{pitch}");
    }
}

#[test]
fn steps_and_gate_follow_the_grid() {
    let mut rig = Rig::new(&[(arp_params::GATE_PCT, 50.0)]);
    // A late chord waits for the next step.
    let played = rig.run(0, 10 * STEP, &[(1_000, Do::On(60, 100))]);
    let starts: Vec<usize> = played.iter().map(|n| n.at).collect();
    assert_eq!(starts, (1..10).map(|k| k * STEP).collect::<Vec<_>>());
    assert!(played[..8].iter().all(|n| n.length == STEP / 2));

    let mut rig = Rig::new(&[(arp_params::SWING_PCT, 75.0)]);
    let played = rig.run(0, 4 * STEP, &chord(0));
    let starts: Vec<usize> = played.iter().map(|n| n.at).collect();
    assert_eq!(starts, [0, STEP * 3 / 2, 2 * STEP, STEP * 7 / 2]);
}

#[test]
fn a_render_from_the_middle_has_the_same_steps() {
    let params = [(arp_params::RETRIGGER, arp_retrigger::OFF as f32)];
    let from = 21 * Q;
    let whole = Rig::new(&params).run(0, 20 * STEP, &chord(from));
    let part = Rig::new(&params).run(from, 20 * STEP, &chord(from));
    assert!(!whole.is_empty());
    assert_eq!(whole, part);
}

#[test]
fn retrigger_decides_when_the_pattern_starts_over() {
    // The chord starts at step 2, and the second bar at step 16.
    let play = |retrigger: u32| {
        Rig::new(&[(arp_params::RETRIGGER, retrigger as f32)]).pitches(17, &chord(2 * STEP))
    };
    let note = play(arp_retrigger::NOTE);
    let bar = play(arp_retrigger::BAR);
    let off = play(arp_retrigger::OFF);
    assert_eq!((note[0], note[14]), (60, 67));
    assert_eq!((bar[0], bar[14]), (67, 60));
    assert_eq!((off[0], off[14]), (67, 64));
}

#[test]
fn velocity_modes() {
    let play = |mode: u32| {
        let mut rig = Rig::new(&[
            (arp_params::VELOCITY_MODE, mode as f32),
            (arp_params::FIXED_VEL, 33.0),
        ]);
        let played = rig.run(0, 4 * STEP, &chord(0));
        played.iter().map(|n| n.velocity).collect::<Vec<_>>()
    };
    assert_eq!(play(arp_velocity::INPUT), [100, 90, 80, 100]);
    assert_eq!(play(arp_velocity::FIXED), [33; 4]);
    assert_eq!(play(arp_velocity::ACCENT), [125, 67, 60, 125]);
}

#[test]
fn latch_holds_a_chord_until_the_next_or_stop() {
    let mut script = chord(0);
    script.extend([60, 64, 67].map(|p| (STEP + 10, Do::Off(p))));
    assert_eq!(Rig::new(&[]).pitches(6, &script).len(), 2);

    let latch = [(arp_params::LATCH, 1.0)];
    assert_eq!(Rig::new(&latch).pitches(6, &script).len(), 6);
    script.push((3 * STEP, Do::On(50, 100)));
    assert_eq!(
        Rig::new(&latch).pitches(6, &script),
        [60, 64, 67, 50, 50, 50]
    );
    script.push((4 * STEP - 1, Do::Off(50)));
    script.push((4 * STEP + Q, STOP));
    let mut rig = Rig::new(&latch);
    let played = rig.run(0, 8 * STEP, &script);
    assert_eq!(played.last().unwrap().at, 4 * STEP);
    assert!(played.iter().all(|n| n.length > 0));
}

#[test]
fn a_key_starts_the_grid_while_the_song_stands_still() {
    let mut rig = Rig::new(&[]);
    (rig.playing, rig.live) = (false, true);
    let played = rig.run(0, 4 * STEP, &[(1_300, Do::On(60, 100))]);
    let starts: Vec<usize> = played.iter().map(|n| n.at).collect();
    assert_eq!(
        starts,
        [1_300, 1_300 + STEP, 1_300 + 2 * STEP, 1_300 + 3 * STEP]
    );
    // A tap shorter than a step is heard, also when the song plays and it falls between steps.
    let mut rig = Rig::new(&[]);
    rig.live = true;
    let tap = [(100, Do::On(60, 100)), (200, Do::Off(60))];
    assert_eq!(rig.pitches(4, &tap), [60]);
}

#[test]
fn long_gates_and_big_chords_stay_bounded() {
    let mut rig = Rig::new(&[
        (arp_params::STYLE, arp_style::CHORD as f32),
        (arp_params::RATE, 8.0),
        (arp_params::GATE_PCT, 200.0),
        (arp_params::OCTAVES, 4.0),
    ]);
    let mut script: Vec<_> = (0..60).map(|i| (0, Do::On(60 + i, 100))).collect();
    script.push((2 * BEAT, STOP));
    let played = rig.run(0, 3 * BEAT, &script);
    assert!(played.iter().all(|n| n.length > 0 && n.pitch < 128));
    assert_eq!(played.iter().filter(|n| n.at == 0).count(), 32);
}
