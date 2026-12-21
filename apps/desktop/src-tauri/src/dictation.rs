//! Local dictation, on the desktop and the phone. Only the shell selects the executable and model.
//! Pipe audio directly to whisper.cpp so recordings never need a temporary file.
use base64::Engine as _;
use serde::Serialize;
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tauri::Manager;

// The default model, pinned to a Hugging Face commit of ggerganov/whisper.cpp so the
// download never changes underneath us. Size and hash were taken from that exact file.
pub const MODEL_FILE: &str = "ggml-base-q5_1.bin";
pub const MODEL_BYTES: u64 = 59_707_625;
pub const MODEL_SHA256: &str = "422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898";
pub const MODEL_URL: &str = "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base-q5_1.bin";

const ENGINE_FILE: &str = if cfg!(windows) {
    "whisper-cli.exe"
} else {
    "whisper-cli"
};

/// Where the engine and the downloaded model live.
pub struct Locations {
    /// The app's bundled resources. `None` in dev builds, which carry no bundle.
    /// On Android its native library folder, the only one an app may execute a file from.
    pub resource_dir: Option<PathBuf>,
    pub models_dir: PathBuf,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum Status {
    Ready,
    NeedsModel { bytes: u64 },
    Unavailable { message: String },
}

pub fn locations(app: &tauri::AppHandle) -> Result<Locations, String> {
    #[cfg(target_os = "android")]
    let resource_dir = Some(crate::android::shell::native_library_dir()?);
    #[cfg(not(target_os = "android"))]
    let resource_dir = if cfg!(debug_assertions) {
        None
    } else {
        let dir = app.path().resource_dir().map_err(|e| e.to_string())?;
        Some(dunce::simplified(&dir).to_path_buf())
    };
    let models_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("models");
    Ok(Locations {
        resource_dir,
        models_dir,
    })
}

/// The engine in the app's own folder. Android unpacks only `lib*.so` files, so it has such a
/// name there (scripts/fetch-whisper-sidecar.mjs).
fn bundled_engine(dir: &Path, android: bool) -> PathBuf {
    if android {
        dir.join("libwhisper_cli.so")
    } else {
        dir.join("whisper").join(ENGINE_FILE)
    }
}

fn find_engine(
    env_cli: Option<OsString>,
    resource_dir: Option<&Path>,
    path_var: Option<OsString>,
) -> Option<PathBuf> {
    let usable = |file: &PathBuf| file.is_absolute() && file.is_file();
    if let Some(file) = env_cli.map(PathBuf::from).filter(usable) {
        return Some(file);
    }
    if let Some(file) = resource_dir
        .map(|dir| bundled_engine(dir, cfg!(target_os = "android")))
        .filter(usable)
    {
        return Some(file);
    }
    std::env::split_paths(&path_var?)
        .map(|dir| dir.join(ENGINE_FILE))
        .find(usable)
}

/// The downloaded model, if it is there in full.
pub fn downloaded_model(models_dir: &Path) -> Option<PathBuf> {
    let file = models_dir.join(MODEL_FILE);
    std::fs::metadata(&file)
        .ok()
        .filter(|meta| meta.is_file() && meta.len() == MODEL_BYTES)
        .map(|_| file)
}

fn find_model(env_model: Option<OsString>, models_dir: &Path) -> Option<PathBuf> {
    if let Some(file) = env_model.map(PathBuf::from).filter(|f| f.is_file()) {
        return Some(file);
    }
    downloaded_model(models_dir)
}

fn status_for(engine: Option<PathBuf>, model: Option<PathBuf>, release: bool) -> Status {
    if engine.is_none() {
        let message = if release {
            "Dictation isn't included in this build."
        } else {
            "Install whisper-cli on PATH or set THREADGARDEN_WHISPER_CLI and restart Threadgarden."
        };
        return Status::Unavailable {
            message: message.into(),
        };
    }
    if model.is_none() {
        return Status::NeedsModel { bytes: MODEL_BYTES };
    }
    Status::Ready
}

fn lookup(loc: &Locations) -> (Option<PathBuf>, Option<PathBuf>) {
    let engine = find_engine(
        std::env::var_os("THREADGARDEN_WHISPER_CLI"),
        loc.resource_dir.as_deref(),
        std::env::var_os("PATH"),
    );
    let model = find_model(
        std::env::var_os("THREADGARDEN_WHISPER_MODEL"),
        &loc.models_dir,
    );
    (engine, model)
}

pub fn status(loc: &Locations) -> Status {
    let (engine, model) = lookup(loc);
    // Every phone build carries the engine: there is no PATH to put one on.
    let bundled = !cfg!(debug_assertions) || cfg!(target_os = "android");
    status_for(engine, model, bundled)
}

/// The spoken language whisper.cpp is told: a code it knows (`cs`, `haw`), or `auto` to detect it.
/// Only the shape is checked here; whisper.cpp refuses a code it doesn't know.
pub fn language(code: Option<&str>) -> Result<&str, String> {
    match code {
        None => Ok("auto"),
        Some(code)
            if code == "auto"
                || ((2..=3).contains(&code.len())
                    && code.bytes().all(|b| b.is_ascii_lowercase())) =>
        {
            Ok(code)
        }
        Some(_) => Err("Unknown dictation language.".into()),
    }
}

/// The recording in a `transcribe_audio` call: the raw body, or base64 in `audio` on Android,
/// where Tauri can't read a request's body and sends every call as JSON.
pub fn audio(body: &tauri::ipc::InvokeBody) -> Result<Vec<u8>, String> {
    let pcm = match body {
        tauri::ipc::InvokeBody::Raw(pcm) => Some(pcm.clone()),
        tauri::ipc::InvokeBody::Json(json) => json
            .get("audio")
            .and_then(|audio| audio.as_str())
            .and_then(|audio| base64::engine::general_purpose::STANDARD.decode(audio).ok()),
    };
    pcm.ok_or_else(|| "Expected microphone audio".into())
}

fn command(engine: PathBuf, model: PathBuf, language: &str) -> Command {
    let mut cmd = Command::new(engine);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    // Reading stdin (the final `-`), whisper.cpp prints no transcript of its own: it only
    // writes the formats asked for, so ask for plain text and send it to stdout (`-of -`).
    // scripts/fetch-whisper-sidecar.mjs --smoke runs the bundled engine with these flags.
    cmd.arg("-m")
        .arg(model)
        .args(["-l", language, "-nt", "-np", "-otxt", "-of", "-", "-"]);
    cmd
}

// Mono, 16 kHz, signed 16-bit little-endian PCM. Allow one extra second for timer jitter.
fn header(bytes: usize) -> Result<Vec<u8>, String> {
    if !(3200..=121 * 32000).contains(&bytes) || !bytes.is_multiple_of(2) {
        return Err("Invalid recording length. Speak for up to two minutes.".into());
    }
    let size = bytes as u32;
    let mut wav = b"RIFF".to_vec();
    wav.extend((36 + size).to_le_bytes());
    wav.extend(b"WAVEfmt ");
    wav.extend(16u32.to_le_bytes());
    wav.extend(1u16.to_le_bytes());
    wav.extend(1u16.to_le_bytes());
    wav.extend(16000u32.to_le_bytes());
    wav.extend(32000u32.to_le_bytes());
    wav.extend(2u16.to_le_bytes());
    wav.extend(16u16.to_le_bytes());
    wav.extend(b"data");
    wav.extend(size.to_le_bytes());
    Ok(wav)
}

pub fn transcribe(loc: &Locations, pcm: Vec<u8>, language: &str) -> Result<String, String> {
    let wav = header(pcm.len())?;
    let (engine, model) = lookup(loc);
    let (Some(engine), Some(model)) = (engine, model) else {
        return Err(match status(loc) {
            Status::Unavailable { message } => message,
            _ => "Download the dictation model first.".into(),
        });
    };
    let mut child = command(engine, model, language)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "Could not start whisper-cli. Check its executable permissions.")?;
    let mut pipe = child.stdin.take().unwrap();
    let written = pipe.write_all(&wav).and_then(|_| pipe.write_all(&pcm));
    drop(pipe);
    let output = child.wait_with_output().map_err(|e| e.to_string())?;
    if written.is_err() || !output.status.success() {
        return Err("Whisper failed. Check the model and whisper-cli installation.".into());
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" "))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;

    const ENGINE: &str = if cfg!(windows) {
        "whisper-cli.exe"
    } else {
        "whisper-cli"
    };

    fn touch(path: &Path) -> PathBuf {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        File::create(path).unwrap();
        path.to_path_buf()
    }

    fn sized(path: &Path, len: u64) -> PathBuf {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        File::create(path).unwrap().set_len(len).unwrap();
        path.to_path_buf()
    }

    fn path_of(dir: &Path) -> Option<OsString> {
        Some(std::env::join_paths([dir]).unwrap())
    }

    #[test]
    fn env_cli_overrides_bundle() {
        let t = tempfile::tempdir().unwrap();
        let env = touch(&t.path().join("custom").join("mine"));
        touch(&t.path().join("res").join("whisper").join(ENGINE));
        let found = find_engine(Some(env.clone().into()), Some(&t.path().join("res")), None);
        assert_eq!(found, Some(env));
    }

    #[test]
    fn bundled_engine_beats_path() {
        let t = tempfile::tempdir().unwrap();
        let bundled = touch(&t.path().join("res").join("whisper").join(ENGINE));
        touch(&t.path().join("bin").join(ENGINE));
        let found = find_engine(
            None,
            Some(&t.path().join("res")),
            path_of(&t.path().join("bin")),
        );
        assert_eq!(found, Some(bundled));
    }

    #[test]
    fn android_engine_has_a_library_name() {
        let dir = Path::new("lib");
        assert_eq!(bundled_engine(dir, true), dir.join("libwhisper_cli.so"));
        assert_eq!(bundled_engine(dir, false), dir.join("whisper").join(ENGINE));
    }

    #[test]
    fn audio_comes_raw_or_as_base64() {
        use tauri::ipc::InvokeBody;
        let json = |v: serde_json::Value| audio(&InvokeBody::Json(v));
        assert_eq!(audio(&InvokeBody::Raw(vec![1, 2])), Ok(vec![1, 2]));
        assert_eq!(
            json(serde_json::json!({"audio": "AAH/"})),
            Ok(vec![0, 1, 255])
        );
        assert!(json(serde_json::json!({"audio": "not base64!"})).is_err());
        assert!(json(serde_json::json!({"audio": [0, 1]})).is_err());
        assert!(json(serde_json::json!({})).is_err());
    }

    #[test]
    fn path_engine_when_nothing_bundled() {
        let t = tempfile::tempdir().unwrap();
        let on_path = touch(&t.path().join("bin").join(ENGINE));
        let found = find_engine(None, None, path_of(&t.path().join("bin")));
        assert_eq!(found, Some(on_path));
    }

    #[test]
    fn no_engine_anywhere_is_none() {
        let t = tempfile::tempdir().unwrap();
        let missing = t.path().join("nothing");
        assert_eq!(find_engine(Some(missing.into()), None, None), None);
        assert_eq!(
            find_engine(None, Some(t.path()), path_of(&t.path().join("bin"))),
            None
        );
    }

    #[test]
    fn env_model_overrides_default() {
        let t = tempfile::tempdir().unwrap();
        let env = touch(&t.path().join("mine.bin"));
        sized(&t.path().join("models").join(MODEL_FILE), MODEL_BYTES);
        let found = find_model(Some(env.clone().into()), &t.path().join("models"));
        assert_eq!(found, Some(env));
    }

    #[test]
    fn default_model_found_when_full_size() {
        let t = tempfile::tempdir().unwrap();
        let model = sized(&t.path().join(MODEL_FILE), MODEL_BYTES);
        assert_eq!(find_model(None, t.path()), Some(model));
    }

    #[test]
    fn downloaded_model_requires_full_size() {
        let t = tempfile::tempdir().unwrap();
        assert_eq!(downloaded_model(t.path()), None);
        sized(&t.path().join(MODEL_FILE), MODEL_BYTES - 1);
        assert_eq!(downloaded_model(t.path()), None);
        let model = sized(&t.path().join(MODEL_FILE), MODEL_BYTES);
        assert_eq!(downloaded_model(t.path()), Some(model));
    }

    #[test]
    fn model_with_wrong_size_needs_download() {
        let t = tempfile::tempdir().unwrap();
        sized(&t.path().join(MODEL_FILE), MODEL_BYTES - 1);
        let model = find_model(None, t.path());
        assert_eq!(model, None);
        assert_eq!(
            status_for(Some(PathBuf::from("engine")), model, true),
            Status::NeedsModel { bytes: MODEL_BYTES }
        );
    }

    #[test]
    fn status_ready_when_both_found() {
        let found = Some(PathBuf::from("x"));
        assert_eq!(status_for(found.clone(), found, true), Status::Ready);
    }

    #[test]
    fn status_unavailable_without_engine() {
        // Engine presence wins, even with the model missing too.
        assert_eq!(
            status_for(None, None, true),
            Status::Unavailable {
                message: "Dictation isn't included in this build.".into()
            }
        );
        let Status::Unavailable { message } = status_for(None, Some("m".into()), false) else {
            panic!("expected unavailable");
        };
        assert!(message.contains("THREADGARDEN_WHISPER_CLI"));
    }

    #[test]
    fn status_json_shape() {
        let needs = serde_json::to_value(Status::NeedsModel { bytes: 7 }).unwrap();
        assert_eq!(
            needs,
            serde_json::json!({"state": "needs-model", "bytes": 7})
        );
        let ready = serde_json::to_value(Status::Ready).unwrap();
        assert_eq!(ready, serde_json::json!({"state": "ready"}));
    }

    #[test]
    fn wav_sizes_and_limits() {
        let wav = header(32000).unwrap();
        assert_eq!(wav.len(), 44);
        assert_eq!(&wav[4..8], &32036u32.to_le_bytes());
        assert_eq!(&wav[24..28], &16000u32.to_le_bytes());
        assert_eq!(&wav[40..], &32000u32.to_le_bytes());
        assert!(header(0).is_err());
        assert!(header(32001).is_err());
        assert!(header(122 * 32000).is_err());
    }

    #[test]
    fn reads_stdin_and_writes_text_to_stdout() {
        let cmd = command("whisper-cli".into(), "model.bin".into(), "cs");
        let args: Vec<_> = cmd.get_args().map(|a| a.to_str().unwrap()).collect();
        assert_eq!(
            args,
            [
                "-m",
                "model.bin",
                "-l",
                "cs",
                "-nt",
                "-np",
                "-otxt",
                "-of",
                "-",
                "-"
            ]
        );
    }

    #[test]
    fn language_codes() {
        assert_eq!(language(None), Ok("auto"));
        assert_eq!(language(Some("auto")), Ok("auto"));
        assert_eq!(language(Some("cs")), Ok("cs"));
        assert_eq!(language(Some("haw")), Ok("haw"));
        for bad in ["", "-h", "CS", "czech", "c s", "e"] {
            assert!(language(Some(bad)).is_err(), "{bad:?}");
        }
    }
}
