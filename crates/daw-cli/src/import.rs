//! `daw import`: decode, resample to 48 kHz, chunk, upload and stage (ADR 0005 §2.3.A).

use crate::audio::bar_start_tick;
use crate::chunks::{ASSET_CHUNK_SAMPLES, ChunkStore};
use crate::diff::{PAD_SAMPLE_TOO_LONG, Write, new_clip_writes};
use crate::error::{CliError, Result, truncate_chars};
use crate::fsio;
use crate::http::{BlobKind, Client};
use crate::output::{Output, safe};
use crate::parse::find_track;
use crate::project;
use crate::sync::{check_label, push_locked};
use crate::workspace::{Workspace, require_root};
use daw_crdt::{CellKey, CellValue, MAX_WRITES_PER_GROUP, TableId, compute_asset_hash};
use daw_model::drum_kit::{DRUM_PADS, MAX_PAD_SAMPLE_FRAMES};
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, MAX_ASSET_SAMPLES, MAX_NAME_BYTES};
use daw_model::plugins::URI_BUILTIN_DRUMS;
use daw_model::{
    AssetHash, AudioAsset, AudioCodec, Clip, ClipKind, EntityId, FiniteF32, SongState, TimelinePos,
    TrackKind,
};
use rubato::{FftFixedIn, Resampler};
use serde_json::json;
use std::collections::BTreeMap;
use std::fs::File;
use std::path::Path;
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::DecoderOptions;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

/// Source frames per min/max bin of the peaks blob.
pub const PEAKS_BIN_SAMPLES: usize = 256;
const RESAMPLE_BLOCK: usize = 4_096;
const SOURCE_RATES: std::ops::RangeInclusive<u32> = 1_000..=768_000;

/// Planar audio, one or two equally long channels.
#[derive(Clone, Debug, PartialEq)]
pub struct Pcm {
    pub channels: Vec<Vec<f32>>,
    pub sample_rate_hz: u32,
    pub warning: Option<String>,
}

fn bad_file(message: impl Into<String>) -> CliError {
    CliError::invalid("unsupported_audio", message)
}

pub fn decode(path: &Path) -> Result<Pcm> {
    let name = path.display();
    let file = File::open(path).map_err(|e| CliError::io(&format!("cannot open {name}"), &e))?;
    let decoding = |e: SymphoniaError| bad_file(format!("cannot decode {name}: {e}"));
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }
    let stream = MediaSourceStream::new(Box::new(file), Default::default());
    let mut format = symphonia::default::get_probe()
        .format(
            &hint,
            stream,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(decoding)?
        .format;
    let track = format
        .default_track()
        .ok_or_else(|| bad_file(format!("{name} has no audio track")))?;
    let (track_id, params) = (track.id, track.codec_params.clone());
    let rate = params.sample_rate.unwrap_or(0);
    if !SOURCE_RATES.contains(&rate) {
        return Err(bad_file(format!(
            "{name}: unsupported sample rate {rate} Hz"
        )));
    }
    let max_frames =
        u128::from(MAX_ASSET_SAMPLES) * u128::from(rate) / u128::from(CANONICAL_SAMPLE_RATE_HZ);
    let mut decoder = symphonia::default::get_codecs()
        .make(&params, &DecoderOptions::default())
        .map_err(decoding)?;

    let mut channels: Vec<Vec<f32>> = Vec::new();
    loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(SymphoniaError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                break;
            }
            Err(e) => return Err(decoding(e)),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = decoder.decode(&packet).map_err(decoding)?;
        let (spec, frames) = (*decoded.spec(), decoded.frames());
        let count = spec.channels.count();
        if !(1..=2).contains(&count) {
            return Err(bad_file(format!(
                "{name} has {count} channels; only mono and stereo are supported"
            )));
        }
        if channels.is_empty() {
            channels = vec![Vec::new(); count];
        }
        if channels.len() != count || spec.rate != rate {
            return Err(bad_file(format!("{name} changes format midway")));
        }
        if frames == 0 {
            continue;
        }
        let mut buffer = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
        buffer.copy_planar_ref(decoded);
        for (channel, samples) in channels
            .iter_mut()
            .zip(buffer.samples().chunks_exact(frames))
        {
            channel.extend_from_slice(samples);
        }
        if channels[0].len() as u128 > max_frames {
            return Err(bad_file(format!("{name} is longer than one hour")));
        }
    }
    let frames = channels.first().map_or(0, Vec::len);
    if frames == 0 {
        return Err(bad_file(format!("{name} contains no audio")));
    }
    if channels.iter().flatten().any(|x| !x.is_finite()) {
        return Err(bad_file(format!("{name} contains NaN or infinite samples")));
    }
    let warning = params
        .n_frames
        .filter(|declared| *declared > frames as u64)
        .map(|declared| format!("the file is truncated: {frames} of {declared} frames were read"));
    Ok(Pcm {
        channels,
        sample_rate_hz: rate,
        warning,
    })
}

/// Resamples to 48 kHz, compensating the filter delay so transients stay in place.
pub fn to_canonical_rate(pcm: Pcm) -> Result<Vec<Vec<f32>>> {
    if pcm.sample_rate_hz == CANONICAL_SAMPLE_RATE_HZ {
        return Ok(pcm.channels);
    }
    let fail = |e: String| CliError::runtime("resample", e);
    let (rate_in, rate_out) = (
        pcm.sample_rate_hz as usize,
        CANONICAL_SAMPLE_RATE_HZ as usize,
    );
    let count = pcm.channels.len();
    let frames = pcm.channels.first().map_or(0, Vec::len);
    let wanted = ((frames as u128 * rate_out as u128 + rate_in as u128 / 2) / rate_in as u128)
        .max(1) as usize;
    let mut resampler = FftFixedIn::<f32>::new(rate_in, rate_out, RESAMPLE_BLOCK, 1, count)
        .map_err(|e| fail(e.to_string()))?;
    let delay = resampler.output_delay();
    let mut out: Vec<Vec<f32>> = vec![Vec::with_capacity(wanted + delay); count];
    let mut at = 0;
    while out[0].len() < wanted + delay {
        // Past the end this feeds zeros, which flushes the filter tail.
        let block: Vec<Vec<f32>> = pcm
            .channels
            .iter()
            .map(|c| {
                let end = (at + RESAMPLE_BLOCK).min(frames);
                let mut block = c[at.min(end)..end].to_vec();
                block.resize(RESAMPLE_BLOCK, 0.0);
                block
            })
            .collect();
        at = at.saturating_add(RESAMPLE_BLOCK);
        let produced = resampler
            .process(&block, None)
            .map_err(|e| fail(e.to_string()))?;
        for (channel, samples) in out.iter_mut().zip(produced) {
            channel.extend(samples);
        }
    }
    for channel in &mut out {
        channel.drain(..delay);
        channel.truncate(wanted);
    }
    Ok(out)
}

/// Blobs ready to upload.
pub struct Packed {
    pub asset: AudioAsset,
    pub chunks: BTreeMap<AssetHash, Vec<u8>>,
    pub peaks: Vec<u8>,
}

/// i16 LE `[min, max]` per 256-frame bin per channel, interleaved, without a header.
pub fn peaks_blob(channels: &[Vec<f32>]) -> Vec<u8> {
    let frames = channels.first().map_or(0, Vec::len);
    let mut out = Vec::with_capacity(frames.div_ceil(PEAKS_BIN_SAMPLES) * channels.len() * 4);
    for start in (0..frames).step_by(PEAKS_BIN_SAMPLES) {
        for channel in channels {
            let bin = &channel[start..(start + PEAKS_BIN_SAMPLES).min(frames)];
            let min = bin.iter().copied().fold(f32::INFINITY, f32::min);
            let max = bin.iter().copied().fold(f32::NEG_INFINITY, f32::max);
            for x in [min, max] {
                let quantized = (x.clamp(-1.0, 1.0) * 32_767.0).round() as i16;
                out.extend_from_slice(&quantized.to_le_bytes());
            }
        }
    }
    out
}

/// Splits 48 kHz audio into planar `PcmF32Le` chunks and describes them as an asset.
pub fn pack(channels: &[Vec<f32>]) -> Packed {
    let hash_of = |bytes: &[u8]| AssetHash(*blake3::hash(bytes).as_bytes());
    let frames = channels.first().map_or(0, Vec::len);
    let mut chunks = BTreeMap::new();
    let mut chunk_hashes = Vec::new();
    for start in (0..frames).step_by(ASSET_CHUNK_SAMPLES as usize) {
        let end = (start + ASSET_CHUNK_SAMPLES as usize).min(frames);
        let bytes: Vec<u8> = channels
            .iter()
            .flat_map(|c| &c[start..end])
            .flat_map(|x| x.to_le_bytes())
            .collect();
        let hash = hash_of(&bytes);
        chunk_hashes.push(hash);
        chunks.insert(hash, bytes);
    }
    let peaks = peaks_blob(channels);
    let mut asset = AudioAsset {
        hash: AssetHash::ZERO,
        sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
        channels: channels.len() as u8,
        total_samples: frames as u64,
        chunk_hashes,
        peaks_hash: hash_of(&peaks),
        codec: AudioCodec::PcmF32Le,
    };
    asset.hash = compute_asset_hash(&asset);
    Packed {
        asset,
        chunks,
        peaks,
    }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum ImportAt {
    Ticks(u64),
    Samples(u64),
    Bar(u64),
    /// Not on the timeline: on this pad of the track's drum machine.
    Pad(usize),
}

/// What an import adds to the song.
struct Placement {
    /// The new clip, or the drum machine.
    id: EntityId,
    writes: Vec<Write>,
    /// For the message: "clip X", "pad kick".
    text: String,
    start: Option<TimelinePos>,
}

/// The drum machine that plays on `track`.
fn drums_on(view: &SongState, track: EntityId, name: &str) -> Result<EntityId> {
    view.plugins
        .iter()
        .filter(|(_, p)| p.track_id == track && p.plugin_uri == URI_BUILTIN_DRUMS)
        .min_by_key(|(id, p)| (p.bypass, &p.slot_rank, **id))
        .map(|(id, _)| *id)
        .ok_or_else(|| {
            CliError::invalid(
                "no_drum_machine",
                format!("{name:?} has no plugin {URI_BUILTIN_DRUMS}"),
            )
        })
}

pub struct ImportArgs<'a> {
    pub file: &'a Path,
    pub track: &'a str,
    pub at: ImportAt,
    /// `Some(label)` pushes right away.
    pub push: Option<&'a str>,
}

/// Longest prefix of `s` that fits `max` bytes.
pub fn truncate_bytes(s: &str, max: usize) -> &str {
    let end = (0..=max.min(s.len()))
        .rev()
        .find(|i| s.is_char_boundary(*i))
        .unwrap_or(0);
    &s[..end]
}

pub fn import(start: &Path, args: &ImportArgs<'_>) -> Result<Output> {
    if let Some(label) = args.push {
        check_label(label)?;
    }
    let root = require_root(start)?;
    let _lock = Workspace::lock(&root, true)?;
    let mut ws = Workspace::load(&root)?;
    let plan = ws.plan()?;
    let view = project::view(&plan.desired);
    let track_id = find_track(args.track, &view.tracks)?;
    let pad = match args.at {
        ImportAt::Pad(pad) => Some((pad, drums_on(&view, track_id, args.track)?)),
        _ => None,
    };
    if pad.is_none() && view.tracks[&track_id].kind != TrackKind::Audio {
        return Err(CliError::invalid(
            "not_an_audio_track",
            format!(
                "clips can only be placed on audio tracks, not on {:?}",
                args.track
            ),
        ));
    }
    let clip_start = match args.at {
        ImportAt::Ticks(t) => TimelinePos::Ticks(t),
        ImportAt::Samples(s) => TimelinePos::Samples(s),
        ImportAt::Bar(bar) => TimelinePos::Ticks(bar_start_tick(&view.meta, bar)?),
        ImportAt::Pad(_) => TimelinePos::Ticks(0),
    };

    let pcm = decode(args.file)?;
    let (source_rate, warning) = (pcm.sample_rate_hz, pcm.warning.clone());
    let packed = pack(&to_canonical_rate(pcm)?);
    let asset = packed.asset.clone();
    if pad.is_some() && asset.total_samples > MAX_PAD_SAMPLE_FRAMES {
        return Err(CliError::invalid("sample_too_long", PAD_SAMPLE_TOO_LONG));
    }
    let clip = Clip {
        track_id,
        name: {
            let stem = args.file.file_stem().unwrap_or_default().to_string_lossy();
            truncate_bytes(&stem.replace('\0', ""), MAX_NAME_BYTES).to_string()
        },
        start: clip_start,
        mute: false,
        kind: ClipKind::Audio {
            asset_hash: asset.hash,
            asset_offset_samples: 0,
            length_samples: asset.total_samples,
            gain_db: FiniteF32::ZERO,
            fade_in_samples: 0,
            fade_out_samples: 0,
        },
        deleted: false,
    };

    // Upload before staging, so a workspace never references audio that only exists here.
    let store = ChunkStore::new(&ws.config, false)?;
    for (hash, bytes) in &packed.chunks {
        store.insert(*hash, bytes)?;
    }
    let client = Client::new(&ws.config)?;
    let hashes: Vec<AssetHash> = packed.chunks.keys().copied().collect();
    let (missing_chunks, missing_peaks) = client.missing_blobs(&hashes, &[asset.peaks_hash])?;
    let mut uploaded = 0;
    for hash in &missing_chunks {
        if let Some(bytes) = packed.chunks.get(hash) {
            client.put_blob(BlobKind::Chunk, *hash, bytes)?;
            uploaded += 1;
        }
    }
    if missing_peaks.contains(&asset.peaks_hash) {
        client.put_blob(BlobKind::Peaks, asset.peaks_hash, &packed.peaks)?;
    }

    let placed = if let Some((pad, plugin)) = pad {
        let key = CellKey::new(TableId::PadSample, plugin, pad as u32);
        Placement {
            id: plugin,
            writes: vec![(key, CellValue::AssetHash(asset.hash))],
            text: format!("pad {}", DRUM_PADS[pad].key),
            start: None,
        }
    } else {
        let id = fsio::new_id()?;
        Placement {
            id,
            writes: new_clip_writes(id, &clip),
            text: format!("clip {id}"),
            start: Some(clip_start),
        }
    };
    ws.apply_local_edit(
        &plan,
        &placed.writes,
        Some(asset.clone()),
        MAX_WRITES_PER_GROUP,
    )?;

    let mut data = json!({
        "clip_id": pad.is_none().then_some(placed.id),
        "track_id": track_id,
        "start": placed.start,
        "asset_hash": asset.hash,
        "total_samples": asset.total_samples,
        "channels": asset.channels,
        "source_sample_rate_hz": source_rate,
        "resampled": source_rate != CANONICAL_SAMPLE_RATE_HZ,
        "chunks_total": packed.chunks.len(),
        "chunks_uploaded": uploaded,
        "warning": warning,
        "push": null,
    });
    if let Some((pad, plugin)) = pad {
        data["plugin_id"] = json!(plugin);
        data["pad"] = json!(DRUM_PADS[pad].key);
    }
    let mut text = format!(
        "Imported {} as {} ({:.2} s, {uploaded} of {} chunks uploaded)",
        truncate_chars(&safe(&args.file.display().to_string()), 200),
        placed.text,
        asset.total_samples as f64 / f64::from(CANONICAL_SAMPLE_RATE_HZ),
        packed.chunks.len(),
    );
    if let Some(w) = &warning {
        text.push_str(&format!("\nwarning: {w}"));
    }
    if let Some(label) = args.push {
        let pushed = push_locked(&mut ws, label)?;
        text.push_str(&format!("\n{}", pushed.text));
        data["push"] = pushed.data;
    }
    Ok(Output::new(data, text))
}
