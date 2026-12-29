//! Audio quantize for the browser: the same analysis and slices as `daw quantize --mode slice`.

use daw_analysis::{
    OnsetConfig, QuantizePlanError, SliceQuantizeParams, plan_quantized_slices, slice_offsets,
};
use daw_model::{ClipKind, EntityId, SongState, TempoMap, TimelinePos};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

/// Finds the transients of a clip from pieces of its audio. Runs in a worker.
#[wasm_bindgen]
#[derive(Default)]
pub struct OnsetAnalyzer {
    reading: daw_analysis::OnsetAnalyzer,
    done: Option<daw_analysis::OnsetAnalysis>,
}

#[wasm_bindgen]
impl OnsetAnalyzer {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// The next samples of the clip. An empty `right` means mono.
    pub fn push(&mut self, left: &[f32], right: &[f32]) {
        if right.is_empty() {
            self.reading.push(left);
        } else {
            self.reading.push_stereo(left, right);
        }
    }

    /// Call once, after the last `push`.
    pub fn finish(&mut self) {
        self.done = Some(std::mem::take(&mut self.reading).finish());
    }

    /// Sample offsets of the onsets. Cheap, and may be asked again for another threshold.
    pub fn onsets(&self, threshold: f32) -> Vec<f64> {
        let cfg = OnsetConfig {
            threshold,
            ..OnsetConfig::default()
        };
        let found = self.done.as_ref().map(|analysis| analysis.detect(cfg));
        let offsets = found.unwrap_or_default().into_iter();
        offsets.map(|onset| onset.sample_offset as f64).collect()
    }

    #[wasm_bindgen(js_name = firstAudibleSample)]
    pub fn first_audible_sample(&self) -> Option<f64> {
        self.done
            .as_ref()?
            .first_audible_sample()
            .map(|sample| sample as f64)
    }
}

/// `AudioQuantizeRequest` in `web/src/contracts/types.ts`.
#[derive(Deserialize)]
pub struct Request {
    clip_id: EntityId,
    onset_offsets_samples: Vec<u64>,
    first_audible_sample: Option<u64>,
    grid_ticks: u64,
    swing_bp: u16,
    strength_bp: u16,
    crossfade_ms: u32,
}

#[derive(Serialize)]
struct SliceDto<'a> {
    name: &'a str,
    /// Where the slice starts in the original clip.
    source_offset_samples: u64,
    start_tick: u64,
    asset_offset_samples: u64,
    length_samples: u64,
    fade_in_samples: u32,
    fade_out_samples: u32,
}

/// `AudioQuantizePlan` in `web/src/contracts/types.ts`.
#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum PlanDto<'a> {
    Ready { slices: Vec<SliceDto<'a>> },
    TooManySlices { slice_count: usize },
    NoOnsets,
}

pub fn plan_json(song: &SongState, tempo: &TempoMap, request: &Request) -> Result<String, String> {
    let clip = song.clips.get(&request.clip_id).ok_or("unknown clip")?;
    let ClipKind::Audio { asset_hash, .. } = &clip.kind else {
        return Err(QuantizePlanError::NotAudio.to_string());
    };
    let asset = song.audio_assets.get(asset_hash).ok_or("unknown asset")?;
    let params = SliceQuantizeParams {
        grid_ticks: request.grid_ticks,
        swing_bp: request.swing_bp,
        strength_bp: request.strength_bp,
        crossfade_ms: request.crossfade_ms,
    };
    let start_sample = match clip.start {
        TimelinePos::Samples(sample) => sample,
        TimelinePos::Ticks(tick) => tempo.tick_to_sample(tick).map_err(|e| e.to_string())?,
    };
    let offsets = slice_offsets(
        &request.onset_offsets_samples,
        request.first_audible_sample,
        start_sample,
        tempo,
        params,
    );
    let plan = plan_quantized_slices(clip, asset, tempo, &offsets, params);
    let dto = match &plan {
        Ok(plan) => PlanDto::Ready {
            slices: plan
                .slices
                .iter()
                .filter_map(|slice| match slice.clip.kind {
                    ClipKind::Audio {
                        asset_offset_samples,
                        length_samples,
                        fade_in_samples,
                        fade_out_samples,
                        ..
                    } => Some(SliceDto {
                        name: &slice.clip.name,
                        source_offset_samples: slice.source_onset_offset_samples,
                        start_tick: slice.quantized_tick,
                        asset_offset_samples,
                        length_samples,
                        fade_in_samples,
                        fade_out_samples,
                    }),
                    ClipKind::Midi { .. } => None,
                })
                .collect(),
        },
        Err(QuantizePlanError::BatchLimitExceeded { slice_count, .. }) => PlanDto::TooManySlices {
            slice_count: *slice_count,
        },
        Err(QuantizePlanError::NoValidOnsets) => PlanDto::NoOnsets,
        Err(other) => return Err(other.to_string()),
    };
    Ok(crate::dto::to_json(&dto))
}
