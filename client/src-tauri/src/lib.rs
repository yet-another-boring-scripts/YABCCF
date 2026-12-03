use tauri::{Manager, Url, WebviewWindow};

// The connect page inside the app, per platform (Tauri's own origin scheme).
#[cfg(any(windows, target_os = "android"))]
const LOCAL_PAGE: &str = "http://tauri.localhost/index.html";
#[cfg(not(any(windows, target_os = "android")))]
const LOCAL_PAGE: &str = "tauri://localhost/index.html";

fn go_to_connect_page(window: &WebviewWindow) -> Result<(), String> {
    let local = Url::parse(LOCAL_PAGE).map_err(|e| e.to_string())?;
    window.navigate(local).map_err(|e| e.to_string())
}

// Called by the connect page once the user has picked a server: the window moves to that server.
#[tauri::command]
fn open_server(window: WebviewWindow, url: String) -> Result<(), String> {
    let parsed = Url::parse(&url).map_err(|e| e.to_string())?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("адрес сервера должен начинаться с http:// или https://".into());
    }
    window.navigate(parsed).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![open_server])
        .setup(|app| {
            // Desktop only: phones have no menu bar, they reach the connect page another way.
            #[cfg(desktop)]
            {
                use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
                let change = MenuItemBuilder::with_id("change_server", "Сменить сервер…").build(app)?;
                let server = SubmenuBuilder::new(app, "Сервер").item(&change).build()?;
                let menu = MenuBuilder::new(app).item(&server).build()?;
                app.set_menu(menu)?;
                app.on_menu_event(|app, event| {
                    if event.id() == "change_server" {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = go_to_connect_page(&window);
                        }
                    }
                });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running YABCCF client");
}
