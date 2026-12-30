//! Comprehensive unit, invariant, golden validation vector, and DST tests for `daw-crdt`.

use daw_crdt::dst::{SimReport, run_seed};
use daw_crdt::{
    AssetMergeError, BatchValidationError, CLIP_KIND_AUDIO_TAG, CLIP_KIND_MIDI_TAG, CellEntry,
    CellKey, CellValue, ChangeBatch, ClockError, CrdtStore, Delta, Hlc, HlcClock,
    MAX_ASSETS_PER_BATCH, MAX_BATCH_JSON_BYTES, MAX_CLOCK_DRIFT_MS, MAX_SAFE_JS_INT,
    MAX_WRITES_PER_BATCH, MaterializeDiagnostic, SyncErrorCode, TableId, automation_field,
    clip_field, compute_asset_hash, groove_field, marker_field, materialize, merge_asset,
    merge_cell, note_field, plugin_field, route_field, song_meta_field, tempo_event_field,
    track_field, validate_batch, validate_batch_json, validate_entity_completeness,
};
use daw_model::limits::{
    CANONICAL_SAMPLE_RATE_HZ, MASTER_DEFAULT_COLOR_RGB, MAX_NAME_BYTES, MAX_STRING_BYTES,
};
use daw_model::{
    ActorId, AssetHash, AudioAsset, AudioCodec, AutomationCurve, AutomationTarget, EntityId,
    FiniteF32, GrooveMode, GrooveStep, Note, Rank, TimelinePos, TrackKind, validate_song,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::str::FromStr;

fn eid(s: &str) -> EntityId {
    EntityId::from_str(s).unwrap()
}

fn aid(s: &str) -> ActorId {
    ActorId::from_str(s).unwrap()
}

fn make_valid_asset(seed_byte: u8, peaks_byte: u8, codec: AudioCodec) -> AudioAsset {
    let chunk_hashes = vec![AssetHash::from_bytes([seed_byte; 32])];
    let mut asset = AudioAsset {
        hash: AssetHash::ZERO,
        sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
        channels: 2,
        total_samples: 48_000,
        chunk_hashes,
        peaks_hash: AssetHash::from_bytes([peaks_byte; 32]),
        codec,
    };
    asset.hash = compute_asset_hash(&asset);
    asset
}

// ============================================================================
// 1. HLC Tests (ADR 0002 §2.2)
// ============================================================================

#[test]
fn hlc_lexicographic_ordering_matches_unsigned_bytes() {
    let low_actor = ActorId::from_bytes([0x7F; 16]);
    let high_actor = ActorId::from_bytes([0x80; 16]);
    let a = Hlc::new(1000, 0, low_actor);
    let b = Hlc::new(1000, 0, high_actor);
    let c = Hlc::new(1000, 1, low_actor);
    let d = Hlc::new(1001, 0, low_actor);
    assert!(a < b);
    assert!(b < c);
    assert!(c < d);
}

#[test]
fn hlc_observe_never_increments_counter_on_70k_cell_catchup() {
    let local_actor = aid("01900000-0000-7000-8000-000000000001");
    let remote_actor = aid("01900000-0000-7000-8000-000000000002");
    let mut clock = HlcClock::new(local_actor);
    let now_ms = 1_735_468_800_000u64;

    // Catch up on 70,000 cells all stamped at the exact same millisecond (now_ms + 500).
    for i in 0..70_000u32 {
        let remote = Hlc::new(now_ms + 500, (i % 5) as u16, remote_actor);
        clock
            .observe(remote, now_ms)
            .expect("observe must not overflow");
    }
    assert_eq!(clock.last_wall_ms(), now_ms + 500);
    assert_eq!(clock.last_counter(), 4);

    // Subsequent tick must be strictly greater than all observed timestamps.
    let next = clock.tick(now_ms).unwrap();
    assert_eq!(next.wall_ms, now_ms + 500);
    assert_eq!(next.counter, 5);
    assert!(next > Hlc::new(now_ms + 500, 4, remote_actor));
}

#[test]
fn hlc_four_way_kulkarni_causality_and_overflow_and_drift() {
    let local = aid("01900000-0000-7000-8000-000000000001");
    let remote_hi = aid("ffffffff-ffff-ffff-ffff-ffffffffffff");

    // Case 1: physical clock advances past max(l.wall, r.wall)
    let mut c = HlcClock::from_last(local, 1_000, 5);
    let r = Hlc::new(1_050, 9, remote_hi);
    c.observe(r, 1_000).unwrap();
    let t = c.tick(2_000).unwrap();
    assert_eq!(t, Hlc::new(2_000, 0, local));
    assert!(t > r);

    // Case 2: now <= l.wall == r.wall
    let mut c = HlcClock::from_last(local, 1_000, 5);
    let r = Hlc::new(1_000, 9, remote_hi);
    c.observe(r, 1_000).unwrap();
    let t = c.tick(1_000).unwrap();
    assert_eq!(t, Hlc::new(1_000, 10, local));
    assert!(t > r);

    // Case 3: now <= l.wall and l.wall > r.wall
    let mut c = HlcClock::from_last(local, 1_100, 3);
    let r = Hlc::new(1_000, 99, remote_hi);
    c.observe(r, 1_000).unwrap();
    let t = c.tick(1_000).unwrap();
    assert_eq!(t, Hlc::new(1_100, 4, local));
    assert!(t > r);

    // Case 4: now <= r.wall and r.wall > l.wall
    let mut c = HlcClock::from_last(local, 1_000, 99);
    let r = Hlc::new(1_100, 2, remote_hi);
    c.observe(r, 1_000).unwrap();
    let t = c.tick(1_000).unwrap();
    assert_eq!(t, Hlc::new(1_100, 3, local));
    assert!(t > r);

    // CounterOverflow on u16::MAX
    let mut c = HlcClock::from_last(local, 5_000, u16::MAX);
    assert_eq!(c.tick(5_000), Err(ClockError::CounterOverflow));
    // Advancing physical clock resets counter to 0 cleanly
    assert_eq!(c.tick(5_001), Ok(Hlc::new(5_001, 0, local)));

    // Drift boundary
    let mut c = HlcClock::new(local);
    assert_eq!(
        c.observe(Hlc::new(1_000 + MAX_CLOCK_DRIFT_MS, 0, remote_hi), 1_000),
        Ok(())
    );
    assert_eq!(
        c.observe(
            Hlc::new(1_000 + MAX_CLOCK_DRIFT_MS + 1, 0, remote_hi),
            1_000
        ),
        Err(ClockError::ClockSkewExceeded {
            remote_wall_ms: 1_000 + MAX_CLOCK_DRIFT_MS + 1,
            local_now_ms: 1_000,
            max_drift_ms: MAX_CLOCK_DRIFT_MS,
        })
    );

    // MAX_SAFE_JS_INT guard
    assert_eq!(
        c.tick(MAX_SAFE_JS_INT + 1),
        Err(ClockError::WallTimeOutOfRange {
            wall_ms: MAX_SAFE_JS_INT + 1
        })
    );
}

// ============================================================================
// 2. BLAKE3 AudioAsset Semilattice Tests (ADR 0002 §2.1)
// ============================================================================

#[test]
fn asset_hash_exact_preimage_and_commutative_peaks_merge() {
    let a_low = make_valid_asset(0x11, 0x10, AudioCodec::PcmF32Le);
    let a_high = make_valid_asset(0x11, 0xF0, AudioCodec::PcmF32Le);
    assert_eq!(
        a_low.hash, a_high.hash,
        "peaks_hash must be excluded from AssetHash"
    );

    // Verify exact BLAKE3 preimage independently.
    let mut h = blake3::Hasher::new();
    h.update(b"daw-asset-v1");
    h.update(&48_000u32.to_le_bytes());
    h.update(&[2u8]);
    h.update(&48_000u64.to_le_bytes());
    h.update(&[1u8]); // AudioCodec::PcmF32Le = 1
    h.update(&1u32.to_le_bytes());
    h.update(&[0x11u8; 32]);
    assert_eq!(a_low.hash, AssetHash::from_bytes(*h.finalize().as_bytes()));

    // Commutative merge both orders -> identical max(peaks_hash).
    let mut m1 = a_low.clone();
    assert_eq!(merge_asset(&mut m1, a_high.clone()), Ok(true));
    assert_eq!(m1.peaks_hash, a_high.peaks_hash);
    assert_eq!(merge_asset(&mut m1, a_low.clone()), Ok(false));

    let mut m2 = a_high.clone();
    assert_eq!(merge_asset(&mut m2, a_low.clone()), Ok(false));
    assert_eq!(m1, m2);

    // Tampered hash rejected.
    let mut bad = a_low.clone();
    bad.channels = 1;
    assert!(matches!(
        merge_asset(&mut m1, bad),
        Err(AssetMergeError::HashMismatch { .. })
    ));

    // Different key rejected.
    let other = make_valid_asset(0x22, 0xFF, AudioCodec::Flac);
    assert!(matches!(
        merge_asset(&mut m1, other),
        Err(AssetMergeError::KeyMismatch { .. })
    ));
}

// ============================================================================
// 3. Seeded Store, Materialization & Unified Selective Undo (ADR 0002 §2.3, §2.6)
// ============================================================================

#[test]
fn seeded_store_materializes_valid_song_and_client_overrides_defaults() {
    let server_actor = aid("ffffffff-ffff-ffff-ffff-ffffffffffff");
    let client_actor = aid("00000000-0000-0000-0000-000000000001");
    let master_id = eid("01900000-0000-7000-8000-000000000001");
    let tempo_id = eid("01900000-0000-7000-8000-000000000002");

    let mut store = CrdtStore::new_seeded(server_actor, master_id, tempo_id);
    let (song, diags) = materialize(&store);
    assert!(diags.is_empty());
    assert_eq!(validate_song(&song), Ok(()));
    assert_eq!(song.meta.master_track_id, master_id);
    assert_eq!(song.tracks[&master_id].color_rgb, MASTER_DEFAULT_COLOR_RGB);
    assert_eq!(song.tracks[&master_id].kind, TrackKind::Master);

    // Client with smaller actor_id and wall_ms=1 immediately overrides seed at Hlc(0, 0, server).
    let batch = ChangeBatch {
        group_id: None,
        batch_id: eid("01900000-0000-7000-8000-000000000010"),
        hlc: Hlc::new(1, 0, client_actor),
        label: "Rename song".to_string(),
        assets: Vec::new(),
        writes: vec![(
            CellKey::new(TableId::SongMeta, EntityId::NIL, song_meta_field::TITLE),
            CellValue::Str("Midnight Session".to_string()),
        )],
    };
    let res = store.apply_batch(&batch).unwrap();
    assert_eq!(res.applied_count, 1);
    let (song2, _) = materialize(&store);
    assert_eq!(song2.meta.title, "Midnight Session");
}

#[test]
fn materialize_emits_incomplete_entity_and_missing_asset_and_omits_unset_params() {
    let server_actor = aid("01900000-0000-7000-8000-00000000000a");
    let master_id = eid("01900000-0000-7000-8000-000000000001");
    let tempo_id = eid("01900000-0000-7000-8000-000000000002");
    let partial_track = eid("01900000-0000-7000-8000-000000000003");
    let clip_id = eid("01900000-0000-7000-8000-000000000004");
    let plugin_id = eid("01900000-0000-7000-8000-000000000005");
    let missing_hash = AssetHash::from_bytes([0xAB; 32]);
    let hlc = Hlc::new(10_000, 0, server_actor);

    let mut store = CrdtStore::new_seeded(server_actor, master_id, tempo_id);
    // Partial track (only NAME written) -> IncompleteEntity
    store.apply_cell(CellEntry {
        key: CellKey::new(TableId::Track, partial_track, track_field::NAME),
        value: CellValue::Str("Partial".to_string()),
        hlc,
    });
    // Complete clip referencing unhydrated asset -> retained + MissingAsset diagnostic
    let clip_writes = vec![
        (clip_field::TRACK_ID, CellValue::EntityId(master_id)),
        (clip_field::NAME, CellValue::Str("Take 1".to_string())),
        (
            clip_field::START,
            CellValue::TimelinePos(TimelinePos::Ticks(0)),
        ),
        (clip_field::MUTE, CellValue::Bool(false)),
        (
            clip_field::KIND_TAG,
            CellValue::EnumTag(CLIP_KIND_AUDIO_TAG),
        ),
        (clip_field::ASSET_HASH, CellValue::AssetHash(missing_hash)),
        (clip_field::ASSET_OFFSET_SAMPLES, CellValue::U64(0)),
        (clip_field::LENGTH_SAMPLES, CellValue::U64(48_000)),
        (clip_field::GAIN_DB, CellValue::FiniteF32(FiniteF32::ZERO)),
        (clip_field::FADE_IN_SAMPLES, CellValue::U32(0)),
        (clip_field::FADE_OUT_SAMPLES, CellValue::U32(0)),
        (clip_field::DELETED, CellValue::Bool(false)),
    ];
    for (fid, val) in clip_writes {
        store.apply_cell(CellEntry {
            key: CellKey::new(TableId::Clip, clip_id, fid),
            value: val,
            hlc,
        });
    }
    // PluginParam: param 0 set, param 1 Unset
    store.apply_cell(CellEntry {
        key: CellKey::new(TableId::PluginParam, plugin_id, 0),
        value: CellValue::FiniteF32(FiniteF32::new(2.5).unwrap()),
        hlc,
    });
    store.apply_cell(CellEntry {
        key: CellKey::new(TableId::PluginParam, plugin_id, 1),
        value: CellValue::Unset,
        hlc,
    });

    let (song, diags) = materialize(&store);
    assert!(!song.tracks.contains_key(&partial_track));
    assert!(song.clips.contains_key(&clip_id));
    assert!(diags.contains(&MaterializeDiagnostic::IncompleteEntity(partial_track)));
    assert!(diags.contains(&MaterializeDiagnostic::MissingAsset(clip_id, missing_hash)));
    assert_eq!(song.plugin_params.len(), 1);
    assert_eq!(
        song.plugin_params[&(plugin_id, 0)],
        FiniteF32::new(2.5).unwrap()
    );
    assert!(!song.plugin_params.contains_key(&(plugin_id, 1)));
}

#[test]
fn unified_selective_undo_and_server_revert_create_undo_redo_and_conflicts() {
    let server_actor = aid("00000000-0000-0000-0000-000000000001"); // deliberately < client actors!
    let alice = aid("01900000-0000-7000-8000-0000000000aa");
    let bob = aid("01900000-0000-7000-8000-0000000000bb");
    let master_id = eid("01900000-0000-7000-8000-000000000001");
    let tempo_id = eid("01900000-0000-7000-8000-000000000002");
    let track_id = eid("01900000-0000-7000-8000-000000000010");
    let plugin_id = eid("01900000-0000-7000-8000-000000000020");

    let mut store = CrdtStore::new_seeded(server_actor, master_id, tempo_id);
    let mut alice_clock = HlcClock::new(alice);
    let mut bob_clock = HlcClock::new(bob);
    let mut server_clock = HlcClock::new(server_actor);
    let asset = make_valid_asset(0x42, 0x10, AudioCodec::PcmF32Le);

    // 1. Alice creates a Track, a PluginParam, edits SongMeta.title, and adds an AudioAsset.
    let create_batch = ChangeBatch {
        group_id: None,
        batch_id: eid("01900000-0000-7000-8000-000000000100"),
        hlc: alice_clock.tick(10_000).unwrap(),
        label: "Create vocals track".to_string(),
        assets: vec![asset.clone()],
        writes: vec![
            (
                CellKey::new(TableId::SongMeta, EntityId::NIL, song_meta_field::TITLE),
                CellValue::Str("Alice Title".to_string()),
            ),
            (
                CellKey::new(TableId::Track, track_id, track_field::NAME),
                CellValue::Str("Vocals".to_string()),
            ),
            (
                CellKey::new(TableId::Track, track_id, track_field::KIND),
                CellValue::EnumTag(TrackKind::Audio as u8),
            ),
            (
                CellKey::new(TableId::Track, track_id, track_field::RANK),
                CellValue::Rank(Rank::first()),
            ),
            (
                CellKey::new(TableId::Track, track_id, track_field::COLOR_RGB),
                CellValue::U32(0x112233),
            ),
            (
                CellKey::new(TableId::Track, track_id, track_field::GAIN_DB),
                CellValue::FiniteF32(FiniteF32::new(-3.0).unwrap()),
            ),
            (
                CellKey::new(TableId::Track, track_id, track_field::PAN),
                CellValue::FiniteF32(FiniteF32::ZERO),
            ),
            (
                CellKey::new(TableId::Track, track_id, track_field::MUTE),
                CellValue::Bool(false),
            ),
            (
                CellKey::new(TableId::Track, track_id, track_field::SOLO),
                CellValue::Bool(false),
            ),
            (
                CellKey::new(TableId::Track, track_id, track_field::OUTPUT_TRACK_ID),
                CellValue::OptEntityId(Some(master_id)),
            ),
            (
                CellKey::new(TableId::Track, track_id, track_field::DELETED),
                CellValue::Bool(false),
            ),
            (
                CellKey::new(TableId::PluginParam, plugin_id, 7),
                CellValue::FiniteF32(FiniteF32::new(6.0).unwrap()),
            ),
        ],
    };
    let create_res = store.apply_batch(&create_batch).unwrap();

    // 2. Bob concurrently overwrites SongMeta.title -> Alice's undo MUST NOT clobber Bob!
    let bob_batch = ChangeBatch {
        group_id: None,
        batch_id: eid("01900000-0000-7000-8000-000000000101"),
        hlc: bob_clock.tick(10_500).unwrap(),
        label: "Bob renames song".to_string(),
        assets: Vec::new(),
        writes: vec![(
            CellKey::new(TableId::SongMeta, EntityId::NIL, song_meta_field::TITLE),
            CellValue::Str("Bob Title".to_string()),
        )],
    };
    store.apply_batch(&bob_batch).unwrap();

    // 3. Mode 2 Server Revert of Alice's create batch (even with server_actor < alice!).
    let revert = store
        .build_revert_batch(
            &create_res.undo_record,
            eid("01900000-0000-7000-8000-000000000102"),
            &mut server_clock,
            10_000, // even if server wall clock == target wall clock, counter advances!
            None,
        )
        .unwrap();
    assert!(revert.batch.hlc > create_batch.hlc);
    assert_eq!(revert.skipped_conflicts, 1); // Bob's SongMeta.title skipped!
    assert_eq!(revert.batch.writes.len(), 2); // ONLY Track.Deleted=true and PluginParam=Unset!
    assert!(revert.batch.writes.contains(&(
        CellKey::new(TableId::Track, track_id, track_field::DELETED),
        CellValue::Bool(true)
    )));
    assert!(revert.batch.writes.contains(&(
        CellKey::new(TableId::PluginParam, plugin_id, 7),
        CellValue::Unset
    )));

    let revert_res = store.apply_batch(&revert.batch).unwrap();
    let (song_after_revert, diags) = materialize(&store);
    assert!(diags.is_empty());
    assert_eq!(song_after_revert.meta.title, "Bob Title"); // preserved!
    assert!(song_after_revert.tracks[&track_id].deleted); // tombstoned!
    assert!(
        !song_after_revert
            .plugin_params
            .contains_key(&(plugin_id, 7))
    ); // omitted!
    assert!(song_after_revert.audio_assets.contains_key(&asset.hash)); // G-Set preserved!

    // 4. Redo via Mode 1 local selective undo of the revert batch -> resurrects COMPLETE track & param!
    let redo = store.build_selective_undo(
        &revert_res.undo_record,
        eid("01900000-0000-7000-8000-000000000103"),
        alice_clock.tick(11_000).unwrap(),
        None,
    );
    assert_eq!(redo.skipped_conflicts, 0);
    store.apply_batch(&redo.batch).unwrap();
    let (song_after_redo, diags_redo) = materialize(&store);
    assert!(diags_redo.is_empty());
    let resurrected = &song_after_redo.tracks[&track_id];
    assert!(!resurrected.deleted);
    assert_eq!(resurrected.name, "Vocals");
    assert_eq!(resurrected.color_rgb, 0x112233);
    assert_eq!(resurrected.gain_db, FiniteF32::new(-3.0).unwrap());
    assert_eq!(
        song_after_redo.plugin_params[&(plugin_id, 7)],
        FiniteF32::new(6.0).unwrap()
    );
}

#[test]
fn notes_undo_to_a_tombstone_and_redo() {
    let actor = aid("01900000-0000-7000-8000-0000000000aa");
    let other = aid("01900000-0000-7000-8000-0000000000bb");
    let clip_id = eid("01900000-0000-7000-8000-000000000020");
    let id = |n: u8| EntityId::from_bytes([n; 16]);
    let key = |n: u8| CellKey::new(TableId::Note, id(n), note_field::NOTE);
    let note = Note {
        clip_id,
        start_tick: 0,
        length_ticks: 480,
        pitch: 60,
        velocity: 100,
        deleted: false,
    };
    let batch = |n: u8, hlc: Hlc, writes| ChangeBatch {
        group_id: None,
        batch_id: id(0x80 + n),
        hlc,
        label: "Take".to_string(),
        assets: Vec::new(),
        writes,
    };
    let mut store = CrdtStore::new();
    let take = store
        .apply_batch(&batch(
            1,
            Hlc::new(1, 0, actor),
            vec![
                (key(1), CellValue::Note(note)),
                (key(2), CellValue::Note(note)),
            ],
        ))
        .unwrap();
    // Someone else moves the second note; undoing the take must not take it away from them.
    let moved = Note { pitch: 62, ..note };
    store
        .apply_batch(&batch(
            2,
            Hlc::new(2, 0, other),
            vec![(key(2), CellValue::Note(moved))],
        ))
        .unwrap();

    let undo = store.build_selective_undo(&take.undo_record, id(0x90), Hlc::new(3, 0, actor), None);
    assert_eq!(undo.skipped_conflicts, 1);
    let undone = store.apply_batch(&undo.batch).unwrap();
    let (song, diagnostics) = materialize(&store);
    assert!(song.notes[&id(1)].deleted);
    assert_eq!(song.notes[&id(2)], moved);
    assert_eq!(
        diagnostics,
        vec![MaterializeDiagnostic::IncompleteEntity(EntityId::NIL)]
    );

    let redo =
        store.build_selective_undo(&undone.undo_record, id(0x91), Hlc::new(4, 0, actor), None);
    store.apply_batch(&redo.batch).unwrap();
    assert_eq!(materialize(&store).0.notes[&id(1)], note);
}

#[test]
fn clip_completeness_depends_on_its_kind() {
    let clip_id = eid("01900000-0000-7000-8000-000000000020");
    let batch = |tag: Option<u8>, fields: &[u32]| ChangeBatch {
        group_id: None,
        batch_id: clip_id,
        hlc: Hlc::new(1, 0, aid("01900000-0000-7000-8000-0000000000aa")),
        label: String::new(),
        assets: Vec::new(),
        writes: fields
            .iter()
            .filter(|&&f| tag.is_some() || f != clip_field::KIND_TAG)
            .map(|&f| {
                let value = match (f, tag) {
                    (clip_field::KIND_TAG, Some(tag)) => CellValue::EnumTag(tag),
                    _ => CellValue::Bool(false),
                };
                (CellKey::new(TableId::Clip, clip_id, f), value)
            })
            .collect(),
    };
    let check = |b: &ChangeBatch| validate_entity_completeness(b, |_, _| false).is_ok();
    let midi = [0, 1, 2, 3, 4, 11, 12, 13];
    let audio = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    assert!(check(&batch(Some(CLIP_KIND_MIDI_TAG), &midi)));
    assert!(check(&batch(Some(CLIP_KIND_AUDIO_TAG), &audio)));
    // The right number of fields, but of the wrong kind.
    assert!(!check(&batch(Some(CLIP_KIND_AUDIO_TAG), &midi)));
    assert!(!check(&batch(Some(CLIP_KIND_MIDI_TAG), &audio)));
    assert!(!check(&batch(None, &audio)));
}

#[test]
fn merge_cell_and_delta_are_commutative_and_idempotent() {
    let a1 = aid("01900000-0000-7000-8000-000000000001");
    let a2 = aid("01900000-0000-7000-8000-000000000002");
    let k = CellKey::new(TableId::SongMeta, EntityId::NIL, song_meta_field::TITLE);
    let e1 = CellEntry {
        key: k,
        value: CellValue::Str("One".into()),
        hlc: Hlc::new(100, 0, a1),
    };
    let e2 = CellEntry {
        key: k,
        value: CellValue::Str("Two".into()),
        hlc: Hlc::new(100, 0, a2),
    };

    let mut x = e1.clone();
    assert!(merge_cell(&mut x, e2.clone()));
    assert!(!merge_cell(&mut x, e2.clone())); // idempotent
    assert!(!merge_cell(&mut x, e1.clone())); // older loses

    let mut y = e2.clone();
    assert!(!merge_cell(&mut y, e1.clone()));
    assert_eq!(x, y);

    let d1 = Delta {
        from_seq: 0,
        to_seq: 1,
        has_more: false,
        assets: vec![make_valid_asset(0x55, 0x10, AudioCodec::PcmF32Le)],
        cells: vec![e1],
    };
    let d2 = Delta {
        from_seq: 1,
        to_seq: 2,
        has_more: false,
        assets: vec![make_valid_asset(0x55, 0xEE, AudioCodec::PcmF32Le)],
        cells: vec![e2],
    };
    let mut s1 = CrdtStore::new();
    s1.merge_delta(&d1).unwrap();
    s1.merge_delta(&d2).unwrap();
    let mut s2 = CrdtStore::new();
    s2.merge_delta(&d2).unwrap();
    s2.merge_delta(&d1).unwrap();
    assert_eq!(s1.canonical_bytes(), s2.canonical_bytes());
}

#[test]
fn validate_entity_completeness_detects_partial_new_entity() {
    let master_id = eid("01900000-0000-7000-8000-000000000001");
    let actor = aid("01900000-0000-7000-8000-0000000000aa");
    let new_track = eid("01900000-0000-7000-8000-000000000099");
    let store = CrdtStore::new_seeded(
        actor,
        master_id,
        eid("01900000-0000-7000-8000-000000000002"),
    );

    let partial = ChangeBatch {
        group_id: None,
        batch_id: eid("01900000-0000-7000-8000-000000000098"),
        hlc: Hlc::new(1000, 0, actor),
        label: "Partial track".to_string(),
        assets: Vec::new(),
        writes: vec![(
            CellKey::new(TableId::Track, new_track, track_field::NAME),
            CellValue::Str("Oops".to_string()),
        )],
    };
    validate_batch(&partial, master_id, actor, 1000, 200).unwrap();
    assert_eq!(
        validate_entity_completeness(&partial, |t, id| store.entity_exists(t, id)),
        Err(BatchValidationError::IncompleteNewEntity {
            table: TableId::Track,
            entity_id: new_track,
            written: 1,
            required: track_field::COUNT,
        })
    );
}

#[test]
fn a_tempo_curve_is_optional_and_undoes_to_a_step() {
    let actor = aid("01900000-0000-7000-8000-0000000000aa");
    let master_id = eid("01900000-0000-7000-8000-000000000001");
    let id = |n: u8| EntityId::from_bytes([n; 16]);
    let key = |field| CellKey::new(TableId::TempoEvent, id(1), field);
    let curve = |c: AutomationCurve| (key(tempo_event_field::CURVE), CellValue::EnumTag(c as u8));
    let batch = |n: u8, writes| ChangeBatch {
        group_id: None,
        batch_id: id(0x80 + n),
        hlc: Hlc::new(u64::from(n), 0, actor),
        label: "Tempo".to_string(),
        assets: Vec::new(),
        writes,
    };
    let fields = vec![
        (key(tempo_event_field::TICK), CellValue::U64(960)),
        (key(tempo_event_field::BPM_MILLI), CellValue::U32(90_000)),
        (key(tempo_event_field::DELETED), CellValue::Bool(false)),
    ];
    let check = |writes| {
        let batch = batch(1, writes);
        validate_batch(&batch, master_id, actor, 1, 200)?;
        validate_entity_completeness(&batch, |_, _| false)
    };
    check(fields.clone()).unwrap();
    check([fields.clone(), vec![curve(AutomationCurve::Smooth)]].concat()).unwrap();
    // It does not stand in for a field that is missing.
    check(vec![
        fields[0].clone(),
        fields[2].clone(),
        curve(AutomationCurve::Linear),
    ])
    .unwrap_err();
    check(vec![(key(tempo_event_field::CURVE), CellValue::EnumTag(5))]).unwrap_err();

    let mut store = CrdtStore::new();
    let now = |store: &CrdtStore| materialize(store).0.tempo_events[&id(1)].curve;
    store.apply_batch(&batch(1, fields)).unwrap();
    assert_eq!(now(&store), AutomationCurve::Step);
    let ramp = batch(2, vec![curve(AutomationCurve::Exponential)]);
    let ramp = store.apply_batch(&ramp).unwrap();
    assert_eq!(now(&store), AutomationCurve::Exponential);
    let undo = store.build_selective_undo(&ramp.undo_record, id(9), Hlc::new(3, 0, actor), None);
    assert_eq!(undo.skipped_conflicts, 0);
    store.apply_batch(&undo.batch).unwrap();
    assert_eq!(now(&store), AutomationCurve::Step);
}

#[test]
fn a_sidechain_is_optional_and_undoes_to_none() {
    let actor = aid("01900000-0000-7000-8000-0000000000aa");
    let master_id = eid("01900000-0000-7000-8000-000000000001");
    let id = |n: u8| EntityId::from_bytes([n; 16]);
    let key = |field| CellKey::new(TableId::Plugin, id(1), field);
    let batch = |n: u8, writes| ChangeBatch {
        group_id: None,
        batch_id: id(0x80 + n),
        hlc: Hlc::new(u64::from(n), 0, actor),
        label: "Sidechain".to_string(),
        assets: Vec::new(),
        writes,
    };
    // As every song from before it has them.
    let fields = vec![
        (key(plugin_field::TRACK_ID), CellValue::EntityId(id(2))),
        (key(plugin_field::SLOT_RANK), CellValue::Rank(Rank::first())),
        (
            key(plugin_field::PLUGIN_URI),
            CellValue::Str("daw://builtin/comp".into()),
        ),
        (key(plugin_field::BYPASS), CellValue::Bool(false)),
        (key(plugin_field::DELETED), CellValue::Bool(false)),
    ];
    let source = (
        key(plugin_field::SIDECHAIN_TRACK_ID),
        CellValue::OptEntityId(Some(id(3))),
    );
    let pre = (
        key(plugin_field::SIDECHAIN_PRE_FADER),
        CellValue::Bool(true),
    );
    let check = |writes| {
        let batch = batch(1, writes);
        validate_batch(&batch, master_id, actor, 1, 200)?;
        validate_entity_completeness(&batch, |_, _| false)
    };
    check(fields.clone()).unwrap();
    check([fields.clone(), vec![source.clone(), pre.clone()]].concat()).unwrap();
    // They do not stand in for fields that are missing.
    check([fields[2..].to_vec(), vec![source.clone(), pre.clone()]].concat()).unwrap_err();
    check(vec![(source.0, CellValue::EntityId(id(3)))]).unwrap_err();
    check(vec![(pre.0, CellValue::U8(1))]).unwrap_err();

    let mut store = CrdtStore::new();
    let now = |store: &CrdtStore| {
        let plugin = &materialize(store).0.plugins[&id(1)];
        (plugin.sidechain_track_id, plugin.sidechain_pre_fader)
    };
    store.apply_batch(&batch(1, fields)).unwrap();
    assert_eq!(now(&store), (None, false));
    let set = store.apply_batch(&batch(2, vec![source, pre])).unwrap();
    assert_eq!(now(&store), (Some(id(3)), true));
    let undo = store.build_selective_undo(&set.undo_record, id(9), Hlc::new(3, 0, actor), None);
    assert_eq!(undo.skipped_conflicts, 0);
    store.apply_batch(&undo.batch).unwrap();
    assert_eq!(now(&store), (None, false));
}

// ============================================================================
// 4. Golden Validation Vectors (ADR 0002 §2.7, ADR 0006 Pillar 4)
// ============================================================================

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct ValidationVectorFile {
    version: u32,
    master_track_id: EntityId,
    expected_actor_id: ActorId,
    server_now_ms: u64,
    vectors: Vec<ValidationVector>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct ValidationVector {
    name: String,
    input_json: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pad_trailing_spaces_to_bytes: Option<usize>,
    expect_ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_error_code: Option<SyncErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_canonical_json: Option<String>,
}

fn build_validation_vectors() -> ValidationVectorFile {
    let master_id = eid("01900000-0000-7000-8000-000000000001");
    let expected_actor = aid("01900000-0000-7000-8000-0000000000aa");
    let other_actor = aid("01900000-0000-7000-8000-0000000000bb");
    let server_now_ms = 1_735_468_800_000u64;

    let track_id = eid("01900000-0000-7000-8000-000000000010");
    let bus_id = eid("01900000-0000-7000-8000-000000000011");
    let clip_id = eid("01900000-0000-7000-8000-000000000020");
    let plugin_id = eid("01900000-0000-7000-8000-000000000030");
    let route_id = eid("01900000-0000-7000-8000-000000000040");
    let auto_id = eid("01900000-0000-7000-8000-000000000050");
    let tempo_id = eid("01900000-0000-7000-8000-000000000060");
    let batch_id = eid("01900000-0000-7000-8000-0000000000ff");

    let hlc = Hlc::new(server_now_ms, 0, expected_actor);
    let valid_asset = make_valid_asset(0x33, 0x77, AudioCodec::PcmF32Le);

    let batch_json = |b: &ChangeBatch| serde_json::to_string(b).unwrap();
    let ok_vec = |name: &str, b: &ChangeBatch| ValidationVector {
        name: name.to_string(),
        input_json: batch_json(b),
        pad_trailing_spaces_to_bytes: None,
        expect_ok: true,
        expected_error_code: None,
        expected_canonical_json: Some(batch_json(b)),
    };
    let err_vec = |name: &str, raw: String, code: SyncErrorCode| ValidationVector {
        name: name.to_string(),
        input_json: raw,
        pad_trailing_spaces_to_bytes: None,
        expect_ok: false,
        expected_error_code: Some(code),
        expected_canonical_json: None,
    };

    let mut vectors = Vec::new();

    // 1. Valid mutable SongMeta & Master fields
    vectors.push(ok_vec(
        "valid_mutable_song_meta_and_master_fields",
        &ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label: "Update song meta and master".to_string(),
            assets: Vec::new(),
            writes: vec![
                (
                    CellKey::new(TableId::SongMeta, EntityId::NIL, song_meta_field::TITLE),
                    CellValue::Str("Demo Track".to_string()),
                ),
                (
                    CellKey::new(
                        TableId::SongMeta,
                        EntityId::NIL,
                        song_meta_field::TIME_SIG_NUM,
                    ),
                    CellValue::U8(7),
                ),
                (
                    CellKey::new(
                        TableId::SongMeta,
                        EntityId::NIL,
                        song_meta_field::TIME_SIG_DEN,
                    ),
                    CellValue::U8(8),
                ),
                (
                    CellKey::new(TableId::Track, master_id, track_field::NAME),
                    CellValue::Str("Main Out".to_string()),
                ),
                (
                    CellKey::new(TableId::Track, master_id, track_field::GAIN_DB),
                    CellValue::FiniteF32(FiniteF32::new(-1.5).unwrap()),
                ),
                (
                    CellKey::new(TableId::Track, master_id, track_field::PAN),
                    CellValue::FiniteF32(FiniteF32::ZERO),
                ),
                (
                    CellKey::new(TableId::Track, master_id, track_field::MUTE),
                    CellValue::Bool(false),
                ),
            ],
        },
    ));

    // 2. Valid full multi-table creation (Track, Asset, Clip, Plugin, PluginParam, Automation, Route, TempoEvent)
    vectors.push(ok_vec(
        "valid_create_entities_all_tables",
        &ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label: "Full creation batch".to_string(),
            assets: vec![valid_asset.clone()],
            writes: vec![
                (
                    CellKey::new(TableId::Track, track_id, track_field::NAME),
                    CellValue::Str("Guitar".to_string()),
                ),
                (
                    CellKey::new(TableId::Track, track_id, track_field::KIND),
                    CellValue::EnumTag(TrackKind::Audio as u8),
                ),
                (
                    CellKey::new(TableId::Track, track_id, track_field::RANK),
                    CellValue::Rank(Rank::first()),
                ),
                (
                    CellKey::new(TableId::Track, track_id, track_field::COLOR_RGB),
                    CellValue::U32(0x3B82F6),
                ),
                (
                    CellKey::new(TableId::Track, track_id, track_field::GAIN_DB),
                    CellValue::FiniteF32(FiniteF32::new(-6.0).unwrap()),
                ),
                (
                    CellKey::new(TableId::Track, track_id, track_field::PAN),
                    CellValue::FiniteF32(FiniteF32::new(-0.25).unwrap()),
                ),
                (
                    CellKey::new(TableId::Track, track_id, track_field::MUTE),
                    CellValue::Bool(false),
                ),
                (
                    CellKey::new(TableId::Track, track_id, track_field::SOLO),
                    CellValue::Bool(false),
                ),
                (
                    CellKey::new(TableId::Track, track_id, track_field::OUTPUT_TRACK_ID),
                    CellValue::OptEntityId(Some(master_id)),
                ),
                (
                    CellKey::new(TableId::Track, track_id, track_field::DELETED),
                    CellValue::Bool(false),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::TRACK_ID),
                    CellValue::EntityId(track_id),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::NAME),
                    CellValue::Str("Riff".to_string()),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::START),
                    CellValue::TimelinePos(TimelinePos::Ticks(3_840)),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::MUTE),
                    CellValue::Bool(false),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::KIND_TAG),
                    CellValue::EnumTag(CLIP_KIND_AUDIO_TAG),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::ASSET_HASH),
                    CellValue::AssetHash(valid_asset.hash),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::ASSET_OFFSET_SAMPLES),
                    CellValue::U64(0),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::LENGTH_SAMPLES),
                    CellValue::U64(48_000),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::GAIN_DB),
                    CellValue::FiniteF32(FiniteF32::ZERO),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::FADE_IN_SAMPLES),
                    CellValue::U32(256),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::FADE_OUT_SAMPLES),
                    CellValue::U32(512),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::DELETED),
                    CellValue::Bool(false),
                ),
                (
                    CellKey::new(TableId::Plugin, plugin_id, plugin_field::TRACK_ID),
                    CellValue::EntityId(track_id),
                ),
                (
                    CellKey::new(TableId::Plugin, plugin_id, plugin_field::SLOT_RANK),
                    CellValue::Rank(Rank::first()),
                ),
                (
                    CellKey::new(TableId::Plugin, plugin_id, plugin_field::PLUGIN_URI),
                    CellValue::Str("daw://builtin/eq4".to_string()),
                ),
                (
                    CellKey::new(TableId::Plugin, plugin_id, plugin_field::BYPASS),
                    CellValue::Bool(false),
                ),
                (
                    CellKey::new(TableId::Plugin, plugin_id, plugin_field::DELETED),
                    CellValue::Bool(false),
                ),
                (
                    CellKey::new(TableId::PluginParam, plugin_id, 0),
                    CellValue::FiniteF32(FiniteF32::new(3.0).unwrap()),
                ),
                (
                    CellKey::new(TableId::PluginParam, plugin_id, 1),
                    CellValue::Unset,
                ),
                (
                    CellKey::new(TableId::Automation, auto_id, automation_field::TARGET),
                    CellValue::AutomationTarget(AutomationTarget::PluginParam {
                        plugin_id,
                        param_id: 0,
                    }),
                ),
                (
                    CellKey::new(TableId::Automation, auto_id, automation_field::TICK),
                    CellValue::U64(960),
                ),
                (
                    CellKey::new(TableId::Automation, auto_id, automation_field::VALUE),
                    CellValue::FiniteF32(FiniteF32::new(1.5).unwrap()),
                ),
                (
                    CellKey::new(TableId::Automation, auto_id, automation_field::CURVE),
                    CellValue::EnumTag(AutomationCurve::Linear as u8),
                ),
                (
                    CellKey::new(TableId::Automation, auto_id, automation_field::DELETED),
                    CellValue::Bool(false),
                ),
                (
                    CellKey::new(TableId::Route, route_id, route_field::SRC_TRACK_ID),
                    CellValue::EntityId(track_id),
                ),
                (
                    CellKey::new(TableId::Route, route_id, route_field::DST_TRACK_ID),
                    CellValue::EntityId(bus_id),
                ),
                (
                    CellKey::new(TableId::Route, route_id, route_field::GAIN_DB),
                    CellValue::FiniteF32(FiniteF32::new(-12.0).unwrap()),
                ),
                (
                    CellKey::new(TableId::Route, route_id, route_field::PRE_FADER),
                    CellValue::Bool(true),
                ),
                (
                    CellKey::new(TableId::Route, route_id, route_field::MUTE),
                    CellValue::Bool(false),
                ),
                (
                    CellKey::new(TableId::Route, route_id, route_field::DELETED),
                    CellValue::Bool(false),
                ),
                (
                    CellKey::new(TableId::TempoEvent, tempo_id, tempo_event_field::TICK),
                    CellValue::U64(7_680),
                ),
                (
                    CellKey::new(TableId::TempoEvent, tempo_id, tempo_event_field::BPM_MILLI),
                    CellValue::U32(128_000),
                ),
                (
                    CellKey::new(TableId::TempoEvent, tempo_id, tempo_event_field::DELETED),
                    CellValue::Bool(false),
                ),
            ],
        },
    ));

    // 2b. MIDI track clip with a note (ADR 0009)
    let note_id = eid("01900000-0000-7000-8000-000000000070");
    let note = Note {
        clip_id,
        start_tick: 480,
        length_ticks: 240,
        pitch: 60,
        velocity: 100,
        deleted: false,
    };
    let midi_batch = |label: &str, writes: Vec<(CellKey, CellValue)>| ChangeBatch {
        group_id: None,
        batch_id,
        hlc,
        label: label.to_string(),
        assets: Vec::new(),
        writes,
    };
    let note_key = CellKey::new(TableId::Note, note_id, note_field::NOTE);
    vectors.push(ok_vec(
        "valid_midi_clip_and_note",
        &midi_batch(
            "MIDI clip",
            vec![
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::TRACK_ID),
                    CellValue::EntityId(track_id),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::NAME),
                    CellValue::Str("Bass".to_string()),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::START),
                    CellValue::TimelinePos(TimelinePos::Ticks(0)),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::MUTE),
                    CellValue::Bool(false),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::KIND_TAG),
                    CellValue::EnumTag(CLIP_KIND_MIDI_TAG),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::DELETED),
                    CellValue::Bool(false),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::LENGTH_TICKS),
                    CellValue::U64(3_840),
                ),
                (
                    CellKey::new(TableId::Clip, clip_id, clip_field::OFFSET_TICKS),
                    CellValue::U64(0),
                ),
                (note_key, CellValue::Note(note)),
            ],
        ),
    ));
    for (name, key, value) in [
        (
            "reject_note_pitch_out_of_range",
            note_key,
            CellValue::Note(Note { pitch: 128, ..note }),
        ),
        (
            "reject_note_velocity_zero",
            note_key,
            CellValue::Note(Note {
                velocity: 0,
                ..note
            }),
        ),
        (
            "reject_note_without_length",
            note_key,
            CellValue::Note(Note {
                length_ticks: 0,
                ..note
            }),
        ),
        (
            "reject_note_without_clip",
            note_key,
            CellValue::Note(Note {
                clip_id: EntityId::NIL,
                ..note
            }),
        ),
        (
            "reject_note_unknown_field",
            CellKey::new(TableId::Note, note_id, 1),
            CellValue::Note(note),
        ),
        (
            "reject_note_cell_of_other_type",
            note_key,
            CellValue::Bool(true),
        ),
        (
            "reject_note_value_in_other_table",
            CellKey::new(TableId::Clip, clip_id, clip_field::OFFSET_TICKS),
            CellValue::Note(note),
        ),
        (
            "reject_midi_clip_length_zero",
            CellKey::new(TableId::Clip, clip_id, clip_field::LENGTH_TICKS),
            CellValue::U64(0),
        ),
    ] {
        vectors.push(err_vec(
            name,
            batch_json(&midi_batch(name, vec![(key, value)])),
            SyncErrorCode::InvalidBatch,
        ));
    }

    // 3. -0.0 -> 0.0 canonicalization
    let canonical_zero_batch = ChangeBatch {
        group_id: None,
        batch_id,
        hlc,
        label: "Canonicalize negative zero".to_string(),
        assets: Vec::new(),
        writes: vec![
            (
                CellKey::new(TableId::Track, master_id, track_field::GAIN_DB),
                CellValue::FiniteF32(FiniteF32::ZERO),
            ),
            (
                CellKey::new(TableId::Track, master_id, track_field::PAN),
                CellValue::FiniteF32(FiniteF32::ZERO),
            ),
            (
                CellKey::new(TableId::PluginParam, plugin_id, 0),
                CellValue::FiniteF32(FiniteF32::ZERO),
            ),
        ],
    };
    let canonical_zero_json = batch_json(&canonical_zero_batch);
    let neg_zero_json = canonical_zero_json.replace("\"value\":0.0", "\"value\":-0.0");
    assert_ne!(neg_zero_json, canonical_zero_json);
    vectors.push(ValidationVector {
        name: "valid_negative_zero_canonicalized".to_string(),
        input_json: neg_zero_json,
        pad_trailing_spaces_to_bytes: None,
        expect_ok: true,
        expected_error_code: None,
        expected_canonical_json: Some(canonical_zero_json),
    });

    // 4. Exact clock-skew boundary (valid)
    vectors.push(ok_vec(
        "valid_clock_skew_at_exact_boundary",
        &ChangeBatch {
            group_id: None,
            batch_id,
            hlc: Hlc::new(server_now_ms + MAX_CLOCK_DRIFT_MS, 0, expected_actor),
            label: "At +60s boundary".to_string(),
            assets: Vec::new(),
            writes: vec![(
                CellKey::new(TableId::Track, master_id, track_field::MUTE),
                CellValue::Bool(false),
            )],
        },
    ));

    // 5. Duplicate CellKey
    vectors.push(err_vec(
        "reject_duplicate_cell_key",
        batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label: "Duplicate key".to_string(),
            assets: Vec::new(),
            writes: vec![
                (
                    CellKey::new(TableId::Track, master_id, track_field::MUTE),
                    CellValue::Bool(true),
                ),
                (
                    CellKey::new(TableId::Track, master_id, track_field::MUTE),
                    CellValue::Bool(false),
                ),
            ],
        }),
        SyncErrorCode::InvalidBatch,
    ));

    // 6-8. Immutable SongMeta fields
    for (name, field_id, val) in [
        (
            "reject_immutable_song_meta_sample_rate_hz",
            song_meta_field::SAMPLE_RATE_HZ,
            CellValue::U32(48_000),
        ),
        (
            "reject_immutable_song_meta_ppq",
            song_meta_field::PPQ,
            CellValue::U32(960),
        ),
        (
            "reject_immutable_song_meta_master_track_id",
            song_meta_field::MASTER_TRACK_ID,
            CellValue::EntityId(track_id),
        ),
    ] {
        vectors.push(err_vec(
            name,
            batch_json(&ChangeBatch {
                group_id: None,
                batch_id,
                hlc,
                label: name.to_string(),
                assets: Vec::new(),
                writes: vec![(
                    CellKey::new(TableId::SongMeta, EntityId::NIL, field_id),
                    val,
                )],
            }),
            SyncErrorCode::InvalidBatch,
        ));
    }

    // 9-11. Immutable Master track fields
    for (name, field_id, val) in [
        (
            "reject_immutable_master_kind",
            track_field::KIND,
            CellValue::EnumTag(TrackKind::Bus as u8),
        ),
        (
            "reject_immutable_master_deleted",
            track_field::DELETED,
            CellValue::Bool(true),
        ),
        (
            "reject_immutable_master_output_track_id",
            track_field::OUTPUT_TRACK_ID,
            CellValue::OptEntityId(None),
        ),
    ] {
        vectors.push(err_vec(
            name,
            batch_json(&ChangeBatch {
                group_id: None,
                batch_id,
                hlc,
                label: name.to_string(),
                assets: Vec::new(),
                writes: vec![(CellKey::new(TableId::Track, master_id, field_id), val)],
            }),
            SyncErrorCode::InvalidBatch,
        ));
    }

    // 12. Second Master track rejection
    vectors.push(err_vec(
        "reject_second_master_track",
        batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label: "Second master".to_string(),
            assets: Vec::new(),
            writes: vec![(
                CellKey::new(TableId::Track, track_id, track_field::KIND),
                CellValue::EnumTag(TrackKind::Master as u8),
            )],
        }),
        SyncErrorCode::InvalidBatch,
    ));

    // 13. AssetHash mismatch
    let mut bad_asset = valid_asset.clone();
    bad_asset.hash = AssetHash::from_bytes([0xFF; 32]);
    vectors.push(err_vec(
        "reject_asset_hash_mismatch",
        batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label: "Bad asset hash".to_string(),
            assets: vec![bad_asset],
            writes: Vec::new(),
        }),
        SyncErrorCode::InvalidBatch,
    ));

    // 14. ClockSkewExceeded (+60_001 ms)
    vectors.push(err_vec(
        "reject_clock_skew_exceeded",
        batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc: Hlc::new(server_now_ms + MAX_CLOCK_DRIFT_MS + 1, 0, expected_actor),
            label: "Future clock".to_string(),
            assets: Vec::new(),
            writes: vec![(
                CellKey::new(TableId::Track, master_id, track_field::MUTE),
                CellValue::Bool(true),
            )],
        }),
        SyncErrorCode::ClockSkewExceeded,
    ));

    // 15. Actor mismatch (Forbidden)
    vectors.push(err_vec(
        "reject_actor_mismatch",
        batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc: Hlc::new(server_now_ms, 0, other_actor),
            label: "Spoofed actor".to_string(),
            assets: Vec::new(),
            writes: Vec::new(),
        }),
        SyncErrorCode::Forbidden,
    ));

    // 16. Oversized batch JSON (> MAX_BATCH_JSON_BYTES = 524_288)
    vectors.push(ValidationVector {
        name: "reject_oversized_batch_json".to_string(),
        input_json: batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label: "Padded frame".to_string(),
            assets: Vec::new(),
            writes: Vec::new(),
        }),
        pad_trailing_spaces_to_bytes: Some(MAX_BATCH_JSON_BYTES + 1),
        expect_ok: false,
        expected_error_code: Some(SyncErrorCode::FrameTooLarge),
        expected_canonical_json: None,
    });

    // 17. Too many assets (> MAX_ASSETS_PER_BATCH = 4)
    vectors.push(err_vec(
        "reject_too_many_assets",
        batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label: "Too many assets".to_string(),
            assets: (0..=MAX_ASSETS_PER_BATCH)
                .map(|i| make_valid_asset(i as u8 + 1, 0x10, AudioCodec::PcmF32Le))
                .collect(),
            writes: Vec::new(),
        }),
        SyncErrorCode::LimitExceeded,
    ));

    // 18. Too many writes (> MAX_WRITES_PER_BATCH = 1_024)
    vectors.push(err_vec(
        "reject_too_many_writes",
        batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label: "Too many writes".to_string(),
            assets: Vec::new(),
            writes: (0..=MAX_WRITES_PER_BATCH)
                .map(|i| {
                    (
                        CellKey::new(TableId::PluginParam, plugin_id, i as u32),
                        CellValue::FiniteF32(FiniteF32::ZERO),
                    )
                })
                .collect(),
        }),
        SyncErrorCode::LimitExceeded,
    ));

    // 19-22. Oversized strings & NUL bytes
    vectors.push(err_vec(
        "reject_oversized_label",
        batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label: "a".repeat(MAX_STRING_BYTES + 1),
            assets: Vec::new(),
            writes: Vec::new(),
        }),
        SyncErrorCode::InvalidBatch,
    ));
    vectors.push(err_vec(
        "reject_oversized_track_name",
        batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label: "Long track name".to_string(),
            assets: Vec::new(),
            writes: vec![(
                CellKey::new(TableId::Track, track_id, track_field::NAME),
                CellValue::Str("n".repeat(MAX_NAME_BYTES + 1)),
            )],
        }),
        SyncErrorCode::InvalidBatch,
    ));
    vectors.push(err_vec(
        "reject_nul_in_label",
        batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label: "bad\0label".to_string(),
            assets: Vec::new(),
            writes: Vec::new(),
        }),
        SyncErrorCode::InvalidBatch,
    ));
    vectors.push(err_vec(
        "reject_nul_in_track_name",
        batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label: "NUL in track name".to_string(),
            assets: Vec::new(),
            writes: vec![(
                CellKey::new(TableId::Track, track_id, track_field::NAME),
                CellValue::Str("vox\0take".to_string()),
            )],
        }),
        SyncErrorCode::InvalidBatch,
    ));

    // 23-26. Invalid Ranks (trailing '0', empty, > 64 bytes, non-base62)
    let valid_rank_batch_json = batch_json(&ChangeBatch {
        group_id: None,
        batch_id,
        hlc,
        label: "Rank check".to_string(),
        assets: Vec::new(),
        writes: vec![(
            CellKey::new(TableId::Track, track_id, track_field::RANK),
            CellValue::Rank(Rank::first()),
        )],
    });
    for (name, bad_rank) in [
        ("reject_invalid_rank_trailing_zero", "V0".to_string()),
        ("reject_invalid_rank_empty", String::new()),
        ("reject_invalid_rank_too_long", "V".repeat(65)),
        ("reject_invalid_rank_non_base62", "V-1".to_string()),
    ] {
        let raw = valid_rank_batch_json.replace(
            "\"type\":\"rank\",\"value\":\"V\"",
            &format!("\"type\":\"rank\",\"value\":\"{bad_rank}\""),
        );
        vectors.push(err_vec(name, raw, SyncErrorCode::InvalidBatch));
    }

    // 27-28. MAX_SAFE_JS_INT violations (hlc.wall_ms and CellValue::U64)
    vectors.push(err_vec(
        "reject_unsafe_js_int_hlc_wall_ms",
        batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc: Hlc::new(MAX_SAFE_JS_INT + 1, 0, expected_actor),
            label: "Unsafe wall_ms".to_string(),
            assets: Vec::new(),
            writes: Vec::new(),
        }),
        SyncErrorCode::InvalidBatch,
    ));
    vectors.push(err_vec(
        "reject_unsafe_js_int_u64_cell",
        batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label: "Unsafe u64 cell".to_string(),
            assets: Vec::new(),
            writes: vec![(
                CellKey::new(TableId::TempoEvent, tempo_id, tempo_event_field::TICK),
                CellValue::U64(MAX_SAFE_JS_INT + 1),
            )],
        }),
        SyncErrorCode::InvalidBatch,
    ));

    // 29-32. EntityId::NIL discipline & scalar bounds
    vectors.push(err_vec(
        "reject_non_nil_entity_id_for_song_meta",
        batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label: "Bad song meta id".to_string(),
            assets: Vec::new(),
            writes: vec![(
                CellKey::new(TableId::SongMeta, track_id, song_meta_field::TITLE),
                CellValue::Str("Nope".to_string()),
            )],
        }),
        SyncErrorCode::InvalidBatch,
    ));
    vectors.push(err_vec(
        "reject_nil_entity_id_for_track",
        batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label: "NIL track id".to_string(),
            assets: Vec::new(),
            writes: vec![(
                CellKey::new(TableId::Track, EntityId::NIL, track_field::NAME),
                CellValue::Str("Nope".to_string()),
            )],
        }),
        SyncErrorCode::InvalidBatch,
    ));
    vectors.push(err_vec(
        "reject_out_of_range_track_gain",
        batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label: "Gain > +12dB".to_string(),
            assets: Vec::new(),
            writes: vec![(
                CellKey::new(TableId::Track, track_id, track_field::GAIN_DB),
                CellValue::FiniteF32(FiniteF32::new(12.5).unwrap()),
            )],
        }),
        SyncErrorCode::InvalidBatch,
    ));
    vectors.push(err_vec(
        "reject_empty_plugin_uri",
        batch_json(&ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label: "Empty plugin URI".to_string(),
            assets: Vec::new(),
            writes: vec![(
                CellKey::new(TableId::Plugin, plugin_id, plugin_field::PLUGIN_URI),
                CellValue::Str(String::new()),
            )],
        }),
        SyncErrorCode::InvalidBatch,
    ));

    let pads = |writes| ChangeBatch {
        group_id: None,
        batch_id,
        hlc,
        label: "Pad samples".to_string(),
        assets: Vec::new(),
        writes,
    };
    let pad = |field| CellKey::new(TableId::PadSample, plugin_id, field);
    vectors.push(ok_vec(
        "valid_pad_samples",
        &pads(vec![
            (pad(0), CellValue::AssetHash(valid_asset.hash)),
            (pad(15), CellValue::Unset),
        ]),
    ));
    vectors.push(err_vec(
        "reject_pad_16",
        batch_json(&pads(vec![(pad(16), CellValue::Unset)])),
        SyncErrorCode::InvalidBatch,
    ));
    vectors.push(err_vec(
        "reject_number_on_a_pad",
        batch_json(&pads(vec![(pad(0), CellValue::FiniteF32(FiniteF32::ZERO))])),
        SyncErrorCode::InvalidBatch,
    ));

    // 9. A batch of a group (PRD 0017 §3.4)
    let mut grouped = pads(vec![(pad(1), CellValue::Unset)]);
    grouped.group_id = Some(note_id);
    vectors.push(ok_vec("valid_group_id", &grouped));

    // 10. Song markers (TableId = 9, PRD 0013 §2.4)
    let marker_id = eid("01900000-0000-7000-8000-000000000080");
    let marker_batch = |writes| ChangeBatch {
        group_id: None,
        batch_id,
        hlc,
        label: "Marker".to_string(),
        assets: Vec::new(),
        writes,
    };
    let mk = |field| CellKey::new(TableId::Marker, marker_id, field);
    vectors.push(ok_vec(
        "valid_create_marker",
        &marker_batch(vec![
            (mk(marker_field::TICK), CellValue::U64(3_840)),
            (mk(marker_field::NAME), CellValue::Str("Chorus".to_string())),
            (mk(marker_field::COLOR_RGB), CellValue::U32(0x00D9_A438)),
            (mk(marker_field::DELETED), CellValue::Bool(false)),
        ]),
    ));
    vectors.push(err_vec(
        "reject_empty_marker_name",
        batch_json(&marker_batch(vec![(
            mk(marker_field::NAME),
            CellValue::Str(String::new()),
        )])),
        SyncErrorCode::InvalidBatch,
    ));
    vectors.push(err_vec(
        "reject_marker_color_out_of_range",
        batch_json(&marker_batch(vec![(
            mk(marker_field::COLOR_RGB),
            CellValue::U32(0x0100_0000),
        )])),
        SyncErrorCode::InvalidBatch,
    ));
    vectors.push(err_vec(
        "reject_marker_tick_out_of_range",
        batch_json(&marker_batch(vec![(
            mk(marker_field::TICK),
            CellValue::U64(23_040_001),
        )])),
        SyncErrorCode::InvalidBatch,
    ));
    vectors.push(err_vec(
        "reject_marker_unknown_field",
        batch_json(&marker_batch(vec![(mk(4), CellValue::Bool(false))])),
        SyncErrorCode::InvalidBatch,
    ));

    // 11. Grooves (TableId = 13, PRD 0020 §2.4)
    let groove_id = eid("01900000-0000-7000-8000-000000000090");
    let gk = |field| CellKey::new(TableId::Groove, groove_id, field);
    let meta = |field| CellKey::new(TableId::SongMeta, EntityId::NIL, field);
    let mode = CellKey::new(TableId::Track, master_id, track_field::GROOVE_MODE);
    let groove_batch = |writes| ChangeBatch {
        label: "Groove".to_string(),
        ..marker_batch(writes)
    };
    let mut create = groove_writes(groove_id);
    create.extend([
        (
            meta(song_meta_field::DEFAULT_GROOVE_ID),
            CellValue::OptEntityId(Some(groove_id)),
        ),
        (
            meta(song_meta_field::GROOVE_AMOUNT_BP),
            CellValue::U32(13_000),
        ),
        (mode, CellValue::GrooveMode(GrooveMode::Custom(groove_id))),
    ]);
    vectors.push(ok_vec("valid_create_groove", &groove_batch(create)));
    for (name, value) in [("inherit", GrooveMode::Inherit), ("none", GrooveMode::None)] {
        vectors.push(ok_vec(
            &format!("valid_groove_mode_{name}"),
            &groove_batch(vec![(mode, CellValue::GrooveMode(value))]),
        ));
    }
    let steps = |n, tick_offset, velocity_delta| {
        CellValue::GrooveSteps(vec![
            GrooveStep {
                tick_offset,
                velocity_delta,
            };
            n
        ])
    };
    for (name, key, value) in [
        ("empty_name", gk(0), CellValue::Str(String::new())),
        ("base", gk(1), CellValue::U32(200)),
        ("no_steps", gk(2), steps(0, 0, 0)),
        ("too_many_steps", gk(2), steps(65, 0, 0)),
        ("step_offset", gk(2), steps(1, 481, 0)),
        ("step_velocity", gk(2), steps(1, 0, -128)),
        ("quantize", gk(3), CellValue::U32(10_001)),
        ("timing_type", gk(4), CellValue::I32(5_000)),
        ("random", gk(5), CellValue::U32(10_001)),
        ("velocity", gk(6), CellValue::I32(-10_001)),
        ("velocity_type", gk(6), CellValue::U32(0)),
        ("unknown_field", gk(8), CellValue::Bool(false)),
        ("amount", meta(7), CellValue::U32(13_001)),
        ("mode_type", mode, CellValue::OptEntityId(None)),
    ] {
        vectors.push(err_vec(
            &format!("reject_groove_{name}"),
            batch_json(&groove_batch(vec![(key, value)])),
            SyncErrorCode::InvalidBatch,
        ));
    }

    ValidationVectorFile {
        version: 1,
        master_track_id: master_id,
        expected_actor_id: expected_actor,
        server_now_ms,
        vectors,
    }
}

#[test]
fn golden_validation_vectors_drift_and_execution() {
    let generated = build_validation_vectors();
    let rendered = format!("{}\n", serde_json::to_string_pretty(&generated).unwrap());
    let vector_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("vectors")
        .join("validation_v1.json");

    if std::env::var("UPDATE_VECTORS").as_deref() == Ok("1") {
        if let Some(parent) = vector_path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&vector_path, &rendered).unwrap();
    } else {
        let on_disk = std::fs::read_to_string(&vector_path).expect(
            "missing tests/vectors/validation_v1.json; run UPDATE_VECTORS=1 cargo test -p daw-crdt",
        );
        assert_eq!(
            on_disk, rendered,
            "validation_v1.json drifted from Rust validator vectors"
        );
    }

    // Read back from disk and execute every vector against validate_batch_json.
    let parsed: ValidationVectorFile =
        serde_json::from_str(&std::fs::read_to_string(&vector_path).unwrap()).unwrap();
    assert_eq!(parsed.version, 1);

    for v in &parsed.vectors {
        let mut raw = v.input_json.clone();
        if let Some(target_len) = v.pad_trailing_spaces_to_bytes {
            while raw.len() < target_len {
                raw.push(' ');
            }
        }
        let res = validate_batch_json(
            &raw,
            parsed.master_track_id,
            parsed.expected_actor_id,
            parsed.server_now_ms,
        );
        if v.expect_ok {
            let batch =
                res.unwrap_or_else(|e| panic!("vector '{}' expected Ok, got {e:?}", v.name));
            if let Some(expected_canonical) = &v.expected_canonical_json {
                let actual_canonical = serde_json::to_string(&batch).unwrap();
                assert_eq!(
                    &actual_canonical, expected_canonical,
                    "vector '{}' canonical JSON mismatch",
                    v.name
                );
            }
            if v.name == "valid_negative_zero_canonicalized" {
                for (_, val) in &batch.writes {
                    if let CellValue::FiniteF32(f) = val {
                        assert_eq!(f.get().to_bits(), 0.0_f32.to_bits());
                    }
                }
            }
        } else {
            let err = res.expect_err(&format!("vector '{}' expected Err, got Ok", v.name));
            if let Some(expected_code) = v.expected_error_code {
                assert_eq!(
                    err.sync_error_code(),
                    expected_code,
                    "vector '{}' wrong error code (err = {err:?})",
                    v.name
                );
            }
        }
    }
}

// ============================================================================
// 5. Deterministic Simulation Testing (ADR 0006 Pillar 2)
// ============================================================================

#[test]
fn dst_suite() {
    let seeds: u64 = std::env::var("DST_SEEDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(100);
    assert!(seeds >= 1);

    let mut total_skew = 0u64;
    let mut total_mono = 0u64;
    let mut total_peaks = 0u64;
    let mut total_local_undos = 0u64;
    let mut total_server_reverts = 0u64;
    let mut total_paginated = 0u64;
    let mut total_gap_recoveries = 0u64;
    let mut max_drain = 0u32;

    for seed in 0..seeds {
        let rep: SimReport = run_seed(seed);
        total_skew += u64::from(rep.clock_skew_rejections);
        total_mono += u64::from(rep.monotonic_hlc_rejections);
        total_peaks += u64::from(rep.peaks_collisions_resolved);
        total_local_undos += u64::from(rep.local_undos_submitted);
        total_server_reverts += u64::from(rep.server_reverts_applied);
        total_paginated += u64::from(rep.paginated_deltas_sent);
        total_gap_recoveries += u64::from(rep.sync_pull_gap_recoveries);
        max_drain = max_drain.max(rep.drain_ticks);
    }

    if seeds >= 20 {
        assert!(total_skew > 0, "DST never exercised ClockSkewExceeded");
        assert!(
            total_mono > 0,
            "DST never exercised agent monotonic HLC rejection"
        );
        assert!(
            total_peaks > 0,
            "DST never exercised AudioAsset peaks_hash collisions"
        );
        assert!(
            total_local_undos > 0,
            "DST never exercised Mode 1 local selective undo"
        );
        assert!(
            total_server_reverts > 0,
            "DST never exercised Mode 2 server RevertBatch"
        );
        assert!(
            total_paginated > 0,
            "DST never exercised paginated Delta catch-up"
        );
        assert!(
            total_gap_recoveries > 0,
            "DST never exercised SyncPull gap recovery"
        );
    }
    assert!(max_drain <= daw_crdt::dst::MAX_DRAIN_TICKS);
}

#[test]
fn dst_replay() {
    let seed: u64 = std::env::var("DST_SEED")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let rep = run_seed(seed);
    assert!(rep.drain_ticks <= daw_crdt::dst::MAX_DRAIN_TICKS);
}

#[test]
fn pad_samples_materialize_validate_and_undo() {
    let plugin = eid("01900000-0000-7000-8000-000000000040");
    let master = eid("01900000-0000-7000-8000-000000000001");
    let alice = ActorId::from_bytes([1; 16]);
    let asset = make_valid_asset(0x42, 0x10, AudioCodec::PcmF32Le);
    let pad = |field| CellKey::new(TableId::PadSample, plugin, field);
    let mut n = 0u8;
    let mut batch = |key, value| {
        n += 1;
        ChangeBatch {
            group_id: None,
            batch_id: EntityId::from_bytes([n; 16]),
            hlc: Hlc {
                wall_ms: u64::from(n),
                counter: 0,
                actor_id: alice,
            },
            label: "Put a sample on a pad".into(),
            assets: vec![asset.clone()],
            writes: vec![(key, value)],
        }
    };
    let good = CellValue::AssetHash(asset.hash);
    for (key, value, ok) in [
        (pad(15), good.clone(), true),
        (pad(0), CellValue::Unset, true),
        (pad(16), good.clone(), false),
        (pad(0), CellValue::Bool(true), false),
    ] {
        let checked = validate_batch(&batch(key, value), master, alice, 1_000, 100);
        assert_eq!(checked.is_ok(), ok, "{key:?}");
    }

    let mut store = CrdtStore::new();
    let first = store.apply_batch(&batch(pad(3), good)).unwrap();
    assert_eq!(materialize(&store).0.pad_samples[&(plugin, 3)], asset.hash);
    // The pad had no sample before, so undo leaves it without one.
    let hlc = Hlc {
        wall_ms: 100,
        counter: 0,
        actor_id: alice,
    };
    let undo = store.build_selective_undo(&first.undo_record, master, hlc, None);
    assert_eq!(undo.batch.writes, vec![(pad(3), CellValue::Unset)]);
    let undone = store.apply_batch(&undo.batch).unwrap();
    assert!(materialize(&store).0.pad_samples.is_empty());
    let hlc = Hlc {
        wall_ms: 101,
        ..hlc
    };
    let redo = store.build_selective_undo(&undone.undo_record, plugin, hlc, None);
    store.apply_batch(&redo.batch).unwrap();
    assert_eq!(materialize(&store).0.pad_samples[&(plugin, 3)], asset.hash);
}

#[test]
fn markers_materialize_validate_and_undo() {
    let master = eid("01900000-0000-7000-8000-000000000001");
    let marker_id = eid("01900000-0000-7000-8000-000000000080");
    let alice = ActorId::from_bytes([1; 16]);
    let mk = |field| CellKey::new(TableId::Marker, marker_id, field);
    let mut n = 0u8;
    let mut batch = |writes: Vec<(CellKey, CellValue)>| {
        n += 1;
        ChangeBatch {
            group_id: None,
            batch_id: EntityId::from_bytes([n; 16]),
            hlc: Hlc {
                wall_ms: u64::from(n),
                counter: 0,
                actor_id: alice,
            },
            label: "Marker edit".into(),
            assets: Vec::new(),
            writes,
        }
    };

    let create = batch(vec![
        (mk(marker_field::TICK), CellValue::U64(3_840)),
        (mk(marker_field::NAME), CellValue::Str("Chorus".into())),
        (mk(marker_field::COLOR_RGB), CellValue::U32(0x00D9_A438)),
        (mk(marker_field::DELETED), CellValue::Bool(false)),
    ]);
    assert!(validate_batch(&create, master, alice, 1_000, 200).is_ok());
    assert!(validate_entity_completeness(&create, |_, _| false).is_ok());

    // Incomplete new marker is rejected.
    let incomplete = batch(vec![(mk(marker_field::TICK), CellValue::U64(0))]);
    assert!(validate_entity_completeness(&incomplete, |_, _| false).is_err());

    // Invalid bounds rejected.
    for bad in [
        vec![(mk(marker_field::NAME), CellValue::Str(String::new()))],
        vec![(
            mk(marker_field::NAME),
            CellValue::Str("a".repeat(MAX_NAME_BYTES + 1)),
        )],
        vec![(mk(marker_field::NAME), CellValue::Str("a\0b".into()))],
        vec![(mk(marker_field::COLOR_RGB), CellValue::U32(0x0100_0000))],
        vec![(mk(marker_field::TICK), CellValue::U64(23_040_001))],
        vec![(mk(4), CellValue::Bool(false))],
    ] {
        assert!(validate_batch(&batch(bad), master, alice, 1_000, 200).is_err());
    }

    let mut store = CrdtStore::new();
    let applied = store.apply_batch(&create).unwrap();
    let (song, _) = materialize(&store);
    let m = &song.markers[&marker_id];
    assert_eq!(m.tick, 3_840);
    assert_eq!(m.name, "Chorus");
    assert_eq!(m.color_rgb, 0x00D9_A438);
    assert!(!m.deleted);

    // Undo creation tombstones the marker; redo resurrects it.
    let hlc = Hlc {
        wall_ms: 100,
        counter: 0,
        actor_id: alice,
    };
    let undo = store.build_selective_undo(
        &applied.undo_record,
        eid("01900000-0000-7000-8000-000000000081"),
        hlc,
        None,
    );
    assert_eq!(
        undo.batch.writes,
        vec![(mk(marker_field::DELETED), CellValue::Bool(true))]
    );
    let undone = store.apply_batch(&undo.batch).unwrap();
    assert!(materialize(&store).0.markers[&marker_id].deleted);

    let redo = store.build_selective_undo(
        &undone.undo_record,
        eid("01900000-0000-7000-8000-000000000082"),
        Hlc {
            wall_ms: 101,
            ..hlc
        },
        None,
    );
    store.apply_batch(&redo.batch).unwrap();
    assert!(!materialize(&store).0.markers[&marker_id].deleted);
}

/// Every required cell of a new groove.
fn groove_writes(id: EntityId) -> Vec<(CellKey, CellValue)> {
    let steps = [(0, 10), (38, -12)].map(|(tick_offset, velocity_delta)| GrooveStep {
        tick_offset,
        velocity_delta,
    });
    [
        (groove_field::NAME, CellValue::Str("Swing".into())),
        (groove_field::BASE_TICKS, CellValue::U32(240)),
        (groove_field::STEPS, CellValue::GrooveSteps(steps.to_vec())),
        (groove_field::QUANTIZE_BP, CellValue::U32(2_500)),
        (groove_field::TIMING_BP, CellValue::U32(10_000)),
        (groove_field::RANDOM_BP, CellValue::U32(1_000)),
        (groove_field::VELOCITY_BP, CellValue::I32(-3_500)),
        (groove_field::DELETED, CellValue::Bool(false)),
    ]
    .into_iter()
    .map(|(field, value)| (CellKey::new(TableId::Groove, id, field), value))
    .collect()
}

#[test]
fn grooves_materialize_merge_and_undo() {
    let master = eid("01900000-0000-7000-8000-000000000001");
    let groove = eid("01900000-0000-7000-8000-000000000090");
    let gk = |field| CellKey::new(TableId::Groove, groove, field);
    let (alice, bob) = (ActorId::from_bytes([1; 16]), ActorId::from_bytes([2; 16]));
    let batch = |n: u8, actor_id, writes| ChangeBatch {
        group_id: None,
        batch_id: EntityId::from_bytes([n; 16]),
        hlc: Hlc {
            wall_ms: n.into(),
            counter: 0,
            actor_id,
        },
        label: "Groove edit".into(),
        assets: Vec::new(),
        writes,
    };

    let create = batch(1, alice, groove_writes(groove));
    assert!(validate_batch(&create, master, alice, 1_000, 200).is_ok());
    assert!(validate_entity_completeness(&create, |_, _| false).is_ok());
    let partial = batch(2, alice, groove_writes(groove)[1..].to_vec());
    assert!(validate_entity_completeness(&partial, |_, _| false).is_err());

    let mut store = CrdtStore::new();
    let created = store.apply_batch(&create).unwrap();
    let song = materialize(&store).0;
    // Without cells for them, the fields that PRD 0020 added have their defaults.
    assert_eq!(song.meta.default_groove_id, None);
    assert_eq!(song.meta.groove_amount_bp, 10_000);
    let g = &song.grooves[&groove];
    assert_eq!((g.name.as_str(), g.base_ticks), ("Swing", 240));
    assert_eq!((g.steps[1].tick_offset, g.velocity_bp), (38, -3_500));

    // Two people change one groove at once: different fields both count, and one field has one
    // winner whatever the order.
    let by_alice = batch(
        3,
        alice,
        vec![
            (gk(groove_field::TIMING_BP), CellValue::U32(4_000)),
            (gk(groove_field::RANDOM_BP), CellValue::U32(0)),
        ],
    );
    let mut by_bob = batch(
        4,
        bob,
        vec![(gk(groove_field::TIMING_BP), CellValue::U32(6_000))],
    );
    by_bob.hlc.wall_ms = 3;
    let mut other = store.clone();
    for edit in [&by_alice, &by_bob] {
        store.apply_batch(edit).unwrap();
    }
    for edit in [&by_bob, &by_alice] {
        other.apply_batch(edit).unwrap();
    }
    let (song, same) = (materialize(&store).0, materialize(&other).0);
    assert_eq!(song.grooves, same.grooves);
    let g = &song.grooves[&groove];
    assert_eq!((g.timing_bp, g.random_bp), (6_000, 0));

    // Undoing the first write of an optional field writes its default.
    let first_use = vec![
        (
            CellKey::new(
                TableId::SongMeta,
                EntityId::NIL,
                song_meta_field::DEFAULT_GROOVE_ID,
            ),
            CellValue::OptEntityId(Some(groove)),
        ),
        (
            CellKey::new(
                TableId::SongMeta,
                EntityId::NIL,
                song_meta_field::GROOVE_AMOUNT_BP,
            ),
            CellValue::U32(5_000),
        ),
        (
            CellKey::new(TableId::Track, master, track_field::GROOVE_MODE),
            CellValue::GrooveMode(GrooveMode::None),
        ),
    ];
    let keys: Vec<_> = first_use.iter().map(|(key, _)| *key).collect();
    let used = store.apply_batch(&batch(5, alice, first_use)).unwrap();
    let hlc = Hlc {
        wall_ms: 100,
        counter: 0,
        actor_id: alice,
    };
    let undo =
        store.build_selective_undo(&used.undo_record, EntityId::from_bytes([6; 16]), hlc, None);
    assert_eq!(undo.skipped_conflicts, 0);
    let defaults = [
        CellValue::OptEntityId(None),
        CellValue::U32(10_000),
        CellValue::GrooveMode(GrooveMode::Inherit),
    ];
    let expected: BTreeMap<_, _> = keys.into_iter().zip(defaults).collect();
    assert_eq!(
        undo.batch.writes.into_iter().collect::<BTreeMap<_, _>>(),
        expected
    );

    // Undoing the creation leaves a tombstone.
    let undo = store.build_selective_undo(
        &created.undo_record,
        EntityId::from_bytes([7; 16]),
        hlc,
        None,
    );
    assert_eq!(
        undo.batch.writes,
        [(gk(groove_field::DELETED), CellValue::Bool(true))]
    );
}
