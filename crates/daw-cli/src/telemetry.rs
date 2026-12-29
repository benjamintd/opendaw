//! Finite-only JSON telemetry for `daw analyze` and `daw compare` (ADR 0005 §2.3.C).

use crate::audio::{Rendered, ticks_per_bar};
use crate::project;
use daw_analysis::{
    SPECTRUM_FFT_SIZE, SPECTRUM_HOP_SIZE, analyze_core, analyze_lufs, analyze_spectrum,
    true_peak_dbtp,
};
use daw_dsp::TrackTap;
use daw_model::limits::CANONICAL_SAMPLE_RATE_HZ;
use daw_model::{EntityId, SongState, TempoMap};
use rustfft::num_complex::Complex;
use rustfft::{Fft, FftPlanner};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

/// Below this mean power a signal counts as silent, as in `daw-analysis`.
const SILENCE_POWER: f64 = 1e-15;
const SILENCE_MAGNITUDE: f64 = 1e-10;

/// Rounds away `f32` to decimal noise and maps non-finite values to `null`.
fn num(x: f32) -> Value {
    if !x.is_finite() {
        return Value::Null;
    }
    let short: f64 = x.to_string().parse().unwrap_or(f64::from(x));
    json!(short + 0.0)
}

fn opt(x: Option<f32>) -> Value {
    x.map_or(Value::Null, num)
}

/// Streams one track's stem into peak, RMS and spectral centroid without storing it.
struct TrackMeter {
    frames: u64,
    peak: f64,
    sum_sq: f64,
    /// Last `< SPECTRUM_FFT_SIZE` frames not yet consumed by a full window.
    left: Vec<f32>,
    right: Vec<f32>,
    power: Vec<f64>,
    windows: u64,
}

/// `TrackTap` measuring every track in one pass with bounded memory.
pub struct Meters {
    fft: Arc<dyn Fft<f64>>,
    window: Vec<f64>,
    scratch: Vec<Complex<f64>>,
    tracks: BTreeMap<EntityId, TrackMeter>,
}

impl Default for Meters {
    fn default() -> Self {
        let fft = FftPlanner::new().plan_fft_forward(SPECTRUM_FFT_SIZE);
        let window = (0..SPECTRUM_FFT_SIZE)
            .map(|n| {
                let phase = std::f64::consts::TAU * n as f64 / SPECTRUM_FFT_SIZE as f64;
                0.5 * (1.0 - phase.cos())
            })
            .collect();
        Self {
            scratch: vec![Complex::default(); fft.get_inplace_scratch_len()],
            fft,
            window,
            tracks: BTreeMap::new(),
        }
    }
}

impl TrackTap for Meters {
    fn on_track_samples(&mut self, track_id: EntityId, left: &[f32], right: &[f32]) {
        let m = self.tracks.entry(track_id).or_insert_with(|| TrackMeter {
            frames: 0,
            peak: 0.0,
            sum_sq: 0.0,
            left: Vec::new(),
            right: Vec::new(),
            power: vec![0.0; SPECTRUM_FFT_SIZE / 2 + 1],
            windows: 0,
        });
        for &x in left.iter().chain(right) {
            let x = if x.is_finite() { f64::from(x) } else { 0.0 };
            m.peak = m.peak.max(x.abs());
            m.sum_sq += x * x;
        }
        m.frames += left.len() as u64;
        m.left.extend_from_slice(left);
        m.right.extend_from_slice(right);
        while m.left.len() >= SPECTRUM_FFT_SIZE {
            for side in [&m.left, &m.right] {
                let mut buf: Vec<Complex<f64>> = side
                    .iter()
                    .zip(&self.window)
                    .map(|(&x, w)| {
                        Complex::new(if x.is_finite() { f64::from(x) * w } else { 0.0 }, 0.0)
                    })
                    .collect();
                self.fft.process_with_scratch(&mut buf, &mut self.scratch);
                let nyquist = SPECTRUM_FFT_SIZE / 2;
                for (k, (sum, x)) in m.power.iter_mut().zip(&buf).enumerate() {
                    let one_sided = if k == 0 || k == nyquist { 1.0 } else { 2.0 };
                    *sum += 0.5 * one_sided * x.norm_sqr();
                }
            }
            m.windows += 1;
            m.left.drain(..SPECTRUM_HOP_SIZE);
            m.right.drain(..SPECTRUM_HOP_SIZE);
        }
    }
}

impl Meters {
    fn centroid(&self, m: &TrackMeter) -> Option<f32> {
        if m.windows == 0 {
            // Short range: the reference analysis zero-pads it.
            return analyze_spectrum(&m.left, &m.right).1;
        }
        let window_power: f64 = self.window.iter().map(|w| w * w).sum();
        let scale = 1.0 / (SPECTRUM_FFT_SIZE as f64 * window_power * m.windows as f64);
        let bin_hz = f64::from(CANONICAL_SAMPLE_RATE_HZ) / SPECTRUM_FFT_SIZE as f64;
        let (mut total, mut weighted) = (0.0, 0.0);
        for (k, power) in m.power.iter().enumerate().skip(1) {
            let magnitude = (power * scale).sqrt();
            total += magnitude;
            weighted += magnitude * k as f64 * bin_hz;
        }
        (total > SILENCE_MAGNITUDE).then(|| (weighted / total) as f32)
    }

    /// One entry per active track, in display order; untapped tracks are silent.
    pub fn report(&self, state: &SongState) -> Value {
        let v = project::view(state);
        let mut tracks: Vec<_> = v.tracks.iter().collect();
        tracks.sort_by_key(|(id, t)| (t.rank.clone(), **id));
        let rows: Vec<Value> = tracks
            .into_iter()
            .map(|(id, track)| {
                let meter = self.tracks.get(id).filter(|m| m.frames > 0);
                let power = meter.map_or(0.0, |m| m.sum_sq / (2.0 * m.frames as f64));
                let peak = meter.map_or(0.0, |m| m.peak);
                let rms = (power > SILENCE_POWER).then(|| (10.0 * power.log10()) as f32);
                json!({
                    "track_id": id,
                    "name": track.name,
                    "rms_dbfs": opt(rms),
                    "sample_peak_dbfs": opt((peak > 0.0).then(|| (20.0 * peak.log10()) as f32)),
                    "spectral_centroid_hz": opt(meter.and_then(|m| self.centroid(m))),
                })
            })
            .collect();
        Value::Array(rows)
    }
}

/// `(bar number, start, end)` of every bar touching the range, clipped, relative to its start.
fn bars_in(state: &SongState, start: u64, end: u64) -> Vec<(u64, usize, usize)> {
    let tempo = TempoMap::from_events(&project::view(state).tempo_events);
    let per_bar = ticks_per_bar(&state.meta);
    let mut out = Vec::new();
    let mut index = tempo.sample_to_tick(start) / per_bar;
    loop {
        let bar_start = tempo.tick_to_sample(index * per_bar).unwrap_or(u64::MAX);
        if bar_start >= end {
            return out;
        }
        let bar_end = tempo
            .tick_to_sample((index + 1) * per_bar)
            .unwrap_or(u64::MAX)
            .min(end);
        let from = bar_start.max(start);
        if bar_end > from {
            out.push((
                index + 1,
                (from - start) as usize,
                (bar_end - start) as usize,
            ));
        }
        index += 1;
    }
}

/// Every metric of a finished render as finite JSON.
pub fn report(state: &SongState, rendered: &Rendered, meters: Option<&Meters>) -> Value {
    let (left, right) = (&rendered.audio.left, &rendered.audio.right);
    let core = analyze_core(left, right);
    let bars = bars_in(state, rendered.start, rendered.end);
    let bounds: Vec<(usize, usize)> = bars.iter().map(|&(_, a, b)| (a, b)).collect();
    let lufs = analyze_lufs(left, right, &bounds);
    let bar_lufs: Vec<Value> = bars
        .iter()
        .zip(&lufs.bar_lufs)
        .map(|((bar, ..), value)| json!({ "bar": bar, "lufs": opt(*value) }))
        .collect();
    let s = &core.spectrum_db;
    let mut out = json!({
        "start_sample": rendered.start,
        "end_sample": rendered.end,
        "sample_peak_dbfs": opt(core.sample_peak_dbfs),
        "true_peak_dbtp": opt(true_peak_dbtp(left, right)),
        "rms_dbfs": opt(core.rms_dbfs),
        "crest_factor_db": num(core.crest_factor_db),
        "integrated_lufs": opt(lufs.integrated_lufs),
        "short_term_lufs_max": opt(lufs.short_term_lufs_max),
        "clipped_samples": core.clipped_samples,
        "dc_offset": num(core.dc_offset),
        "nan_guard_faults": rendered.audio.nan_guard_faults,
        "stereo": {
            "lr_balance_db": opt(core.lr_balance_db),
            "correlation": num(core.correlation),
            "side_to_mid_db": opt(core.side_to_mid_db),
        },
        "spectrum_db": {
            "sub_20_60hz": opt(s.sub_20_60hz),
            "bass_60_250hz": opt(s.bass_60_250hz),
            "low_mid_250_500hz": opt(s.low_mid_250_500hz),
            "mid_500_2khz": opt(s.mid_500_2khz),
            "upper_mid_2k_4khz": opt(s.upper_mid_2k_4khz),
            "presence_4k_8khz": opt(s.presence_4k_8khz),
            "air_8k_20khz": opt(s.air_8k_20khz),
        },
        "spectral_centroid_hz": opt(core.spectral_centroid_hz),
        "bar_lufs": bar_lufs,
        "compile_diagnostics": rendered.diagnostics,
    });
    if let (Some(m), Some(map)) = (meters, out.as_object_mut()) {
        map.insert("per_track".to_string(), m.report(state));
    }
    out
}

/// Keys that identify a row instead of measuring it.
const ROW_KEYS: [&str; 2] = ["track_id", "bar"];
const NOT_METRICS: [&str; 3] = ["compile_diagnostics", "start_sample", "end_sample"];

/// `local - synced` for every metric; `null` where either side is `null` or absent.
pub fn delta(synced: &Value, local: &Value) -> Value {
    match (synced, local) {
        (Value::Object(a), Value::Object(b)) => {
            let mut out = Map::new();
            for key in b.keys().chain(a.keys().filter(|k| !b.contains_key(*k))) {
                if NOT_METRICS.contains(&key.as_str()) {
                    continue;
                }
                let (x, y) = (a.get(key), b.get(key));
                let value = if ROW_KEYS.contains(&key.as_str()) || key == "name" {
                    y.or(x).cloned().unwrap_or(Value::Null)
                } else {
                    delta(x.unwrap_or(&Value::Null), y.unwrap_or(&Value::Null))
                };
                out.insert(key.clone(), value);
            }
            Value::Object(out)
        }
        (Value::Array(a), Value::Array(b)) => {
            let row_key = |row: &Value| ROW_KEYS.iter().find_map(|k| row.get(k).cloned());
            // Rows by identity, so 64 tracks or thousands of bars stay cheap to pair up.
            let index: BTreeMap<String, &Value> = a
                .iter()
                .filter_map(|row| row_key(row).map(|k| (k.to_string(), row)))
                .collect();
            let empty = json!({});
            let mut used = std::collections::BTreeSet::new();
            let mut out = Vec::new();
            for row in b {
                let key = row_key(row).map(|k| k.to_string()).unwrap_or_default();
                let other = index.get(&key).copied().unwrap_or(&empty);
                used.insert(key);
                out.push(delta(other, row));
            }
            for row in a {
                let key = row_key(row).map(|k| k.to_string()).unwrap_or_default();
                if !used.contains(&key) {
                    out.push(delta(row, &empty));
                }
            }
            Value::Array(out)
        }
        (Value::Number(a), Value::Number(b)) => {
            if let (Some(a), Some(b)) = (a.as_i64(), b.as_i64()) {
                return json!(b - a);
            }
            match (a.as_f64(), b.as_f64()) {
                (Some(a), Some(b)) if (b - a).is_finite() => {
                    json!(((b - a) * 1e6).round() / 1e6 + 0.0)
                }
                _ => Value::Null,
            }
        }
        _ => Value::Null,
    }
}
