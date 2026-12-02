use serde::Serialize;
use url::Url;

const LOOPBACK_HOSTS: &[&str] = &["localhost", "127.0.0.1", "::1", "[::1]"];

/// Returns true when the given hostname refers to a local loopback interface.
pub fn is_loopback_host(hostname: &str) -> bool {
    let lower = hostname.trim().to_ascii_lowercase();
    LOOPBACK_HOSTS.contains(&lower.as_str())
}

/// Normalize user-entered backend server URL.
///
/// - Trims whitespace
/// - Adds `http://` for loopback hosts or `https://` for remote hosts if protocol is omitted
/// - Strips trailing slashes and a trailing `/api` path segment
pub fn normalize_api_url(raw_input: &str) -> String {
    let trimmed = raw_input.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        let host_part = trimmed.split('/').next().unwrap_or("");
        let bare_host = if host_part.starts_with('[') {
            host_part
                .find(']')
                .map(|idx| &host_part[..=idx])
                .unwrap_or(host_part)
        } else {
            host_part.split(':').next().unwrap_or(host_part)
        };
        let scheme = if is_loopback_host(bare_host) {
            "http://"
        } else {
            "https://"
        };
        format!("{scheme}{trimmed}")
    };

    match Url::parse(&candidate) {
        Ok(parsed) if parsed.scheme() == "http" || parsed.scheme() == "https" => {
            let origin = parsed.origin().ascii_serialization();
            let mut path = parsed.path().trim_end_matches('/').to_string();
            if path.eq_ignore_ascii_case("/api") {
                path.clear();
            }
            format!("{origin}{path}")
        }
        _ => trimmed.to_string(),
    }
}

/// Validate configured backend API URL.
///
/// Requires HTTPS for remote servers, allows HTTP strictly for loopback hosts,
/// and rejects URLs containing embedded credentials.
pub fn is_allowed_api_url(raw_url: &str) -> bool {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return false;
    }

    let Ok(parsed) = Url::parse(trimmed) else {
        return false;
    };

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }

    match parsed.scheme() {
        "https" => parsed.host_str().is_some(),
        "http" => parsed.host_str().map(is_loopback_host).unwrap_or(false),
        _ => false,
    }
}

/// Validate external URLs before opening them with the OS default browser.
pub fn is_safe_external_url(raw_url: &str) -> bool {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return false;
    }

    let Ok(parsed) = Url::parse(trimmed) else {
        return false;
    };

    matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some()
}

/// Check whether an in-app WebView navigation is permitted.
pub fn is_allowed_in_app_navigation(url: &Url, is_dev: bool) -> bool {
    if is_dev {
        let is_dev_origin = url.scheme() == "http"
            && url.host_str() == Some("localhost")
            && url.port_or_known_default() == Some(3000);
        return is_dev_origin || url.scheme() == "about";
    }

    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        "about" => true,
        _ => false,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OidcAuthRequest {
    pub authorization_url: Url,
    pub redirect_uri: Url,
}

#[derive(Debug, Default, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OidcCallbackResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
}

/// Parse and validate an OIDC authorization URL and its `redirect_uri`.
pub fn parse_oidc_auth_request(raw_url: &str) -> Option<OidcAuthRequest> {
    if !is_safe_external_url(raw_url) {
        return None;
    }
    let parsed = Url::parse(raw_url.trim()).ok()?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }

    let raw_redirect = parsed
        .query_pairs()
        .find(|(k, _)| k == "redirect_uri")
        .map(|(_, v)| v.into_owned())?;
    let parsed_redirect = Url::parse(raw_redirect.trim()).ok()?;
    if !parsed_redirect.username().is_empty() || parsed_redirect.password().is_some() {
        return None;
    }
    if !matches!(parsed_redirect.scheme(), "http" | "https") || parsed_redirect.host_str().is_none()
    {
        return None;
    }

    Some(OidcAuthRequest {
        authorization_url: parsed,
        redirect_uri: parsed_redirect,
    })
}

fn normalize_callback_path(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        "/"
    } else {
        trimmed
    }
}

/// Extract OIDC callback query params when a navigation matches `expected_redirect`.
pub fn extract_oidc_callback(target: &Url, expected_redirect: &Url) -> Option<OidcCallbackResult> {
    if target.origin() != expected_redirect.origin() {
        return None;
    }
    if normalize_callback_path(target.path()) != normalize_callback_path(expected_redirect.path()) {
        return None;
    }

    let mut result = OidcCallbackResult::default();
    for (k, v) in target.query_pairs() {
        match k.as_ref() {
            "code" => result.code = Some(v.into_owned()),
            "state" => result.state = Some(v.into_owned()),
            "error" => result.error = Some(v.into_owned()),
            "error_description" => result.error_description = Some(v.into_owned()),
            _ => {}
        }
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifies_loopback_hosts() {
        assert!(is_loopback_host("localhost"));
        assert!(is_loopback_host("LOCALHOST"));
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("::1"));
        assert!(is_loopback_host("[::1]"));
        assert!(!is_loopback_host("example.com"));
        assert!(!is_loopback_host("192.168.1.10"));
    }

    #[test]
    fn normalizes_api_urls() {
        assert_eq!(
            normalize_api_url("glean.example.com"),
            "https://glean.example.com"
        );
        assert_eq!(
            normalize_api_url("https://glean.example.com/"),
            "https://glean.example.com"
        );
        assert_eq!(
            normalize_api_url("https://glean.example.com/api/"),
            "https://glean.example.com"
        );
        assert_eq!(normalize_api_url("localhost:8000"), "http://localhost:8000");
        assert_eq!(
            normalize_api_url("127.0.0.1:8000/api"),
            "http://127.0.0.1:8000"
        );
        assert_eq!(
            normalize_api_url("  https://glean.example.com/subpath/  "),
            "https://glean.example.com/subpath"
        );
        assert_eq!(normalize_api_url("   "), "");
    }

    #[test]
    fn enforces_api_url_security() {
        assert!(is_allowed_api_url("https://glean.example.com"));
        assert!(is_allowed_api_url("http://localhost:8000"));
        assert!(is_allowed_api_url("http://127.0.0.1:8000"));
        assert!(is_allowed_api_url("http://[::1]:8000"));
        assert!(!is_allowed_api_url("http://remote.example.com:8000"));
        assert!(!is_allowed_api_url("https://user:pass@glean.example.com"));
        assert!(!is_allowed_api_url("file:///etc/passwd"));
        assert!(!is_allowed_api_url("javascript:alert(1)"));
    }

    #[test]
    fn enforces_external_url_security() {
        assert!(is_safe_external_url("https://example.com/article"));
        assert!(is_safe_external_url("http://example.com"));
        assert!(!is_safe_external_url("file:///System/Applications"));
        assert!(!is_safe_external_url("javascript:alert(1)"));
        assert!(!is_safe_external_url("smb://attacker/share"));
    }

    #[test]
    fn restricts_in_app_navigation() {
        let prod_tauri = Url::parse("tauri://localhost/reader").unwrap();
        let prod_win = Url::parse("http://tauri.localhost/login").unwrap();
        let dev_local = Url::parse("http://localhost:3000/login").unwrap();
        let external = Url::parse("https://evil.example.com").unwrap();
        let local_file = Url::parse("file:///etc/passwd").unwrap();

        assert!(is_allowed_in_app_navigation(&prod_tauri, false));
        assert!(is_allowed_in_app_navigation(&prod_win, false));
        assert!(!is_allowed_in_app_navigation(&external, false));
        assert!(!is_allowed_in_app_navigation(&local_file, false));

        assert!(is_allowed_in_app_navigation(&dev_local, true));
        assert!(!is_allowed_in_app_navigation(&external, true));
    }

    #[test]
    fn parses_and_extracts_oidc_callbacks() {
        let auth_url = "https://idp.example.com/authorize?state=s1&redirect_uri=https%3A%2F%2Fglean.example.com%2Fauth%2Fcallback";
        let req = parse_oidc_auth_request(auth_url).expect("valid OIDC request");
        assert_eq!(
            req.redirect_uri.as_str(),
            "https://glean.example.com/auth/callback"
        );

        assert!(parse_oidc_auth_request("javascript:alert(1)").is_none());
        assert!(
            parse_oidc_auth_request("https://idp.example.com/authorize?state=no-redirect")
                .is_none()
        );

        let cb_url =
            Url::parse("https://glean.example.com/auth/callback/?code=abc&state=s1").unwrap();
        let extracted =
            extract_oidc_callback(&cb_url, &req.redirect_uri).expect("matched callback");
        assert_eq!(extracted.code.as_deref(), Some("abc"));
        assert_eq!(extracted.state.as_deref(), Some("s1"));

        let other = Url::parse("https://idp.example.com/login").unwrap();
        assert!(extract_oidc_callback(&other, &req.redirect_uri).is_none());
    }
}
