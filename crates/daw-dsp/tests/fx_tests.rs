//! What the five effects of PRD 0016 phase 1 do to a signal, on the nodes and in the engine.

use daw_dsp::{
    AudioEngine, DriveNode, DspNode, EngineConfig, FilterNode, GateNode, LimiterNode, ModNode,
    ParamOverrideTarget, QuantumTransport, TapeNode, UtilityNode, VoiceSource,
};
use daw_graph::{CompileOptions, CompiledClip, compile_into};
use daw_model::limits::{
    CANONICAL_SAMPLE_RATE_HZ, MAX_LIMITER_INSTANCES, MAX_MOD_INSTANCES, MAX_TAPE_INSTANCES,
};
use daw_model::plugins::{
    LIMITER_LATENCY_SAMPLES, URI_BUILTIN_LIMITER, URI_BUILTIN_MOD, URI_BUILTIN_TAPE, drive_model,
    drive_params, filter_params, gate_params, limiter_params, mod_mode, mod_params, tape_params,
    utility_params,
};
use daw_model::{
    AssetHash, AudioAsset, AudioCodec, Clip, ClipKind, EntityId, FiniteF32, PluginInstance, Rank,
    SongMeta, SongState, TimelinePos, Track, TrackKind,
};
use std::collections::BTreeMap;
use std::f64::consts::PI;

const Q: usize = 128;
const RATE: f64 = CANONICAL_SAMPLE_RATE_HZ as f64;
const LATENCY: usize = LIMITER_LATENCY_SAMPLES as usize;

type Stereo = (Vec<f32>, Vec<f32>);

fn with(mut node: impl DspNode + 'static, params: &[(u32, f32)]) -> Box<dyn DspNode> {
    for &(id, value) in params {
        node.set_param_immediate(id, value);
    }
    Box::new(node)
}

/// Runs whole quanta; the input is padded with silence.
fn run(node: &mut dyn DspNode, input: &Stereo) -> Stereo {
    let mut out = (Vec::new(), Vec::new());
    for (l, r) in input.0.chunks(Q).zip(input.1.chunks(Q)) {
        let (mut left, mut right) = ([0.0; Q], [0.0; Q]);
        left[..l.len()].copy_from_slice(l);
        right[..r.len()].copy_from_slice(r);
        node.process_stereo(&mut left, &mut right);
        out.0.extend_from_slice(&left);
        out.1.extend_from_slice(&right);
    }
    out
}

fn mono(signal: Vec<f32>) -> Stereo {
    (signal.clone(), signal)
}

fn sine(hz: f64, amp: f64, len: usize) -> Vec<f32> {
    (0..len)
        .map(|i| (amp * (2.0 * PI * hz * i as f64 / RATE).sin()) as f32)
        .collect()
}

fn noise(seed: u32, amp: f32, len: usize) -> Vec<f32> {
    let mut state = seed | 1;
    (0..len)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            (state as f32 / u32::MAX as f32 * 2.0 - 1.0) * amp
        })
        .collect()
}

fn db(linear: f64) -> f64 {
    20.0 * linear.max(1e-12).log10()
}

/// Amplitude of the sine at `hz` in `signal`.
fn amplitude_at(signal: &[f32], hz: f64) -> f64 {
    let (mut re, mut im, mut sum) = (0.0, 0.0, 0.0);
    for (i, &x) in signal.iter().enumerate() {
        // Hann window: the tones of a test need not fit the length exactly.
        let w = 0.5 - 0.5 * (2.0 * PI * i as f64 / signal.len() as f64).cos();
        let angle = 2.0 * PI * hz * i as f64 / RATE;
        re += w * f64::from(x) * angle.cos();
        im += w * f64::from(x) * angle.sin();
        sum += w;
    }
    2.0 * re.hypot(im) / sum
}

fn rms(signal: &[f32]) -> f64 {
    (signal.iter().map(|&x| f64::from(x).powi(2)).sum::<f64>() / signal.len() as f64).sqrt()
}

/// Without what is over 20 kHz: right below 24 kHz no short detector finds every peak.
fn audible(signal: &[f32]) -> Vec<f32> {
    const HALF: isize = 256;
    let cutoff = 2.0 * 20_000.0 / RATE;
    let taps: Vec<f64> = (-HALF..=HALF)
        .map(|k| {
            let t = k as f64 * cutoff;
            let sinc = if k == 0 {
                1.0
            } else {
                (PI * t).sin() / (PI * t)
            };
            cutoff * sinc * (PI * k as f64 / (2.0 * HALF as f64)).cos().powi(2)
        })
        .collect();
    (0..signal.len() as isize)
        .map(|n| {
            let at = |k: isize| Some(f64::from(*signal.get(usize::try_from(n - k).ok()?)?));
            taps.iter()
                .zip(-HALF..)
                .filter_map(|(h, k)| Some(h * at(k)?))
                .sum::<f64>() as f32
        })
        .collect()
}

fn sample_peak(signal: &[f32]) -> f64 {
    signal
        .iter()
        .fold(0.0, |peak, &x| f64::from(x.abs()).max(peak))
}

/// 8x oversampled with a 64-tap sinc: a stricter meter than the limiter's own 4x with 12 taps.
fn true_peak(signal: &[f32]) -> f64 {
    const HALF: isize = 32;
    let kernels: Vec<Vec<f64>> = (1..8)
        .map(|phase| {
            let frac = f64::from(phase) / 8.0;
            (1 - HALF..=HALF)
                .map(|k| {
                    let t = k as f64 - frac;
                    let window = (PI * t / (2.0 * (HALF as f64 + 1.0))).cos().powi(2);
                    (PI * t).sin() / (PI * t) * window
                })
                .collect()
        })
        .collect();
    let mut peak = sample_peak(signal);
    for n in 0..signal.len() as isize {
        for kernel in &kernels {
            let sum: f64 = kernel
                .iter()
                .zip(1 - HALF..)
                .filter_map(|(h, k)| {
                    Some(h * f64::from(*signal.get(usize::try_from(n + k).ok()?)?))
                })
                .sum();
            peak = peak.max(sum.abs());
        }
    }
    peak
}

// ─── Limiter ─────────────────────────────────────────────────────────────────

#[test]
fn limiter_below_the_ceiling_is_a_bit_exact_delay_of_its_reported_latency() {
    let mut node = with(LimiterNode::new(), &[]);
    assert_eq!(node.descriptor().latency_samples, 64);
    let input = (noise(1, 0.5, 4096), noise(2, 0.5, 4096));
    let out = run(node.as_mut(), &input);
    assert!(out.0[..LATENCY].iter().all(|&x| x == 0.0));
    assert_eq!(out.0[LATENCY..], input.0[..4096 - LATENCY]);
    assert_eq!(out.1[LATENCY..], input.1[..4096 - LATENCY]);
}

#[test]
fn limiter_keeps_the_true_peak_under_the_ceiling() {
    let len = 24_000;
    // Peaks right between samples: the samples themselves only reach -3 dB.
    let between: Vec<f32> = (0..len)
        .map(|i| 0.99 * (PI / 2.0 * i as f64 + PI / 4.0).sin() as f32)
        .collect();
    let clicks: Vec<f32> = (0..len)
        .map(|i| if i % 997 == 0 { 1.0 } else { 0.01 })
        .collect();
    let steps: Vec<f32> = (0..len)
        .map(|i| if (i / 97) % 2 == 0 { 0.9 } else { -0.9 })
        .collect();
    let bursts: Vec<f32> = noise(3, 1.0, len)
        .into_iter()
        .enumerate()
        .map(|(i, x)| if (i / 700) % 3 == 0 { x } else { x * 0.05 })
        .collect();
    let signals: [(&str, Vec<f32>); 8] = [
        ("between samples", between),
        ("noise", audible(&noise(4, 1.0, len))),
        ("clicks", audible(&clicks)),
        ("steps", audible(&steps)),
        ("bursts", audible(&bursts)),
        ("low sine", sine(50.0, 1.0, len)),
        ("mid sine", sine(997.0, 1.0, len)),
        ("high sine", sine(15_013.0, 1.0, len)),
    ];
    for (name, signal) in signals {
        for (gain_db, ceiling_db, release_ms) in [
            (0.0, -1.0, 100.0),
            (12.0, -1.0, 1.0),
            (24.0, 0.0, 30.0),
            (24.0, -12.0, 1000.0),
        ] {
            let mut node = with(
                LimiterNode::new(),
                &[
                    (limiter_params::GAIN_DB, gain_db),
                    (limiter_params::CEILING_DB, ceiling_db),
                    (limiter_params::RELEASE_MS, release_ms),
                ],
            );
            let out = run(node.as_mut(), &mono(signal.clone())).0;
            let peak = db(true_peak(&out));
            let over = peak - f64::from(ceiling_db);
            println!("{name} +{gain_db} dB, {release_ms} ms: {over:+.3} dB from the ceiling");
            assert!(
                over <= 0.0,
                "{name}, gain {gain_db}, ceiling {ceiling_db}, release {release_ms}: {over:+.3} dB"
            );
        }
    }
}

/// White noise up to 24 kHz has true peaks up to 1.7 dB over, but no sample is.
#[test]
fn limiter_keeps_every_sample_under_the_ceiling_whatever_the_bandwidth() {
    for gain_db in [0.0, 12.0, 24.0] {
        let mut node = with(
            LimiterNode::new(),
            &[
                (limiter_params::GAIN_DB, gain_db),
                (limiter_params::RELEASE_MS, 1.0),
            ],
        );
        let out = run(node.as_mut(), &mono(noise(4, 1.0, 48_000))).0;
        assert!(db(sample_peak(&out)) <= -1.0);
        assert!(db(true_peak(&out[..24_000])) <= 1.0);
    }
}

#[test]
fn limiter_reaches_the_ceiling_and_recovers_to_bit_exact() {
    let mut node = with(LimiterNode::new(), &[(limiter_params::RELEASE_MS, 20.0)]);
    let mut signal = sine(1000.0, 2.0, 9600);
    signal.extend(sine(1000.0, 0.25, 48_000));
    let out = run(node.as_mut(), &mono(signal.clone())).0;
    // Loud part: at the ceiling of -1 dB, less the 0.1 dB of safety.
    assert!((db(sample_peak(&out[4800..9600])) + 1.1).abs() < 0.05);
    // 20 ms after the loud part the reduction is at 37%, and in the end it is gone.
    let before = db(sample_peak(&out[9700..9760]) / 0.25);
    let after = db(sample_peak(&out[9600 + 1100..9600 + 1160]) / 0.25);
    assert!(
        before < -5.0 && after > -2.6 && after < -1.0,
        "{before} {after}"
    );
    assert_eq!(
        out[40_000..57_600],
        signal[40_000 - LATENCY..57_600 - LATENCY]
    );
}

#[test]
fn limiter_turns_both_channels_down_together() {
    let mut node = with(LimiterNode::new(), &[(limiter_params::GAIN_DB, 12.0)]);
    let left = sine(440.0, 0.9, 9600);
    let right: Vec<f32> = left.iter().map(|x| x * 0.25).collect();
    let out = run(node.as_mut(), &(left, right));
    for (l, r) in out.0.iter().zip(&out.1) {
        assert!((l * 0.25 - r).abs() < 1e-6, "{l} {r}");
    }
}

// ─── Gate ────────────────────────────────────────────────────────────────────

#[test]
fn gate_is_open_bit_exact_above_the_threshold_and_at_the_range_below() {
    let params = [
        (gate_params::THRESHOLD_DB, -30.0),
        (gate_params::RANGE_DB, -40.0),
        (gate_params::HOLD_MS, 20.0),
        (gate_params::RELEASE_MS, 50.0),
    ];
    let mut node = with(GateNode::new(), &params);
    let loud = sine(200.0, 0.5, 24_000);
    let quiet = sine(200.0, 0.01, 48_000);
    let signal = [loud, quiet].concat();
    let out = run(node.as_mut(), &mono(signal.clone())).0;
    assert_eq!(out[4800..24_000], signal[4800..24_000]);
    let floor = db(rms(&out[60_000..72_000]) / rms(&signal[60_000..]));
    assert!((floor + 40.0).abs() < 0.01, "{floor}");
}

#[test]
fn gate_holds_then_releases_in_the_times_that_are_set() {
    let params = [
        (gate_params::THRESHOLD_DB, -20.0),
        (gate_params::RANGE_DB, -80.0),
        (gate_params::ATTACK_MS, 1.0),
        (gate_params::HOLD_MS, 100.0),
        (gate_params::RELEASE_MS, 100.0),
    ];
    let mut node = with(GateNode::new(), &params);
    // DC shows the gain directly.
    let mut signal = vec![0.5; 9600];
    signal.extend(vec![0.001; 48_000]);
    let out = run(node.as_mut(), &mono(signal)).0;
    let gain = |ms: usize| f64::from(out[9600 + 48 * ms] / 0.001);
    // Attack: 63% after 1 ms.
    assert!((f64::from(out[47]) / 0.5 - 0.632).abs() < 0.02);
    let closing = (0..1000).find(|&ms| gain(ms) < 1.0).unwrap();
    assert!((100..=101).contains(&closing), "{closing}");
    let release = gain(closing + 100);
    assert!((release - 0.368).abs() < 0.02, "{release}");
}

#[test]
fn gate_does_not_chatter_at_the_threshold() {
    let params = [
        (gate_params::THRESHOLD_DB, -20.0),
        (gate_params::HOLD_MS, 15.0),
    ];
    let mut node = GateNode::new();
    for (id, value) in params {
        node.set_param_immediate(id, value);
    }
    // A 60 Hz tone that wobbles by 2 dB around the threshold.
    let mut switches = 0;
    let mut was_open = false;
    let mut at = 0;
    for _ in 0..750 {
        let mut block = [0.0f32; Q];
        for s in &mut block {
            let t = f64::from(at) / RATE;
            let level = 0.102 * 10f64.powf((2.0 * PI * 5.0 * t).sin() / 20.0);
            *s = (level * (2.0 * PI * 60.0 * t).sin()) as f32;
            at += 1;
        }
        node.process_stereo(&mut block.clone(), &mut block);
        switches += u32::from(node.is_open() != was_open);
        was_open = node.is_open();
    }
    assert_eq!(switches, 1, "it opens once and stays open");
}

// ─── Drive ───────────────────────────────────────────────────────────────────

/// Harmonics 2 to 5 relative to the fundamental, in dB.
fn harmonics(params: &[(u32, f32)], amp: f64) -> [f64; 4] {
    let mut node = with(DriveNode::new(), params);
    let out = run(node.as_mut(), &mono(sine(500.0, amp, 48_000))).0;
    let steady = &out[24_000..];
    let fundamental = amplitude_at(steady, 500.0);
    [2.0, 3.0, 4.0, 5.0].map(|n| db(amplitude_at(steady, 500.0 * n) / fundamental))
}

#[test]
fn drive_models_have_their_own_harmonics() {
    let of = |model: u32, drive_db: f32| {
        harmonics(
            &[
                (drive_params::MODEL, model as f32),
                (drive_params::DRIVE_DB, drive_db),
                (drive_params::TONE_HZ, 16_000.0),
            ],
            0.25,
        )
    };
    let clean = of(drive_model::CLEAN, 6.0);
    let crunch = of(drive_model::CRUNCH, 12.0);
    let tube = of(drive_model::TUBE, 12.0);
    let fuzz = of(drive_model::FUZZ, 20.0);
    println!("clean {clean:.1?}\ncrunch {crunch:.1?}\ntube {tube:.1?}\nfuzz {fuzz:.1?}");
    assert!(clean.iter().all(|&h| h < -30.0), "{clean:?}");
    // Symmetric models have odd harmonics only.
    assert!(clean[0] < -90.0 && crunch[0] < -90.0);
    assert!((-30.0..-15.0).contains(&crunch[1]), "{crunch:?}");
    assert!(tube[0] > -20.0 && tube[0] > tube[1], "{tube:?}");
    assert!(fuzz[1] > -12.0 && fuzz[0] > -40.0, "{fuzz:?}");
    // More drive, more distortion.
    let crunch_more = of(drive_model::CRUNCH, 24.0);
    assert!(crunch_more[1] > crunch[1] + 6.0);
}

#[test]
fn drive_folds_less_back_than_a_plain_waveshaper() {
    // The third harmonic of 15 kHz is 45 kHz, which folds back to 3 kHz without oversampling.
    let input = sine(15_000.0, 0.25, 48_000);
    let params = [
        (drive_params::DRIVE_DB, 12.0),
        (drive_params::TONE_HZ, 16_000.0),
    ];
    let mut node = with(DriveNode::new(), &params);
    let out = run(node.as_mut(), &mono(input.clone())).0;
    let alias = db(amplitude_at(&out[24_000..], 3_000.0) / amplitude_at(&out[24_000..], 15_000.0));
    let plain: Vec<f32> = input
        .iter()
        .map(|x| {
            let u = (x * 3.981).clamp(-1.5, 1.5);
            u - u * u * u * (4.0 / 27.0)
        })
        .collect();
    let plain_alias = db(amplitude_at(&plain, 3_000.0) / amplitude_at(&plain, 15_000.0));
    println!("alias at 3 kHz: {alias:.1} dB, without oversampling {plain_alias:.1} dB");
    assert!(plain_alias > -30.0 && alias < plain_alias - 40.0);
}

#[test]
fn drive_dry_mix_is_flat_and_a_partial_mix_does_not_comb() {
    let level = |params: &[(u32, f32)], hz: f64| {
        let mut node = with(DriveNode::new(), params);
        let out = run(node.as_mut(), &mono(sine(hz, 0.01, 24_000))).0;
        db(amplitude_at(&out[12_000..], hz) / 0.01)
    };
    for hz in [50.0, 1_000.0, 10_000.0, 18_000.0] {
        let dry = level(&[(drive_params::MIX_PCT, 0.0)], hz);
        assert!(dry.abs() < 0.01, "{hz} Hz: {dry}");
    }
    // At this level the shaper is linear. What is left is the tone filter, half and half.
    for hz in [100.0, 1_000.0, 5_000.0] {
        let set = |mix: f32| {
            level(
                &[
                    (drive_params::DRIVE_DB, 0.0),
                    (drive_params::TONE_HZ, 16_000.0),
                    (drive_params::MIX_PCT, mix),
                ],
                hz,
            )
        };
        let (wet, half) = (set(100.0), set(50.0));
        assert!(half >= wet - 0.01 && half < 0.05, "{hz} Hz: {wet} {half}");
    }
}

#[test]
fn drive_tone_and_cabinet_filter_the_top() {
    let level = |cab: f32, tone: f32, hz: f64| {
        let params = [
            (drive_params::DRIVE_DB, 0.0),
            (drive_params::CAB_SIM, cab),
            (drive_params::TONE_HZ, tone),
        ];
        let mut node = with(DriveNode::new(), &params);
        let out = run(node.as_mut(), &mono(sine(hz, 0.01, 24_000))).0;
        db(amplitude_at(&out[12_000..], hz) / 0.01)
    };
    let tone = level(0.0, 1_000.0, 1_000.0);
    assert!((tone + 3.0).abs() < 0.3, "{tone}");
    let cab = [40.0, 400.0, 2_800.0, 10_000.0].map(|hz| level(1.0, 16_000.0, hz));
    println!("cabinet at 40, 400, 2800, 10000 Hz: {cab:.1?}");
    assert!(cab[0] < -10.0 && cab[1].abs() < 1.0 && cab[2] > 3.0 && cab[3] < -24.0);
}

#[test]
fn drive_leaves_no_dc() {
    for model in [drive_model::TUBE, drive_model::FUZZ] {
        let params = [
            (drive_params::MODEL, model as f32),
            (drive_params::DRIVE_DB, 24.0),
        ];
        let mut node = with(DriveNode::new(), &params);
        let out = run(node.as_mut(), &mono(sine(500.0, 0.5, 48_000))).0;
        let mean = out[38_400..].iter().map(|&x| f64::from(x)).sum::<f64>() / 9_600.0;
        assert!(mean.abs() < 1e-3, "model {model}: {mean}");
    }
}

// ─── Mod ─────────────────────────────────────────────────────────────────────

#[test]
fn tremolo_moves_the_level_at_its_rate_and_depth() {
    let params = [
        (mod_params::MODE, mod_mode::TREMOLO as f32),
        (mod_params::RATE_HZ, 5.0),
        (mod_params::DEPTH_PCT, 50.0),
        (mod_params::MIX_PCT, 100.0),
    ];
    let mut node = with(ModNode::new(), &params);
    let out = run(node.as_mut(), &mono(vec![1.0; 48_000]));
    assert_eq!(out.0, out.1);
    let (min, max) = out
        .0
        .iter()
        .fold((9.0f32, 0.0f32), |(lo, hi), &x| (lo.min(x), hi.max(x)));
    assert!(
        (min - 0.5).abs() < 0.002 && (max - 1.0).abs() < 0.002,
        "{min} {max}"
    );
    let ups = out
        .0
        .windows(2)
        .filter(|w| w[0] < 0.75 && w[1] >= 0.75)
        .count();
    assert!((4..=5).contains(&ups), "{ups}");
}

#[test]
fn chorus_taps_move_around_14_ms_and_differ_between_the_channels() {
    let params = [
        (mod_params::DEPTH_PCT, 100.0),
        (mod_params::RATE_HZ, 1.0),
        (mod_params::MIX_PCT, 100.0),
    ];
    let mut node = with(ModNode::new(), &params);
    let clicks: Vec<f32> = (0..48_000)
        .map(|i| f32::from(u8::from(i % 2_400 == 0)))
        .collect();
    let out = run(node.as_mut(), &mono(clicks));
    let delays = |channel: &[f32]| -> Vec<f64> {
        channel
            .chunks(2_400)
            .map(|c| {
                let sum: f64 = c.iter().map(|&x| f64::from(x)).sum();
                // Not exactly 1, as the tap moves while it passes the click.
                assert!((sum - 1.0).abs() < 0.05, "one echo per click: {sum}");
                let center: f64 = c
                    .iter()
                    .enumerate()
                    .map(|(i, &x)| i as f64 * f64::from(x))
                    .sum();
                center / sum / 48.0
            })
            .collect()
    };
    let (left, right) = (delays(&out.0), delays(&out.1));
    // LFO at 1 Hz: left is a sine from 14 ms, right a cosine.
    for (i, (l, r)) in left.iter().zip(&right).enumerate() {
        // The click comes out one delay after it went in, when the LFO has moved on.
        let at = |ms: &f64| 2.0 * PI * (i as f64 / 20.0 + ms / 1000.0);
        assert!((l - (14.0 + 7.0 * at(l).sin())).abs() < 0.05, "{i}: {l}");
        assert!((r - (14.0 + 7.0 * at(r).cos())).abs() < 0.05, "{i}: {r}");
    }
}

#[test]
fn flanger_notches_the_spectrum() {
    // Without depth the tap stands still at 0.5 ms: a comb with its peaks at 0, 2, 4 kHz.
    let params = [
        (mod_params::MODE, mod_mode::FLANGER as f32),
        (mod_params::DEPTH_PCT, 0.0),
        (mod_params::MIX_PCT, 50.0),
    ];
    let level = |hz: f64| {
        let mut node = with(ModNode::new(), &params);
        let out = run(node.as_mut(), &mono(sine(hz, 0.1, 24_000))).0;
        db(amplitude_at(&out[12_000..], hz) / 0.1)
    };
    let (peak, notch) = (level(2_000.0), level(1_000.0));
    println!("flanger peak {peak:.1} dB, notch {notch:.1} dB");
    assert!(peak > 4.0 && notch < -8.0);
}

#[test]
fn mod_repeats_after_a_reset_and_switches_modes_without_a_click() {
    let input = mono(sine(220.0, 0.5, 9_600));
    let mut node = ModNode::new();
    let first = run(&mut node, &input);
    node.reset();
    assert_eq!(run(&mut node, &input), first);

    let steepest = |x: &[f32]| {
        x.windows(2)
            .map(|w| (w[1] - w[0]).abs())
            .fold(0.0, f32::max)
    };
    let mut joined = first.0;
    for mode in [mod_mode::TREMOLO, mod_mode::FLANGER, mod_mode::CHORUS] {
        node.set_param(mod_params::MODE, mode as f32);
        joined.extend(run(&mut node, &input).0[..4_800].iter());
    }
    // Within one mode, since the input itself jumps where the runs meet.
    assert!(steepest(&joined[9_600..14_400]) < 0.05);
}

// ─── Utility ─────────────────────────────────────────────────────────────────

#[test]
fn utility_defaults_are_bit_exact() {
    let input = (noise(5, 0.9, 1024), noise(6, 0.9, 1024));
    assert_eq!(run(&mut UtilityNode::new(), &input), input);
}

#[test]
fn utility_gain_polarity_and_width() {
    let input = (noise(7, 0.5, 1024), noise(8, 0.5, 1024));
    let of = |params: &[(u32, f32)]| run(with(UtilityNode::new(), params).as_mut(), &input);
    let near = |a: f32, b: f32| (a - b).abs() < 1e-6;
    let all = |out: &Stereo, expected: &dyn Fn(f32, f32) -> (f32, f32)| {
        for i in 0..1024 {
            let (l, r) = expected(input.0[i], input.1[i]);
            assert!(near(out.0[i], l) && near(out.1[i], r), "sample {i}");
        }
    };
    let half = 10f32.powf(-6.0 / 20.0);
    all(&of(&[(utility_params::GAIN_DB, -6.0)]), &|l, r| {
        (l * half, r * half)
    });
    all(&of(&[(utility_params::INVERT_L, 1.0)]), &|l, r| (-l, r));
    all(&of(&[(utility_params::INVERT_R, 1.0)]), &|l, r| (l, -r));
    all(&of(&[(utility_params::WIDTH_PCT, 0.0)]), &|l, r| {
        ((l + r) / 2.0, (l + r) / 2.0)
    });
    all(&of(&[(utility_params::WIDTH_PCT, 200.0)]), &|l, r| {
        ((3.0 * l - r) / 2.0, (3.0 * r - l) / 2.0)
    });
}

#[test]
fn utility_makes_only_the_bass_mono() {
    let side_level = |hz: f64| {
        let mut node = with(
            UtilityNode::new(),
            &[(utility_params::MONO_BELOW_HZ, 200.0)],
        );
        let left = sine(hz, 0.5, 48_000);
        let right = left.iter().map(|x| -x).collect();
        let out = run(node.as_mut(), &(left, right));
        db(amplitude_at(&out.0[24_000..], hz) / 0.5)
    };
    let levels = [50.0, 200.0, 2_000.0].map(side_level);
    assert!(
        levels[0] < -23.0 && (levels[1] + 3.0).abs() < 0.1 && levels[2].abs() < 0.01,
        "{levels:?}"
    );

    let mut node = with(
        UtilityNode::new(),
        &[(utility_params::MONO_BELOW_HZ, 200.0)],
    );
    let input = mono(sine(50.0, 0.5, 4_800));
    let out = run(node.as_mut(), &input);
    assert_eq!(out.0[..4_800], input.0[..], "the middle passes");
}

// ─── All nodes ───────────────────────────────────────────────────────────────

fn nodes() -> [(&'static str, Box<dyn DspNode>); 7] {
    [
        ("limiter", Box::new(LimiterNode::new())),
        ("gate", Box::new(GateNode::new())),
        ("drive", Box::new(DriveNode::new())),
        ("mod", Box::new(ModNode::new())),
        ("utility", Box::new(UtilityNode::new())),
        ("filter", Box::new(FilterNode::new())),
        ("tape", Box::new(TapeNode::new())),
    ]
}

#[test]
fn defaults_of_the_nodes_are_those_of_the_descriptors() {
    for ((name, mut untouched), (_, mut set)) in nodes().into_iter().zip(nodes()) {
        for param in set.descriptor().params.clone().iter() {
            set.set_param_immediate(param.param_id, param.default);
        }
        let input = (noise(9, 0.7, 9_600), noise(10, 0.7, 9_600));
        assert_eq!(
            run(untouched.as_mut(), &input),
            run(set.as_mut(), &input),
            "{name}"
        );
    }
}

#[test]
fn bad_params_are_ignored_and_poisoned_input_does_not_stay() {
    for (name, mut node) in nodes() {
        let clean = (noise(11, 0.3, 9_600), noise(12, 0.3, 9_600));
        let expected = run(node.as_mut(), &clean);
        node.reset();
        let params = node.descriptor().params.clone();
        for param in params.iter() {
            node.set_param(param.param_id, f32::NAN);
            node.set_param_immediate(param.param_id, f32::INFINITY);
        }
        node.set_param(999, 1.0);
        assert_eq!(run(node.as_mut(), &clean), expected, "{name}: params");

        for param in params.iter() {
            for value in [
                param.max * 10.0 + 1.0,
                param.min * 10.0 - 1.0,
                param.max,
                param.min,
            ] {
                node.set_param(param.param_id, value);
                let out = run(node.as_mut(), &clean);
                assert!(out.0.iter().chain(&out.1).all(|x| x.is_finite()), "{name}");
            }
            node.set_param(param.param_id, param.default);
        }

        let mut poison = clean.clone();
        for (i, bad) in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, f32::MAX, 1e-40]
            .into_iter()
            .enumerate()
        {
            poison.0[100 + 200 * i] = bad;
            poison.1[150 + 200 * i] = bad;
        }
        run(node.as_mut(), &poison);
        let after = run(node.as_mut(), &clean);
        assert!(
            after
                .0
                .iter()
                .chain(&after.1)
                .all(|x| x.is_finite() && x.abs() < 10.0),
            "{name}: poisoned"
        );
    }
}

#[test]
fn silence_ends_in_exact_zeros_without_subnormals() {
    let mut limiter = LimiterNode::new();
    let mut gate = GateNode::new();
    let mut drive = DriveNode::new();
    let mut modulation = ModNode::new();
    let mut utility = UtilityNode::new();
    let mut filter = FilterNode::new();
    let mut tape = TapeNode::new();
    filter.set_param_immediate(filter_params::RESONANCE_PCT, 100.0);
    tape.set_param_immediate(tape_params::MIX_PCT, 60.0);
    limiter.set_param_immediate(limiter_params::GAIN_DB, 24.0);
    drive.set_param_immediate(drive_params::CAB_SIM, 1.0);
    drive.set_param_immediate(drive_params::MIX_PCT, 60.0);
    modulation.set_param_immediate(mod_params::MODE, mod_mode::FLANGER as f32);
    utility.set_param_immediate(utility_params::MONO_BELOW_HZ, 20.0);
    let mut signal = noise(13, 0.9, 4_800);
    signal.resize(48_000 * 8, 0.0);
    let input = (signal.clone(), signal.iter().map(|x| -x * 0.5).collect());
    let nodes: [(&str, &mut dyn DspNode); 7] = [
        ("limiter", &mut limiter),
        ("gate", &mut gate),
        ("drive", &mut drive),
        ("mod", &mut modulation),
        ("utility", &mut utility),
        ("filter", &mut filter),
        ("tape", &mut tape),
    ];
    for (name, node) in nodes {
        let out = run(node, &input);
        let mut samples = out.0.iter().chain(&out.1);
        assert!(
            samples.all(|x| *x == 0.0 || x.is_normal()),
            "{name}: subnormal"
        );
        let last = out.0.iter().rposition(|&x| x != 0.0).unwrap_or(0);
        assert!(
            last < 48_000 * 7,
            "{name}: sample {last} is {}",
            out.0[last]
        );
    }
    assert!(limiter.is_state_zero());
    assert!(drive.is_state_zero());
    assert!(modulation.is_state_zero());
    assert!(utility.is_state_zero());
    assert!(filter.is_state_zero());
    assert!(tape.is_state_zero());
}

#[test]
fn params_and_switches_do_not_click() {
    // A slow sine moves by at most 0.0033 per sample, so a jump would stand out.
    for (name, mut node) in nodes() {
        if name == "drive" {
            node.set_param_immediate(drive_params::DRIVE_DB, 0.0);
        }
        let mut last = None;
        let mut at = 0;
        for quantum in 0..600 {
            if quantum % 50 == 25 {
                let params = node.descriptor().params.clone();
                let param = &params[(quantum / 50) % params.len()];
                // A step within reason: a full gain sweep in one quantum is loud by itself.
                let value = match param.step {
                    Some(_) => param.max - param.default,
                    None => param.default + (param.max - param.default) * 0.1,
                };
                node.set_param(param.param_id, value);
            }
            let mut left = [0.0f32; Q];
            for s in &mut left {
                *s = (0.3 * (2.0 * PI * 80.0 * f64::from(at) / RATE).sin()) as f32;
                at += 1;
            }
            let mut right = left;
            node.process_stereo(&mut left, &mut right);
            for &x in &left {
                let step: f32 = (x - last.unwrap_or(x)).abs();
                // Not at the start, where the gate opens.
                assert!(
                    quantum < 20 || step < 0.03,
                    "{name}, quantum {quantum}: {step}"
                );
                last = Some(x);
            }
        }
    }
}

// ─── In the engine ───────────────────────────────────────────────────────────

fn id(kind: u8, n: u8) -> EntityId {
    let mut b = [0u8; 16];
    b[0] = kind;
    b[15] = n;
    EntityId::from_bytes(b)
}

/// Tracks with the same endless clip, straight to Master.
fn song(tracks: u8) -> SongState {
    let master = id(1, 0);
    let hash = AssetHash::from_bytes([7; 32]);
    let fin = |v| FiniteF32::new(v).unwrap();
    let mut song = SongState {
        meta: SongMeta {
            title: "FX".into(),
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            ppq: 960,
            time_sig_num: 4,
            time_sig_den: 4,
            master_track_id: master,
            default_groove_id: None,
            groove_amount_bp: 10_000,
        },
        tempo_events: BTreeMap::new(),
        tracks: BTreeMap::new(),
        audio_assets: BTreeMap::new(),
        clips: BTreeMap::new(),
        plugins: BTreeMap::new(),
        plugin_params: BTreeMap::new(),
        pad_samples: BTreeMap::new(),
        markers: BTreeMap::new(),
        grooves: BTreeMap::new(),
        automation_points: BTreeMap::new(),
        routes: BTreeMap::new(),
        notes: BTreeMap::new(),
    };
    let mut rank = Rank::first();
    for n in 0..=tracks {
        let is_master = n == 0;
        song.tracks.insert(
            if is_master { master } else { id(2, n) },
            Track {
                name: "T".into(),
                kind: if is_master {
                    TrackKind::Master
                } else {
                    TrackKind::Audio
                },
                rank: rank.clone(),
                color_rgb: 0,
                gain_db: fin(0.0),
                // Hard left is unity gain.
                pan: fin(if is_master { 0.0 } else { -1.0 }),
                mute: false,
                solo: false,
                output_track_id: (!is_master).then_some(master),
                deleted: false,
                groove_mode: daw_model::GrooveMode::Inherit,
            },
        );
        rank = Rank::after(&rank).unwrap();
        if !is_master {
            song.clips.insert(
                id(3, n),
                Clip {
                    track_id: id(2, n),
                    name: String::new(),
                    start: TimelinePos::Samples(0),
                    mute: false,
                    kind: ClipKind::Audio {
                        asset_hash: hash,
                        asset_offset_samples: 0,
                        length_samples: 960_000,
                        gain_db: fin(0.0),
                        fade_in_samples: 0,
                        fade_out_samples: 0,
                    },
                    deleted: false,
                },
            );
        }
    }
    song.audio_assets.insert(
        hash,
        AudioAsset {
            hash,
            sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
            channels: 2,
            total_samples: 960_000,
            chunk_hashes: vec![hash; 10],
            peaks_hash: hash,
            codec: AudioCodec::PcmF32Le,
        },
    );
    song
}

fn insert(song: &mut SongState, n: u8, track_id: EntityId, uri: &str) -> EntityId {
    let plugin_id = id(4, n);
    song.plugins.insert(
        plugin_id,
        PluginInstance {
            track_id,
            slot_rank: Rank::first(),
            plugin_uri: uri.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        },
    );
    plugin_id
}

struct Tone(f64);

impl Tone {
    fn at(&self, sample: u64) -> f32 {
        (0.2 * (2.0 * PI * self.0 * sample as f64 / RATE).sin()) as f32
    }
}

impl VoiceSource for Tone {
    fn read_clip(
        &self,
        _: &CompiledClip,
        at: u64,
        _: usize,
        left: &mut [f32],
        right: &mut [f32],
    ) -> bool {
        for (i, (l, r)) in left.iter_mut().zip(right).enumerate() {
            *l = self.at(at + i as u64);
            *r = *l;
        }
        true
    }
}

struct Player {
    engine: Box<AudioEngine>,
    sample: i64,
}

impl Player {
    fn new(song: &SongState) -> Self {
        let mut player = Self {
            engine: AudioEngine::new(EngineConfig::default()),
            sample: 0,
        };
        player.load(song, CompileOptions::default());
        player.engine.reset_for_seek(0);
        player
    }

    fn load(&mut self, song: &SongState, options: CompileOptions) {
        let diagnostics = compile_into(song, options, self.engine.inactive_graph_mut());
        assert!(diagnostics.is_empty(), "{diagnostics:?}");
        self.engine.commit_inactive_graph();
    }

    fn play(&mut self, tone: &Tone, quanta: usize) -> Vec<f32> {
        let mut out = Vec::new();
        let silence = [0.0; Q];
        for _ in 0..quanta {
            let (mut left, mut right) = ([0.0; Q], [0.0; Q]);
            self.engine.process_quantum(
                QuantumTransport {
                    transport_sample: self.sample,
                    playback_clock: self.sample as i32,
                    is_playing: true,
                    ..QuantumTransport::default()
                },
                &[&silence, &silence],
                tone,
                &mut [&mut left, &mut right],
            );
            self.sample += Q as i64;
            out.extend_from_slice(&left);
        }
        out
    }
}

#[test]
fn a_track_without_a_limiter_stays_in_phase_with_one_that_has_it() {
    let mut song = song(2);
    insert(&mut song, 1, id(2, 1), URI_BUILTIN_LIMITER);
    let mut player = Player::new(&song);
    assert_eq!(player.engine.active_graph().pdc_master_latency, 64);
    let tone = Tone(1234.0);
    let out = player.play(&tone, 100);
    assert!(out[..LATENCY].iter().all(|&x| x == 0.0));
    for (i, &x) in out[LATENCY..].iter().enumerate() {
        assert_eq!(x, 2.0 * tone.at(i as u64), "sample {i}");
    }
}

/// 375 Hz is where 64 samples are half a turn: there a crossfade of input and output would
/// cancel in the middle.
#[test]
fn bypassing_a_limiter_neither_combs_nor_clicks() {
    let mut song = song(1);
    let limiter = insert(&mut song, 1, id(1, 0), URI_BUILTIN_LIMITER);
    let tone = Tone(375.0);
    let mut player = Player::new(&song);
    let mut out = player.play(&tone, 20);
    song.plugins.get_mut(&limiter).unwrap().bypass = true;
    player.load(&song, CompileOptions::default());
    let off = player.play(&tone, 20);
    // The signal itself goes on from the first sample, plus the falling de-click offset.
    let offset = out[out.len() - 1] - tone.at(20 * 128);
    for (i, &x) in off.iter().enumerate() {
        let declick = offset * (127 - i.min(127)) as f32 / 128.0;
        assert!(
            (x - tone.at((20 * Q + i) as u64) - declick).abs() < 1e-5,
            "sample {i}"
        );
    }
    out.extend(off);
    song.plugins.get_mut(&limiter).unwrap().bypass = false;
    player.load(&song, CompileOptions::default());
    let on = player.play(&tone, 20);
    assert_eq!(on[Q], tone.at((41 * Q - LATENCY) as u64));
    out.extend(on);
    // The tone moves by 0.0098 per sample at most.
    let steepest = out
        .windows(2)
        .map(|w| (w[1] - w[0]).abs())
        .fold(0.0, f32::max);
    assert!(steepest < 0.02, "{steepest}");
}

#[test]
fn low_latency_mode_takes_the_limiter_out_of_the_armed_path() {
    let mut song = song(1);
    insert(&mut song, 1, id(1, 0), URI_BUILTIN_LIMITER);
    let tone = Tone(375.0);
    let mut player = Player::new(&song);
    player.play(&tone, 10);
    let armed = CompileOptions {
        low_latency_armed_track: Some(id(2, 1)),
    };
    player.load(&song, armed);
    assert_eq!(player.engine.active_graph().pdc_master_latency, 0);
    let out = player.play(&tone, 4);
    assert_eq!(out[Q], tone.at((11 * Q) as u64));
}

#[test]
fn live_params_reach_the_limiter() {
    let mut song = song(1);
    let limiter = insert(&mut song, 1, id(1, 0), URI_BUILTIN_LIMITER);
    let mut player = Player::new(&song);
    player.engine.set_param_override(
        ParamOverrideTarget::PluginParam {
            plugin_id: limiter,
            param_id: limiter_params::CEILING_DB,
        },
        -20.0,
    );
    let out = player.play(&Tone(1000.0), 100);
    assert!((db(sample_peak(&out[6_400..])) + 20.1).abs() < 0.05);
}

#[test]
fn pools_are_bounded() {
    for (uri, max) in [
        (URI_BUILTIN_LIMITER, MAX_LIMITER_INSTANCES),
        (URI_BUILTIN_MOD, MAX_MOD_INSTANCES),
        (URI_BUILTIN_TAPE, MAX_TAPE_INSTANCES),
    ] {
        let mut song = song(10);
        for n in 0..70u8 {
            insert(&mut song, n, id(2, 1 + n % 10), uri);
        }
        let mut engine = AudioEngine::new(EngineConfig::default());
        let diagnostics = compile_into(
            &song,
            CompileOptions::default(),
            engine.inactive_graph_mut(),
        );
        assert_eq!(diagnostics.len(), 70 - max, "{uri}");
        engine.commit_inactive_graph();
        let active = engine.active_graph().plugins().iter();
        assert_eq!(active.filter(|p| !p.effective_bypass).count(), max);
    }
}

/// Prints the time per quantum of each effect: `cargo test --release -p daw-dsp --test fx_tests --
/// --ignored --nocapture`. The fastest of many runs, which other programs disturb least.
#[test]
#[ignore = "a measurement"]
fn cost_per_quantum() {
    let nodes: Vec<(&str, Box<dyn DspNode>)> = vec![
        (
            "limiter",
            with(LimiterNode::new(), &[(limiter_params::GAIN_DB, 12.0)]),
        ),
        ("gate", with(GateNode::new(), &[])),
        ("drive, all wet", with(DriveNode::new(), &[])),
        (
            "drive, mix and cabinet",
            with(
                DriveNode::new(),
                &[(drive_params::MIX_PCT, 80.0), (drive_params::CAB_SIM, 1.0)],
            ),
        ),
        ("chorus", with(ModNode::new(), &[])),
        ("filter", with(FilterNode::new(), &[])),
        (
            "tape",
            with(TapeNode::new(), &[(tape_params::MIX_PCT, 80.0)]),
        ),
        (
            "utility",
            with(
                UtilityNode::new(),
                &[(utility_params::MONO_BELOW_HZ, 120.0)],
            ),
        ),
    ];
    let input = (noise(20, 0.5, Q), noise(21, 0.5, Q));
    for (name, mut node) in nodes {
        let mut best = f64::MAX;
        for _ in 0..20_000 {
            let (mut l, mut r) = ([0.0; Q], [0.0; Q]);
            l.copy_from_slice(&input.0);
            r.copy_from_slice(&input.1);
            let start = std::time::Instant::now();
            node.process_stereo(&mut l, &mut r);
            best = best.min(start.elapsed().as_secs_f64() * 1e6);
            std::hint::black_box((l, r));
        }
        println!("{name}: {best:.2} us");
    }
}
