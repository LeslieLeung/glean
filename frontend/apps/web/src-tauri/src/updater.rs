use std::time::Duration;

use semver::Version;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::security::is_safe_external_url;
use crate::storage::UpdateChannel;

pub const GITHUB_LATEST_RELEASE_API_URL: &str =
    "https://api.github.com/repos/LeslieLeung/glean/releases/latest";
pub const GITHUB_RELEASES_API_URL: &str =
    "https://api.github.com/repos/LeslieLeung/glean/releases?per_page=30";
pub const GITHUB_RELEASES_PAGE_URL: &str = "https://github.com/LeslieLeung/glean/releases";

#[derive(Debug, Clone, Deserialize)]
pub struct GitHubAsset {
    pub name: String,
    pub browser_download_url: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GitHubRelease {
    pub tag_name: String,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub html_url: Option<String>,
    #[serde(default)]
    pub assets: Vec<GitHubAsset>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub available: bool,
    pub channel: UpdateChannel,
    pub current_version: String,
    pub version: Option<String>,
    pub is_prerelease: bool,
    pub date: Option<String>,
    pub body: Option<String>,
    pub release_url: Option<String>,
    pub download_url: Option<String>,
    pub can_auto_install: bool,
    pub error: Option<String>,
}

impl UpdateCheckResult {
    pub fn error(
        channel: UpdateChannel,
        current_version: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            available: false,
            channel,
            current_version: current_version.into(),
            version: None,
            is_prerelease: false,
            date: None,
            body: None,
            release_url: Some(GITHUB_RELEASES_PAGE_URL.to_string()),
            download_url: None,
            can_auto_install: false,
            error: Some(message.into()),
        }
    }
}

pub fn parse_semver_tag(raw: &str) -> Option<Version> {
    let cleaned = raw.trim().trim_start_matches(['v', 'V']);
    Version::parse(cleaned).ok()
}

fn is_supported_prerelease_version(version: &Version) -> bool {
    if version.pre.is_empty() {
        return true;
    }
    let pre = version.pre.as_str().to_ascii_lowercase();
    pre.starts_with("alpha") || pre.starts_with("beta") || pre.starts_with("rc")
}

fn is_safe_https_url(raw: &str) -> bool {
    if !is_safe_external_url(raw) {
        return false;
    }
    Url::parse(raw.trim())
        .map(|parsed| parsed.scheme() == "https")
        .unwrap_or(false)
}

fn arch_matches(name_lower: &str, arch: &str) -> bool {
    match arch {
        "aarch64" | "arm64" => {
            name_lower.contains("aarch64")
                || name_lower.contains("arm64")
                || name_lower.contains("universal")
        }
        "x86_64" | "x64" | "amd64" => {
            name_lower.contains("x86_64")
                || name_lower.contains("x64")
                || name_lower.contains("amd64")
                || name_lower.contains("universal")
        }
        other => name_lower.contains(&other.to_ascii_lowercase()),
    }
}

pub fn select_platform_asset_url(assets: &[GitHubAsset], os: &str, arch: &str) -> Option<String> {
    let safe_assets: Vec<&GitHubAsset> = assets
        .iter()
        .filter(|asset| is_safe_https_url(&asset.browser_download_url))
        .collect();

    let preferred_exts: &[&str] = match os {
        "macos" | "darwin" => &[".dmg"],
        "windows" | "win32" => &[".exe", ".msi"],
        "linux" => &[".appimage", ".deb", ".rpm"],
        _ => &[],
    };

    for ext in preferred_exts {
        if let Some(asset) = safe_assets.iter().find(|asset| {
            let lower = asset.name.to_ascii_lowercase();
            lower.ends_with(ext) && arch_matches(&lower, arch)
        }) {
            return Some(asset.browser_download_url.clone());
        }
    }

    for ext in preferred_exts {
        if let Some(asset) = safe_assets
            .iter()
            .find(|asset| asset.name.to_ascii_lowercase().ends_with(ext))
        {
            return Some(asset.browser_download_url.clone());
        }
    }

    None
}

pub fn evaluate_releases(
    releases: &[GitHubRelease],
    current_version_str: &str,
    channel: UpdateChannel,
    os: &str,
    arch: &str,
    can_auto_install: bool,
) -> UpdateCheckResult {
    let Some(current_version) = parse_semver_tag(current_version_str) else {
        return UpdateCheckResult::error(
            channel,
            current_version_str,
            format!("Invalid current version: {current_version_str}"),
        );
    };

    let mut best: Option<(Version, bool, &GitHubRelease)> = None;

    for release in releases {
        if release.draft {
            continue;
        }
        let Some(version) = parse_semver_tag(&release.tag_name) else {
            continue;
        };
        let is_prerelease = release.prerelease || !version.pre.is_empty();

        match channel {
            UpdateChannel::Stable => {
                if is_prerelease {
                    continue;
                }
            }
            UpdateChannel::Prerelease => {
                if !is_supported_prerelease_version(&version) {
                    continue;
                }
            }
        }

        let is_better = match &best {
            None => true,
            Some((best_ver, _, _)) => version > *best_ver,
        };
        if is_better {
            best = Some((version, is_prerelease, release));
        }
    }

    let Some((latest_version, is_prerelease, release)) = best else {
        return UpdateCheckResult {
            available: false,
            channel,
            current_version: current_version.to_string(),
            version: None,
            is_prerelease: false,
            date: None,
            body: None,
            release_url: Some(GITHUB_RELEASES_PAGE_URL.to_string()),
            download_url: None,
            can_auto_install: false,
            error: None,
        };
    };

    if latest_version <= current_version {
        return UpdateCheckResult {
            available: false,
            channel,
            current_version: current_version.to_string(),
            version: None,
            is_prerelease: false,
            date: None,
            body: None,
            release_url: Some(GITHUB_RELEASES_PAGE_URL.to_string()),
            download_url: None,
            can_auto_install: false,
            error: None,
        };
    }

    let release_url = release
        .html_url
        .as_deref()
        .filter(|url| is_safe_https_url(url))
        .map(ToString::to_string)
        .unwrap_or_else(|| GITHUB_RELEASES_PAGE_URL.to_string());
    let download_url = select_platform_asset_url(&release.assets, os, arch);
    let body = release
        .body
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(ToString::to_string);

    UpdateCheckResult {
        available: true,
        channel,
        current_version: current_version.to_string(),
        version: Some(latest_version.to_string()),
        is_prerelease,
        date: release.published_at.clone(),
        body,
        release_url: Some(release_url),
        download_url,
        can_auto_install,
        error: None,
    }
}

pub async fn check_github_updates_from_endpoints(
    latest_release_endpoint: &str,
    releases_list_endpoint: &str,
    current_version: &str,
    channel: UpdateChannel,
    os: &str,
    arch: &str,
    can_auto_install: bool,
) -> UpdateCheckResult {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .user_agent(format!("Glean-Desktop/{current_version}"))
        .build()
    {
        Ok(client) => client,
        Err(err) => {
            return UpdateCheckResult::error(
                channel,
                current_version,
                format!("Failed to initialize HTTP client: {err}"),
            );
        }
    };

    // For Stable, query GitHub's dedicated `/releases/latest` endpoint so that
    // arbitrarily many prereleases never push the latest stable release off page 1.
    let endpoint = match channel {
        UpdateChannel::Stable => latest_release_endpoint,
        UpdateChannel::Prerelease => releases_list_endpoint,
    };

    let response = match client
        .get(endpoint)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(err) => {
            return UpdateCheckResult::error(
                channel,
                current_version,
                format!("Failed to contact update server: {err}"),
            );
        }
    };

    // GitHub returns 404 from `/releases/latest` when no stable release exists yet.
    if channel == UpdateChannel::Stable && response.status() == reqwest::StatusCode::NOT_FOUND {
        return evaluate_releases(&[], current_version, channel, os, arch, can_auto_install);
    }

    if !response.status().is_success() {
        return UpdateCheckResult::error(
            channel,
            current_version,
            format!("Update server returned HTTP {}", response.status().as_u16()),
        );
    }

    let releases = match channel {
        UpdateChannel::Stable => match response.json::<GitHubRelease>().await {
            Ok(release) => vec![release],
            Err(err) => {
                return UpdateCheckResult::error(
                    channel,
                    current_version,
                    format!("Failed to parse release metadata: {err}"),
                );
            }
        },
        UpdateChannel::Prerelease => match response.json::<Vec<GitHubRelease>>().await {
            Ok(releases) => releases,
            Err(err) => {
                return UpdateCheckResult::error(
                    channel,
                    current_version,
                    format!("Failed to parse release metadata: {err}"),
                );
            }
        },
    };

    evaluate_releases(
        &releases,
        current_version,
        channel,
        os,
        arch,
        can_auto_install,
    )
}

pub async fn check_github_updates(
    current_version: &str,
    channel: UpdateChannel,
    os: &str,
    arch: &str,
    can_auto_install: bool,
) -> UpdateCheckResult {
    check_github_updates_from_endpoints(
        GITHUB_LATEST_RELEASE_API_URL,
        GITHUB_RELEASES_API_URL,
        current_version,
        channel,
        os,
        arch,
        can_auto_install,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    fn sample_releases() -> Vec<GitHubRelease> {
        vec![
            GitHubRelease {
                tag_name: "v0.3.2-alpha.1".to_string(),
                draft: true,
                prerelease: true,
                published_at: Some("2026-12-07T08:00:00Z".to_string()),
                body: Some("Draft notes".to_string()),
                html_url: Some(
                    "https://github.com/LeslieLeung/glean/releases/tag/v0.3.2-alpha.1".to_string(),
                ),
                assets: vec![],
            },
            GitHubRelease {
                tag_name: "v0.3.1-beta.2".to_string(),
                draft: false,
                prerelease: true,
                published_at: Some("2026-12-06T12:00:00Z".to_string()),
                body: Some("## Beta changes\n- Improved updater".to_string()),
                html_url: Some(
                    "https://github.com/LeslieLeung/glean/releases/tag/v0.3.1-beta.2".to_string(),
                ),
                assets: vec![
                    GitHubAsset {
                        name: "Glean_0.3.1-beta.2_universal.dmg".to_string(),
                        browser_download_url: "https://github.com/LeslieLeung/glean/releases/download/v0.3.1-beta.2/Glean_0.3.1-beta.2_universal.dmg".to_string(),
                    },
                    GitHubAsset {
                        name: "Glean_0.3.1-beta.2_x64-setup.exe".to_string(),
                        browser_download_url: "https://github.com/LeslieLeung/glean/releases/download/v0.3.1-beta.2/Glean_0.3.1-beta.2_x64-setup.exe".to_string(),
                    },
                    GitHubAsset {
                        name: "Glean_0.3.1-beta.2_amd64.AppImage".to_string(),
                        browser_download_url: "https://github.com/LeslieLeung/glean/releases/download/v0.3.1-beta.2/Glean_0.3.1-beta.2_amd64.AppImage".to_string(),
                    },
                ],
            },
            GitHubRelease {
                tag_name: "v0.3.1-alpha.8".to_string(),
                draft: false,
                prerelease: true,
                published_at: Some("2026-12-05T12:00:00Z".to_string()),
                body: Some("Alpha 8".to_string()),
                html_url: Some(
                    "https://github.com/LeslieLeung/glean/releases/tag/v0.3.1-alpha.8".to_string(),
                ),
                assets: vec![],
            },
            GitHubRelease {
                tag_name: "v0.3.0".to_string(),
                draft: false,
                prerelease: false,
                published_at: Some("2026-12-01T12:00:00Z".to_string()),
                body: Some("Stable 0.3.0".to_string()),
                html_url: Some(
                    "https://github.com/LeslieLeung/glean/releases/tag/v0.3.0".to_string(),
                ),
                assets: vec![GitHubAsset {
                    name: "Glean_0.3.0_universal.dmg".to_string(),
                    browser_download_url: "https://github.com/LeslieLeung/glean/releases/download/v0.3.0/Glean_0.3.0_universal.dmg".to_string(),
                }],
            },
        ]
    }

    #[test]
    fn stable_channel_ignores_prereleases_and_drafts() {
        let releases = sample_releases();

        let from_old = evaluate_releases(
            &releases,
            "0.2.7",
            UpdateChannel::Stable,
            "macos",
            "aarch64",
            false,
        );
        assert!(from_old.available);
        assert_eq!(from_old.version.as_deref(), Some("0.3.0"));
        assert!(!from_old.is_prerelease);
        assert_eq!(
            from_old.download_url.as_deref(),
            Some("https://github.com/LeslieLeung/glean/releases/download/v0.3.0/Glean_0.3.0_universal.dmg")
        );

        let from_current = evaluate_releases(
            &releases,
            "0.3.0",
            UpdateChannel::Stable,
            "macos",
            "aarch64",
            false,
        );
        assert!(!from_current.available);
        assert!(from_current.version.is_none());
        assert!(from_current.error.is_none());
    }

    #[test]
    fn stable_channel_does_not_downgrade_newer_prerelease() {
        let releases = sample_releases();
        let result = evaluate_releases(
            &releases,
            "0.3.1-alpha.8",
            UpdateChannel::Stable,
            "macos",
            "aarch64",
            false,
        );
        assert!(!result.available);
        assert!(result.version.is_none());
    }

    #[test]
    fn prerelease_channel_picks_highest_alpha_beta_release_and_platform_asset() {
        let releases = sample_releases();

        let mac_result = evaluate_releases(
            &releases,
            "0.3.0",
            UpdateChannel::Prerelease,
            "macos",
            "aarch64",
            false,
        );
        assert!(mac_result.available);
        assert_eq!(mac_result.version.as_deref(), Some("0.3.1-beta.2"));
        assert!(mac_result.is_prerelease);
        assert_eq!(
            mac_result.download_url.as_deref(),
            Some("https://github.com/LeslieLeung/glean/releases/download/v0.3.1-beta.2/Glean_0.3.1-beta.2_universal.dmg")
        );

        let win_result = evaluate_releases(
            &releases,
            "0.3.1-alpha.8",
            UpdateChannel::Prerelease,
            "windows",
            "x86_64",
            false,
        );
        assert!(win_result.available);
        assert_eq!(win_result.version.as_deref(), Some("0.3.1-beta.2"));
        assert_eq!(
            win_result.download_url.as_deref(),
            Some("https://github.com/LeslieLeung/glean/releases/download/v0.3.1-beta.2/Glean_0.3.1-beta.2_x64-setup.exe")
        );

        let linux_result = evaluate_releases(
            &releases,
            "0.3.1-alpha.8",
            UpdateChannel::Prerelease,
            "linux",
            "x86_64",
            false,
        );
        assert!(linux_result.available);
        assert_eq!(
            linux_result.download_url.as_deref(),
            Some("https://github.com/LeslieLeung/glean/releases/download/v0.3.1-beta.2/Glean_0.3.1-beta.2_amd64.AppImage")
        );
    }

    #[test]
    fn prerelease_channel_upgrades_from_prerelease_to_final_stable_release() {
        let mut releases = sample_releases();
        releases.push(GitHubRelease {
            tag_name: "v0.3.1".to_string(),
            draft: false,
            prerelease: false,
            published_at: Some("2026-12-07T09:00:00Z".to_string()),
            body: Some("Stable 0.3.1".to_string()),
            html_url: Some("https://github.com/LeslieLeung/glean/releases/tag/v0.3.1".to_string()),
            assets: vec![],
        });

        let result = evaluate_releases(
            &releases,
            "0.3.1-beta.2",
            UpdateChannel::Prerelease,
            "macos",
            "aarch64",
            false,
        );
        assert!(result.available);
        assert_eq!(result.version.as_deref(), Some("0.3.1"));
        assert!(!result.is_prerelease);
    }

    #[test]
    fn stable_channel_uses_latest_release_endpoint_even_beyond_first_page() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let handle = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let n = stream.read(&mut buf).unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..n]);
                assert!(
                    request.starts_with("GET /releases/latest "),
                    "expected /releases/latest request, got: {request}"
                );
                let body = r#"{
                    "tag_name": "v0.3.2",
                    "draft": false,
                    "prerelease": false,
                    "published_at": "2026-12-06T09:00:00Z",
                    "body": "Stable release",
                    "html_url": "https://github.com/LeslieLeung/glean/releases/tag/v0.3.2",
                    "assets": []
                }"#;
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });

        let latest_url = format!("http://127.0.0.1:{}/releases/latest", addr.port());
        let list_url = format!("http://127.0.0.1:{}/releases", addr.port());
        let result = tauri::async_runtime::block_on(check_github_updates_from_endpoints(
            &latest_url,
            &list_url,
            "0.3.1",
            UpdateChannel::Stable,
            "linux",
            "x86_64",
            false,
        ));
        handle.join().unwrap();

        assert!(result.available);
        assert_eq!(result.version.as_deref(), Some("0.3.2"));
        assert!(!result.is_prerelease);
        assert!(result.error.is_none());
    }

    #[test]
    fn stable_channel_treats_404_latest_release_as_no_update_available() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let handle = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let body = r#"{"message":"Not Found"}"#;
                let response = format!(
                    "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });

        let latest_url = format!("http://127.0.0.1:{}/releases/latest", addr.port());
        let list_url = format!("http://127.0.0.1:{}/releases", addr.port());
        let result = tauri::async_runtime::block_on(check_github_updates_from_endpoints(
            &latest_url,
            &list_url,
            "0.3.1",
            UpdateChannel::Stable,
            "linux",
            "x86_64",
            false,
        ));
        handle.join().unwrap();

        assert!(!result.available);
        assert!(result.version.is_none());
        assert!(result.error.is_none());
    }

    #[test]
    fn prerelease_channel_uses_releases_list_endpoint_over_http() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let handle = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let n = stream.read(&mut buf).unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..n]);
                assert!(
                    request.starts_with("GET /releases "),
                    "expected /releases request, got: {request}"
                );
                let body = r#"[
                    {
                        "tag_name": "v0.4.0-alpha.1",
                        "draft": false,
                        "prerelease": true,
                        "published_at": "2026-12-07T09:00:00Z",
                        "body": "Alpha release",
                        "html_url": "https://github.com/LeslieLeung/glean/releases/tag/v0.4.0-alpha.1",
                        "assets": []
                    },
                    {
                        "tag_name": "v0.3.2",
                        "draft": false,
                        "prerelease": false,
                        "published_at": "2026-12-06T09:00:00Z",
                        "body": "Stable release",
                        "html_url": "https://github.com/LeslieLeung/glean/releases/tag/v0.3.2",
                        "assets": []
                    }
                ]"#;
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });

        let latest_url = format!("http://127.0.0.1:{}/releases/latest", addr.port());
        let list_url = format!("http://127.0.0.1:{}/releases", addr.port());
        let result = tauri::async_runtime::block_on(check_github_updates_from_endpoints(
            &latest_url,
            &list_url,
            "0.3.1",
            UpdateChannel::Prerelease,
            "linux",
            "x86_64",
            false,
        ));
        handle.join().unwrap();

        assert!(result.available);
        assert_eq!(result.version.as_deref(), Some("0.4.0-alpha.1"));
        assert!(result.is_prerelease);
        assert!(result.error.is_none());
    }
}
