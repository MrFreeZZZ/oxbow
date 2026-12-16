//! About opens a fixed-size native window. Window creation must be asynchronous on Windows.
#[tauri::command]
pub(crate) async fn open_about(app: tauri::AppHandle) -> crate::CommandResult<()> {
    show_about(&app)
}

pub(crate) fn show_about(app: &tauri::AppHandle) -> crate::CommandResult<()> {
    use tauri::Manager;
    if let Some(window) = app.get_webview_window("about") {
        window.unminimize().map_err(|err| err.to_string())?;
        return window.set_focus().map_err(|err| err.to_string());
    }
    let builder = tauri::WebviewWindowBuilder::new(app, "about", tauri::WebviewUrl::App("index.html#about".into()))
        .title("About Oxbow")
        .inner_size(400.0, 380.0)
        .resizable(false)
        .maximizable(false);
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(22.0, 30.0));
    builder.build().map(|_| ()).map_err(|err| err.to_string())
}
