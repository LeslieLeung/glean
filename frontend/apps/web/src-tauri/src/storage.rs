use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

const KEYRING_SERVICE: &str = "com.glean.desktop";
const ACCESS_TOKEN_ACCOUNT: &str = "access_token";
const REFRESH_TOKEN_ACCOUNT: &str = "refresh_token";

#[derive(Debug, Default, Serialize, Deserialize, Clone)]
struct AppConfig {
    api_url: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize, Clone)]
struct FallbackCredentials {
    access_token: Option<String>,
    refresh_token: Option<String>,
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
        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;

            let mut file = fs::OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .mode(0o600)
                .open(path)
                .map_err(|e| format!("Failed to open file {:?}: {e}", path))?;
            file.write_all(contents.as_bytes())
                .map_err(|e| format!("Failed to write file {:?}: {e}", path))?;
            Ok(())
        }

        #[cfg(not(unix))]
        {
            fs::write(path, contents).map_err(|e| format!("Failed to write file {:?}: {e}", path))
        }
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
        fs::write(self.config_path(), serialized).map_err(|e| format!("Failed to save config: {e}"))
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

    pub fn get_access_token(&self) -> Option<String> {
        let _guard = self.lock.lock().ok()?;
        if let Ok(token) = self.keyring_get(ACCESS_TOKEN_ACCOUNT) {
            if token.is_some() {
                return token;
            }
        }
        self.read_fallback_creds_unlocked().access_token
    }

    pub fn get_refresh_token(&self) -> Option<String> {
        let _guard = self.lock.lock().ok()?;
        if let Ok(token) = self.keyring_get(REFRESH_TOKEN_ACCOUNT) {
            if token.is_some() {
                return token;
            }
        }
        self.read_fallback_creds_unlocked().refresh_token
    }

    pub fn set_access_token(&self, token: Option<String>) -> Result<(), String> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "Storage lock poisoned".to_string())?;
        if self
            .keyring_set(ACCESS_TOKEN_ACCOUNT, token.as_deref())
            .is_ok()
        {
            // Keep fallback clean if keyring succeeded
            let mut creds = self.read_fallback_creds_unlocked();
            if creds.access_token.is_some() {
                creds.access_token = None;
                let _ = self.write_fallback_creds_unlocked(&creds);
            }
            return Ok(());
        }

        let mut creds = self.read_fallback_creds_unlocked();
        creds.access_token = token;
        self.write_fallback_creds_unlocked(&creds)
    }

    pub fn set_refresh_token(&self, token: Option<String>) -> Result<(), String> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "Storage lock poisoned".to_string())?;
        if self
            .keyring_set(REFRESH_TOKEN_ACCOUNT, token.as_deref())
            .is_ok()
        {
            let mut creds = self.read_fallback_creds_unlocked();
            if creds.refresh_token.is_some() {
                creds.refresh_token = None;
                let _ = self.write_fallback_creds_unlocked(&creds);
            }
            return Ok(());
        }

        let mut creds = self.read_fallback_creds_unlocked();
        creds.refresh_token = token;
        self.write_fallback_creds_unlocked(&creds)
    }

    pub fn clear_tokens(&self) -> Result<(), String> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "Storage lock poisoned".to_string())?;
        let _ = self.keyring_set(ACCESS_TOKEN_ACCOUNT, None);
        let _ = self.keyring_set(REFRESH_TOKEN_ACCOUNT, None);

        let creds_path = self.credentials_path();
        if creds_path.exists() {
            fs::remove_file(&creds_path)
                .map_err(|e| format!("Failed to remove fallback credentials: {e}"))?;
        }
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
        assert_eq!(storage.get_access_token(), None);
        assert_eq!(storage.get_refresh_token(), None);
    }
}
