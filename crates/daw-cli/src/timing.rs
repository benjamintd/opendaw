//! `daw detect-onsets` and `daw quantize` (ADR 0005 §2.3.C, Chunk 8b surface).

use crate::chunks::{ChunkReader, ChunkStore, chunk_needs};
use crate::diff::{Plan, Write, new_clip_writes};
use crate::error::{CliError, Result};
use crate::fsio;
use crate::output::Output;
use crate::project;
use crate::sync::{check_label, push_locked, too_many_writes};
use crate::workspace::{Workspace, require_root};
use daw_analysis::{
    DetectedOnset, OnsetConfig, QuantizePlanError, SliceQuantizeParams, compute_onset_grid_timing,
    detect_onsets, grid_token_to_ticks, mix_stereo_to_mono, plan_quantized_slices,
};
use daw_crdt::{CellKey, CellValue, MAX_WRITES_PER_BATCH, TableId, clip_field};
use daw_dsp::AssetReader;
use daw_model::{AudioAsset, Clip, ClipKind, EntityId, TempoMap, TimelinePos, quantize_tick};
use serde_json::{Value, json};
use std::path::Path;
use std::str::FromStr;

/// Quieter than this (-60 dBFS) before the first onset is treated as silence.
const AUDIBLE: f32 = 0.001;

struct ClipAudio {
    clip: Clip,
    asset: AudioAsset,
    tempo: TempoMap,
    start_sample: u64,
    mono: Vec<f32>,
    onsets: Vec<DetectedOnset>,
}

fn parse_grid(token: &str) -> Result<u64> {
    grid_token_to_ticks(token).ok_or_else(|| {
        CliError::invalid(
            "invalid_grid",
            "--grid must be one of 1/4, 1/8, 1/16, 1/32, 1/8t, 1/16t",
        )
    })
}

fn parse_clip_id(id: &str) -> Result<EntityId> {
    EntityId::from_str(id)
        .map_err(|_| CliError::invalid("invalid_clip_id", "--clip must be a clip UUID"))
}

/// Loads the raw audio of an active clip and detects its onsets.
fn analyze_clip(plan: &Plan, id: EntityId, store: &ChunkStore) -> Result<ClipAudio> {
    let view = project::view(&plan.desired);
    let clip = view.clips.get(&id).cloned().ok_or_else(|| {
        CliError::invalid("clip_not_found", format!("no active clip has the id {id}"))
    })?;
    let ClipKind::Audio {
        asset_hash,
        asset_offset_samples,
        length_samples,
        ..
    } = &clip.kind
    else {
        return Err(CliError::invalid(
            "not_an_audio_clip",
            format!("clip {id} holds notes, not audio"),
        ));
    };
    let assets = &plan.desired.audio_assets;
    let asset = assets.get(asset_hash).cloned().ok_or_else(|| {
        CliError::chunk(
            "asset_missing",
            format!("clip {id} uses an audio asset the song does not describe"),
        )
    })?;
    let end = asset_offset_samples
        .saturating_add(*length_samples)
        .min(asset.total_samples);
    let frames = end.saturating_sub(*asset_offset_samples) as usize;
    store.ensure(chunk_needs(&asset, *asset_offset_samples, end)?)?;
    let reader = ChunkReader::new(store, assets);
    let (mut left, mut right) = (vec![0.0; frames], vec![0.0; frames]);
    reader.read_samples(asset.hash, *asset_offset_samples, &mut left, &mut right);
    reader.finish()?;
    let mono = if asset.channels == 1 {
        left
    } else {
        mix_stereo_to_mono(&left, &right)
    };

    let tempo = TempoMap::from_events(&view.tempo_events);
    let start_sample = match clip.start {
        TimelinePos::Samples(s) => s,
        TimelinePos::Ticks(t) => tempo
            .tick_to_sample(t)
            .map_err(|_| CliError::invalid("invalid_clip", "the clip starts past the song end"))?,
    };
    let onsets = detect_onsets(&mono, OnsetConfig::default());
    Ok(ClipAudio {
        clip,
        asset,
        tempo,
        start_sample,
        mono,
        onsets,
    })
}

pub fn detect(start: &Path, clip: &str, grid: &str, offline: bool) -> Result<Output> {
    let grid_ticks = parse_grid(grid)?;
    let id = parse_clip_id(clip)?;
    let root = require_root(start)?;
    let (plan, config) = {
        let _lock = Workspace::lock(&root, false)?;
        let ws = Workspace::load(&root)?;
        (ws.plan()?, ws.config)
    };
    let audio = analyze_clip(&plan, id, &ChunkStore::new(&config, offline)?)?;
    let onsets: Vec<Value> = audio
        .onsets
        .iter()
        .filter_map(|o| {
            let t = compute_onset_grid_timing(
                audio.start_sample,
                o.sample_offset,
                &audio.tempo,
                grid_ticks,
            )?;
            Some(json!({
                "sample_offset": o.sample_offset,
                "time_ms": o.time_ms,
                "strength": o.strength,
                "timeline_sample": t.timeline_sample,
                "timeline_tick": t.timeline_tick,
                "nearest_grid_tick": t.nearest_grid_tick,
                "error_samples": t.error_samples,
                "error_ms": t.error_ms,
            }))
        })
        .collect();
    let mean = if onsets.is_empty() {
        Value::Null
    } else {
        let sum: f64 = onsets
            .iter()
            .filter_map(|o| o["error_ms"].as_f64())
            .map(f64::abs)
            .sum();
        json!(sum / onsets.len() as f64)
    };
    Ok(Output::tree(json!({
        "clip_id": id,
        "grid": grid,
        "onset_count": onsets.len(),
        "mean_abs_error_ms": mean,
        "onsets": onsets,
    })))
}

pub struct QuantizeArgs<'a> {
    pub clip: &'a str,
    pub grid: &'a str,
    /// Percent, 50 (straight) to 75.
    pub swing: u16,
    /// Percent, 0 to 100.
    pub strength: u16,
    pub crossfade_ms: u32,
    /// `Some(label)` pushes right away.
    pub push: Option<&'a str>,
    pub offline: bool,
}

pub fn quantize(start: &Path, args: &QuantizeArgs<'_>) -> Result<Output> {
    if let Some(label) = args.push {
        check_label(label)?;
    }
    let grid_ticks = parse_grid(args.grid)?;
    let id = parse_clip_id(args.clip)?;
    let params = SliceQuantizeParams {
        grid_ticks,
        swing_bp: args.swing * 100,
        strength_bp: args.strength * 100,
        crossfade_ms: args.crossfade_ms,
    };
    let root = require_root(start)?;
    let _lock = Workspace::lock(&root, true)?;
    let mut ws = Workspace::load(&root)?;
    let plan = ws.plan()?;
    let audio = analyze_clip(&plan, id, &ChunkStore::new(&ws.config, args.offline)?)?;

    let mut offsets: Vec<u64> = audio.onsets.iter().map(|o| o.sample_offset).collect();
    // Slices start at onsets, so audible material before the first one would be lost. Keep it
    // as its own slice unless it lands on the same tick, where it would displace the onset.
    let lead_in = offsets.first().copied().unwrap_or(0);
    let snap = |offset: u64| {
        let tick = audio.tempo.sample_to_tick(audio.start_sample + offset);
        quantize_tick(tick, grid_ticks, params.swing_bp, params.strength_bp)
    };
    if audio.mono[..(lead_in as usize).min(audio.mono.len())]
        .iter()
        .any(|x| x.abs() >= AUDIBLE)
        && snap(0) != snap(lead_in)
    {
        offsets.insert(0, 0);
    }

    let slices = plan_quantized_slices(&audio.clip, &audio.asset, &audio.tempo, &offsets, params)
        .map_err(|e| match e {
        QuantizePlanError::BatchLimitExceeded {
            estimated_writes, ..
        } => too_many_writes(estimated_writes),
        other => CliError::invalid("quantize_failed", other.to_string()),
    })?;
    let mut writes: Vec<Write> = vec![(
        CellKey::new(TableId::Clip, id, clip_field::DELETED),
        CellValue::Bool(true),
    )];
    let mut created = Vec::new();
    for slice in &slices.slices {
        let slice_id = fsio::new_id()?;
        writes.extend(new_clip_writes(slice_id, &slice.clip));
        let length_samples = match slice.clip.kind {
            ClipKind::Audio { length_samples, .. } => length_samples,
            ClipKind::Midi { .. } => 0,
        };
        created.push(json!({
            "clip_id": slice_id,
            "source_offset_samples": slice.source_onset_offset_samples,
            "original_tick": slice.original_tick,
            "quantized_tick": slice.quantized_tick,
            "length_samples": length_samples,
        }));
    }
    let next = ws.apply_local_edit(&plan, &writes, None, MAX_WRITES_PER_BATCH)?;

    let mut data = json!({
        "tombstoned_clip_id": id,
        "slice_count": created.len(),
        "deduplicated_onsets": slices.deduplicated_onsets,
        "write_count": next.writes.len(),
        "slices": created,
        "push": null,
    });
    let mut text = format!(
        "Replaced clip {id} with {} slices on the {} grid",
        slices.slices.len(),
        args.grid
    );
    if let Some(label) = args.push {
        let pushed = push_locked(&mut ws, label)?;
        text.push_str(&format!("\n{}", pushed.text));
        data["push"] = pushed.data;
    }
    Ok(Output::new(data, text))
}
