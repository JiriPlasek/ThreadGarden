# Dictation that works out of the box

Design, 2026-12-17. Draft until the owner approves it.

## Intent

Dictation (the microphone in the composer, `faae8d4c`) only works after the
user installs whisper.cpp, downloads a model, sets `THREADGARDEN_WHISPER_CLI`
and `THREADGARDEN_WHISPER_MODEL`, and relaunches the app from the tray. Without
that, the first click shows "Set THREADGARDEN_WHISPER_MODEL to a whisper.cpp
model file and restart Threadgarden." The owner hit exactly this. Dictation
should just work for any user of a release build on Windows, macOS and Linux:
click the microphone, agree to a one-time download, speak.

## Goals

- A release build carries its own speech engine. Nobody installs anything.
- The speech model arrives on first use, after the user agrees, with
  progress, and is never asked for again.
- No terminal, environment variable or restart is ever needed.

## Non-goals (for now)

- A Settings section, a model picker, or a way to delete the model from the UI.
- A bigger model for better Czech or other non-English languages. Revisit if
  `base` proves too weak in practice.
- GPU acceleration on Windows and Linux (CUDA, Vulkan).
- Dictation on the phone.
- Working offline on the very first use.

## Anti-goals

- The user needing a terminal, PATH or environment variable to get dictation.
- The installer and every self-update growing by the size of the model.
- Audio leaving the machine. The model download is the only network call, and
  it carries no audio.
- The app downloading and running executables at runtime.

## Approaches

Model delivery (owner picked A):

- **A. Download on first click (chosen).** It keeps installers and updates
  small. The cost is one wait, and the first use needs internet.
- B. Ship the model in the installer. It works offline from the first click,
  but adds about 60 MB to every download and self-update, for every user.

Engine delivery (owner picked 1):

1. **Bundle `whisper-cli` with the app (chosen).** This is close to the
   pattern `threadgarden-node` already uses. `dictation.rs` keeps piping WAV
   to a child process, so a whisper crash can't take down the shell.
   - CPU coverage (owner picked "every CPU"): ship ggml's per-generation CPU
     backends beside the executable, as a resource folder. The alternative,
     one AVX2-only executable, is simpler but crashes on pre-2013 PCs and on
     budget Celeron/Pentium Silver laptops sold until about 2020.
2. Compile whisper.cpp into the shell (`whisper-rs`). There is no extra binary,
   but every dev machine and CI job would need CMake and libclang just to build
   the app, Android would need it excluded, and a crash would kill the shell.
3. Download the engine on first use. This saves a few MB per installer, but the
   app would have to fetch and run executables at runtime (signing,
   verification, macOS quarantine). Rejected by the anti-goal above.

## Design

### Engine, bundled as a resource folder

The owner chose: **every 64-bit CPU works, each at its best speed**. A single
static executable is locked to one instruction set at build time (an AVX2 build
crashes on pre-2013 PCs and budget Celeron/Pentium Silver laptops). So the
engine ships as a small folder: `whisper-cli` plus ggml's CPU backends as
dynamically loaded libraries, one per CPU generation
(`GGML_BACKEND_DL=ON`, `GGML_CPU_ALL_VARIANTS=ON`). At startup ggml loads the
best one the processor supports from the executable's own folder.

- New `scripts/fetch-whisper-sidecar.mjs`, modelled on
  `scripts/fetch-node-sidecar.mjs` (same CLI: `--target <triple>`, defaults to
  the host; a `.sha256`-style stamp recording the tag, target and flags, so
  re-runs and CI cache hits do nothing).
- It downloads the source tarball of a **pinned whisper.cpp release tag** and
  checks it against a pinned SHA-256. It builds with CMake and copies
  `whisper-cli[.exe]` and the libraries it loads into
  `apps/desktop/src-tauri/binaries/whisper/`. Each CI job builds only its own
  target, so the folder name needs no triple; the stamp records the target.
- Build from source on all three release targets, Windows included, with one
  recipe. *My call:* one recipe everywhere is simpler to keep right than
  repackaging the official Windows zip.
- Flags (builder to confirm against the pinned tag): `GGML_NATIVE=OFF`
  (never tune for the CI runner's CPU), backend DL with all CPU variants on
  x86_64, no OpenMP (avoids a `libgomp` runtime dependency on Linux), libwhisper
  itself linked statically into `whisper-cli`. On macOS arm64: Metal with the
  embedded shader library, and the same folder layout for uniformity (*my
  call*). Linux builds on `ubuntu-22.04`, matching the app's glibc floor. On
  Linux and macOS the executable must find its libraries beside it (rpath
  `$ORIGIN` / `@loader_path`). Verify with `ldd` / `otool -L` in the script.
- `tauri.bundle.conf.json` `resources`: `"binaries/whisper/": "whisper/"`.
  It is **not** an `externalBin`: that holds one file per binary, and this
  is a folder.
- `apps/desktop/src-tauri/windows/hooks.nsh`: also register
  `$INSTDIR\whisper\whisper-cli.exe` with the Restart Manager, so a
  transcription running during a manual install is ended, not left locking
  the folder. Transcriptions are short, so this is a rare edge.
- Both `.github/workflows/release.yml` and the `bundle` job in
  `.github/workflows/ci.yml` (which builds bundles on `main`) run the script
  next to the Node sidecar steps. Today both cache the whole `binaries/`
  directory under the Node script's hash. Give the whisper folder its own cache
  path and key (target + whisper script hash) so neither cache invalidates or
  overwrites the other. Runners already have CMake and a C++ toolchain. The
  CONTRIBUTING.md steps for building installers by hand fetch it too.
- CONTRIBUTING.md: list the new script beside the Node one.
- A CI smoke step after the build: run `whisper-cli --help` (or transcribe a
  tiny bundled WAV with a tiny test model, if cheap) from the output folder.
  That catches a missing library before it reaches an installer.

### Finding the engine and the model (`dictation.rs`)

Engine, first match wins:

1. `THREADGARDEN_WHISPER_CLI` (power-user override, unchanged).
2. The bundled `<resource dir>/whisper/whisper-cli[.exe]`, path simplified
   with `dunce` as `service::release_target` does for the service script.
3. `whisper-cli` on PATH (dev builds, which carry no bundle, as today).

Model, first match wins:

1. `THREADGARDEN_WHISPER_MODEL` (override, unchanged).
2. `<app local data dir>/models/ggml-base-q5_1.bin`, if present and complete.
   *My call:* Tauri's `app_local_data_dir()` (`%LOCALAPPDATA%\<identifier>` on
   Windows), as `chatgpt.rs` already uses. It is not the shared, roaming
   `%APPDATA%\threadgarden` from `discovery::resolve_data_dirs`, so a 57 MB file
   never syncs with a roaming profile, and Tauri's uninstaller "delete app
   data" option removes it. Moving it later would force everyone to download
   it again, so this location is permanent.

`check_dictation` returns a status, not just ok/error:

- `ready`
- `needs-model` with the download size in bytes
- `unavailable` with a message. In a release build that should never happen,
  so the message reads "Dictation isn't included in this build." In a dev build
  it keeps today's PATH / env var hint.

### Model download

- Model: `ggml-base-q5_1.bin` (about 57 MB, multilingual, MIT), from the
  `ggerganov/whisper.cpp` Hugging Face repo, at a **pinned revision URL**
  (`/resolve/<commit>/…`) with a pinned SHA-256 in `dictation.rs`.
- A new command, `download_dictation_model`, streams the file to
  `models/ggml-base-q5_1.bin.part`, reports progress over a Tauri `Channel`,
  verifies the SHA-256, then renames it into place. A bad hash deletes the
  part file and returns an error. The HTTP client is `reqwest` with rustls,
  already in the dependency tree through `tauri-plugin-updater`.
- Cancel: the UI can cancel; the part file is removed. A retry starts over
  (no HTTP range resume; 57 MB doesn't justify it).
- Only one download at a time, owned by the Rust side, with its own cancel
  command. It is **not** tied to a pane's lifetime. *My call:* switching tabs,
  scrolling the pane away, hiding the window or the composer becoming
  disabled do not cancel it; only **×** / **Esc** do. Otherwise one tab
  switch on a slow connection would throw the download away, since there is no
  resume. Progress is module-level state in the UI, so every pane, including
  one that remounts, shows the same progress, and **×** in any of them cancels.
  The recording session itself keeps today's cancel rules.
- No audio and no identifying data go with the request.

### First-use flow in the composer (`Dictation.svelte`)

Clicking the microphone when `check` says `needs-model` shows, in the status
area beside the microphone:

```
[mic]  Dictation needs a speech model (57 MB), downloaded once.  [Download]  [×]
```

On **Download**:

```
[mic]  Downloading speech model… 23 / 57 MB                       [×]
```

When it finishes, recording starts right away ("Starting microphone…") in the
pane that asked, so the one click the user meant still leads to dictation,
**but only if that pane is still visible and the window is not hidden**.
Otherwise the microphone stays off (no recording the user can't see), and the
pane shows "Speech model ready. Click the microphone to dictate." **×** or **Esc** cancels at
either step. On failure: "Could not download the speech model. Check your
connection and try again." Once the model exists, the prompt never appears
again.

### Docs

- README "Dictate a message on desktop": drop the whisper.cpp setup steps.
  Say that the first use downloads a 57 MB speech model and that everything
  runs locally afterwards. Keep the two environment variables in one line as
  an optional override.
- docs/architecture.md: the bundled whisper folder and the model location.
- Third-party notices: add whisper.cpp and the model (both MIT) wherever the
  project lists bundled third-party software, if it does.

### Tests

- Rust unit tests: engine and model lookup order, including overrides; the
  status `check` returns; hash verification rejecting a corrupt download
  (local test server or a file-based stub, never the real Hugging Face).
- `apps/desktop/tests/interaction/dictation.test.ts`: the consent prompt,
  progress, cancel, failure message, and recording starting after the download.
- A manual check on each release platform from a real installer: a fresh
  profile, click the mic, download, dictate a sentence.

## Open risks (verify on real installers)

- **Executable bit on resources.** Check that `whisper/whisper-cli` stays
  executable after bundling on macOS (`.app`) and in all three Linux formats
  (`.AppImage`, `.deb`, `.rpm`). Tauri copies resources, and a lost mode bit
  can't be fixed at runtime in a root-owned `/usr/lib/...`. If it is lost, the
  fallback is a packaging step that restores the bit, not a runtime `chmod`.
- **Backend loading from the resource folder.** Confirm that ggml finds its
  CPU variant libraries beside `whisper-cli` in each installed layout, not
  only in the build folder.

## Left to the builder

- The whisper.cpp tag, its tarball hash, the Hugging Face revision and the
  model hash.
- Exact CMake flags per platform, within the constraints above.
- Where the download progress state lives (module-level, like the shared
  `active` controller in `Dictation.svelte`, is fine).
- The exact wording of the messages, in the style above.
