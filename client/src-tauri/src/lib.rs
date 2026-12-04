use serde::Deserialize;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tauri::{AppHandle, Emitter, Manager, Url, WebviewWindow};

// The launcher page inside the app, per platform (Tauri's own origin scheme).
#[cfg(any(windows, target_os = "android"))]
const LOCAL_PAGE: &str = "http://tauri.localhost/index.html";
#[cfg(not(any(windows, target_os = "android")))]
const LOCAL_PAGE: &str = "tauri://localhost/index.html";

// Runs on the new server over SSH (see install-server.sh at the repo root).
const INSTALL_SCRIPT: &str = include_str!("../../../install-server.sh");

fn go_to(window: &WebviewWindow, section: &str) -> Result<(), String> {
    let local = Url::parse(&format!("{LOCAL_PAGE}#{section}")).map_err(|e| e.to_string())?;
    window.navigate(local).map_err(|e| e.to_string())
}

// Called by the launcher once the user has picked a server: the window moves to that server.
#[tauri::command]
fn open_server(window: WebviewWindow, url: String) -> Result<(), String> {
    let parsed = Url::parse(&url).map_err(|e| e.to_string())?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("адрес сервера должен начинаться с http:// или https://".into());
    }
    window.navigate(parsed).map_err(|e| e.to_string())
}

#[tauri::command]
fn app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

// The install runs through the system `ssh`, so the button is shown only where there is one.
#[tauri::command]
fn ssh_available() -> bool {
    Command::new("ssh")
        .arg("-V")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallRequest {
    host: String,
    port: u16,
    user: String,
    password: Option<String>,
    // Private key: the PEM text itself, or a path to a key file.
    key: Option<String>,
    mode: String,
    admin_user: String,
    admin_password: String,
}

fn only(value: &str, extra: &str) -> bool {
    !value.is_empty() && value.chars().all(|c| c.is_ascii_alphanumeric() || extra.contains(c))
}

fn validate(req: &InstallRequest) -> Result<(), String> {
    if !only(&req.host, ".:-_") || req.host.starts_with('-') {
        return Err("адрес сервера: IP или имя хоста".into());
    }
    if !only(&req.user, "._-") || req.user.starts_with('-') {
        return Err("имя пользователя SSH: буквы, цифры, . _ -".into());
    }
    if req.mode != "personal" && req.mode != "production" {
        return Err("режим: personal или production".into());
    }
    if req.admin_user.len() < 3 || !only(&req.admin_user, "._-") {
        return Err("имя админа: от 3 символов, буквы, цифры, . _ -".into());
    }
    if req.admin_password.chars().count() < 8 {
        return Err("пароль админа: от 8 символов".into());
    }
    if req.password.as_deref().unwrap_or("").is_empty() && req.key.as_deref().unwrap_or("").is_empty() {
        return Err("нужен пароль SSH или ключ".into());
    }
    Ok(())
}

// Single-quoted for the remote shell.
fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn write_private(path: &Path, content: &str) -> Result<(), String> {
    std::fs::write(path, content).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn scratch_dir() -> Result<PathBuf, String> {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("yabccf-ssh-{}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    }
    Ok(dir)
}

fn run_install(app: AppHandle, req: InstallRequest) -> Result<String, String> {
    validate(&req)?;
    let scratch = scratch_dir()?;
    let outcome = install_with(&app, &req, &scratch);
    let _ = std::fs::remove_dir_all(&scratch);
    outcome
}

fn install_with(app: &AppHandle, req: &InstallRequest, scratch: &Path) -> Result<String, String> {
    let mut ssh = Command::new("ssh");
    ssh.args([
        "-T",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", "ConnectTimeout=20",
        "-o", "ServerAliveInterval=15",
        "-p", &req.port.to_string(),
    ]);
    let key = req.key.as_deref().unwrap_or("").trim();
    if !key.is_empty() {
        let key_path = if key.starts_with("-----BEGIN") {
            let file = scratch.join("key");
            write_private(&file, &format!("{key}\n"))?;
            file
        } else {
            PathBuf::from(key)
        };
        ssh.args(["-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-i"]).arg(key_path);
    } else {
        // ssh asks for the password through a helper program; the helper just prints the password file.
        let secret = scratch.join("pass");
        write_private(&secret, &format!("{}\n", req.password.as_deref().unwrap_or("")))?;
        let helper = if cfg!(windows) {
            let file = scratch.join("askpass.cmd");
            write_private(&file, &format!("@echo off\r\ntype \"{}\"\r\n", secret.display()))?;
            file
        } else {
            let file = scratch.join("askpass.sh");
            write_private(&file, &format!("#!/bin/sh\ncat '{}'\n", secret.display()))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
            }
            file
        };
        ssh.args([
            "-o", "PreferredAuthentications=password,keyboard-interactive",
            "-o", "PubkeyAuthentication=no",
            "-o", "NumberOfPasswordPrompts=1",
        ])
        .env("SSH_ASKPASS", helper)
        .env("SSH_ASKPASS_REQUIRE", "force")
        .env("DISPLAY", "yabccf:0");
    }
    // The file is read to the end first, then run with no stdin, so nothing it starts can swallow the rest of it.
    let remote = r#"f=$(mktemp) && cat >"$f" && sh "$f" </dev/null; rc=$?; rm -f "$f"; exit $rc"#;
    ssh.arg(format!("{}@{}", req.user, req.host)).arg(remote);
    ssh.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        ssh.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flashing up in the release build
    }

    let mut child = ssh.spawn().map_err(|e| format!("не удалось запустить ssh: {e}"))?;
    let payload = format!(
        "export YABCCF_MODE={}\nexport YABCCF_ADMIN_USER={}\nexport YABCCF_ADMIN_PASS={}\n{}",
        quote(&req.mode),
        quote(&req.admin_user),
        quote(&req.admin_password),
        INSTALL_SCRIPT
    );
    child.stdin.take().ok_or("нет stdin у ssh")?.write_all(payload.as_bytes()).map_err(|e| e.to_string())?;

    let emit = |app: AppHandle, line: String| {
        let _ = app.emit("install-log", line.replace(&req.admin_password, "***"));
    };
    let stderr = child.stderr.take().ok_or("нет stderr у ssh")?;
    let errors = {
        let app = app.clone();
        let hidden = req.admin_password.clone();
        std::thread::spawn(move || {
            let mut tail = Vec::new();
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                let line = line.replace(&hidden, "***");
                let _ = app.emit("install-log", line.clone());
                tail.push(line);
            }
            tail
        })
    };
    let mut result = None;
    for line in BufReader::new(child.stdout.take().ok_or("нет stdout у ssh")?).lines().map_while(Result::ok) {
        if let Some(json) = line.strip_prefix("YABCCF_RESULT ") {
            result = Some(json.to_string());
        }
        emit(app.clone(), line);
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    let tail = errors.join().unwrap_or_default();
    match (status.success(), result) {
        (true, Some(json)) => Ok(json),
        _ => Err(tail[tail.len().saturating_sub(3)..].join("\n")),
    }
}

#[tauri::command]
async fn install_server(app: AppHandle, req: InstallRequest) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || run_install(app, req))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![open_server, app_version, ssh_available, install_server])
        .setup(|app| {
            // Desktop only: phones have no menu bar, the launcher page has the same buttons.
            #[cfg(desktop)]
            {
                use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
                let item = |id: &str, label: &str, key: Option<&str>| {
                    let builder = MenuItemBuilder::with_id(id, label);
                    let builder = match key {
                        Some(accelerator) => builder.accelerator(accelerator),
                        None => builder,
                    };
                    builder.build(app)
                };
                let server = SubmenuBuilder::new(app, "Сервер")
                    .item(&item("servers", "Серверы…", Some("CmdOrCtrl+Shift+S"))?)
                    .item(&item("install", "Накатить сервер…", Some("CmdOrCtrl+Shift+N"))?)
                    .separator()
                    .item(&item("reload", "Перезагрузить", Some("CmdOrCtrl+R"))?)
                    .separator()
                    .item(&PredefinedMenuItem::quit(app, Some("Выход"))?)
                    .build()?;
                let edit = SubmenuBuilder::new(app, "Правка")
                    .item(&PredefinedMenuItem::undo(app, Some("Отменить"))?)
                    .item(&PredefinedMenuItem::redo(app, Some("Повторить"))?)
                    .separator()
                    .item(&PredefinedMenuItem::cut(app, Some("Вырезать"))?)
                    .item(&PredefinedMenuItem::copy(app, Some("Копировать"))?)
                    .item(&PredefinedMenuItem::paste(app, Some("Вставить"))?)
                    .item(&PredefinedMenuItem::select_all(app, Some("Выделить всё"))?)
                    .build()?;
                let view = SubmenuBuilder::new(app, "Вид")
                    .item(&item("zoom_in", "Увеличить", Some("CmdOrCtrl+="))?)
                    .item(&item("zoom_out", "Уменьшить", Some("CmdOrCtrl+-"))?)
                    .item(&item("zoom_reset", "Масштаб 100%", Some("CmdOrCtrl+0"))?)
                    .separator()
                    .item(&item("fullscreen", "Во весь экран", Some("F11"))?)
                    .build()?;
                let help = SubmenuBuilder::new(app, "Справка")
                    .item(&item("about", "О программе", None)?)
                    .build()?;
                app.set_menu(MenuBuilder::new(app).item(&server).item(&edit).item(&view).item(&help).build()?)?;
                app.manage(std::sync::Mutex::new(1.0_f64));
                app.on_menu_event(|app, event| {
                    let Some(window) = app.get_webview_window("main") else { return };
                    let zoom = app.state::<std::sync::Mutex<f64>>();
                    let mut level = zoom.lock().unwrap();
                    match event.id().0.as_str() {
                        "servers" => { let _ = go_to(&window, "servers"); }
                        "install" => { let _ = go_to(&window, "install"); }
                        "about" => { let _ = go_to(&window, "about"); }
                        "reload" => { let _ = window.eval("location.reload()"); }
                        "zoom_in" => { *level = (*level + 0.1).min(3.0); let _ = window.set_zoom(*level); }
                        "zoom_out" => { *level = (*level - 0.1).max(0.5); let _ = window.set_zoom(*level); }
                        "zoom_reset" => { *level = 1.0; let _ = window.set_zoom(*level); }
                        "fullscreen" => {
                            let on = window.is_fullscreen().unwrap_or(false);
                            let _ = window.set_fullscreen(!on);
                        }
                        _ => {}
                    }
                });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running YABCCF client");
}
