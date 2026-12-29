//! The acoustic kit, the user's samples and the pad settings of `daw://builtin/drums`
//! (ADR 0016 §2.2.A), over recordings that are sine waves.

use daw_dsp::{DrumsNode, DspNode, NoteEvent, PadSample, VoiceSource};
use daw_graph::CompiledClip;
use daw_model::AssetHash;
use daw_model::drum_kit::{acoustic_kit, drum_kit, pad_param, pad_setting};
use daw_model::limits::RENDER_QUANTUM_SAMPLES as Q;
use daw_model::plugins::{drum_pad, drum_params};
use std::f64::consts::TAU;

/// Zones and assets are sines at 300 Hz, at half of full scale.
struct Sines {
    /// Layers of the kit from here up are loaded.
    first_layer: usize,
    asset: Option<AssetHash>,
}

const ALL: Sines = Sines {
    first_layer: 0,
    asset: Some(AssetHash([7; 32])),
};
const CUSTOM: PadSample = PadSample {
    asset: AssetHash([7; 32]),
    frames: 9_600,
    channels: 1,
};
const HZ: f64 = 300.0;

fn sine(at: usize) -> f32 {
    (TAU * HZ * at as f64 / 48_000.0).sin() as f32 * 0.5
}

impl VoiceSource for Sines {
    fn read_clip(&self, _: &CompiledClip, _: u64, _: usize, _: &mut [f32], _: &mut [f32]) -> bool {
        false
    }

    fn read_pack(&self, pack: usize, zone: usize, start: usize, out: &mut [[i16; 2]]) -> bool {
        let (index, kit) = acoustic_kit();
        assert_eq!(pack, index);
        assert!(start + out.len() <= kit.zones[zone].frames as usize);
        for (i, frame) in out.iter_mut().enumerate() {
            *frame = [(sine(start + i) * 32_767.0) as i16; 2];
        }
        zone % kit.layer_velocities.len() >= self.first_layer
    }

    fn read_asset(
        &self,
        asset: AssetHash,
        channels: u8,
        start: u64,
        left: &mut [f32],
        right: &mut [f32],
    ) -> bool {
        assert_eq!(channels, 1);
        assert!(start as usize + left.len() <= CUSTOM.frames as usize);
        for (i, (l, r)) in left.iter_mut().zip(right).enumerate() {
            *l = sine(start as usize + i);
            *r = *l;
        }
        Some(asset) == self.asset
    }
}

fn node(settings: &[(u32, f32)]) -> DrumsNode {
    let mut node = DrumsNode::new();
    for &(id, value) in settings {
        node.set_param_immediate(id, value);
    }
    node
}

fn acoustic(settings: &[(u32, f32)]) -> DrumsNode {
    let mut node = node(settings);
    node.set_param_immediate(drum_params::KIT, drum_kit::ACOUSTIC as f32);
    node
}

fn hit(node: &mut DrumsNode, note_id: u32, pitch: u8, offset: u8, velocity: u8) {
    node.note_event(
        offset,
        NoteEvent::On {
            note_id,
            pitch,
            velocity,
        },
    );
}

fn play(node: &mut DrumsNode, source: &Sines, quanta: usize) -> [Vec<f32>; 2] {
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

fn setting(pitch: u8, setting: u32) -> u32 {
    pad_param(usize::from(pitch - drum_pad::FIRST_PITCH), setting)
}

fn rising_zeros(x: &[f32]) -> usize {
    x.windows(2).filter(|w| w[0] < 0.0 && w[1] >= 0.0).count()
}

#[test]
fn every_pad_of_the_acoustic_kit_plays_and_ends() {
    for pitch in drum_pad::FIRST_PITCH..drum_pad::FIRST_PITCH + drum_pad::COUNT as u8 {
        let mut drums = acoustic(&[]);
        hit(&mut drums, 1, pitch, 5, 127);
        assert_eq!(drums.active_voices(), 1);
        let out = play(&mut drums, &ALL, 40);
        assert_eq!(out[0][..5], [0.0; 5], "pad {pitch} starts at its offset");
        assert!(peak(&out[0]) > 0.05, "pad {pitch}: {}", peak(&out[0]));
        play(&mut drums, &ALL, 6 * 375);
        assert_eq!(drums.active_voices(), 0, "pad {pitch} ends");
    }
}

#[test]
fn velocity_sets_the_level_and_a_missing_layer_is_replaced() {
    let level = |velocity, source: &Sines| {
        let mut drums = acoustic(&[]);
        hit(&mut drums, 1, drum_pad::SNARE, 0, velocity);
        peak(&play(&mut drums, source, 4)[0])
    };
    assert!(level(127, &ALL) > 3.0 * level(50, &ALL));
    let only_loud = Sines {
        first_layer: 2,
        ..ALL
    };
    assert!(level(30, &only_loud) > 0.0);
    let nothing = Sines {
        first_layer: 3,
        ..ALL
    };
    assert_eq!(level(127, &nothing), 0.0);
}

#[test]
fn a_sample_of_the_user_replaces_its_pad_in_both_kits() {
    for kit in [drum_kit::ELECTRONIC, drum_kit::ACOUSTIC] {
        let mut drums = node(&[(drum_params::KIT, kit as f32)]);
        let mut samples = [None; drum_pad::COUNT];
        samples[1] = Some(CUSTOM);
        drums.set_pad_samples(samples);
        hit(&mut drums, 1, drum_pad::RIM, 0, 127);
        let out = play(&mut drums, &ALL, 80);
        for (i, x) in out[0][..9_600].iter().enumerate() {
            assert!((x - sine(i) * 0.7).abs() < 1e-4, "sample {i}: {x}");
        }
        assert_eq!(out[0], out[1]);
        assert_eq!(peak(&out[0][9_610..]), 0.0);
        assert_eq!(drums.active_voices(), 0);

        // Silence, rather than another sound, until it is loaded.
        hit(&mut drums, 2, drum_pad::RIM, 0, 127);
        let missing = Sines { asset: None, ..ALL };
        assert_eq!(peak(&play(&mut drums, &missing, 4)[0]), 0.0);
    }
}

#[test]
fn pad_settings_work_in_both_kits() {
    for kit in [drum_kit::ELECTRONIC, drum_kit::ACOUSTIC] {
        let render = |settings: &[(u32, f32)]| {
            let mut drums = node(settings);
            drums.set_param_immediate(drum_params::KIT, kit as f32);
            hit(&mut drums, 1, drum_pad::KICK, 0, 127);
            play(&mut drums, &ALL, 60)
        };
        let plain = render(&[]);
        let quiet = render(&[(setting(drum_pad::KICK, pad_setting::GAIN_DB), -6.0)]);
        let ratio = peak(&quiet[0]) / peak(&plain[0]);
        assert!((ratio - 0.501).abs() < 0.01, "kit {kit}: {ratio}");

        let left = render(&[(setting(drum_pad::KICK, pad_setting::PAN), -1.0)]);
        assert!(peak(&left[0]) > 0.1 && peak(&left[1]) < 1e-6, "kit {kit}");
        let right = render(&[(setting(drum_pad::KICK, pad_setting::PAN), 1.0)]);
        assert!(peak(&right[1]) > 0.1 && peak(&right[0]) < 1e-6, "kit {kit}");

        let high = render(&[(setting(drum_pad::KICK, pad_setting::TUNE_ST), 12.0)]);
        let ratio = rising_zeros(&high[0]) as f32 / rising_zeros(&plain[0]) as f32;
        assert!((1.6..2.4).contains(&ratio), "kit {kit}: {ratio}");

        // The settings of one pad leave the others alone.
        let other = render(&[(setting(drum_pad::SNARE, pad_setting::GAIN_DB), -20.0)]);
        assert_eq!(other, plain);
    }
}

#[test]
fn pads_of_a_choke_group_stop_each_other() {
    let ringing = |settings: &[(u32, f32)], first, second| {
        let mut drums = acoustic(settings);
        hit(&mut drums, 1, first, 0, 127);
        play(&mut drums, &ALL, 10);
        hit(&mut drums, 2, second, 64, 1);
        let out = play(&mut drums, &ALL, 30);
        assert!(peak(&out[0][..64]) > 0.05, "sounds until the offset");
        peak(&out[0][25 * Q..])
    };
    assert!(ringing(&[], drum_pad::HAT_OPEN, drum_pad::HAT_PEDAL) < 0.01);
    assert!(ringing(&[], drum_pad::CRASH, drum_pad::HAT_PEDAL) > 0.05);
    let choke = |pitch, group| (setting(pitch, pad_setting::CHOKE), group);
    let grouped = [choke(drum_pad::CRASH, 2.0), choke(drum_pad::RIDE, 2.0)];
    assert!(ringing(&grouped, drum_pad::CRASH, drum_pad::RIDE) < 0.01);
    let free = [choke(drum_pad::HAT_OPEN, 0.0)];
    assert!(ringing(&free, drum_pad::HAT_OPEN, drum_pad::HAT_PEDAL) > 0.05);
}

#[test]
fn repeats_kit_changes_and_stealing_do_not_click() {
    // The largest step of the loudest sine here, with a margin.
    let smooth = |x: &[f32]| {
        x.windows(2)
            .map(|w| (w[1] - w[0]).abs())
            .fold(0.0, f32::max)
    };
    let mut drums = acoustic(&[]);
    let mut all = Vec::new();
    for n in 0..12 {
        hit(&mut drums, n, drum_pad::HAT_OPEN, (n * 11) as u8, 127);
        assert_eq!(drums.active_voices(), 1);
        all.extend(play(&mut drums, &ALL, 3)[0].clone());
    }
    assert!(smooth(&all) < 0.1, "{}", smooth(&all));

    drums.set_param(drum_params::KIT, 0.0);
    hit(&mut drums, 20, drum_pad::HAT_OPEN, 0, 127);
    play(&mut drums, &ALL, 1);
    assert_eq!(drums.active_voices(), 1, "one sound per pad");
    assert_eq!(drums.first_to_steal(), Some((false, 20)));
    drums.kill(20);
    assert_eq!(drums.active_voices(), 0);
    drums.set_param(drum_params::KIT, 1.0);
    hit(&mut drums, 21, drum_pad::HAT_OPEN, 0, 127);
    play(&mut drums, &ALL, 1);
    drums.kill(21);
    assert_eq!(drums.active_voices(), 0);
    play(&mut drums, &ALL, 20);
    assert_eq!(peak(&play(&mut drums, &ALL, 1)[0]), 0.0);
}
