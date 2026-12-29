//! `daw://builtin/sampler` over a pack of sine waves (ADR 0016 §2.2.B).

use daw_dsp::{DspNode, NoteEvent, SamplerNode, VoiceSource};
use daw_graph::CompiledClip;
use daw_model::limits::RENDER_QUANTUM_SAMPLES as Q;
use daw_model::packs::SAMPLE_PACKS;
use daw_model::plugins::sampler_params;
use std::f64::consts::TAU;

/// Every zone is a full-scale sine at the pitch its recording really has, on the left only.
/// Layers below `first_layer` are not loaded yet.
struct Sines {
    first_layer: usize,
}

impl VoiceSource for Sines {
    fn read_clip(&self, _: &CompiledClip, _: u64, _: usize, _: &mut [f32], _: &mut [f32]) -> bool {
        false
    }

    fn read_pack(&self, pack: usize, zone: usize, start: usize, out: &mut [[i16; 2]]) -> bool {
        if zone % SAMPLE_PACKS[pack].layer_velocities.len() < self.first_layer {
            return false;
        }
        let z = &SAMPLE_PACKS[pack].zones[zone];
        assert!(start + out.len() <= z.frames as usize, "read past the zone");
        let hz =
            440.0 * 2f64.powf((f64::from(z.root) - 69.0 - f64::from(z.tune_cents) / 100.0) / 12.0);
        for (i, frame) in out.iter_mut().enumerate() {
            let t = (start + i) as f64 / f64::from(z.sample_rate_hz);
            *frame = [(32_000.0 * (TAU * hz * t).sin()) as i16, 0];
        }
        true
    }
}

const ALL: Sines = Sines { first_layer: 0 };

fn on(note_id: u32, pitch: u8, velocity: u8) -> NoteEvent {
    NoteEvent::On {
        note_id,
        pitch,
        velocity,
    }
}

fn play(node: &mut SamplerNode, source: &Sines, quanta: usize) -> [Vec<f32>; 2] {
    let mut out = [Vec::new(), Vec::new()];
    for _ in 0..quanta {
        let (mut l, mut r) = ([0.0; Q], [0.0; Q]);
        node.render(source);
        node.process_stereo(&mut l, &mut r);
        out[0].extend(l);
        out[1].extend(r);
    }
    out
}

fn peak(x: &[f32]) -> f32 {
    x.iter().fold(0.0, |m, s| m.max(s.abs()))
}

fn db(ratio: f32) -> f32 {
    20.0 * ratio.log10()
}

/// Frequency from the first and last upward zero crossing.
fn frequency(x: &[f32]) -> f64 {
    let crossings: Vec<f64> = x
        .windows(2)
        .enumerate()
        .filter(|(_, w)| w[0] < 0.0 && w[1] >= 0.0)
        .map(|(i, w)| i as f64 + f64::from(w[0] / (w[0] - w[1])))
        .collect();
    (crossings.len() - 1) as f64 * 48_000.0 / (crossings[crossings.len() - 1] - crossings[0])
}

#[test]
fn every_key_is_in_tune_and_starts_on_its_sample() {
    for (index, pack) in SAMPLE_PACKS.iter().enumerate() {
        // Notes more than two octaves above the last recording do not reach their pitch.
        let top = pack.zones.last().unwrap().root + 23;
        for pitch in 0..=top.min(127) {
            let mut node = SamplerNode::new();
            node.set_param_immediate(sampler_params::PACK, index as f32);
            node.note_event(77, on(1, pitch, 100));
            let [left, _] = play(&mut node, &ALL, 188);
            let silent = left.iter().take_while(|s| **s == 0.0).count();
            assert!(
                (77..=78).contains(&silent),
                "{} {pitch} starts at {silent}",
                pack.key
            );
            let sound = &left[200..left.iter().rposition(|s| *s != 0.0).unwrap()];
            let hz = 440.0 * 2f64.powf((f64::from(pitch) - 69.0) / 12.0);
            let cents = 1200.0 * (frequency(sound) / hz).log2();
            assert!(cents.abs() < 1.0, "{} {pitch} is {cents} off", pack.key);
        }
    }
}

/// Knows which pack it was asked for: each has its own constant level.
struct Levels;

impl VoiceSource for Levels {
    fn read_clip(&self, _: &CompiledClip, _: u64, _: usize, _: &mut [f32], _: &mut [f32]) -> bool {
        false
    }

    fn read_pack(&self, pack: usize, _: usize, _: usize, out: &mut [[i16; 2]]) -> bool {
        out.fill([1_000 * (pack as i16 + 1), 0]);
        true
    }
}

#[test]
fn a_new_pack_is_for_new_notes_and_leaves_ringing_ones_alone() {
    let level = |node: &mut SamplerNode| {
        node.render(&Levels);
        let (mut l, mut r) = ([0.0; Q], [0.0; Q]);
        node.process_stereo(&mut l, &mut r);
        l[Q - 1]
    };
    let mut node = SamplerNode::new();
    node.note_event(0, on(1, 60, 100));
    let piano = level(&mut node);
    node.set_param(sampler_params::PACK, 2.0);
    assert_eq!(level(&mut node), piano);
    node.note_event(0, on(2, 43, 100));
    let both = level(&mut node);

    let mut alone = SamplerNode::new();
    alone.set_param_immediate(sampler_params::PACK, 2.0);
    alone.note_event(0, on(2, 43, 100));
    assert!((both - piano - level(&mut alone)).abs() < 1e-6);
    // Values outside of the table are held to it.
    node.set_param(sampler_params::PACK, 1e9);
    node.note_event(0, on(3, 60, 100));
    assert!(level(&mut node).is_finite());
}

#[test]
fn velocity_is_monotonic_and_dynamics_scale_it() {
    let level = |velocity: u8, dynamics: f32| {
        let mut node = SamplerNode::new();
        node.set_param_immediate(sampler_params::DYNAMICS_PCT, dynamics);
        node.note_event(0, on(1, 60, velocity));
        // Take out the normalization of the recording: the sines have none.
        let pack = &SAMPLE_PACKS[0];
        let zone = &pack.zones[pack.zone_index(60, pack.layer(velocity))];
        db(peak(&play(&mut node, &ALL, 40)[0]) / zone.gain)
    };
    // Within a layer, louder keys are louder.
    for (a, b) in [(1, 20), (20, 49), (51, 75), (77, 107), (109, 127)] {
        assert!(level(b, 100.0) > level(a, 100.0) + 0.5, "{a} {b}");
    }
    let range = |d: f32| level(75, d) - level(52, d);
    assert!((range(200.0) - 2.0 * range(100.0)).abs() < 1.6 * range(100.0));
    assert!(range(0.0) < range(100.0) && range(100.0) < range(200.0));
}

#[test]
fn release_fades_and_undamped_strings_ring_on() {
    let after_release = |pitch: u8, release_ms: f32| {
        let mut node = SamplerNode::new();
        node.set_param_immediate(sampler_params::RELEASE_MS, release_ms);
        node.note_event(0, on(1, pitch, 100));
        let before = peak(&play(&mut node, &ALL, 40)[0]);
        node.note_event(5, NoteEvent::Off { note_id: 1 });
        play(&mut node, &ALL, 37); // about 100 ms
        (db(peak(&play(&mut node, &ALL, 8)[0]) / before), node)
    };
    let (fast, mut node) = after_release(60, 200.0);
    assert!((-34.0..-27.0).contains(&fast), "{fast} dB after 100 ms");
    play(&mut node, &ALL, 60);
    assert_eq!(node.active_voices(), 0);
    let (slow, node) = after_release(60, 8_000.0);
    assert!((-1.5..-0.3).contains(&slow), "{slow}");
    assert_eq!(node.active_voices(), 1);
    let (ringing, _) = after_release(89, 200.0);
    assert!(ringing.abs() < 0.2, "{ringing}");
}

#[test]
fn a_restruck_string_damps_its_old_sound_without_a_click() {
    let mut node = SamplerNode::new();
    node.set_param_immediate(sampler_params::RELEASE_MS, 8_000.0);
    node.note_event(0, on(1, 60, 100));
    let steady = play(&mut node, &ALL, 100)[0].clone();
    node.note_event(40, on(2, 60, 100));
    assert_eq!(node.active_voices(), 2);
    let both = &play(&mut node, &ALL, 60)[0];
    assert_eq!(node.active_voices(), 1);
    let step = |x: &[f32]| x.windows(2).fold(0.0f32, |m, w| m.max((w[1] - w[0]).abs()));
    assert!(step(both) < 2.1 * step(&steady));
    // The old note's own release must not touch the new voice.
    node.note_event(0, NoteEvent::Off { note_id: 1 });
    play(&mut node, &ALL, 40);
    assert_eq!(node.active_voices(), 1);
}

#[test]
fn voices_end_with_their_recording_and_are_bounded() {
    let mut node = SamplerNode::new();
    node.note_event(0, on(1, 108, 127));
    let pack = &SAMPLE_PACKS[0];
    let zone = &pack.zones[pack.zone_index(108, 3)];
    let seconds = f64::from(zone.frames) / f64::from(zone.sample_rate_hz);
    let quanta = (seconds * 375.0 * 1.1) as usize;
    play(&mut node, &ALL, quanta);
    assert_eq!(node.active_voices(), 0);

    for i in 0..60 {
        node.note_event(0, on(10 + i, 30 + i as u8, 100));
    }
    assert_eq!(node.active_voices(), 32);
    assert!(
        play(&mut node, &ALL, 20)
            .iter()
            .all(|c| c.iter().all(|s| s.is_finite()))
    );
}

#[test]
fn missing_recordings_fall_back_to_the_nearest_layer_or_silence() {
    let mut node = SamplerNode::new();
    node.note_event(0, on(1, 60, 20));
    assert!(peak(&play(&mut node, &Sines { first_layer: 2 }, 20)[0]) > 0.001);

    let mut node = SamplerNode::new();
    node.note_event(0, on(1, 60, 100));
    assert_eq!(
        peak(&play(&mut node, &Sines { first_layer: 4 }, 20)[0]),
        0.0
    );
    assert_eq!(node.active_voices(), 0);
}

#[test]
fn width_and_tone_do_what_they_say() {
    let render = |width: f32, tone: f32| {
        let mut node = SamplerNode::new();
        node.set_param_immediate(sampler_params::WIDTH_PCT, width);
        node.set_param_immediate(sampler_params::TONE_HZ, tone);
        node.note_event(0, on(1, 96, 100));
        play(&mut node, &ALL, 100)
    };
    let [l, r] = render(100.0, 20_000.0);
    assert!(peak(&r) < 1e-6 && peak(&l) > 0.05);
    let [ml, mr] = render(0.0, 20_000.0);
    assert_eq!(ml, mr);
    let [dark, _] = render(100.0, 200.0);
    assert!(db(peak(&dark[4_800..]) / peak(&l[4_800..])) < -15.0);
}
