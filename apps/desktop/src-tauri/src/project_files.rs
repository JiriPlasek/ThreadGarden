//! "Open in editor" for a file of a chat on This PC (files in a chat): the
//! system's default app opens it. The path comes from the chat's own folder
//! and stays inside it (symlinks resolved). Only kinds known to be documents
//! open (text and code, images, PDF, office documents without macros, audio
//! and video);
//! anything else, which could run as a program when opened (a script, an
//! executable, a shortcut, a kind nobody listed), is shown in its folder.
use std::path::{Component, Path, PathBuf};

/// How the file is handed to the system.
#[derive(Debug, PartialEq, Eq)]
pub enum Opening {
    /// The default app opens it.
    Open(PathBuf),
    /// Its folder opens with it selected.
    Reveal(PathBuf),
}

/// Extensions whose default app shows the file (none runs it). Kept in step
/// with the UI's `OPENABLE` (src/lib/files/paths.ts), which labels the button.
pub const OPENABLE: &[&str] = &[
    // Text and code (none that a default app runs: no js, jsx, py, sh, ps1, ...;
    // no xml, which Office opens and runs the macros of).
    "txt",
    "md",
    "markdown",
    "mdx",
    "rst",
    "adoc",
    "org",
    "log",
    "csv",
    "tsv",
    "json",
    "jsonc",
    "json5",
    "yaml",
    "yml",
    "toml",
    "ini",
    "cfg",
    "conf",
    "properties",
    "env",
    "xsd",
    "html",
    "htm",
    "css",
    "scss",
    "sass",
    "less",
    "lock",
    "diff",
    "patch",
    "tex",
    "bib",
    "srt",
    "vtt",
    "ts",
    "tsx",
    "mts",
    "cts",
    "vue",
    "svelte",
    "astro",
    "c",
    "h",
    "cc",
    "cpp",
    "cxx",
    "hpp",
    "hh",
    "hxx",
    "rs",
    "go",
    "java",
    "kt",
    "kts",
    "swift",
    "m",
    "mm",
    "cs",
    "fs",
    "dart",
    "scala",
    "clj",
    "cljs",
    "edn",
    "ex",
    "exs",
    "erl",
    "hrl",
    "hs",
    "elm",
    "ml",
    "mli",
    "zig",
    "nim",
    "lua",
    "r",
    "sql",
    "graphql",
    "gql",
    "proto",
    "prisma",
    "tf",
    "tfvars",
    "hcl",
    "gradle",
    "cmake",
    "mk",
    "sol",
    // Images.
    "png",
    "jpg",
    "jpeg",
    "gif",
    "webp",
    "bmp",
    "ico",
    "svg",
    "tif",
    "tiff",
    "avif",
    "heic",
    // PDF and office documents (not the kinds that may carry macros: doc, xls,
    // ppt, the *m ones).
    "pdf",
    "docx",
    "xlsx",
    "pptx",
    "odt",
    "ods",
    "odp",
    "rtf",
    // Audio and video.
    "mp3",
    "wav",
    "ogg",
    "oga",
    "flac",
    "m4a",
    "aac",
    "opus",
    "mp4",
    "m4v",
    "mov",
    "webm",
    "mkv",
    "avi",
];

/// Files without an extension that are documents, by name (lower case).
pub const OPENABLE_NAMES: &[&str] = &[
    "makefile",
    "dockerfile",
    "license",
    "licence",
    "readme",
    "changelog",
    "authors",
    "contributors",
    "notice",
    "copying",
    "gemfile",
    "procfile",
];

/// Settings files named by a dot and a word (`.gitignore`), the word in lower
/// case. Windows reads all of such a name as the extension, so there a dot
/// name opens only when its word is here or in `OPENABLE` (`.env`, not `.cmd`).
pub const OPENABLE_DOTFILES: &[&str] = &[
    "gitignore",
    "gitattributes",
    "gitmodules",
    "gitkeep",
    "mailmap",
    "editorconfig",
    "dockerignore",
    "npmrc",
    "nvmrc",
    "yarnrc",
    "prettierrc",
    "prettierignore",
    "eslintrc",
    "eslintignore",
    "stylelintrc",
    "babelrc",
    "browserslistrc",
    "bashrc",
    "zshrc",
    "profile",
    "bash_profile",
    "vimrc",
    "inputrc",
    "node-version",
    "python-version",
    "ruby-version",
    "tool-versions",
    "clang-format",
    "htaccess",
];

/// Whether the default app only shows this file: a known kind, not executable.
pub fn opens_safely(path: &Path) -> bool {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    known_kind(name, cfg!(windows)) && !executable(path)
}

/// Whether `name` is a kind known to be a document. On Windows it is read as
/// Windows reads it, which decides what runs there.
fn known_kind(name: &str, windows: bool) -> bool {
    let name = name.to_ascii_lowercase();
    if name.is_empty() {
        return false;
    }
    if windows {
        // Windows drops trailing dots and spaces (`a.cmd.` runs as `a.cmd`),
        // and `a.txt:x.cmd` names a stream of `a.txt`: neither is opened.
        if name.ends_with(['.', ' ']) || name.contains(':') {
            return false;
        }
        return match name.rfind('.') {
            // `.gitignore`: all of it is the extension on Windows.
            Some(0) => {
                let word = &name[1..];
                OPENABLE.contains(&word) || OPENABLE_DOTFILES.contains(&word)
            }
            Some(i) => OPENABLE.contains(&&name[i + 1..]),
            // No extension (`LICENSE`): the shell may look for `LICENSE.cmd`
            // and the like beside it, so it's only shown.
            None => false,
        };
    }
    match name.rfind('.') {
        // A dot file (`.gitignore`, `.envrc`) is settings, read by its tools.
        Some(0) => true,
        Some(i) => OPENABLE.contains(&&name[i + 1..]),
        None => OPENABLE_NAMES.contains(&name.as_str()),
    }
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
    Ok(if opens_safely(&target) {
        Opening::Open(target)
    } else {
        Opening::Reveal(target)
    })
}

/// A file or folder `rel` of the chat's folder `cwd` (never the folder
/// itself), for "Reveal in Explorer": its real path, inside the folder. Only
/// shown in its folder, so any kind will do.
pub fn project_item(cwd: &str, rel: &str) -> Result<PathBuf, String> {
    let outside = || "This is outside the chat's folder.".to_string();
    if rel.chars().any(char::is_control) {
        return Err(outside());
    }
    let rel_path = Path::new(rel);
    if rel_path
        .components()
        .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
        || !rel_path
            .components()
            .any(|c| matches!(c, Component::Normal(_)))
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
        .map_err(|_| "This isn't there.".to_string())?;
    if target == root || !target.starts_with(&root) {
        return Err(outside());
    }
    // Plain paths for the shell (no `\\?\` prefix on Windows).
    #[cfg(windows)]
    let target = dunce::simplified(&target).to_path_buf();
    Ok(target)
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

    #[test]
    fn opens_only_what_is_known_to_be_a_document() {
        let dir = project();
        for name in [
            "notes.TXT",
            "page.html",
            "data.json",
            "photo.jpeg",
            "manual.pdf",
            "report.docx",
            "song.mp3",
            "clip.mp4",
            "main.rs",
            ".gitignore",
        ] {
            std::fs::write(dir.path().join(name), "x").unwrap();
            assert!(
                matches!(project_file(&cwd(&dir), name).unwrap(), Opening::Open(_)),
                "{name} should open"
            );
        }
        // Anything else is shown in its folder: unknown kinds, macros, scripts.
        for name in [
            "thing.xyz",
            "budget.xlsm",
            "setup.py",
            "install.ps1",
            "notes",
            "archive.tar.gz",
        ] {
            std::fs::write(dir.path().join(name), "x").unwrap();
            assert!(
                matches!(project_file(&cwd(&dir), name).unwrap(), Opening::Reveal(_)),
                "{name} should be shown in its folder"
            );
        }
    }

    #[test]
    fn on_windows_a_dot_name_is_judged_by_what_follows_the_dot() {
        // Windows takes all of `.cmd` as the extension and runs it.
        for name in [
            ".cmd", ".CMD", ".bat", ".js", ".vbs", ".ps1", ".exe", ".lnk", ".url", ".scf", ".xyz",
            ".envrc",
        ] {
            assert!(!known_kind(name, true), "{name} should not open on Windows");
        }
        for name in [
            ".gitignore",
            ".editorconfig",
            ".env",
            ".prettierrc",
            ".json",
        ] {
            assert!(known_kind(name, true), "{name} should open on Windows");
        }
    }

    #[test]
    fn on_windows_names_it_reads_differently_do_not_open() {
        for name in [
            // Windows drops trailing dots and spaces: these run as `.cmd`.
            "a.cmd.",
            "a.cmd ",
            "a.cmd. .",
            "a.txt.",
            // An alternate data stream.
            "a.txt:evil.cmd",
            "a.cmd:x.txt",
            // Shortcuts and shell commands, in any case.
            "x.lnk",
            "x.URL",
            "x.scf",
            "RUN.CMD",
            "..cmd",
            // No extension: the shell may try LICENSE.cmd beside it.
            "LICENSE",
            "Makefile",
        ] {
            assert!(
                !known_kind(name, true),
                "{name:?} should not open on Windows"
            );
        }
    }

    #[test]
    fn elsewhere_dot_files_and_known_names_open_as_before() {
        for name in [
            ".gitignore",
            ".envrc",
            ".npmignore",
            ".gitconfig",
            ".zprofile",
            ".bash_aliases",
            ".flake8",
            ".pylintrc",
            ".clang-tidy",
            ".cmd",
            "Makefile",
            "LICENSE",
            "a.txt:b.md",
        ] {
            assert!(known_kind(name, false), "{name:?} should open");
        }
        for name in ["a.cmd.", "a.cmd ", "x.lnk", "RUN.CMD", "..cmd", "notes"] {
            assert!(!known_kind(name, false), "{name:?} should not open");
        }
    }

    #[test]
    fn kinds_that_may_carry_macros_or_run_do_not_open() {
        for windows in [true, false] {
            for name in [
                "a.doc", "a.xls", "a.ppt", "a.xml", "a.jsx", "a.docm", "a.xlsm",
            ] {
                assert!(!known_kind(name, windows), "{name} should not open");
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn this_pc_reads_names_as_windows() {
        assert!(!opens_safely(Path::new(".cmd")));
        assert!(!opens_safely(Path::new("LICENSE")));
        assert!(opens_safely(Path::new(".gitignore")));
    }

    #[cfg(not(windows))]
    #[test]
    fn this_pc_opens_dot_files() {
        assert!(opens_safely(Path::new(".envrc")));
        assert!(opens_safely(Path::new("LICENSE")));
        assert!(!opens_safely(Path::new("a.cmd")));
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

    #[test]
    fn reveals_a_file_or_a_folder_of_the_project_but_not_the_folder_itself() {
        let dir = project();
        let root = dir.path().canonicalize().unwrap();
        #[cfg(windows)]
        let root = dunce::simplified(&root).to_path_buf();
        assert_eq!(project_item(&cwd(&dir), "src").unwrap(), root.join("src"));
        assert_eq!(
            project_item(&cwd(&dir), "run.cmd").unwrap(),
            root.join("run.cmd")
        );
        for rel in ["", ".", "../x", "src/../..", "missing.ts", "a\nb"] {
            assert!(
                project_item(&cwd(&dir), rel).is_err(),
                "{rel:?} should be refused"
            );
        }
        assert!(project_item("relative/folder", "src").is_err());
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
