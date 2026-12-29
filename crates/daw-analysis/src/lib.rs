//! `daw-analysis`: Pure deterministic 48_000 Hz audio telemetry, ITU-R BS.1770-4 loudness,
//! 4× polyphase FIR True Peak, Welch 7-band spectrum, spectral-flux onset detection, and
//! non-destructive slice-quantization planning (ADR 0005 §2.3.C & Chunk 8b).

mod fft1024;
pub mod lufs;
pub mod onsets;
#[cfg(feature = "fft")]
pub mod spectrum;
pub mod true_peak;

pub use lufs::{
    ABSOLUTE_GATE_LKFS, KWeightingFilter, LUFS_BLOCK_SAMPLES, LUFS_HOP_SAMPLES, LufsMeter,
    LufsReport, RELATIVE_GATE_OFFSET_LU, SHORT_TERM_WINDOW_SAMPLES, analyze_lufs, bar_lufs,
    integrated_lufs, short_term_lufs_max,
};
pub use onsets::{
    AUDIBLE_AMPLITUDE, CELLS_PER_NEW_CLIP, DetectedOnset, MAX_CROSSFADE_MS, MAX_ONSET_THRESHOLD,
    MAX_WRITES_PER_BATCH, MIN_ONSET_THRESHOLD, ONSET_FFT_SIZE, ONSET_HOP_SIZE, OnsetAnalysis,
    OnsetAnalyzer, OnsetConfig, OnsetGridTiming, PlannedSlice, QuantizePlanError, SAMPLES_PER_MS,
    SliceQuantizeParams, SliceQuantizePlan, compute_onset_grid_timing, detect_onsets,
    grid_token_to_ticks, mix_stereo_to_mono, plan_quantized_slices, slice_offsets,
};
#[cfg(feature = "fft")]
pub use spectrum::{
    CoreAudioMetrics, SPECTRUM_FFT_SIZE, SPECTRUM_HOP_SIZE, SpectrumBands, analyze_core,
    analyze_spectrum,
};
pub use true_peak::{
    TAPS_PER_PHASE, TRUE_PEAK_OVERSAMPLE_FACTOR, TruePeakMeter, true_peak_dbtp, true_peak_linear,
    true_peak_linear_channel,
};
