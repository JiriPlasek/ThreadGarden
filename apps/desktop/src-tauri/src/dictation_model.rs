//! Downloads the dictation model on first use: streamed to a `.part` file, checked
//! against a pinned SHA-256, then renamed into place so a partial file never counts.
use crate::dictation::{
    MODEL_BYTES, MODEL_FILE, MODEL_SHA256, MODEL_URL, downloaded_model, locations,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::future::Future;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

const FAILED: &str = "Could not download the speech model. Check your connection and try again.";
const BUSY: &str = "The speech model is still downloading.";
const CANCELLED: &str = "cancelled";
// A connection that sends nothing for this long is dead. There is no total timeout.
const READ_TIMEOUT: Duration = Duration::from_secs(60);

/// A cancel request that a waiting download can both poll and await.
#[derive(Debug, Default)]
struct Cancel {
    flag: AtomicBool,
    notify: Notify,
}

impl Cancel {
    fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    async fn cancelled(&self) {
        loop {
            // Created before the check, so a cancel in between still wakes it.
            let woken = self.notify.notified();
            if self.is_cancelled() {
                return;
            }
            woken.await;
        }
    }

    /// Runs `work`, giving up on a cancel or when it takes longer than `limit`.
    async fn guard<T>(&self, limit: Duration, work: impl Future<Output = T>) -> Result<T, String> {
        tokio::select! {
            () = self.cancelled() => Err(CANCELLED.into()),
            done = tokio::time::timeout(limit, work) => done.map_err(|_| FAILED.to_string()),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Progress {
    pub received: u64,
    pub total: u64,
}

// One download at a time; the flag is how a cancel reaches it.
static RUNNING: Mutex<Option<Arc<Cancel>>> = Mutex::new(None);

fn claim() -> Result<Arc<Cancel>, String> {
    let mut running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
    if running.is_some() {
        return Err(BUSY.into());
    }
    let flag = Arc::new(Cancel::default());
    *running = Some(flag.clone());
    Ok(flag)
}

fn release() {
    *RUNNING.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

struct Claim;

impl Drop for Claim {
    fn drop(&mut self) {
        release();
    }
}

fn part_path(dest: &Path) -> PathBuf {
    let mut name = dest.file_name().unwrap_or_default().to_os_string();
    name.push(".part");
    dest.with_file_name(name)
}

async fn fetch(
    url: &str,
    sha256: &str,
    total: u64,
    part: &Path,
    cancel: &Cancel,
    read_timeout: Duration,
    on_progress: &impl Fn(Progress),
) -> Result<(), String> {
    // reqwest is built without a bundled TLS provider; installing twice is harmless.
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let builder = reqwest::Client::builder().connect_timeout(Duration::from_secs(30));
    // The default, the platform's own verifier, needs a Kotlin part on Android.
    #[cfg(target_os = "android")]
    let builder = builder.tls_certs_only(
        webpki_root_certs::TLS_SERVER_ROOT_CERTS
            .iter()
            .filter_map(|cert| reqwest::Certificate::from_der(cert).ok()),
    );
    let client = builder.build().map_err(|_| FAILED.to_string())?;
    let mut response = cancel
        .guard(read_timeout, client.get(url).send())
        .await?
        .and_then(|r| r.error_for_status())
        .map_err(|_| FAILED.to_string())?;
    let mut file = std::fs::File::create(part).map_err(|_| FAILED.to_string())?;
    let mut hasher = Sha256::new();
    let mut received = 0u64;
    let mut last_sent = (0u64, Instant::now());
    while let Some(chunk) = cancel
        .guard(read_timeout, response.chunk())
        .await?
        .map_err(|_| FAILED.to_string())?
    {
        if cancel.is_cancelled() {
            return Err(CANCELLED.into());
        }
        // A wrong response must not fill the disk before the hash check.
        if received + chunk.len() as u64 > total {
            return Err(FAILED.into());
        }
        file.write_all(&chunk).map_err(|_| FAILED.to_string())?;
        hasher.update(&chunk);
        received += chunk.len() as u64;
        if received - last_sent.0 >= 64 * 1024
            || last_sent.1.elapsed() >= Duration::from_millis(100)
        {
            on_progress(Progress { received, total });
            last_sent = (received, Instant::now());
        }
    }
    if cancel.is_cancelled() {
        return Err(CANCELLED.into());
    }
    file.flush().map_err(|_| FAILED.to_string())?;
    drop(file);
    if received != last_sent.0 || received == 0 {
        on_progress(Progress { received, total });
    }
    let digest: String = hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if !digest.eq_ignore_ascii_case(sha256) {
        return Err(FAILED.into());
    }
    Ok(())
}

async fn download(
    url: &str,
    sha256: &str,
    total: u64,
    dest: &Path,
    cancel: &Cancel,
    read_timeout: Duration,
    on_progress: impl Fn(Progress),
) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|_| FAILED.to_string())?;
    }
    let part = part_path(dest);
    let result = fetch(
        url,
        sha256,
        total,
        &part,
        cancel,
        read_timeout,
        &on_progress,
    )
    .await;
    let result = result.and_then(|()| std::fs::rename(&part, dest).map_err(|_| FAILED.to_string()));
    if result.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    result
}

#[tauri::command]
pub async fn download_dictation_model(
    app: tauri::AppHandle,
    on_progress: tauri::ipc::Channel<Progress>,
) -> Result<(), String> {
    let models_dir = locations(&app)?.models_dir;
    if downloaded_model(&models_dir).is_some() {
        return Ok(());
    }
    let dest = models_dir.join(MODEL_FILE);
    let cancel = claim()?;
    let _claim = Claim;
    download(
        MODEL_URL,
        MODEL_SHA256,
        MODEL_BYTES,
        &dest,
        &cancel,
        READ_TIMEOUT,
        |p| {
            let _ = on_progress.send(p);
        },
    )
    .await
}

#[tauri::command]
pub fn cancel_dictation_model_download() {
    if let Some(flag) = RUNNING.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        flag.cancel();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    const CRLF: &str = "\r\n";
    const TEST_TIMEOUT: Duration = Duration::from_secs(5);

    // A one-shot HTTP server: sends `head`, then the body in `chunks` pieces, `pause` apart.
    async fn serve(head: &'static str, body: Vec<u8>, chunks: usize, pause: Duration) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/model.bin", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await;
            let header = format!(
                "{head}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = sock.write_all(header.as_bytes()).await;
            let size = body.len().div_ceil(chunks).max(1);
            for piece in body.chunks(size) {
                if sock.write_all(piece).await.is_err() {
                    return;
                }
                let _ = sock.flush().await;
                tokio::time::sleep(pause).await;
            }
        });
        url
    }

    // Sends the headers and half the body, then goes silent without closing.
    async fn serve_then_stall() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/model.bin", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await;
            let head = "HTTP/1.1 200 OK".to_owned() + CRLF + "Content-Length: 1000" + CRLF + CRLF;
            let _ = sock.write_all(head.as_bytes()).await;
            let _ = sock.write_all(&[1u8; 500]).await;
            let _ = sock.flush().await;
            std::future::pending::<()>().await;
        });
        url
    }

    fn sha(bytes: &[u8]) -> String {
        Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    fn nothing_on_disk(dest: &Path) -> bool {
        !dest.exists() && !part_path(dest).exists()
    }

    #[tokio::test]
    async fn downloads_verifies_and_renames() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("models").join("m.bin");
        let url = serve("HTTP/1.1 200 OK", b"hello".to_vec(), 1, Duration::ZERO).await;
        let seen = Mutex::new(Vec::new());
        let cancel = Cancel::default();
        download(&url, &sha(b"hello"), 5, &dest, &cancel, TEST_TIMEOUT, |p| {
            seen.lock().unwrap().push(p)
        })
        .await
        .unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"hello");
        assert!(!part_path(&dest).exists());
        assert_eq!(
            seen.lock().unwrap().last(),
            Some(&Progress {
                received: 5,
                total: 5
            })
        );
    }

    #[tokio::test]
    async fn wrong_hash_leaves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("m.bin");
        let url = serve("HTTP/1.1 200 OK", b"hello".to_vec(), 1, Duration::ZERO).await;
        let cancel = Cancel::default();
        let err = download(
            &url,
            &sha(b"other"),
            5,
            &dest,
            &cancel,
            TEST_TIMEOUT,
            |_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(err, FAILED);
        assert!(nothing_on_disk(&dest));
    }

    #[tokio::test]
    async fn oversized_body_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("m.bin");
        let body = vec![9u8; 4096];
        let url = serve("HTTP/1.1 200 OK", body.clone(), 4, Duration::ZERO).await;
        let cancel = Cancel::default();
        let err = download(
            &url,
            &sha(&body),
            1000,
            &dest,
            &cancel,
            TEST_TIMEOUT,
            |_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(err, FAILED);
        assert!(nothing_on_disk(&dest));
    }

    #[tokio::test]
    async fn server_error_leaves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("m.bin");
        let url = serve(
            "HTTP/1.1 500 Internal Server Error",
            b"oops".to_vec(),
            1,
            Duration::ZERO,
        )
        .await;
        let cancel = Cancel::default();
        let err = download(&url, &sha(b"oops"), 4, &dest, &cancel, TEST_TIMEOUT, |_| {})
            .await
            .unwrap_err();
        assert_eq!(err, FAILED);
        assert!(nothing_on_disk(&dest));
    }

    #[tokio::test]
    async fn cancel_flag_stops_and_cleans() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("m.bin");
        let body = vec![7u8; 400 * 1024];
        let url = serve(
            "HTTP/1.1 200 OK",
            body.clone(),
            40,
            Duration::from_millis(20),
        )
        .await;
        let cancel = Cancel::default();
        let err = download(
            &url,
            &sha(&body),
            body.len() as u64,
            &dest,
            &cancel,
            TEST_TIMEOUT,
            |_| cancel.cancel(),
        )
        .await
        .unwrap_err();
        assert_eq!(err, CANCELLED);
        assert!(nothing_on_disk(&dest));
    }

    #[tokio::test]
    async fn cancel_during_stall_returns_promptly() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("m.bin");
        let url = serve_then_stall().await;
        let cancel = Arc::new(Cancel::default());
        let canceller = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            canceller.cancel();
        });
        let hash = sha(b"x");
        let run = download(&url, &hash, 1000, &dest, &cancel, TEST_TIMEOUT, |_| {});
        let err = tokio::time::timeout(Duration::from_secs(2), run)
            .await
            .expect("cancel must not wait for the stalled connection")
            .unwrap_err();
        assert_eq!(err, CANCELLED);
        assert!(nothing_on_disk(&dest));
    }

    #[tokio::test]
    async fn stalled_read_times_out() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("m.bin");
        let url = serve_then_stall().await;
        let cancel = Cancel::default();
        let err = download(
            &url,
            &sha(b"x"),
            1000,
            &dest,
            &cancel,
            Duration::from_millis(200),
            |_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(err, FAILED);
        assert!(nothing_on_disk(&dest));
    }

    #[test]
    fn second_download_while_running_is_refused() {
        let first = claim().unwrap();
        assert!(!first.is_cancelled());
        assert_eq!(claim().unwrap_err(), BUSY);
        release();
        assert!(claim().is_ok());
        release();
    }
}
