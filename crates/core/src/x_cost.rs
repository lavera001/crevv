//! X pay-per-use publish cost estimation (CV-40, L1, SPEC-X-COST-001 v4).
//!
//! Pure and local: given a set of posts and a price table, return an estimate
//! in USD plus the per-post tier breakdown. No network, no clock, no I/O,
//! no global state — the same inputs always give the same output.
//!
//! Boundary (CV-38 / CV-37 anti-collision): this module owns exactly one new
//! file and one line in `lib.rs`. It does not read config, does not touch
//! `engine.*` / `draft.*` / `draft_lint`, and is not wired into `dispatch`.
//!
//! Price table is read-only here. Fetching / parsing / refreshing X's prices
//! is CV-56's job; this module only consumes the table it is handed. Prices
//! are whole micro-USD (1_000_000 uUSD = $1.00), so sums are exact and
//! comparison in tests never needs an epsilon. The table carries `version`
//! and `verified_at` so a stale table is visible to callers.
//!
//! Tier precedence: a post whose text contains a URL is [`Tier::PostWithUrl`]
//! ($0.20) even if it is also a summoned reply; only then is
//! [`Tier::Summoned`] ($0.01) considered; everything else — including a
//! quote post and a plain reply — is [`Tier::Post`] ($0.015). Each post in a
//! thread is classified independently and summed. Per-media metadata
//! ($0.005 each) is added on top of the post's tier price.

/// One millionth of a USD. All prices and totals are whole counts of these.
pub const MICRO_USD_PER_USD: u64 = 1_000_000;

/// The price table shape. Read-only consumer: no setter, no refresh here.
///
/// All price fields are micro-USD. `verified_at` is an ISO-8601 date the
/// prices were last checked against X's official pricing page; `version`
/// is bumped by whoever maintains the table (CV-56).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PriceTable {
    pub version: u32,
    pub verified_at: &'static str,
    /// Plain post / quote / plain reply ($0.015).
    pub post: u64,
    /// Post containing a URL ($0.20).
    pub post_with_url: u64,
    /// Summoned reply without a URL ($0.01).
    pub summoned: u64,
    /// Per-media metadata fee, charged per media item ($0.005).
    pub media_metadata: u64,
}

/// X pay-per-use prices in effect 2026-04-20, re-verified 2026-12.
///
/// Kept here as the read-only snapshot this estimator defaults against;
/// CV-56 owns keeping it current. $0.015 / $0.20 / $0.01 / $0.005.
pub const X_PRICE_TABLE_V1: PriceTable = PriceTable {
    version: 1,
    verified_at: "2026-12",
    post: 15_000,
    post_with_url: 200_000,
    summoned: 10_000,
    media_metadata: 5_000,
};

/// Which price tier a single post landed in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
    Post,
    PostWithUrl,
    Summoned,
}

impl Tier {
    /// Stable machine-readable name for the tier (matches the price key).
    pub fn as_str(self) -> &'static str {
        match self {
            Tier::Post => "post",
            Tier::PostWithUrl => "post_with_url",
            Tier::Summoned => "summoned",
        }
    }
}

/// One post's cost input. `media_count` is the number of attached media
/// items; `is_summoned` is true for a summoned reply.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostInput {
    pub text: String,
    pub media_count: u32,
    pub is_summoned: bool,
}

impl PostInput {
    pub fn new(text: impl Into<String>, media_count: u32, is_summoned: bool) -> Self {
        Self {
            text: text.into(),
            media_count,
            is_summoned,
        }
    }
}

/// One post's estimated cost.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PostCost {
    pub tier: Tier,
    /// Whole micro-USD for this post, including its media metadata.
    pub usd_micro: u64,
}

/// Result of [`estimate`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CostEstimate {
    /// Whole micro-USD for the whole set of posts.
    pub total_usd_micro: u64,
    pub per_post: Vec<PostCost>,
}

impl CostEstimate {
    /// Total in USD as a float (for display / JSON). The integer totals
    /// above remain the exact value; this conversion is display-only.
    pub fn total_usd(&self) -> f64 {
        self.total_usd_micro as f64 / MICRO_USD_PER_USD as f64
    }
}

/// Estimate the cost of a set of posts against a read-only price table.
///
/// Each post is classified independently: URL first, then summoned, then
/// plain. Media metadata is added per post. Returns the exact integer
/// micro-USD total plus a per-post tier breakdown.
pub fn estimate(posts: &[PostInput], price: &PriceTable) -> CostEstimate {
    let mut per_post = Vec::with_capacity(posts.len());
    let mut total = 0u64;
    for post in posts {
        let tier = if contains_url(&post.text) {
            Tier::PostWithUrl
        } else if post.is_summoned {
            Tier::Summoned
        } else {
            Tier::Post
        };
        let base = match tier {
            Tier::Post => price.post,
            Tier::PostWithUrl => price.post_with_url,
            Tier::Summoned => price.summoned,
        };
        let media = (post.media_count as u64).saturating_mul(price.media_metadata);
        let usd_micro = base.saturating_add(media);
        total = total.saturating_add(usd_micro);
        per_post.push(PostCost { tier, usd_micro });
    }
    CostEstimate {
        total_usd_micro: total,
        per_post,
    }
}

/// True when `text` contains an HTTP(S) URL or a bare domain name.
///
/// Rules (SPEC-X-COST-001 v2/v3):
/// - explicit `http://` / `https://` scheme counts, including short links;
/// - a bare domain such as `example.com` or `www.example.co.uk` counts;
/// - e-mail addresses do NOT count — including a dotted local part
///   (`john.doe@example.com`) and plus addressing (`j.d+tag@example.com`);
/// - Chinese punctuation (，。！？；：（）《》「」) terminates a bare domain,
///   so `看这里。example.com，谢谢` still detects `example.com`;
/// - scheme matching is case-insensitive; Unicode whitespace separates.
pub fn contains_url(text: &str) -> bool {
    !extract_url_matches(text).is_empty()
}

/// Extract all HTTP(S) URLs and bare domain tokens detected by the X cost
/// estimator's rules so preflight link warnings and cost estimation stay
/// strictly consistent.
pub fn extract_url_matches(text: &str) -> Vec<String> {
    let mut matches = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let rest_bytes = &bytes[i..];
        let is_http = rest_bytes.len() >= 7 && rest_bytes[..7].eq_ignore_ascii_case(b"http://");
        let is_https = rest_bytes.len() >= 8 && rest_bytes[..8].eq_ignore_ascii_case(b"https://");
        if is_http || is_https {
            let start = i;
            while i < bytes.len()
                && !bytes[i].is_ascii_whitespace()
                && bytes[i] < 0x80
            {
                i += 1;
            }
            let raw = text[start..i].trim_end_matches(|c: char| {
                matches!(c, ',' | '.' | ';' | ':' | ')' | ']' | '}')
            });
            matches.push(raw.to_string());
            continue;
        }
        if is_word_byte(bytes[i]) {
            let start = i;
            while i < bytes.len() && is_word_byte(bytes[i]) {
                i += 1;
            }
            let token = &text[start..i];
            if !token.contains('@') && looks_like_bare_domain(token) {
                matches.push(token.trim_end_matches('.').to_string());
            }
        } else {
            i += 1;
        }
    }
    matches
}

/// A byte that may appear inside an e-mail/domain "word": ASCII letter,
/// digit, dot, hyphen, plus, underscore, and `@` itself. Keeping `@` inside
/// the token is what lets the whole address be recognised and skipped.
/// Everything else (spaces, `/`, `:`, all CJK bytes) is a boundary.
fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'.' || b == b'-' || b == b'+' || b == b'_' || b == b'@'
}

/// Check a dot-separated token against the bare-domain shape.
///
/// Accepted: `example.com`, `www.example.com`, `a.co.uk`, `t.co`. A single
/// trailing dot (sentence punctuation) is ignored. Rejected: leading dots,
/// empty labels, a numeric-only last label (`version 1.2`), and tokens with
/// a double dot. The e-mail guard lives in [`contains_url`], which knows the
/// token's exact position.
fn looks_like_bare_domain(token: &str) -> bool {
    let token = token.trim_end_matches('.');
    if token.is_empty() || token.starts_with('.') || token.contains("..") {
        return false;
    }
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() < 2 {
        return false;
    }
    let tld = parts[parts.len() - 1];
    if tld.len() < 2 || !tld.chars().all(|c| c.is_ascii_alphabetic()) {
        return false;
    }
    parts.iter().all(|label| !label.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table() -> PriceTable {
        X_PRICE_TABLE_V1
    }

    // ---- three tiers -------------------------------------------------

    #[test]
    fn plain_post_is_015() {
        let r = estimate(&[PostInput::new("hello world", 0, false)], &table());
        assert_eq!(r.per_post[0].tier, Tier::Post);
        assert_eq!(r.per_post[0].usd_micro, 15_000);
        assert_eq!(r.total_usd_micro, 15_000);
        assert_eq!(r.total_usd(), 0.015);
    }

    #[test]
    fn summoned_reply_is_001() {
        let r = estimate(&[PostInput::new("thanks!", 0, true)], &table());
        assert_eq!(r.per_post[0].tier, Tier::Summoned);
        assert_eq!(r.total_usd_micro, 10_000);
    }

    #[test]
    fn post_with_url_is_020() {
        let r = estimate(
            &[PostInput::new("see https://example.com/a", 0, false)],
            &table(),
        );
        assert_eq!(r.per_post[0].tier, Tier::PostWithUrl);
        assert_eq!(r.total_usd_micro, 200_000);
    }

    #[test]
    fn url_beats_summoned() {
        let r = estimate(&[PostInput::new("reply https://t.co/x", 0, true)], &table());
        assert_eq!(r.per_post[0].tier, Tier::PostWithUrl);
        assert_eq!(r.total_usd_micro, 200_000);
    }

    #[test]
    fn quote_and_plain_reply_are_plain_post() {
        // `is_summoned: false` covers both quote posts and plain replies.
        let posts = [
            PostInput::new("quote text", 0, false),
            PostInput::new("reply text", 0, false),
        ];
        let r = estimate(&posts, &table());
        assert!(r.per_post.iter().all(|p| p.tier == Tier::Post));
        assert_eq!(r.total_usd_micro, 30_000);
    }

    // ---- media metadata ----------------------------------------------

    #[test]
    fn media_metadata_is_added_per_item() {
        let r = estimate(&[PostInput::new("pics", 3, false)], &table());
        assert_eq!(r.per_post[0].usd_micro, 15_000 + 3 * 5_000);
        assert_eq!(r.total_usd(), 0.03);
    }

    #[test]
    fn media_on_url_and_summoned_posts() {
        let posts = [
            PostInput::new("https://x.com/a", 1, false),
            PostInput::new("yo", 2, true),
        ];
        let r = estimate(&posts, &table());
        assert_eq!(r.per_post[0].usd_micro, 200_000 + 5_000);
        assert_eq!(r.per_post[1].usd_micro, 10_000 + 10_000);
        assert_eq!(r.total_usd_micro, 225_000);
    }

    // ---- URL boundaries ----------------------------------------------

    #[test]
    fn bare_domain_counts() {
        for text in ["go example.com now", "www.example.com", "a.co.uk link"] {
            assert!(contains_url(text), "expected URL in {text:?}");
        }
    }

    #[test]
    fn email_does_not_count() {
        for text in [
            "mail me at bob@example.com",
            "a@b.co.uk ok",
            // Dotted local part: `john.doe` looks like a bare domain (tld
            // `doe`) unless the whole address is recognised as a mailbox.
            "contact john.doe@example.com",
            "john.doe@example.co.uk",
            // Plus addressing: `+` separates local-part pieces, still e-mail.
            "j.d+tag@example.com",
            "first.last+news@gmail.com",
        ] {
            assert!(!contains_url(text), "e-mail must not count: {text:?}");
        }
    }

    #[test]
    fn email_and_real_domain_coexist() {
        // A mailbox must be skipped but a separate bare domain still counts.
        assert!(contains_url("mail a.b@example.com, see example.org"));
    }

    #[test]
    fn chinese_punctuation_terminates_domain() {
        // CJK punctuation is a boundary, so the domain token is clean.
        assert!(contains_url("看这里。example.com，谢谢"));
        assert!(contains_url("推荐：example.com！"));
    }

    #[test]
    fn short_link_counts() {
        assert!(contains_url("https://t.co/abc"));
        assert!(contains_url("bit.ly/short"));
    }

    #[test]
    fn scheme_is_case_insensitive() {
        assert!(contains_url("HTTP://EXAMPLE.COM"));
        assert!(contains_url("Https://Example.com/x"));
    }

    #[test]
    fn no_url_stays_plain() {
        for text in ["just words", "hello, world!", "version 1.2 release"] {
            assert!(!contains_url(text), "no URL expected in {text:?}");
        }
    }

    // ---- thread sum + exactness --------------------------------------

    #[test]
    fn thread_posts_classified_independently_and_summed() {
        let posts = [
            PostInput::new("plain", 0, false),        // 0.015
            PostInput::new("https://a.co", 0, false), // 0.20
            PostInput::new("summoned", 0, true),      // 0.01
            PostInput::new("pic", 2, false),          // 0.015 + 0.010
        ];
        let r = estimate(&posts, &table());
        assert_eq!(r.per_post.len(), 4);
        assert_eq!(
            r.per_post.iter().map(|p| p.usd_micro).collect::<Vec<_>>(),
            vec![15_000, 200_000, 10_000, 25_000]
        );
        assert_eq!(r.total_usd_micro, 250_000);
        assert_eq!(r.total_usd(), 0.25);
    }

    #[test]
    fn empty_thread_is_zero() {
        let r = estimate(&[], &table());
        assert!(r.per_post.is_empty());
        assert_eq!(r.total_usd_micro, 0);
    }

    #[test]
    fn price_table_is_honoured_read_only() {
        // A different (stale) table changes the result; the estimator never
        // mutates it and never fetches a new one.
        let custom = PriceTable {
            version: 7,
            verified_at: "2026-01",
            post: 20_000,
            post_with_url: 300_000,
            summoned: 5_000,
            media_metadata: 9_000,
        };
        let r = estimate(&[PostInput::new("x", 1, false)], &custom);
        assert_eq!(r.per_post[0].usd_micro, 29_000);
        assert_eq!(r.total_usd_micro, 29_000);
        assert_eq!(custom.version, 7); // unchanged
    }

    #[test]
    fn tier_as_str_matches_price_key() {
        assert_eq!(Tier::Post.as_str(), "post");
        assert_eq!(Tier::PostWithUrl.as_str(), "post_with_url");
        assert_eq!(Tier::Summoned.as_str(), "summoned");
    }
}
