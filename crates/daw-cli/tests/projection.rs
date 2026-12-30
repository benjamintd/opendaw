//! Lossless round-trip and minimal diffs (ADR 0005 §3, Chunk 8a).

mod common;

use common::{actor, eid};
use daw_cli::diff::{Plan, apply_speculative, diff, plan};
use daw_cli::parse::slot_ranks;
use daw_cli::project::{Files, project, view};
use daw_crdt::dst::SimRng;
use daw_crdt::{
    CellKey, CellValue, CrdtStore, TableId, clip_field, compute_asset_hash, materialize,
    note_field, plugin_field, track_field,
};
use daw_model::plugins::{URI_BUILTIN_DRIVE, drive_model, drive_params};
use daw_model::{
    AssetHash, AudioAsset, AudioCodec, AutomationCurve, AutomationPoint, AutomationTarget, Clip,
    ClipKind, EntityId, FiniteF32, Groove, GrooveMode, GrooveStep, Marker, Note, PluginInstance, Rank, Route, SongState,
    TempoEvent, TimelinePos, Track, TrackKind, find_builtin, takes_sidechain,
};
use std::collections::BTreeMap;

const MASTER: u32 = 1;
const URIS: [&str; 8] = [
    "daw://builtin/eq4",
    "daw://builtin/comp",
    "daw://builtin/delay",
    "daw://builtin/reverb",
    "daw://builtin/synth",
    "daw://builtin/drums",
    "daw://builtin/drive",
    "vendor://un\"known/π",
];

fn seeded() -> CrdtStore {
    CrdtStore::new_seeded(actor(9), eid(MASTER), eid(2))
}

fn asset(tag: u8, frames: u64) -> AudioAsset {
    let mut a = AudioAsset {
        hash: AssetHash::ZERO,
        sample_rate_hz: 48_000,
        channels: 2,
        total_samples: frames,
        chunk_hashes: vec![AssetHash([tag; 32]); frames.div_ceil(96_000) as usize],
        peaks_hash: AssetHash([tag ^ 0xff; 32]),
        codec: AudioCodec::PcmF32Le,
    };
    a.hash = compute_asset_hash(&a);
    a
}

/// A store whose materialized state is exactly `state`.
fn store_of(state: &SongState) -> CrdtStore {
    let mut store = seeded();
    let (base, _) = materialize(&store);
    let writes = diff(&base, &view(&base), state);
    apply_speculative(&mut store, &writes);
    for a in state.audio_assets.values() {
        store.assets.insert(a.hash, a.clone());
    }
    assert_eq!(&materialize(&store).0, state, "test helper must be exact");
    store
}

fn f32_in(rng: &mut SimRng, min: f32, max: f32) -> FiniteF32 {
    let unit = rng.range_u64(0, u64::from(u32::MAX)) as f64 / f64::from(u32::MAX);
    let x = (f64::from(min) + unit * f64::from(max - min)) as f32;
    FiniteF32::new(x.clamp(min, max)).unwrap()
}

fn pick<T: Copy>(rng: &mut SimRng, items: &[T]) -> T {
    items[rng.range_usize(0, items.len())]
}

fn chance(rng: &mut SimRng, percent: u64) -> bool {
    rng.range_u64(1, 100) <= percent
}

fn name(rng: &mut SimRng) -> String {
    const NAMES: [&str; 12] = [
        "Drums",
        "Drums",
        "../../etc/passwd",
        "Gîtare ÉLECTRIQUE 🎸",
        "太鼓",
        "a/b\\c",
        "quote \" # not a comment",
        "tab\tnewline\nid = \"x\"",
        "\u{7f}\u{1}\u{202e}",
        "-",
        "master",
        " padded ",
    ];
    pick(rng, &NAMES).to_string()
}

fn rank(rng: &mut SimRng) -> Rank {
    const DIGITS: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    let mut s: String = (0..rng.range_usize(0, 4))
        .map(|_| pick(rng, DIGITS) as char)
        .collect();
    s.push(pick(rng, &DIGITS[1..]) as char);
    Rank::new(&s).unwrap()
}

/// Random state full of tombstones, dangling references and orphans.
fn random_state(seed: u64) -> SongState {
    let rng = &mut SimRng::from_seed(seed);
    let (mut s, _) = materialize(&seeded());
    s.meta.title = name(rng);
    s.meta.time_sig_num = rng.range_u64(1, 32) as u8;
    s.meta.time_sig_den = pick(rng, &[1, 2, 4, 8, 16, 32]);
    let assets = [asset(1, 200_000), asset(2, 96_000)];
    s.audio_assets = assets.iter().map(|a| (a.hash, a.clone())).collect();
    for i in 0..rng.range_u64(0, 4) as u32 {
        let e = TempoEvent {
            tick: rng.range_u64(0, 20_000),
            bpm_milli: rng.range_u64(20_000, 300_000) as u32,
            curve: daw_model::AutomationCurve::Step,
            deleted: chance(rng, 20),
        };
        s.tempo_events.insert(eid(100 + i), e);
    }
    for i in 0..rng.range_u64(0, 5) as u32 {
        let mut label = name(rng);
        if label.is_empty() {
            label = format!("Section {i}");
        }
        let m = Marker {
            tick: rng.range_u64(0, 30_720),
            name: label,
            color_rgb: rng.range_u64(0, 0xff_ffff) as u32,
            deleted: chance(rng, 20),
        };
        s.markers.insert(eid(200 + i), m);
    }
    let any_groove = |rng: &mut SimRng| eid(300 + rng.range_u64(0, 6) as u32);
    for i in 0..rng.range_u64(0, 5) as u32 {
        let bases = daw_model::limits::VALID_GROOVE_BASE_TICKS;
        let steps = (0..rng.range_u64(1, 8)).map(|_| GrooveStep {
            tick_offset: rng.range_u64(0, 960) as i16 - 480,
            velocity_delta: (rng.range_u64(0, 254) as i16 - 127) as i8,
        });
        let steps = steps.collect();
        let g = Groove {
            name: match rng.range_u64(0, 4) {
                0 => "none".into(),
                1 => "inherit".into(),
                2 => eid(300).to_string(),
                _ => name(rng),
            },
            base_ticks: pick(rng, &bases),
            steps,
            quantize_bp: rng.range_u64(0, 10_000) as u16,
            timing_bp: rng.range_u64(0, 10_000) as u16,
            random_bp: rng.range_u64(0, 10_000) as u16,
            velocity_bp: rng.range_u64(0, 20_000) as i16 - 10_000,
            deleted: chance(rng, 20),
        };
        s.grooves.insert(eid(300 + i), g);
    }
    s.meta.default_groove_id = chance(rng, 50).then(|| any_groove(rng));
    s.meta.groove_amount_bp = rng.range_u64(0, 13_000) as u16;
    let mut tracks = vec![eid(MASTER)];
    for i in 0..rng.range_u64(0, 7) as u32 {
        let id = eid(1_000 + i);
        let output = match rng.range_u64(0, 3) {
            0 => None,
            1 => Some(eid(77_777)),
            _ => Some(pick(rng, &tracks)),
        };
        let t = Track {
            name: name(rng),
            kind: pick(rng, &[TrackKind::Audio, TrackKind::Midi, TrackKind::Bus]),
            rank: rank(rng),
            color_rgb: rng.range_u64(0, 0xff_ffff) as u32,
            gain_db: f32_in(rng, -60.0, 12.0),
            pan: f32_in(rng, -1.0, 1.0),
            mute: chance(rng, 20),
            solo: chance(rng, 10),
            output_track_id: output,
            deleted: chance(rng, 25),
            groove_mode: match rng.range_u64(0, 4) {
                0 => GrooveMode::None,
                1 | 2 => GrooveMode::Custom(any_groove(rng)),
                _ => GrooveMode::Inherit,
            },
        };
        s.tracks.insert(id, t);
        tracks.push(id);
    }
    let any_track = |rng: &mut SimRng| {
        if chance(rng, 5) {
            eid(66_666)
        } else {
            pick(rng, &tracks)
        }
    };
    for i in 0..rng.range_u64(0, 12) as u32 {
        let a = pick(rng, &[0usize, 1]);
        let c = Clip {
            track_id: any_track(rng),
            name: name(rng),
            start: if chance(rng, 50) {
                TimelinePos::Ticks(rng.range_u64(0, 100_000))
            } else {
                TimelinePos::Samples(rng.range_u64(0, 1_000_000))
            },
            mute: chance(rng, 20),
            kind: if chance(rng, 50) {
                ClipKind::Midi {
                    length_ticks: rng.range_u64(1, 50_000),
                    offset_ticks: rng.range_u64(0, 5_000),
                }
            } else {
                ClipKind::Audio {
                    asset_hash: assets[a].hash,
                    asset_offset_samples: rng.range_u64(0, 40_000),
                    length_samples: rng.range_u64(1_000, 50_000),
                    gain_db: f32_in(rng, -60.0, 12.0),
                    fade_in_samples: rng.range_u64(0, 500) as u32,
                    fade_out_samples: rng.range_u64(0, 500) as u32,
                }
            },
            deleted: chance(rng, 20),
        };
        s.clips.insert(eid(2_000 + i), c);
    }
    for i in 0..rng.range_u64(0, 40) as u32 {
        let n = Note {
            // The last ids belong to no clip.
            clip_id: eid(2_000 + rng.range_u64(0, 13) as u32),
            start_tick: rng.range_u64(0, 60_000) as u32,
            length_ticks: rng.range_u64(1, 5_000) as u32,
            pitch: rng.range_u64(0, 127) as u8,
            velocity: rng.range_u64(1, 127) as u8,
            deleted: chance(rng, 20),
        };
        s.notes.insert(eid(6_000 + i), n);
    }
    let mut plugins = vec![];
    for i in 0..rng.range_u64(0, 12) as u32 {
        let id = eid(3_000 + i);
        let uri = pick(rng, &URIS);
        let p = PluginInstance {
            track_id: any_track(rng),
            slot_rank: rank(rng),
            plugin_uri: uri.to_string(),
            bypass: chance(rng, 30),
            deleted: chance(rng, 20),
            sidechain_track_id: chance(rng, 50).then(|| any_track(rng)),
            sidechain_pre_fader: chance(rng, 50),
        };
        s.plugins.insert(id, p);
        plugins.push(id);
        if let Some(d) = find_builtin(uri) {
            for param in d.params.iter() {
                if chance(rng, 40) {
                    let x = f32_in(rng, param.min, param.max);
                    s.plugin_params.insert((id, param.param_id), x);
                }
            }
        }
        for pad in 0..16 {
            if uri == "daw://builtin/drums" && chance(rng, 20) {
                s.pad_samples.insert((id, pad), assets[1].hash);
            }
        }
        if chance(rng, 30) {
            // Ids this version knows nothing about.
            s.plugin_params
                .insert((id, 4_000_000_000), f32_in(rng, -1e9, 1e9));
        }
    }
    let mut routes = vec![];
    for i in 0..rng.range_u64(0, 5) as u32 {
        let r = Route {
            src_track_id: any_track(rng),
            dst_track_id: any_track(rng),
            gain_db: f32_in(rng, -60.0, 12.0),
            pre_fader: chance(rng, 50),
            mute: chance(rng, 20),
            deleted: chance(rng, 20),
        };
        s.routes.insert(eid(4_000 + i), r);
        routes.push(eid(4_000 + i));
    }
    plugins.push(eid(55_555));
    routes.push(eid(44_444));
    for i in 0..rng.range_u64(0, 25) as u32 {
        let target = match rng.range_u64(0, 3) {
            0 => AutomationTarget::TrackGain(any_track(rng)),
            1 => AutomationTarget::TrackPan(any_track(rng)),
            2 => AutomationTarget::PluginParam {
                plugin_id: pick(rng, &plugins),
                param_id: rng.range_u64(0, 12) as u32,
            },
            _ => AutomationTarget::RouteGain(pick(rng, &routes)),
        };
        let a = AutomationPoint {
            target,
            tick: rng.range_u64(0, 10_000),
            value: f32_in(rng, -1.0, 1.0),
            curve: pick(rng, &[AutomationCurve::Linear, AutomationCurve::Step]),
            deleted: chance(rng, 20),
        };
        s.automation_points.insert(eid(5_000 + i), a);
    }
    s
}

fn plan_files(state: &SongState, files: &Files) -> Plan {
    plan(&store_of(state), &[], files).unwrap_or_else(|e| panic!("{e}\n{files:#?}"))
}

#[test]
fn any_state_round_trips_without_a_single_write() {
    for seed in 0..1_500 {
        let state = random_state(seed);
        let files = project(&state);
        let plan = plan_files(&state, &files);
        assert_eq!(plan.writes, vec![], "seed {seed}");
        assert_eq!(plan.desired, state, "seed {seed}");
        assert_eq!(plan.minted, 0);
    }
}

/// Slot ranks may be synthesized differently; only their order matters.
fn normalized(state: &SongState) -> SongState {
    let mut v = view(state);
    let mut order: Vec<_> = v
        .plugins
        .iter()
        .map(|(id, p)| (p.track_id, p.slot_rank.clone(), *id))
        .collect();
    order.sort();
    let mut rank = Rank::first();
    for (_, _, id) in order {
        v.plugins.get_mut(&id).unwrap().slot_rank = rank.clone();
        rank = rank.after().unwrap();
    }
    v
}

#[test]
fn editing_toml_into_any_other_state_reaches_exactly_that_state() {
    for seed in 0..600 {
        let base = random_state(seed);
        // Same id space, so entities are changed, moved, deleted, restored and created.
        let mut wanted = random_state(seed + 1_000_000);
        // Dangling references are only tolerated when they were there before.
        let bus = |t: &Track| !t.deleted && matches!(t.kind, TrackKind::Bus | TrackKind::Master);
        let ok_dst: Vec<EntityId> = wanted
            .tracks
            .iter()
            .filter(|(_, t)| bus(t))
            .map(|(id, _)| *id)
            .collect();
        for t in wanted.tracks.values_mut() {
            t.output_track_id = t.output_track_id.filter(|id| ok_dst.contains(id));
        }
        let grooves = view(&wanted).grooves;
        for t in wanted.tracks.values_mut() {
            if matches!(t.groove_mode, GrooveMode::Custom(id) if !grooves.contains_key(&id)) {
                t.groove_mode = GrooveMode::None;
            }
        }
        let default = &mut wanted.meta.default_groove_id;
        *default = default.filter(|id| grooves.contains_key(id));
        let kinds: BTreeMap<EntityId, TrackKind> = wanted
            .tracks
            .iter()
            .filter(|(_, t)| !t.deleted)
            .map(|(id, t)| (*id, t.kind))
            .collect();
        wanted.clips.retain(|_, c| {
            let kind = match c.kind {
                ClipKind::Audio { .. } => TrackKind::Audio,
                ClipKind::Midi { .. } => TrackKind::Midi,
            };
            kinds.get(&c.track_id) == Some(&kind)
        });
        for c in wanted.clips.values_mut() {
            if let (ClipKind::Midi { .. }, TimelinePos::Samples(s)) = (&c.kind, c.start) {
                c.start = TimelinePos::Ticks(s % 100_000);
            }
        }
        wanted
            .routes
            .retain(|_, r| ok_dst.contains(&r.dst_track_id) && r.src_track_id != eid(MASTER));
        wanted
            .automation_points
            .retain(|_, a| !matches!(a.target, AutomationTarget::PluginParam { .. }));
        let mut per_track: BTreeMap<EntityId, usize> = BTreeMap::new();
        wanted.plugins.retain(|_, p| {
            let n = per_track.entry(p.track_id).or_default();
            *n += 1;
            *n <= 8
        });
        for p in wanted.plugins.values_mut() {
            p.sidechain_track_id = p
                .sidechain_track_id
                .filter(|id| kinds.contains_key(id) && takes_sidechain(&p.plugin_uri));
        }

        let plan = plan(&store_of(&base), &[], &project(&wanted))
            .unwrap_or_else(|e| panic!("seed {seed}: {e}"));
        // Reviving a deleted track also revives its orphans, which TOML never showed and so
        // must not tombstone (ADR 0005 §2.2.3). Everything else matches exactly.
        // A track without notes that inherits has no `groove` line, which changes nothing.
        for (id, t) in &mut wanted.tracks {
            if t.kind != TrackKind::Midi
                && t.groove_mode == GrooveMode::Inherit
                && let Some(before) = base.tracks.get(id)
            {
                t.groove_mode = before.groove_mode;
            }
        }
        let mut reached = plan.desired.clone();
        let (seen, target) = (view(&base), view(&wanted));
        reached
            .clips
            .retain(|id, _| target.clips.contains_key(id) || seen.clips.contains_key(id));
        reached
            .notes
            .retain(|id, _| target.notes.contains_key(id) || seen.notes.contains_key(id));
        reached
            .plugins
            .retain(|id, _| target.plugins.contains_key(id) || seen.plugins.contains_key(id));
        reached
            .routes
            .retain(|id, _| target.routes.contains_key(id) || seen.routes.contains_key(id));
        reached.automation_points.retain(|id, _| {
            target.automation_points.contains_key(id) || seen.automation_points.contains_key(id)
        });
        assert_eq!(normalized(&reached), normalized(&wanted), "seed {seed}");
    }
}

/// Audio tracks "A" and "B" with one clip and plugins, a bus, a send and automation.
fn demo() -> SongState {
    let (mut s, _) = materialize(&seeded());
    let a = asset(1, 200_000);
    s.audio_assets.insert(a.hash, a.clone());
    let master = eid(MASTER);
    let mut r = Rank::first();
    for (id, name, kind) in [
        (10, "A", TrackKind::Audio),
        (11, "B", TrackKind::Audio),
        (12, "Bus", TrackKind::Bus),
    ] {
        r = r.after().unwrap();
        let t = Track {
            name: name.into(),
            kind,
            rank: r.clone(),
            color_rgb: 0x12_3456,
            gain_db: FiniteF32::ZERO,
            pan: FiniteF32::ZERO,
            mute: false,
            solo: false,
            output_track_id: Some(master),
            deleted: false,
            groove_mode: daw_model::GrooveMode::Inherit,
        };
        s.tracks.insert(eid(id), t);
    }
    let clip = Clip {
        track_id: eid(10),
        name: "Take".into(),
        start: TimelinePos::Ticks(960),
        mute: false,
        kind: ClipKind::Audio {
            asset_hash: a.hash,
            asset_offset_samples: 0,
            length_samples: 1_000,
            gain_db: FiniteF32::ZERO,
            fade_in_samples: 0,
            fade_out_samples: 0,
        },
        deleted: false,
    };
    s.clips.insert(eid(20), clip);
    let mut r = Rank::first();
    for (id, uri) in [(30, URIS[0]), (31, URIS[1]), (32, URIS[2])] {
        let p = PluginInstance {
            track_id: eid(10),
            slot_rank: r.clone(),
            plugin_uri: uri.into(),
            bypass: false,
            deleted: false,
            sidechain_track_id: None,
            sidechain_pre_fader: false,
        };
        s.plugins.insert(eid(id), p);
        r = r.after().unwrap();
    }
    let key = &find_builtin(URIS[0]).unwrap().params[0];
    s.plugin_params
        .insert((eid(30), key.param_id), FiniteF32::new(key.max).unwrap());
    let route = Route {
        src_track_id: eid(10),
        dst_track_id: eid(12),
        gain_db: FiniteF32::ZERO,
        pre_fader: false,
        mute: false,
        deleted: false,
    };
    s.routes.insert(eid(40), route);
    let point = AutomationPoint {
        target: AutomationTarget::RouteGain(eid(40)),
        tick: 0,
        value: FiniteF32::ZERO,
        curve: AutomationCurve::Step,
        deleted: false,
    };
    s.automation_points.insert(eid(50), point);
    s
}

fn file<'a>(files: &'a mut Files, prefix: &str) -> &'a mut String {
    files
        .iter_mut()
        .find(|(k, _)| k.starts_with(prefix))
        .map(|(_, v)| v)
        .unwrap()
}

fn replace(files: &mut Files, prefix: &str, from: &str, to: &str) {
    let text = file(files, prefix);
    assert!(text.contains(from), "{from:?} not in\n{text}");
    *text = text.replacen(from, to, 1);
}

/// Cuts the `[[kind]]` block containing `needle` out of `text`.
fn cut(text: &mut String, kind: &str, needle: &str) -> String {
    let at = text.find(needle).unwrap();
    let start = text[..at].rfind(&format!("\n[[{kind}]]")).unwrap();
    let end = text[at..].find("\n[[").map_or(text.len(), |n| at + n);
    let block = text[start..end].to_string();
    text.replace_range(start..end, "");
    block
}

#[test]
fn gain_edit_is_one_write() {
    let s = demo();
    let mut files = project(&s);
    replace(&mut files, "tracks/a-", "gain_db = 0.0", "gain_db = -3");
    let key = CellKey::new(TableId::Track, eid(10), track_field::GAIN_DB);
    let value = CellValue::FiniteF32(FiniteF32::new(-3.0).unwrap());
    assert_eq!(plan_files(&s, &files).writes, vec![(key, value)]);
}

#[test]
fn notes_are_one_line_and_one_write_each() {
    let mut s = demo();
    let mut keys = s.tracks[&eid(11)].clone();
    keys.kind = TrackKind::Midi;
    keys.name = "Keys".into();
    s.tracks.insert(eid(13), keys);
    let mut clip = s.clips[&eid(20)].clone();
    clip.track_id = eid(13);
    clip.kind = ClipKind::Midi {
        length_ticks: 3_840,
        offset_ticks: 0,
    };
    s.clips.insert(eid(21), clip);
    // Ids run against time, so the order in the file has to come from the notes.
    for i in 0..3u32 {
        let note = Note {
            clip_id: eid(21),
            start_tick: 960 - 240 * i,
            length_ticks: 240,
            pitch: 60,
            velocity: 100,
            deleted: false,
        };
        s.notes.insert(eid(60 + i), note);
    }
    let mut files = project(&s);
    let lines: Vec<String> = file(&mut files, "tracks/keys-")
        .lines()
        .filter(|l| l.contains("pitch"))
        .map(str::to_string)
        .collect();
    assert_eq!(lines.len(), 3);
    assert!(lines[0].contains("start_tick = 480,") && lines[2].contains("start_tick = 960,"));

    let key = |i| CellKey::new(TableId::Note, eid(i), note_field::NOTE);
    let first = s.notes[&eid(62)];
    // One edited, one removed.
    replace(&mut files, "tracks/keys-", "pitch = 60", "pitch = 64");
    replace(&mut files, "tracks/keys-", &format!("{}\n", lines[2]), "");
    let last = s.notes[&eid(60)];
    let edited = Note { pitch: 64, ..first };
    let removed = Note {
        deleted: true,
        ..last
    };
    assert_eq!(
        plan_files(&s, &files).writes,
        vec![
            (key(62), CellValue::Note(edited)),
            (key(60), CellValue::Note(removed)),
        ]
    );

    // A new note needs no id. Deleting the clip does not write its notes.
    let mut files = project(&s);
    replace(
        &mut files,
        "tracks/keys-",
        "notes = [\n",
        "notes = [\n  { start_tick = 1, length_ticks = 2, pitch = 3, velocity = 4 },\n",
    );
    let plan = plan_files(&s, &files);
    assert_eq!((plan.minted, plan.writes.len()), (1, 1));
    let mut files = project(&s);
    let text = file(&mut files, "tracks/keys-");
    text.truncate(text.find("\n[[clips]]").unwrap());
    let deleted = CellKey::new(TableId::Clip, eid(21), clip_field::DELETED);
    assert_eq!(
        plan_files(&s, &files).writes,
        vec![(deleted, CellValue::Bool(true))]
    );
}

#[test]
fn moving_a_clip_between_files_is_one_track_id_write() {
    let s = demo();
    let mut files = project(&s);
    let block = cut(file(&mut files, "tracks/a-"), "clips", "Take");
    file(&mut files, "tracks/b-").push_str(&block);
    let key = CellKey::new(TableId::Clip, eid(20), clip_field::TRACK_ID);
    let value = CellValue::EntityId(eid(11));
    assert_eq!(plan_files(&s, &files).writes, vec![(key, value)]);
}

#[test]
fn moving_a_plugin_keeps_ranks_that_still_fit() {
    let s = demo();
    // To an empty track: only the owner changes.
    let mut files = project(&s);
    let block = cut(
        file(&mut files, "tracks/a-"),
        "plugins",
        &eid(31).to_string(),
    );
    file(&mut files, "tracks/b-").push_str(&block);
    let key = CellKey::new(TableId::Plugin, eid(31), plugin_field::TRACK_ID);
    let value = CellValue::EntityId(eid(11));
    assert_eq!(plan_files(&s, &files).writes, vec![(key, value)]);

    // First to last within the chain: one new rank.
    let mut files = project(&s);
    let text = file(&mut files, "tracks/a-");
    let block = cut(text, "plugins", &eid(30).to_string());
    let routes = text.find("\n[[routes]]").unwrap();
    text.insert_str(routes, &block);
    let plan = plan_files(&s, &files);
    assert_eq!(plan.writes.len(), 1, "{:?}", plan.writes);
    let key = CellKey::new(TableId::Plugin, eid(30), plugin_field::SLOT_RANK);
    assert_eq!(plan.writes[0].0, key);
    assert!(plan.desired.plugins[&eid(30)].slot_rank > plan.desired.plugins[&eid(32)].slot_rank);
}

#[test]
fn removing_a_param_line_unsets_it() {
    let s = demo();
    let mut files = project(&s);
    let param = &find_builtin(URIS[0]).unwrap().params[0];
    let text = file(&mut files, "tracks/a-");
    *text = text
        .lines()
        .filter(|l| !l.starts_with(&format!("{} = ", param.key)))
        .map(|l| format!("{l}\n"))
        .collect();
    let key = CellKey::new(TableId::PluginParam, eid(30), param.param_id);
    assert_eq!(plan_files(&s, &files).writes, vec![(key, CellValue::Unset)]);
}

#[test]
fn deleting_files_tombstones_only_what_they_held() {
    let s = demo();
    let mut files = project(&s);
    files.retain(|k, _| !k.starts_with("automation/"));
    let writes = plan_files(&s, &files).writes;
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0].0.entity_id, eid(50));
    assert_eq!(writes[0].1, CellValue::Bool(true));
}

#[test]
fn identity_ignores_filenames_and_new_entities_get_ids_and_defaults() {
    let s = demo();
    let mut files = project(&s);
    let name = files
        .keys()
        .find(|k| k.starts_with("tracks/a-"))
        .unwrap()
        .clone();
    let text = files.remove(&name).unwrap();
    files.insert("tracks/renamed.toml".into(), text);
    let hash = s.audio_assets.keys().next().unwrap();
    files.insert(
        "tracks/new.toml".into(),
        format!(
            "name = \"New\"\n[[clips]]\nstart_samples = 5\nasset_hash = \"{hash}\"\nasset_offset_samples = 50\n\
             [[plugins]]\nplugin_uri = \"daw://builtin/eq4\"\n[[routes]]\ndst_track = \"Bus\"\n"
        ),
    );
    let plan = plan_files(&s, &files);
    assert_eq!(plan.minted, 4);
    let (id, t) = plan
        .desired
        .tracks
        .iter()
        .find(|(_, t)| t.name == "New")
        .unwrap();
    assert_eq!(t.output_track_id, Some(eid(MASTER)));
    assert!(
        s.tracks
            .values()
            .all(|old| old.kind == TrackKind::Master || old.rank < t.rank)
    );
    assert_eq!(id.0[6] >> 4, 7, "UUIDv7");
    let c = plan
        .desired
        .clips
        .values()
        .find(|c| c.track_id == *id)
        .unwrap();
    let ClipKind::Audio { length_samples, .. } = c.kind else {
        panic!("an audio clip");
    };
    assert_eq!(length_samples, 200_000 - 50);
    let r = plan
        .desired
        .routes
        .values()
        .find(|r| r.src_track_id == *id)
        .unwrap();
    assert_eq!(r.dst_track_id, eid(12));
    // Writing the ids back makes the edit stable.
    let again = plan_files(&s, &project(&plan.desired));
    assert_eq!((again.minted, again.writes.len()), (0, plan.writes.len()));
}

#[test]
fn choices_are_written_as_labels_and_read_as_labels_or_numbers() {
    let mut s = demo();
    s.plugins.get_mut(&eid(30)).unwrap().plugin_uri = URI_BUILTIN_DRIVE.into();
    s.plugin_params.clear();
    s.plugin_params.insert(
        (eid(30), drive_params::MODEL),
        FiniteF32::new(drive_model::TUBE as f32).unwrap(),
    );
    let files = project(&s);
    let text = file(&mut files.clone(), "tracks/a-").clone();
    assert!(text.contains("\nmodel = \"Tube\"\n"), "{text}");
    assert!(plan_files(&s, &files).writes.is_empty());

    let key = CellKey::new(TableId::PluginParam, eid(30), drive_params::MODEL);
    let fuzz = CellValue::FiniteF32(FiniteF32::new(drive_model::FUZZ as f32).unwrap());
    for value in ["\"Fuzz\"", "\"fuzz\"", "3", "3.0"] {
        let mut files = files.clone();
        replace(&mut files, "tracks/a-", "\"Tube\"", value);
        assert_eq!(plan_files(&s, &files).writes, vec![(key, fuzz.clone())]);
    }
    let mut files = files.clone();
    replace(&mut files, "tracks/a-", "\"Tube\"", "\"Mesa\"");
    let error = format!("{:?}", plan(&store_of(&s), &[], &files).unwrap_err());
    assert!(error.contains("Clean, Crunch, Tube, Fuzz"), "{error}");

    // Between two choices there is no label, and nothing may get lost.
    s.plugin_params
        .insert((eid(30), drive_params::MODEL), FiniteF32::new(1.5).unwrap());
    let mut files = project(&s);
    assert!(file(&mut files, "tracks/a-").contains("\nmodel = 1.5\n"));
    s.plugin_params.clear();
    let mut files = project(&s);
    let default = "# model = \"Crunch\"  # default (Clean | Crunch | Tube | Fuzz)";
    assert!(file(&mut files, "tracks/a-").contains(default));
}

#[test]
fn invalid_edits_are_rejected_with_their_location() {
    let s = demo();
    let id_a = eid(10);
    let id_b = format!("id = \"{}\"", eid(11));
    let cases: Vec<(&str, &str, String, &str)> = vec![
        (
            "tracks/a-",
            "gain_db = 0.0",
            "gain_db = 99.0".into(),
            "gain_db",
        ),
        (
            "tracks/a-",
            "gain_db = 0.0",
            "gain_db = nan".into(),
            "finite",
        ),
        (
            "tracks/a-",
            "gain_db = 0.0\n",
            String::new(),
            "missing required field",
        ),
        (
            "tracks/a-",
            "mute = false",
            "mute = false\nmuet = true".into(),
            "unknown key",
        ),
        (
            "tracks/a-",
            "start_ticks = 960",
            "start_ticks = -1".into(),
            "out of range",
        ),
        (
            "tracks/a-",
            "start_ticks = 960",
            "start_ticks = 1\nstart_samples = 1".into(),
            "not both",
        ),
        (
            "tracks/a-",
            "start_ticks = 960\n",
            String::new(),
            "start_ticks or start_samples",
        ),
        (
            "tracks/a-",
            "length_samples = 1000",
            "length_samples = 999999".into(),
            "exceeds the asset",
        ),
        (
            "tracks/a-",
            "output_track_id",
            "output_track = \"Bus\"\noutput_track_id".into(),
            "not both",
        ),
        (
            "tracks/a-",
            "output_track_id = \"11",
            "output_track_id = \"21".into(),
            "not an active bus",
        ),
        (
            "tracks/a-",
            "kind = \"audio\"",
            "kind = \"master\"".into(),
            "master",
        ),
        ("tracks/b-", &id_b, format!("id = \"{id_a}\""), "duplicate"),
        (
            "tracks/master",
            "kind = \"master\"",
            "kind = \"bus\"".into(),
            "master",
        ),
        ("song.toml", "ppq = 960", "ppq = 480".into(), "ppq"),
        (
            "song.toml",
            "time_sig_den = 4",
            "time_sig_den = 3".into(),
            "time_sig_den",
        ),
        ("song.toml", "title = ", "title = = ".into(), "song.toml"),
        (
            "automation/a-",
            "route = \"11",
            "route = \"21".into(),
            "not in this workspace",
        ),
    ];
    let store = store_of(&s);
    for (prefix, from, to, expected) in cases {
        let mut files = project(&s);
        replace(&mut files, prefix, from, &to);
        let e = plan(&store, &[], &files).expect_err(expected);
        assert_eq!(e.exit as u8, 2, "{expected}");
        assert!(e.to_string().contains(expected), "{expected:?} not in {e}");
    }
    let mut files = project(&s);
    files.remove("tracks/master.toml");
    assert_eq!(
        plan(&store, &[], &files).unwrap_err().code,
        "immutable_field"
    );
}

#[test]
fn ambiguous_track_names_are_rejected() {
    let mut s = demo();
    s.tracks.get_mut(&eid(11)).unwrap().name = "Bus".into();
    s.tracks.get_mut(&eid(11)).unwrap().kind = TrackKind::Bus;
    let mut files = project(&s);
    files.insert(
        "tracks/x.toml".into(),
        "name = \"X\"\noutput_track = \"Bus\"\n".into(),
    );
    let e = plan(&store_of(&s), &[], &files).unwrap_err();
    assert!(e.message.contains("2 tracks are named"), "{e}");
}

#[test]
fn a_cycle_is_a_diagnostic_and_not_an_error() {
    let mut s = demo();
    s.tracks.get_mut(&eid(11)).unwrap().kind = TrackKind::Bus;
    let mut files = project(&s);
    let (master, b) = (eid(MASTER).to_string(), eid(11).to_string());
    replace(&mut files, "tracks/bus-", &master, &b);
    replace(&mut files, "tracks/b-", &master, &eid(12).to_string());
    let plan = plan_files(&s, &files);
    let d = plan
        .diagnostics
        .iter()
        .find(|d| d.code == "cycle_suppressed")
        .unwrap();
    assert!(!d.pre_existing);
}

#[test]
fn a_sidechain_is_a_track_name_or_id_and_a_tap() {
    let s = demo();
    let mut files = project(&s);
    let comp = "plugin_uri = \"daw://builtin/comp\"\n";
    let with = |lines: &str| format!("{comp}{lines}");
    replace(&mut files, "tracks/a-", comp, &with("sidechain = \"B\"\n"));
    let key = |field| CellKey::new(TableId::Plugin, eid(31), field);
    let source = (
        key(plugin_field::SIDECHAIN_TRACK_ID),
        CellValue::OptEntityId(Some(eid(11))),
    );
    let after = plan_files(&s, &files);
    assert_eq!(after.writes, vec![source.clone()]);

    let mut files = project(&after.desired);
    let text = file(&mut files, "tracks/a-").clone();
    let id = eid(11);
    let lines = format!("sidechain = \"{id}\" # \"B\"\nsidechain_tap = \"post\"\n");
    assert!(text.contains(&lines), "{text}");
    replace(&mut files, "tracks/a-", "= \"post\"", "= \"pre\"");
    let pre = (
        key(plugin_field::SIDECHAIN_PRE_FADER),
        CellValue::Bool(true),
    );
    let plan_pre = plan_files(&after.desired, &files);
    assert_eq!(plan_pre.writes, vec![pre]);

    // The source goes away: the plugin keeps it, with a diagnostic.
    let mut files = project(&after.desired);
    files.retain(|name, _| !name.starts_with("tracks/b-"));
    let gone = plan_files(&after.desired, &files);
    let codes: Vec<_> = gone.diagnostics.iter().map(|d| d.code).collect();
    assert_eq!(codes, ["invalid_route_target"]);

    // Without the lines there is no sidechain.
    let mut files = project(&after.desired);
    replace(&mut files, "tracks/a-", &lines, "");
    let off = (source.0, CellValue::OptEntityId(None));
    assert_eq!(plan_files(&after.desired, &files).writes, vec![off]);

    for (uri, lines) in [
        ("daw://builtin/comp", "sidechain = \"Nobody\"\n"),
        (
            "daw://builtin/comp",
            "sidechain = \"B\"\nsidechain_tap = \"mid\"\n",
        ),
        ("daw://builtin/eq4", "sidechain = \"B\"\n"),
    ] {
        let mut files = project(&s);
        let line = format!("plugin_uri = \"{uri}\"\n");
        replace(&mut files, "tracks/a-", &line, &format!("{line}{lines}"));
        assert!(plan(&store_of(&s), &[], &files).is_err(), "{uri} {lines}");
    }
}

#[test]
fn garbage_toml_never_panics() {
    let s = demo();
    let store = store_of(&s);
    let files = project(&s);
    let rng = &mut SimRng::from_seed(7);
    for _ in 0..3_000 {
        let mut files = files.clone();
        let i = rng.range_usize(0, files.len());
        let text = files.values_mut().nth(i).unwrap();
        let mut bytes = text.clone().into_bytes();
        for _ in 0..rng.range_usize(1, 6) {
            if bytes.is_empty() {
                break;
            }
            let at = rng.range_usize(0, bytes.len());
            match rng.range_u64(0, 2) {
                0 => bytes[at] = pick(rng, b"\"=[]{}#.-0918ae\n "),
                1 => drop(bytes.remove(at)),
                _ => bytes.truncate(at.max(1)),
            }
        }
        *text = String::from_utf8_lossy(&bytes).into_owned();
        if let Err(e) = plan(&store, &[], &files) {
            assert_eq!(e.exit as u8, 2);
        }
    }
}

#[test]
fn slot_ranks_follow_any_order_and_keep_the_most_existing_ranks() {
    let rng = &mut SimRng::from_seed(3);
    for _ in 0..2_000 {
        let n = rng.range_usize(0, 9);
        let chain: Vec<(EntityId, Option<Rank>, bool)> = (0..n)
            .map(|i| {
                let old = chance(rng, 80).then(|| rank(rng));
                (
                    eid(rng.range_u64(0, 1_000) as u32 * 16 + i as u32),
                    old,
                    chance(rng, 50),
                )
            })
            .collect();
        let ranks = slot_ranks(&chain).unwrap();
        let keys: Vec<_> = ranks.iter().zip(&chain).map(|(r, c)| (r, c.0)).collect();
        assert!(
            keys.windows(2).all(|w| w[0] < w[1]),
            "{chain:?} -> {ranks:?}"
        );
        let old: Vec<_> = chain
            .iter()
            .map(|c| c.1.as_ref().map(|r| (r, c.0)))
            .collect();
        if old.iter().all(Option::is_some) && old.windows(2).all(|w| w[0] < w[1]) {
            assert!(
                ranks
                    .iter()
                    .zip(&chain)
                    .all(|(r, c)| Some(r) == c.1.as_ref())
            );
        }
    }
}

/// Bars, beats, names and BPM go in, the exact form comes out, and it means the same.
#[test]
fn musical_words_are_read_and_the_exact_form_is_written() {
    let mut s = demo();
    s.meta.time_sig_num = 6;
    s.meta.time_sig_den = 8;
    let store = store_of(&s);
    let mut files = project(&s);
    // The bar length comes from the time signature of the same edit: 7/8 is 3,360 ticks.
    replace(
        &mut files,
        "song.toml",
        "time_sig_num = 6",
        "time_sig_num = 7",
    );
    file(&mut files, "song.toml").push_str("\n[[tempo_events]]\nbar = 3\nbpm = 92.5\n");
    replace(
        &mut files,
        "tracks/a-",
        "start_ticks = 960",
        "start_bar = 2.5",
    );
    let point = file(&mut files, "automation/a-");
    *point = point.replacen("tick = 0", "bar = 2", 1);
    files.insert(
        "tracks/drums.toml".into(),
        r#"name = "Drums"
kind = "midi"

[[plugins]]
plugin_uri = "daw://builtin/drums"

[[clips]]
name = "Beat"
start_bar = 3
length_bars = 2
notes = [
  { start_beat = 0, length_beats = 0.25, pitch = "kick", velocity = 110 },
  { start_beat = 1.3333, length_beats = 0.5, pitch = "hat_open", velocity = 90 },
  { start_beat = 2, length_beats = 1, pitch = "D4", velocity = 90 },
]
"#
        .into(),
    );
    let p = plan(&store, &[], &files).unwrap();
    let v = view(&p.desired);
    assert!(
        v.tempo_events
            .values()
            .any(|t| (t.tick, t.bpm_milli) == (6_720, 92_500))
    );
    assert_eq!(v.clips[&eid(20)].start, TimelinePos::Ticks(5_040));
    assert_eq!(v.automation_points[&eid(50)].tick, 3_360);
    let (_, beat) = v.clips.iter().find(|(_, c)| c.name == "Beat").unwrap();
    assert_eq!(beat.start, TimelinePos::Ticks(6_720));
    assert!(matches!(
        beat.kind,
        ClipKind::Midi {
            length_ticks: 6_720,
            ..
        }
    ));
    let mut notes: Vec<_> = v
        .notes
        .values()
        .map(|n| (n.start_tick, n.length_ticks, n.pitch))
        .collect();
    notes.sort_unstable();
    assert_eq!(notes, [(0, 240, 36), (1_280, 480, 46), (1_920, 960, 62)]);

    // What is written has none of the words, and reads back as the same song.
    let written = project(&v);
    let all: String = written.values().map(String::as_str).collect();
    for word in ["bar", "beat", "bpm = ", "\"kick\""] {
        assert!(!all.contains(word), "{word} in\n{all}");
    }
    let again = plan(&p.desired_store, &[], &written).unwrap();
    assert_eq!(again.writes, []);
}

#[test]
fn musical_words_that_make_no_sense_name_the_entity() {
    let s = demo();
    let store = store_of(&s);
    let clip = |start: &str, length: &str, note: &str| {
        format!(
            "name = \"Keys\"\nkind = \"midi\"\n[[clips]]\nname = \"Riff\"\n{start}\n{length}\nnotes = [{{ {note}, velocity = 90 }}]\n"
        )
    };
    let note = "start_beat = 0, length_beats = 1, pitch = 60";
    let cases = [
        (
            clip("start_bar = 1\nstart_ticks = 0", "length_bars = 1", note),
            "set start_ticks or start_bar, not both for \"Riff\"",
        ),
        (
            clip("start_bar = 1\nstart_samples = 0", "length_bars = 1", note),
            "set start_bar or start_samples, not both",
        ),
        (
            clip("start_bar = 1", "length_bars = 1\nlength_ticks = 1", note),
            "set length_ticks or length_bars, not both",
        ),
        (
            clip("start_bar = 0", "length_bars = 1", note),
            "numbered from 1",
        ),
        (clip("start_bar = nan", "length_bars = 1", note), "finite"),
        (clip("start_bar = 1", "length_bars = -1", note), "negative"),
        (
            clip("start_bar = 1e9", "length_bars = 1", note),
            "maximum song length",
        ),
        (
            clip(
                "start_bar = 1",
                "length_bars = 1",
                "start_beat = 0, start_tick = 0, length_beats = 1, pitch = 60",
            ),
            "clips[0].notes[0]",
        ),
        (
            clip(
                "start_bar = 1",
                "length_bars = 1",
                "start_beat = 0, length_beats = 1, pitch = \"H4\"",
            ),
            "\"C4\" is 60",
        ),
        (
            clip(
                "start_bar = 1",
                "length_bars = 1",
                "start_beat = 0, length_beats = 1, pitch = \"kick\"",
            ),
            "is a drum",
        ),
    ];
    for (text, expected) in cases {
        let mut files = project(&s);
        files.insert("tracks/keys.toml".into(), text);
        let e = plan(&store, &[], &files).expect_err(expected);
        assert!(e.to_string().contains(expected), "{expected:?} not in {e}");
    }
}
