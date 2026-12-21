//! Threadgarden's native shell: window, tray, notifications, keychain, and finding
//! or starting the detached service. The UI talks to the service directly.
//!
//! The same crate builds the Android app. The desktop-only parts (tray, autostart,
//! one instance, self-update, keychain, the Node service, file drops) are
//! `cfg(desktop)`. On Android the phone's own core takes the service's place,
//! kept running by a foreground service (`android`).
//! Dictation is on both.

#[cfg(desktop)]
mod chatgpt;

// The host-testable part is compiled for tests everywhere.
#[cfg(any(target_os = "android", test))]
pub mod android;
#[cfg(any(desktop, target_os = "android"))]
mod dictation;
#[cfg(any(desktop, target_os = "android"))]
mod dictation_model;
#[cfg(desktop)]
pub mod discovery;
#[cfg(desktop)]
pub mod dropped;
pub mod navigation;
#[cfg(desktop)]
pub mod project_files;
#[cfg(desktop)]
pub mod secrets;
#[cfg(desktop)]
pub mod service;
#[cfg(desktop)]
pub mod tray;
pub mod update;

#[cfg(desktop)]
use std::sync::Once;

use tauri::{AppHandle, RunEvent};
#[cfg(desktop)]
use tauri::{DragDropEvent, Manager, WindowEvent};
#[cfg(desktop)]
use tokio::sync::Mutex;

/// Serialises `service_connection` so concurrent calls never start two services.
#[cfg(desktop)]
static CONNECT: Mutex<()> = Mutex::const_new(());

/// Said once per run when the data dir comes from the deprecated `PAHUB_DATA_DIR`.
#[cfg(desktop)]
static DEPRECATED_ENV_NOTE: Once = Once::new();

#[cfg(desktop)]
fn data_dirs(app: &AppHandle) -> Result<discovery::DataDirs, String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|e| format!("no-home-dir: {e}"))?;
    let dirs = discovery::resolve_data_dirs(
        |name| std::env::var(name).ok(),
        discovery::Os::current(),
        &home,
    );
    if dirs.deprecated_env {
        DEPRECATED_ENV_NOTE.call_once(|| {
            eprintln!(
                "Threadgarden: PAHUB_DATA_DIR is deprecated and will be ignored in a later \
                 release; set THREADGARDEN_DATA_DIR instead"
            );
        });
    }
    Ok(dirs)
}

/// Debug builds run the repo's service with the system `node`; release builds
/// the bundled sidecar and resource (see `tauri.bundle.conf.json`).
#[cfg(desktop)]
fn launch_target(app: &AppHandle) -> Result<service::LaunchTarget, String> {
    if cfg!(debug_assertions) {
        // src-tauri → desktop → apps → repo root
        let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let repo = manifest.ancestors().nth(3).ok_or("no-repo-root")?;
        service::dev_target(repo)
    } else {
        let exe = std::env::current_exe().map_err(|e| format!("no-current-exe: {e}"))?;
        let exe_dir = exe.parent().ok_or("no-exe-dir")?;
        let resources = app
            .path()
            .resource_dir()
            .map_err(|e| format!("no-resource-dir: {e}"))?;
        service::release_target(exe_dir, &resources)
    }
}

/// Finds the running service or starts it (see `service::connect`).
#[cfg(desktop)]
async fn connect_service(app: &AppHandle) -> Result<service::Connection, String> {
    let _guard = CONNECT.lock().await;
    let dirs = data_dirs(app)?;
    let app_version = app.package_info().version.to_string();
    service::connect(&dirs, &app_version, service::START_TIMEOUT, || {
        let target = launch_target(app)?;
        service::spawn_detached(&target, &dirs).map(|_| ())
    })
    .await
}

#[cfg(desktop)]
#[tauri::command]
async fn service_connection(app: AppHandle) -> Result<service::Connection, String> {
    connect_service(&app).await
}

/// iOS isn't built: no core there.
#[cfg(target_os = "ios")]
#[tauri::command]
async fn service_connection() -> Result<(), String> {
    Err("no service on the phone yet".into())
}

/// "Restart service" (spec §4.2): stops the recorded service with all its work
/// and waits for its process to exit; the UI then calls `service_connection`,
/// which starts a fresh one. Works for an incompatible service too. `quit`: the
/// app is quitting completely, and nothing starts a fresh one.
#[cfg(desktop)]
#[tauri::command]
async fn service_stop(app: AppHandle, quit: bool) -> Result<(), String> {
    let _guard = CONNECT.lock().await;
    let dirs = data_dirs(&app)?;
    service::stop(&dirs, quit, service::STOP_TIMEOUT, discovery::pid_alive).await
}

#[cfg(any(desktop, target_os = "android"))]
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(desktop)]
#[tauri::command]
async fn api_key_get() -> Result<Option<String>, String> {
    blocking(secrets::get).await
}

#[cfg(desktop)]
#[tauri::command]
async fn api_key_set(key: String) -> Result<(), String> {
    blocking(move || secrets::set(&key)).await
}

#[cfg(desktop)]
#[tauri::command]
async fn api_key_clear() -> Result<(), String> {
    blocking(secrets::clear).await
}

#[cfg(desktop)]
#[tauri::command]
async fn machine_token_get(machine_id: String) -> Result<Option<String>, String> {
    blocking(move || secrets::machine_token_get(&machine_id)).await
}

#[cfg(desktop)]
#[tauri::command]
async fn machine_token_set(machine_id: String, token: String) -> Result<(), String> {
    blocking(move || secrets::machine_token_set(&machine_id, &token)).await
}

#[cfg(desktop)]
#[tauri::command]
async fn machine_token_clear(machine_id: String) -> Result<(), String> {
    blocking(move || secrets::machine_token_clear(&machine_id)).await
}

#[cfg(desktop)]
#[tauri::command]
async fn power_password_get(machine_id: String) -> Result<Option<String>, String> {
    blocking(move || secrets::power_password_get(&machine_id)).await
}

#[cfg(desktop)]
#[tauri::command]
async fn power_password_set(machine_id: String, password: String) -> Result<(), String> {
    blocking(move || secrets::power_password_set(&machine_id, &password)).await
}

#[cfg(desktop)]
#[tauri::command]
async fn power_password_clear(machine_id: String) -> Result<(), String> {
    blocking(move || secrets::power_password_clear(&machine_id)).await
}

/// Exits the app only; the service and its agents keep running. The UI asks
/// about unsaved files before it calls this (the tray's Quit goes through it).
#[tauri::command]
fn app_quit(app: AppHandle) {
    app.exit(0);
}

/// The UI heard the tray's Quit (`tray://quit`); `ask`: it asks about unsaved files first.
#[cfg(desktop)]
#[tauri::command]
fn app_quit_heard(app: AppHandle, id: u64, ask: bool) {
    tray::quit_heard(&app, id, ask);
}

#[cfg(any(desktop, target_os = "android"))]
#[tauri::command]
fn check_dictation(app: AppHandle) -> Result<dictation::Status, String> {
    Ok(dictation::status(&dictation::locations(&app)?))
}

#[cfg(any(desktop, target_os = "android"))]
#[tauri::command]
async fn transcribe_audio(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let pcm = dictation::audio(request.body())?;
    let language = request
        .headers()
        .get("x-dictation-language")
        .map(|v| {
            v.to_str()
                .map_err(|_| "Unknown dictation language.".to_string())
        })
        .transpose()?;
    let language = dictation::language(language)?.to_owned();
    let loc = dictation::locations(&app)?;
    blocking(move || dictation::transcribe(&loc, pcm, &language)).await
}

/// An image from the latest file drop on the window, for the composer (ruling R24).
#[cfg(desktop)]
#[tauri::command]
async fn read_dropped_image(path: String) -> Result<dropped::DroppedImage, String> {
    blocking(move || dropped::read_latest(std::path::Path::new(&path))).await
}

/// "Open in editor": a file of a chat on This PC in the system's default app
/// (or, for one that could run as a program, in its folder). Answers which.
#[cfg(desktop)]
#[tauri::command]
async fn open_project_file(cwd: String, path: String) -> Result<&'static str, String> {
    use tauri_plugin_opener::{open_path, reveal_item_in_dir};
    blocking(move || match project_files::project_file(&cwd, &path)? {
        project_files::Opening::Open(p) => open_path(&p, None::<&str>)
            .map(|()| "opened")
            .map_err(|e| e.to_string()),
        project_files::Opening::Reveal(p) => reveal_item_in_dir(&p)
            .map(|()| "revealed")
            .map_err(|e| e.to_string()),
    })
    .await
}

/// "Reveal in Explorer" (Finder, the file manager): a file or folder of a
/// chat on This PC, shown selected in its folder.
#[cfg(desktop)]
#[tauri::command]
async fn reveal_project_item(cwd: String, path: String) -> Result<(), String> {
    use tauri_plugin_opener::reveal_item_in_dir;
    blocking(move || {
        let p = project_files::project_item(&cwd, &path)?;
        reveal_item_in_dir(&p).map_err(|e| e.to_string())
    })
    .await
}

#[cfg(desktop)]
#[tauri::command]
fn set_tray_needs_you(app: AppHandle, count: u32) -> Result<(), String> {
    tray::set_needs_you(&app, count).map_err(|e| e.to_string())
}

/// How this copy was installed (releases spec §6): whether it can update itself.
#[cfg(desktop)]
#[tauri::command]
fn install_kind() -> &'static str {
    update::install_kind_for(
        std::env::consts::OS,
        std::env::var("APPIMAGE").ok().as_deref(),
    )
}

#[cfg(desktop)]
fn can_invoke(webview: &str) -> bool {
    webview == "main"
}

#[cfg(desktop)]
fn main_only(handler: impl Fn(tauri::ipc::Invoke) -> bool) -> impl Fn(tauri::ipc::Invoke) -> bool {
    move |invoke| can_invoke(invoke.message.webview_ref().label()) && handler(invoke)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // First, so a second launch only focuses the existing window.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        tray::show_main_window(app);
    }));
    let builder = builder
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        // Links are routed explicitly by the UI (http/https only, ruling R23).
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        // Keep the main window on the app origin.
        .plugin(navigation::guard());
    // Reloading the main page bypasses component cleanup. Utility tabs aren't
    // restored, so an existing child must not cover the restored workspace.
    #[cfg(all(desktop, not(target_os = "linux")))]
    let builder = builder.on_page_load(|view, load| {
        if view.label() == "main"
            && matches!(load.event(), tauri::webview::PageLoadEvent::Started)
            && let Some(child) = view.get_webview(chatgpt::LABEL)
        {
            let _ = child.hide();
        }
    });
    #[cfg(desktop)]
    let builder = builder
        .on_permission_request(|webview, kind| {
            use tauri::webview::{PermissionKind, PermissionResponse};
            // WebKitGTK otherwise denies microphone requests without prompting.
            if cfg!(target_os = "linux")
                && matches!(kind, PermissionKind::Microphone)
                && webview.label() == "main"
            {
                return PermissionResponse::Allow;
            }
            PermissionResponse::Default
        })
        .plugin(tauri_plugin_autostart::Builder::new().build())
        // Self-update from GitHub Releases, verified against the bundled public key.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // macOS: Cmd+Q asks about unsaved files, as the tray's Quit does.
        .on_menu_event(|app, event| tray::on_app_menu_event(app, &event))
        .invoke_handler(main_only(tauri::generate_handler![
            service_connection,
            service_stop,
            api_key_get,
            api_key_set,
            api_key_clear,
            #[cfg(target_os = "linux")]
            chatgpt::chatgpt_open,
            #[cfg(not(target_os = "linux"))]
            chatgpt::chatgpt_embed,
            chatgpt::chatgpt_clear_key,
            chatgpt::chatgpt_save_image,
            machine_token_get,
            machine_token_set,
            machine_token_clear,
            power_password_get,
            power_password_set,
            power_password_clear,
            app_quit,
            app_quit_heard,
            set_tray_needs_you,
            read_dropped_image,
            check_dictation,
            transcribe_audio,
            dictation_model::download_dictation_model,
            dictation_model::cancel_dictation_model_download,
            install_kind,
            open_project_file,
            reveal_project_item,
        ]))
        .setup(|app| {
            #[cfg(target_os = "linux")]
            if let Some(window) = app.get_webview_window("main") {
                window.with_webview(|webview| {
                    use webkit2gtk::{SettingsExt, WebViewExt};
                    if let Some(settings) = webview.inner().settings() {
                        settings.set_enable_media_stream(true);
                    }
                })?;
            }
            tray::create(app.handle())?;
            // Start (or find) the service while the webview loads; the UI's
            // `service_connection` then waits for this attempt or repeats it.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let _ = connect_service(&handle).await;
            });
            Ok(())
        });
    // Multi-webview mode routes drops to the view, including the main one.
    // Never authorise paths dropped on ChatGPT.
    #[cfg(all(desktop, not(target_os = "linux")))]
    let builder = builder.on_webview_event(|view, event| {
        if view.label() == "main"
            && let tauri::WebviewEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event
        {
            dropped::remember(paths);
        }
    });
    #[cfg(desktop)]
    let builder = builder.on_window_event(|window, event| {
        if window.label() != "main" {
            return;
        }
        #[cfg(target_os = "linux")]
        if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
            dropped::remember(paths);
        }
        // Closing the window hides it to the tray; agents and notifications carry on.
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = window.hide();
        }
    });
    // macOS: the app menu's Quit (Cmd+Q) asks about unsaved files first.
    #[cfg(target_os = "macos")]
    let builder = builder.menu(tray::app_menu);
    #[cfg(target_os = "android")]
    let builder = builder
        .invoke_handler(tauri::generate_handler![
            android::shell::service_connection,
            android::shell::alerts_set_active,
            android::shell::alerts_take_open,
            android::shell::keep_alive_status,
            android::shell::request_battery_exemption,
            android::shell::disconnect,
            android::shell::connect,
            android::shell::keep_screen_on,
            check_dictation,
            transcribe_audio,
            dictation_model::download_dictation_model,
            dictation_model::cancel_dictation_model_download,
            app_quit,
        ])
        .setup(|app| {
            android::shell::set_app(app.handle().clone());
            Ok(())
        });
    #[cfg(target_os = "ios")]
    let builder = builder.invoke_handler(tauri::generate_handler![service_connection, app_quit]);
    builder
        .build(tauri::generate_context!())
        .expect("error while building Threadgarden")
        .run(on_run_event);
}

/// macOS: clicking the Dock icon while the window is hidden in the tray
/// (`Reopen`) shows it again. Windows and Linux have no such event: the tray
/// icon and a second launch (single-instance) bring the window back there.
fn on_run_event(app: &AppHandle, event: RunEvent) {
    match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => tray::show_main_window(app),
        _ => {
            let _ = app;
        }
    }
}
