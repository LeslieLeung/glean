use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_opener::OpenerExt;

use crate::security::{
    extract_oidc_callback, is_allowed_api_url, is_safe_external_url, normalize_api_url,
    parse_oidc_auth_request, OidcCallbackResult,
};
use crate::storage::{DesktopStorage, UpdateChannel};
use crate::updater::{check_github_updates, UpdateCheckResult};

#[derive(Debug, Serialize)]
pub struct PlatformInfo {
    pub platform: String,
    pub arch: String,
    pub version: String,
    pub name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerHealthResult {
    pub ok: bool,
    pub status: Option<u16>,
    pub version: Option<String>,
    pub error: Option<String>,
    pub error_code: Option<String>,
}

#[derive(Debug, Deserialize)]
struct HealthPayload {
    status: String,
    version: Option<String>,
}

#[tauri::command]
pub fn get_api_url(storage: State<'_, DesktopStorage>) -> Option<String> {
    storage.get_api_url()
}

#[tauri::command]
pub fn set_api_url(storage: State<'_, DesktopStorage>, url: String) -> Result<bool, String> {
    let normalized = normalize_api_url(&url);
    if !is_allowed_api_url(&normalized) {
        return Ok(false);
    }
    storage.set_api_url(Some(normalized))?;
    Ok(true)
}

#[tauri::command]
pub fn get_platform_info(app: AppHandle) -> PlatformInfo {
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };

    PlatformInfo {
        platform: platform.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        version: app.package_info().version.to_string(),
        name: app.package_info().name.clone(),
    }
}

#[tauri::command]
pub fn get_access_token(storage: State<'_, DesktopStorage>) -> Option<String> {
    storage.get_access_token()
}

#[tauri::command]
pub fn get_refresh_token(storage: State<'_, DesktopStorage>) -> Option<String> {
    storage.get_refresh_token()
}

#[tauri::command]
pub fn set_access_token(
    storage: State<'_, DesktopStorage>,
    token: Option<String>,
) -> Result<bool, String> {
    storage.set_access_token(token)?;
    Ok(true)
}

#[tauri::command]
pub fn set_refresh_token(
    storage: State<'_, DesktopStorage>,
    token: Option<String>,
) -> Result<bool, String> {
    storage.set_refresh_token(token)?;
    Ok(true)
}

#[tauri::command]
pub fn clear_tokens(storage: State<'_, DesktopStorage>) -> Result<bool, String> {
    storage.clear_tokens()?;
    Ok(true)
}

#[tauri::command]
pub fn get_update_channel(storage: State<'_, DesktopStorage>) -> UpdateChannel {
    storage.get_update_channel()
}

#[tauri::command]
pub fn set_update_channel(
    storage: State<'_, DesktopStorage>,
    channel: UpdateChannel,
) -> Result<UpdateChannel, String> {
    storage.set_update_channel(channel)?;
    Ok(channel)
}

#[tauri::command]
pub async fn check_for_updates(
    app: AppHandle,
    storage: State<'_, DesktopStorage>,
    channel: Option<UpdateChannel>,
) -> Result<UpdateCheckResult, String> {
    let active_channel = channel.unwrap_or_else(|| storage.get_update_channel());
    let current_version = app.package_info().version.to_string();
    let can_auto_install = app.config().plugins.0.contains_key("updater");
    Ok(check_github_updates(
        &current_version,
        active_channel,
        std::env::consts::OS,
        std::env::consts::ARCH,
        can_auto_install,
    )
    .await)
}

#[tauri::command]
pub fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    if !is_safe_external_url(&url) {
        return Err("Refused to open unsafe external URL".to_string());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| format!("Failed to open external URL: {e}"))
}

#[tauri::command]
pub async fn authenticate_oidc(
    app: AppHandle,
    authorization_url: String,
) -> Result<OidcCallbackResult, String> {
    let auth_request = parse_oidc_auth_request(&authorization_url)
        .ok_or_else(|| "Invalid OIDC authorization URL".to_string())?;

    // Close any pre-existing OIDC auth window before starting a new flow
    if let Some(existing) = app.get_webview_window("oidc-auth") {
        let _ = existing.close();
    }

    let (tx, rx) = tokio::sync::oneshot::channel::<OidcCallbackResult>();
    let tx_nav = Arc::new(Mutex::new(Some(tx)));
    let tx_close = Arc::clone(&tx_nav);
    let expected_redirect = auth_request.redirect_uri.clone();
    let app_for_nav = app.clone();

    // Label "oidc-auth" is intentionally excluded from capabilities/default.json ("windows": ["main"])
    // so the external IdP page has zero access to Tauri IPC commands.
    let window = WebviewWindowBuilder::new(
        &app,
        "oidc-auth",
        WebviewUrl::External(auth_request.authorization_url),
    )
    .title("Sign in")
    .inner_size(520.0, 700.0)
    .center()
    .resizable(true)
    .background_color(tauri::window::Color(26, 26, 26, 255))
    .on_navigation(move |url| {
        if let Some(callback) = extract_oidc_callback(url, &expected_redirect) {
            if let Some(sender) = tx_nav.lock().ok().and_then(|mut g| g.take()) {
                let _ = sender.send(callback);
            }
            if let Some(win) = app_for_nav.get_webview_window("oidc-auth") {
                let _ = win.close();
            }
            return false;
        }
        is_safe_external_url(url.as_str())
    })
    .build()
    .map_err(|e| format!("Failed to open OIDC login window: {e}"))?;

    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            if let Some(sender) = tx_close.lock().ok().and_then(|mut g| g.take()) {
                let _ = sender.send(OidcCallbackResult {
                    cancelled: Some(true),
                    ..Default::default()
                });
            }
        }
    });

    rx.await
        .map_err(|_| "OIDC authentication aborted".to_string())
}

#[tauri::command]
pub async fn check_server_health(url: String) -> ServerHealthResult {
    let normalized = normalize_api_url(&url);
    if !is_allowed_api_url(&normalized) {
        return ServerHealthResult {
            ok: false,
            status: None,
            version: None,
            error: Some(
                "HTTPS is required for remote servers (HTTP is allowed for localhost).".to_string(),
            ),
            error_code: Some("invalid_url".to_string()),
        };
    }

    let health_url = format!("{normalized}/api/health");
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .user_agent("Glean-Desktop")
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return ServerHealthResult {
                ok: false,
                status: None,
                version: None,
                error: Some(format!("Failed to initialize HTTP client: {e}")),
                error_code: Some("network".to_string()),
            };
        }
    };

    let response = match client.get(&health_url).send().await {
        Ok(resp) => resp,
        Err(err) => {
            let error_code = if err.is_timeout() {
                "timeout"
            } else {
                "network"
            };
            return ServerHealthResult {
                ok: false,
                status: None,
                version: None,
                error: Some(err.to_string()),
                error_code: Some(error_code.to_string()),
            };
        }
    };

    let status = response.status().as_u16();
    if !response.status().is_success() {
        return ServerHealthResult {
            ok: false,
            status: Some(status),
            version: None,
            error: Some(format!("Server returned HTTP {status}")),
            error_code: Some("http_error".to_string()),
        };
    }

    match response.json::<HealthPayload>().await {
        Ok(payload) if !payload.status.is_empty() => ServerHealthResult {
            ok: true,
            status: Some(status),
            version: payload.version,
            error: None,
            error_code: None,
        },
        _ => ServerHealthResult {
            ok: false,
            status: Some(status),
            version: None,
            error: Some("Invalid health check response from server".to_string()),
            error_code: Some("invalid_response".to_string()),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn health_check_succeeds_against_local_server() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let handle = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let body = r#"{"status":"healthy","version":"0.2.7"}"#;
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });

        let result = tauri::async_runtime::block_on(check_server_health(format!(
            "127.0.0.1:{}/api/",
            addr.port()
        )));
        handle.join().unwrap();

        assert!(result.ok);
        assert_eq!(result.status, Some(200));
        assert_eq!(result.version.as_deref(), Some("0.2.7"));
        assert!(result.error.is_none());
    }

    #[test]
    fn health_check_rejects_remote_plain_http() {
        let result = tauri::async_runtime::block_on(check_server_health(
            "http://remote.example.com:8000".to_string(),
        ));
        assert!(!result.ok);
        assert_eq!(result.error_code.as_deref(), Some("invalid_url"));
    }
}
