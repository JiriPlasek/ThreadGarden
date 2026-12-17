use crate::{blocking, secrets};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    io::{Cursor, Write},
    path::Path,
};
use tauri::{Manager, Url, WebviewUrl, webview::NewWindowResponse};
use tauri_plugin_dialog::DialogExt;

pub(crate) const LABEL: &str = "chatgpt-web";
const HOME: &str = "https://chatgpt.com/";

/// ChatGPT, OpenAI's sign-in, and the Google, Microsoft and Apple sign-in pages
/// that "Continue with …" sends the view to. Exact hosts only.
const HOSTS: &[&str] = &[
    "chatgpt.com",
    "auth.openai.com",
    "auth0.openai.com",
    "setup.auth.openai.com",
    "accounts.google.com",
    "accounts.youtube.com",
    "login.live.com",
    "login.microsoftonline.com",
    "login.microsoft.com",
    "account.live.com",
    "appleid.apple.com",
];

pub(crate) fn allows(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.host_str().is_some_and(|host| HOSTS.contains(&host))
}

/// The view's own navigation check. Tauri runs it before the navigation-guard
/// plugin and skips the plugin when it refuses, so a refused page opens once.
/// Instead of a blank page, a refused web page opens in the default browser.
fn navigate(url: &Url, open: impl FnOnce(&Url)) -> bool {
    if allows(url) {
        return true;
    }
    open_elsewhere(url, open);
    false
}

/// Hands an `http(s)` page to `open`; no other scheme leaves the view. The log
/// names the host only: sign-in addresses can carry codes.
fn open_elsewhere(url: &Url, open: impl FnOnce(&Url)) {
    let host = url.host_str().unwrap_or("");
    if matches!(url.scheme(), "http" | "https") {
        eprintln!("Threadgarden: opening {host} from the ChatGPT view in the browser");
        open(url);
    } else {
        eprintln!(
            "Threadgarden: blocked a {} link in the ChatGPT view",
            url.scheme()
        );
    }
}

fn open_in_browser(url: &Url) {
    if tauri_plugin_opener::open_url(url.as_str(), None::<&str>).is_err() {
        eprintln!("Threadgarden: could not open the browser from the ChatGPT view");
    }
}

fn new_window(url: Url, _: tauri::webview::NewWindowFeatures) -> NewWindowResponse<tauri::Wry> {
    open_elsewhere(&url, open_in_browser);
    NewWindowResponse::Deny
}

#[cfg(not(target_os = "macos"))]
fn profile(app: &tauri::AppHandle) -> tauri::Result<std::path::PathBuf> {
    Ok(app.path().app_local_data_dir()?.join(LABEL))
}

// WebKitGTK packs child views into a vertical box and ignores their bounds.
#[cfg(target_os = "linux")]
#[tauri::command]
pub(crate) async fn chatgpt_open(app: tauri::AppHandle) -> Result<(), String> {
    const ERROR: &str = "Could not open the ChatGPT window.";
    if let Some(window) = app.get_webview_window(LABEL) {
        window.show().map_err(|_| ERROR)?;
        window.unminimize().map_err(|_| ERROR)?;
        return window.set_focus().map_err(|_| ERROR.into());
    }
    let url = Url::parse(HOME).map_err(|_| ERROR)?;
    tauri::WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::External(url))
        .title("ChatGPT")
        .inner_size(1080., 800.)
        .min_inner_size(400., 420.)
        .disable_drag_drop_handler()
        .on_navigation(|url| navigate(url, open_in_browser))
        .on_new_window(new_window)
        .data_directory(profile(&app).map_err(|_| ERROR)?)
        .build()
        .map_err(|_| ERROR)?;
    Ok(())
}

#[cfg(any(not(target_os = "linux"), test))]
#[derive(serde::Deserialize, Clone, Copy)]
pub(crate) struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[cfg(any(not(target_os = "linux"), test))]
impl Bounds {
    fn rect(self) -> Option<tauri::Rect> {
        let Self {
            x,
            y,
            width,
            height,
        } = self;
        if x < 0.
            || y < 0.
            || width < 1.
            || height < 1.
            || !(x + width).is_finite()
            || !(y + height).is_finite()
        {
            return None;
        }
        Some(tauri::Rect {
            position: tauri::LogicalPosition::new(x, y).into(),
            size: tauri::LogicalSize::new(width, height).into(),
        })
    }
}

/// A missing rectangle hides the view without losing the page or its sign-in.
/// Creating WebView2 must run from an async command.
#[cfg(not(target_os = "linux"))]
#[tauri::command]
pub(crate) async fn chatgpt_embed(
    app: tauri::AppHandle,
    bounds: Option<Bounds>,
) -> Result<(), String> {
    const ERROR: &str = "Could not display ChatGPT.";
    let window = app.get_window("main").ok_or(ERROR)?;
    let view = app.get_webview(LABEL);
    let Some(rect) = bounds
        .and_then(Bounds::rect)
        .filter(|_| !window.is_minimized().unwrap_or(true))
    else {
        if let Some(view) = view {
            view.hide().map_err(|_| ERROR)?;
        }
        return Ok(());
    };
    if let Some(view) = view {
        view.set_bounds(rect).map_err(|_| ERROR)?;
        return view.show().map_err(|_| ERROR.into());
    }
    let url = Url::parse(HOME).map_err(|_| ERROR)?;
    let builder = tauri::WebviewBuilder::new(LABEL, WebviewUrl::External(url))
        .focused(false)
        .disable_drag_drop_handler()
        .on_navigation(|url| navigate(url, open_in_browser))
        .on_new_window(new_window);
    #[cfg(target_os = "macos")]
    let builder = builder.data_store_identifier(*b"tg-chatgpt-web01");
    #[cfg(not(target_os = "macos"))]
    let builder = builder.data_directory(profile(&app).map_err(|_| ERROR)?);
    window
        .add_child(builder, rect.position, rect.size)
        .map_err(|_| ERROR)?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn chatgpt_clear_key() -> Result<(), String> {
    blocking(secrets::clear_legacy_openai_key)
        .await
        .map_err(|_| {
            "Could not access the system credential store. Check that it is unlocked.".into()
        })
}

const MAX_PNG: usize = 16 * 1024 * 1024;
const BAD_IMAGE: &str = "Expected a PNG image of up to 16 MB.";

fn png_bytes(data: &str) -> Result<Vec<u8>, String> {
    if data.len() > MAX_PNG.div_ceil(3) * 4 {
        return Err(BAD_IMAGE.into());
    }
    let bytes = STANDARD.decode(data).map_err(|_| BAD_IMAGE)?;
    if bytes.len() > MAX_PNG {
        return Err(BAD_IMAGE.into());
    }
    let mut decoder = png::Decoder::new(Cursor::new(&bytes));
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    let mut reader = decoder.read_info().map_err(|_| BAD_IMAGE)?;
    if reader.info().animation_control.is_some()
        || reader.info().width.max(reader.info().height) > 8192
        || reader
            .output_buffer_size()
            .is_none_or(|n| n > 64 * 1024 * 1024)
    {
        return Err(BAD_IMAGE.into());
    }
    while reader.next_row().map_err(|_| BAD_IMAGE)?.is_some() {}
    reader.finish().map_err(|_| BAD_IMAGE)?;
    Ok(bytes)
}

/// The webview never supplies a path. A cancelled save is a normal result.
#[tauri::command]
pub(crate) async fn chatgpt_save_image(
    app: tauri::AppHandle,
    image: String,
) -> Result<bool, String> {
    blocking(move || {
        let bytes = png_bytes(&image)?;
        let Some(file) = app
            .dialog()
            .file()
            .set_file_name("ChatGPT.png")
            .add_filter("PNG image", &["png"])
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = file.into_path().map_err(|_| "Choose a local file.")?;
        let home = app
            .path()
            .home_dir()
            .map_err(|_| "Could not locate your home folder.")?;
        let config = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|p| !p.is_empty());
        save_png(&path, &bytes, &home, config.as_deref().map(Path::new))?;
        Ok(true)
    })
    .await
}

/// Keep Claude's configuration read-only, including through directory links.
/// Replace the selected file atomically so a failed save leaves it intact.
fn save_png(path: &Path, bytes: &[u8], home: &Path, config: Option<&Path>) -> Result<(), String> {
    const SAVE_ERROR: &str = "Could not save the image. Choose a writable folder.";
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("png"))
    {
        return Err("Use a file name ending in .png.".into());
    }
    let dir = path
        .parent()
        .ok_or(SAVE_ERROR)?
        .canonicalize()
        .map_err(|_| SAVE_ERROR)?;
    for reserved in [Some(home.join(".claude")), config.map(Path::to_owned)]
        .into_iter()
        .flatten()
    {
        if reserved
            .canonicalize()
            .is_ok_and(|base| dir.starts_with(base))
        {
            return Err("Choose a folder outside Claude's configuration.".into());
        }
    }
    let mut output = tempfile::NamedTempFile::new_in(&dir).map_err(|_| SAVE_ERROR)?;
    output.write_all(bytes).map_err(|_| SAVE_ERROR)?;
    output
        .persist(dir.join(path.file_name().ok_or(SAVE_ERROR)?))
        .map_err(|_| SAVE_ERROR)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_main_webview_can_use_desktop_commands_and_capabilities() {
        use serde_json::{Value, json};
        let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let main = config["app"]["windows"][0]["label"].as_str().unwrap();
        assert!(crate::can_invoke(main));
        assert!(!crate::can_invoke(LABEL));
        assert!(config["app"]["security"]["capabilities"].is_null());
        let mut desktop = false;
        for file in std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities")).unwrap()
        {
            let path = file.unwrap().path();
            let capability: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
            assert!(capability["remote"].is_null());
            if capability["platforms"] != json!(["android"]) {
                // A window grant would include every child regardless of webview grants.
                assert!(capability["windows"].is_null());
                assert_eq!(capability["webviews"], json!([main]));
                desktop = true;
            }
        }
        assert!(desktop);
    }

    #[test]
    fn child_uses_logical_bounds_and_hides_for_empty_or_invalid_areas() {
        let bounds = Bounds {
            x: 12.5,
            y: 80.,
            width: 400.,
            height: 320.,
        };
        let rect = bounds.rect().unwrap();
        assert_eq!(
            rect.position.to_physical::<i32>(2.),
            tauri::PhysicalPosition::new(25, 160)
        );
        assert_eq!(
            rect.size.to_physical::<u32>(2.),
            tauri::PhysicalSize::new(800, 640)
        );
        for invalid in [
            Bounds {
                width: 0.,
                ..bounds
            },
            Bounds {
                height: -1.,
                ..bounds
            },
            Bounds { x: -1., ..bounds },
            Bounds {
                y: f64::NAN,
                ..bounds
            },
            Bounds {
                width: f64::INFINITY,
                ..bounds
            },
        ] {
            assert!(invalid.rect().is_none());
        }
    }

    #[test]
    fn saves_only_png_outside_claude_configuration() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let default = home.join(".claude");
        let custom = home.join("custom");
        std::fs::create_dir(&default).unwrap();
        std::fs::create_dir(&custom).unwrap();
        for path in [
            default.join("a.png"),
            custom.join("b.png"),
            home.join("c.exe"),
        ] {
            assert!(save_png(&path, b"data", home, Some(&custom)).is_err());
            assert!(!path.exists());
        }
        let path = home.join("leaf.png");
        save_png(&path, b"data", home, None).unwrap();
        assert_eq!(std::fs::read(path).unwrap(), b"data");
    }

    #[test]
    fn only_chatgpt_and_sign_in_pages_can_load() {
        for address in [
            HOME,
            "https://chatgpt.com/c/abc",
            "https://auth.openai.com/log-in",
            "https://auth0.openai.com/",
            "https://setup.auth.openai.com/",
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=x",
            "https://ACCOUNTS.GOOGLE.COM/v3/signin/identifier",
            "https://accounts.youtube.com/accounts/SetSID",
            "https://login.live.com/oauth20_authorize.srf",
            "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
            "https://login.microsoft.com/",
            "https://account.live.com/proofs",
            "https://appleid.apple.com/auth/authorize",
        ] {
            assert!(allows(&Url::parse(address).unwrap()), "{address}");
        }
        for address in [
            "http://chatgpt.com/",
            "https://chatgpt.com.example.org/",
            "https://chatgpt.com@evil.example/",
            "https://user@chatgpt.com/",
            "https://chatgpt.com:8443/",
            "https://api.openai.com/",
            "http://accounts.google.com/",
            "https://accounts.google.com.evil.example/",
            "https://evil-accounts.google.com/",
            "https://evil.accounts.google.com/",
            "https://accounts.google.com:444/",
            "https://user:pass@accounts.google.com/",
            "https://accounts.google.com@evil.example/",
            "https://google.com/",
            "https://mail.google.com/",
            "https://live.com/",
            "https://apple.com/",
            "http://tauri.localhost/",
            "tauri://localhost/",
            "https://example.org/",
            "file:///test",
            "javascript:void(0)",
        ] {
            assert!(!allows(&Url::parse(address).unwrap()), "{address}");
        }
    }

    #[test]
    fn a_refused_web_page_opens_in_the_browser_once_and_nothing_else_does() {
        let mut opened = vec![];
        for address in [HOME, "https://accounts.google.com/"] {
            assert!(navigate(&Url::parse(address).unwrap(), |u| opened
                .push(u.to_string())));
        }
        assert!(opened.is_empty());
        for address in ["https://example.org/a?b=c", "http://chatgpt.com/"] {
            assert!(!navigate(&Url::parse(address).unwrap(), |u| opened
                .push(u.to_string())));
        }
        assert_eq!(opened, ["https://example.org/a?b=c", "http://chatgpt.com/"]);
        opened.clear();
        for address in ["file:///test", "javascript:void(0)", "tauri://localhost/"] {
            assert!(!navigate(&Url::parse(address).unwrap(), |u| opened
                .push(u.to_string())));
        }
        assert!(opened.is_empty());
    }

    #[test]
    fn every_new_window_is_denied_and_web_pages_open_in_the_browser() {
        let mut opened = vec![];
        for address in [HOME, "https://example.org/", "file:///test"] {
            open_elsewhere(&Url::parse(address).unwrap(), |u| {
                opened.push(u.to_string())
            });
        }
        assert_eq!(opened, [HOME, "https://example.org/"]);
    }

    #[test]
    fn validates_archived_png_before_saving() {
        let mut bytes = vec![];
        let encoder = png::Encoder::new(&mut bytes, 1, 1);
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(&[127]).unwrap();
        writer.finish().unwrap();
        assert_eq!(png_bytes(&STANDARD.encode(&bytes)).unwrap(), bytes);
        assert!(png_bytes(&STANDARD.encode(&bytes[..12])).is_err());
    }
}
