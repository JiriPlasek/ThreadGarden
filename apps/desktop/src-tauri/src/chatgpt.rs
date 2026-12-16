use crate::{blocking, secrets};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    io::{Cursor, Write},
    path::Path,
};
use tauri::{Manager, Url, WebviewUrl, WebviewWindowBuilder, webview::NewWindowResponse};
use tauri_plugin_dialog::DialogExt;

pub(crate) const LABEL: &str = "chatgpt-web";
const HOME: &str = "https://chatgpt.com/";

pub(crate) fn allows(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && matches!(
            url.host_str(),
            Some("chatgpt.com" | "auth.openai.com" | "auth0.openai.com" | "setup.auth.openai.com")
        )
}

#[tauri::command]
pub(crate) async fn chatgpt_open(app: tauri::AppHandle) -> Result<(), String> {
    const ERROR: &str = "Could not open the ChatGPT window.";
    if let Some(window) = app.get_webview_window(LABEL) {
        window.show().map_err(|_| ERROR)?;
        window.unminimize().map_err(|_| ERROR)?;
        return window.set_focus().map_err(|_| ERROR.into());
    }
    let url = Url::parse(HOME).map_err(|_| ERROR)?;
    let builder = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::External(url))
        .title("ChatGPT")
        .inner_size(1080., 800.)
        .min_inner_size(400., 420.)
        .disable_drag_drop_handler()
        .on_navigation(allows)
        .on_new_window(|_, _| NewWindowResponse::Deny);
    #[cfg(target_os = "macos")]
    let builder = builder.data_store_identifier(*b"tg-chatgpt-web01");
    #[cfg(not(target_os = "macos"))]
    let builder = builder.data_directory(
        app.path()
            .app_local_data_dir()
            .map_err(|_| ERROR)?
            .join(LABEL),
    );
    builder.build().map_err(|_| ERROR)?;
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
    fn only_chatgpt_and_openai_sign_in_can_load() {
        for address in [
            HOME,
            "https://chatgpt.com/c/abc",
            "https://auth.openai.com/log-in",
            "https://auth0.openai.com/",
            "https://setup.auth.openai.com/",
        ] {
            assert!(allows(&Url::parse(address).unwrap()));
        }
        for address in [
            "http://chatgpt.com/",
            "https://chatgpt.com.example.org/",
            "https://chatgpt.com@evil.example/",
            "https://user@chatgpt.com/",
            "https://chatgpt.com:8443/",
            "https://api.openai.com/",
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
