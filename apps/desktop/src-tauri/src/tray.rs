//! The tray icon (spec §4.2): closing the window hides it here; the menu
//! reopens it, quits the app only (once the UI has asked about unsaved
//! files), or asks the UI to confirm stopping work. The macOS app menu's Quit
//! (Cmd+Q) asks the same way (`app_menu`).

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tauri::menu::{AboutMetadata, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime};

const TRAY_ID: &str = "threadgarden";
/// The tray menu's Quit.
const TRAY_QUIT: &str = "quit";
/// The app menu's Quit (macOS, Cmd+Q): not the tray's id, so each is handled once.
const APP_QUIT: &str = "app-quit";
/// Emitted to the webview; the UI confirms, then calls the service.
pub const EVENT_STOP_ALL: &str = "tray://stop-all";
pub const EVENT_QUIT_ALL: &str = "tray://quit-all";
/// Quit: the UI asks about unsaved files, then calls `app_quit` (payload: the request's id).
pub const EVENT_QUIT: &str = "tray://quit";
/// How long the UI has to say it heard a Quit before the app quits anyway.
const QUIT_ANSWER: Duration = Duration::from_secs(2);
static QUIT_ASKED: AtomicU64 = AtomicU64::new(0);
static QUIT_HEARD: AtomicU64 = AtomicU64::new(0);

/// Quit (keep agents running): the UI may ask about unsaved files first. With
/// no window to ask in, or no answer from it (still loading, stuck), the app
/// quits at once.
pub fn ask_to_quit<R: Runtime>(app: &AppHandle<R>) {
    let id = QUIT_ASKED.fetch_add(1, Ordering::SeqCst) + 1;
    if app.get_webview_window("main").is_none() || app.emit(EVENT_QUIT, id).is_err() {
        app.exit(0);
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(QUIT_ANSWER);
        if !heard(id) {
            app.exit(0);
        }
    });
}

/// The UI heard Quit request `id`; `ask`: it asks about unsaved files, in the window.
pub fn quit_heard<R: Runtime>(app: &AppHandle<R>, id: u64, ask: bool) {
    note_heard(id);
    if ask {
        show_main_window(app);
    }
}

fn note_heard(id: u64) {
    QUIT_HEARD.fetch_max(id, Ordering::SeqCst);
}

fn heard(id: u64) -> bool {
    QUIT_HEARD.load(Ordering::SeqCst) >= id
}

pub fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn create<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open Threadgarden", true, None::<&str>)?;
    let stop_all = MenuItem::with_id(app, "stop-all", "Stop all work…", true, None::<&str>)?;
    let quit = MenuItem::with_id(
        app,
        "quit",
        "Quit Threadgarden (keep agents running)",
        true,
        None::<&str>,
    )?;
    let quit_all = MenuItem::with_id(
        app,
        "quit-all",
        "Quit Threadgarden completely…",
        true,
        None::<&str>,
    )?;
    let menu = Menu::with_items(
        app,
        &[
            &open,
            &PredefinedMenuItem::separator(app)?,
            &stop_all,
            &PredefinedMenuItem::separator(app)?,
            &quit,
            &quit_all,
        ],
    )?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(needs_you_tooltip(0))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main_window(app),
            "stop-all" => {
                show_main_window(app);
                let _ = app.emit(EVENT_STOP_ALL, ());
            }
            "quit-all" => {
                show_main_window(app);
                let _ = app.emit(EVENT_QUIT_ALL, ());
            }
            TRAY_QUIT => ask_to_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

/// The app menu (macOS): Tauri's default one, whose app submenu's Quit
/// (Cmd+Q) would end the app at once (`terminate:`, which no run event can
/// stop), with that Quit made ours: it asks about unsaved files as the tray's
/// Quit does (`ask_to_quit`). The rest is the default's, in its order.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn app_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let menu = Menu::default(app)?;
    let info = app.package_info();
    let config = app.config();
    let about = AboutMetadata {
        name: Some(info.name.clone()),
        version: Some(info.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config.bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };
    let quit = MenuItem::with_id(
        app,
        APP_QUIT,
        format!("Quit {}", info.name),
        true,
        Some("CmdOrCtrl+Q"),
    )?;
    let own = Submenu::with_items(
        app,
        info.name.clone(),
        true,
        &[
            &PredefinedMenuItem::about(app, None, Some(about))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    // On macOS the default's first submenu is the app's own: this one instead.
    menu.remove_at(0)?;
    menu.prepend(&own)?;
    Ok(menu)
}

/// The app menu's items (every menu's events reach this): its Quit asks first.
pub fn on_app_menu_event<R: Runtime>(app: &AppHandle<R>, event: &MenuEvent) {
    if is_app_quit(event.id().as_ref()) {
        ask_to_quit(app);
    }
}

fn is_app_quit(id: &str) -> bool {
    id == APP_QUIT
}

pub fn needs_you_tooltip(count: u32) -> String {
    match count {
        0 => "Threadgarden".to_string(),
        1 => "Threadgarden — 1 chat needs you".to_string(),
        n => format!("Threadgarden — {n} chats need you"),
    }
}

/// Tooltip on every OS; a count next to the icon where the OS supports tray titles (macOS, Linux).
pub fn set_needs_you<R: Runtime>(app: &AppHandle<R>, count: u32) -> tauri::Result<()> {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        tray.set_tooltip(Some(needs_you_tooltip(count)))?;
        tray.set_title((count > 0).then(|| count.to_string()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_quit_counts_as_heard_once_the_ui_says_so() {
        let id = QUIT_ASKED.fetch_add(1, Ordering::SeqCst) + 1;
        assert!(!heard(id));
        note_heard(id);
        assert!(heard(id));
        // An answer to an older request is not one to this one.
        let next = QUIT_ASKED.fetch_add(1, Ordering::SeqCst) + 1;
        note_heard(id);
        assert!(!heard(next));
    }

    #[test]
    fn the_app_menus_quit_is_not_the_trays() {
        // The tray's own handler takes its Quit; the app menu's would ask twice.
        assert!(is_app_quit(APP_QUIT));
        assert!(!is_app_quit(TRAY_QUIT));
    }

    #[test]
    fn tooltip_counts_chats_waiting() {
        assert_eq!(needs_you_tooltip(0), "Threadgarden");
        assert_eq!(needs_you_tooltip(1), "Threadgarden — 1 chat needs you");
        assert_eq!(needs_you_tooltip(4), "Threadgarden — 4 chats need you");
    }
}
