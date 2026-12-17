//! X pay-per-use pricing sync (CV-56 / SPEC-X-PRICING-SYNC-001 v1 + v2 + v3).
//!
//! Fetches X's official pricing page HTML, parses the four write-operation
//! prices by their label anchors, validates them against guardrails, and
//! atomically writes the local price table `x-price-table.json`.
//!
//! Scope contract:
//! - The persisted schema is field-for-field identical to CV-40
//!   (`crevv_core::x_cost::PriceTable`): `version` (u32), `verified_at`
//!   (ISO date string), and the four prices in whole micro-USD (`u64`):
//!   `post`, `post_with_url`, `summoned`, `media_metadata`.
//! - Guardrails block a write and keep the previous table untouched when a
//!   price is zero or negative, a field is missing, the currency is not USD,
//!   a single field changes by more than 50 %, or the page cannot be fetched
//!   or parsed. A blocked sync logs a warning and returns
//!   [`SyncOutcome::Blocked`] for the UI.
//! - `sync_force()` is the manual confirmation path for a legitimate large
//!   change: it bypasses only the >50 % guard; every other guard still holds.
//! - Writes are atomic (reuse [`crate::write_atomic`]). The previous table is
//!   copied to `x-price-table.json.bak` before the new one replaces it, so
//!   [`rollback`] can restore it manually.
//! - `auto_sync_on_startup` checks `verified_at` and spawns a background sync
//!   when the table is older than 30 days; it never blocks startup. One sync
//!   attempt is bounded by a 10 s HTTP timeout and concurrent syncs for the
//!   same root are refused (re-entry lock).
//! - The module only owns this file and one `pub mod` line in `lib.rs`. It is
//!   not wired into `dispatch` or the desktop UI here; `auto_sync_on_startup`
//!   and [`SyncOutcome`] are the hooks those callers use.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Official X pricing page (verified at work start, 2026-12-17; the write
/// operations table carries the four anchors below).
pub const PRICING_PAGE_URL: &str = "https://docs.x.com/x-api/getting-started/pricing";

/// Price table file name inside the local config directory.
pub const PRICE_TABLE_FILE: &str = "x-price-table.json";
/// Previous version kept for manual [`rollback`].
pub const PRICE_TABLE_BACKUP_FILE: &str = "x-price-table.json.bak";

/// Total HTTP timeout for one sync attempt (spec v3: 10 s).
pub const SYNC_TIMEOUT: Duration = Duration::from_secs(10);
/// Auto sync triggers when `verified_at` is more than this many days old.
pub const AUTO_SYNC_AFTER_DAYS: i64 = 30;
/// A single field changing by more than this percentage blocks the write.
pub const MAX_CHANGE_PERCENT: u64 = 50;
/// Maximum response body accepted from the pricing page (8 MiB).
pub const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
/// One millionth of a USD (same unit as CV-40 `x_cost`).
pub const MICRO_USD_PER_USD: u64 = 1_000_000;

/// Anchor label text for `post` in the page's "Action" column.
pub const ANCHOR_POST: &str = "Post: Create";
/// Anchor label text for `post_with_url`.
pub const ANCHOR_POST_WITH_URL: &str = "Post: Create (with URL)";
/// Anchor label text for `summoned`.
pub const ANCHOR_SUMMONED: &str = "Post: Create (summoned)";
/// Anchor label text for `media_metadata`.
pub const ANCHOR_MEDIA_METADATA: &str = "Media Metadata";

/// The four billable fields tracked by the price table.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PriceField {
    Post,
    PostWithUrl,
    Summoned,
    MediaMetadata,
}

impl PriceField {
    /// All fields in table order (used for deterministic guard evaluation).
    pub const ALL: [PriceField; 4] = [
        PriceField::Post,
        PriceField::PostWithUrl,
        PriceField::Summoned,
        PriceField::MediaMetadata,
    ];

    /// JSON / reason key, identical to the CV-40 `PriceTable` field names.
    pub const fn key(self) -> &'static str {
        match self {
            PriceField::Post => "post",
            PriceField::PostWithUrl => "post_with_url",
            PriceField::Summoned => "summoned",
            PriceField::MediaMetadata => "media_metadata",
        }
    }

    /// Exact label text ("anchor") this field is parsed by on the page.
    pub const fn anchor(self) -> &'static str {
        match self {
            PriceField::Post => ANCHOR_POST,
            PriceField::PostWithUrl => ANCHOR_POST_WITH_URL,
            PriceField::Summoned => ANCHOR_SUMMONED,
            PriceField::MediaMetadata => ANCHOR_MEDIA_METADATA,
        }
    }

    const fn index(self) -> usize {
        match self {
            PriceField::Post => 0,
            PriceField::PostWithUrl => 1,
            PriceField::Summoned => 2,
            PriceField::MediaMetadata => 3,
        }
    }
}

/// Local price table. Schema aligned field-for-field with CV-40
/// `crevv_core::x_cost::PriceTable` (prices are whole micro-USD).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct XPriceTable {
    pub version: u32,
    pub verified_at: String,
    pub post: u64,
    pub post_with_url: u64,
    pub summoned: u64,
    pub media_metadata: u64,
}

impl XPriceTable {
    /// Built-in baseline mirroring CV-40 `X_PRICE_TABLE_V1` ($0.015 / $0.20 /
    /// $0.01 / $0.005, verified 2026-12). Used as the comparison baseline
    /// when no table file exists yet.
    pub fn baseline() -> Self {
        Self {
            version: 1,
            verified_at: "2026-12".to_string(),
            post: 15_000,
            post_with_url: 200_000,
            summoned: 10_000,
            media_metadata: 5_000,
        }
    }

    /// Price of `field` in micro-USD.
    pub fn get(&self, field: PriceField) -> u64 {
        match field {
            PriceField::Post => self.post,
            PriceField::PostWithUrl => self.post_with_url,
            PriceField::Summoned => self.summoned,
            PriceField::MediaMetadata => self.media_metadata,
        }
    }

    /// Set `field` to `value` micro-USD.
    pub fn set(&mut self, field: PriceField, value: u64) {
        match field {
            PriceField::Post => self.post = value,
            PriceField::PostWithUrl => self.post_with_url = value,
            PriceField::Summoned => self.summoned = value,
            PriceField::MediaMetadata => self.media_metadata = value,
        }
    }
}

/// Prices parsed from the pricing page, in micro-USD.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParsedPrices {
    pub post: u64,
    pub post_with_url: u64,
    pub summoned: u64,
    pub media_metadata: u64,
}

impl ParsedPrices {
    fn get(self, field: PriceField) -> u64 {
        match field {
            PriceField::Post => self.post,
            PriceField::PostWithUrl => self.post_with_url,
            PriceField::Summoned => self.summoned,
            PriceField::MediaMetadata => self.media_metadata,
        }
    }
}

/// Why a sync was blocked. The previous table is always left untouched.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BlockReason {
    /// One of the four anchor rows is absent from the page.
    MissingField { field: &'static str },
    /// The anchor row exists but its cost cell cannot be parsed.
    ParseFailed { field: &'static str, detail: String },
    /// Parsed price is zero (never a valid price).
    ZeroPrice { field: &'static str },
    /// Parsed price is negative.
    NegativePrice { field: &'static str },
    /// The cost cell is not in USD (`$`).
    CurrencyChanged {
        field: &'static str,
        currency: String,
    },
    /// A single field changed by more than 50 % against the current table.
    ChangeTooLarge {
        field: &'static str,
        old_micro_usd: u64,
        new_micro_usd: u64,
    },
    /// Network / HTTP failure; offline keeps the previous table.
    FetchFailed { detail: String },
    /// Another sync for the same config directory is already running.
    ConcurrentSync,
    /// The current `x-price-table.json` exists but cannot be parsed; it is
    /// never overwritten.
    CorruptCurrentTable { detail: String },
}

impl std::fmt::Display for BlockReason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            BlockReason::MissingField { field } => write!(f, "missing field `{field}`"),
            BlockReason::ParseFailed { field, detail } => {
                write!(f, "parse failed for `{field}`: {detail}")
            }
            BlockReason::ZeroPrice { field } => write!(f, "zero price for `{field}`"),
            BlockReason::NegativePrice { field } => write!(f, "negative price for `{field}`"),
            BlockReason::CurrencyChanged { field, currency } => {
                write!(f, "currency changed for `{field}`: {currency}")
            }
            BlockReason::ChangeTooLarge {
                field,
                old_micro_usd,
                new_micro_usd,
            } => write!(
                f,
                "change too large for `{field}`: {old_micro_usd} -> {new_micro_usd} micro-USD"
            ),
            BlockReason::FetchFailed { detail } => write!(f, "fetch failed: {detail}"),
            BlockReason::ConcurrentSync => write!(f, "another sync is already running"),
            BlockReason::CorruptCurrentTable { detail } => {
                write!(f, "current price table is corrupt: {detail}")
            }
        }
    }
}

/// Result of a sync attempt. Serialisable so the UI can present a blocked
/// sync (`outcome = "blocked"`, `reason.kind = ...`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum SyncOutcome {
    /// The table was written atomically; `version` was bumped and
    /// `verified_at` set to the sync date.
    Updated {
        version: u32,
        verified_at: String,
        forced: bool,
    },
    /// A guardrail blocked the write; the old table is untouched.
    Blocked { reason: BlockReason },
}

/// Failure fetching the pricing page (kept separate from guard reasons so
/// offline is just `SyncOutcome::Blocked { reason: FetchFailed }`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchError {
    pub detail: String,
}

impl std::fmt::Display for FetchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.detail)
    }
}

/// Hard errors of a sync / rollback call (I/O, serialisation). Guardrail and
/// network failures are reported through [`SyncOutcome::Blocked`] instead.
#[derive(Debug, Error)]
pub enum PriceSyncError {
    #[error("price table io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("price table atomic write failed: {0}")]
    AtomicWrite(#[from] crate::AtomicWriteError),
    #[error("price table json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("current price table is corrupt: {0}")]
    CorruptTable(String),
    #[error("no previous price table backup to roll back to")]
    NoBackup,
    #[error("backup price table is corrupt: {0}")]
    CorruptBackup(String),
    #[error("another price table operation is already running")]
    SyncInProgress,
}

/// Local config directory for this build (`$HOME/.crevv/crevv[-dev]`), the
/// same root the adapter config uses.
pub fn config_root() -> PathBuf {
    let base = match std::env::var_os("HOME") {
        Some(home) => PathBuf::from(home).join(".crevv"),
        None => PathBuf::from(".crevv"),
    };
    let roots = crate::DataRoots::under(base);
    crate::DataLayout::open(&roots).root().to_path_buf()
}

/// Path of the main price table inside `root`.
pub fn price_table_path(root: &Path) -> PathBuf {
    root.join(PRICE_TABLE_FILE)
}

/// Path of the previous-version backup inside `root`.
pub fn backup_path(root: &Path) -> PathBuf {
    root.join(PRICE_TABLE_BACKUP_FILE)
}

/// Load the stored table. `Ok(None)` when the file does not exist yet; a
/// present-but-corrupt file is an error (never silently replaced).
pub fn load(root: &Path) -> Result<Option<XPriceTable>, PriceSyncError> {
    match std::fs::read(price_table_path(root)) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|err| PriceSyncError::CorruptTable(err.to_string())),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
    }
}

/// Parse the four write-operation prices from the pricing page HTML.
///
/// Each field is anchored by the exact text of its label cell (for example
/// `Post: Create` — not a prefix match, so it never collides with
/// `Post: Create (with URL)`). A missing label, a non-USD currency, a
/// negative or zero price, or an unparseable cell returns a [`BlockReason`].
pub fn parse_pricing_html(html: &str) -> Result<ParsedPrices, BlockReason> {
    let mut found: [Option<u64>; 4] = [None; 4];
    for (label, cost) in extract_rows(html) {
        let Some(field) = PriceField::ALL
            .iter()
            .copied()
            .find(|field| field.anchor() == label)
        else {
            continue;
        };
        match parse_cost_micro(&cost) {
            Ok(value) => {
                let slot = &mut found[field.index()];
                if let Some(previous) = *slot {
                    if previous != value {
                        return Err(BlockReason::ParseFailed {
                            field: field.key(),
                            detail: format!(
                                "conflicting duplicate rows ({previous} vs {value} micro-USD)"
                            ),
                        });
                    }
                } else {
                    *slot = Some(value);
                }
            }
            Err(CostIssue::Negative) => {
                return Err(BlockReason::NegativePrice { field: field.key() })
            }
            Err(CostIssue::Zero) => return Err(BlockReason::ZeroPrice { field: field.key() }),
            Err(CostIssue::Currency(currency)) => {
                return Err(BlockReason::CurrencyChanged {
                    field: field.key(),
                    currency,
                })
            }
            Err(CostIssue::Parse(detail)) => {
                return Err(BlockReason::ParseFailed {
                    field: field.key(),
                    detail,
                })
            }
        }
    }
    for field in PriceField::ALL {
        if found[field.index()].is_none() {
            return Err(BlockReason::MissingField { field: field.key() });
        }
    }
    Ok(ParsedPrices {
        post: found[0].unwrap_or(0),
        post_with_url: found[1].unwrap_or(0),
        summoned: found[2].unwrap_or(0),
        media_metadata: found[3].unwrap_or(0),
    })
}

/// True when `new` moved away from `old` by strictly more than 50 %.
///
/// Exactly 50 % is allowed (`>`, not `>=`); integer arithmetic only.
fn change_exceeds_half(old: u64, new: u64) -> bool {
    let diff = old.abs_diff(new) as u128;
    diff * 100 > (old as u128) * (MAX_CHANGE_PERCENT as u128)
}

/// True when `verified_at` is strictly more than 30 days before `today`
/// (or cannot be parsed as a date).
pub fn is_stale(verified_at: &str, today: &str) -> bool {
    let (Some((vy, vm, vd)), Some((ty, tm, td))) = (parse_date(verified_at), parse_date(today))
    else {
        return true;
    };
    let verified_days = days_from_civil(vy, vm, vd);
    let today_days = days_from_civil(ty, tm, td);
    today_days - verified_days > AUTO_SYNC_AFTER_DAYS
}

/// True when an app start should kick off a background sync: the effective
/// table (stored file, or the built-in baseline when absent) is stale, or the
/// stored file cannot be read.
pub fn needs_auto_sync(root: &Path, today: &str) -> bool {
    let table = match load(root) {
        Ok(Some(table)) => table,
        Ok(None) => XPriceTable::baseline(),
        Err(_) => return true,
    };
    is_stale(&table.verified_at, today)
}

/// Manual sync: fetch the official pricing page, validate guardrails, write
/// the new table atomically and keep the previous version in `.bak`.
pub fn sync(root: &Path) -> Result<SyncOutcome, PriceSyncError> {
    sync_at(root, &today_utc(), false, fetch_pricing_page)
}

/// Manual sync with human confirmation for a legitimate large change: only
/// the >50 % guard is bypassed; zero / negative / missing / currency / parse
/// / fetch guards still block.
pub fn sync_force(root: &Path) -> Result<SyncOutcome, PriceSyncError> {
    sync_at(root, &today_utc(), true, fetch_pricing_page)
}

/// Restore the previous table from `x-price-table.json.bak` atomically.
/// The backup file is kept (rollback is idempotent).
pub fn rollback(root: &Path) -> Result<XPriceTable, PriceSyncError> {
    let Some(_guard) = SyncGuard::acquire(root) else {
        return Err(PriceSyncError::SyncInProgress);
    };
    let bytes = match std::fs::read(backup_path(root)) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(PriceSyncError::NoBackup)
        }
        Err(err) => return Err(err.into()),
    };
    let table: XPriceTable = serde_json::from_slice(&bytes)
        .map_err(|err| PriceSyncError::CorruptBackup(err.to_string()))?;
    crate::write_atomic(&price_table_path(root), &bytes)?;
    Ok(table)
}

/// Startup hook: when the table is stale (>30 days), spawn one background
/// sync and return its handle immediately so app startup is never blocked.
/// Returns `None` when the table is still fresh.
pub fn auto_sync_on_startup(
    root: &Path,
) -> Option<std::thread::JoinHandle<Result<SyncOutcome, PriceSyncError>>> {
    spawn_auto_sync_with(root, &today_utc(), fetch_pricing_page)
}

fn spawn_auto_sync_with<F>(
    root: &Path,
    today: &str,
    fetch: F,
) -> Option<std::thread::JoinHandle<Result<SyncOutcome, PriceSyncError>>>
where
    F: FnOnce() -> Result<String, FetchError> + Send + 'static,
{
    if !needs_auto_sync(root, today) {
        return None;
    }
    let root = root.to_path_buf();
    let today = today.to_string();
    Some(std::thread::spawn(move || {
        sync_at(&root, &today, false, fetch)
    }))
}

/// Fetch the official pricing page with a 10 s total timeout and an 8 MiB
/// body cap. No redirects, no proxy, HTTPS only.
pub fn fetch_pricing_page() -> Result<String, FetchError> {
    let agent = build_http_agent();
    let mut response = agent
        .get(PRICING_PAGE_URL)
        .header("Accept", "text/html,application/xhtml+xml")
        .call()
        .map_err(|err| FetchError {
            detail: format!("request failed: {err}"),
        })?;
    let status = response.status().as_u16();
    if status != 200 {
        return Err(FetchError {
            detail: format!("unexpected HTTP status {status}"),
        });
    }
    response
        .body_mut()
        .with_config()
        .limit(MAX_RESPONSE_BYTES as u64)
        .read_to_string()
        .map_err(|err| FetchError {
            detail: format!("body read failed: {err}"),
        })
}

fn build_http_agent() -> ureq::Agent {
    // `ring` avoids `aws-lc-rs`'s cmake build requirement, matching the
    // adapter HTTP transport.
    #[allow(deprecated)]
    let provider = std::sync::Arc::new(rustls::crypto::ring::default_provider());
    let tls_config = ureq::tls::TlsConfig::builder()
        .root_certs(ureq::tls::RootCerts::WebPki)
        .unversioned_rustls_crypto_provider(provider)
        .build();
    let config = ureq::config::Config::builder()
        .proxy(None)
        .https_only(true)
        .max_redirects(0)
        .http_status_as_error(false)
        .timeout_global(Some(SYNC_TIMEOUT))
        .timeout_connect(Some(SYNC_TIMEOUT))
        .tls_config(tls_config)
        .build();
    ureq::Agent::new_with_config(config)
}

fn sync_at<F>(
    root: &Path,
    today: &str,
    force: bool,
    fetch: F,
) -> Result<SyncOutcome, PriceSyncError>
where
    F: FnOnce() -> Result<String, FetchError>,
{
    let Some(_guard) = SyncGuard::acquire(root) else {
        return Ok(blocked(BlockReason::ConcurrentSync));
    };

    let path = price_table_path(root);
    let existing = match std::fs::read(&path) {
        Ok(bytes) => Some(bytes),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => return Err(err.into()),
    };
    let old = match &existing {
        Some(bytes) => match serde_json::from_slice::<XPriceTable>(bytes) {
            Ok(table) => table,
            Err(err) => {
                return Ok(blocked(BlockReason::CorruptCurrentTable {
                    detail: err.to_string(),
                }))
            }
        },
        None => XPriceTable::baseline(),
    };

    let html = match fetch() {
        Ok(html) => html,
        Err(err) => return Ok(blocked(BlockReason::FetchFailed { detail: err.detail })),
    };
    let parsed = match parse_pricing_html(&html) {
        Ok(parsed) => parsed,
        Err(reason) => return Ok(blocked(reason)),
    };

    if !force {
        for field in PriceField::ALL {
            let old_price = old.get(field);
            let new_price = parsed.get(field);
            if change_exceeds_half(old_price, new_price) {
                return Ok(blocked(BlockReason::ChangeTooLarge {
                    field: field.key(),
                    old_micro_usd: old_price,
                    new_micro_usd: new_price,
                }));
            }
        }
    }

    let new_table = XPriceTable {
        version: old.version.saturating_add(1),
        verified_at: today.to_string(),
        post: parsed.post,
        post_with_url: parsed.post_with_url,
        summoned: parsed.summoned,
        media_metadata: parsed.media_metadata,
    };

    // Keep the previous on-disk version for manual rollback before replacing.
    if let Some(bytes) = &existing {
        crate::write_atomic(&backup_path(root), bytes)?;
    }
    let json = serde_json::to_vec_pretty(&new_table)?;
    crate::write_atomic(&path, &json)?;

    Ok(SyncOutcome::Updated {
        version: new_table.version,
        verified_at: new_table.verified_at,
        forced: force,
    })
}

fn blocked(reason: BlockReason) -> SyncOutcome {
    eprintln!("[crevv-store][x-pricing] sync blocked: {reason}");
    SyncOutcome::Blocked { reason }
}

// ---- re-entry lock -------------------------------------------------------

static SYNC_IN_FLIGHT: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());

/// RAII guard refusing a second concurrent sync/rollback for the same root.
struct SyncGuard {
    key: PathBuf,
}

impl SyncGuard {
    fn acquire(root: &Path) -> Option<Self> {
        let key = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        let mut in_flight = SYNC_IN_FLIGHT
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !in_flight.insert(key.clone()) {
            return None;
        }
        Some(Self { key })
    }
}

impl Drop for SyncGuard {
    fn drop(&mut self) {
        let mut in_flight = SYNC_IN_FLIGHT
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        in_flight.remove(&self.key);
    }
}

// ---- HTML parsing --------------------------------------------------------

/// Remove `<script>` and `<style>` blocks so embedded bundle text (which may
/// repeat the pricing labels, or even literal row markup inside a string)
/// can never be mistaken for table rows.
fn strip_script_and_style(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut pos = 0;
    while pos < html.len() {
        let script = find_ci(html, "<script", pos);
        let style = find_ci(html, "<style", pos);
        let next = match (script, style) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        let Some(open) = next else {
            out.push_str(&html[pos..]);
            break;
        };
        out.push_str(&html[pos..open]);
        let tag_end = html[open..]
            .find('>')
            .map(|i| open + i + 1)
            .unwrap_or(html.len());
        let closing = if script == Some(open) {
            "</script>"
        } else {
            "</style>"
        };
        let close_at = find_ci(html, closing, tag_end)
            .map(|i| i + closing.len())
            .unwrap_or(html.len());
        pos = close_at;
    }
    out
}

/// Extract `(label, cost)` pairs from every table row that has at least two
/// `<td>` cells. Header rows (`<th>`) and script text are ignored because
/// `<script>`/`<style>` blocks are stripped and only literal `<tr>` / `<td>`
/// tags are scanned.
fn extract_rows(html: &str) -> Vec<(String, String)> {
    let cleaned = strip_script_and_style(html);
    let html = cleaned.as_str();
    let mut rows = Vec::new();
    let mut pos = 0;
    while let Some(open) = find_ci(html, "<tr", pos) {
        let after = open + 3;
        let bytes = html.as_bytes();
        if after < bytes.len()
            && !(bytes[after].is_ascii_whitespace() || bytes[after] == b'>' || bytes[after] == b'/')
        {
            pos = after;
            continue;
        }
        let Some(gt) = html[after..].find('>') else {
            break;
        };
        let body_start = after + gt + 1;
        let Some(close) = find_ci(html, "</tr>", body_start) else {
            break;
        };
        let row = &html[body_start..close];
        pos = close + 5;

        let mut cells = Vec::new();
        let mut cell_pos = 0;
        while let Some(td) = find_ci(row, "<td", cell_pos) {
            let td_after = td + 3;
            let rb = row.as_bytes();
            if td_after < rb.len() && !(rb[td_after].is_ascii_whitespace() || rb[td_after] == b'>')
            {
                cell_pos = td_after;
                continue;
            }
            let Some(td_gt) = row[td_after..].find('>') else {
                break;
            };
            let cell_start = td_after + td_gt + 1;
            let Some(cell_end) = find_ci(row, "</td>", cell_start) else {
                break;
            };
            cells.push(normalize_text(&row[cell_start..cell_end]));
            cell_pos = cell_end + 5;
        }
        if cells.len() >= 2 {
            rows.push((cells[0].clone(), cells[1].clone()));
        }
    }
    rows
}

/// ASCII case-insensitive substring search returning a byte index.
fn find_ci(haystack: &str, needle: &str, from: usize) -> Option<usize> {
    let hb = haystack.as_bytes();
    let nb = needle.as_bytes();
    if nb.is_empty() || from >= hb.len() || hb.len() - from < nb.len() {
        return None;
    }
    let last = hb.len() - nb.len();
    let mut i = from;
    while i <= last {
        if hb[i..i + nb.len()].eq_ignore_ascii_case(nb) {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// Strip tags, decode basic HTML entities and collapse whitespace.
fn normalize_text(fragment: &str) -> String {
    let mut stripped = String::with_capacity(fragment.len());
    let mut in_tag = false;
    for ch in fragment.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            other if !in_tag => stripped.push(other),
            _ => {}
        }
    }
    decode_entities(&stripped)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn decode_entities(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut iter = text.char_indices().peekable();
    while let Some((idx, ch)) = iter.next() {
        if ch != '&' {
            out.push(ch);
            continue;
        }
        let Some(semi_rel) = text[idx..].find(';') else {
            out.push(ch);
            continue;
        };
        if !(2..=10).contains(&semi_rel) {
            out.push(ch);
            continue;
        }
        let entity = &text[idx + 1..idx + semi_rel];
        let replacement: Option<String> = match entity {
            "amp" => Some("&".to_string()),
            "lt" => Some("<".to_string()),
            "gt" => Some(">".to_string()),
            "quot" => Some("\"".to_string()),
            "apos" => Some("'".to_string()),
            "nbsp" => Some(" ".to_string()),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                u32::from_str_radix(&entity[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
                    .map(|c| c.to_string())
            }
            _ if entity.starts_with('#') => entity[1..]
                .parse::<u32>()
                .ok()
                .and_then(char::from_u32)
                .map(|c| c.to_string()),
            _ => None,
        };
        if let Some(replacement) = replacement {
            out.push_str(&replacement);
            let target = idx + semi_rel + 1;
            while let Some(&(next_idx, _)) = iter.peek() {
                if next_idx < target {
                    iter.next();
                } else {
                    break;
                }
            }
        } else {
            out.push(ch);
        }
    }
    out
}

// ---- cost cell parsing ---------------------------------------------------

enum CostIssue {
    Negative,
    Zero,
    Currency(String),
    Parse(String),
}

/// Parse a cost cell such as `$0.015 per request` into whole micro-USD.
///
/// USD is the only accepted currency (`$` or a leading `USD` code). Other
/// currency symbols/codes, a missing currency, a negative amount, zero, more
/// than six decimal places, or garbage all fail with a typed issue.
fn parse_cost_micro(text: &str) -> Result<u64, CostIssue> {
    let s = text.trim();
    if s.is_empty() {
        return Err(CostIssue::Parse("empty cost cell".to_string()));
    }
    if s.starts_with('-') || s.starts_with('\u{2212}') {
        return Err(CostIssue::Negative);
    }
    let rest = if let Some(r) = s.strip_prefix('$') {
        r.trim_start()
    } else if let Some(r) = strip_currency_code(s, "USD") {
        r.trim_start()
    } else if let Some(currency) = detect_other_currency(s) {
        return Err(CostIssue::Currency(currency));
    } else if s.starts_with(|c: char| c.is_ascii_digit()) {
        return Err(CostIssue::Currency("<none>".to_string()));
    } else {
        return Err(CostIssue::Parse(format!("unrecognised cost {s:?}")));
    };
    if rest.starts_with('-') || rest.starts_with('\u{2212}') {
        return Err(CostIssue::Negative);
    }

    let token_len = rest
        .char_indices()
        .take_while(|(_, c)| c.is_ascii_digit() || *c == '.' || *c == ',')
        .map(|(i, c)| i + c.len_utf8())
        .last()
        .unwrap_or(0);
    let token = &rest[..token_len];
    let cleaned: String = token.chars().filter(|c| *c != ',').collect();
    if cleaned.is_empty() {
        return Err(CostIssue::Parse(format!("no amount in cost {s:?}")));
    }
    let mut parts = cleaned.split('.');
    let int_part = parts.next().unwrap_or("");
    let frac_part = parts.next().unwrap_or("");
    if parts.next().is_some() {
        return Err(CostIssue::Parse(format!(
            "multiple decimal points in cost {s:?}"
        )));
    }
    if int_part.is_empty() && frac_part.is_empty() {
        return Err(CostIssue::Parse(format!("no digits in cost {s:?}")));
    }
    if !int_part.chars().all(|c| c.is_ascii_digit())
        || !frac_part.chars().all(|c| c.is_ascii_digit())
    {
        return Err(CostIssue::Parse(format!("malformed amount {s:?}")));
    }
    if frac_part.len() > 6 {
        return Err(CostIssue::Parse(format!(
            "more than 6 decimal places in cost {s:?}"
        )));
    }
    let int_value: u128 = if int_part.is_empty() {
        0
    } else {
        int_part
            .parse()
            .map_err(|_| CostIssue::Parse(format!("amount overflow {s:?}")))?
    };
    let mut padded = frac_part.to_string();
    while padded.len() < 6 {
        padded.push('0');
    }
    let frac_value: u128 = if padded.is_empty() {
        0
    } else {
        padded
            .parse()
            .map_err(|_| CostIssue::Parse(format!("malformed fraction {s:?}")))?
    };
    let micro = int_value
        .checked_mul(MICRO_USD_PER_USD as u128)
        .and_then(|v| v.checked_add(frac_value))
        .filter(|v| *v <= u64::MAX as u128)
        .ok_or_else(|| CostIssue::Parse(format!("amount overflow {s:?}")))?;
    let micro = micro as u64;
    if micro == 0 {
        return Err(CostIssue::Zero);
    }
    Ok(micro)
}

/// `Some(rest)` when `text` starts with `code` (case-insensitive) followed by
/// whitespace or a digit (so `USDA` is not treated as `USD`).
fn strip_currency_code<'a>(text: &'a str, code: &str) -> Option<&'a str> {
    let bytes = text.as_bytes();
    if bytes.len() <= code.len() || !bytes[..code.len()].eq_ignore_ascii_case(code.as_bytes()) {
        return None;
    }
    let next = bytes[code.len()];
    if next.is_ascii_whitespace() || next.is_ascii_digit() {
        Some(&text[code.len()..])
    } else {
        None
    }
}

fn detect_other_currency(text: &str) -> Option<String> {
    const SYMBOLS: [&str; 8] = ["€", "£", "¥", "₹", "₩", "₽", "¢", "₺"];
    for symbol in SYMBOLS {
        if text.starts_with(symbol) {
            return Some(symbol.to_string());
        }
    }
    const CODES: [&str; 8] = ["EUR", "GBP", "JPY", "CNY", "RMB", "AUD", "CAD", "INR"];
    for code in CODES {
        if strip_currency_code(text, code).is_some() {
            return Some(code.to_string());
        }
    }
    None
}

// ---- civil date helpers --------------------------------------------------

/// Parse `YYYY-MM-DD` or `YYYY-MM` (day 1) into a civil date.
fn parse_date(text: &str) -> Option<(i64, u32, u32)> {
    let text = text.trim();
    let parts: Vec<&str> = text.split('-').collect();
    match parts.as_slice() {
        [y, m, d] => {
            let year: i64 = y.parse().ok()?;
            let month: u32 = m.parse().ok()?;
            let day: u32 = d.parse().ok()?;
            if valid_date(year, month, day) {
                Some((year, month, day))
            } else {
                None
            }
        }
        [y, m] => {
            let year: i64 = y.parse().ok()?;
            let month: u32 = m.parse().ok()?;
            if (1970..=9999).contains(&year) && (1..=12).contains(&month) {
                Some((year, month, 1))
            } else {
                None
            }
        }
        _ => None,
    }
}

fn valid_date(year: i64, month: u32, day: u32) -> bool {
    if !(1970..=9999).contains(&year) || !(1..=12).contains(&month) || day == 0 {
        return false;
    }
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    day <= max_day
}

/// Days since 1970-01-01 (Howard Hinnant's civil-from-days inverse).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month as i64 + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Civil date from days since 1970-01-01 (Howard Hinnant).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    (if month <= 2 { y + 1 } else { y }, month, day)
}

fn today_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let (y, m, d) = civil_from_days(secs.div_euclid(86_400));
    format!("{y:04}-{m:02}-{d:02}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use tempfile::tempdir;

    /// Verbatim snapshot of the write-operations table from the official
    /// pricing page, fetched 2026-12-17.
    const OFFICIAL_SNAPSHOT: &str = include_str!("../tests/fixtures/x-pricing-2026-12-17.html");

    fn table(version: u32, verified_at: &str) -> XPriceTable {
        XPriceTable {
            version,
            verified_at: verified_at.to_string(),
            post: 15_000,
            post_with_url: 200_000,
            summoned: 10_000,
            media_metadata: 5_000,
        }
    }

    fn html_with_rows(rows: &[(&str, &str)]) -> String {
        let mut html = String::from("<table><tbody>");
        for (label, cost) in rows {
            html.push_str(&format!(
                "<tr><td><strong>{label}</strong></td><td>{cost}</td></tr>"
            ));
        }
        html.push_str("</tbody></table>");
        html
    }

    fn full_rows() -> Vec<(&'static str, &'static str)> {
        vec![
            (ANCHOR_POST, "$0.015 per request"),
            (ANCHOR_POST_WITH_URL, "$0.200 per request"),
            (ANCHOR_SUMMONED, "$0.010 per request"),
            (ANCHOR_MEDIA_METADATA, "$0.005 per request"),
        ]
    }

    fn write_file(root: &Path, table: &XPriceTable) {
        let json = serde_json::to_vec_pretty(table).unwrap();
        std::fs::write(price_table_path(root), json).unwrap();
    }

    fn ok_fetch() -> Result<String, FetchError> {
        Ok(OFFICIAL_SNAPSHOT.to_string())
    }

    // ---- parsing ---------------------------------------------------------

    #[test]
    fn parses_official_snapshot() {
        let parsed = parse_pricing_html(OFFICIAL_SNAPSHOT).unwrap();
        assert_eq!(parsed.post, 15_000);
        assert_eq!(parsed.post_with_url, 200_000);
        assert_eq!(parsed.summoned, 10_000);
        assert_eq!(parsed.media_metadata, 5_000);
    }

    #[test]
    fn anchor_match_is_exact_not_prefix() {
        // `Post: Create (with URL)` must not satisfy the `Post: Create` anchor.
        let html = html_with_rows(&[
            (ANCHOR_POST_WITH_URL, "$0.200 per request"),
            (ANCHOR_SUMMONED, "$0.010 per request"),
            (ANCHOR_MEDIA_METADATA, "$0.005 per request"),
        ]);
        assert_eq!(
            parse_pricing_html(&html),
            Err(BlockReason::MissingField { field: "post" })
        );
    }

    #[test]
    fn js_embedded_strings_are_ignored() {
        // The live page also carries JSX-like bundles with the same label
        // text; even a literal row inside a script string must be ignored.
        let html = "<script>_jsx(_components.td,{children:`Post: Create`}); \
                    _jsx(_components.td,{children:`$0.015 per request`}); \
                    var fake = \"<tr><td><strong>Post: Create</strong></td><td>$9.999 per request</td></tr>\";\
                    </script>";
        assert_eq!(
            parse_pricing_html(html),
            Err(BlockReason::MissingField { field: "post" })
        );
        let combined = format!("{html}{OFFICIAL_SNAPSHOT}");
        assert_eq!(parse_pricing_html(&combined).unwrap().post, 15_000);
    }

    #[test]
    fn missing_field_blocks() {
        let html = html_with_rows(&[
            (ANCHOR_POST, "$0.015 per request"),
            (ANCHOR_POST_WITH_URL, "$0.200 per request"),
            (ANCHOR_SUMMONED, "$0.010 per request"),
        ]);
        assert_eq!(
            parse_pricing_html(&html),
            Err(BlockReason::MissingField {
                field: "media_metadata"
            })
        );
    }

    #[test]
    fn zero_price_blocks() {
        let mut rows = full_rows();
        rows[0].1 = "$0.000 per request";
        let html = html_with_rows(&rows);
        assert_eq!(
            parse_pricing_html(&html),
            Err(BlockReason::ZeroPrice { field: "post" })
        );
    }

    #[test]
    fn negative_price_blocks() {
        for cost in ["-$0.015 per request", "$-0.015 per request", "USD -0.015"] {
            let mut rows = full_rows();
            rows[0].1 = cost;
            let html = html_with_rows(&rows);
            assert_eq!(
                parse_pricing_html(&html),
                Err(BlockReason::NegativePrice { field: "post" }),
                "cost {cost:?}"
            );
        }
    }

    #[test]
    fn currency_change_blocks() {
        for (cost, currency) in [
            ("€0.015 per request", "€"),
            ("£0.015 per request", "£"),
            ("EUR 0.015 per request", "EUR"),
            ("GBP 0.015", "GBP"),
            ("0.015 per request", "<none>"),
        ] {
            let mut rows = full_rows();
            rows[0].1 = cost;
            let html = html_with_rows(&rows);
            assert_eq!(
                parse_pricing_html(&html),
                Err(BlockReason::CurrencyChanged {
                    field: "post",
                    currency: currency.to_string()
                }),
                "cost {cost:?}"
            );
        }
    }

    #[test]
    fn usd_code_is_accepted_as_usd() {
        let mut rows = full_rows();
        rows[0].1 = "USD 0.015 per request";
        let html = html_with_rows(&rows);
        assert_eq!(parse_pricing_html(&html).unwrap().post, 15_000);
    }

    #[test]
    fn unparseable_cost_blocks() {
        for cost in ["N/A", "$", "$0.0150001 per request", "$1.2.3"] {
            let mut rows = full_rows();
            rows[0].1 = cost;
            let html = html_with_rows(&rows);
            assert!(
                matches!(
                    parse_pricing_html(&html),
                    Err(BlockReason::ParseFailed { field: "post", .. })
                ),
                "cost {cost:?} should fail to parse"
            );
        }
    }

    #[test]
    fn conflicting_duplicate_rows_block_and_equal_duplicates_are_ok() {
        let mut rows = full_rows();
        rows.push((ANCHOR_POST, "$0.016 per request"));
        assert!(matches!(
            parse_pricing_html(&html_with_rows(&rows)),
            Err(BlockReason::ParseFailed { field: "post", .. })
        ));
        let mut same = full_rows();
        same.push((ANCHOR_POST, "$0.015 per request"));
        assert_eq!(
            parse_pricing_html(&html_with_rows(&same)).unwrap().post,
            15_000
        );
    }

    #[test]
    fn entities_and_whitespace_are_normalized() {
        let html = "<table><tbody>\
            <tr><td>\n  <strong>Post:&nbsp;Create</strong> \n</td><td>\n $0.015 per request \n</td></tr>\
            <tr><td><strong>Post: Create (with URL)</strong></td><td>$0.200 per request</td></tr>\
            <tr><td><strong>Post: Create (summoned)</strong></td><td>$0.010 per request</td></tr>\
            <tr><td><strong>Media Metadata</strong></td><td>$0.005 per request</td></tr>\
            </tbody></table>";
        let parsed = parse_pricing_html(html).unwrap();
        assert_eq!(parsed.post, 15_000);
    }

    // ---- sync + guardrails ----------------------------------------------

    #[test]
    fn sync_writes_table_atomically_and_backs_up_previous() {
        let tmp = tempdir().unwrap();
        let old = table(3, "2026-11-01");
        write_file(tmp.path(), &old);
        let old_bytes = std::fs::read(price_table_path(tmp.path())).unwrap();

        let outcome = sync_at(tmp.path(), "2026-12-17", false, ok_fetch).unwrap();
        assert_eq!(
            outcome,
            SyncOutcome::Updated {
                version: 4,
                verified_at: "2026-12-17".to_string(),
                forced: false
            }
        );

        let stored = load(tmp.path()).unwrap().unwrap();
        assert_eq!(stored.version, 4);
        assert_eq!(stored.verified_at, "2026-12-17");
        assert_eq!(stored.post, 15_000);
        assert_eq!(stored.post_with_url, 200_000);
        assert_eq!(stored.summoned, 10_000);
        assert_eq!(stored.media_metadata, 5_000);

        // Backup keeps the exact previous bytes for rollback.
        assert_eq!(std::fs::read(backup_path(tmp.path())).unwrap(), old_bytes);

        // JSON field names/types align with CV-40.
        let value: serde_json::Value =
            serde_json::from_slice(&std::fs::read(price_table_path(tmp.path())).unwrap()).unwrap();
        let obj = value.as_object().unwrap();
        let mut keys: Vec<&String> = obj.keys().collect();
        keys.sort();
        assert_eq!(
            keys,
            vec![
                "media_metadata",
                "post",
                "post_with_url",
                "summoned",
                "verified_at",
                "version"
            ]
        );
        assert_eq!(obj["version"], serde_json::json!(4));
        assert_eq!(obj["verified_at"], serde_json::json!("2026-12-17"));
        assert_eq!(obj["post"], serde_json::json!(15_000u64));
        assert!(obj["post"].is_u64());

        // No temp files left behind.
        let leftovers: Vec<_> = std::fs::read_dir(tmp.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains("tmp"))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn first_sync_without_file_uses_builtin_baseline() {
        let tmp = tempdir().unwrap();
        let outcome = sync_at(tmp.path(), "2026-12-17", false, ok_fetch).unwrap();
        assert_eq!(
            outcome,
            SyncOutcome::Updated {
                version: 2,
                verified_at: "2026-12-17".to_string(),
                forced: false
            }
        );
        assert!(price_table_path(tmp.path()).exists());
        assert!(!backup_path(tmp.path()).exists());
    }

    #[test]
    fn change_over_50_percent_blocks_increase_and_decrease() {
        for (cost, new_micro) in [
            ("$0.0226 per request", 22_600u64), // +50.67 %
            ("$0.0074 per request", 7_400u64),  // -50.67 %
        ] {
            let tmp = tempdir().unwrap();
            let old = table(2, "2026-11-01");
            write_file(tmp.path(), &old);
            let old_bytes = std::fs::read(price_table_path(tmp.path())).unwrap();

            let mut rows = full_rows();
            rows[0].1 = cost;
            let html = html_with_rows(&rows);
            let outcome =
                sync_at(tmp.path(), "2026-12-17", false, move || Ok(html.clone())).unwrap();
            assert_eq!(
                outcome,
                SyncOutcome::Blocked {
                    reason: BlockReason::ChangeTooLarge {
                        field: "post",
                        old_micro_usd: 15_000,
                        new_micro_usd: new_micro
                    }
                }
            );
            // Old table untouched, no backup created on a blocked sync.
            assert_eq!(
                std::fs::read(price_table_path(tmp.path())).unwrap(),
                old_bytes
            );
            assert!(!backup_path(tmp.path()).exists());
        }
    }

    #[test]
    fn change_exactly_50_percent_is_allowed() {
        let tmp = tempdir().unwrap();
        write_file(tmp.path(), &table(2, "2026-11-01"));
        let mut rows = full_rows();
        rows[0].1 = "$0.0225 per request"; // exactly +50 %
        let html = html_with_rows(&rows);
        let outcome = sync_at(tmp.path(), "2026-12-17", false, move || Ok(html.clone())).unwrap();
        assert_eq!(
            outcome,
            SyncOutcome::Updated {
                version: 3,
                verified_at: "2026-12-17".to_string(),
                forced: false
            }
        );
        assert_eq!(load(tmp.path()).unwrap().unwrap().post, 22_500);
    }

    #[test]
    fn sync_force_overrides_large_change_only() {
        let tmp = tempdir().unwrap();
        write_file(tmp.path(), &table(2, "2026-11-01"));
        let mut rows = full_rows();
        rows[0].1 = "$0.030 per request"; // +100 %
        let html = html_with_rows(&rows);
        let outcome = sync_at(tmp.path(), "2026-12-17", true, move || Ok(html.clone())).unwrap();
        assert_eq!(
            outcome,
            SyncOutcome::Updated {
                version: 3,
                verified_at: "2026-12-17".to_string(),
                forced: true
            }
        );
        assert_eq!(load(tmp.path()).unwrap().unwrap().post, 30_000);
        assert_eq!(load(tmp.path()).unwrap().unwrap().version, 3);

        // Force still blocks zero, negative, missing, and currency changes.
        let cases: Vec<(String, BlockReason)> = vec![
            (
                {
                    let mut r = full_rows();
                    r[0].1 = "$0.000 per request";
                    html_with_rows(&r)
                },
                BlockReason::ZeroPrice { field: "post" },
            ),
            (
                {
                    let mut r = full_rows();
                    r[0].1 = "-$0.015 per request";
                    html_with_rows(&r)
                },
                BlockReason::NegativePrice { field: "post" },
            ),
            (
                html_with_rows(&full_rows()[..3]),
                BlockReason::MissingField {
                    field: "media_metadata",
                },
            ),
            (
                {
                    let mut r = full_rows();
                    r[0].1 = "€0.015 per request";
                    html_with_rows(&r)
                },
                BlockReason::CurrencyChanged {
                    field: "post",
                    currency: "€".to_string(),
                },
            ),
        ];
        for (html, expected) in cases {
            let tmp = tempdir().unwrap();
            write_file(tmp.path(), &table(2, "2026-11-01"));
            let before = std::fs::read(price_table_path(tmp.path())).unwrap();
            let outcome =
                sync_at(tmp.path(), "2026-12-17", true, move || Ok(html.clone())).unwrap();
            assert_eq!(outcome, SyncOutcome::Blocked { reason: expected });
            assert_eq!(std::fs::read(price_table_path(tmp.path())).unwrap(), before);
        }
    }

    #[test]
    fn offline_fetch_failure_keeps_old_table() {
        let tmp = tempdir().unwrap();
        write_file(tmp.path(), &table(2, "2026-11-01"));
        let before = std::fs::read(price_table_path(tmp.path())).unwrap();
        let outcome = sync_at(tmp.path(), "2026-12-17", false, || {
            Err(FetchError {
                detail: "offline".to_string(),
            })
        })
        .unwrap();
        assert_eq!(
            outcome,
            SyncOutcome::Blocked {
                reason: BlockReason::FetchFailed {
                    detail: "offline".to_string()
                }
            }
        );
        assert_eq!(std::fs::read(price_table_path(tmp.path())).unwrap(), before);
        assert!(!backup_path(tmp.path()).exists());
    }

    #[test]
    fn corrupt_current_table_blocks_and_is_preserved() {
        let tmp = tempdir().unwrap();
        let corrupt = b"{ this is not json";
        std::fs::write(price_table_path(tmp.path()), corrupt).unwrap();
        let outcome = sync_at(tmp.path(), "2026-12-17", false, ok_fetch).unwrap();
        assert!(matches!(
            outcome,
            SyncOutcome::Blocked {
                reason: BlockReason::CorruptCurrentTable { .. }
            }
        ));
        assert_eq!(
            std::fs::read(price_table_path(tmp.path())).unwrap(),
            corrupt
        );
        assert!(load(tmp.path()).is_err());
    }

    #[test]
    fn load_tolerates_unknown_fields() {
        let tmp = tempdir().unwrap();
        std::fs::write(
            price_table_path(tmp.path()),
            br#"{"version":2,"verified_at":"2026-11-01","post":15000,"post_with_url":200000,"summoned":10000,"media_metadata":5000,"note":"extra"}"#,
        )
        .unwrap();
        let loaded = load(tmp.path()).unwrap().unwrap();
        assert_eq!(loaded.version, 2);
        assert_eq!(loaded.post, 15_000);
    }

    // ---- rollback --------------------------------------------------------

    #[test]
    fn rollback_restores_previous_table() {
        let tmp = tempdir().unwrap();
        let old = table(2, "2026-11-01");
        write_file(tmp.path(), &old);
        let old_bytes = std::fs::read(price_table_path(tmp.path())).unwrap();
        sync_at(tmp.path(), "2026-12-17", false, ok_fetch).unwrap();
        assert_eq!(load(tmp.path()).unwrap().unwrap().version, 3);

        let restored = rollback(tmp.path()).unwrap();
        assert_eq!(restored, old);
        assert_eq!(
            std::fs::read(price_table_path(tmp.path())).unwrap(),
            old_bytes
        );
        // Backup is kept; a second rollback is a no-op restore.
        assert!(backup_path(tmp.path()).exists());
        assert_eq!(rollback(tmp.path()).unwrap(), old);
    }

    #[test]
    fn rollback_without_backup_errors() {
        let tmp = tempdir().unwrap();
        write_file(tmp.path(), &table(2, "2026-11-01"));
        assert!(matches!(
            rollback(tmp.path()),
            Err(PriceSyncError::NoBackup)
        ));
    }

    #[test]
    fn rollback_corrupt_backup_errors_and_keeps_main() {
        let tmp = tempdir().unwrap();
        write_file(tmp.path(), &table(2, "2026-11-01"));
        let before = std::fs::read(price_table_path(tmp.path())).unwrap();
        std::fs::write(backup_path(tmp.path()), b"garbage").unwrap();
        assert!(matches!(
            rollback(tmp.path()),
            Err(PriceSyncError::CorruptBackup(_))
        ));
        assert_eq!(std::fs::read(price_table_path(tmp.path())).unwrap(), before);
    }

    // ---- auto sync trigger ----------------------------------------------

    #[test]
    fn date_helpers_round_trip() {
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        for date in [(2026, 12, 17), (2024, 2, 29), (2000, 1, 1), (1999, 12, 31)] {
            let days = days_from_civil(date.0, date.1, date.2);
            assert_eq!(civil_from_days(days), date);
        }
        assert_eq!(
            days_from_civil(2026, 12, 16) - days_from_civil(2026, 11, 16),
            30
        );
        assert!(parse_date("2026-02-29").is_none());
        assert!(parse_date("2024-02-29").is_some());
    }

    #[test]
    fn stale_threshold_is_strictly_more_than_30_days() {
        assert!(!is_stale("2026-11-16", "2026-12-16")); // exactly 30 days
        assert!(is_stale("2026-11-16", "2026-12-17")); // 31 days
        assert!(!is_stale("2026-12", "2026-12-31")); // month-only: 2026-12-01 + 30d
        assert!(is_stale("2026-12", "2027-01-01")); // 31 days
        assert!(is_stale("not-a-date", "2026-12-17"));
        assert!(!is_stale("2027-01-01", "2026-12-17")); // future date is not stale
    }

    #[test]
    fn needs_auto_sync_uses_baseline_or_stored_table() {
        let tmp = tempdir().unwrap();
        // No file: baseline verified_at is "2026-12".
        assert!(!needs_auto_sync(tmp.path(), "2026-12-17"));
        assert!(needs_auto_sync(tmp.path(), "2027-01-01"));

        write_file(tmp.path(), &table(2, "2026-11-01"));
        assert!(needs_auto_sync(tmp.path(), "2026-12-17"));
        write_file(tmp.path(), &table(2, "2026-12-10"));
        assert!(!needs_auto_sync(tmp.path(), "2026-12-17"));
    }

    #[test]
    fn auto_sync_runs_in_background_only_when_stale() {
        let tmp = tempdir().unwrap();
        write_file(tmp.path(), &table(2, "2026-01-01"));

        let (started_tx, started_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let fetch = move || {
            let _ = started_tx.send(());
            let _ = release_rx.recv_timeout(Duration::from_secs(5));
            Ok(OFFICIAL_SNAPSHOT.to_string())
        };
        // Returns immediately even though the fetch blocks on `release`.
        let handle = spawn_auto_sync_with(tmp.path(), "2026-12-17", fetch)
            .expect("stale table must spawn a background sync");
        started_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("background sync should start");
        assert!(!handle.is_finished());
        release_tx.send(()).unwrap();
        let result = handle.join().unwrap().unwrap();
        assert_eq!(
            result,
            SyncOutcome::Updated {
                version: 3,
                verified_at: "2026-12-17".to_string(),
                forced: false
            }
        );

        // Fresh table: no thread is spawned.
        write_file(tmp.path(), &table(2, "2026-12-10"));
        let spawned = spawn_auto_sync_with(tmp.path(), "2026-12-17", || {
            panic!("fetch must not run for a fresh table")
        });
        assert!(spawned.is_none());
    }

    // ---- concurrency lock ------------------------------------------------

    #[test]
    fn concurrent_sync_for_same_root_is_rejected() {
        let tmp = tempdir().unwrap();
        write_file(tmp.path(), &table(2, "2026-11-01"));
        let root = tmp.path().to_path_buf();

        let (started_tx, started_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let worker_root = root.clone();
        let worker = std::thread::spawn(move || {
            sync_at(&worker_root, "2026-12-17", false, move || {
                let _ = started_tx.send(());
                let _ = release_rx.recv_timeout(Duration::from_secs(5));
                Ok(OFFICIAL_SNAPSHOT.to_string())
            })
        });
        started_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("first sync should reach fetch");

        // A second sync while the first is in flight must not fetch or write.
        let second = sync_at(&root, "2026-12-17", false, || {
            panic!("second sync must not fetch while locked")
        })
        .unwrap();
        assert_eq!(
            second,
            SyncOutcome::Blocked {
                reason: BlockReason::ConcurrentSync
            }
        );

        release_tx.send(()).unwrap();
        let first = worker.join().unwrap().unwrap();
        assert_eq!(
            first,
            SyncOutcome::Updated {
                version: 3,
                verified_at: "2026-12-17".to_string(),
                forced: false
            }
        );

        // Lock is released after the first sync finishes.
        let third = sync_at(&root, "2026-12-18", false, ok_fetch).unwrap();
        assert_eq!(
            third,
            SyncOutcome::Updated {
                version: 4,
                verified_at: "2026-12-18".to_string(),
                forced: false
            }
        );
    }

    // ---- UI-facing serialisation ----------------------------------------

    #[test]
    fn outcome_serialises_for_ui() {
        let updated = serde_json::to_value(SyncOutcome::Updated {
            version: 4,
            verified_at: "2026-12-17".to_string(),
            forced: false,
        })
        .unwrap();
        assert_eq!(
            updated,
            serde_json::json!({
                "outcome": "updated",
                "version": 4,
                "verified_at": "2026-12-17",
                "forced": false
            })
        );

        let blocked = serde_json::to_value(SyncOutcome::Blocked {
            reason: BlockReason::ChangeTooLarge {
                field: "post",
                old_micro_usd: 15_000,
                new_micro_usd: 30_000,
            },
        })
        .unwrap();
        assert_eq!(blocked["outcome"], "blocked");
        assert_eq!(blocked["reason"]["kind"], "change_too_large");
        assert_eq!(blocked["reason"]["field"], "post");
        assert_eq!(blocked["reason"]["old_micro_usd"], 15_000);
        assert_eq!(blocked["reason"]["new_micro_usd"], 30_000);
    }
}
