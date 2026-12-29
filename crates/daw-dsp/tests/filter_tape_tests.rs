//! What the Auto-Filter and Tape do to a signal (PRD 0016 §2.1c).

use daw_dsp::{DspNode, FilterNode, TapeNode};
use daw_model::plugins::{filter_mode, filter_params, tape_params};
use std::f64::consts::PI;

const Q: usize = 128;
const RATE: f64 = 48_000.0;

fn sine(hz: f64, amp: f64, len: usize) -> Vec<f32> {
    (0..len)
        .map(|i| (amp * (2.0 * PI * hz * i as f64 / RATE).sin()) as f32)
        .collect()
}

fn noise(seed: u32, len: usize) -> Vec<f32> {
    let mut state = seed | 1;
    (0..len)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state as f32 / u32::MAX as f32 * 2.0 - 1.0
        })
        .collect()
}

/// Runs whole quanta of a mono signal, and returns the left side.
fn run(node: &mut dyn DspNode, input: &[f32]) -> Vec<f32> {
    let mut out = Vec::new();
    for block in input.chunks_exact(Q) {
        let mut left: [f32; Q] = block.try_into().unwrap();
        let mut right = left;
        node.process_stereo(&mut left, &mut right);
        out.extend_from_slice(&left);
    }
    out
}

fn with<N: DspNode>(mut node: N, params: &[(u32, f32)]) -> N {
    for &(id, value) in params {
        node.set_param_immediate(id, value);
    }
    node
}

/// Amplitude of the sine at `hz`.
fn amplitude_at(signal: &[f32], hz: f64) -> f64 {
    let (mut re, mut im, mut sum) = (0.0, 0.0, 0.0);
    for (i, &x) in signal.iter().enumerate() {
        let w = 0.5 - 0.5 * (2.0 * PI * i as f64 / signal.len() as f64).cos();
        let angle = 2.0 * PI * hz * i as f64 / RATE;
        re += w * f64::from(x) * angle.cos();
        im += w * f64::from(x) * angle.sin();
        sum += w;
    }
    2.0 * re.hypot(im) / sum
}

fn db(x: f64) -> f64 {
    20.0 * x.max(1e-12).log10()
}

fn still_filter(mode: u32, cutoff_hz: f32, resonance_pct: f32) -> FilterNode {
    with(
        FilterNode::new(),
        &[
            (filter_params::MODE, mode as f32),
            (filter_params::CUTOFF_HZ, cutoff_hz),
            (filter_params::RESONANCE_PCT, resonance_pct),
            (filter_params::LFO_DEPTH_PCT, 0.0),
        ],
    )
}

fn response_db(mut node: impl DspNode, hz: f64) -> f64 {
    let out = run(&mut node, &sine(hz, 0.1, 48_000));
    db(amplitude_at(&out[24_000..], hz) / 0.1)
}

/// The numbers are also those of `filterResponseDb` in `web/src/ui/plugins/fxDsp.test.ts`.
#[test]
fn filter_modes_pass_what_they_should() {
    for (mode, below, at, above) in [
        (filter_mode::LOW_PASS, 0.0, -3.0, -40.0),
        (filter_mode::BAND_PASS, -17.0, 0.0, -17.0),
        (filter_mode::HIGH_PASS, -40.0, -3.0, 0.0),
        (filter_mode::NOTCH, 0.0, -60.0, 0.0),
    ] {
        let at_hz = |hz| response_db(still_filter(mode, 1_000.0, 0.0), hz);
        assert!(
            (at_hz(100.0) - below).abs() < 0.6,
            "{mode}: {}",
            at_hz(100.0)
        );
        let center = at_hz(1_000.0);
        if at < -50.0 {
            assert!(center < at, "{mode}: {center}");
        } else {
            assert!((center - at).abs() < 0.1, "{mode}: {center}");
        }
        assert!(
            (at_hz(10_000.0) - above).abs() < 4.5,
            "{mode}: {}",
            at_hz(10_000.0)
        );
    }
    // The peak of the low-pass grows to the 22 dB that the parameter promises.
    let peak = response_db(still_filter(filter_mode::LOW_PASS, 1_000.0, 100.0), 1_000.0);
    assert!((peak - db(12.0)).abs() < 0.1, "{peak}");
}

#[test]
fn filter_lfo_sweeps_the_cutoff_at_its_rate() {
    let mut node = with(
        still_filter(filter_mode::LOW_PASS, 1_000.0, 0.0),
        &[
            (filter_params::LFO_RATE_HZ, 2.0),
            (filter_params::LFO_DEPTH_PCT, 100.0),
        ],
    );
    let out = run(&mut node, &sine(2_000.0, 0.5, 48_000));
    // The LFO peaks at 1/8 s and 5/8 s, and is lowest at 3/8 s and 7/8 s.
    let level = |at: usize| amplitude_at(&out[at - 600..at + 600], 2_000.0);
    for at in [6_000, 30_000] {
        assert!(level(at) > 0.48, "open: {}", level(at));
        assert!(level(at + 12_000) < 0.01, "closed: {}", level(at + 12_000));
    }
}

#[test]
fn filter_envelope_opens_with_the_level() {
    for (amount, loud_is_open) in [(100.0, true), (-100.0, false)] {
        let ratio = |amp: f64| {
            let mut node = with(
                still_filter(filter_mode::LOW_PASS, 500.0, 0.0),
                &[(filter_params::ENV_AMOUNT_PCT, amount)],
            );
            let out = run(&mut node, &sine(2_000.0, amp, 24_000));
            amplitude_at(&out[12_000..], 2_000.0) / amp
        };
        let (quiet, loud) = (ratio(0.004), ratio(0.5));
        assert_eq!(loud > 4.0 * quiet, loud_is_open, "{amount}: {quiet} {loud}");
        assert_eq!(
            quiet > 4.0 * loud,
            !loud_is_open,
            "{amount}: {quiet} {loud}"
        );
    }
}

#[test]
fn both_stay_bounded_at_every_extreme_and_under_fast_automation() {
    let input = noise(5, 48_000);
    let nodes: [(&str, Box<dyn DspNode>); 2] = [
        ("filter", Box::new(FilterNode::new())),
        ("tape", TapeNode::new_boxed()),
    ];
    for (name, mut node) in nodes {
        let params = node.descriptor().params.clone();
        // Every corner of the ranges.
        for corner in 0..1u32 << params.len() {
            for (k, p) in params.iter().enumerate() {
                let high = corner >> k & 1 == 1;
                node.set_param_immediate(p.param_id, if high { p.max } else { p.min });
            }
            node.set_tempo(120.0, Some(0.0));
            let out = run(node.as_mut(), &input[..2_560]);
            let peak = out.iter().fold(0.0f32, |m, x| m.max(x.abs()));
            assert!(
                peak.is_finite() && peak < 24.0,
                "{name}, corner {corner}: {peak}"
            );
        }
        // Every parameter jumps to a random place in every quantum.
        let mut random = noise(77, 375 * params.len()).into_iter();
        for block in input.chunks_exact(Q) {
            for p in params.iter() {
                let u = random.next().unwrap() * 0.5 + 0.5;
                node.set_param(p.param_id, p.min + (p.max - p.min) * u);
            }
            let out = run(node.as_mut(), block);
            assert!(
                out.iter().all(|x| x.is_finite() && x.abs() < 24.0),
                "{name}"
            );
        }
    }
}

const STILL_TAPE: [(u32, f32); 5] = [
    (tape_params::DRIVE_DB, 0.0),
    (tape_params::WOW_PCT, 0.0),
    (tape_params::FLUTTER_PCT, 0.0),
    (tape_params::TONE_HZ, 20_000.0),
    (tape_params::NOISE_PCT, 0.0),
];

#[test]
fn tape_adds_odd_harmonics_as_it_is_driven() {
    let third = |drive_db: f32| {
        let mut node = with(TapeNode::new(), &STILL_TAPE);
        node.set_param_immediate(tape_params::DRIVE_DB, drive_db);
        let out = run(&mut node, &sine(500.0, 0.5, 48_000));
        let at = |k: f64| amplitude_at(&out[24_000..], 500.0 * k);
        assert!(db(at(2.0) / at(1.0)) < -80.0, "even harmonics");
        db(at(3.0) / at(1.0))
    };
    let (soft, hot) = (third(0.0), third(18.0));
    assert!((-40.0..-30.0).contains(&soft), "{soft}");
    assert!((-15.0..-9.5).contains(&hot), "{hot}");
}

#[test]
fn a_still_tape_does_not_comb_and_the_tone_cuts_the_top() {
    let level = |hz: f64, params: &[(u32, f32)]| {
        let node = with(with(TapeNode::new(), &STILL_TAPE), params);
        response_db(node, hz)
    };
    for hz in [100.0, 1_000.0, 5_000.0, 12_000.0] {
        let half = level(hz, &[(tape_params::MIX_PCT, 50.0)]);
        assert!(half.abs() < 2.0, "{hz} Hz: {half}");
    }
    let dull = level(8_000.0, &[(tape_params::TONE_HZ, 2_000.0)]);
    assert!((-26.0..-23.0).contains(&dull), "{dull}");
}

/// Largest distance of the pitch from 1 kHz in cents, from the zero crossings.
fn pitch_swing_cents(signal: &[f32]) -> f64 {
    let crossings: Vec<f64> = signal
        .windows(2)
        .enumerate()
        .filter(|(_, w)| w[0] < 0.0 && w[1] >= 0.0)
        .map(|(i, w)| i as f64 + f64::from(w[0] / (w[0] - w[1])))
        .collect();
    crossings
        .windows(11)
        .map(|w| (1_200.0 * (480.0 / (w[10] - w[0])).log2()).abs())
        .fold(0.0, f64::max)
}

#[test]
fn wow_and_flutter_bend_the_pitch() {
    for (params, low, high) in [
        ([0.0, 0.0], 0.0, 0.1),
        ([100.0, 0.0], 25.0, 50.0),
        ([0.0, 100.0], 10.0, 30.0),
        ([100.0, 100.0], 35.0, 75.0),
    ] {
        let mut node = with(TapeNode::new(), &STILL_TAPE);
        node.set_param_immediate(tape_params::WOW_PCT, params[0]);
        node.set_param_immediate(tape_params::FLUTTER_PCT, params[1]);
        let out = run(&mut node, &sine(1_000.0, 0.3, 48_000 * 8));
        let swing = pitch_swing_cents(&out[4_800..]);
        assert!((low..high).contains(&swing), "{params:?}: {swing} cents");
    }
}

#[test]
fn the_hiss_plays_with_the_song_and_repeats() {
    let mut node = with(TapeNode::new(), &STILL_TAPE);
    node.set_param_immediate(tape_params::NOISE_PCT, 100.0);
    let silence = [0.0; 4_800];
    assert!(run(&mut node, &silence[..4_736]).iter().all(|&x| x == 0.0));
    node.set_tempo(120.0, Some(0.0));
    let first = run(&mut node, &silence);
    let peak = first.iter().fold(0.0f32, |m, x| m.max(x.abs()));
    assert!((0.01..0.03).contains(&peak), "{peak}");
    node.reset();
    let second = run(&mut node, &silence);
    assert_eq!(first, second);
    node.set_tempo(120.0, None);
    let after = run(&mut node, &silence);
    assert!(after[2_400..].iter().all(|x| x.abs() < 1e-5));
}
