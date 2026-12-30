//! Range resolution, graph compilation and fail-closed offline rendering (ADR 0005 §2.3).

use crate::chunks::{ChunkReader, ChunkStore, chunk_needs};
use crate::error::{CliError, Result};
use crate::fsio::atomic_write;
use crate::project;
use daw_dsp::{
    EngineConfig, OfflineRenderer, OfflineSession, RenderOutput, Sha256, TrackTap, WavEncoding,
    WavStreamEncoder, align_up_128, hash_planar_stereo_f32, plan_stems, sha256_hex,
};
use daw_graph::{CompileDiagnostic, CompileOptions, CompiledGraph, compile_into};
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, MAX_SONG_SAMPLES};
use daw_model::{ClipKind, EntityId, SongMeta, SongState, TempoMap, TimelinePos};
use serde::Serialize;
use serde_json::json;
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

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
        CompileDiagnostic::UnusedMidiEffect(_) => "unused_midi_effect",
        CompileDiagnostic::MissingInstrument(_) => "missing_instrument",
        CompileDiagnostic::InvalidPadSample(..) => "invalid_pad_sample",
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
#[derive(Clone, Debug, PartialEq)]
pub enum RangeArg {
    Bars(u64, u64),
    Seconds(f64, f64),
    Samples(u64, u64),
    Section(String),
}

/// Resolves `--section "<name>"` against active markers of `state`, returning
/// `(start_tick, next_strictly_greater_tick)` (PRD 0013 §2.4).
/// Rejects unknown names and ambiguous duplicate names (listing their ticks).
pub fn resolve_section_ticks(state: &SongState, name: &str) -> Result<(u64, Option<u64>)> {
    let v = project::view(state);
    let mut active: Vec<(EntityId, &daw_model::Marker)> =
        v.markers.iter().map(|(&id, m)| (id, m)).collect();
    active.sort_by_key(|(id, m)| (m.tick, *id));

    let matches: Vec<(EntityId, &daw_model::Marker)> = active
        .iter()
        .copied()
        .filter(|(_, m)| m.name == name)
        .collect();
    match matches.as_slice() {
        [] => {
            if active.is_empty() {
                return Err(CliError::invalid(
                    "section_not_found",
                    format!("unknown section {name:?}: the song has no markers"),
                ));
            }
            let mut names: Vec<&str> = Vec::new();
            for (_, m) in &active {
                if !names.contains(&m.name.as_str()) {
                    names.push(m.name.as_str());
                }
            }
            let listed: Vec<String> = names.into_iter().map(|s| format!("{s:?}")).collect();
            Err(CliError::invalid(
                "section_not_found",
                format!(
                    "unknown section {name:?}; available sections: {}",
                    listed.join(", ")
                ),
            ))
        }
        [(_, target)] => {
            let next_tick = active
                .iter()
                .find(|(_, m)| m.tick > target.tick)
                .map(|(_, m)| m.tick);
            Ok((target.tick, next_tick))
        }
        many => {
            let ticks: Vec<String> = many.iter().map(|(_, m)| m.tick.to_string()).collect();
            Err(CliError::invalid(
                "ambiguous_section",
                format!(
                    "ambiguous section {name:?}: multiple markers share this name at ticks {}",
                    ticks.join(", ")
                ),
            )
            .with_details(json!({
                "section": name,
                "ticks": many.iter().map(|(_, m)| m.tick).collect::<Vec<_>>(),
            })))
        }
    }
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
    range: Option<&RangeArg>,
    default_end: u64,
) -> Result<(u64, u64)> {
    resolve_range_with_markers(state, state, range, default_end)
}

/// Resolves a range against `state`'s tempo map, reading `--section` markers from `marker_state`
/// (so `daw compare --section` resolves section names from `local`).
pub fn resolve_range_with_markers(
    state: &SongState,
    marker_state: &SongState,
    range: Option<&RangeArg>,
    default_end: u64,
) -> Result<(u64, u64)> {
    let (start, end) = match range {
        None if default_end == 0 => {
            return Err(CliError::invalid(
                "empty_song",
                "the song has no clips; pass --bars, --seconds, --samples or --section",
            ));
        }
        None => (0, default_end),
        Some(RangeArg::Samples(a, b)) => (*a, *b),
        Some(RangeArg::Seconds(a, b)) => {
            let at = |s: f64| (s * f64::from(CANONICAL_SAMPLE_RATE_HZ)).round() as u64;
            (at(*a), at(*b))
        }
        Some(RangeArg::Bars(a, b)) => {
            let tempo = TempoMap::from_events(&project::view(state).tempo_events);
            let at = |bar| -> Result<u64> {
                tempo
                    .tick_to_sample(bar_start_tick(&state.meta, bar)?)
                    .map_err(|_| past_end("the range"))
            };
            (at(*a)?, at(*b)?)
        }
        Some(RangeArg::Section(name)) => {
            let (start_tick, end_tick) = resolve_section_ticks(marker_state, name)?;
            let tempo = TempoMap::from_events(&project::view(state).tempo_events);
            let start = tempo
                .tick_to_sample(start_tick)
                .map_err(|_| past_end("the section"))?;
            let end = match end_tick {
                Some(t) => tempo
                    .tick_to_sample(t)
                    .map_err(|_| past_end("the section"))?,
                None => default_end,
            };
            (start, end)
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

struct PreparedRender {
    graph: Box<CompiledGraph>,
    chunks_downloaded: usize,
}

fn prepare_render(
    state: &SongState,
    (start, end): (u64, u64),
    store: &ChunkStore,
) -> Result<PreparedRender> {
    let (graph, faults) = compile(state);
    // A pad without its sample plays the kit instead; that is not what the song says.
    for fault in &faults {
        if let CompileDiagnostic::InvalidPadSample(plugin_id, _) = fault {
            return Err(CliError::chunk("asset_missing", fault.to_string())
                .with_details(json!({ "plugin_id": plugin_id })));
        }
    }
    // The renderer reads whole quanta from `start`, which for an unaligned start can reach
    // past `align_up_128(end + pdc)`; cover both windows.
    let pdc = graph
        .tracks()
        .iter()
        .map(|t| u64::from(t.cumulative_latency_samples))
        .max()
        .unwrap_or(0)
        .max(u64::from(graph.pdc_master_latency));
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
    for pad in graph.pad_samples() {
        if let Some(asset) = state.audio_assets.get(&pad.asset_hash) {
            needs.extend(chunk_needs(asset, 0, asset.total_samples)?);
        }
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
    Ok(PreparedRender {
        graph,
        chunks_downloaded,
    })
}

/// Renders `[start, end)`. Any chunk that cannot be proven intact is an exit 4 error.
pub fn render(
    state: &SongState,
    base: Option<&SongState>,
    (start, end): (u64, u64),
    store: &ChunkStore,
    tap: Option<&mut dyn TrackTap>,
) -> Result<Rendered> {
    let prepared = prepare_render(state, (start, end), store)?;
    let reader = ChunkReader::new(store, &state.audio_assets);
    let config = EngineConfig {
        // Faults are reported as `nan_guard_faults`, never as a debug panic.
        debug_assert_finite: false,
    };
    let audio = OfflineRenderer::render_range(&prepared.graph, &reader, start, end, tap, config);
    reader.finish()?;
    Ok(Rendered {
        start,
        end,
        audio,
        pdc_master_latency: prepared.graph.pdc_master_latency,
        diagnostics: diagnostics(state, base),
        chunks_downloaded: prepared.chunks_downloaded,
    })
}

/// One written WAV file from `daw render --stems <dir>`.
#[derive(Clone, Debug, Serialize)]
pub struct StemFileView {
    pub path: String,
    pub track_id: EntityId,
    pub top_level: bool,
    pub bytes: u64,
    pub sha256: String,
    pub clipped: bool,
}

/// Finished one-pass multi-stem render.
pub struct RenderedStems {
    pub start: u64,
    pub end: u64,
    pub pdc_master_latency: u32,
    pub nan_guard_faults: u32,
    pub chunks_downloaded: usize,
    pub clipping_stems: u32,
    pub sends_to_master: bool,
    pub diagnostics: Vec<DiagnosticView>,
    pub files: Vec<StemFileView>,
}

struct StemFileWriter {
    rel_path: String,
    track_id: EntityId,
    top_level: bool,
    final_path: PathBuf,
    tmp_path: PathBuf,
    writer: BufWriter<File>,
    encoder: WavStreamEncoder,
    sha: Sha256,
    buf: Vec<u8>,
    bytes: u64,
    clipped: bool,
    check_clip: bool,
}

impl StemFileWriter {
    fn create(
        dir: &Path,
        rel_path: String,
        track_id: EntityId,
        top_level: bool,
        encoding: WavEncoding,
        total_frames: u64,
    ) -> Result<Self> {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let final_path = dir.join(&rel_path);
        let parent = final_path.parent().unwrap_or(dir);
        let fail =
            |e: std::io::Error| CliError::io(&format!("cannot write {}", final_path.display()), &e);
        fs::create_dir_all(parent).map_err(fail)?;
        let name = final_path.file_name().unwrap_or_default().to_string_lossy();
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let tmp_path = parent.join(format!(".{name}.{}.{n}.tmp", std::process::id()));
        let file = File::create(&tmp_path).map_err(fail)?;
        let mut writer = BufWriter::with_capacity(64 * 1024, file);
        let encoder = WavStreamEncoder::new(encoding, CANONICAL_SAMPLE_RATE_HZ);
        let header = encoder.header_bytes(total_frames);
        let mut sha = Sha256::new();
        sha.update(&header);
        writer.write_all(&header).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            fail(e)
        })?;
        Ok(Self {
            rel_path,
            track_id,
            top_level,
            final_path,
            tmp_path,
            writer,
            encoder,
            sha,
            buf: Vec::new(),
            bytes: header.len() as u64,
            clipped: false,
            check_clip: encoding != WavEncoding::WavF32,
        })
    }

    fn push_samples(&mut self, left: &[f32], right: &[f32]) -> std::io::Result<()> {
        if self.check_clip && !self.clipped {
            for (&l, &r) in left.iter().zip(right) {
                if l.abs() > 1.0 || r.abs() > 1.0 {
                    self.clipped = true;
                    break;
                }
            }
        }
        self.buf.clear();
        self.encoder.encode_chunk(left, right, &mut self.buf);
        self.sha.update(&self.buf);
        self.bytes += self.buf.len() as u64;
        self.writer.write_all(&self.buf)
    }

    fn commit(mut self) -> Result<StemFileView> {
        let fail = |e: std::io::Error| {
            CliError::io(&format!("cannot write {}", self.final_path.display()), &e)
        };
        self.writer.flush().map_err(|e| {
            let _ = fs::remove_file(&self.tmp_path);
            fail(e)
        })?;
        let file = self.writer.into_inner().map_err(|e| {
            let _ = fs::remove_file(&self.tmp_path);
            fail(e.into_error())
        })?;
        file.sync_all().map_err(|e| {
            let _ = fs::remove_file(&self.tmp_path);
            fail(e)
        })?;
        drop(file);
        fs::rename(&self.tmp_path, &self.final_path).map_err(|e| {
            let _ = fs::remove_file(&self.tmp_path);
            fail(e)
        })?;
        Ok(StemFileView {
            path: self.rel_path,
            track_id: self.track_id,
            top_level: self.top_level,
            bytes: self.bytes,
            sha256: sha256_hex(&self.sha.finalize()),
            clipped: self.clipped,
        })
    }

    fn abort(self) {
        let tmp = self.tmp_path;
        drop(self.writer);
        let _ = fs::remove_file(tmp);
    }
}

struct MultiStemFileTap<'a> {
    index_by_track: &'a BTreeMap<EntityId, usize>,
    writers: &'a mut [StemFileWriter],
    io_err: Option<(PathBuf, std::io::Error)>,
}

impl TrackTap for MultiStemFileTap<'_> {
    fn on_track_samples(&mut self, track_id: EntityId, left: &[f32], right: &[f32]) {
        if self.io_err.is_some() {
            return;
        }
        if let Some(&idx) = self.index_by_track.get(&track_id)
            && let Err(e) = self.writers[idx].push_samples(left, right)
        {
            self.io_err = Some((self.writers[idx].final_path.clone(), e));
        }
    }
}

/// Renders `mix.wav` and all audible stems into `dir` in a single streaming offline pass
/// (PRD 0011 §3.5).
pub fn render_stems(
    state: &SongState,
    base: Option<&SongState>,
    (start, end): (u64, u64),
    dir: &Path,
    format: WavFormat,
    store: &ChunkStore,
) -> Result<RenderedStems> {
    let prepared = prepare_render(state, (start, end), store)?;
    let plan = plan_stems(state, &prepared.graph, start, end);
    if plan.stems.is_empty() {
        return Err(CliError::invalid(
            "empty_stems",
            "nothing to export in this range",
        ));
    }

    let encoding = wav_encoding(format);
    let total_frames = end - start;
    let master_idx = prepared.graph.master_track_idx as usize;
    let master_id = prepared.graph.tracks()[master_idx].track_id;

    let mut mix_writer = StemFileWriter::create(
        dir,
        "mix.wav".to_string(),
        master_id,
        true,
        encoding,
        total_frames,
    )?;

    let mut stem_writers = Vec::with_capacity(plan.stems.len());
    let mut index_by_track = BTreeMap::new();
    for (idx, stem) in plan.stems.iter().enumerate() {
        match StemFileWriter::create(
            dir,
            stem.relative_path.clone(),
            stem.track_id,
            stem.top_level,
            encoding,
            total_frames,
        ) {
            Ok(w) => {
                index_by_track.insert(stem.track_id, idx);
                stem_writers.push(w);
            }
            Err(e) => {
                mix_writer.abort();
                for w in stem_writers {
                    w.abort();
                }
                return Err(e);
            }
        }
    }

    let reader = ChunkReader::new(store, &state.audio_assets);
    let config = EngineConfig {
        debug_assert_finite: false,
    };
    let mut session = OfflineSession::new(&prepared.graph, start, end, config);
    let mut mix_io_err: Option<(PathBuf, std::io::Error)> = None;
    let mut tap = MultiStemFileTap {
        index_by_track: &index_by_track,
        writers: &mut stem_writers,
        io_err: None,
    };

    loop {
        let step = {
            let mut mix_sink = |l: &[f32], r: &[f32]| {
                if mix_io_err.is_none()
                    && let Err(e) = mix_writer.push_samples(l, r)
                {
                    mix_io_err = Some((mix_writer.final_path.clone(), e));
                }
            };
            session.step(128, &reader, &mut mix_sink, Some(&mut tap))
        };
        if mix_io_err.is_some() || tap.io_err.is_some() || step.done {
            break;
        }
    }

    let tap_io_err = tap.io_err.take();
    if let Some((path, err)) = mix_io_err.or(tap_io_err) {
        mix_writer.abort();
        for w in stem_writers {
            w.abort();
        }
        return Err(CliError::io(
            &format!("cannot write {}", path.display()),
            &err,
        ));
    }

    if let Err(err) = reader.finish() {
        mix_writer.abort();
        for w in stem_writers {
            w.abort();
        }
        return Err(err);
    }

    let mut files = Vec::with_capacity(1 + stem_writers.len());
    files.push(mix_writer.commit()?);
    let mut clipping_stems = 0u32;
    for w in stem_writers {
        let view = w.commit()?;
        if view.clipped {
            clipping_stems += 1;
        }
        files.push(view);
    }

    Ok(RenderedStems {
        start,
        end,
        pdc_master_latency: prepared.graph.pdc_master_latency,
        nan_guard_faults: session.nan_guard_faults(),
        chunks_downloaded: prepared.chunks_downloaded,
        clipping_stems,
        sends_to_master: plan.sends_to_master,
        diagnostics: diagnostics(state, base),
        files,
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
    Wav16,
    Wav24,
    Wavf32,
}

pub fn wav_encoding(format: WavFormat) -> WavEncoding {
    match format {
        WavFormat::Wav16 => WavEncoding::Wav16Tpdf,
        WavFormat::Wav24 => WavEncoding::Wav24,
        WavFormat::Wavf32 => WavEncoding::WavF32,
    }
}

pub fn write_wav(path: &Path, format: WavFormat, left: &[f32], right: &[f32]) -> Result<()> {
    let bytes =
        daw_dsp::encode_wav_bytes(wav_encoding(format), CANONICAL_SAMPLE_RATE_HZ, left, right);
    atomic_write(path, &bytes)
}
