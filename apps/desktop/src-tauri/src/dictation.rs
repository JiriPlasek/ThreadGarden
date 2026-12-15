//! Local dictation. Only the desktop process selects the executable and model.
//! Pipe audio directly to whisper.cpp so recordings never need a temporary file.
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};

fn command() -> Result<Command, String> {
    let model = std::env::var_os("THREADGARDEN_WHISPER_MODEL")
        .map(PathBuf::from)
        .filter(|path| path.is_file())
        .ok_or(
            "Set THREADGARDEN_WHISPER_MODEL to a whisper.cpp model file and restart Threadgarden.",
        )?;
    let executable = std::env::var_os("THREADGARDEN_WHISPER_CLI")
        .map(PathBuf::from)
        .or_else(|| {
            let path = std::env::var_os("PATH")?;
            std::env::split_paths(&path)
                .filter(|dir| dir.is_absolute())
                .map(|dir| {
                    dir.join(if cfg!(windows) {
                        "whisper-cli.exe"
                    } else {
                        "whisper-cli"
                    })
                })
                .find(|file| file.is_file())
        })
        .filter(|file| file.is_absolute() && file.is_file())
        .ok_or(
            "Install whisper-cli on PATH or set THREADGARDEN_WHISPER_CLI and restart Threadgarden.",
        )?;
    let mut cmd = Command::new(executable);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    cmd.arg("-m")
        .arg(model)
        .args(["-l", "auto", "-nt", "-np", "-"]);
    Ok(cmd)
}

pub fn check() -> Result<(), String> {
    command().map(|_| ())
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

pub fn transcribe(pcm: Vec<u8>) -> Result<String, String> {
    let wav = header(pcm.len())?;
    let mut child = command()?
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
}
