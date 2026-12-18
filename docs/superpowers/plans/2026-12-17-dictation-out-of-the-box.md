# Dictation Out of the Box Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Release builds dictate with no setup: a bundled whisper.cpp engine (all x86-64 CPU variants) plus a 57 MB model downloaded on first click after consent.

**Architecture:** The desktop shell finds the engine (env override → bundled resource folder → PATH) and the model (env override → app local data dir), and reports a status to the composer. A Rust command downloads, verifies and installs the model with progress over a Tauri `Channel`. A Node script builds whisper.cpp from a pinned tag with CMake into `src-tauri/binaries/whisper/`, which Tauri bundles as a resource folder.

**Tech Stack:** Rust (Tauri 2, reqwest, sha2, tokio), Svelte 5 runes, Vitest + Testing Library, Node build script, CMake, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-17-dictation-out-of-the-box-design.md`

## Global Constraints

- Work on branch `feat/dictation-out-of-the-box` from `origin/main`, in worktree `C:/github/personal/tg-dictation`. Copy the spec there and commit it in Task 1.
- Model: `ggml-base-q5_1.bin`, from `https://huggingface.co/ggerganov/whisper.cpp/resolve/<pinned commit>/ggml-base-q5_1.bin`, SHA-256 and byte size pinned as constants.
- Model location: `app.path().app_local_data_dir()?/models/ggml-base-q5_1.bin`. Never the roaming `discovery` data dir. This path is permanent.
- Engine: `<resource dir>/whisper/whisper-cli[.exe]`, built with `GGML_NATIVE=OFF`, `GGML_BACKEND_DL=ON`, `GGML_CPU_ALL_VARIANTS=ON` (x86_64), `GGML_OPENMP=OFF`, libwhisper static, Metal with embedded library on macOS arm64. Linux builds on `ubuntu-22.04`.
- The env vars `THREADGARDEN_WHISPER_CLI` / `THREADGARDEN_WHISPER_MODEL` stay as overrides and take precedence.
- No audio or identifying data leaves the machine. The only network call is the model GET.
- The app never downloads or runs executables at runtime.
- Copy is exact: "Dictation needs a speech model (57 MB), downloaded once.", "Downloading speech model… {received} / {total} MB", "Speech model ready. Click the microphone to dictate.", "Could not download the speech model. Check your connection and try again.", "The speech model is still downloading.", "Dictation isn't included in this build." (The "57 MB" is derived from the pinned byte size, rounded.)
- Desktop only (`#[cfg(desktop)]`). Nothing changes on Android.
- No AI attribution in commits.

## Review Focus

1. **A corrupt or truncated model on disk** (power cut mid-rename, a user poking the folder): `check` must report `needs-model`, not `ready`, so whisper never runs on a bad file. Pinned by `model_with_wrong_size_needs_download` (Task 1).
2. **The connection drops mid-download or the server returns non-200**: no `.part` is left behind, no file at the final path, and the UI shows the failure copy and allows retry. Pinned by `server_error_leaves_nothing` (Task 2) and `download failure shows retry copy` (Task 3).
3. **Two panes click the mic at once while the model is missing**: one download, both see progress, and **×** in either cancels. Pinned by `second_download_while_running_is_refused` (Task 2) and `a second pane joins the running download` (Task 3).
4. **The window hides while downloading**: the download continues, and the mic does not start when it finishes. Pinned by `hidden window: download finishes without recording` (Task 3).
5. **The bundled engine can't load its CPU backend in the installed layout** (missing lib, lost exec bit): the build smoke and the manual installer check catch it before release. Pinned by the `--smoke` transcription (Task 4) and the installed-app check (Task 5).

---

### Task 1: Engine and model lookup, with a status

**Files:**
- Modify: `apps/desktop/src-tauri/src/dictation.rs`
- Modify: `apps/desktop/src-tauri/src/lib.rs:206-220` (the `check_dictation` and `transcribe_audio` commands)
- Add: `docs/superpowers/specs/2026-12-17-dictation-out-of-the-box-design.md` and this plan (copied from the main checkout)

**Interfaces:**
- Produces (in `dictation.rs`):
  - `pub const MODEL_FILE: &str = "ggml-base-q5_1.bin";` `pub const MODEL_BYTES: u64;` `pub const MODEL_SHA256: &str;` `pub const MODEL_URL: &str;`
  - `pub struct Locations { pub resource_dir: Option<PathBuf>, pub models_dir: PathBuf }`
  - `pub fn locations(app: &tauri::AppHandle) -> Result<Locations, String>`. In release, `resource_dir` comes from `app.path().resource_dir()` simplified with `dunce`. In debug builds it is `None`. `models_dir` is `app_local_data_dir()/models`.
  - `fn find_engine(env_cli: Option<OsString>, resource_dir: Option<&Path>, path_var: Option<OsString>) -> Option<PathBuf>`
  - `fn find_model(env_model: Option<OsString>, models_dir: &Path) -> Option<PathBuf>`. The default file counts only if its length equals `MODEL_BYTES`.
  - `#[derive(Serialize)] #[serde(tag = "state", rename_all = "kebab-case")] pub enum Status { Ready, NeedsModel { bytes: u64 }, Unavailable { message: String } }`
  - `pub fn status(loc: &Locations) -> Status` and `pub fn transcribe(loc: &Locations, pcm: Vec<u8>) -> Result<String, String>`
- Commands: `check_dictation(app) -> Result<dictation::Status, String>`, `transcribe_audio(app, request)`.

- [ ] **Step 1: Set up the worktree.** `git worktree add C:/github/personal/tg-dictation -b feat/dictation-out-of-the-box origin/main`. Copy the spec and plan in. Install the deps per memory `agent-env-no-links`. Expected: `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml dictation` passes on the untouched code.

- [ ] **Step 2: Write the failing tests** in `dictation.rs`'s `mod tests`, using `tempfile` dirs and fake files:

```rust
#[test] fn env_cli_overrides_bundle()          // env path to an existing file wins over a bundled one
#[test] fn bundled_engine_beats_path()          // resource_dir/whisper/whisper-cli(.exe) chosen over PATH copy
#[test] fn path_engine_when_nothing_bundled()   // resource_dir None → PATH dir containing whisper-cli(.exe)
#[test] fn no_engine_anywhere_is_none()
#[test] fn env_model_overrides_default()
#[test] fn default_model_found_when_full_size()  // file len == MODEL_BYTES (use File::set_len)
#[test] fn model_with_wrong_size_needs_download()// len MODEL_BYTES-1 → find_model None → status NeedsModel{bytes: MODEL_BYTES}
#[test] fn status_ready_when_both_found()
#[test] fn status_unavailable_without_engine()   // message == "Dictation isn't included in this build." when !cfg!(debug_assertions),
                                                 // else contains "THREADGARDEN_WHISPER_CLI"
#[test] fn status_json_shape()                   // serde_json: {"state":"needs-model","bytes":N}, {"state":"ready"}
```

Engine presence wins: with no engine, `status` is `Unavailable` even if the model is missing. Keep the existing `wav_sizes_and_limits` test.

- [ ] **Step 3: Run to verify failure.** `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml dictation`. Expected: compile errors for the missing `find_engine` / `Status`.

- [ ] **Step 4: Implement.** Refactor `command()` into `find_engine` + `find_model` + `fn command(engine, model) -> Command` (the same args and `CREATE_NO_WINDOW`). Pin the four model constants now: read the commit id of `ggerganov/whisper.cpp` on Hugging Face, download `ggml-base-q5_1.bin` once, and record its `sha256sum` and byte size. Update both commands in `lib.rs` to take `app: AppHandle` and call `dictation::locations(&app)`.

- [ ] **Step 5: Run tests.** The same command as Step 3, plus `cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml -- -D warnings`. Expected: PASS, no warnings.

- [ ] **Step 6: Commit.** `git commit -m "feat(desktop): find the bundled whisper engine and report dictation status"`

---

### Task 2: Model download with progress, verify, cancel

**Files:**
- Create: `apps/desktop/src-tauri/src/dictation_model.rs`
- Modify: `apps/desktop/src-tauri/src/lib.rs` (`mod dictation_model;` under `#[cfg(desktop)]`, two commands, `invoke_handler` list)
- Modify: `apps/desktop/src-tauri/Cargo.toml` (desktop deps: `reqwest` and `sha2` at the versions already in `Cargo.lock`)

**Interfaces:**
- Consumes: `dictation::{MODEL_URL, MODEL_SHA256, MODEL_BYTES, MODEL_FILE, Locations, locations}`.
- Produces:
  - `#[derive(Clone, Serialize)] pub struct Progress { pub received: u64, pub total: u64 }`
  - `pub async fn download(url: &str, sha256: &str, total: u64, dest: &Path, cancel: &AtomicBool, on_progress: impl Fn(Progress)) -> Result<(), String>`. It writes `dest` + `.part`, then hashes, then renames. On any error or cancel it removes the `.part` file. It creates the parent dirs.
  - `static RUNNING: Mutex<Option<Arc<AtomicBool>>>`. This allows one download at a time, and the cancel flag lives here.
  - Commands: `download_dictation_model(app, on_progress: tauri::ipc::Channel<Progress>) -> Result<(), String>` and `cancel_dictation_model_download()`.
- Error strings returned to the UI: `"The speech model is still downloading."` for a second call, `"cancelled"` for a cancel, and `"Could not download the speech model. Check your connection and try again."` for network, HTTP or hash errors.

- [ ] **Step 1: Write the failing tests** in `dictation_model.rs`, `#[tokio::test]`. Use a tiny local HTTP/1.1 server on `tokio::net::TcpListener` (`127.0.0.1:0`) that writes a canned response. Never reach the real network.

```rust
#[tokio::test] async fn downloads_verifies_and_renames()       // body b"hello", sha of it → dest has b"hello", no .part, progress last == {5,5}
#[tokio::test] async fn wrong_hash_leaves_nothing()             // Err(connection copy), !dest.exists(), !part.exists()
#[tokio::test] async fn server_error_leaves_nothing()           // 500 response → Err, nothing on disk
#[tokio::test] async fn cancel_flag_stops_and_cleans()          // server streams slowly; set cancel after first progress → Err("cancelled"), nothing on disk
#[test]        fn second_download_while_running_is_refused()   // claim RUNNING, second claim → Err("The speech model is still downloading."); release frees it
```

Factor the claim and release logic as `fn claim() -> Result<Arc<AtomicBool>, String>` and `fn release()` so the last test runs without Tauri.

- [ ] **Step 2: Run to verify failure.** `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml dictation_model`. Expected: unresolved items.

- [ ] **Step 3: Add deps.** Run `cargo tree -i reqwest -e features --manifest-path apps/desktop/src-tauri/Cargo.toml` and enable only features already compiled in (rustls TLS). Stream with `Response::chunk()` so the `stream` feature isn't needed. Use the `sha2` version already in the lockfile. Expected: `git diff Cargo.lock` adds no new packages, only dependency edges.

- [ ] **Step 4: Implement `download`, `claim`/`release` and the two commands.** The command resolves `dest = locations(&app)?.models_dir.join(MODEL_FILE)`. It calls `download(MODEL_URL, MODEL_SHA256, MODEL_BYTES, …)` with a progress callback that sends to the channel. Throttle to at most one message per 64 KiB or 100 ms, plus the final one. It releases `RUNNING` in all paths (use a guard). Set a reqwest connect timeout of 30 s and no total timeout.

- [ ] **Step 5: Run tests + clippy** (commands as above). Expected: PASS.

- [ ] **Step 6: Commit.** `git commit -m "feat(desktop): download the dictation model with progress and checksum"`

---

### Task 3: First-use flow in the composer

**Files:**
- Modify: `apps/desktop/src/lib/native.ts:482-487`
- Create: `apps/desktop/src/lib/components/composer/model-download.svelte.ts`
- Modify: `apps/desktop/src/lib/components/composer/Dictation.svelte`
- Test: `apps/desktop/tests/interaction/dictation.test.ts`

**Interfaces:**
- Consumes: Task 1/2 commands `check_dictation`, `download_dictation_model` (Channel arg named `onProgress`), `cancel_dictation_model_download`.
- Produces (in `native.ts`):
  - `export type DictationStatus = { state: 'ready' } | { state: 'needs-model'; bytes: number } | { state: 'unavailable'; message: string };`
  - `dictation.check(): Promise<DictationStatus>`
  - `dictation.downloadModel(onProgress: (p: { received: number; total: number }) => void): Promise<void>` (it builds a `Channel` from `@tauri-apps/api/core`)
  - `dictation.cancelModelDownload(): Promise<void>`
- Produces (in `model-download.svelte.ts`), shared by every pane:
  - `export const modelDownload: { state: 'idle' | 'running' | 'ready'; received: number; total: number }` (`$state`)
  - `export function startModelDownload(): Promise<void>`. If a download is already running, it returns the same promise.
  - `export function cancelModelDownload(): void`
  - `export function acknowledgeModelReady(): void` (sets `idle`)

Behaviour (from the spec):
- On a mic click, `check()` runs first. `unavailable` → `onError(message)`. `needs-model` → the pane shows the offer line with **Download** and **×**. `ready` → records as today.
- **Download**: the pane shows the progress line (MB rounded to whole numbers) and **×** labelled "Cancel download". The composer stays usable: `busy` stays `false` while downloading.
- Every mounted Dictation component shows the progress line and **×** while `modelDownload.state === 'running'`.
- Done: the asking pane starts recording only if it is still mounted, `!document.hidden`, not `disabled`, and (when `IntersectionObserver` exists) its element is intersecting. Otherwise `state = 'ready'`, and panes show "Speech model ready. Click the microphone to dictate." until the next mic click calls `acknowledgeModelReady()`.
- Hiding, tab switch, `disabled` and destroy never cancel the download. Only **×** or **Esc** in the asking pane calls `cancelModelDownload()`. The error `"cancelled"` shows nothing.

- [ ] **Step 1: Update the existing tests' mocks.** `check` should resolve `{ state: 'ready' }`. Add spies for `downloadModel` and `cancelModelDownload`. Reset `modelDownload` to `idle` in `afterEach`.

- [ ] **Step 2: Write the failing tests** in `dictation.test.ts`:

```ts
it('offers the model download, shows progress, then records')
  // check → needs-model {bytes: 57_000_000} (MB = Math.round(bytes / 1e6)); click 'Dictate message'
  // expect text 'Dictation needs a speech model (57 MB), downloaded once.'
  // click 'Download'; downloadModel mock calls onProgress({received: 23e6, total: 57e6}) then waits on a resolver
  // expect text 'Downloading speech model… 23 / 57 MB'; Send button not disabled by dictation
  // resolve; check now → ready; expect recording.record called; click 'Stop dictation'; transcript lands in draft
it('declining the offer closes it without downloading')   // click × on the offer → downloadModel not called, offer text gone
it('cancel download calls the native cancel')              // during progress click 'Cancel download' → cancelModelDownload called, no error text
it('download failure shows retry copy')                    // downloadModel rejects connection copy → that text shown; clicking mic again re-offers
it('hidden window: download finishes without recording')   // set document.hidden=true (defineProperty) before resolve → record not called,
                                                           // text 'Speech model ready. Click the microphone to dictate.'
it('a second pane joins the running download')             // render two chats (split) or call startModelDownload twice → downloadModel called once,
                                                           // both panes show the progress line
it('unavailable shows the native message')                 // check → {state:'unavailable', message:"Dictation isn't included in this build."}
```

- [ ] **Step 3: Run to verify failure.** `pnpm --filter desktop exec vitest run tests/interaction/dictation.test.ts`. Expected: the new tests FAIL and the old ones pass once the mocks are updated.

- [ ] **Step 4: Implement** `native.ts`, `model-download.svelte.ts` and the `Dictation.svelte` phases (`offer`, then download via the module, then the existing recording flow). Keep the existing cancel rules for the recording session unchanged. The browser stubs in `native.ts` for non-Tauri: `check` resolves `{ state: 'unavailable', message: … }` as today's rejection did.

- [ ] **Step 5: Run tests.** Run the Step 3 command, then `pnpm --filter desktop exec vitest run tests/interaction`, `pnpm typecheck` and `pnpm lint`. Expected: all pass.

- [ ] **Step 6: Commit.** `git commit -m "feat(ui): offer and download the dictation model on first use"`

---

### Task 4: Build script for the bundled engine

**Files:**
- Create: `scripts/fetch-whisper-sidecar.mjs`

**Interfaces:**
- CLI: `node scripts/fetch-whisper-sidecar.mjs [--target <triple>] [--smoke]`. `--target` defaults to the host triple from `rustc -vV`. It supports `x86_64-pc-windows-msvc`, `aarch64-apple-darwin` and `x86_64-unknown-linux-gnu`; any other triple is an error.
- Output: `apps/desktop/src-tauri/binaries/whisper/` holding `whisper-cli[.exe]` and every backend library it loads, plus `apps/desktop/src-tauri/binaries/whisper.stamp` containing `<tag> <tarball sha256> <target> <flags hash>`. A matching stamp with the executable present → exit 0 without work.
- Produces for Task 5: that folder path and the `--smoke` flag.

- [ ] **Step 1: Pin the version.** Set `WHISPER_TAG` to the latest whisper.cpp release tag and `TARBALL_SHA256` to the hash of `https://github.com/ggml-org/whisper.cpp/archive/refs/tags/<tag>.tar.gz`. For smoke, pin `ggml-tiny-q5_1.bin` from the same Hugging Face commit as Task 1, with its hash. The smoke model is cached in `os.tmpdir()/threadgarden-whisper-smoke/`.

- [ ] **Step 2: Implement.** Download and verify the tarball, then extract it with the system `tar` (as `fetch-node-sidecar.mjs` does). Configure and build with `cmake -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF` plus, on x86_64, `-DGGML_BACKEND_DL=ON -DGGML_CPU_ALL_VARIANTS=ON`, and on macOS `-DGGML_METAL=ON -DGGML_METAL_EMBED_LIBRARY=ON` and `-DCMAKE_INSTALL_RPATH=@loader_path`; on Linux `-DCMAKE_INSTALL_RPATH='$ORIGIN'`. Build target `whisper-cli`, then copy `whisper-cli` and every `ggml-*`/`libggml-*` shared library from the build output into the folder. If MSVC refuses `GGML_CPU_ALL_VARIANTS`, retry with `-T ClangCL` (on `windows-latest`) and note it in the script's header comment. On Linux, run `ldd` and fail if anything resolves outside the folder or the system libc/libstdc++/libm. On macOS, the same with `otool -L`.

- [ ] **Step 3: Implement `--smoke`.** Run `whisper-cli -m <tiny model> -f <extracted>/samples/jfk.wav -nt -np` from a different cwd. Fail unless stdout contains `country` (case-insensitive) and the exit code is 0.

- [ ] **Step 4: Run it on this Windows PC.** `node scripts/fetch-whisper-sidecar.mjs --smoke`. Expected: it ends with a smoke pass, and `binaries/whisper/` lists `whisper-cli.exe` plus `ggml-cpu-*.dll` variants. Run it again: it exits immediately ("up to date").

- [ ] **Step 5: Commit.** `git commit -m "build: build the whisper.cpp engine for bundling"`

---

### Task 5: Package it (bundle, installer hook, CI, release)

**Files:**
- Modify: `apps/desktop/src-tauri/tauri.bundle.conf.json` (`resources` gets `"binaries/whisper/": "whisper/"`)
- Modify: `apps/desktop/src-tauri/windows/hooks.nsh` (also register `$INSTDIR\whisper\whisper-cli.exe` with the Restart Manager, in `TG_STOP_RUNNING_THREADGARDEN`)
- Modify: `.github/workflows/ci.yml` (`bundle` job, ~line 207) and `.github/workflows/release.yml` (~line 133)
- Modify: `CONTRIBUTING.md:49,70`, `docs/release-checklist.md`

**Interfaces:**
- Consumes: Task 4's CLI and output folder. Task 1's lookup of `<resource dir>/whisper/whisper-cli[.exe]`.

- [ ] **Step 1: Bundle config + hook.** Make the edits above.

- [ ] **Step 2: CI caches.** In both workflows, narrow the Node cache `path` to `apps/desktop/src-tauri/binaries/threadgarden-node-*`. Add a separate `actions/cache@v4` for the paths `apps/desktop/src-tauri/binaries/whisper` and `apps/desktop/src-tauri/binaries/whisper.stamp`, keyed `whisper-${{ matrix.target }}-${{ hashFiles('scripts/fetch-whisper-sidecar.mjs') }}`. Then add `run: node scripts/fetch-whisper-sidecar.mjs --target ${{ matrix.target }} --smoke`, with the same `if:` as the Node step in `ci.yml`. Expected: `git diff` shows only these steps.

- [ ] **Step 3: Docs for contributors.** In CONTRIBUTING.md, add the new script line next to `fetch-node-sidecar.mjs`, add the script to the "if you change the packaging" list, and say it needs CMake and a C++ toolchain. In `docs/release-checklist.md`, add a manual check: "Fresh profile: click the mic, download the model, dictate a sentence (Windows, macOS, Linux AppImage/deb/rpm)".

- [ ] **Step 4: Build the Windows installer locally.** `pnpm --filter desktop tauri build --config src-tauri/tauri.bundle.conf.json`. Install it. Verify that `%LOCALAPPDATA%\Programs\…\whisper\whisper-cli.exe` (the actual install dir) exists with its DLLs. Then, with no `THREADGARDEN_WHISPER_*` vars set: click the mic, download, dictate a sentence, and see the text in the draft. Check that `%LOCALAPPDATA%\<identifier>\models\ggml-base-q5_1.bin` exists. Delete the test chat afterwards (memory `delete-test-threads`).

- [ ] **Step 5: Commit and push the branch, then check the macOS/Linux bundles.** Commit with `git commit -m "build: bundle the whisper engine with the desktop app"`. On the PR's `bundle` artifacts (or a `main` build), verify on macOS and Linux that `whisper/whisper-cli` is executable in the `.app`, AppImage, `.deb` and `.rpm` (`ls -l` after extracting or installing). If the bit is lost, add a packaging fix before merging (the spec's open risk). Do the real dictation check on macOS and the Ubuntu machine when available, and report any platform left unchecked.

---

### Task 6: User docs

**Files:**
- Modify: `README.md:64-74`
- Modify: `docs/architecture.md` (next to the sidecar description, ~line 53, and the "Release configuration" note, ~line 3856)
- Modify: `apps/desktop/README.md` (one line on dictation's files, if it lists composer parts)

- [ ] **Step 1: README.** Replace the setup steps with this: "The first time, Threadgarden asks to download a 57 MB speech model, once. After that everything runs on this computer; recordings never leave it." Then one line: "To use your own whisper.cpp build or model, set `THREADGARDEN_WHISPER_CLI` / `THREADGARDEN_WHISPER_MODEL`."
- [ ] **Step 2: architecture.md.** Describe the bundled `whisper/` resource folder (CPU variants, why it is not an `externalBin`), the lookup order, the model location and the pinned download.
- [ ] **Step 3: Final checks.** `pnpm typecheck && pnpm lint && pnpm test`, plus `cargo test` and `cargo clippy` for `src-tauri`. Run `pnpm test:e2e` (memory `shipping-efficiency`: local e2e before push). Expected: all green. Report anything not run.
- [ ] **Step 4: Commit.** `git commit -m "docs: dictation works out of the box"`
