//! The client engine behind the `wasm-bindgen` façade. Errors are plain messages.

use crate::dto;
use crate::history::{Direction, History, Intent};
use crate::local_log::LocalLog;
use crate::quantize;
use daw_crdt::{
    CellKey, CellValue, ChangeBatch, CrdtStore, Delta, Hlc, HlcClock, MAX_CLOCK_DRIFT_MS, TableId,
    materialize, song_meta_field, validate_batch, validate_entity_completeness,
};
use daw_graph::{
    CompileDiagnostic, CompileOptions, CompiledGraph, compile_into, encode_graph_into, encoded_size,
};
use daw_model::limits::MAX_SONG_TICKS;
use daw_model::{ActorId, EntityId, Groove, SongState, TempoMap, grooved_notes};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::fmt::Display;
use std::str::FromStr;

/// Song state derived from the store, rebuilt lazily after a change.
struct Derived {
    song: SongState,
    tempo: TempoMap,
}

impl Derived {
    fn new(store: &CrdtStore) -> Self {
        // Incomplete entities are left out; clips without an asset get a compile diagnostic.
        let (song, _) = materialize(store);
        let tempo = TempoMap::from_events(&song.tempo_events);
        Self { song, tempo }
    }
}

/// Groove settings under a pointer that is still down, in place of the song's.
#[derive(Default, Deserialize)]
struct GroovePreview {
    amount_bp: Option<u16>,
    groove: Option<PreviewGroove>,
}

#[derive(Deserialize)]
struct PreviewGroove {
    id: EntityId,
    #[serde(flatten)]
    groove: Groove,
}

impl GroovePreview {
    /// Runs `f` on the song as it would be with these settings, and puts it back.
    fn with<T>(self, song: &mut SongState, f: impl FnOnce(&SongState) -> T) -> T {
        let amount = song.meta.groove_amount_bp;
        song.meta.groove_amount_bp = self.amount_bp.unwrap_or(amount);
        // A groove that was deleted in the meantime stays so.
        let groove = self.groove.and_then(|PreviewGroove { id, groove }| {
            let slot = song.grooves.get_mut(&id).filter(|old| !old.deleted)?;
            Some((id, std::mem::replace(slot, groove)))
        });
        let result = f(song);
        song.meta.groove_amount_bp = amount;
        song.grooves.extend(groove);
        result
    }
}

fn parse_preview(json: Option<&str>) -> Result<GroovePreview, String> {
    json.map_or_else(
        || Ok(GroovePreview::default()),
        |json| parse_json("groove", json),
    )
}

pub struct Engine {
    store: CrdtStore,
    clock: HlcClock,
    clock_offset_ms: f64,
    history: History,
    local: LocalLog,
    /// The latest undo/redo batch handed out, until it is applied.
    built: Option<(EntityId, Intent)>,
    derived: Option<Derived>,
    revision: u32,
    graph: Box<CompiledGraph>,
    diagnostics: Vec<CompileDiagnostic>,
}

fn message(err: impl Display) -> String {
    err.to_string()
}

fn parse_id<T: FromStr<Err: Display>>(name: &str, value: &str) -> Result<T, String> {
    value.parse().map_err(|err| format!("{name}: {err}"))
}

fn parse_json<'a, T: serde::Deserialize<'a>>(name: &str, json: &'a str) -> Result<T, String> {
    serde_json::from_str(json).map_err(|err| format!("{name}: {err}"))
}

impl Engine {
    pub fn new(actor_id: &str) -> Result<Self, String> {
        Ok(Self::with_store(
            CrdtStore::new(),
            parse_id("actorId", actor_id)?,
        ))
    }

    pub fn seeded(
        actor_id: &str,
        server_actor_id: &str,
        master_track_id: &str,
        tempo_event_id: &str,
    ) -> Result<Self, String> {
        let store = CrdtStore::new_seeded(
            parse_id("serverActorId", server_actor_id)?,
            parse_id("masterTrackId", master_track_id)?,
            parse_id("tempoEventId", tempo_event_id)?,
        );
        Ok(Self::with_store(store, parse_id("actorId", actor_id)?))
    }

    fn with_store(store: CrdtStore, actor_id: ActorId) -> Self {
        Self {
            store,
            clock: HlcClock::new(actor_id),
            clock_offset_ms: 0.0,
            history: History::default(),
            local: LocalLog::default(),
            built: None,
            derived: None,
            revision: 0,
            graph: CompiledGraph::new_boxed(),
            diagnostics: Vec::new(),
        }
    }

    fn changed(&mut self) {
        self.derived = None;
        self.revision = self.revision.wrapping_add(1);
    }

    fn derived(&mut self) -> &Derived {
        self.derived
            .get_or_insert_with(|| Derived::new(&self.store))
    }

    // ── Clock ────────────────────────────────────────────────────────────────

    pub fn set_actor_id(&mut self, actor_id: &str) -> Result<(), String> {
        let actor_id = parse_id("actorId", actor_id)?;
        let (wall_ms, counter) = self.clock.last_stamp();
        self.clock = HlcClock::from_last(actor_id, wall_ms, counter);
        Ok(())
    }

    pub fn sync_server_clock(&mut self, server_now_ms: f64, now_ms: f64) {
        let offset = server_now_ms - now_ms;
        if offset.is_finite() {
            self.clock_offset_ms = offset;
        }
    }

    pub fn clock_offset_ms(&self) -> f64 {
        self.clock_offset_ms
    }

    /// Local time corrected to the server clock. Float casts saturate, so NaN becomes `0`.
    fn server_now_ms(&self, now_ms: f64) -> u64 {
        (now_ms + self.clock_offset_ms) as u64
    }

    fn tick(&mut self, now_ms: f64) -> Result<Hlc, String> {
        let now = self.server_now_ms(now_ms);
        self.clock.tick(now).map_err(message)
    }

    pub fn tick_hlc(&mut self, now_ms: f64) -> Result<String, String> {
        self.tick(now_ms).map(|hlc| dto::to_json(&hlc))
    }

    pub fn observe_hlc(&mut self, hlc_json: &str, now_ms: f64) -> Result<bool, String> {
        let hlc: Hlc = parse_json("hlc", hlc_json)?;
        let now = self.server_now_ms(now_ms);
        Ok(self.clock.observe(hlc, now).is_ok())
    }

    // ── Store ────────────────────────────────────────────────────────────────

    pub fn merge_delta(&mut self, delta_json: &str, now_ms: f64) -> Result<u32, String> {
        let delta: Delta = parse_json("delta", delta_json)?;
        let applied = self.store.merge_delta(&delta).map_err(message)?;
        self.local.merge_delta(&delta);
        let now = self.server_now_ms(now_ms);
        for cell in &delta.cells {
            // Authoritative cells always merge; only the clock ignores far-future stamps.
            let _ = self.clock.observe(cell.hlc, now);
        }
        if applied > 0 {
            self.changed();
        }
        Ok(applied)
    }

    fn master_track_id(&self) -> EntityId {
        let key = CellKey::new(
            TableId::SongMeta,
            EntityId::NIL,
            song_meta_field::MASTER_TRACK_ID,
        );
        match self.store.cells.get(&key).map(|entry| &entry.value) {
            Some(CellValue::EntityId(id)) => *id,
            _ => EntityId::NIL,
        }
    }

    pub fn apply_local_batch(&mut self, batch_json: &str) -> Result<(), String> {
        let batch: ChangeBatch = parse_json("batch", batch_json)?;
        // Apply only what the server would accept; actor and clock skew are its own checks.
        validate_batch(
            &batch,
            self.master_track_id(),
            batch.hlc.actor_id,
            batch.hlc.wall_ms,
            batch_json.len(),
        )
        .map_err(message)?;

        if let Some(earlier_hlc) = self.local.hlc_of(batch.batch_id) {
            if earlier_hlc != batch.hlc {
                self.replace_rejected(batch);
            }
            return Ok(());
        }

        validate_entity_completeness(&batch, |table, id| self.store.entity_exists(table, id))
            .map_err(message)?;
        let intent = self
            .built
            .take_if(|(id, _)| *id == batch.batch_id)
            .map_or(Intent::Edit, |(_, intent)| intent);
        // `validate_batch` bounded `wall_ms`, and a stamp never drifts from itself.
        let _ = self.clock.observe(batch.hlc, batch.hlc.wall_ms);
        self.local
            .push(&mut self.store, &mut self.history, batch, intent);
        self.changed();
        Ok(())
    }

    pub fn ack_local_batch(&mut self, batch_id: &str) -> Result<bool, String> {
        Ok(self.local.ack(parse_id("batchId", batch_id)?))
    }

    pub fn discard_local_batch(&mut self, batch_id: &str) -> Result<bool, String> {
        let batch_id = parse_id("batchId", batch_id)?;
        let discarded = self
            .local
            .discard(&mut self.store, &mut self.history, batch_id);
        if discarded {
            self.changed();
        }
        Ok(discarded)
    }

    /// Replaces a batch the server rejected for clock skew with its re-stamped retry. The first
    /// stamp was never accepted, and may be far enough ahead to shadow everyone's later edits.
    fn replace_rejected(&mut self, batch: ChangeBatch) {
        let hlc = batch.hlc;
        self.local
            .replace(&mut self.store, &mut self.history, batch);

        // Leave the bad clock reading behind, but stay ahead of every plausible stamp.
        let horizon = hlc.wall_ms.saturating_add(MAX_CLOCK_DRIFT_MS);
        let (wall_ms, counter) = self
            .store
            .cells
            .values()
            .map(|entry| (entry.hlc.wall_ms, entry.hlc.counter))
            .filter(|&(wall_ms, _)| wall_ms <= horizon)
            .chain([(hlc.wall_ms, hlc.counter)])
            .max()
            .unwrap_or_default();
        self.clock = HlcClock::from_last(self.clock.actor_id(), wall_ms, counter);
        self.changed();
    }

    // ── Undo / redo ──────────────────────────────────────────────────────────

    fn build(
        &mut self,
        direction: Direction,
        new_batch_id: &str,
        now_ms: f64,
    ) -> Result<Option<String>, String> {
        let batch_id = parse_id("newBatchId", new_batch_id)?;
        if !self.history.can(direction, &self.store) {
            return Ok(None);
        }
        let hlc = self.tick(now_ms)?;
        let built = self.history.build(direction, &self.store, batch_id, hlc);
        Ok(built.map(|(batch, intent)| {
            self.built = Some((batch_id, intent));
            dto::to_json(&batch)
        }))
    }

    pub fn build_selective_undo(
        &mut self,
        new_batch_id: &str,
        now_ms: f64,
    ) -> Result<Option<String>, String> {
        self.build(Direction::Undo, new_batch_id, now_ms)
    }

    pub fn build_selective_redo(
        &mut self,
        new_batch_id: &str,
        now_ms: f64,
    ) -> Result<Option<String>, String> {
        self.build(Direction::Redo, new_batch_id, now_ms)
    }

    pub fn can_undo(&self) -> bool {
        self.history.can(Direction::Undo, &self.store)
    }

    pub fn can_redo(&self) -> bool {
        self.history.can(Direction::Redo, &self.store)
    }

    // ── Derived state ────────────────────────────────────────────────────────

    pub fn revision(&self) -> u32 {
        self.revision
    }

    pub fn song_state_json(&mut self) -> String {
        dto::song_state_json(&self.derived().song)
    }

    /// Clamped to the song range. Negative ticks (count-in) extrapolate the first tempo.
    pub fn tick_to_sample(&mut self, tick: f64) -> f64 {
        let tempo = &self.derived().tempo;
        let sample = |map: &TempoMap, tick: f64| {
            let tick = (tick as u64).min(MAX_SONG_TICKS);
            map.tick_to_sample(tick).expect("tick is clamped") as f64
        };
        if tick < 0.0 {
            -sample(&initial_tempo(tempo), (-tick).round())
        } else {
            sample(tempo, tick)
        }
    }

    pub fn sample_to_tick(&mut self, sample: f64) -> f64 {
        let tempo = &self.derived().tempo;
        if sample < 0.0 {
            -(initial_tempo(tempo).sample_to_tick((-sample).round() as u64) as f64)
        } else {
            tempo.sample_to_tick(sample as u64) as f64
        }
    }

    pub fn plan_audio_quantize(&mut self, request_json: &str) -> Result<String, String> {
        let request = parse_json("request", request_json)?;
        let derived = self.derived();
        quantize::plan_json(&derived.song, &derived.tempo, &request)
    }

    // ── MIDI files ───────────────────────────────────────────────────────────

    pub fn plan_midi_import(&mut self, file: &[u8], request_json: &str) -> Result<String, String> {
        let request = parse_json("request", request_json)?;
        let plan = daw_midi::parse(file)
            .and_then(|file| daw_midi::plan_import(&file, &self.derived().song, &request));
        serde_json::to_string(&plan.map_err(message)?).map_err(message)
    }

    pub fn export_midi(&mut self, scope_json: &str) -> Result<Vec<u8>, String> {
        let scope = parse_json("scope", scope_json)?;
        let file = daw_midi::export(&self.derived().song, scope).map_err(message)?;
        Ok(file.bytes)
    }

    // ── Graph ────────────────────────────────────────────────────────────────

    pub fn compile_graph(&mut self, low_latency_track_id: Option<&str>) -> Result<Vec<u8>, String> {
        self.compile_graph_with_groove(low_latency_track_id, None)
    }

    /// `groove_json` is a `GroovePreviewDto`: groove settings that the song does not have yet.
    pub fn compile_graph_with_groove(
        &mut self,
        low_latency_track_id: Option<&str>,
        groove_json: Option<&str>,
    ) -> Result<Vec<u8>, String> {
        let low_latency_armed_track = low_latency_track_id
            .map(|id| parse_id("lowLatencyArmedTrackId", id))
            .transpose()?;
        let preview = parse_preview(groove_json)?;
        let derived = self
            .derived
            .get_or_insert_with(|| Derived::new(&self.store));
        self.diagnostics = preview.with(&mut derived.song, |song| {
            compile_into(
                song,
                CompileOptions {
                    low_latency_armed_track,
                },
                &mut self.graph,
            )
        });
        let mut bytes = vec![0; encoded_size(&self.graph)];
        encode_graph_into(&self.graph, &mut bytes).map_err(message)?;
        Ok(bytes)
    }

    /// The start in its clip and the velocity that the groove gives each note of a track, as
    /// `Record<EntityId, [number, number]>` JSON, or `null` if the track has no groove.
    pub fn grooved_notes_json(
        &mut self,
        track_id: &str,
        groove_json: Option<&str>,
    ) -> Result<String, String> {
        let track_id = parse_id("trackId", track_id)?;
        let preview = parse_preview(groove_json)?;
        let derived = self
            .derived
            .get_or_insert_with(|| Derived::new(&self.store));
        let tempo = &derived.tempo;
        let notes = preview.with(&mut derived.song, |song| {
            grooved_notes(song, track_id, tempo)
        });
        let by_id = notes.map(|notes| -> BTreeMap<EntityId, (u32, u8)> {
            notes
                .into_iter()
                .map(|(id, note)| (id, (note.start_tick, note.velocity)))
                .collect()
        });
        Ok(dto::to_json(&by_id))
    }

    pub fn track_slots_json(&self) -> String {
        let slots: BTreeMap<EntityId, usize> = self
            .graph
            .tracks()
            .iter()
            .enumerate()
            .map(|(slot, track)| (track.track_id, slot))
            .collect();
        dto::to_json(&slots)
    }

    pub fn diagnostics_json(&self) -> String {
        dto::diagnostics_json(&self.diagnostics)
    }
}

fn initial_tempo(tempo: &TempoMap) -> TempoMap {
    TempoMap::constant(tempo.segments()[0].bpm_milli)
}

#[cfg(test)]
mod tests {
    //! Randomised rollback check against a store that never saw the discarded batches.

    use super::*;
    use crate::local_log::MAX_UNCONFIRMED_BATCHES;
    use daw_crdt::{CellEntry, compute_asset_hash};
    use daw_model::{AssetHash, AudioAsset, AudioCodec, FiniteF32};
    use std::collections::BTreeSet;

    const NOW: f64 = 1_700_000_000_000.0;

    fn id(kind: u8, n: u64) -> EntityId {
        let mut bytes = [kind; 16];
        bytes[8..].copy_from_slice(&n.to_be_bytes());
        EntityId::from_bytes(bytes)
    }

    fn actor(n: u8) -> ActorId {
        ActorId::from_bytes([n; 16])
    }

    struct Rng(u64);

    impl Rng {
        fn below(&mut self, n: u64) -> u64 {
            self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            (z ^ (z >> 31)) % n
        }
    }

    enum Event {
        Local(ChangeBatch),
        Remote(Delta),
    }

    /// The store after every event except the discarded batches.
    fn reference(events: &[Event], discarded: &BTreeSet<EntityId>) -> CrdtStore {
        let mut store = CrdtStore::new_seeded(actor(3), id(1, 0), id(2, 0));
        for event in events {
            match event {
                Event::Local(b) if discarded.contains(&b.batch_id) => {}
                Event::Local(b) => {
                    store.apply_batch(b).unwrap();
                }
                Event::Remote(d) => {
                    store.merge_delta(d).unwrap();
                }
            }
        }
        store
    }

    fn random_write(rng: &mut Rng) -> (CellKey, CellValue) {
        let value = CellValue::FiniteF32(FiniteF32::new(rng.below(4) as f32).unwrap());
        match rng.below(3) {
            0 => (CellKey::new(TableId::Track, id(1, 0), 4), value),
            1 => (CellKey::new(TableId::PluginParam, id(4, 0), 1), value),
            _ => (
                CellKey::new(TableId::PluginParam, id(4, 0), 2),
                if rng.below(3) == 0 {
                    CellValue::Unset
                } else {
                    value
                },
            ),
        }
    }

    /// One of two assets, with random peaks so that merges matter.
    fn random_asset(rng: &mut Rng) -> AudioAsset {
        let mut asset = AudioAsset {
            hash: AssetHash::ZERO,
            sample_rate_hz: 48_000,
            channels: 1,
            total_samples: 100 + rng.below(2),
            chunk_hashes: vec![AssetHash::from_bytes([1; 32])],
            peaks_hash: AssetHash::from_bytes([rng.below(9) as u8 + 1; 32]),
            codec: AudioCodec::PcmF32Le,
        };
        asset.hash = compute_asset_hash(&asset);
        asset
    }

    fn run(seed: u64) -> usize {
        let mut rng = Rng(seed);
        let text = |v: &dyn Display| v.to_string();
        let mut engine = Engine::seeded(
            &text(&actor(9)),
            &text(&actor(3)),
            &text(&id(1, 0)),
            &text(&id(2, 0)),
        )
        .unwrap();
        let mut events: Vec<Event> = Vec::new();
        let mut unconfirmed: Vec<EntityId> = Vec::new();
        let mut discarded = BTreeSet::new();

        for step in 1..60u64 {
            let now = NOW + (step * 10) as f64;
            let batch_id = id(5, step);
            match rng.below(10) {
                0..=2 => {
                    let mut writes = BTreeMap::new();
                    for _ in 0..=rng.below(3) {
                        let (key, value) = random_write(&mut rng);
                        writes.insert(key, value);
                    }
                    let assets = if rng.below(3) == 0 {
                        vec![random_asset(&mut rng)]
                    } else {
                        vec![]
                    };
                    let batch = ChangeBatch {
                        group_id: None,
                        batch_id,
                        hlc: engine.tick(now).unwrap(),
                        label: "Edit".into(),
                        assets,
                        writes: writes.into_iter().collect(),
                    };
                    engine.apply_local_batch(&dto::to_json(&batch)).unwrap();
                    events.push(Event::Local(batch));
                    unconfirmed.push(batch_id);
                }
                3 | 4 => {
                    let direction = [Direction::Undo, Direction::Redo][rng.below(2) as usize];
                    if let Some(json) = engine.build(direction, &text(&batch_id), now).unwrap() {
                        engine.apply_local_batch(&json).unwrap();
                        events.push(Event::Local(serde_json::from_str(&json).unwrap()));
                        unconfirmed.push(batch_id);
                    }
                }
                5 | 6 => {
                    // Remote writes land above and below the unconfirmed local ones.
                    let wall_ms = (now as u64) - 200 + rng.below(250);
                    let (key, value) = random_write(&mut rng);
                    let hlc = Hlc::new(wall_ms, step as u16, actor(7));
                    let delta = Delta {
                        from_seq: 0,
                        to_seq: step,
                        has_more: false,
                        assets: vec![random_asset(&mut rng)],
                        cells: vec![CellEntry { key, value, hlc }],
                    };
                    engine.merge_delta(&dto::to_json(&delta), now).unwrap();
                    events.push(Event::Remote(delta));
                }
                7 if !unconfirmed.is_empty() => {
                    let at = rng.below(unconfirmed.len() as u64) as usize;
                    let acked = text(&unconfirmed.remove(at));
                    assert!(engine.ack_local_batch(&acked).unwrap());
                    assert!(!engine.ack_local_batch(&acked).unwrap());
                    assert!(!engine.discard_local_batch(&acked).unwrap());
                }
                8 if !unconfirmed.is_empty() => {
                    // Clock-skew retry: same batch, new stamp.
                    let at = rng.below(unconfirmed.len() as u64) as usize;
                    let hlc = Hlc::new(now as u64 - rng.below(100), 900, actor(9));
                    for event in &mut events {
                        if let Event::Local(b) = event
                            && b.batch_id == unconfirmed[at]
                        {
                            b.hlc = Hlc {
                                counter: 900 + step as u16,
                                ..hlc
                            };
                            engine.apply_local_batch(&dto::to_json(b)).unwrap();
                        }
                    }
                }
                9 if !unconfirmed.is_empty() => {
                    let at = rng.below(unconfirmed.len() as u64) as usize;
                    let rejected = unconfirmed.remove(at);
                    let revision = engine.revision();
                    assert!(engine.discard_local_batch(&text(&rejected)).unwrap());
                    assert!(!engine.discard_local_batch(&text(&rejected)).unwrap());
                    assert_eq!(engine.revision(), revision + 1);
                    discarded.insert(rejected);
                }
                _ => {}
            }
            let expected = reference(&events, &discarded);
            assert_eq!(engine.store, expected, "seed {seed}, step {step}");
        }
        discarded.len()
    }

    #[test]
    fn discarding_matches_a_store_that_never_saw_the_batch() {
        let discarded: usize = (0..500).map(run).sum();
        assert!(discarded > 500, "only {discarded} discards exercised");
    }

    #[test]
    fn the_oldest_batch_settles_once_the_log_is_full() {
        let text = |v: &dyn Display| v.to_string();
        let mut engine = Engine::seeded(
            &text(&actor(9)),
            &text(&actor(3)),
            &text(&id(1, 0)),
            &text(&id(2, 0)),
        )
        .unwrap();
        for n in 0..=MAX_UNCONFIRMED_BATCHES as u64 {
            let batch = ChangeBatch {
                group_id: None,
                batch_id: id(5, n),
                hlc: engine.tick(NOW).unwrap(),
                label: String::new(),
                assets: vec![],
                writes: vec![random_write(&mut Rng(n))],
            };
            engine.apply_local_batch(&dto::to_json(&batch)).unwrap();
        }
        assert!(!engine.discard_local_batch(&text(&id(5, 0))).unwrap());
        assert!(engine.discard_local_batch(&text(&id(5, 1))).unwrap());
    }
}
