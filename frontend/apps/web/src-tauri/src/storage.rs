use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

const KEYRING_SERVICE: &str = "com.glean.desktop";
const ACCESS_TOKEN_ACCOUNT: &str = "access_token";
const REFRESH_TOKEN_ACCOUNT: &str = "refresh_token";

#[derive(Debug, Default, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum UpdateChannel {
    #[default]
    Stable,
    Prerelease,
}

#[derive(Debug, Default, Serialize, Deserialize, Clone)]
struct AppConfig {
    api_url: Option<String>,
    #[serde(default)]
    update_channel: UpdateChannel,
}

#[derive(Debug, Default, Serialize, Deserialize, Clone)]
struct FallbackCredentials {
    access_token: Option<String>,
    refresh_token: Option<String>,
    #[serde(default)]
    ignore_access_keyring: bool,
    #[serde(default)]
    ignore_refresh_keyring: bool,
}

#[derive(Clone, Copy)]
enum TokenKind {
    Access,
    Refresh,
}

impl TokenKind {
    fn account(self) -> &'static str {
        match self {
            Self::Access => ACCESS_TOKEN_ACCOUNT,
            Self::Refresh => REFRESH_TOKEN_ACCOUNT,
        }
    }

    fn slot(self, creds: &mut FallbackCredentials) -> (&mut Option<String>, &mut bool) {
        match self {
            Self::Access => (&mut creds.access_token, &mut creds.ignore_access_keyring),
            Self::Refresh => (&mut creds.refresh_token, &mut creds.ignore_refresh_keyring),
        }
    }
}

/// Manages persistent desktop configuration and secure token storage.
///
/// Non-sensitive settings (such as `api_url`) live in `config.json`.
/// Auth tokens are stored in the OS keyring when available, with a
/// mode-0600 fallback file in the app config directory for minimal/headless
/// environments without a Secret Service daemon.
pub struct DesktopStorage {
    config_dir: PathBuf,
    use_keyring: bool,
    lock: Mutex<()>,
}

impl DesktopStorage {
    pub fn new(config_dir: PathBuf) -> Self {
        Self {
            config_dir,
            use_keyring: true,
            lock: Mutex::new(()),
        }
    }

    #[cfg(test)]
    pub fn new_without_keyring(config_dir: PathBuf) -> Self {
        Self {
            config_dir,
            use_keyring: false,
            lock: Mutex::new(()),
        }
    }

    fn config_path(&self) -> PathBuf {
        self.config_dir.join("config.json")
    }

    fn credentials_path(&self) -> PathBuf {
        self.config_dir.join("credentials.json")
    }

    fn ensure_dir(&self) -> Result<(), String> {
        fs::create_dir_all(&self.config_dir)
            .map_err(|e| format!("Failed to create config directory: {e}"))
    }

    fn write_secure_file(path: &Path, contents: &str) -> Result<(), String> {
        let dir = path.parent().expect("desktop storage path has a parent");
        let mut file = tempfile::NamedTempFile::new_in(dir)
            .map_err(|e| format!("Failed to create temporary storage file: {e}"))?;
        file.write_all(contents.as_bytes())
            .and_then(|()| file.as_file().sync_all())
            .map_err(|e| format!("Failed to write storage file: {e}"))?;
        file.persist(path)
            .map_err(|e| format!("Failed to replace storage file: {e}"))?;
        Ok(())
    }

    fn read_config_unlocked(&self) -> AppConfig {
        let path = self.config_path();
        match fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
            Err(_) => AppConfig::default(),
        }
    }

    fn write_config_unlocked(&self, config: &AppConfig) -> Result<(), String> {
        self.ensure_dir()?;
        let serialized = serde_json::to_string_pretty(config)
            .map_err(|e| format!("Failed to serialize config: {e}"))?;
        Self::write_secure_file(&self.config_path(), &serialized)
    }

    fn read_fallback_creds_unlocked(&self) -> FallbackCredentials {
        let path = self.credentials_path();
        match fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
            Err(_) => FallbackCredentials::default(),
        }
    }

    fn write_fallback_creds_unlocked(&self, creds: &FallbackCredentials) -> Result<(), String> {
        self.ensure_dir()?;
        let serialized = serde_json::to_string_pretty(creds)
            .map_err(|e| format!("Failed to serialize credentials: {e}"))?;
        Self::write_secure_file(&self.credentials_path(), &serialized)
    }

    pub fn get_api_url(&self) -> Option<String> {
        let _guard = self.lock.lock().ok()?;
        self.read_config_unlocked().api_url
    }

    pub fn set_api_url(&self, url: Option<String>) -> Result<(), String> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "Storage lock poisoned".to_string())?;
        let mut config = self.read_config_unlocked();
        config.api_url = url;
        self.write_config_unlocked(&config)
    }

    pub fn get_update_channel(&self) -> UpdateChannel {
        let Ok(_guard) = self.lock.lock() else {
            return UpdateChannel::Stable;
        };
        self.read_config_unlocked().update_channel
    }

    pub fn set_update_channel(&self, channel: UpdateChannel) -> Result<(), String> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "Storage lock poisoned".to_string())?;
        let mut config = self.read_config_unlocked();
        config.update_channel = channel;
        self.write_config_unlocked(&config)
    }

    fn keyring_get(&self, account: &str) -> Result<Option<String>, String> {
        if !self.use_keyring {
            return Err("Keyring disabled".to_string());
        }
        let entry = keyring::Entry::new(KEYRING_SERVICE, account)
            .map_err(|e| format!("Keyring init error: {e}"))?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("Keyring read error: {e}")),
        }
    }

    fn keyring_set(&self, account: &str, value: Option<&str>) -> Result<(), String> {
        if !self.use_keyring {
            return Err("Keyring disabled".to_string());
        }
        let entry = keyring::Entry::new(KEYRING_SERVICE, account)
            .map_err(|e| format!("Keyring init error: {e}"))?;
        match value {
            Some(secret) => entry
                .set_password(secret)
                .map_err(|e| format!("Keyring write error: {e}")),
            None => match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(e) => Err(format!("Keyring delete error: {e}")),
            },
        }
    }

    fn get_token(&self, kind: TokenKind) -> Option<String> {
        let _guard = self.lock.lock().ok()?;
        let mut creds = self.read_fallback_creds_unlocked();
        let (fallback, ignore_keyring) = kind.slot(&mut creds);
        if !*ignore_keyring {
            if let Ok(Some(token)) = self.keyring_get(kind.account()) {
                return Some(token);
            }
        }
        fallback.take()
    }

    fn set_token(&self, kind: TokenKind, token: Option<String>) -> Result<(), String> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "Storage lock poisoned".to_string())?;
        let mut creds = self.read_fallback_creds_unlocked();
        let (fallback, ignore_keyring) = kind.slot(&mut creds);
        match token {
            Some(token) if self.keyring_set(kind.account(), Some(&token)).is_ok() => {
                *fallback = None;
                *ignore_keyring = false;
                self.write_fallback_creds_unlocked(&creds)
            }
            Some(token) => {
                *fallback = Some(token);
                *ignore_keyring = true;
                self.write_fallback_creds_unlocked(&creds)
            }
            None => {
                *fallback = None;
                *ignore_keyring = true;
                self.write_fallback_creds_unlocked(&creds)?;
                let _ = self.keyring_set(kind.account(), None);
                Ok(())
            }
        }
    }

    pub fn get_access_token(&self) -> Option<String> {
        self.get_token(TokenKind::Access)
    }

    pub fn get_refresh_token(&self) -> Option<String> {
        self.get_token(TokenKind::Refresh)
    }

    pub fn set_access_token(&self, token: Option<String>) -> Result<(), String> {
        self.set_token(TokenKind::Access, token)
    }

    pub fn set_refresh_token(&self, token: Option<String>) -> Result<(), String> {
        self.set_token(TokenKind::Refresh, token)
    }

    pub fn clear_tokens(&self) -> Result<(), String> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "Storage lock poisoned".to_string())?;

        // Persist the cleared state before attempting to delete from a keyring
        // that may be temporarily locked or unavailable.
        self.write_fallback_creds_unlocked(&FallbackCredentials {
            ignore_access_keyring: true,
            ignore_refresh_keyring: true,
            ..FallbackCredentials::default()
        })?;
        let _ = self.keyring_set(ACCESS_TOKEN_ACCOUNT, None);
        let _ = self.keyring_set(REFRESH_TOKEN_ACCOUNT, None);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn persists_api_url_and_starts_unconfigured() {
        let dir = TempDir::new().unwrap();
        let storage = DesktopStorage::new_without_keyring(dir.path().to_path_buf());

        assert_eq!(storage.get_api_url(), None);

        storage
            .set_api_url(Some("https://glean.example.com".to_string()))
            .unwrap();
        assert_eq!(
            storage.get_api_url().as_deref(),
            Some("https://glean.example.com")
        );

        storage.set_api_url(None).unwrap();
        assert_eq!(storage.get_api_url(), None);
    }

    #[test]
    fn defaults_to_stable_update_channel_and_persists_changes() {
        let dir = TempDir::new().unwrap();
        let storage = DesktopStorage::new_without_keyring(dir.path().to_path_buf());

        assert_eq!(storage.get_update_channel(), UpdateChannel::Stable);

        storage
            .set_api_url(Some("https://glean.example.com".to_string()))
            .unwrap();
        storage
            .set_update_channel(UpdateChannel::Prerelease)
            .unwrap();

        let reloaded = DesktopStorage::new_without_keyring(dir.path().to_path_buf());
        assert_eq!(reloaded.get_update_channel(), UpdateChannel::Prerelease);
        assert_eq!(
            reloaded.get_api_url().as_deref(),
            Some("https://glean.example.com")
        );

        reloaded.set_update_channel(UpdateChannel::Stable).unwrap();
        assert_eq!(reloaded.get_update_channel(), UpdateChannel::Stable);
    }

    #[test]
    fn stores_and_clears_tokens_with_fallback() {
        let dir = TempDir::new().unwrap();
        let storage = DesktopStorage::new_without_keyring(dir.path().to_path_buf());

        assert_eq!(storage.get_access_token(), None);
        assert_eq!(storage.get_refresh_token(), None);

        storage
            .set_access_token(Some("access-123".to_string()))
            .unwrap();
        storage
            .set_refresh_token(Some("refresh-456".to_string()))
            .unwrap();

        assert_eq!(storage.get_access_token().as_deref(), Some("access-123"));
        assert_eq!(storage.get_refresh_token().as_deref(), Some("refresh-456"));

        storage.clear_tokens().unwrap();
        let storage = DesktopStorage::new_without_keyring(dir.path().to_path_buf());
        let cleared = storage.read_fallback_creds_unlocked();
        assert!(cleared.ignore_access_keyring);
        assert!(cleared.ignore_refresh_keyring);
        assert_eq!(storage.get_access_token(), None);
        assert_eq!(storage.get_refresh_token(), None);
    }
}
