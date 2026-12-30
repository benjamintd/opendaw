//! In-process mock of the Song Durable Object HTTP API plus helpers to run the real binary.
//! Mirrors `workers/sync-server/src/{index,song-do,blobs}.ts`.
#![allow(dead_code)]

use daw_cli::chunks::CACHE_ENV;
use daw_crdt::{
    ActorKind, BatchAck, BatchApplyResult, CellEntry, CellKey, CellValue, ChangeBatch, CrdtStore,
    Delta, Hlc, HlcClock, MAX_BATCHES_PER_GROUP, MAX_CHUNK_BYTES, MAX_CLOCK_DRIFT_MS, UndoRecord,
    batch_warnings, validate_batch_json, validate_entity_completeness,
};
use daw_model::{ActorId, EntityId};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::str::FromStr;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

pub const SONG: &str = "song-1";
pub const EDITOR: &str = "daw_agent_editor-secret";
/// Another editor, as after a token was replaced.
pub const NEW_EDITOR: &str = "daw_agent_new-editor-secret";
pub const VIEWER: &str = "daw_agent_viewer-secret";
pub const ASSET_TOKEN: &str = "daw_asset_short-lived-secret";

pub fn actor(tag: u8) -> ActorId {
    ActorId([tag; 16])
}

pub fn eid(tag: u32) -> EntityId {
    let mut b = [0x11; 16];
    b[12..].copy_from_slice(&tag.to_be_bytes());
    EntityId(b)
}

struct Entry {
    seq: u64,
    batch: ChangeBatch,
    requested_by: ActorId,
    kind: ActorKind,
    applied_count: u32,
    skipped: u32,
    undo: UndoRecord,
}

pub struct Song {
    pub store: CrdtStore,
    cell_seq: BTreeMap<CellKey, u64>,
    asset_seq: BTreeMap<daw_model::AssetHash, u64>,
    pub head: u64,
    history: Vec<Entry>,
    server_clock: HlcClock,
    last_hlc: HashMap<ActorId, (u64, u16)>,
    pub blobs: HashMap<String, Vec<u8>>,
    pub master: EntityId,
    /// Added to the wall clock.
    pub clock_offset_ms: i64,
    /// Cells per sync page, to exercise pagination.
    pub page_cells: usize,
    /// Commit the next N batches but close the connection instead of answering.
    pub drop_acks: usize,
    /// Take this many more batches, then close the connection without committing.
    pub offline_after: Option<usize>,
    /// Commit the Nth batch from now, but close the connection instead of answering.
    pub drop_ack_of: Option<usize>,
    /// Warnings sent so far.
    pub warned: usize,
    /// Answer like a server from before PRD 0017 §3.6.
    pub without_warnings: bool,
    /// Answer the next N requests with this raw body and status.
    pub garbage: Vec<(u16, String)>,
    pub requests: Vec<String>,
    /// Plugin catalog that the site claims to have.
    pub catalog_hash: Option<String>,
    /// Runs once while the next batch is being handled.
    pub during_batch: Option<Box<dyn FnOnce() + Send>>,
}

type Reply = (u16, Vec<u8>);

fn ok(value: Value) -> Reply {
    (200, value.to_string().into_bytes())
}

fn error(status: u16, code: &str, message: &str) -> Reply {
    let body = json!({ "server_now_ms": null, "min_hlc": null, "code": code, "message": message });
    (status, body.to_string().into_bytes())
}

impl Song {
    fn new() -> Self {
        let (server, master, tempo) = (actor(0xEE), eid(1), eid(2));
        let mut store = CrdtStore::new_seeded(server, master, tempo);
        let key = CellKey::new(
            daw_crdt::TableId::SongMeta,
            EntityId::NIL,
            daw_crdt::song_meta_field::TITLE,
        );
        store.cells.get_mut(&key).unwrap().value = CellValue::Str("Untitled Song".into());
        Self {
            cell_seq: store.cells.keys().map(|k| (*k, 1)).collect(),
            asset_seq: BTreeMap::new(),
            store,
            head: 1,
            history: Vec::new(),
            server_clock: HlcClock::new(server),
            last_hlc: HashMap::new(),
            blobs: HashMap::new(),
            master,
            clock_offset_ms: 0,
            page_cells: 2_048,
            drop_acks: 0,
            offline_after: None,
            drop_ack_of: None,
            warned: 0,
            without_warnings: false,
            garbage: Vec::new(),
            requests: Vec::new(),
            catalog_hash: None,
            during_batch: None,
        }
    }

    pub fn now_ms(&self) -> u64 {
        let wall = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
        (wall.as_millis() as u64).saturating_add_signed(self.clock_offset_ms)
    }

    /// A collaborator's edit, stamped `ahead_ms` from now.
    pub fn collaborator_edit(&mut self, writes: Vec<(CellKey, CellValue)>, ahead_ms: u64) {
        let who = actor(0xC0);
        let batch = ChangeBatch {
            group_id: None,
            batch_id: eid(0x9000 + self.head as u32),
            hlc: Hlc::new(self.now_ms() + ahead_ms, 0, who),
            label: "Collaborator edit".into(),
            assets: vec![],
            writes,
        };
        self.commit(batch, who, ActorKind::Human, 0);
    }

    fn commit(
        &mut self,
        batch: ChangeBatch,
        by: ActorId,
        kind: ActorKind,
        skipped: u32,
    ) -> BatchAck {
        let BatchApplyResult {
            applied_count,
            winning_cells,
            winning_assets,
            superseded_cells,
            undo_record,
        } = self.store.apply_batch(&batch).unwrap();
        let batch_id = batch.batch_id;
        if applied_count > 0 {
            self.head += 1;
            for c in winning_cells {
                self.cell_seq.insert(c.key, self.head);
            }
            for a in winning_assets {
                self.asset_seq.insert(a.hash, self.head);
            }
            self.history.push(Entry {
                seq: self.head,
                batch,
                requested_by: by,
                kind,
                applied_count,
                skipped,
                undo: undo_record,
            });
        }
        BatchAck {
            warnings: vec![],
            batch_id,
            server_seq: self.head,
            applied_count,
            superseded_cells,
            skipped_conflicts: skipped,
        }
    }

    fn cached_ack(&self, id: EntityId) -> Option<BatchAck> {
        let e = self.history.iter().find(|e| e.batch.batch_id == id)?;
        Some(BatchAck {
            warnings: vec![],
            batch_id: id,
            server_seq: e.seq,
            applied_count: e.applied_count,
            superseded_cells: vec![],
            skipped_conflicts: e.skipped,
        })
    }

    pub fn delta(&self, since: u64) -> Delta {
        let mut by_seq: BTreeMap<u64, Vec<CellEntry>> = BTreeMap::new();
        for (k, seq) in self.cell_seq.iter().filter(|(_, s)| **s > since) {
            by_seq
                .entry(*seq)
                .or_default()
                .push(self.store.cells[k].clone());
        }
        for seq in self.asset_seq.values().filter(|s| **s > since) {
            by_seq.entry(*seq).or_default();
        }
        let mut delta = Delta {
            from_seq: since,
            to_seq: self.head,
            has_more: false,
            assets: vec![],
            cells: vec![],
        };
        let mut last = since;
        for (seq, cells) in by_seq {
            if last > since && delta.cells.len() + cells.len() > self.page_cells {
                delta.to_seq = last;
                delta.has_more = true;
                return delta;
            }
            delta.cells.extend(cells);
            let assets = self.asset_seq.iter().filter(|(_, s)| **s == seq);
            delta
                .assets
                .extend(assets.map(|(h, _)| self.store.assets[h].clone()));
            last = seq;
        }
        delta
    }

    fn apply(&mut self, who: ActorId, body: &str) -> Reply {
        let now = self.now_ms();
        let parsed: Result<ChangeBatch, _> = serde_json::from_str(body);
        if let Ok(batch) = &parsed
            && let Some(ack) = self.cached_ack(batch.batch_id)
        {
            return ok(json!(ack));
        }
        let skew = |code: &str, message: String| {
            let min = self.last_hlc.get(&who).copied().unwrap_or((0, 0));
            let body = json!({
                "code": code, "message": message, "server_now_ms": now,
                "min_hlc": { "wall_ms": min.0, "counter": min.1, "actor_id": who },
            });
            (409, body.to_string().into_bytes())
        };
        let batch = match validate_batch_json(body, self.master, who, now) {
            Ok(batch) => batch,
            Err(e) => {
                let code = e.sync_error_code().to_string();
                return match code.as_str() {
                    "clock_skew_exceeded" => skew(&code, e.to_string()),
                    "forbidden" => error(403, &code, &e.to_string()),
                    "frame_too_large" => error(413, &code, &e.to_string()),
                    _ => error(422, &code, &e.to_string()),
                };
            }
        };
        assert!(batch.hlc.wall_ms <= now + MAX_CLOCK_DRIFT_MS);
        if let Some(last) = self.last_hlc.get(&who)
            && (batch.hlc.wall_ms, batch.hlc.counter) <= *last
        {
            return skew("clock_skew_exceeded", "HLC is not monotonic".into());
        }
        if let Err(e) =
            validate_entity_completeness(&batch, |t, id| self.store.entity_exists(t, id))
        {
            return error(422, "invalid_batch", &e.to_string());
        }
        if let Some(id) = batch.group_id {
            let members = self.history.iter().filter(|e| e.batch.group_id == Some(id));
            if members.clone().any(|e| e.requested_by != who) {
                return error(422, "invalid_batch", "group_id is in use by someone else");
            }
            if members.count() >= MAX_BATCHES_PER_GROUP {
                return error(422, "limit_exceeded", "too many batches in a group");
            }
        }
        let stamp = (batch.hlc.wall_ms, batch.hlc.counter);
        let keys: Vec<CellKey> = batch.writes.iter().map(|(key, _)| *key).collect();
        let mut ack = self.commit(batch, who, ActorKind::Agent, 0);
        ack.warnings = batch_warnings(&self.store, &keys);
        self.warned += ack.warnings.len();
        if ack.applied_count > 0 {
            self.last_hlc.insert(who, stamp);
        }
        let mut reply = json!(ack);
        if self.without_warnings {
            reply.as_object_mut().unwrap().remove("warnings");
        }
        ok(reply)
    }

    fn revert(&mut self, who: ActorId, target: &str, body: &Value) -> Reply {
        let Some(new_id) = body["new_batch_id"]
            .as_str()
            .and_then(|s| EntityId::from_str(s).ok())
        else {
            return error(400, "bad_request", "new_batch_id must be a UUID");
        };
        if let Some(ack) = self.cached_ack(new_id) {
            return ok(json!(ack));
        }
        // Any batch of a group, or its id, stands for the whole group. Newest first.
        let id = EntityId::from_str(target).ok();
        let batch = self.history.iter().find(|e| Some(e.batch.batch_id) == id);
        let group = batch.map_or(id, |e| e.batch.group_id);
        let targets: Vec<UndoRecord> = self
            .history
            .iter()
            .rev()
            .filter(|e| {
                Some(e.batch.batch_id) == id || group.is_some_and(|g| e.batch.group_id == Some(g))
            })
            .map(|e| e.undo.clone())
            .collect();
        if targets.is_empty() {
            return error(404, "batch_not_found", "target batch is unknown");
        }
        let label = body["label"].as_str().map(str::to_string);
        let now = self.now_ms();
        let mut total: Option<BatchAck> = None;
        for (i, undo) in targets.iter().enumerate() {
            let batch_id = if i == 0 {
                new_id
            } else {
                eid(0xB000_0000 + self.head as u32)
            };
            let mut built = self
                .store
                .build_revert_batch(undo, batch_id, &mut self.server_clock, now, label.clone())
                .unwrap();
            built.batch.group_id = (targets.len() > 1).then_some(new_id);
            let ack = self.commit(built.batch, who, ActorKind::Agent, built.skipped_conflicts);
            total = Some(match total {
                None => ack,
                Some(sum) => BatchAck {
                    server_seq: ack.server_seq,
                    applied_count: sum.applied_count + ack.applied_count,
                    skipped_conflicts: sum.skipped_conflicts + ack.skipped_conflicts,
                    ..sum
                },
            });
        }
        ok(json!(total))
    }

    fn route(&mut self, method: &str, target: &str, token: &str, body: &[u8]) -> Reply {
        self.requests.push(format!("{method} {target}"));
        if let Some((status, body)) = (!self.garbage.is_empty()).then(|| self.garbage.remove(0)) {
            return (status, body.into_bytes());
        }
        let (path, query) = target.split_once('?').unwrap_or((target, ""));
        let query: HashMap<&str, &str> =
            query.split('&').filter_map(|p| p.split_once('=')).collect();
        let Some(rest) = path.strip_prefix(&format!("/api/v1/songs/{SONG}/")) else {
            return error(404, "not_found", "no such route");
        };
        let parts: Vec<&str> = rest.split('/').collect();
        let text = String::from_utf8_lossy(body).into_owned();
        let json_body: Value = serde_json::from_str(&text).unwrap_or(Value::Null);

        if matches!(parts[0], "assets" | "peaks") {
            // R2 routes reject agent tokens.
            if token != ASSET_TOKEN {
                return error(401, "unauthenticated", "invalid or expired token");
            }
            let kind = if parts[0] == "assets" {
                "chunks"
            } else {
                "peaks"
            };
            return match (method, parts[1]) {
                ("POST", "exists") => {
                    let missing = |kind: &str, key: &str| -> Vec<Value> {
                        let list = json_body[key].as_array().unwrap();
                        list.iter()
                            .filter(|h| {
                                !self
                                    .blobs
                                    .contains_key(&format!("{kind}/{}", h.as_str().unwrap()))
                            })
                            .cloned()
                            .collect()
                    };
                    ok(json!({
                        "missing_chunks": missing("chunks", "chunk_hashes"),
                        "missing_peaks": missing("peaks", "peaks_hashes"),
                    }))
                }
                ("PUT", hash) => {
                    if kind == "chunks" && body.len() > MAX_CHUNK_BYTES {
                        return error(413, "frame_too_large", "too large");
                    }
                    if blake3::hash(body).to_hex().as_str() != hash {
                        return error(400, "bad_request", "body does not match the BLAKE3 hash");
                    }
                    self.blobs.insert(format!("{kind}/{hash}"), body.to_vec());
                    (201, json!({ "hash": hash }).to_string().into_bytes())
                }
                ("GET", hash) => match self.blobs.get(&format!("{kind}/{hash}")) {
                    Some(bytes) => (200, bytes.clone()),
                    None => error(404, "not_found", "blob not found"),
                },
                _ => error(404, "not_found", "no such route"),
            };
        }

        let (who, editor) = match token {
            EDITOR => (actor(0xA1), true),
            NEW_EDITOR => (actor(0xA3), true),
            VIEWER => (actor(0xA2), false),
            _ => return error(401, "unauthenticated", "invalid or expired token"),
        };
        let number =
            |key: &str, default: u64| query.get(key).map_or(default, |v| v.parse().unwrap());
        match (method, parts.as_slice()) {
            ("GET", ["sync"]) => {
                let since = number("since_seq", 0);
                if since > self.head {
                    return error(422, "invalid_cursor", "since_seq is ahead of head_seq");
                }
                ok(json!({
                    "delta": self.delta(since), "server_now_ms": self.now_ms(),
                    "head_seq": self.head, "assigned_actor_id": who, "asset_token": ASSET_TOKEN,
                    "build_id": "test", "catalog_hash": self.catalog_hash,
                }))
            }
            ("GET", ["history"]) => {
                let (limit, before) = (number("limit", 50), number("before_seq", u64::MAX));
                if !(1..=100).contains(&limit) {
                    return error(422, "limit_exceeded", "limit must be in 1..=100");
                }
                // A group is one entry, where its newest batch is.
                let mut entries: Vec<Value> = Vec::new();
                let mut seen: BTreeSet<EntityId> = BTreeSet::new();
                for e in self.history.iter().rev() {
                    let group = e.batch.group_id;
                    if group.is_some_and(|g| !seen.insert(g)) || e.seq >= before {
                        continue;
                    }
                    let members: Vec<&Entry> = self
                        .history
                        .iter()
                        .filter(|m| {
                            m.seq == e.seq || (group.is_some() && m.batch.group_id == group)
                        })
                        .collect();
                    let first = members[0];
                    let mut entry = json!({
                        "server_seq": e.seq, "batch_id": first.batch.batch_id,
                        "actor_id": first.batch.hlc.actor_id, "requested_by_actor_id": first.requested_by,
                        "actor_kind": first.kind, "label": first.batch.label,
                        "applied_count": members.iter().map(|m| m.applied_count).sum::<u32>(), "created_at_ms": 0,
                    });
                    if group.is_some() {
                        entry["group_id"] = json!(group);
                        entry["batch_count"] = json!(members.len());
                    }
                    entries.push(entry);
                }
                entries.truncate(limit as usize);
                ok(json!({ "entries": entries }))
            }
            ("POST", _) if !editor => error(403, "forbidden", "editor role required"),
            ("POST", ["batches"]) => {
                if let Some(hook) = self.during_batch.take() {
                    hook();
                }
                self.apply(who, &text)
            }
            ("POST", ["batches", id, "revert"]) => self.revert(who, id, &json_body),
            _ => error(404, "not_found", "no such route"),
        }
    }
}

pub struct Mock {
    pub url: String,
    song: Arc<Mutex<Song>>,
}

impl Mock {
    pub fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let song = Arc::new(Mutex::new(Song::new()));
        let shared = Arc::clone(&song);
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let song = Arc::clone(&shared);
                std::thread::spawn(move || {
                    let _ = serve(stream, &song);
                });
            }
        });
        Self { url, song }
    }

    pub fn song(&self) -> MutexGuard<'_, Song> {
        self.song.lock().unwrap()
    }
}

fn serve(mut stream: TcpStream, song: &Mutex<Song>) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let mut words = line.split_whitespace();
    let method = words.next().unwrap_or("").to_string();
    let target = words.next().unwrap_or("").to_string();
    let (mut length, mut token) = (0usize, String::new());
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header)? <= 2 {
            break;
        }
        let (name, value) = header.split_once(':').unwrap_or(("", ""));
        match name.to_ascii_lowercase().as_str() {
            "content-length" => length = value.trim().parse().unwrap_or(0),
            "authorization" => token = value.trim().trim_start_matches("Bearer ").to_string(),
            _ => {}
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body)?;
    let (status, reply) = {
        let mut song = song.lock().unwrap();
        if method == "POST" && target.ends_with("/batches") {
            match &mut song.offline_after {
                Some(0) => return Ok(()),
                Some(left) => *left -= 1,
                None => {}
            }
        }
        let reply = song.route(&method, &target, &token, &body);
        if method == "POST" && target.ends_with("/batches") {
            if song.drop_acks > 0 {
                song.drop_acks -= 1;
                return Ok(());
            }
            song.drop_ack_of = song.drop_ack_of.map(|n| n.saturating_sub(1));
            if song.drop_ack_of == Some(0) {
                return Ok(());
            }
        }
        reply
    };
    write!(
        stream,
        "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        reply.len()
    )?;
    stream.write_all(&reply)?;
    stream.flush()
}

/// One isolated workspace directory and audio cache.
pub struct Sandbox {
    pub dir: tempfile::TempDir,
    pub token: Option<String>,
}

pub struct Run {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

impl Run {
    pub fn json(&self) -> Value {
        assert_eq!(self.stdout.lines().count(), 1, "one JSON line: {self:?}");
        serde_json::from_str(&self.stdout).unwrap_or_else(|e| panic!("{e}: {self:?}"))
    }
}

impl std::fmt::Debug for Run {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "exit {}\n{}\n{}", self.code, self.stdout, self.stderr)
    }
}

impl Sandbox {
    pub fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("ws")).unwrap();
        Self {
            dir,
            token: Some(EDITOR.to_string()),
        }
    }

    pub fn ws(&self) -> PathBuf {
        self.dir.path().join("ws")
    }

    pub fn cache(&self) -> PathBuf {
        self.dir.path().join("cache")
    }

    pub fn run(&self, args: &[&str]) -> Run {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_daw"));
        cmd.args(args)
            .current_dir(self.ws())
            .env(CACHE_ENV, self.cache())
            .env("HOME", self.dir.path())
            .env_remove("DAW_AGENT_TOKEN");
        if let Some(token) = &self.token {
            cmd.env("DAW_AGENT_TOKEN", token);
        }
        let out = cmd.output().unwrap();
        let run = Run {
            code: out.status.code().unwrap_or(-1),
            stdout: String::from_utf8(out.stdout).unwrap(),
            stderr: String::from_utf8(out.stderr).unwrap(),
        };
        assert!(!run.stderr.contains("panicked"), "{args:?}: {run:?}");
        run
    }

    /// Runs with `--json`, expects success and returns `data`.
    pub fn ok(&self, args: &[&str]) -> Value {
        let run = self.run(&[args, &["--json"]].concat());
        assert_eq!(run.code, 0, "{args:?}: {run:?}");
        let mut envelope = run.json();
        assert_eq!(envelope["ok"], true);
        envelope["data"].take()
    }

    /// Runs with `--json`, expects this exit code and returns `error`.
    pub fn fails(&self, code: i32, args: &[&str]) -> Value {
        let run = self.run(&[args, &["--json"]].concat());
        assert_eq!(run.code, code, "{args:?}: {run:?}");
        let mut envelope = run.json();
        assert_eq!(envelope["ok"], false);
        let error = envelope["error"].take();
        assert!(error["code"].is_string() && error["message"].is_string());
        assert!(error["details"].is_object());
        error
    }

    pub fn pull(&self, mock: &Mock) -> Value {
        self.ok(&["pull", SONG, "--server", &mock.url])
    }

    pub fn read(&self, path: &str) -> String {
        std::fs::read_to_string(self.ws().join(path)).unwrap()
    }

    pub fn write(&self, path: &str, text: &str) {
        std::fs::write(self.ws().join(path), text).unwrap();
    }

    /// Replaces text that must exist.
    pub fn edit(&self, path: &str, from: &str, to: &str) {
        let text = self.read(path);
        assert!(text.contains(from), "{path} lacks {from:?}:\n{text}");
        self.write(path, &text.replacen(from, to, 1));
    }

    /// Path of the only track file starting with `slug`.
    pub fn track_file(&self, slug: &str) -> String {
        let names: Vec<String> = std::fs::read_dir(self.ws().join("tracks"))
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .filter(|n| n.starts_with(slug))
            .collect();
        assert_eq!(names.len(), 1, "{slug}: {names:?}");
        format!("tracks/{}", names[0])
    }

    pub fn wav(&self, name: &str, rate: u32, channels: &[Vec<f32>]) -> String {
        let path = self.dir.path().join(name);
        let spec = hound::WavSpec {
            channels: channels.len() as u16,
            sample_rate: rate,
            bits_per_sample: 32,
            sample_format: hound::SampleFormat::Float,
        };
        let mut w = hound::WavWriter::create(&path, spec).unwrap();
        for i in 0..channels[0].len() {
            for c in channels {
                w.write_sample(c[i]).unwrap();
            }
        }
        w.finalize().unwrap();
        path.to_str().unwrap().to_string()
    }
}

/// Every file below `dir`, with its bytes.
pub fn all_files(dir: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            out.extend(all_files(&path));
        } else {
            let bytes = std::fs::read(&path).unwrap();
            out.push((path, bytes));
        }
    }
    out
}

pub fn sine(hz: f64, dbfs: f64, rate: u32, frames: usize) -> Vec<f32> {
    let amp = 10f64.powf(dbfs / 20.0);
    (0..frames)
        .map(|i| (amp * (std::f64::consts::TAU * hz * i as f64 / f64::from(rate)).sin()) as f32)
        .collect()
}

pub fn blob_keys(song: &Song, kind: &str) -> BTreeSet<String> {
    song.blobs
        .keys()
        .filter(|k| k.starts_with(kind))
        .cloned()
        .collect()
}

/// Writes a synced workspace holding `state` straight to disk, without a server.
pub fn offline_workspace(sandbox: &Sandbox, state: &daw_model::SongState) {
    use daw_cli::diff::{apply_speculative, diff};
    use daw_cli::project::view;
    use daw_cli::workspace::{Config, Workspace};
    let tempo = *state.tempo_events.keys().next().unwrap_or(&eid(2));
    let mut store = CrdtStore::new_seeded(actor(9), state.meta.master_track_id, tempo);
    let (base, _) = daw_crdt::materialize(&store);
    let writes = diff(&base, &view(&base), state);
    apply_speculative(&mut store, &writes);
    for a in state.audio_assets.values() {
        store.assets.insert(a.hash, a.clone());
    }
    let mut ws = Workspace::empty(
        &sandbox.ws(),
        Config {
            server_url: "http://127.0.0.1:1".into(),
            song_id: SONG.into(),
            token_env: "DAW_AGENT_TOKEN".into(),
        },
    );
    ws.store.crdt_store = store;
    ws.write_projection(state).unwrap();
    ws.save_store().unwrap();
    ws.save_config().unwrap();
}

impl Sandbox {
    /// Stores a chunk in the cache and returns its hash.
    pub fn cache_chunk(&self, bytes: &[u8]) -> daw_model::AssetHash {
        let hash = daw_model::AssetHash(*blake3::hash(bytes).as_bytes());
        std::fs::create_dir_all(self.cache().join("chunks")).unwrap();
        std::fs::write(self.chunk_path(&hash.to_string()), bytes).unwrap();
        hash
    }

    pub fn chunk_path(&self, hash: &str) -> PathBuf {
        self.cache().join("chunks").join(hash)
    }
}
