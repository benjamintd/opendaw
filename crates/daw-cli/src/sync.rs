//! Pull, push, history and revert (ADR 0005 §2.1).

use crate::audio;
use crate::chunks::{ChunkNeed, ChunkStore, chunk_needs};
use crate::diff::{self, Plan};
use crate::error::{CliError, Result};
use crate::fsio;
use crate::group::{self, Part};
use crate::http::{ApiError, Client, Fail, SyncResponse, normalize_server, validate_song_id};
use crate::output::{Output, safe};
use crate::project;
use crate::summary;
use crate::warn::{self, warning};
use crate::workspace::{
    Config, DEFAULT_TOKEN_ENV, StoreFile, Workspace, daw_dir, discover, read_files, require_root,
};
use daw_crdt::{
    BatchAck, BatchWarning, CellEntry, CellKey, ChangeBatch, CrdtStore, Hlc, MAX_WRITES_PER_GROUP,
    batch_warnings, materialize, validate_batch, validate_entity_completeness,
};
use daw_model::limits::MAX_STRING_BYTES;
use daw_model::{EntityId, SongState, find_builtin, validate_song_meta};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::path::Path;
use std::str::FromStr;

const HISTORY_PAGE: u32 = 100;
const MAX_HISTORY: u32 = 1_000;

pub fn too_many_writes(count: usize, max: usize) -> CliError {
    CliError::invalid(
        "limit_exceeded",
        format!(
            "the edit needs {count} cell writes but at most {max} are allowed at once; push it in smaller steps"
        ),
    )
    .with_details(json!({ "writes": count, "max_writes": max }))
}

pub fn check_label(label: &str) -> Result<()> {
    let problem = if label.trim().is_empty() {
        "must not be empty"
    } else if label.contains('\0') {
        "must not contain NUL"
    } else if label.len() > MAX_STRING_BYTES {
        "must be at most 128 bytes"
    } else {
        return Ok(());
    };
    Err(CliError::invalid(
        "invalid_label",
        format!("the label (-m) {problem}"),
    ))
}

/// Merges one server cell. Two values under one HLC can only mean corrupt data on one side.
fn merge_cell(store: &mut CrdtStore, cell: CellEntry) -> Result<bool> {
    if store
        .cells
        .get(&cell.key)
        .is_some_and(|c| c.hlc == cell.hlc && c.value != cell.value)
    {
        return Err(CliError::runtime(
            "corrupt_sync",
            "the server sent a different value under an already known HLC; delete .daw and pull again",
        ));
    }
    Ok(store.apply_cell(cell))
}

fn merge_response(store: &mut StoreFile, response: &SyncResponse) -> Result<()> {
    store.assigned_actor_id = response.assigned_actor_id;
    store.set_server_now(response.server_now_ms);
    let mut clock = store.clock();
    for asset in &response.delta.assets {
        store
            .crdt_store
            .apply_asset(asset.clone())
            .map_err(|e| CliError::runtime("corrupt_sync", format!("invalid asset: {e}")))?;
    }
    for cell in &response.delta.cells {
        // The server vouches for its own cells, so drift against our estimate is not an error.
        let now = response.server_now_ms.max(cell.hlc.wall_ms);
        clock
            .observe(cell.hlc, now)
            .map_err(|e| CliError::runtime("corrupt_sync", e.to_string()))?;
        merge_cell(&mut store.crdt_store, cell.clone())?;
    }
    store.save_clock(&clock);
    store.last_seen_seq = store.last_seen_seq.max(response.delta.to_seq);
    Ok(())
}

/// Pages through `GET /sync` until caught up. Returns the number of cells received.
fn catch_up(client: &Client, store: &mut StoreFile) -> std::result::Result<usize, Fail> {
    let mut cells = 0;
    loop {
        let since = store.last_seen_seq;
        let response = client.sync(since)?;
        let delta = &response.delta;
        if delta.to_seq < since || (delta.has_more && delta.to_seq == since) {
            return Err(Fail::Transport("GET sync made no progress".to_string()));
        }
        cells += delta.cells.len();
        merge_response(store, &response).map_err(Fail::Local)?;
        if !delta.has_more {
            return Ok(cells);
        }
    }
}

/// Refuses to continue when a pull would discard local work.
fn require_clean(ws: &Workspace) -> Result<()> {
    let dirty = |why: String| {
        CliError::invalid(
            "dirty_workspace",
            format!("{why}; `daw push` it first, or discard it with --force"),
        )
    };
    if ws.store.pending_push.is_some() {
        return Err(dirty("an earlier push was never acknowledged".to_string()));
    }
    let plan = ws.plan().map_err(|e| {
        dirty(format!(
            "the workspace has local edits that do not parse ({})",
            e.message
        ))
        .with_details(e.details)
    })?;
    if !plan.is_empty() {
        return Err(dirty(format!(
            "the workspace has {} uncommitted cell writes",
            plan.writes.len()
        ))
        .with_details(json!({ "writes": plan.writes.len() })));
    }
    Ok(())
}

/// Rejects a synced state the workspace format cannot represent.
fn check_song(state: &SongState) -> Result<()> {
    let master = state.tracks.get(&state.meta.master_track_id);
    if validate_song_meta(&state.meta).is_err() || master.is_none_or(|t| t.deleted) {
        return Err(CliError::runtime(
            "corrupt_sync",
            "the server's song has no valid metadata or master track",
        ));
    }
    Ok(())
}

pub struct PullArgs<'a> {
    pub song_id: Option<&'a str>,
    pub server: Option<&'a str>,
    pub with_audio: bool,
    pub force: bool,
}

pub fn pull(start: &Path, args: &PullArgs<'_>) -> Result<Output> {
    let server = args.server.map(normalize_server).transpose()?;
    if let Some(id) = args.song_id {
        validate_song_id(id)?;
    }
    // Naming another song from inside a nested directory starts a new workspace there.
    let existing = discover(start).filter(|root| {
        root == start
            || args.song_id.is_none_or(|id| {
                Workspace::load_config(root).is_ok_and(|config| config.song_id == id)
            })
    });
    let Some(root) = existing else {
        return first_pull(start, server, args);
    };

    let _lock = Workspace::lock(&root, true)?;
    let mut config = Workspace::load_config(&root)?;
    if let Some(id) = args.song_id
        && id != config.song_id
    {
        return Err(CliError::invalid(
            "different_song",
            format!(
                "this workspace holds song {}; pull {id} into another directory",
                config.song_id
            ),
        ));
    }
    let moved = server.filter(|s| *s != config.server_url);
    if moved.is_some() && !args.force {
        return Err(CliError::invalid(
            "different_server",
            format!(
                "this workspace uses {}; pass --force to switch",
                config.server_url
            ),
        ));
    }
    let mut ws = match Workspace::load(&root) {
        Ok(ws) => ws,
        // --force also repairs unreadable local state.
        Err(_) if args.force => Workspace::empty(&root, config.clone()),
        Err(e) => return Err(e),
    };
    if let Some(server) = moved {
        config.server_url = server;
        ws = Workspace::empty(&root, config);
    }
    if args.force {
        ws.store.clear_pending();
        ws.staged.clear();
    } else {
        require_clean(&ws)?;
    }
    let client = Client::new(&ws.config)?;
    pull_into(&mut ws, &client, args.with_audio, args.force)
}

fn first_pull(start: &Path, server: Option<String>, args: &PullArgs<'_>) -> Result<Output> {
    let (Some(song_id), Some(server_url)) = (args.song_id, server) else {
        return Err(CliError::invalid(
            "not_a_workspace",
            "the first pull needs a song: `daw pull <song_id> --server <url>`",
        ));
    };
    let occupied = start.join(project::SONG_FILE).exists()
        || start.join("tracks").exists()
        || start.join("automation").exists();
    if occupied && !args.force {
        return Err(CliError::invalid(
            "directory_not_empty",
            "song.toml, tracks/ or automation/ already exist here; use another directory or --force",
        ));
    }
    let config = Config {
        server_url,
        song_id: song_id.to_string(),
        token_env: DEFAULT_TOKEN_ENV.to_string(),
    };
    // Fail before creating anything if the credentials or the server are wrong.
    let client = Client::new(&config)?;
    client.sync(0)?;
    let _lock = Workspace::lock(start, true)?;
    if daw_dir(start).join("config.json").exists() {
        return Err(CliError::runtime(
            "workspace_race",
            "another process just created this workspace; run the command again",
        ));
    }
    let mut ws = Workspace::empty(start, config);
    pull_into(&mut ws, &client, args.with_audio, true)
}

/// Catches up, then rewrites TOML before `store.json`: a crash in between leaves TOML newer
/// than the base, which can only re-push values the server already has.
fn pull_into(ws: &mut Workspace, client: &Client, with_audio: bool, force: bool) -> Result<Output> {
    let cells = match catch_up(client, &mut ws.store) {
        Err(Fail::Api(e)) if e.code == "invalid_cursor" && force => {
            ws.store = StoreFile::default();
            catch_up(client, &mut ws.store)?
        }
        other => other?,
    };
    let (state, materialize_diagnostics) = materialize(&ws.store.crdt_store);
    check_song(&state)?;
    ws.write_projection(&state)?;
    ws.save_staged()?;
    ws.save_store()?;
    ws.save_config()?;

    let mut data = json!({
        "song_id": ws.config.song_id,
        "title": state.meta.title,
        "last_seen_seq": ws.store.last_seen_seq,
        "received_cells": cells,
        "files": ws.files.keys().collect::<Vec<_>>(),
        "compile_diagnostics": audio::diagnostics(&state, Some(&state)),
        "incomplete_entities": materialize_diagnostics.len(),
    });
    let mut text = format!(
        "Pulled \"{}\" at seq {} ({cells} cells, {} files)",
        safe(&state.meta.title),
        ws.store.last_seen_seq,
        ws.files.len()
    );
    if client.has_other_catalog() {
        let unknown = unknown_plugins(&state);
        let mut warning = format!(
            "this daw and the site have different plugins; get the site's daw, see {}/llms.txt",
            ws.config.server_url
        );
        if !unknown.is_empty() {
            let names: Vec<String> = unknown.iter().map(|uri| safe(uri)).collect();
            warning.push_str(&format!(". Unknown here: {}", names.join(", ")));
        }
        text.push_str(&format!("\nwarning: {warning}"));
        data["catalog_mismatch"] = json!({ "message": warning, "unknown_plugins": unknown });
    }
    if with_audio {
        let chunks = ChunkStore::new(&ws.config, false)?;
        let needs = all_chunks(&state)?;
        let total = needs.len();
        let downloaded = chunks.ensure(needs)?;
        data["audio_chunks"] = json!({ "total": total, "downloaded": downloaded });
        text.push_str(&format!("\nAudio: {total} chunks, {downloaded} downloaded"));
    }
    Ok(Output::new(data, text))
}

/// Plugins in the song that this program cannot play.
fn unknown_plugins(state: &SongState) -> BTreeSet<String> {
    project::view(state)
        .plugins
        .into_values()
        .map(|p| p.plugin_uri)
        .filter(|uri| find_builtin(uri).is_none())
        .collect()
}

/// Chunks of every asset used by an active clip or drum pad.
fn all_chunks(state: &SongState) -> Result<BTreeSet<ChunkNeed>> {
    let used = project::used_assets(&project::view(state));
    let mut needs = BTreeSet::new();
    for asset in used.iter().filter_map(|h| state.audio_assets.get(h)) {
        needs.extend(chunk_needs(asset, 0, asset.total_samples)?);
    }
    Ok(needs)
}

/// `all_cells` lists every cell write in the text, however many there are.
pub fn show_diff(start: &Path, all_cells: bool) -> Result<Output> {
    let root = require_root(start)?;
    let _lock = Workspace::lock(&root, false)?;
    let ws = Workspace::load(&root)?;
    let plan = ws.plan()?;
    let base = &ws.store.crdt_store;
    let writes: Vec<Value> = plan
        .writes
        .iter()
        .map(|w| diff::describe_write(&plan, base, w))
        .collect();
    let summary = summary::summary(&plan);
    let mut lines = summary::lines(&summary);
    let listed = match all_cells || writes.len() <= summary::MAX_LISTED_WRITES {
        true => writes.len(),
        false => 0,
    };
    lines.extend(writes[..listed].iter().map(|w| {
        let text = |k: &str| w[k].as_str().map(safe).unwrap_or_default();
        format!(
            "{} {} \"{}\" {}: {} -> {}",
            text("table"),
            text("entity_id"),
            text("entity_name"),
            text("field"),
            safe(&w["before"].to_string()),
            safe(&w["after"].to_string()),
        )
    }));
    lines.push(match writes.len() {
        0 => "No local changes".to_string(),
        n if listed == 0 => format!(
            "{n} cell writes (`daw diff --cells` lists them), {} new assets",
            plan.assets.len()
        ),
        n => format!("{n} cell writes, {} new assets", plan.assets.len()),
    });
    if ws.store.pending_push.is_some() {
        lines.push("An earlier push is unacknowledged; `daw push` resends it first".to_string());
    }
    let warnings = plan_warnings(&plan);
    lines.extend(warn::lines(&warnings));
    lines.extend(new_diagnostics(&plan));
    let data = json!({
        "summary": summary,
        "write_count": writes.len(),
        "writes": writes,
        "assets": plan.assets.iter().map(|a| a.hash).collect::<Vec<_>>(),
        "pending_push": ws.store.pending_push.as_ref().map(|b| b.batch_id),
        "compile_diagnostics": plan.diagnostics,
        "warnings": warnings,
    });
    Ok(Output::new(data, lines.join("\n")))
}

fn plan_warnings(plan: &Plan) -> Vec<BatchWarning> {
    batch_warnings(&plan.desired_store, plan.writes.iter().map(|(key, _)| key))
}

fn new_diagnostics(plan: &Plan) -> Vec<String> {
    plan.diagnostics
        .iter()
        .filter(|d| !d.pre_existing)
        .map(|d| format!("warning: {}", safe(&d.message)))
        .collect()
}

pub fn push(start: &Path, label: &str) -> Result<Output> {
    check_label(label)?;
    let root = require_root(start)?;
    let _lock = Workspace::lock(&root, true)?;
    let mut ws = Workspace::load(&root)?;
    push_locked(&mut ws, label)
}

/// One acknowledged batch.
struct Sent {
    batch: ChangeBatch,
    ack: BatchAck,
}

/// Pushes local edits. The caller holds the exclusive workspace lock.
pub fn push_locked(ws: &mut Workspace, label: &str) -> Result<Output> {
    check_label(label)?;
    let old_files: BTreeSet<String> = ws.files.keys().cloned().collect();
    let mut warnings: Vec<BatchWarning> = Vec::new();
    // Validate before any network traffic, also when an older batch is still pending.
    let mut plan = ws.plan()?;
    split(&plan, label)?;
    if plan.is_empty() && ws.store.pending_push.is_none() {
        let data =
            json!({ "pushed": false, "write_count": 0, "superseded_cells": [], "warnings": [] });
        return Ok(Output::new(data, "Nothing to push"));
    }
    let client = Client::new(&ws.config)?;

    let mut resent = Vec::new();
    if ws.store.pending_push.is_some() {
        match send_pending(ws, &client, &mut resent) {
            Ok(()) => {}
            // Rejected for good: its edits are still in TOML and go out in a fresh batch.
            Err(e) if ws.store.pending_push.is_none() => warnings.push(warning(
                "earlier_push_rejected",
                format!(
                    "the unacknowledged earlier push was rejected: {}",
                    e.message
                ),
            )),
            Err(e) => return Err(e),
        }
        plan = ws.plan()?;
    }

    let mut current = Vec::new();
    if !plan.is_empty() {
        // Before `apply_local_edit` rewrites the files.
        split(&plan, label)?;
        // Fixes minted ids on disk before anything reaches the server.
        plan = ws.apply_local_edit(&plan, &[], None, MAX_WRITES_PER_GROUP)?;
        let batches = build_batches(ws, &plan, label)?;
        ws.store.set_pending(batches)?;
        ws.save_store()?;
        send_pending(ws, &client, &mut current)?;
    }
    let new_warnings = new_diagnostics(&plan);
    let mut output = finish_push(ws, &client, resent, current, warnings, new_warnings)?;
    // New files get the end of their id in their name, which surprises whoever wrote them.
    let named = |from: &BTreeSet<String>, to: &BTreeSet<String>| -> Vec<String> {
        from.difference(to).cloned().collect()
    };
    let files: BTreeSet<String> = ws.files.keys().cloned().collect();
    let (added, removed) = (named(&files, &old_files), named(&old_files, &files));
    if !added.is_empty() {
        let list = |names: &[String]| safe(&names.join(", "));
        output
            .text
            .push_str(&format!("\nNew files: {}", list(&added)));
        if !removed.is_empty() {
            let line = format!("\nThey replace: {}", list(&removed));
            output.text.push_str(&line);
        }
    }
    output.data["files_added"] = json!(added);
    output.data["files_removed"] = json!(removed);
    Ok(output)
}

fn split(plan: &Plan, label: &str) -> Result<Vec<Part>> {
    group::split(&plan.assets, &plan.writes, label)
}

/// One batch, or several with a `group_id`, which is the id of the first.
fn build_batches(ws: &Workspace, plan: &Plan, label: &str) -> Result<Vec<ChangeBatch>> {
    let parts = split(plan, label)?;
    let is_group = parts.len() > 1;
    let mut group_id = None;
    let store = &ws.store.crdt_store;
    // Each gets its real stamp when it is sent. This one is as long as any.
    let hlc = Hlc::new(ws.store.now_ms(), u16::MAX, ws.store.assigned_actor_id);
    parts
        .into_iter()
        .map(|(assets, writes)| {
            let batch_id = fsio::new_id()?;
            let batch = ChangeBatch {
                batch_id,
                group_id: is_group.then(|| *group_id.get_or_insert(batch_id)),
                hlc,
                label: label.to_string(),
                assets,
                writes,
            };
            let size = serde_json::to_vec(&batch)
                .map_err(|e| CliError::runtime("serialize", e.to_string()))?
                .len();
            validate_batch(
                &batch,
                plan.base.meta.master_track_id,
                hlc.actor_id,
                hlc.wall_ms,
                size,
            )
            .and_then(|()| validate_entity_completeness(&batch, |t, id| store.entity_exists(t, id)))
            .map_err(|e| CliError::invalid(&e.sync_error_code().to_string(), e.to_string()))?;
            Ok(batch)
        })
        .collect()
}

/// Sends the pending batch and the rest of its group. On an error, `sent` holds those that are in
/// the song, and the error says how far it got.
fn send_pending(ws: &mut Workspace, client: &Client, sent: &mut Vec<Sent>) -> Result<()> {
    while let Some(batch) = ws.store.pending_push.clone() {
        let group = ws.store.pending_group.clone();
        match send(ws, client, batch) {
            Ok(one) => sent.push(one),
            Err(mut e) => {
                if let Some(group) = group {
                    e.message.push_str(&format!(
                        "; {} of the {} parts of this push are in the song, with {} of {} writes",
                        group.batches_done, group.batches, group.writes_done, group.writes
                    ));
                    if ws.store.pending_push.is_none() {
                        e.message.push_str(", and the rest is still in your files");
                    }
                    e.details["progress"] = group.progress();
                }
                return Err(e);
            }
        }
    }
    Ok(())
}

/// Gives a batch that the server has not committed a new HLC and persists it.
fn restamp(ws: &mut Workspace, batch: &mut ChangeBatch) -> Result<()> {
    batch.hlc = ws.store.tick()?;
    ws.store.pending_push = Some(batch.clone());
    ws.save_store()
}

/// Sends the pending batch and merges only its own cells into the base. Then the next batch of
/// its group is pending. All are dropped on a definitive rejection, and kept when the outcome is
/// unknown.
fn send(ws: &mut Workspace, client: &Client, mut batch: ChangeBatch) -> Result<Sent> {
    let (mut fixed_clock, mut fixed_identity) = (false, false);
    let ack = loop {
        match client.post_batch(&batch) {
            Ok(ack) => break ack,
            Err(Fail::Api(e)) if e.code == "clock_skew_exceeded" && !fixed_clock => {
                fixed_clock = true;
                adopt_server_clock(ws, &e);
                restamp(ws, &mut batch)?;
            }
            Err(Fail::Api(e)) if e.status == 403 && !fixed_identity => {
                fixed_identity = true;
                // The token may have been replaced since the last pull.
                let identity = client.sync(ws.store.last_seen_seq)?;
                if identity.assigned_actor_id == batch.hlc.actor_id {
                    // A viewer token: refused for good, nothing was committed.
                    ws.store.clear_pending();
                    ws.save_store()?;
                    return Err(Fail::Api(e).into());
                }
                ws.store.assigned_actor_id = identity.assigned_actor_id;
                ws.store.set_server_now(identity.server_now_ms);
                ws.store.regroup_pending(&mut batch)?;
                restamp(ws, &mut batch)?;
            }
            Err(fail) => {
                let rejected = matches!(&fail, Fail::Api(e) if matches!(e.status, 400 | 403 | 409 | 413 | 422));
                if rejected {
                    ws.store.clear_pending();
                    ws.save_store()?;
                    return Err(fail.into());
                }
                let mut e = CliError::from(fail);
                e.message
                    .push_str("; the batch is saved and the next `daw push` resends it");
                e.details["pending_batch_id"] = json!(batch.batch_id);
                return Err(e);
            }
        }
    };

    let bad = |e: String| CliError::runtime("corrupt_state", e);
    for asset in &batch.assets {
        ws.store
            .crdt_store
            .apply_asset(asset.clone())
            .map_err(|e| bad(e.to_string()))?;
    }
    for (key, value) in &batch.writes {
        let cell = CellEntry {
            key: *key,
            value: value.clone(),
            hlc: batch.hlc,
        };
        merge_cell(&mut ws.store.crdt_store, cell)?;
    }
    ws.store.advance_from_ack(&ack);
    ws.store.advance_pending()?;
    ws.save_store()?;
    let known = &ws.store.crdt_store.assets;
    let before = ws.staged.len();
    ws.staged.retain(|a| !known.contains_key(&a.hash));
    if ws.staged.len() != before {
        ws.save_staged()?;
    }
    Ok(Sent { batch, ack })
}

fn adopt_server_clock(ws: &mut Workspace, e: &ApiError) {
    if let Some(now) = e.server_now_ms {
        ws.store.set_server_now(now);
    }
    // Restart from the server's view (our own stamp may be too far ahead), but stay past
    // every cell we have seen so the edit still wins over what it was based on.
    let mut clock = daw_crdt::HlcClock::new(ws.store.assigned_actor_id);
    let cells = ws.store.crdt_store.cells.values().map(|c| c.hlc);
    for hlc in cells.chain(e.min_hlc) {
        // Only an out-of-range wall time can fail here, and those cells never synced.
        let _ = clock.observe(hlc, hlc.wall_ms);
    }
    ws.store.save_clock(&clock);
}

fn finish_push(
    ws: &mut Workspace,
    client: &Client,
    resent: Vec<Sent>,
    current: Vec<Sent>,
    mut warnings: Vec<BatchWarning>,
    diagnostics: Vec<String>,
) -> Result<Output> {
    let sent: Vec<&Sent> = resent.iter().chain(&current).collect();
    let behind = sent
        .iter()
        .any(|s| s.ack.server_seq > ws.store.last_seen_seq);
    // Cells that lost to a newer HLC, by key. A resent batch gets a cached ack without them,
    // so they are also derived from the merged store below.
    let mut lost: Vec<CellEntry> = Vec::new();
    for cell in sent.iter().flat_map(|s| &s.ack.superseded_cells) {
        if !lost.iter().any(|c| c.key == cell.key) {
            lost.push(cell.clone());
        }
    }

    let edited_meanwhile = read_files(&ws.root)? != ws.files;
    if edited_meanwhile {
        // Merging remote cells now would make the next diff undo them.
        warnings.push(warning(
            "files_changed",
            "files changed during the push, so remote changes were not merged; push again or pull"
                .to_string(),
        ));
    } else {
        let mut next = ws.store.clone();
        for cell in &lost {
            merge_cell(&mut next.crdt_store, cell.clone())?;
        }
        let caught_up = if behind {
            catch_up(client, &mut next).map_err(CliError::from)
        } else {
            Ok(0)
        };
        let (state, _) = materialize(&next.crdt_store);
        match caught_up.and_then(|_| check_song(&state)) {
            Ok(()) => {
                ws.write_projection(&state)?;
                ws.store = next;
                ws.save_store()?;
            }
            // The push itself is done; the cursor stays put and the next pull catches up.
            Err(e) => warnings.push(warning(
                "fetch_failed",
                format!("pushed, but fetching remote changes failed: {}", e.message),
            )),
        }
    }

    let final_cells = &ws.store.crdt_store.cells;
    for s in &sent {
        let own: BTreeSet<CellKey> = s.batch.writes.iter().map(|(k, _)| *k).collect();
        for cell in own.iter().filter_map(|k| final_cells.get(k)) {
            let later_own = current.iter().any(|c| c.batch.hlc == cell.hlc);
            if cell.hlc > s.batch.hlc && !later_own && !lost.iter().any(|c| c.key == cell.key) {
                lost.push(cell.clone());
            }
        }
    }

    // About the song as it is now, so a parent in a later batch, or by someone else, counts.
    let keys = sent
        .iter()
        .flat_map(|s| &s.batch.writes)
        .map(|(key, _)| key);
    warnings.extend(batch_warnings(&ws.store.crdt_store, keys));

    let (state, _) = materialize(&ws.store.crdt_store);
    let superseded: Vec<Value> = lost
        .iter()
        .map(|cell| {
            let key = &cell.key;
            let ours = sent
                .iter()
                .rev()
                .find_map(|s| s.batch.writes.iter().find(|(k, _)| k == key))
                .map(|(_, v)| v);
            json!({
                "table": diff::table_name(key.table),
                "entity_id": key.entity_id,
                "entity_name": diff::entity_name(key, [&state, &state]),
                "field": diff::field_name(key, &state),
                "ours": diff::plain_value(key, ours),
                "theirs": diff::plain_value(key, Some(&cell.value)),
                "winning_hlc": cell.hlc,
            })
        })
        .collect();

    let mut lines = Vec::new();
    lines.extend(
        [&resent, &current]
            .into_iter()
            .flat_map(|part| pushed_lines(part)),
    );
    if !superseded.is_empty() {
        lines.push(format!(
            "!! {} OF YOUR CHANGES WERE SUPERSEDED BY A COLLABORATOR'S NEWER EDIT:",
            superseded.len()
        ));
        for s in &superseded {
            let text = |k: &str| s[k].as_str().map(safe).unwrap_or_default();
            lines.push(format!(
                "!!   {} \"{}\" {}: yours {} lost to {}",
                text("table"),
                text("entity_name"),
                text("field"),
                safe(&s["ours"].to_string()),
                safe(&s["theirs"].to_string())
            ));
        }
    }
    lines.extend(warn::lines(&warnings));
    lines.extend(diagnostics.iter().cloned());

    // The newest push is the one the caller asked for and may want to revert.
    let main = if current.is_empty() {
        &resent
    } else {
        &current
    };
    let last = main.last();
    let group_id = last.and_then(|s| s.batch.group_id);
    let data = json!({
        "pushed": true,
        "batch_id": group_id.or(last.map(|s| s.batch.batch_id)),
        "batch_count": main.len(),
        "server_seq": last.map(|s| s.ack.server_seq),
        "applied_count": main.iter().map(|s| u64::from(s.ack.applied_count)).sum::<u64>(),
        "write_count": main.iter().map(|s| s.batch.writes.len()).sum::<usize>(),
        "resent_batch_id": resent.first().map(|s| s.batch.batch_id),
        "superseded_cells": superseded,
        "last_seen_seq": ws.store.last_seen_seq,
        "warnings": warnings,
        "compile_warnings": diagnostics,
    });
    Ok(Output::new(data, lines.join("\n")))
}

/// One line per batch, or per group.
fn pushed_lines(sent: &[Sent]) -> Vec<String> {
    sent.chunk_by(|a, b| a.batch.group_id.is_some() && a.batch.group_id == b.batch.group_id)
        .map(|part| {
            let (first, last) = (&part[0], &part[part.len() - 1]);
            let id = first.batch.group_id.unwrap_or(first.batch.batch_id);
            let changes = |s: &Sent| s.batch.writes.len() + s.batch.assets.len();
            format!(
                "Pushed {id} as seq {}{} ({} of {} changes applied)",
                last.ack.server_seq,
                if part.len() > 1 {
                    format!(
                        ", in {} parts, and `daw revert {id}` undoes them all",
                        part.len()
                    )
                } else {
                    String::new()
                },
                part.iter()
                    .map(|s| u64::from(s.ack.applied_count))
                    .sum::<u64>(),
                part.iter().map(changes).sum::<usize>()
            )
        })
        .collect()
}

pub fn history(start: &Path, limit: u32) -> Result<Output> {
    if !(1..=MAX_HISTORY).contains(&limit) {
        return Err(CliError::invalid(
            "invalid_limit",
            format!("--limit must be between 1 and {MAX_HISTORY}"),
        ));
    }
    let root = require_root(start)?;
    let client = Client::new(&Workspace::load_config(&root)?)?;
    let mut entries: Vec<Value> = Vec::new();
    let mut before = None;
    while entries.len() < limit as usize {
        let want = (limit - entries.len() as u32).min(HISTORY_PAGE);
        let page = client.history(want, before)?;
        let full = page.len() as u32 >= want;
        let next = page.last().and_then(|e| e["server_seq"].as_u64());
        entries.extend(page);
        if !full || next.is_none() || before.is_some_and(|b| next >= Some(b)) {
            break;
        }
        before = next;
    }
    entries.truncate(limit as usize);
    let lines: Vec<String> = entries
        .iter()
        .map(|e| {
            format!(
                "{:>6}  {}  {:<5}  {:>4} changes  {}",
                e["server_seq"],
                safe(e["batch_id"].as_str().unwrap_or("?")),
                safe(e["actor_kind"].as_str().unwrap_or("?")),
                e["applied_count"],
                match e["batch_count"].as_u64() {
                    Some(n) if n > 1 =>
                        format!("{} (in {n} parts)", safe(e["label"].as_str().unwrap_or(""))),
                    _ => safe(e["label"].as_str().unwrap_or("")),
                },
            )
        })
        .collect();
    let text = if lines.is_empty() {
        "No history".to_string()
    } else {
        lines.join("\n")
    };
    Ok(Output::new(json!({ "entries": entries }), text))
}

pub fn revert(start: &Path, batch_id: &str, label: Option<&str>, force: bool) -> Result<Output> {
    let target = EntityId::from_str(batch_id).map_err(|_| {
        CliError::invalid(
            "invalid_batch_id",
            "batch_id must be a UUID; see `daw history`",
        )
    })?;
    if let Some(label) = label {
        check_label(label)?;
    }
    let root = require_root(start)?;
    let _lock = Workspace::lock(&root, true)?;
    let mut ws = Workspace::load(&root)?;
    if !force {
        require_clean(&ws)?;
    }
    let client = Client::new(&ws.config)?;
    let ack = client.revert(target, fsio::new_id()?, label)?;

    ws.store.clear_pending();
    if force {
        ws.staged.clear();
    }
    let pulled = pull_into(&mut ws, &client, false, true).map_err(|mut e| {
        e.message = format!("reverted, but the following pull failed: {}", e.message);
        e.details["revert_batch_id"] = json!(ack.batch_id);
        e
    })?;
    let mut text = format!(
        "Reverted {target} with {} ({} changes, {} skipped because of newer edits)\n{}",
        ack.batch_id, ack.applied_count, ack.skipped_conflicts, pulled.text
    );
    if ack.applied_count == 0 {
        text.push_str("\nwarning: nothing was reverted");
    }
    let data = json!({
        "reverted_batch_id": target,
        "batch_id": ack.batch_id,
        "server_seq": ack.server_seq,
        "applied_count": ack.applied_count,
        "skipped_conflicts": ack.skipped_conflicts,
        "pull": pulled.data,
    });
    Ok(Output::new(data, text))
}
