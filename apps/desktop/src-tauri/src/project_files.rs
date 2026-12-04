//! "Open in editor" for a file of a chat on This PC (files in a chat): the
//! system's default app opens it. The path comes from the chat's own folder
//! and stays inside it (symlinks resolved). A file that could run as a program
//! when opened (a script, an executable, a shortcut) is shown in its folder
//! instead: opening it with its default app would run it.
use std::path::{Component, Path, PathBuf};

/// How the file is handed to the system.
#[derive(Debug, PartialEq, Eq)]
pub enum Opening {
    /// The default app opens it.
    Open(PathBuf),
    /// Its folder opens with it selected.
    Reveal(PathBuf),
}

/// Extensions whose default app can run code. Kept in step with the UI's
/// `opensAsProgram` (src/lib/files/paths.ts), which labels the button.
pub const RUNNABLE: &[&str] = &[
    "exe",
    "com",
    "bat",
    "cmd",
    "msi",
    "msc",
    "msp",
    "scr",
    "cpl",
    "pif",
    "lnk",
    "url",
    "reg",
    "inf",
    "ps1",
    "psm1",
    "psd1",
    "vbs",
    "vbe",
    "js",
    "jse",
    "mjs",
    "cjs",
    "wsf",
    "wsh",
    "hta",
    "jar",
    "app",
    "command",
    "tool",
    "sh",
    "bash",
    "zsh",
    "csh",
    "ksh",
    "fish",
    "run",
    "bin",
    "appimage",
    "desktop",
    "py",
    "pyw",
    "rb",
    "pl",
    "php",
    "scpt",
    "applescript",
    "workflow",
    "action",
    "pkg",
    "dmg",
    "deb",
    "rpm",
    "apk",
    "appx",
    "msix",
    "application",
    "gadget",
    "settingcontent-ms",
    "library-ms",
    "scf",
    "xbap",
    "website",
];

/// Whether opening this file with its default app could run it.
pub fn runs_as_program(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if RUNNABLE.contains(&ext.as_str()) {
        return true;
    }
    executable(path)
}

#[cfg(unix)]
fn executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .map(|m| m.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn executable(_path: &Path) -> bool {
    false
}

/// The file `rel` (relative to the chat's folder `cwd`, `/` separators) and how to open it.
pub fn project_file(cwd: &str, rel: &str) -> Result<Opening, String> {
    let outside = || "This file is outside the chat's folder.".to_string();
    if rel.is_empty() || rel.chars().any(char::is_control) {
        return Err(outside());
    }
    let rel_path = Path::new(rel);
    if rel_path
        .components()
        .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
    {
        return Err(outside());
    }
    let root = Path::new(cwd);
    if !root.is_absolute() {
        return Err("This chat has no folder on this PC.".into());
    }
    let root = root
        .canonicalize()
        .map_err(|_| "The chat's folder isn't there.".to_string())?;
    let target = root
        .join(rel_path)
        .canonicalize()
        .map_err(|_| "This file isn't there.".to_string())?;
    if !target.starts_with(&root) {
        return Err(outside());
    }
    if !target.is_file() {
        return Err("This isn't a file.".into());
    }
    // Plain paths for the shell (no `\\?\` prefix on Windows).
    #[cfg(windows)]
    let target = dunce::simplified(&target).to_path_buf();
    Ok(if runs_as_program(&target) {
        Opening::Reveal(target)
    } else {
        Opening::Open(target)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/a.ts"), "export {}").unwrap();
        std::fs::write(dir.path().join("README.md"), "# hi").unwrap();
        std::fs::write(dir.path().join("run.cmd"), "echo unsafe").unwrap();
        std::fs::write(dir.path().join("tool.js"), "1").unwrap();
        dir
    }

    fn cwd(dir: &tempfile::TempDir) -> String {
        dir.path().to_str().unwrap().to_string()
    }

    #[test]
    fn opens_files_of_the_project() {
        let dir = project();
        let root = dir.path().canonicalize().unwrap();
        #[cfg(windows)]
        let root = dunce::simplified(&root).to_path_buf();
        assert_eq!(
            project_file(&cwd(&dir), "src/a.ts").unwrap(),
            Opening::Open(root.join("src").join("a.ts"))
        );
        assert_eq!(
            project_file(&cwd(&dir), "README.md").unwrap(),
            Opening::Open(root.join("README.md"))
        );
    }

    #[test]
    fn shows_programs_and_scripts_in_their_folder() {
        let dir = project();
        assert!(matches!(
            project_file(&cwd(&dir), "run.cmd").unwrap(),
            Opening::Reveal(_)
        ));
        // Windows runs .js files with the script host.
        assert!(matches!(
            project_file(&cwd(&dir), "tool.js").unwrap(),
            Opening::Reveal(_)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn shows_an_executable_without_extension_in_its_folder() {
        use std::os::unix::fs::PermissionsExt;
        let dir = project();
        let path = dir.path().join("deploy");
        std::fs::write(&path, "#!/bin/sh").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(matches!(
            project_file(&cwd(&dir), "deploy").unwrap(),
            Opening::Reveal(_)
        ));
    }

    #[test]
    fn refuses_what_is_not_a_file_of_the_project() {
        let dir = project();
        let cwd = cwd(&dir);
        for rel in [
            "",
            "../x",
            "src/../../x",
            "/etc/passwd",
            "src",
            "missing.ts",
            "a\nb",
        ] {
            assert!(
                project_file(&cwd, rel).is_err(),
                "{rel:?} should be refused"
            );
        }
        assert!(project_file("relative/folder", "a.ts").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_link_that_leads_outside() {
        let dir = project();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.txt"), "s").unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("secret.txt"),
            dir.path().join("link.txt"),
        )
        .unwrap();
        assert_eq!(
            project_file(&cwd(&dir), "link.txt"),
            Err("This file is outside the chat's folder.".to_string())
        );
    }
}
