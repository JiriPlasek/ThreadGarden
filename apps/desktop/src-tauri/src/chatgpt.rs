//! Personal ChatGPT conversations run entirely on the desktop. The OpenAI
//! API key stays here and the separate agent service never sees these chats.
mod responses;

use crate::{blocking, secrets};
use futures_util::future::{AbortHandle, Abortable};
use responses::{Message, Reply};
use std::{collections::HashMap, sync::Mutex};
use std::{io::Write, path::Path};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

const STORE_ERROR: &str =
    "Could not access the system credential store. Check that it is unlocked.";

#[tauri::command]
pub(crate) async fn chatgpt_configured() -> Result<bool, String> {
    blocking(|| {
        secrets::openai_get()
            .map(|key| key.is_some())
            .map_err(|_| STORE_ERROR.into())
    })
    .await
}

#[tauri::command]
pub(crate) async fn chatgpt_set_key(key: String) -> Result<(), String> {
    blocking(move || {
        let key = key.trim();
        if key.len() > 1024 || !key.bytes().all(|b| b.is_ascii_graphic()) {
            return Err("Invalid API key format.".into());
        }
        secrets::openai_set(key).map_err(|_| STORE_ERROR.into())
    })
    .await
}

#[derive(Default)]
pub(crate) struct Requests(Mutex<HashMap<String, AbortHandle>>);

impl Requests {
    /// Register before the keychain lookup so Stop also works while waiting for it.
    async fn run<T>(
        &self,
        id: String,
        send: impl Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        if id.is_empty() || id.len() > 128 {
            return Err("Invalid request ID.".into());
        }
        let (handle, registration) = AbortHandle::new_pair();
        {
            let mut active = self.0.lock().unwrap();
            if active.contains_key(&id) || active.len() >= 8 {
                return Err("Wait for a pending request to finish first.".into());
            }
            active.insert(id.clone(), handle);
        }
        let result = Abortable::new(send, registration).await;
        self.0.lock().unwrap().remove(&id);
        result.map_err(|_| "Cancelled.")?
    }

    fn cancel(&self, id: &str) {
        if let Some(handle) = self.0.lock().unwrap().get(id) {
            handle.abort();
        }
    }
}

#[tauri::command]
pub(crate) async fn chatgpt_send(
    requests: tauri::State<'_, Requests>,
    id: String,
    messages: Vec<Message>,
    image: bool,
    reference: Option<String>,
) -> Result<Reply, String> {
    requests
        .run(id, async move {
            let key = blocking(secrets::openai_get)
                .await
                .map_err(|_| STORE_ERROR)?
                .ok_or("Add an OpenAI API key first.")?;
            responses::send(key, messages, image, reference).await
        })
        .await
}

#[tauri::command]
pub(crate) fn chatgpt_cancel(requests: tauri::State<'_, Requests>, id: String) {
    requests.cancel(&id);
}

/// The webview never supplies a path. A cancelled save is a normal result.
#[tauri::command]
pub(crate) async fn chatgpt_save_image(
    app: tauri::AppHandle,
    image: String,
) -> Result<bool, String> {
    blocking(move || {
        let bytes = responses::png_bytes(&image)?;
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

    #[tokio::test]
    async fn cancellation_is_scoped_and_releases_the_request() {
        let requests = Requests::default();
        let send = requests.run("a".into(), std::future::pending::<Result<(), String>>());
        let cancel = async {
            assert!(requests.run("a".into(), async { Ok(()) }).await.is_err());
            assert!(requests.run("b".into(), async { Ok(()) }).await.is_ok());
            requests.cancel("a");
        };
        let (result, ()) = tokio::join!(biased; send, cancel);
        assert_eq!(result, Err("Cancelled.".to_owned()));
        assert!(requests.0.lock().unwrap().is_empty());
    }
}
