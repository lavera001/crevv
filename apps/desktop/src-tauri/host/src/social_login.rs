//! Optional isolated native web login popup helper for the Tauri host.
//!
//! Security rules:
//! - Only hardcoded official HTTPS Creator Studio / SSO domains are permitted.
//! - Each `(platform, account_slot)` gets its own isolated webview storage:
//!   - macOS 14+: deterministic 16-byte `profile_identifier` (WKWebsiteDataStore).
//!   - macOS < 14: non-persistent `incognito` session (never uses shared defaultDataStore).
//!   - Windows / Linux: dedicated profile dir under
//!     `<bridge_data_root>/web-login-profiles/<platform>/<slot>` (0700 on Unix).
//! - Slot names are normalized to ASCII lowercase so case-insensitive filesystems
//!   cannot collide unexpectedly.
//! - Never reads, copies, or touches system browser cookies or profiles.
//! - Navigation guard enforces strict per-platform HTTPS hostname allowlists
//!   (no userinfo, port 443 only) for popup webviews without relaxing the `main`
//!   window's local-only guard.

use sha2::{Digest, Sha256};
#[cfg(not(target_os = "macos"))]
use std::path::{Path, PathBuf};

pub const SOCIAL_LOGIN_LABEL_PREFIX: &str = "social-login-";
const MAX_SLOT_LEN: usize = 32;
const PROFILE_ID_DOMAIN: &[u8] = b"crevv.social_login.profile.v1\0";
pub const MACOS_MIN_PERSISTENT_PROFILE_MAJOR: u64 = 14;
pub const MACOS_INCOGNITO_NOTICE: &str = "Persistent isolated login sessions require macOS 14 or newer. This window uses a temporary private session that does not persist after closing and does not share cookies with the app or other accounts.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MacOsSessionMode {
    PersistentProfile([u8; 16]),
    NonPersistentIncognito,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SocialLoginTarget {
    pub platform: &'static str,
    pub display_name: &'static str,
    pub start_url: &'static str,
    pub allowed_hosts: &'static [&'static str],
}

pub fn lookup_social_login_target(platform: &str) -> Option<SocialLoginTarget> {
    match platform.trim().to_ascii_lowercase().as_str() {
        "bilibili" => Some(SocialLoginTarget {
            platform: "bilibili",
            display_name: "Bilibili",
            start_url: "https://member.bilibili.com/platform/upload/video/frame",
            allowed_hosts: &[
                "member.bilibili.com",
                "passport.bilibili.com",
                "open.bilibili.com",
                "account.bilibili.com",
                "bilibili.com",
                "www.bilibili.com",
            ],
        }),
        "douyin" => Some(SocialLoginTarget {
            platform: "douyin",
            display_name: "Douyin",
            start_url: "https://creator.douyin.com/creator-micro/content/upload",
            allowed_hosts: &[
                "creator.douyin.com",
                "sso.douyin.com",
                "open.douyin.com",
                "developer.open-douyin.com",
                "douyin.com",
                "www.douyin.com",
            ],
        }),
        "toutiao" => Some(SocialLoginTarget {
            platform: "toutiao",
            display_name: "Toutiao",
            start_url: "https://mp.toutiao.com/profile_v4/graphic/publish",
            allowed_hosts: &[
                "mp.toutiao.com",
                "sso.toutiao.com",
                "toutiao.com",
                "www.toutiao.com",
            ],
        }),
        "wechatmp" => Some(SocialLoginTarget {
            platform: "wechatmp",
            display_name: "WeChat Official Account",
            start_url: "https://mp.weixin.qq.com/",
            allowed_hosts: &[
                "mp.weixin.qq.com",
                "weixin.qq.com",
                "open.weixin.qq.com",
            ],
        }),
        "weibo" => Some(SocialLoginTarget {
            platform: "weibo",
            display_name: "Weibo",
            start_url: "https://weibo.com/",
            allowed_hosts: &[
                "weibo.com",
                "www.weibo.com",
                "passport.weibo.com",
                "open.weibo.com",
                "api.weibo.com",
            ],
        }),
        "kuaishou" => Some(SocialLoginTarget {
            platform: "kuaishou",
            display_name: "Kuaishou",
            start_url: "https://cp.kuaishou.com/article/publish/video",
            allowed_hosts: &[
                "cp.kuaishou.com",
                "id.kuaishou.com",
                "open.kuaishou.com",
                "kuaishou.com",
                "www.kuaishou.com",
            ],
        }),
        "rednote" => Some(SocialLoginTarget {
            platform: "rednote",
            display_name: "RedNote (XHS)",
            start_url: "https://creator.xiaohongshu.com/publish/publish",
            allowed_hosts: &[
                "creator.xiaohongshu.com",
                "www.xiaohongshu.com",
                "xiaohongshu.com",
                "passport.xiaohongshu.com",
                "edith.xiaohongshu.com",
                "sso.xiaohongshu.com",
            ],
        }),
        "wechat" => Some(SocialLoginTarget {
            platform: "wechat",
            display_name: "WeChat Channels",
            start_url: "https://channels.weixin.qq.com/platform/post/create",
            allowed_hosts: &[
                "channels.weixin.qq.com",
                "mp.weixin.qq.com",
                "open.weixin.qq.com",
                "weixin.qq.com",
            ],
        }),
        "zhihu" => Some(SocialLoginTarget {
            platform: "zhihu",
            display_name: "Zhihu",
            start_url: "https://zhuanlan.zhihu.com/write",
            allowed_hosts: &[
                "zhuanlan.zhihu.com",
                "www.zhihu.com",
                "zhihu.com",
                "passport.zhihu.com",
            ],
        }),
        "ximalaya" => Some(SocialLoginTarget {
            platform: "ximalaya",
            display_name: "Ximalaya",
            start_url: "https://studio.ximalaya.com/",
            allowed_hosts: &[
                "studio.ximalaya.com",
                "passport.ximalaya.com",
                "www.ximalaya.com",
                "ximalaya.com",
                "open.ximalaya.com",
            ],
        }),
        _ => None,
    }
}

pub fn sanitize_account_slot(raw: Option<&str>) -> Result<String, String> {
    let trimmed = raw.unwrap_or("default").trim();
    let slot = if trimmed.is_empty() { "default" } else { trimmed };
    if slot.len() > MAX_SLOT_LEN {
        return Err("Account slot name must be 32 characters or fewer.".into());
    }
    if !slot
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(
            "Account slot may only contain letters, numbers, hyphens, and underscores.".into(),
        );
    }
    Ok(slot.to_ascii_lowercase())
}

/// Derive a stable, distinct 16-byte profile identifier from an unambiguous
/// length-prefixed encoding of canonical `(platform, slot)` using SHA-256.
pub fn isolated_profile_identifier(platform: &str, slot: &str) -> Result<[u8; 16], String> {
    let safe_platform = lookup_social_login_target(platform)
        .ok_or_else(|| "Unsupported platform for isolated web login.".to_string())?
        .platform;
    let safe_slot = sanitize_account_slot(Some(slot))?;
    let mut hasher = Sha256::new();
    hasher.update(PROFILE_ID_DOMAIN);
    hasher.update((safe_platform.len() as u64).to_be_bytes());
    hasher.update(safe_platform.as_bytes());
    hasher.update((safe_slot.len() as u64).to_be_bytes());
    hasher.update(safe_slot.as_bytes());
    let digest = hasher.finalize();
    let mut id = [0u8; 16];
    id.copy_from_slice(&digest[..16]);
    Ok(id)
}

pub fn format_profile_id_hex(id: &[u8; 16]) -> String {
    let mut out = String::with_capacity(32);
    for byte in id {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

pub fn parse_macos_major_version(output: &str) -> Option<u64> {
    let first = output.trim().split('.').next()?;
    first.parse::<u64>().ok()
}

pub fn macos_session_mode(major_version: Option<u64>, profile_id: [u8; 16]) -> MacOsSessionMode {
    match major_version {
        Some(v) if v >= MACOS_MIN_PERSISTENT_PROFILE_MAJOR => {
            MacOsSessionMode::PersistentProfile(profile_id)
        }
        _ => MacOsSessionMode::NonPersistentIncognito,
    }
}

#[cfg(target_os = "macos")]
pub fn current_macos_major_version() -> Option<u64> {
    let output = std::process::Command::new("/usr/bin/sw_vers")
        .arg("-productVersion")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    parse_macos_major_version(&text)
}

pub fn social_login_window_label(platform: &str, slot: &str) -> String {
    format!("{SOCIAL_LOGIN_LABEL_PREFIX}{platform}-{slot}")
}

pub fn is_social_login_label(label: &str) -> bool {
    label.starts_with(SOCIAL_LOGIN_LABEL_PREFIX)
}

pub fn platform_from_login_label(label: &str) -> Option<&str> {
    let rest = label.strip_prefix(SOCIAL_LOGIN_LABEL_PREFIX)?;
    let (platform, _slot) = rest.split_once('-')?;
    if platform.is_empty() {
        return None;
    }
    Some(platform)
}

pub fn is_allowed_social_login_navigation(label: &str, url: &tauri::Url) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    if url.scheme() != "https" {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if url.port_or_known_default() != Some(443) {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let Some(platform) = platform_from_login_label(label) else {
        return false;
    };
    let Some(target) = lookup_social_login_target(platform) else {
        return false;
    };
    let host_lower = host.to_ascii_lowercase();
    target
        .allowed_hosts
        .iter()
        .any(|allowed| host_lower == *allowed)
}

#[cfg(not(target_os = "macos"))]
pub fn isolated_profile_dir(
    data_root: &Path,
    platform: &str,
    slot: &str,
) -> Result<PathBuf, String> {
    let safe_platform = lookup_social_login_target(platform)
        .ok_or_else(|| "Unsupported platform for isolated web login.".to_string())?
        .platform;
    let safe_slot = sanitize_account_slot(Some(slot))?;
    let dir = data_root
        .join("web-login-profiles")
        .join(safe_platform)
        .join(safe_slot);
    std::fs::create_dir_all(&dir)
        .map_err(|_| "Could not create isolated web login profile directory.".to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(raw: &str) -> tauri::Url {
        tauri::Url::parse(raw).expect("valid url")
    }

    #[test]
    fn allows_known_batch3_platforms_and_rejects_unknown() {
        for p in [
            "bilibili",
            "douyin",
            "toutiao",
            "wechatmp",
            "weibo",
            "kuaishou",
            "rednote",
            "wechat",
            "zhihu",
            "ximalaya",
        ] {
            let t = lookup_social_login_target(p).expect("target");
            assert!(t.start_url.starts_with("https://"));
        }
        assert!(lookup_social_login_target("unknown_site").is_none());
        assert!(lookup_social_login_target("../etc").is_none());
    }

    #[test]
    fn sanitizes_account_slot_and_blocks_traversal() {
        assert_eq!(sanitize_account_slot(None).unwrap(), "default");
        assert_eq!(sanitize_account_slot(Some("")).unwrap(), "default");
        assert_eq!(
            sanitize_account_slot(Some("creator_01-main")).unwrap(),
            "creator_01-main"
        );
        assert_eq!(
            sanitize_account_slot(Some("Creator_01-MAIN")).unwrap(),
            "creator_01-main"
        );
        assert_eq!(
            sanitize_account_slot(Some("Main")).unwrap(),
            sanitize_account_slot(Some("main")).unwrap()
        );
        assert!(sanitize_account_slot(Some("../escape")).is_err());
        assert!(sanitize_account_slot(Some("a/b")).is_err());
        assert!(sanitize_account_slot(Some("bad slot")).is_err());
        assert!(sanitize_account_slot(Some(&"x".repeat(33))).is_err());
    }

    #[test]
    fn profile_identifier_is_stable_distinct_and_case_normalized() {
        let bili_default_1 = isolated_profile_identifier("bilibili", "default").unwrap();
        let bili_default_2 = isolated_profile_identifier("bilibili", "DEFAULT").unwrap();
        assert_eq!(bili_default_1, bili_default_2);

        let bili_alt = isolated_profile_identifier("bilibili", "alt").unwrap();
        assert_ne!(bili_default_1, bili_alt);

        let douyin_default = isolated_profile_identifier("douyin", "default").unwrap();
        assert_ne!(bili_default_1, douyin_default);

        // Distinct across all supported platforms for the same slot.
        let mut seen = std::collections::HashSet::new();
        for p in [
            "bilibili",
            "douyin",
            "toutiao",
            "wechatmp",
            "weibo",
            "kuaishou",
            "rednote",
            "wechat",
            "zhihu",
            "ximalaya",
        ] {
            let id = isolated_profile_identifier(p, "default").unwrap();
            assert!(seen.insert(id), "collision for platform {p}");
            assert_eq!(format_profile_id_hex(&id).len(), 32);
        }

        // Rejects unknown platforms and invalid slots.
        assert!(isolated_profile_identifier("unknown", "default").is_err());
        assert!(isolated_profile_identifier("bilibili", "../escape").is_err());
    }

    #[test]
    fn macos_session_mode_never_falls_back_to_default_store() {
        let id = isolated_profile_identifier("bilibili", "default").unwrap();
        assert_eq!(
            macos_session_mode(parse_macos_major_version("14.0\n"), id),
            MacOsSessionMode::PersistentProfile(id)
        );
        assert_eq!(
            macos_session_mode(parse_macos_major_version("15.2.1"), id),
            MacOsSessionMode::PersistentProfile(id)
        );
        assert_eq!(
            macos_session_mode(parse_macos_major_version("13.6.7"), id),
            MacOsSessionMode::NonPersistentIncognito
        );
        assert_eq!(
            macos_session_mode(parse_macos_major_version("12.7.5"), id),
            MacOsSessionMode::NonPersistentIncognito
        );
        assert_eq!(
            macos_session_mode(parse_macos_major_version("invalid"), id),
            MacOsSessionMode::NonPersistentIncognito
        );
        assert_eq!(
            macos_session_mode(None, id),
            MacOsSessionMode::NonPersistentIncognito
        );
    }

    #[test]
    fn navigation_guard_enforces_strict_per_platform_https_allowlist() {
        // Allowed exact HTTPS domains + about:blank
        assert!(is_allowed_social_login_navigation(
            "social-login-bilibili-default",
            &parse("https://member.bilibili.com/platform/upload/video/frame")
        ));
        assert!(is_allowed_social_login_navigation(
            "social-login-bilibili-default",
            &parse("https://passport.bilibili.com/login")
        ));
        assert!(is_allowed_social_login_navigation(
            "social-login-douyin-default",
            &parse("https://creator.douyin.com/creator-micro/content/upload")
        ));
        assert!(is_allowed_social_login_navigation(
            "social-login-douyin-default",
            &parse("https://sso.douyin.com/")
        ));
        assert!(is_allowed_social_login_navigation(
            "social-login-toutiao-default",
            &parse("https://mp.toutiao.com/profile_v4/graphic/publish")
        ));
        assert!(is_allowed_social_login_navigation(
            "social-login-toutiao-default",
            &parse("about:blank")
        ));
        assert!(is_allowed_social_login_navigation(
            "social-login-bilibili-default",
            &parse("https://member.bilibili.com:443/platform/upload/video/frame")
        ));

        // Blocked: non-HTTPS, file://, javascript:, userinfo, non-443 port,
        // cross-platform, subdomain spoofing
        for (label, bad_url) in [
            ("social-login-bilibili-default", "file:///etc/passwd"),
            (
                "social-login-bilibili-default",
                "http://member.bilibili.com/platform/upload/video/frame",
            ),
            ("social-login-bilibili-default", "javascript:alert(1)"),
            (
                "social-login-bilibili-default",
                "https://user@member.bilibili.com/",
            ),
            (
                "social-login-bilibili-default",
                "https://user:pass@member.bilibili.com/login",
            ),
            (
                "social-login-bilibili-default",
                "https://:pass@member.bilibili.com/login",
            ),
            (
                "social-login-bilibili-default",
                "https://member.bilibili.com:8443/platform/upload/video/frame",
            ),
            (
                "social-login-bilibili-default",
                "https://member.bilibili.com:80/",
            ),
            ("social-login-bilibili-default", "https://evil.com/"),
            (
                "social-login-bilibili-default",
                "https://bilibili.com.evil.com/",
            ),
            (
                "social-login-bilibili-default",
                "https://creator.douyin.com/",
            ),
            (
                "social-login-douyin-default",
                "https://douyin.com.evil.com/login",
            ),
            (
                "social-login-toutiao-default",
                "http://mp.toutiao.com/profile_v4/graphic/publish",
            ),
            (
                "social-login-unknown-default",
                "https://member.bilibili.com/",
            ),
            (
                "social-login-rednote-default",
                "http://creator.xiaohongshu.com/publish/publish",
            ),
            (
                "social-login-rednote-default",
                "https://xiaohongshu.com.evil.com/login",
            ),
            (
                "social-login-rednote-default",
                "https://user@creator.xiaohongshu.com/",
            ),
            (
                "social-login-wechat-default",
                "https://channels.weixin.qq.com:8443/platform/post/create",
            ),
            (
                "social-login-wechat-default",
                "https://creator.xiaohongshu.com/",
            ),
            (
                "social-login-zhihu-default",
                "http://zhuanlan.zhihu.com/write",
            ),
            (
                "social-login-zhihu-default",
                "https://zhihu.com.evil.com/",
            ),
            (
                "social-login-ximalaya-default",
                "https://user:pass@studio.ximalaya.com/",
            ),
            (
                "social-login-ximalaya-default",
                "https://ximalaya.com.evil.com/",
            ),
        ] {
            assert!(
                !is_allowed_social_login_navigation(label, &parse(bad_url)),
                "must block {bad_url} for {label}"
            );
        }

        // Allowed PR-3c navigation checks
        for (label, ok_url) in [
            (
                "social-login-rednote-default",
                "https://creator.xiaohongshu.com/publish/publish",
            ),
            (
                "social-login-rednote-default",
                "https://passport.xiaohongshu.com/login",
            ),
            (
                "social-login-wechat-default",
                "https://channels.weixin.qq.com/platform/post/create",
            ),
            (
                "social-login-wechat-default",
                "https://mp.weixin.qq.com/",
            ),
            (
                "social-login-zhihu-default",
                "https://zhuanlan.zhihu.com/write",
            ),
            (
                "social-login-zhihu-default",
                "https://passport.zhihu.com/",
            ),
            (
                "social-login-ximalaya-default",
                "https://studio.ximalaya.com/",
            ),
            (
                "social-login-ximalaya-default",
                "https://passport.ximalaya.com/login",
            ),
        ] {
            assert!(
                is_allowed_social_login_navigation(label, &parse(ok_url)),
                "must allow {ok_url} for {label}"
            );
        }
    }
}
