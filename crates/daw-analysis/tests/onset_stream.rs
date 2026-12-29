//! The streaming onset analysis finds exactly what `detect_onsets` always found, however the
//! audio is cut into pieces.
#![cfg(feature = "fft")]

mod reference;

use daw_analysis::{OnsetAnalyzer, OnsetConfig, detect_onsets, mix_stereo_to_mono};
use reference::detect_onsets_before_streaming;

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    /// In `[-1, 1)`.
    fn noise(&mut self) -> f32 {
        (self.next() >> 40) as f32 / (1 << 23) as f32 - 1.0
    }
}

fn add_hits(rng: &mut Rng, out: &mut [f32], every: usize, jitter: usize, level: f32) {
    let mut at = rng.below(every);
    while at < out.len() {
        let gain = level * (0.3 + 0.7 * rng.noise().abs());
        let decay = 200.0 + rng.below(4_000) as f32;
        let hz = 60.0 + rng.below(3_000) as f32;
        let noisy = rng.below(2) == 0;
        for (n, s) in out[at..].iter_mut().take(12_000).enumerate() {
            let tone = (std::f32::consts::TAU * hz * n as f32 / 48_000.0).cos();
            *s += gain * (-(n as f32) / decay).exp() * if noisy { rng.noise() } else { tone };
        }
        at += every + rng.below(jitter.max(1));
    }
}

fn signals() -> Vec<(String, Vec<f32>)> {
    let mut rng = Rng(7);
    let mut all: Vec<(String, Vec<f32>)> = vec![
        ("empty".into(), vec![]),
        ("one sample".into(), vec![0.5]),
        ("silence".into(), vec![0.0; 10_000]),
        ("below the floor".into(), vec![9e-6; 10_000]),
        ("constant".into(), vec![0.5; 10_000]),
        ("not finite".into(), {
            let mut s = vec![0.0; 9_000];
            (s[3_000], s[5_000], s[7_000]) = (f32::NAN, f32::INFINITY, 0.9);
            s
        }),
        ("very loud".into(), {
            let mut s = vec![0.0; 9_000];
            s[4_321] = f32::MAX;
            s
        }),
    ];
    // Ends at, before and after every kind of frame boundary, with a hit near each end.
    for len in [
        2, 255, 256, 257, 511, 512, 513, 767, 768, 1_023, 1_024, 1_025, 4_095, 4_096, 4_097, 4_608,
        8_191, 8_192, 12_345,
    ] {
        let mut s: Vec<f32> = (0..len).map(|_| 0.01 * rng.noise()).collect();
        s[len - 1 - len / 50] = 0.8;
        s[len / 40] = -0.7;
        all.push((format!("{len} samples"), s));
    }
    for n in 0..16 {
        let mut s = vec![0.0; 20_000 + rng.below(50_000)];
        let hum = 0.2 * rng.noise().abs();
        let floor = [0.0, 1e-4, 0.01, 0.1][n % 4];
        for (i, x) in s.iter_mut().enumerate() {
            *x = hum * (i as f32 * 0.02).sin() + floor * rng.noise();
        }
        let every = 1_500 + rng.below(9_000);
        add_hits(&mut rng, &mut s, every, every / 3, 0.9);
        all.push((format!("hits {n}"), s));
    }
    for n in 0..4 {
        let s = (0..30_000).map(|_| 0.5 * rng.noise()).collect();
        all.push((format!("noise {n}"), s));
    }
    // A hit on every 8th frame, so that frames repeat exactly.
    let mut s = vec![0.0; 50_000];
    s.iter_mut().step_by(2_048).for_each(|x| *x = 0.9);
    all.push(("periodic".into(), s));
    all
}

fn configs() -> Vec<OnsetConfig> {
    let base = OnsetConfig::default();
    let mut all: Vec<_> = [0.0, 0.02, 0.4, 2.0, f32::NAN]
        .map(|threshold| OnsetConfig { threshold, ..base })
        .into();
    all.extend([
        base,
        OnsetConfig {
            min_interval_ms: 0.0,
            median_window_frames: 0,
            ..base
        },
        OnsetConfig {
            min_interval_ms: 120.0,
            median_window_frames: 30,
            threshold: 0.05,
            log_compression: 50.0,
        },
    ]);
    all
}

#[test]
fn finds_what_it_found_before_it_could_stream() {
    let mut found = 0;
    for (name, signal) in signals() {
        for cfg in configs() {
            let expected = detect_onsets_before_streaming(&signal, cfg);
            assert_eq!(detect_onsets(&signal, cfg), expected, "{name}, {cfg:?}");
            found += expected.len();
        }
    }
    assert!(found > 800, "only {found} onsets compared");
}

#[test]
fn pieces_do_not_matter() {
    let mut rng = Rng(11);
    for (name, signal) in signals() {
        let mut whole = OnsetAnalyzer::default();
        whole.push(&signal);
        let whole = whole.finish();
        for max in [1, 7, 256, 4_097, 96_000] {
            if max == 1 && signal.len() > 20_000 {
                continue;
            }
            let mut pieces = OnsetAnalyzer::default();
            let mut rest = &signal[..];
            while !rest.is_empty() {
                let (piece, after) = rest.split_at(rest.len().min(1 + rng.below(max)));
                pieces.push(piece);
                pieces.push(&[]);
                rest = after;
            }
            assert!(pieces.finish() == whole, "{name}, pieces of up to {max}");
        }
    }
}

#[test]
fn stereo_is_mixed_on_the_way() {
    let mut rng = Rng(3);
    let mut left = vec![0.0; 100_000];
    let mut right = vec![0.0; 100_000];
    add_hits(&mut rng, &mut left, 9_000, 2_000, 0.8);
    add_hits(&mut rng, &mut right, 7_000, 2_000, 0.8);
    left[500] = f32::NAN;
    let mut mixed = OnsetAnalyzer::default();
    mixed.push(&mix_stereo_to_mono(&left, &right));
    let mut stereo = OnsetAnalyzer::default();
    for (l, r) in left.chunks(9_600).zip(right.chunks(9_600)) {
        stereo.push_stereo(l, r);
    }
    assert!(stereo.finish() == mixed.finish());
}

#[test]
fn knows_where_the_sound_starts() {
    let first = |signal: &[f32]| {
        let mut analyzer = OnsetAnalyzer::default();
        analyzer.push(signal);
        analyzer.finish().first_audible_sample()
    };
    assert_eq!(first(&[0.0; 5_000]), None);
    let mut signal = vec![0.000_9; 9_000];
    assert_eq!(first(&signal), None);
    signal[8_000] = -0.001;
    assert_eq!(first(&signal), Some(8_000));
}
