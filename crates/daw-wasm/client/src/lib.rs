//! `daw-client`: `wasm-bindgen` façade over `daw-crdt` and `daw-graph` for the browser main
//! thread (ADR 0003 §2.1). It backs `CrdtEnginePort` in `web/src/contracts/ports.ts`.
//!
//! Structured values cross the boundary as JSON strings in the `types.ts` DTO shapes and
//! numbers as `f64`/`u32`, so no `BigInt` is involved. Methods throw `Error` on bad input and
//! then leave the engine unchanged. `nowMs` is always the local `Date.now()`; the engine adds
//! the server clock offset itself.

mod dto;
mod engine;
mod history;
mod local_log;
mod quantize;

pub use engine::Engine;
pub use quantize::OnsetAnalyzer;
use wasm_bindgen::prelude::*;

fn js<T>(result: Result<T, String>) -> Result<T, JsError> {
    result.map_err(|message| JsError::new(&message))
}

/// The four built-in plugin descriptors as `PluginDescriptorDto[]` JSON.
#[wasm_bindgen]
pub fn builtin_plugins_json() -> String {
    dto::builtin_plugins_json()
}

#[wasm_bindgen]
pub struct CrdtEngine(Engine);

#[wasm_bindgen]
impl CrdtEngine {
    /// Creates an empty store, to be filled by the first server delta.
    #[wasm_bindgen(constructor)]
    pub fn new(#[wasm_bindgen(js_name = actorId)] actor_id: &str) -> Result<Self, JsError> {
        js(Engine::new(actor_id)).map(Self)
    }

    /// Creates a new song with the canonical seed (Master track, 120 BPM).
    pub fn seeded(
        #[wasm_bindgen(js_name = actorId)] actor_id: &str,
        #[wasm_bindgen(js_name = serverActorId)] server_actor_id: &str,
        #[wasm_bindgen(js_name = masterTrackId)] master_track_id: &str,
        #[wasm_bindgen(js_name = tempoEventId)] tempo_event_id: &str,
    ) -> Result<Self, JsError> {
        js(Engine::seeded(
            actor_id,
            server_actor_id,
            master_track_id,
            tempo_event_id,
        ))
        .map(Self)
    }

    /// Adopts the actor assigned by the server's `Welcome`. Undo history is kept.
    #[wasm_bindgen(js_name = setActorId)]
    pub fn set_actor_id(
        &mut self,
        #[wasm_bindgen(js_name = actorId)] actor_id: &str,
    ) -> Result<(), JsError> {
        js(self.0.set_actor_id(actor_id))
    }

    /// Sets the clock offset from a server timestamp (`Welcome`, `/sync` or `Error`).
    #[wasm_bindgen(js_name = syncServerClock)]
    pub fn sync_server_clock(
        &mut self,
        #[wasm_bindgen(js_name = serverNowMs)] server_now_ms: f64,
        #[wasm_bindgen(js_name = nowMs)] now_ms: f64,
    ) {
        self.0.sync_server_clock(server_now_ms, now_ms);
    }

    #[wasm_bindgen(js_name = clockOffsetMs)]
    pub fn clock_offset_ms(&self) -> f64 {
        self.0.clock_offset_ms()
    }

    /// Mints the next local timestamp as `HlcDto` JSON.
    #[wasm_bindgen(js_name = tickHlc)]
    pub fn tick_hlc(
        &mut self,
        #[wasm_bindgen(js_name = nowMs)] now_ms: f64,
    ) -> Result<String, JsError> {
        js(self.0.tick_hlc(now_ms))
    }

    /// Absorbs a remote `HlcDto`. Returns `false` if it is over 60 s ahead and was ignored.
    #[wasm_bindgen(js_name = observeHlc)]
    pub fn observe_hlc(
        &mut self,
        #[wasm_bindgen(js_name = hlcJson)] hlc_json: &str,
        #[wasm_bindgen(js_name = nowMs)] now_ms: f64,
    ) -> Result<bool, JsError> {
        js(self.0.observe_hlc(hlc_json, now_ms))
    }

    /// Merges a `DeltaDto` and observes its timestamps. Returns the number of winning updates.
    #[wasm_bindgen(js_name = mergeDelta)]
    pub fn merge_delta(
        &mut self,
        #[wasm_bindgen(js_name = deltaJson)] delta_json: &str,
        #[wasm_bindgen(js_name = nowMs)] now_ms: f64,
    ) -> Result<u32, JsError> {
        js(self.0.merge_delta(delta_json, now_ms))
    }

    /// Validates and applies a `ChangeBatchDto`, updating the undo and redo stacks.
    ///
    /// A batch built by `buildSelectiveUndo`/`buildSelectiveRedo` moves its target between the
    /// stacks. The same `batch_id` with a new HLC (a clock-skew retry) replaces the earlier
    /// application instead of adding a history step.
    #[wasm_bindgen(js_name = applyLocalBatch)]
    pub fn apply_local_batch(
        &mut self,
        #[wasm_bindgen(js_name = batchJson)] batch_json: &str,
    ) -> Result<(), JsError> {
        js(self.0.apply_local_batch(batch_json))
    }

    /// Marks a local batch as accepted (`BatchAck`), so it can no longer be discarded. Returns
    /// `false` if it is unknown or already acknowledged. A delta echoing the batch does the same.
    /// If the accepted stamp differs from the local one, pass the re-stamped batch to
    /// `applyLocalBatch` first: afterwards it would count as a new edit.
    #[wasm_bindgen(js_name = ackLocalBatch)]
    pub fn ack_local_batch(
        &mut self,
        #[wasm_bindgen(js_name = batchId)] batch_id: &str,
    ) -> Result<bool, JsError> {
        js(self.0.ack_local_batch(batch_id))
    }

    /// Rolls back a local batch the server rejected for good, as if it had never been applied,
    /// and removes its undo/redo step. Newer writes are untouched. Returns `false` if the batch
    /// is unknown or acknowledged, including the oldest once 500 are unacknowledged.
    #[wasm_bindgen(js_name = discardLocalBatch)]
    pub fn discard_local_batch(
        &mut self,
        #[wasm_bindgen(js_name = batchId)] batch_id: &str,
    ) -> Result<bool, JsError> {
        js(self.0.discard_local_batch(batch_id))
    }

    /// Builds the `ChangeBatchDto` that undoes the latest own batch, or `undefined`.
    /// The stacks only change once it is passed to `applyLocalBatch`.
    #[wasm_bindgen(js_name = buildSelectiveUndo)]
    pub fn build_selective_undo(
        &mut self,
        #[wasm_bindgen(js_name = newBatchId)] new_batch_id: &str,
        #[wasm_bindgen(js_name = nowMs)] now_ms: f64,
    ) -> Result<Option<String>, JsError> {
        js(self.0.build_selective_undo(new_batch_id, now_ms))
    }

    /// Builds the `ChangeBatchDto` that redoes the latest undone batch, or `undefined`.
    #[wasm_bindgen(js_name = buildSelectiveRedo)]
    pub fn build_selective_redo(
        &mut self,
        #[wasm_bindgen(js_name = newBatchId)] new_batch_id: &str,
        #[wasm_bindgen(js_name = nowMs)] now_ms: f64,
    ) -> Result<Option<String>, JsError> {
        js(self.0.build_selective_redo(new_batch_id, now_ms))
    }

    #[wasm_bindgen(js_name = canUndo)]
    pub fn can_undo(&self) -> bool {
        self.0.can_undo()
    }

    #[wasm_bindgen(js_name = canRedo)]
    pub fn can_redo(&self) -> bool {
        self.0.can_redo()
    }

    /// Changes whenever the song may have changed; use it to cache the parsed state.
    pub fn revision(&self) -> u32 {
        self.0.revision()
    }

    /// The materialized song as `SongStateDto` JSON.
    #[wasm_bindgen(js_name = songStateJson)]
    pub fn song_state_json(&mut self) -> String {
        self.0.song_state_json()
    }

    #[wasm_bindgen(js_name = tickToSample)]
    pub fn tick_to_sample(&mut self, tick: f64) -> f64 {
        self.0.tick_to_sample(tick)
    }

    #[wasm_bindgen(js_name = sampleToTick)]
    pub fn sample_to_tick(&mut self, sample: f64) -> f64 {
        self.0.sample_to_tick(sample)
    }

    /// Plans the slices of `daw quantize --mode slice`: `AudioQuantizeRequest` JSON in,
    /// `AudioQuantizePlan` JSON out. Changes nothing.
    #[wasm_bindgen(js_name = planAudioQuantize)]
    pub fn plan_audio_quantize(
        &mut self,
        #[wasm_bindgen(js_name = requestJson)] request_json: &str,
    ) -> Result<String, JsError> {
        js(self.0.plan_audio_quantize(request_json))
    }

    /// Reads a MIDI file and says what `daw import` would make of it: `MidiImportRequest` JSON
    /// in, `MidiImportPlan` JSON out. Changes nothing. Its errors are meant for users.
    #[wasm_bindgen(js_name = planMidiImport)]
    pub fn plan_midi_import(
        &mut self,
        file: &[u8],
        #[wasm_bindgen(js_name = requestJson)] request_json: &str,
    ) -> Result<String, JsError> {
        js(self.0.plan_midi_import(file, request_json))
    }

    /// The MIDI file of `daw export-midi`, for a `MidiExportScope` as JSON.
    #[wasm_bindgen(js_name = exportMidi)]
    pub fn export_midi(
        &mut self,
        #[wasm_bindgen(js_name = scopeJson)] scope_json: &str,
    ) -> Result<Vec<u8>, JsError> {
        js(self.0.export_midi(scope_json))
    }

    /// Compiles the song and returns the encoded graph for `applyCompiledGraph`. `grooveJson` is
    /// a `GroovePreviewDto`, which takes the place of the song's groove settings.
    #[wasm_bindgen(js_name = compileGraph)]
    pub fn compile_graph(
        &mut self,
        #[wasm_bindgen(js_name = lowLatencyArmedTrackId)] low_latency_armed_track_id: Option<
            String,
        >,
        #[wasm_bindgen(js_name = grooveJson)] groove_json: Option<String>,
    ) -> Result<Vec<u8>, JsError> {
        js(self.0.compile_graph_with_groove(
            low_latency_armed_track_id.as_deref(),
            groove_json.as_deref(),
        ))
    }

    /// Where the groove of a track puts its notes, as the compiler and `daw groove commit` do:
    /// `Record<EntityId, [start_tick, velocity]>` JSON, or `null` if the track has no groove.
    #[wasm_bindgen(js_name = groovedNotesJson)]
    pub fn grooved_notes_json(
        &mut self,
        #[wasm_bindgen(js_name = trackId)] track_id: &str,
        #[wasm_bindgen(js_name = grooveJson)] groove_json: Option<String>,
    ) -> Result<String, JsError> {
        js(self.0.grooved_notes_json(track_id, groove_json.as_deref()))
    }

    /// `Record<EntityId, number>` JSON of compiled track slots from the last `compileGraph`.
    #[wasm_bindgen(js_name = trackSlotsJson)]
    pub fn track_slots_json(&self) -> String {
        self.0.track_slots_json()
    }

    /// `CompileDiagnosticDto[]` JSON from the last `compileGraph`.
    #[wasm_bindgen(js_name = diagnosticsJson)]
    pub fn diagnostics_json(&self) -> String {
        self.0.diagnostics_json()
    }
}
