//! Optional isolated native web login popup helper for the Tauri host.
//!
//! Security rules:
//! - Only hardcoded official HTTPS Creator Studio / SSO domains are permitted.
//! - Each `(platform, account_slot)` gets its own isolated webview profile dir
//!   under `<bridge_data_root>/web-login-profiles/<platform>/<slot>` (0700 on Unix).
//! - Never reads, copies, or touches system browser cookies or profiles.
//! - Navigation guard enforces strict per-platform HTTPS hostname allowlists
//!   for popup webviews without relaxing the `main` window's local-only guard.

use std::path::{Path, PathBuf};

pub const SOCIAL_LOGIN_LABEL_PREFIX: &str = "social-login-";
const MAX_SLOT_LEN: usize = 32;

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
    Ok(slot.to_string())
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
        assert!(sanitize_account_slot(Some("../escape")).is_err());
        assert!(sanitize_account_slot(Some("a/b")).is_err());
        assert!(sanitize_account_slot(Some("bad slot")).is_err());
        assert!(sanitize_account_slot(Some(&"x".repeat(33))).is_err());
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

        // Blocked: non-HTTPS, file://, javascript:, cross-platform, subdomain spoofing
        for (label, bad_url) in [
            ("social-login-bilibili-default", "file:///etc/passwd"),
            (
                "social-login-bilibili-default",
                "http://member.bilibili.com/platform/upload/video/frame",
            ),
            ("social-login-bilibili-default", "javascript:alert(1)"),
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
        ] {
            assert!(
                !is_allowed_social_login_navigation(label, &parse(bad_url)),
                "must block {bad_url} for {label}"
            );
        }
    }
}
