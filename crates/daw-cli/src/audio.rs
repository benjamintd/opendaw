//! Range resolution, graph compilation and fail-closed offline rendering (ADR 0005 §2.3).

use crate::chunks::{ChunkReader, ChunkStore, chunk_needs};
use crate::error::{CliError, Result};
use crate::fsio::atomic_write;
use crate::project;
use daw_dsp::{
    EngineConfig, OfflineRenderer, RenderOutput, TrackTap, align_up_128, hash_planar_stereo_f32,
    sha256_hex,
};
use daw_graph::{CompileDiagnostic, CompileOptions, CompiledGraph, compile_into};
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, MAX_SONG_SAMPLES};
use daw_model::{ClipKind, EntityId, SongMeta, SongState, TempoMap, TimelinePos};
use serde::Serialize;
use serde_json::json;
use std::path::Path;

/// One `CompileDiagnostic`, marked if the synced song already had it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct DiagnosticView {
    pub code: &'static str,
    pub message: String,
    pub pre_existing: bool,
}

fn diagnostic_code(d: &CompileDiagnostic) -> &'static str {
    match d {
        CompileDiagnostic::InvalidRouteTarget(_) => "invalid_route_target",
        CompileDiagnostic::CycleSuppressed(_) => "cycle_suppressed",
        CompileDiagnostic::ClipOutOfAssetBounds(_) => "clip_out_of_asset_bounds",
        CompileDiagnostic::ClipPastSongEnd(_) => "clip_past_song_end",
        CompileDiagnostic::FadeClamped(_) => "fade_clamped",
        CompileDiagnostic::LimitExceeded(_) => "limit_exceeded",
        CompileDiagnostic::DspPoolExhausted(_) => "dsp_pool_exhausted",
        CompileDiagnostic::PdcPoolExhausted(..) => "pdc_pool_exhausted",
        CompileDiagnostic::UnavailablePlugin { .. } => "unavailable_plugin",
        CompileDiagnostic::UnusedInstrument(_) => "unused_instrument",
        CompileDiagnostic::MissingInstrument(_) => "missing_instrument",
    }
}

fn compile(state: &SongState) -> (Box<CompiledGraph>, Vec<CompileDiagnostic>) {
    let mut graph = CompiledGraph::new_boxed();
    let diagnostics = compile_into(state, CompileOptions::default(), &mut graph);
    (graph, diagnostics)
}

/// Compiles `state` and compares its diagnostics with those of `base`.
pub fn diagnostics(state: &SongState, base: Option<&SongState>) -> Vec<DiagnosticView> {
    let before: Vec<String> = base
        .map(|b| compile(b).1.iter().map(ToString::to_string).collect())
        .unwrap_or_default();
    compile(state)
        .1
        .iter()
        .map(|d| {
            let message = d.to_string();
            DiagnosticView {
                code: diagnostic_code(d),
                pre_existing: before.contains(&message),
                message,
            }
        })
        .collect()
}

/// Half-open timeline range as given on the command line.
#[derive(Copy, Clone, Debug, PartialEq)]
pub enum RangeArg {
    Bars(u64, u64),
    Seconds(f64, f64),
    Samples(u64, u64),
}

pub fn ticks_per_bar(meta: &SongMeta) -> u64 {
    let beat = u64::from(meta.ppq) * 4 / u64::from(meta.time_sig_den.max(1));
    (beat * u64::from(meta.time_sig_num)).max(1)
}

/// Tick at which 1-based `bar` starts.
pub fn bar_start_tick(meta: &SongMeta, bar: u64) -> Result<u64> {
    let index = bar
        .checked_sub(1)
        .ok_or_else(|| CliError::invalid("invalid_range", "bars are numbered from 1"))?;
    index
        .checked_mul(ticks_per_bar(meta))
        .ok_or_else(|| past_end("the bar"))
}

fn past_end(what: &str) -> CliError {
    CliError::invalid(
        "invalid_range",
        format!("{what} is past the maximum song length ({MAX_SONG_SAMPLES} samples)"),
    )
}

/// End of the last active clip, or 0 for a song without clips.
pub fn song_end(state: &SongState) -> u64 {
    let v = project::view(state);
    let tempo = TempoMap::from_events(&v.tempo_events);
    v.clips
        .values()
        .map(|c| {
            let to_sample = |tick| tempo.tick_to_sample(tick).unwrap_or(MAX_SONG_SAMPLES);
            let end = match &c.kind {
                ClipKind::Audio { length_samples, .. } => {
                    let start = match c.start {
                        TimelinePos::Samples(s) => s,
                        TimelinePos::Ticks(t) => to_sample(t),
                    };
                    start.saturating_add(*length_samples)
                }
                ClipKind::Midi { length_ticks, .. } => {
                    let start = match c.start {
                        TimelinePos::Samples(s) => tempo.sample_to_tick(s),
                        TimelinePos::Ticks(t) => t,
                    };
                    to_sample(start.saturating_add(*length_ticks))
                }
            };
            end.min(MAX_SONG_SAMPLES)
        })
        .max()
        .unwrap_or(0)
}

/// Resolves a range against one state's tempo map. `default_end` is used without a range.
pub fn resolve_range(
    state: &SongState,
    range: Option<RangeArg>,
    default_end: u64,
) -> Result<(u64, u64)> {
    let (start, end) = match range {
        None if default_end == 0 => {
            return Err(CliError::invalid(
                "empty_song",
                "the song has no clips; pass --bars, --seconds or --samples",
            ));
        }
        None => (0, default_end),
        Some(RangeArg::Samples(a, b)) => (a, b),
        Some(RangeArg::Seconds(a, b)) => {
            let at = |s: f64| (s * f64::from(CANONICAL_SAMPLE_RATE_HZ)).round() as u64;
            (at(a), at(b))
        }
        Some(RangeArg::Bars(a, b)) => {
            let tempo = TempoMap::from_events(&project::view(state).tempo_events);
            let at = |bar| -> Result<u64> {
                tempo
                    .tick_to_sample(bar_start_tick(&state.meta, bar)?)
                    .map_err(|_| past_end("the range"))
            };
            (at(a)?, at(b)?)
        }
    };
    if end <= start {
        return Err(CliError::invalid(
            "invalid_range",
            "the range must contain at least one sample",
        ));
    }
    if end > MAX_SONG_SAMPLES {
        return Err(past_end("the range"));
    }
    Ok((start, end))
}

/// Finished render of one state.
pub struct Rendered {
    pub start: u64,
    pub end: u64,
    pub audio: RenderOutput,
    pub pdc_master_latency: u32,
    pub diagnostics: Vec<DiagnosticView>,
    pub chunks_downloaded: usize,
}

/// Collects one track's post-fader stem.
pub struct StemTap {
    pub track_id: EntityId,
    pub left: Vec<f32>,
    pub right: Vec<f32>,
}

impl TrackTap for StemTap {
    fn on_track_samples(&mut self, track_id: EntityId, left: &[f32], right: &[f32]) {
        if track_id == self.track_id {
            self.left.extend_from_slice(left);
            self.right.extend_from_slice(right);
        }
    }
}

/// Renders `[start, end)`. Any chunk that cannot be proven intact is an exit 4 error.
pub fn render(
    state: &SongState,
    base: Option<&SongState>,
    (start, end): (u64, u64),
    store: &ChunkStore,
    tap: Option<&mut dyn TrackTap>,
) -> Result<Rendered> {
    let (graph, _) = compile(state);
    // The renderer reads whole quanta from `start`, which for an unaligned start can reach
    // past `align_up_128(end + pdc)`; cover both windows.
    let pdc = u64::from(graph.pdc_master_latency);
    let window_end = align_up_128(end + pdc).max(start + align_up_128(end - start + pdc));

    let mut needs = Vec::new();
    for clip in graph.clips() {
        let from = clip.start_sample.max(start);
        let to = clip.end_sample.min(window_end);
        if from >= to {
            continue;
        }
        let asset = state
            .audio_assets
            .get(&clip.asset_hash)
            .ok_or_else(|| missing_descriptor(clip.clip_id))?;
        let at = |sample: u64| clip.asset_offset_samples + (sample - clip.start_sample);
        needs.extend(chunk_needs(asset, at(from), at(to))?);
    }
    // The compiler drops clips whose asset descriptor is unknown; silence would be a lie.
    let v = project::view(state);
    let tempo = TempoMap::from_events(&v.tempo_events);
    for (id, clip) in &v.clips {
        let ClipKind::Audio {
            asset_hash,
            length_samples,
            ..
        } = &clip.kind
        else {
            continue;
        };
        if clip.mute || state.audio_assets.contains_key(asset_hash) {
            continue;
        }
        let clip_start = match clip.start {
            TimelinePos::Samples(s) => s,
            TimelinePos::Ticks(t) => tempo.tick_to_sample(t).unwrap_or(u64::MAX),
        };
        if clip_start < window_end && clip_start.saturating_add(*length_samples) > start {
            return Err(missing_descriptor(*id));
        }
    }
    let chunks_downloaded = store.ensure(needs)?;

    let reader = ChunkReader::new(store, &state.audio_assets);
    let config = EngineConfig {
        // Faults are reported as `nan_guard_faults`, never as a debug panic.
        debug_assert_finite: false,
    };
    let audio = OfflineRenderer::render_range(&graph, &reader, start, end, tap, config);
    reader.finish()?;
    Ok(Rendered {
        start,
        end,
        audio,
        pdc_master_latency: graph.pdc_master_latency,
        diagnostics: diagnostics(state, base),
        chunks_downloaded,
    })
}

fn missing_descriptor(clip_id: EntityId) -> CliError {
    CliError::chunk(
        "asset_missing",
        format!("clip {clip_id} uses an audio asset the song does not describe"),
    )
    .with_details(json!({ "clip_id": clip_id }))
}

pub fn render_sha256(left: &[f32], right: &[f32]) -> String {
    sha256_hex(&hash_planar_stereo_f32(left, right))
}

#[derive(Copy, Clone, Debug, PartialEq, Eq, clap::ValueEnum)]
pub enum WavFormat {
    Wav24,
    Wavf32,
}

pub fn write_wav(path: &Path, format: WavFormat, left: &[f32], right: &[f32]) -> Result<()> {
    let (bits_per_sample, sample_format) = match format {
        WavFormat::Wav24 => (24, hound::SampleFormat::Int),
        WavFormat::Wavf32 => (32, hound::SampleFormat::Float),
    };
    let spec = hound::WavSpec {
        channels: 2,
        sample_rate: CANONICAL_SAMPLE_RATE_HZ,
        bits_per_sample,
        sample_format,
    };
    let encode = || -> std::result::Result<Vec<u8>, hound::Error> {
        let mut cursor = std::io::Cursor::new(Vec::new());
        let mut writer = hound::WavWriter::new(&mut cursor, spec)?;
        for (&l, &r) in left.iter().zip(right) {
            for x in [l, r] {
                match format {
                    WavFormat::Wavf32 => writer.write_sample(x)?,
                    WavFormat::Wav24 => {
                        let scaled = f64::from(x.clamp(-1.0, 1.0)) * 8_388_607.0;
                        writer.write_sample(scaled.round() as i32)?;
                    }
                }
            }
        }
        writer.finalize()?;
        Ok(cursor.into_inner())
    };
    let bytes = encode().map_err(|e| CliError::runtime("wav_encode", e.to_string()))?;
    atomic_write(path, &bytes)
}
