//! Bounded, retrying client for the sync-server HTTP API (ADR 0002 §2.5).

use crate::error::{CliError, Exit, Result, truncate_chars};
use crate::inspect::catalog_hash;
use crate::output::safe;
use crate::workspace::Config;
use daw_crdt::{BatchAck, ChangeBatch, Delta, Hlc, MAX_CHUNK_BYTES, MAX_PEAKS_BYTES};
use daw_model::{ActorId, AssetHash, EntityId};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::io::Read;
use std::time::Duration;

const MAX_ATTEMPTS: u32 = 3;
const MAX_JSON_BYTES: usize = 32 << 20;
const MAX_ERROR_BYTES: usize = 64 << 10;
/// Server cap on hashes per `assets/exists` request.
const MAX_EXISTS_HASHES: usize = 128;

/// `PROTOCOL_VERSION` of the sync server that this program was made for. The server tells a `daw`
/// that is too old for a song to update.
const PROTOCOL_VERSION: &str = "5";

/// Which R2 namespace a blob lives in.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum BlobKind {
    Chunk,
    Peaks,
    /// A zone of a sample pack. The same for every song, and read-only.
    Pack,
}

impl BlobKind {
    fn route(self) -> &'static str {
        match self {
            Self::Chunk => "assets",
            Self::Peaks => "peaks",
            Self::Pack => "/packs",
        }
    }
}

/// An HTTP request that did not succeed.
#[derive(Clone, Debug)]
pub enum Fail {
    /// The server answered with an error status.
    Api(ApiError),
    /// No usable answer after all attempts.
    Transport(String),
    /// Local problem, such as a missing token.
    Local(CliError),
}

#[derive(Clone, Debug)]
pub struct ApiError {
    pub status: u16,
    pub code: String,
    pub message: String,
    pub server_now_ms: Option<u64>,
    pub min_hlc: Option<Hlc>,
}

impl From<Fail> for CliError {
    fn from(fail: Fail) -> Self {
        match fail {
            Fail::Local(e) => e,
            Fail::Transport(message) => CliError::runtime("network", message),
            Fail::Api(e) => {
                let exit = match e.status {
                    401 | 403 => Exit::Auth,
                    400..=499 => Exit::Invalid,
                    _ => Exit::Runtime,
                };
                CliError::new(
                    exit,
                    &e.code,
                    format!("server ({}): {}", e.status, e.message),
                )
                .with_details(json!({ "status": e.status }))
            }
        }
    }
}

type HttpResult<T> = std::result::Result<T, Fail>;

#[derive(Clone, Debug, Deserialize)]
pub struct SyncResponse {
    pub delta: Delta,
    pub server_now_ms: u64,
    pub head_seq: u64,
    pub assigned_actor_id: ActorId,
    pub asset_token: String,
    /// Null on a local server, and missing on servers from before PRD 0017.
    #[serde(default)]
    pub catalog_hash: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Missing {
    missing_chunks: Vec<AssetHash>,
    missing_peaks: Vec<AssetHash>,
}

#[derive(Debug, Deserialize)]
struct HistoryPage {
    entries: Vec<Value>,
}

/// Password of a server that is not public yet.
pub const SITE_PASSWORD_ENV: &str = "DAW_SITE_PASSWORD";

enum Body<'a> {
    None,
    Json(&'a [u8]),
    Bytes(&'a [u8]),
}

pub struct Client {
    agent: ureq::Agent,
    /// `<server>/api/v1`
    api: String,
    /// `<server>/api/v1/songs/<song_id>`
    base: String,
    token: String,
    /// Password of a site that is not public yet (`workers/sync-server/src/gate.ts`).
    site_password: Option<String>,
    /// R2 routes reject agent tokens, so they use the short-lived token from `GET /sync`.
    asset_token: RefCell<Option<String>>,
    /// Plugin catalog of the site, as of the last `sync`.
    catalog_hash: RefCell<Option<String>>,
}

/// Validates and normalizes a server URL (no trailing slash, query or credentials).
pub fn normalize_server(raw: &str) -> Result<String> {
    let url = raw.trim().trim_end_matches('/');
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .unwrap_or("");
    let valid = !rest.is_empty()
        && !rest.starts_with('/')
        && !rest.contains(['@', '?', '#'])
        && !rest.chars().any(|c| c.is_control() || c.is_whitespace());
    if !valid {
        return Err(CliError::invalid(
            "invalid_server_url",
            "--server must be an http(s) URL without credentials, query or fragment",
        ));
    }
    Ok(url.to_string())
}

pub fn validate_song_id(id: &str) -> Result<()> {
    let ok = (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if ok {
        Ok(())
    } else {
        Err(CliError::invalid(
            "invalid_song_id",
            "song id must be 1 to 64 characters of A-Z a-z 0-9 _ -",
        ))
    }
}

impl Client {
    pub fn new(config: &Config) -> Result<Self> {
        let server = normalize_server(&config.server_url)?;
        validate_song_id(&config.song_id)?;
        let token = std::env::var(&config.token_env).unwrap_or_default();
        let token = token.trim();
        if token.is_empty() {
            return Err(CliError::auth(format!(
                "set the {} environment variable to an agent token or JWT",
                safe(&config.token_env)
            )));
        }
        if !token.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(CliError::auth(format!(
                "the token in {} contains invalid characters",
                safe(&config.token_env)
            )));
        }
        let site_password = std::env::var(SITE_PASSWORD_ENV)
            .ok()
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty());
        if site_password
            .as_ref()
            .is_some_and(|p| !p.bytes().all(|b| b.is_ascii_graphic()))
        {
            return Err(CliError::auth(format!(
                "{SITE_PASSWORD_ENV} contains invalid characters"
            )));
        }
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(10))
            .timeout_read(Duration::from_secs(60))
            .timeout_write(Duration::from_secs(60))
            // A redirect must never carry the token to another host.
            .redirects(0)
            .user_agent("daw-cli")
            .build();
        Ok(Self {
            agent,
            api: format!("{server}/api/v1"),
            base: format!("{server}/api/v1/songs/{}", config.song_id),
            token: token.to_string(),
            site_password,
            asset_token: RefCell::new(None),
            catalog_hash: RefCell::new(None),
        })
    }

    /// Every route used here is idempotent (GETs, content-addressed PUTs, `batch_id` POSTs),
    /// so transport failures and 5xx answers are retried.
    fn request(
        &self,
        method: &str,
        path: &str,
        token: &str,
        body: &Body<'_>,
        max_bytes: usize,
    ) -> HttpResult<Vec<u8>> {
        // A path from the root of the API, or one within the song.
        let url = if path.starts_with('/') {
            format!("{}{path}", self.api)
        } else {
            format!("{}/{path}", self.base)
        };
        let mut last = Fail::Transport("no attempt was made".to_string());
        for attempt in 0..MAX_ATTEMPTS {
            if attempt > 0 {
                std::thread::sleep(Duration::from_millis(200 << (2 * (attempt - 1))));
            }
            let mut request = self
                .agent
                .request(method, &url)
                .set("Authorization", &format!("Bearer {token}"))
                .set("X-Daw-Protocol", PROTOCOL_VERSION);
            if let Some(password) = &self.site_password {
                request = request.set("X-Site-Password", password);
            }
            let sent = match body {
                Body::None => request.call(),
                Body::Json(b) => request
                    .set("Content-Type", "application/json")
                    .send_bytes(b),
                Body::Bytes(b) => request
                    .set("Content-Type", "application/octet-stream")
                    .send_bytes(b),
            };
            last = match sent {
                Ok(response) if (200..300).contains(&response.status()) => {
                    match read_body(response, max_bytes) {
                        Ok(bytes) => return Ok(bytes),
                        Err(e) => Fail::Transport(format!("{method} {path}: {e}")),
                    }
                }
                Ok(response) => {
                    return Err(Fail::Transport(format!(
                        "{method} {path}: unexpected status {}",
                        response.status()
                    )));
                }
                Err(ureq::Error::Status(status, response)) => {
                    let error = parse_error(status, response);
                    if status < 500 {
                        return Err(Fail::Api(error));
                    }
                    Fail::Api(error)
                }
                Err(ureq::Error::Transport(t)) => Fail::Transport(format!(
                    "{method} {path}: {}{}",
                    t.kind(),
                    t.message()
                        .map(|m| format!(": {}", truncate_chars(&safe(m), 300)))
                        .unwrap_or_default()
                )),
            };
        }
        Err(last)
    }

    fn json<T: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        token: &str,
        body: &Body<'_>,
    ) -> HttpResult<T> {
        let bytes = self.request(method, path, token, body, MAX_JSON_BYTES)?;
        serde_json::from_slice(&bytes)
            .map_err(|e| Fail::Transport(format!("{method} {path}: malformed response: {e}")))
    }

    pub fn sync(&self, since_seq: u64) -> HttpResult<SyncResponse> {
        let path = format!("sync?since_seq={since_seq}");
        let response: SyncResponse = self.json("GET", &path, &self.token, &Body::None)?;
        if response.asset_token.bytes().all(|b| b.is_ascii_graphic()) {
            *self.asset_token.borrow_mut() = Some(response.asset_token.clone());
        }
        self.catalog_hash.replace(response.catalog_hash.clone());
        Ok(response)
    }

    /// Whether the site was built with other plugins than this program.
    pub fn has_other_catalog(&self) -> bool {
        let theirs = self.catalog_hash.borrow();
        theirs.as_ref().is_some_and(|hash| *hash != catalog_hash())
    }

    pub fn post_batch(&self, batch: &ChangeBatch) -> HttpResult<BatchAck> {
        let body = serde_json::to_vec(batch)
            .map_err(|e| Fail::Local(CliError::runtime("serialize", e.to_string())))?;
        let ack: BatchAck = self.json("POST", "batches", &self.token, &Body::Json(&body))?;
        check_ack(ack, batch.batch_id)
    }

    pub fn revert(
        &self,
        target: EntityId,
        new_batch_id: EntityId,
        label: Option<&str>,
    ) -> HttpResult<BatchAck> {
        let body = json!({ "new_batch_id": new_batch_id, "label": label }).to_string();
        let path = format!("batches/{target}/revert");
        let ack = self.json("POST", &path, &self.token, &Body::Json(body.as_bytes()))?;
        check_ack(ack, new_batch_id)
    }

    pub fn history(&self, limit: u32, before_seq: Option<u64>) -> HttpResult<Vec<Value>> {
        let mut path = format!("history?limit={limit}");
        if let Some(before) = before_seq {
            path.push_str(&format!("&before_seq={before}"));
        }
        let page: HistoryPage = self.json("GET", &path, &self.token, &Body::None)?;
        Ok(page.entries)
    }

    /// Runs an R2 request, renewing the 15-minute asset token once if it was rejected.
    fn with_asset_token<T>(&self, run: impl Fn(&str) -> HttpResult<T>) -> HttpResult<T> {
        let current = self.asset_token.borrow().clone();
        let had_token = current.is_some();
        let token = match current {
            Some(token) => token,
            None => self.renew_asset_token()?,
        };
        match run(&token) {
            Err(Fail::Api(e)) if e.status == 401 && had_token => run(&self.renew_asset_token()?),
            other => other,
        }
    }

    fn renew_asset_token(&self) -> HttpResult<String> {
        // Any cursor works; seq 1 always exists because the song is seeded there. Asking from
        // the head would be cheaper, but the caller may not know it.
        let response = self.sync(1)?;
        Ok(response.asset_token)
    }

    pub fn missing_blobs(
        &self,
        chunks: &[AssetHash],
        peaks: &[AssetHash],
    ) -> HttpResult<(Vec<AssetHash>, Vec<AssetHash>)> {
        let all: Vec<(BlobKind, AssetHash)> = chunks
            .iter()
            .map(|h| (BlobKind::Chunk, *h))
            .chain(peaks.iter().map(|h| (BlobKind::Peaks, *h)))
            .collect();
        let (mut missing_chunks, mut missing_peaks) = (Vec::new(), Vec::new());
        for page in all.chunks(MAX_EXISTS_HASHES) {
            let of = |kind| -> Vec<AssetHash> {
                page.iter()
                    .filter(|(k, _)| *k == kind)
                    .map(|(_, h)| *h)
                    .collect()
            };
            let body = json!({
                "chunk_hashes": of(BlobKind::Chunk),
                "peaks_hashes": of(BlobKind::Peaks),
            })
            .to_string();
            let answer: Missing = self.with_asset_token(|token| {
                self.json("POST", "assets/exists", token, &Body::Json(body.as_bytes()))
            })?;
            missing_chunks.extend(answer.missing_chunks);
            missing_peaks.extend(answer.missing_peaks);
        }
        Ok((missing_chunks, missing_peaks))
    }

    pub fn put_blob(&self, kind: BlobKind, hash: AssetHash, bytes: &[u8]) -> HttpResult<()> {
        let path = format!("{}/{hash}", kind.route());
        self.with_asset_token(|token| {
            self.request("PUT", &path, token, &Body::Bytes(bytes), MAX_ERROR_BYTES)
        })
        .map(|_| ())
    }

    pub fn get_blob(&self, kind: BlobKind, hash: AssetHash) -> HttpResult<Vec<u8>> {
        let path = format!("{}/{hash}", kind.route());
        let max = match kind {
            BlobKind::Chunk | BlobKind::Pack => MAX_CHUNK_BYTES,
            BlobKind::Peaks => MAX_PEAKS_BYTES,
        };
        self.with_asset_token(|token| self.request("GET", &path, token, &Body::None, max))
    }
}

fn check_ack(ack: BatchAck, batch_id: EntityId) -> HttpResult<BatchAck> {
    if ack.batch_id == batch_id {
        Ok(ack)
    } else {
        Err(Fail::Transport(
            "the server acknowledged a different batch".to_string(),
        ))
    }
}

fn read_body(response: ureq::Response, max_bytes: usize) -> std::result::Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    response
        .into_reader()
        .take(max_bytes as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("reading the response failed: {e}"))?;
    if bytes.len() > max_bytes {
        return Err(format!("response exceeds {max_bytes} bytes"));
    }
    Ok(bytes)
}

/// Lenient: proxies and future servers may answer with other shapes or codes.
fn parse_error(status: u16, response: ureq::Response) -> ApiError {
    let body: Value = read_body(response, MAX_ERROR_BYTES)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or(Value::Null);
    let text = |key: &str| body[key].as_str().map(|s| truncate_chars(&safe(s), 500));
    ApiError {
        status,
        code: text("code")
            .filter(|c| !c.is_empty())
            .unwrap_or_else(|| "http_error".to_string()),
        message: text("message").unwrap_or_else(|| format!("HTTP {status}")),
        server_now_ms: body["server_now_ms"].as_u64(),
        min_hlc: serde_json::from_value(body["min_hlc"].clone()).ok(),
    }
}
