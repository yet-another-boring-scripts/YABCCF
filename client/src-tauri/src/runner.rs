//! The computer runner that ships inside the desktop app (docs/runner.md): chats of this computer's projects run
//! `claude` here, with its own tools, instead of reaching the computer through bridges.
//!
//! A server page gets no app commands. It asks by navigating to two addresses that are caught here:
//! `/yabccf-app/runner` (the app then asks the user on its own page) and, only after a "yes",
//! `/yabccf-app/token#<computer id>.<token>`.

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use tauri::{AppHandle, Manager, Url};

use crate::{go_to, secret_path, unseal, seal, write_private};

// Empty when the app is built without it (phones, `cargo check` without Go): build.rs puts the Go binary here.
const BINARY: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/runner.bin"));

#[derive(Default)]
pub struct RunnerState {
    // The server that asked, and whether the user has said yes to it.
    pending: Mutex<Option<(String, bool)>>,
    // The running runner and the server it is connected to.
    child: Mutex<Option<(String, Child)>>,
}

pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    let builder = tauri::plugin::Builder::new("yabccf-runner")
        .on_navigation(|webview, url| !caught(webview.app_handle(), url));
    if BINARY.is_empty() {
        return builder.build();
    }
    builder.js_init_script("window.__YABCCF_RUNNER__ = true;").build()
}

#[derive(Debug, PartialEq)]
enum Link {
    Ask,
    Token(String, String),
}

// Which of the two addresses this is. The app's own pages never count.
fn link(url: &Url) -> Option<Link> {
    if !matches!(url.scheme(), "http" | "https") || url.host_str() == Some("tauri.localhost") {
        return None;
    }
    match url.path() {
        "/yabccf-app/runner" => Some(Link::Ask),
        "/yabccf-app/token" => {
            let (id, token) = url.fragment()?.split_once('.')?;
            let plain = |s: &str, max: usize| !s.is_empty() && s.len() <= max && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
            (plain(id, 40) && plain(token, 100)).then(|| Link::Token(id.into(), token.into()))
        }
        _ => None,
    }
}

// True when the navigation was one of ours and must not happen.
fn caught(app: &AppHandle, url: &Url) -> bool {
    let Some(link) = link(url) else { return false };
    let origin = url.origin().ascii_serialization();
    let app = app.clone();
    // Not on the webview's thread: navigating from inside its own callback is not safe, and sealing the token takes a moment.
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<RunnerState>();
        match link {
            Link::Ask => {
                *state.pending.lock().unwrap() = Some((origin, false));
                if let Some(window) = app.get_webview_window("main") {
                    let _ = go_to(&window, "runner");
                }
            }
            Link::Token(id, token) => {
                // A token is accepted only from the server the user has just said yes to, once.
                let allowed = state.pending.lock().unwrap().take().is_some_and(|(o, yes)| yes && o == origin);
                if !allowed {
                    return;
                }
                if let Err(e) = remember(&app, &origin, &token).and_then(|_| start(&app, &origin, &token, true)) {
                    eprintln!("runner: {e}");
                }
                open(&app, &format!("{origin}/computers?connected={id}"));
            }
        }
    });
    true
}

fn open(app: &AppHandle, url: &str) {
    if let (Some(window), Ok(url)) = (app.get_webview_window("main"), Url::parse(url)) {
        let _ = window.navigate(url);
    }
}

// The server waiting for an answer, for the app's own page.
#[tauri::command]
pub fn runner_pending(state: tauri::State<'_, RunnerState>) -> Option<String> {
    state.pending.lock().unwrap().as_ref().map(|(origin, _)| origin.clone())
}

// The answer of the user. Returns the address the window should go back to.
#[tauri::command]
pub fn runner_answer(state: tauri::State<'_, RunnerState>, yes: bool) -> Result<String, String> {
    let mut pending = state.pending.lock().unwrap();
    let origin = pending.as_ref().map(|(origin, _)| origin.clone()).ok_or("сервер больше не ждёт ответа")?;
    if !yes {
        *pending = None;
        return Ok(format!("{origin}/"));
    }
    *pending = Some((origin.clone(), true));
    Ok(format!("{origin}/computers?connect={}", computer_name()))
}

fn computer_name() -> String {
    let mut command = Command::new("hostname");
    quiet(&mut command);
    let name = command.output().map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
    let name: String = name.trim().chars().filter(|c| c.is_ascii_alphanumeric() || "-_.".contains(*c)).take(40).collect();
    if name.is_empty() { "PC".into() } else { name }
}

fn quiet(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(not(windows))]
    let _ = command;
}

fn secret_name(origin: &str) -> String {
    let safe: String = origin.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    format!("runner-{safe}")
}

fn remember(app: &AppHandle, origin: &str, token: &str) -> Result<(), String> {
    write_private(&secret_path(app, &secret_name(origin))?, &seal(token)?)
}

/// The window moves to a server this computer is connected to: its runner comes up with it.
pub fn resume(app: AppHandle, url: &Url) {
    if BINARY.is_empty() {
        return;
    }
    let origin = url.origin().ascii_serialization();
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(path) = secret_path(&app, &secret_name(&origin)) else { return };
        let Some(token) = std::fs::read_to_string(path).ok().and_then(|sealed| unseal(sealed.trim()).ok()) else { return };
        if let Err(e) = start(&app, &origin, &token, false) {
            eprintln!("runner: {e}");
        }
    });
}

// The binary is written next to the app's data once per change.
fn unpack(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("runner");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let file = dir.join(if cfg!(windows) { "yabccf-runner.exe" } else { "yabccf-runner" });
    if std::fs::read(&file).map(|old| old != BINARY).unwrap_or(true) {
        std::fs::write(&file, BINARY).map_err(|e| format!("{}: {e}", file.display()))?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    Ok(file)
}

fn log_file(dir: &Path) -> Stdio {
    let _ = std::fs::create_dir_all(dir);
    std::fs::File::create(dir.join("runner.log")).map(Stdio::from).unwrap_or_else(|_| Stdio::null())
}

// One runner at a time, for the server on screen. `fresh` restarts it even for the same server (new token).
fn start(app: &AppHandle, origin: &str, token: &str, fresh: bool) -> Result<(), String> {
    let state = app.state::<RunnerState>();
    let mut slot = state.child.lock().unwrap();
    if let Some((current, child)) = slot.as_mut() {
        if !fresh && current == origin && matches!(child.try_wait(), Ok(None)) {
            return Ok(());
        }
    }
    if let Some((_, child)) = slot.take() {
        finish(child);
    }
    let mut command = Command::new(unpack(app)?);
    // The token goes in the environment (not on the command line); the open stdin pipe tells the runner the app is alive.
    command
        .arg("run")
        .env("YABCCF_SERVER", origin)
        .env("YABCCF_TOKEN", token)
        .env("YABCCF_PARENT_PIPE", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(app.path().app_log_dir().map(|d| log_file(&d)).unwrap_or_else(|_| Stdio::null()));
    quiet(&mut command);
    let child = command.spawn().map_err(|e| format!("не удалось запустить раннер: {e}"))?;
    *slot = Some((origin.into(), child));
    Ok(())
}

// Closing its stdin lets the runner end its chats by itself; a stuck one is killed.
fn finish(mut child: Child) {
    drop(child.stdin.take());
    for _ in 0..30 {
        if !matches!(child.try_wait(), Ok(None)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
    let _ = child.wait();
}

pub fn stop(app: &AppHandle) {
    if let Some((_, child)) = app.state::<RunnerState>().child.lock().unwrap().take() {
        finish(child);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(url: &str) -> Option<Link> {
        link(&Url::parse(url).unwrap())
    }

    #[test]
    fn only_the_two_server_addresses_are_caught() {
        assert_eq!(at("https://s.example/yabccf-app/runner"), Some(Link::Ask));
        assert_eq!(at("http://127.0.0.1:41000/yabccf-app/token#ab12.yrn_0f"), Some(Link::Token("ab12".into(), "yrn_0f".into())));
        assert_eq!(at("https://s.example/computers"), None);
        assert_eq!(at("https://s.example/yabccf-app/token"), None);
        assert_eq!(at("https://s.example/yabccf-app/token#ab12.bad token"), None);
        assert_eq!(at("http://tauri.localhost/yabccf-app/runner"), None);
    }

    #[test]
    fn a_secret_name_is_a_plain_file_name() {
        assert_eq!(secret_name("http://127.0.0.1:41000"), "runner-http---127-0-0-1-41000");
    }
}
