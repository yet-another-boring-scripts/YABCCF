//! SSH local port forward built into the app (no system `ssh`, so it also runs on Android):
//! 127.0.0.1:<local> on this device -> 127.0.0.1:<remote> on the server.
use russh::client::{self, Handle};
use russh::keys::{decode_secret_key, load_secret_key, HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::watch;

pub struct Config {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: Option<String>,
    /// Private key: the PEM text itself, or a path to a key file.
    pub key: Option<String>,
    pub remote_port: u16,
    /// SHA-256 fingerprint seen on an earlier connection; a different one is refused.
    pub known_host: Option<String>,
}

pub struct Client {
    known: Option<String>,
    seen: Arc<Mutex<Option<String>>>,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = key else { return Ok(false) };
        let print = key.fingerprint(HashAlg::Sha256).to_string();
        *self.seen.lock().unwrap() = Some(print.clone());
        Ok(self.known.as_deref().map_or(true, |known| known == print))
    }
}

fn load_key(key: &str) -> Result<russh::keys::PrivateKey, String> {
    let key = key.trim();
    let loaded = if key.starts_with("-----BEGIN") { decode_secret_key(key, None) } else { load_secret_key(shellexpand_home(key), None) };
    loaded.map_err(|e| format!("ключ не читается ({e}); ключ с парольной фразой не поддерживается"))
}

fn shellexpand_home(path: &str) -> std::path::PathBuf {
    match (path.strip_prefix("~/"), std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))) {
        (Some(rest), Some(home)) => std::path::PathBuf::from(home).join(rest),
        _ => std::path::PathBuf::from(path),
    }
}

/// Connects and logs in. Returns the session and the server's key fingerprint.
pub async fn connect(cfg: &Config) -> Result<(Handle<Client>, String), String> {
    let seen = Arc::new(Mutex::new(None));
    let config = client::Config {
        keepalive_interval: Some(Duration::from_secs(15)),
        keepalive_max: 3,
        ..Default::default()
    };
    let handler = Client { known: cfg.known_host.clone(), seen: seen.clone() };
    let mut session = tokio::time::timeout(Duration::from_secs(20), client::connect(Arc::new(config), (cfg.host.as_str(), cfg.port), handler))
        .await
        .map_err(|_| "сервер не отвечает (20 секунд)".to_string())?
        .map_err(|e| if cfg.known_host.is_some() && seen.lock().unwrap().is_some() { "отпечаток сервера изменился: это не тот сервер, что был раньше".to_string() } else { format!("не удалось подключиться: {e}") })?;
    let fingerprint = seen.lock().unwrap().clone().unwrap_or_default();
    let ok = match (&cfg.key, &cfg.password) {
        (Some(key), _) if !key.trim().is_empty() => {
            let key = load_key(key)?;
            let hash = session.best_supported_rsa_hash().await.map_err(|e| e.to_string())?.flatten();
            session.authenticate_publickey(cfg.user.as_str(), PrivateKeyWithHashAlg::new(Arc::new(key), hash)).await.map_err(|e| e.to_string())?.success()
        }
        (_, Some(password)) => session.authenticate_password(cfg.user.as_str(), password.as_str()).await.map_err(|e| e.to_string())?.success(),
        _ => return Err("нужен пароль SSH или ключ".into()),
    };
    if !ok {
        return Err("сервер не принял вход: проверь пользователя, пароль или ключ".into());
    }
    Ok((session, fingerprint))
}

/// Serves the listener through the session until the session dies (Err) or `stop` flips (Ok).
pub async fn serve(session: Handle<Client>, listener: &TcpListener, remote_port: u16, stop: &mut watch::Receiver<bool>) -> Result<(), String> {
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    loop {
        tokio::select! {
            _ = stop.changed() => return Ok(()),
            _ = tick.tick() => { if session.is_closed() { return Err("соединение потеряно".into()); } }
            accepted = listener.accept() => {
                let Ok((mut socket, _)) = accepted else { continue };
                let channel = match session.channel_open_direct_tcpip("127.0.0.1", remote_port as u32, "127.0.0.1", 0).await {
                    Ok(channel) => channel,
                    Err(_) => continue, // the port on the server is closed: this connection fails, the tunnel stays
                };
                tokio::spawn(async move {
                    let mut stream = channel.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut socket, &mut stream).await;
                });
            }
        }
    }
}
