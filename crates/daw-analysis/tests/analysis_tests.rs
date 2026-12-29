#![cfg(feature = "fft")]

use daw_analysis::{
    CELLS_PER_NEW_CLIP, MAX_WRITES_PER_BATCH, OnsetConfig, QuantizePlanError, SAMPLES_PER_MS,
    SliceQuantizeParams, analyze_core, analyze_lufs, bar_lufs, compute_onset_grid_timing,
    detect_onsets, grid_token_to_ticks, integrated_lufs, mix_stereo_to_mono, plan_quantized_slices,
    short_term_lufs_max, true_peak_dbtp, true_peak_linear,
};
use daw_model::limits::{ASSET_CHUNK_SAMPLES, CANONICAL_SAMPLE_RATE_HZ};
use daw_model::{
    AssetHash, AudioAsset, AudioCodec, Clip, ClipKind, EntityId, FiniteF32, TempoMap, TimelinePos,
    validate_clip,
};
use std::f64::consts::{FRAC_1_SQRT_2, PI};

fn gen_sine(freq_hz: f64, amplitude: f32, num_samples: usize) -> Vec<f32> {
    let sr = CANONICAL_SAMPLE_RATE_HZ as f64;
    (0..num_samples)
        .map(|n| {
            let phase = 2.0 * PI * freq_hz * (n as f64) / sr;
            (f64::from(amplitude) * libm::sin(phase)) as f32
        })
        .collect()
}

/// Evaluates the exact analytical squared magnitude `|H(e^{jw})|^2` of a biquad
/// `(b0 + b1 z^-1 + b2 z^-2) / (1 + a1 z^-1 + a2 z^-2)` at normalized frequency `w`.
fn biquad_mag_sq(b0: f64, b1: f64, b2: f64, a1: f64, a2: f64, w: f64) -> f64 {
    let cw = libm::cos(w);
    let sw = libm::sin(w);
    let c2w = libm::cos(2.0 * w);
    let s2w = libm::sin(2.0 * w);

    let num_re = b0 + b1 * cw + b2 * c2w;
    let num_im = -(b1 * sw + b2 * s2w);
    let den_re = 1.0 + a1 * cw + a2 * c2w;
    let den_im = -(a1 * sw + a2 * s2w);

    (num_re * num_re + num_im * num_im) / (den_re * den_re + den_im * den_im)
}

fn bs1770_k_weight_power_gain(freq_hz: f64) -> f64 {
    let w = 2.0 * PI * freq_hz / (CANONICAL_SAMPLE_RATE_HZ as f64);
    let s1 = biquad_mag_sq(
        1.53512485958697,
        -2.69169618940638,
        1.19839281085285,
        -1.69065929318241,
        0.73248077421585,
        w,
    );
    let s2 = biquad_mag_sq(1.0, -2.0, 1.0, -1.99004745483398, 0.99007225036621, w);
    s1 * s2
}

fn make_test_asset(total_samples: u64) -> AudioAsset {
    let chunks = total_samples.div_ceil(u64::from(ASSET_CHUNK_SAMPLES)) as usize;
    AudioAsset {
        hash: AssetHash([0xAB; 32]),
        sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
        channels: 2,
        total_samples,
        chunk_hashes: vec![AssetHash([0xCD; 32]); chunks],
        peaks_hash: AssetHash([0xEF; 32]),
        codec: AudioCodec::PcmF32Le,
    }
}

fn make_test_clip(asset: &AudioAsset, start: TimelinePos, length_samples: u64) -> Clip {
    Clip {
        track_id: EntityId([0x11; 16]),
        name: "Drums".to_string(),
        start,
        mute: false,
        kind: ClipKind::Audio {
            asset_hash: asset.hash,
            asset_offset_samples: 0,
            length_samples,
            gain_db: FiniteF32::new(0.0).unwrap(),
            fade_in_samples: 0,
            fade_out_samples: 0,
        },
        deleted: false,
    }
}

#[test]
fn lufs_1khz_stereo_sine_matches_bs1770_analytical() {
    // 1 kHz stereo sine with peak amplitude A = 10^(-14 / 20) (-14.0 dBFS peak).
    // Per channel unweighted mean-square = A^2 / 2; stereo sum z_L + z_R = A^2 * |H_K(1kHz)|^2.
    // Because BS.1770-4 Stage 1 (+4 dB shelf @ ~1.68 kHz) + Stage 2 RLB yields ~+0.691 dB at 1 kHz,
    // exact analytical BS.1770-4 LUFS = -0.691 + 10 * log10(A^2 * |H_K(1kHz)|^2) ≈ -14.00 LKFS.
    let peak_db = -14.0_f64;
    let amp = libm::pow(10.0, peak_db / 20.0) as f32;
    let num_samples = CANONICAL_SAMPLE_RATE_HZ as usize * 2; // 2.0 s
    let sine = gen_sine(1_000.0, amp, num_samples);

    let k_power_1khz = bs1770_k_weight_power_gain(1_000.0);
    let expected_lufs = -0.691 + 10.0 * libm::log10(f64::from(amp) * f64::from(amp) * k_power_1khz);

    let measured = integrated_lufs(&sine, &sine).expect("2 s sine must produce integrated LUFS");
    let err_lu = (f64::from(measured) - expected_lufs).abs();
    assert!(
        err_lu < 0.2,
        "integrated_lufs {measured:.4} differed from analytical BS.1770-4 {expected_lufs:.4} by {err_lu:.4} LU"
    );

    // True peak & sample peak of -14.0 dBFS 1 kHz sine should both be ≈ -14.0 dBFS/dBTP.
    let tp = true_peak_dbtp(&sine, &sine).expect("non-silent sine must have true peak");
    assert!(
        (tp - (-14.0)).abs() < 0.05,
        "expected true_peak_dbtp ≈ -14.0, got {tp}"
    );

    let core = analyze_core(&sine, &sine);
    let peak = core.sample_peak_dbfs.expect("sample_peak_dbfs");
    let rms = core.rms_dbfs.expect("rms_dbfs");
    assert!((peak - (-14.0)).abs() < 0.05, "peak={peak}");
    assert!((rms - (-17.0103)).abs() < 0.05, "rms={rms}");
    assert!((core.crest_factor_db - 3.0103).abs() < 0.05);
    assert!((core.correlation - 1.0).abs() < 1e-5);
    assert!(core.lr_balance_db.unwrap().abs() < 1e-4);
    assert_eq!(core.side_to_mid_db, None);
    assert_eq!(core.clipped_samples, 0);
}

#[test]
fn lufs_gating_short_term_and_bar_lufs() {
    let sr = CANONICAL_SAMPLE_RATE_HZ as usize;
    let amp_loud = libm::pow(10.0, -14.0 / 20.0) as f32;
    let amp_quiet = libm::pow(10.0, -34.0 / 20.0) as f32; // 20 dB quieter -> below -10 LU relative gate!

    // 2 s loud + 4 s quiet -> relative gate must reject all 37 pure-quiet 400 ms blocks.
    // The 3 boundary blocks straddling t = 2.0 s have 3/4, 2/4, 1/4 loud sub-blocks (all > -24 LUFS),
    // so exact analytical BS.1770-4 gated loudness is `ref + 10*log10((17 + 0.75 + 0.5 + 0.25) / 20)`
    // = `ref - 0.339 LU`, whereas ungated would drop by -4.68 LU!
    let mut loud_then_quiet = gen_sine(1_000.0, amp_loud, 2 * sr);
    loud_then_quiet.extend_from_slice(&gen_sine(1_000.0, amp_quiet, 4 * sr));

    let loud_only = gen_sine(1_000.0, amp_loud, 2 * sr);
    let lufs_ref = integrated_lufs(&loud_only, &loud_only).unwrap();
    let lufs_gated = integrated_lufs(&loud_then_quiet, &loud_then_quiet).unwrap();
    let expected_gated = f64::from(lufs_ref) + 10.0 * libm::log10(18.5 / 20.0);
    assert!(
        (f64::from(lufs_gated) - expected_gated).abs() < 0.05,
        "relative gate mismatch: expected={expected_gated:.3}, got={lufs_gated:.3} (ref={lufs_ref:.3})"
    );

    // Absolute gate (-70 LKFS): -75 dBFS sine must gate out completely to None.
    let amp_below_abs = libm::pow(10.0, -75.0 / 20.0) as f32;
    let ultra_quiet = gen_sine(1_000.0, amp_below_abs, sr);
    assert_eq!(integrated_lufs(&ultra_quiet, &ultra_quiet), None);

    // Buffer < 400 ms returns None for integrated_lufs and short_term_lufs_max.
    let short_300ms = gen_sine(1_000.0, amp_loud, sr * 3 / 10);
    assert_eq!(integrated_lufs(&short_300ms, &short_300ms), None);
    assert_eq!(short_term_lufs_max(&short_300ms, &short_300ms), None);

    // Buffer 2.0 s (< 3.0 s = 144_000 samples) returns Some for integrated, None for short-term.
    assert!(integrated_lufs(&loud_only, &loud_only).is_some());
    assert_eq!(short_term_lufs_max(&loud_only, &loud_only), None);

    // 6.0 s signal: bar 0 (2 s) @ -14 dBFS, bar 1 (2 s) silent, bar 2 (2 s) @ -20 dBFS.
    let amp_mid = libm::pow(10.0, -20.0 / 20.0) as f32;
    let mut three_bars = gen_sine(1_000.0, amp_loud, 2 * sr);
    three_bars.extend(std::iter::repeat_n(0.0_f32, 2 * sr));
    three_bars.extend_from_slice(&gen_sine(1_000.0, amp_mid, 2 * sr));

    let boundaries = [(0, 2 * sr), (2 * sr, 4 * sr), (4 * sr, 6 * sr)];
    let bars = bar_lufs(&three_bars, &three_bars, &boundaries);
    assert_eq!(bars.len(), 3);
    let b0 = bars[0].expect("bar 0 loud");
    assert_eq!(bars[1], None, "silent bar 1 must return None");
    let b2 = bars[2].expect("bar 2 mid");
    assert!(
        ((b0 - b2) - 6.0).abs() < 0.2,
        "bar 0 ({b0:.2}) should be ~6 dB louder than bar 2 ({b2:.2})"
    );

    // Single-pass analyze_lufs must match standalone functions exactly.
    let report = analyze_lufs(&three_bars, &three_bars, &boundaries);
    assert_eq!(
        report.integrated_lufs,
        integrated_lufs(&three_bars, &three_bars)
    );
    assert_eq!(
        report.short_term_lufs_max,
        short_term_lufs_max(&three_bars, &three_bars)
    );
    assert_eq!(report.bar_lufs, bars);
    assert!(report.short_term_lufs_max.is_some());
}

#[test]
fn silence_short_and_nonfinite_buffers_never_emit_nan_or_inf() {
    let cases: Vec<Vec<f32>> = vec![
        vec![],
        vec![0.0; 1],
        vec![0.0; 512],
        vec![0.0; 150_000],
        vec![f32::NAN, f32::INFINITY, f32::NEG_INFINITY, 0.0],
    ];

    for buf in &cases {
        assert_eq!(integrated_lufs(buf, buf), None);
        assert_eq!(short_term_lufs_max(buf, buf), None);
        assert_eq!(true_peak_linear(buf, buf), 0.0);
        assert_eq!(true_peak_dbtp(buf, buf), None);

        let core = analyze_core(buf, buf);
        assert_eq!(core.sample_peak_dbfs, None);
        assert_eq!(core.rms_dbfs, None);
        assert_eq!(core.crest_factor_db, 0.0);
        assert_eq!(core.clipped_samples, 0);
        assert_eq!(core.dc_offset, 0.0);
        assert_eq!(core.lr_balance_db, None);
        assert_eq!(core.correlation, 0.0);
        assert_eq!(core.side_to_mid_db, None);
        assert_eq!(core.spectral_centroid_hz, None);
        assert_eq!(core.spectrum_db.sub_20_60hz, None);
        assert_eq!(core.spectrum_db.bass_60_250hz, None);
        assert_eq!(core.spectrum_db.low_mid_250_500hz, None);
        assert_eq!(core.spectrum_db.mid_500_2khz, None);
        assert_eq!(core.spectrum_db.upper_mid_2k_4khz, None);
        assert_eq!(core.spectrum_db.presence_4k_8khz, None);
        assert_eq!(core.spectrum_db.air_8k_20khz, None);
    }

    // Short non-silent buffer (< 4_096 samples) must zero-pad cleanly with finite outputs.
    let short_sine = gen_sine(1_000.0, 0.5, 512);
    let core = analyze_core(&short_sine, &short_sine);
    assert!(core.sample_peak_dbfs.unwrap().is_finite());
    assert!(core.rms_dbfs.unwrap().is_finite());
    assert!(core.crest_factor_db.is_finite());
    assert!(core.spectrum_db.mid_500_2khz.unwrap().is_finite());
    assert!(core.spectral_centroid_hz.unwrap().is_finite());
}

#[test]
fn true_peak_detects_fs_over_4_intersample_peak_overshoot() {
    // fs/4 sine sampled at pi/4, 3pi/4, 5pi/4, 7pi/4: [+c, +c, -c, -c] where c = 1/sqrt(2).
    // Sample peak is -3.0103 dBFS, while true continuous-time peak is 1.0 (0.0 dBTP) = +3.01 dB overshoot!
    let c = FRAC_1_SQRT_2 as f32;
    let pattern = [c, c, -c, -c];
    let mut sig = Vec::with_capacity(1_024);
    for i in 0..1_024 {
        sig.push(pattern[i % 4]);
    }

    let core = analyze_core(&sig, &sig);
    let sample_peak = core.sample_peak_dbfs.unwrap();
    let tp_lin = true_peak_linear(&sig, &sig);
    let tp_db = true_peak_dbtp(&sig, &sig).unwrap();

    assert!(
        (sample_peak - (-3.0103)).abs() < 0.02,
        "expected sample peak ≈ -3.01 dBFS, got {sample_peak}"
    );
    assert!(
        (tp_lin - 1.0).abs() < 0.02,
        "expected true peak linear ≈ 1.0, got {tp_lin}"
    );
    assert!(
        tp_db.abs() < 0.15,
        "expected true peak ≈ 0.0 dBTP, got {tp_db}"
    );
    let overshoot_db = tp_db - sample_peak;
    assert!(
        (overshoot_db - 3.0103).abs() < 0.15,
        "expected +3.01 dB intersample overshoot, got +{overshoot_db:.3} dB"
    );

    // Exact unity DC gain check on all polyphase branches using a smoothly ramped plateau
    // (avoiding a discontinuous 0 -> 0.5 step edge whose genuine Gibbs ringing overshoots).
    let mut dc_plateau = vec![0.5_f32; 256];
    for i in 0..32 {
        let ramp = 0.5 * (1.0 - libm::cos(PI * (i as f64) / 32.0));
        dc_plateau[i] = (0.5 * ramp) as f32;
        dc_plateau[255 - i] = (0.5 * ramp) as f32;
    }
    let dc_tp = true_peak_linear(&dc_plateau, &dc_plateau);
    assert!(
        (dc_tp - 0.5).abs() < 1e-4,
        "polyphase DC gain must be unity: got {dc_tp}"
    );
}

#[test]
fn spectrum_isolates_100hz_vs_6khz_and_stereo_correlation() {
    let n = 16_384;
    let amp = 0.5_f32; // -6.02 dBFS peak -> -9.03 dBFS RMS

    // 100 Hz sine -> bass_60_250hz
    let s100 = gen_sine(100.0, amp, n);
    let m100 = analyze_core(&s100, &s100);
    let bass = m100.spectrum_db.bass_60_250hz.expect("bass band active");
    assert!(
        (bass - (-9.03)).abs() < 0.5,
        "100 Hz bass power should match RMS ≈ -9.03 dBFS, got {bass}"
    );
    if let Some(pres) = m100.spectrum_db.presence_4k_8khz {
        assert!(
            bass - pres > 50.0,
            "100 Hz leaked into presence band: bass={bass}, presence={pres}"
        );
    }
    let c100 = m100.spectral_centroid_hz.unwrap();
    assert!((c100 - 100.0).abs() < 30.0, "centroid={c100}");

    // 6 kHz sine -> presence_4k_8khz
    let s6k = gen_sine(6_000.0, amp, n);
    let m6k = analyze_core(&s6k, &s6k);
    let presence = m6k
        .spectrum_db
        .presence_4k_8khz
        .expect("presence band active");
    assert!(
        (presence - (-9.03)).abs() < 0.5,
        "6 kHz presence power should match RMS ≈ -9.03 dBFS, got {presence}"
    );
    if let Some(bass_6k) = m6k.spectrum_db.bass_60_250hz {
        assert!(
            presence - bass_6k > 50.0,
            "6 kHz leaked into bass band: presence={presence}, bass={bass_6k}"
        );
    }
    let c6k = m6k.spectral_centroid_hz.unwrap();
    assert!((c6k - 6_000.0).abs() < 50.0, "centroid={c6k}");

    // Inverted L/R -> correlation == -1.0, and spectrum still preserves energy!
    let s6k_inv: Vec<f32> = s6k.iter().map(|&x| -x).collect();
    let m_inv = analyze_core(&s6k, &s6k_inv);
    assert!(
        (m_inv.correlation - (-1.0)).abs() < 1e-5,
        "inverted L/R correlation={}",
        m_inv.correlation
    );
    assert_eq!(m_inv.side_to_mid_db, None);
    let pres_inv = m_inv
        .spectrum_db
        .presence_4k_8khz
        .expect("anti-phase stereo must still show spectrum energy");
    assert!((pres_inv - presence).abs() < 0.1);

    // Stereo balance (+6.02 dB on Right), DC offset, and clipping counter.
    let left_half: Vec<f32> = s100.iter().map(|&x| x * 0.5).collect();
    let m_bal = analyze_core(&left_half, &s100);
    assert!((m_bal.lr_balance_db.unwrap() - 6.0206).abs() < 0.05);

    let mut dc_clip = vec![0.25_f32; 256];
    dc_clip[10] = 1.0;
    dc_clip[20] = -1.2;
    let m_dc = analyze_core(&dc_clip, &dc_clip);
    assert_eq!(m_dc.clipped_samples, 4); // 2 samples × 2 channels
    assert!((m_dc.dc_offset - 0.25).abs() < 0.02);
}

#[test]
fn onset_detection_accuracy_and_grid_tokens() {
    // Grid token parser verification.
    assert_eq!(grid_token_to_ticks("1/4"), Some(960));
    assert_eq!(grid_token_to_ticks("1/8"), Some(480));
    assert_eq!(grid_token_to_ticks("1/16"), Some(240));
    assert_eq!(grid_token_to_ticks("1/32"), Some(120));
    assert_eq!(grid_token_to_ticks("1/8t"), Some(320));
    assert_eq!(grid_token_to_ticks("1/16t"), Some(160));
    assert_eq!(grid_token_to_ticks("1/3"), None);
    assert_eq!(grid_token_to_ticks(""), None);

    // Silent buffer produces zero onsets.
    assert!(detect_onsets(&vec![0.0_f32; 48_000], OnsetConfig::default()).is_empty());

    // 1. Synthetic delayed impulse train (at 120 BPM, beats are every 24_000 samples).
    // Place 4 delayed impulses at exact known sample positions (+50 ms, +40 ms, +60 ms, +35 ms late).
    let ground_truth: [u64; 4] = [2_400, 25_920, 50_880, 73_680];
    let mut impulse_buf = vec![0.0_f32; 96_000];
    for &pos in &ground_truth {
        impulse_buf[pos as usize] = 0.9;
    }

    let detected = detect_onsets(&impulse_buf, OnsetConfig::default());
    assert_eq!(
        detected.len(),
        ground_truth.len(),
        "expected {} impulses, detected {:?}",
        ground_truth.len(),
        detected
    );
    let max_err_samples = 2 * SAMPLES_PER_MS; // ±2 ms = ±96 samples
    for (det, &gt) in detected.iter().zip(&ground_truth) {
        let err = det.sample_offset.abs_diff(gt);
        assert!(
            err <= max_err_samples,
            "impulse onset {} exceeded ±2 ms (±96 samples) of ground truth {} (err={} samples)",
            det.sample_offset,
            gt,
            err
        );
    }

    // Verify grid timing helper reports accurate late errors in ms.
    let tempo = TempoMap::constant(120_000);
    let timing0 = compute_onset_grid_timing(0, detected[0].sample_offset, &tempo, 960).unwrap();
    assert_eq!(timing0.nearest_grid_tick, 0);
    assert!((timing0.error_ms - 50.0).abs() <= 2.0);

    // 2. Percussive exponentially decaying bursts (realistic drum hits).
    let mut drum_buf = vec![0.0_f32; 96_000];
    let mut lcg: u64 = 0x1234_5678_9ABC_DEF0;
    for &start in &ground_truth {
        for offset in 0..2_400_usize {
            lcg = lcg
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            let noise = (((lcg >> 33) as f64) / ((1_u64 << 31) as f64)) * 2.0 - 1.0;
            let env = libm::exp(-(offset as f64) / 480.0); // 10 ms decay
            drum_buf[start as usize + offset] += (0.8 * env * noise) as f32;
        }
    }

    let mono_mix = mix_stereo_to_mono(&drum_buf, &drum_buf);
    let drum_onsets = detect_onsets(&mono_mix, OnsetConfig::default());
    assert_eq!(
        drum_onsets.len(),
        ground_truth.len(),
        "got {:?}",
        drum_onsets
    );
    for (det, &gt) in drum_onsets.iter().zip(&ground_truth) {
        let err = det.sample_offset.abs_diff(gt);
        assert!(
            err <= max_err_samples,
            "percussive onset {} exceeded ±2 ms of ground truth {} (err={} samples)",
            det.sample_offset,
            gt,
            err
        );
    }
}

#[test]
fn slice_quantize_plan_crossfades_dedup_validation_and_batch_limit() {
    let tempo = TempoMap::constant(120_000); // 1 beat = 960 ticks = 24_000 samples (25 samples/tick)
    let asset = make_test_asset(96_000);
    let clip = make_test_clip(&asset, TimelinePos::Ticks(0), 96_000);

    // 4 late beats (+2_400, +1_920, +2_880, +1_680 samples late from beats 0, 1, 2, 3)
    // plus one duplicate transient near beat 1 (+2_600 late) that must deduplicate in favor of +1_920!
    let onsets = [2_400_u64, 25_920, 26_600, 50_880, 73_680];
    let params = SliceQuantizeParams {
        grid_ticks: grid_token_to_ticks("1/4").unwrap(),
        swing_bp: 5_000,
        strength_bp: 10_000,
        crossfade_ms: 5, // 240 samples
    };

    let plan = plan_quantized_slices(&clip, &asset, &tempo, &onsets, params).unwrap();
    assert!(plan.tombstone_original);
    assert_eq!(plan.deduplicated_onsets, 1);
    assert_eq!(plan.slices.len(), 4);
    assert_eq!(plan.estimated_cell_writes, 4 * CELLS_PER_NEW_CLIP + 1);

    let expected_ticks = [0_u64, 960, 1_920, 2_880];
    let expected_offsets = [2_400_u64, 25_920, 50_880, 73_680];

    for (i, slice) in plan.slices.iter().enumerate() {
        validate_clip(&slice.clip).expect("planned slice must pass daw_model::validate_clip");
        assert_eq!(slice.quantized_tick, expected_ticks[i]);
        assert_eq!(slice.clip.start, TimelinePos::Ticks(expected_ticks[i]));
        assert_eq!(slice.source_onset_offset_samples, expected_offsets[i]);

        let ClipKind::Audio {
            asset_offset_samples,
            length_samples,
            fade_in_samples,
            fade_out_samples,
            ..
        } = slice.clip.kind
        else {
            panic!("an audio clip");
        };

        assert_eq!(asset_offset_samples, expected_offsets[i]);
        assert!(length_samples >= 1);
        assert!(asset_offset_samples + length_samples <= asset.total_samples);
        assert!(u64::from(fade_in_samples) + u64::from(fade_out_samples) <= length_samples);

        if i + 1 < plan.slices.len() {
            // 24_000 gap + 240 crossfade overlap = 24_240 samples!
            assert_eq!(length_samples, 24_240);
            assert_eq!(fade_out_samples, 240);
        }
        if i > 0 {
            assert_eq!(fade_in_samples, 240);
        }
    }

    // Extreme crossfade clamp test: 50 ms (2400 samples) crossfade on tight 1/32 slices (3000 samples @ 120 BPM)
    // near the end of the asset must still maintain fade_in + fade_out <= length_samples and asset bounds.
    let tight_asset = make_test_asset(4_000);
    let tight_clip = make_test_clip(&tight_asset, TimelinePos::Ticks(0), 4_000);
    let tight_plan = plan_quantized_slices(
        &tight_clip,
        &tight_asset,
        &tempo,
        &[100, 3_100],
        SliceQuantizeParams {
            grid_ticks: grid_token_to_ticks("1/32").unwrap(),
            swing_bp: 5_000,
            strength_bp: 10_000,
            crossfade_ms: 50,
        },
    )
    .unwrap();
    for s in &tight_plan.slices {
        validate_clip(&s.clip).unwrap();
        let ClipKind::Audio {
            asset_offset_samples,
            length_samples,
            fade_in_samples,
            fade_out_samples,
            ..
        } = s.clip.kind
        else {
            panic!("an audio clip");
        };
        assert!(asset_offset_samples + length_samples <= tight_asset.total_samples);
        assert!(u64::from(fade_in_samples) + u64::from(fade_out_samples) <= length_samples);
    }

    // Batch write limit fail-closed test:
    // 85 slices -> 85 * 12 + 1 = 1_021 <= 1_024 (Ok)
    // 86 slices -> 86 * 12 + 1 = 1_033 > 1_024 (Err(BatchLimitExceeded))
    let big_asset = make_test_asset(2_400_000);
    let big_clip = make_test_clip(&big_asset, TimelinePos::Ticks(0), 2_400_000);
    let onsets_85: Vec<u64> = (0..85).map(|i| i * 24_000).collect();
    let ok_85 = plan_quantized_slices(&big_clip, &big_asset, &tempo, &onsets_85, params);
    assert!(ok_85.is_ok(), "85 slices should fit within 1_024 writes");

    let onsets_86: Vec<u64> = (0..86).map(|i| i * 24_000).collect();
    let err_86 = plan_quantized_slices(&big_clip, &big_asset, &tempo, &onsets_86, params);
    assert_eq!(
        err_86,
        Err(QuantizePlanError::BatchLimitExceeded {
            slice_count: 86,
            estimated_writes: 86 * CELLS_PER_NEW_CLIP + 1,
            max_writes: MAX_WRITES_PER_BATCH,
        })
    );
}

#[test]
fn slice_quantize_handles_utf8_names_swing_and_error_guards() {
    let tempo = TempoMap::constant(120_000);
    let asset = make_test_asset(96_000);
    let mut clip = make_test_clip(&asset, TimelinePos::Ticks(0), 96_000);
    // Multi-byte UTF-8 name right at the 64-byte limit must truncate safely on char boundary.
    clip.name = "🥁".repeat(16); // 16 * 4 = 64 bytes
    let params = SliceQuantizeParams {
        grid_ticks: 480, // 1/8
        swing_bp: 6_667, // triplet swing
        strength_bp: 10_000,
        crossfade_ms: 5,
    };

    // Beat 0 (tick 0) + straight 1/8 (tick 480 = 12_000 samples) -> swings to ~640 ticks!
    let plan = plan_quantized_slices(&clip, &asset, &tempo, &[0, 12_000], params).unwrap();
    assert_eq!(plan.slices.len(), 2);
    assert_eq!(plan.slices[0].quantized_tick, 0);
    assert_eq!(plan.slices[1].quantized_tick, 640);
    for s in &plan.slices {
        validate_clip(&s.clip).unwrap();
    }

    // Fail-closed error checks.
    assert_eq!(
        plan_quantized_slices(
            &clip,
            &asset,
            &tempo,
            &[0],
            SliceQuantizeParams {
                grid_ticks: 0,
                ..params
            }
        ),
        Err(QuantizePlanError::InvalidGrid { grid_ticks: 0 })
    );
    assert_eq!(
        plan_quantized_slices(
            &clip,
            &asset,
            &tempo,
            &[0],
            SliceQuantizeParams {
                crossfade_ms: 51,
                ..params
            }
        ),
        Err(QuantizePlanError::InvalidCrossfadeMs {
            crossfade_ms: 51,
            max_ms: 50
        })
    );
    assert_eq!(
        plan_quantized_slices(&clip, &asset, &tempo, &[], params),
        Err(QuantizePlanError::NoValidOnsets)
    );
    let mut deleted_clip = clip.clone();
    deleted_clip.deleted = true;
    assert_eq!(
        plan_quantized_slices(&deleted_clip, &asset, &tempo, &[0], params),
        Err(QuantizePlanError::ClipDeleted)
    );
    let mut other_asset = asset.clone();
    other_asset.hash = AssetHash([0x99; 32]);
    assert_eq!(
        plan_quantized_slices(&clip, &other_asset, &tempo, &[0], params),
        Err(QuantizePlanError::AssetMismatch)
    );
}
