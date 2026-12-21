#!/usr/bin/env node
/**
 * Builds the whisper.cpp engine that release builds bundle (on the desktop as a
 * Tauri resource folder, on Android among the APK's native libraries), so
 * dictation works with no setup:
 *
 *   node scripts/fetch-whisper-sidecar.mjs [--target <rust-triple>] [--smoke]
 *
 * Downloads the pinned whisper.cpp release tarball, checks its SHA-256, builds
 * `whisper-cli` with CMake and copies it, with every ggml and whisper
 * shared library it loads, to `apps/desktop/src-tauri/binaries/whisper/`. On x86-64 ggml is built
 * with `GGML_BACKEND_DL` and `GGML_CPU_ALL_VARIANTS`: one `ggml-cpu-<generation>`
 * library per CPU generation, picked at runtime, so one build runs on every
 * x86-64 CPU. ggml looks for the backends beside the executable, so the folder
 * is self-contained. Apple silicon gets Metal, with its shaders embedded.
 *
 * `binaries/whisper.stamp` holds `<tag> <tarball sha256> <target> <flags hash>`;
 * a matching stamp with the executable present means the run is a no-op, so
 * re-runs (and CI cache hits) build nothing. `--target` defaults to the host
 * triple from `rustc -vV`; cross builds are not supported, except for Android, so
 * it must name the host's own platform.
 *
 * Android (`aarch64-linux-android`, or `x86_64-linux-android` for an emulator) is
 * built with the NDK at `NDK_HOME`, with ggml's Android CPU variants, into
 * `gen/android/app/src/main/jniLibs/<abi>/`: an app may execute a file only from its
 * native library folder, and Android puts only `lib*.so` files there, so the
 * executable is named `libwhisper_cli.so`. Its stamp is `binaries/whisper-<abi>.stamp`.
 *
 * `--smoke` (not for Android) then transcribes whisper.cpp's jfk.wav sample with a small pinned
 * model from a different working directory, piped through stdin with the app's
 * own flags, and fails unless the transcript
 * mentions "country": that proves the backends load from the executable's
 * folder. The model and the extracted jfk.wav are cached in
 * `$THREADGARDEN_WHISPER_SMOKE_DIR`, default `<tmp>/threadgarden-whisper-smoke/`. CI sets it
 * to a cached directory so a runner never fetches them twice. whisper.cpp's MIT `LICENSE`
 * is copied beside the engine.
 *
 * Windows: MSVC's default generator builds the CPU variants. If a toolchain
 * refuses `GGML_CPU_ALL_VARIANTS`, add `-T ClangCL` (present on `windows-latest`).
 *
 * Only Node built-ins, CMake and the system `tar` are used. On Linux and macOS
 * the built executable is checked with `ldd` / `otool -L` so that it depends on
 * nothing outside its own folder and the system C and C++ runtimes.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

/** Latest whisper.cpp release at the time of pinning (github.com/ggml-org/whisper.cpp). */
const WHISPER_TAG = 'v1.9.6';
/** SHA-256 of `https://github.com/ggml-org/whisper.cpp/archive/refs/tags/<tag>.tar.gz`. */
const TARBALL_SHA256 = '7ab15dc88022d2425ad94dcffd8abbf1b6d7018089b4e48d6b40780738e0b445';
const TARBALL_URL = `https://github.com/ggml-org/whisper.cpp/archive/refs/tags/${WHISPER_TAG}.tar.gz`;
/** The tarball's single top-level directory. */
const SRC_DIR = `whisper.cpp-${WHISPER_TAG.slice(1)}`;

/** Smoke-test model, pinned to a Hugging Face commit of ggerganov/whisper.cpp. */
const SMOKE_MODEL = {
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-tiny-q5_1.bin',
  file: 'ggml-tiny-q5_1.bin',
  sha256: '818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7',
};
const SMOKE_DIR = process.env.THREADGARDEN_WHISPER_SMOKE_DIR
  ? resolve(process.env.THREADGARDEN_WHISPER_SMOKE_DIR)
  : join(tmpdir(), 'threadgarden-whisper-smoke');

/** Supported Rust triples → the platform that builds them. */
const TARGETS = {
  'x86_64-pc-windows-msvc': 'win32',
  'aarch64-apple-darwin': 'darwin',
  'x86_64-unknown-linux-gnu': 'linux',
  'aarch64-linux-android': 'android',
  'x86_64-linux-android': 'android',
};
/** Android triples → the ABI's name, which is also its folder in the APK. */
const ANDROID_ABIS = {
  'aarch64-linux-android': 'arm64-v8a',
  'x86_64-linux-android': 'x86_64',
};
/** The app's `minSdk` (gen/android/app/build.gradle.kts). */
const ANDROID_API = 26;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN_DIR = join(ROOT, 'apps', 'desktop', 'src-tauri', 'binaries');
const OUT_DIR = join(BIN_DIR, 'whisper');
const STAMP = join(BIN_DIR, 'whisper.stamp');
const ANDROID_MAIN = join(
  ROOT,
  'apps',
  'desktop',
  'src-tauri',
  'gen',
  'android',
  'app',
  'src',
  'main',
);

/** Aborts the run; `main`'s cleanup still runs, then the process exits with 1. */
const fail = (message) => {
  throw new Error(message);
};

const argv = process.argv.slice(2);
const argValue = (name) => {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}`) return argv[i + 1];
    if (argv[i].startsWith(`--${name}=`)) return argv[i].slice(name.length + 3);
  }
  return undefined;
};

const hostTriple = () => {
  const r = spawnSync('rustc', ['-vV'], { encoding: 'utf8' });
  const host = r.stdout?.match(/^host: (\S+)$/m)?.[1];
  if (!host) fail('no --target given and `rustc -vV` reported no host triple');
  return host;
};

const sha256File = async (path) => {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
};

/** The system tar; on Windows the built-in bsdtar (Git's GNU tar mangles drive paths). */
const tarCommand = () =>
  process.platform === 'win32'
    ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar';

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.error) fail(`could not run ${cmd}: ${r.error.message}`);
  if (r.status !== 0) fail(`${cmd} ${args.slice(0, 2).join(' ')} failed (exit ${r.status})`);
};

const download = async (url, dest, sha256) => {
  const res = await fetch(url);
  if (!res.ok || !res.body) fail(`GET ${url} → ${res.status} ${res.statusText}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
  const got = await sha256File(dest);
  if (got !== sha256) fail(`checksum mismatch for ${url}: got ${got}, want ${sha256}`);
};

/** The NDK's folder and version, for Android. */
const findNdk = async () => {
  const dir = process.env.NDK_HOME ?? process.env.ANDROID_NDK_HOME;
  if (!dir) fail('set NDK_HOME to the Android NDK to build for Android');
  const props = await readFile(join(dir, 'source.properties'), 'utf8').catch(() => '');
  const version = props.match(/^Pkg\.Revision\s*=\s*(\S+)/m)?.[1];
  if (!version) fail(`${dir} is not an Android NDK (no source.properties)`);
  return { dir, version };
};

/** A file of the NDK's prebuilt LLVM toolchain. */
const ndkLlvm = async (ndk, ...path) => {
  const prebuilt = join(ndk.dir, 'toolchains', 'llvm', 'prebuilt');
  const [host] = await readdir(prebuilt);
  return join(prebuilt, host, ...path);
};

/** The CMake configure arguments for a target; they are part of the stamp. */
const cmakeFlags = (triple) => {
  const flags = [
    '-DCMAKE_BUILD_TYPE=Release',
    '-DGGML_NATIVE=OFF',
    '-DGGML_OPENMP=OFF',
    '-DWHISPER_BUILD_TESTS=OFF',
    '-DWHISPER_BUILD_SERVER=OFF',
  ];
  // GGML_BACKEND_DL needs shared libraries; Apple silicon links everything statically.
  if (triple.startsWith('x86_64') || triple in ANDROID_ABIS) {
    flags.push('-DBUILD_SHARED_LIBS=ON', '-DGGML_BACKEND_DL=ON', '-DGGML_CPU_ALL_VARIANTS=ON');
  } else {
    flags.push('-DBUILD_SHARED_LIBS=OFF');
  }
  if (triple.includes('windows')) {
    // The static C runtime, so the folder needs no VC++ redistributable on the user's PC.
    // CMP0091 NEW makes CMake honour the runtime setting for projects with an old minimum version.
    flags.push('-DCMAKE_POLICY_DEFAULT_CMP0091=NEW', '-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded');
  }
  if (triple.includes('apple')) {
    flags.push(
      // Apple silicon's first macOS; keeps the binary from requiring the build machine's OS.
      '-DCMAKE_OSX_DEPLOYMENT_TARGET=11.0',
      '-DGGML_METAL=ON',
      '-DGGML_METAL_EMBED_LIBRARY=ON',
      '-DCMAKE_BUILD_WITH_INSTALL_RPATH=ON',
      '-DCMAKE_INSTALL_RPATH=@loader_path',
    );
  }
  if (triple in ANDROID_ABIS) {
    flags.push(
      `-DANDROID_ABI=${ANDROID_ABIS[triple]}`,
      `-DANDROID_PLATFORM=android-${ANDROID_API}`,
      // Several libraries share one C++ runtime, so it can't be the static one.
      '-DANDROID_STL=c++_shared',
      // Android 15+ phones may use 16 KB memory pages (see src-tauri/build.rs).
      '-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON',
      // CMake ignores its RPATH settings for Android, so the linker is told directly.
      ...['EXE', 'SHARED', 'MODULE'].map(
        (kind) => `-DCMAKE_${kind}_LINKER_FLAGS=-s -Wl,-rpath,$ORIGIN`,
      ),
    );
  } else if (triple.includes('linux')) {
    flags.push('-DCMAKE_BUILD_WITH_INSTALL_RPATH=ON', '-DCMAKE_INSTALL_RPATH=$ORIGIN');
  }
  return flags;
};

/** Every file under `dir`, recursively. */
const walk = async (dir) => {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out;
};

const isBackendLib = (name) => /^(lib)?(ggml|whisper).*\.(dll|so|dylib)(\.\d+)*$/.test(name);

/** Lists the DLLs a PE file imports, via `objdump -p` or else `dumpbin /dependents`. */
const peImports = (file) => {
  const objdump = spawnSync('objdump', ['-p', file], { encoding: 'utf8' });
  if (!objdump.error && objdump.status === 0) {
    return [...objdump.stdout.matchAll(/DLL Name: (\S+)/g)].map((m) => m[1]);
  }
  const vswhere = join(
    process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
    'Microsoft Visual Studio',
    'Installer',
    'vswhere.exe',
  );
  const found = existsSync(vswhere)
    ? spawnSync(
        vswhere,
        ['-latest', '-products', '*', '-find', 'VC\\Tools\\MSVC\\**\\Hostx64\\x64\\dumpbin.exe'],
        { encoding: 'utf8' },
      )
        .stdout?.split(/\r?\n/)[0]
        ?.trim()
    : undefined;
  if (!found) {
    fail('cannot check Windows imports: neither objdump nor dumpbin (via vswhere) is available');
  }
  const r = spawnSync(found, ['/dependents', file], { encoding: 'utf8' });
  if (r.status !== 0) fail(`dumpbin failed: ${r.stderr || r.stdout}`);
  return [...r.stdout.matchAll(/^\s+(\S+\.dll)\s*$/gim)].map((m) => m[1]);
};

/** Windows system DLLs every PC has; the VC++ runtime (MSVCP140, VCRUNTIME140) is not one. */
const WINDOWS_SYSTEM_DLL =
  /^(api-ms-win-.*|ext-ms-win-.*|ucrtbase|kernel32|kernelbase|ntdll|advapi32|user32|gdi32|shell32|shlwapi|ole32|oleaut32|ws2_32|bcrypt|crypt32|comdlg32|version|winmm|imm32|setupapi|rpcrt4|sechost|combase|psapi|userenv|dbghelp|iphlpapi)\.dll$/i;

/**
 * Fails if anything in `folder` links something other than its own files and the
 * system runtimes, so the folder runs on a clean machine.
 */
const checkLinkage = async (platform, folder) => {
  const names = await readdir(folder);
  if (platform === 'win32') {
    const own = new Set(names.map((n) => n.toLowerCase()));
    for (const name of names.filter((n) => /\.(dll|exe)$/i.test(n))) {
      for (const dll of peImports(join(folder, name))) {
        if (own.has(dll.toLowerCase()) || WINDOWS_SYSTEM_DLL.test(dll)) continue;
        fail(`${name} imports ${dll}, which is neither in its folder nor a system DLL`);
      }
    }
  } else if (platform === 'linux') {
    const system =
      /^(libc|libm|libstdc\+\+|libgcc_s|libdl|librt|libpthread|ld-linux[^/]*)\.so|^linux-vdso/;
    for (const name of names.filter((n) => n === 'whisper-cli' || /\.so(\.\d+)*$/.test(n))) {
      const r = spawnSync('ldd', [join(folder, name)], { encoding: 'utf8' });
      if (r.status !== 0) fail(`ldd ${name} failed: ${r.stderr}`);
      for (const line of r.stdout
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)) {
        const lib = line.split(/\s+/)[0];
        const path = line.match(/=> (\S+)/)?.[1];
        if (path?.startsWith(`${folder}/`) || system.test(basename(path ?? lib))) continue;
        fail(`${name} depends on something outside its folder: ${line}`);
      }
    }
  } else if (platform === 'darwin') {
    const r = spawnSync('otool', ['-L', join(folder, 'whisper-cli')], { encoding: 'utf8' });
    if (r.status !== 0) fail(`otool failed: ${r.stderr}`);
    for (const line of r.stdout
      .split('\n')
      .slice(1)
      .map((l) => l.trim())
      .filter(Boolean)) {
      const path = line.split(' ')[0];
      const ok =
        path.startsWith('@loader_path') ||
        path.startsWith('/usr/lib/') ||
        path.startsWith('/System/Library/');
      if (!ok) fail(`whisper-cli depends on something outside its folder: ${line}`);
    }
  }
};

/**
 * Android's `checkLinkage`: every file needs only its neighbours, which it looks for in its
 * own folder, and Android's own libraries, and loads on phones with 16 KB pages.
 */
const checkAndroidLinkage = async (ndk, folder) => {
  const readelf = await ndkLlvm(ndk, 'bin', 'llvm-readelf');
  const names = await readdir(folder);
  const own = new Set(names);
  const system = new Set(['libc.so', 'libm.so', 'libdl.so', 'liblog.so']);
  for (const name of names) {
    const r = spawnSync(readelf, ['-dlW', join(folder, name)], { encoding: 'utf8' });
    if (r.status !== 0) fail(`llvm-readelf ${name} failed: ${r.stderr ?? r.error}`);
    for (const [, lib] of r.stdout.matchAll(/\(NEEDED\)\s+Shared library: \[(.+?)\]/g)) {
      if (!own.has(lib) && !system.has(lib)) fail(`${name} needs ${lib}, which the APK lacks`);
    }
    // The NDK's own library needs no neighbour.
    if (name !== 'libc++_shared.so' && !r.stdout.includes('Library runpath: [$ORIGIN]')) {
      fail(`${name} does not look for its libraries in its own folder`);
    }
    for (const [line] of r.stdout.matchAll(/^\s*LOAD\s.*$/gm)) {
      if (Number(line.trim().split(/\s+/).at(-1)) < 0x4000) {
        fail(`${name} is not aligned for 16 KB memory pages: ${line.trim()}`);
      }
    }
  }
};

/** Builds the engine for Android into the APK's native libraries; see the top of the file. */
const buildAndroid = async (triple) => {
  const abi = ANDROID_ABIS[triple];
  const ndk = await findNdk();
  const outDir = join(ANDROID_MAIN, 'jniLibs', abi);
  const stampFile = join(BIN_DIR, `whisper-${abi}.stamp`);
  // Checked in nowhere: the MIT license asks for its notice to ship with the binary.
  const license = join(ANDROID_MAIN, 'assets', 'licenses', 'whisper.cpp.txt');
  const flags = cmakeFlags(triple);
  const flagsHash = createHash('sha256').update(flags.join(' ')).digest('hex').slice(0, 12);
  const stamp = `${WHISPER_TAG} ${TARBALL_SHA256} ${triple} ndk-${ndk.version} ${flagsHash}`;
  const isEngineFile = (name) => isBackendLib(name) || name === 'libc++_shared.so';

  if (
    existsSync(join(outDir, 'libwhisper_cli.so')) &&
    existsSync(license) &&
    existsSync(stampFile) &&
    (await readFile(stampFile, 'utf8')).trim() === stamp
  ) {
    console.log(`fetch-whisper-sidecar: ${outDir} is up to date (${stamp})`);
    return;
  }

  const work = await mkdtemp(join(tmpdir(), 'threadgarden-whisper-'));
  try {
    const tarball = join(work, 'whisper.tar.gz');
    console.log(`fetch-whisper-sidecar: downloading ${TARBALL_URL}`);
    await download(TARBALL_URL, tarball, TARBALL_SHA256);
    run(tarCommand(), ['-xf', tarball, '-C', work]);
    const src = join(work, SRC_DIR);
    const build = join(work, 'build');
    console.log(`fetch-whisper-sidecar: building ${WHISPER_TAG} for ${triple}`);
    run('cmake', [
      '-S',
      src,
      '-B',
      build,
      `-DCMAKE_TOOLCHAIN_FILE=${join(ndk.dir, 'build', 'cmake', 'android.toolchain.cmake')}`,
      ...flags,
    ]);
    run('cmake', [
      '--build',
      build,
      '--target',
      'whisper-cli',
      '--parallel',
      String(availableParallelism()),
    ]);

    const staging = join(work, 'out');
    await mkdir(staging);
    const files = await walk(join(build, 'bin'));
    const cli = files.find((f) => basename(f) === 'whisper-cli');
    if (!cli) fail('whisper-cli was not built');
    await copyFile(cli, join(staging, 'libwhisper_cli.so'));
    const libs = files.filter((f) => isBackendLib(basename(f)));
    if (!libs.some((f) => basename(f).startsWith('libggml-cpu-'))) fail('no CPU variant was built');
    for (const lib of libs) await copyFile(lib, join(staging, basename(lib)));
    await copyFile(
      await ndkLlvm(ndk, 'sysroot', 'usr', 'lib', triple, 'libc++_shared.so'),
      join(staging, 'libc++_shared.so'),
    );
    await checkAndroidLinkage(ndk, staging);

    await mkdir(outDir, { recursive: true });
    // Only the engine's own files: the Tauri CLI puts the app's library in this folder too.
    for (const f of await readdir(outDir)) if (isEngineFile(f)) await rm(join(outDir, f));
    for (const f of await readdir(staging)) await copyFile(join(staging, f), join(outDir, f));
    await mkdir(dirname(license), { recursive: true });
    await copyFile(join(src, 'LICENSE'), license);
    await mkdir(BIN_DIR, { recursive: true });
    await writeFile(stampFile, `${stamp}\n`);
    console.log(`fetch-whisper-sidecar: wrote ${outDir} (${libs.length} libraries)`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
};

const main = async () => {
  const triple = argValue('target') ?? hostTriple();
  const platform = TARGETS[triple];
  if (!platform) fail(`unsupported target ${triple}; known: ${Object.keys(TARGETS).join(', ')}`);
  const smoke = argv.includes('--smoke');
  if (platform === 'android') {
    if (smoke) fail('--smoke cannot run an Android build on this machine');
    await buildAndroid(triple);
    return;
  }

  const exeName = platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
  const exe = join(OUT_DIR, exeName);
  const flags = cmakeFlags(triple);
  const flagsHash = createHash('sha256').update(flags.join(' ')).digest('hex').slice(0, 12);
  const stamp = `${WHISPER_TAG} ${TARBALL_SHA256} ${triple} ${flagsHash}`;

  const work = await mkdtemp(join(tmpdir(), 'threadgarden-whisper-'));
  try {
    let tarball;
    const getTarball = async () => {
      if (!tarball) {
        tarball = join(work, 'whisper.tar.gz');
        console.log(`fetch-whisper-sidecar: downloading ${TARBALL_URL}`);
        await download(TARBALL_URL, tarball, TARBALL_SHA256);
      }
      return tarball;
    };

    const upToDate =
      existsSync(exe) &&
      existsSync(join(OUT_DIR, 'LICENSE')) &&
      existsSync(STAMP) &&
      (await readFile(STAMP, 'utf8')).trim() === stamp;
    if (upToDate) {
      console.log(`fetch-whisper-sidecar: ${OUT_DIR} is up to date (${stamp})`);
    } else {
      if (platform !== process.platform) {
        fail(`cannot build ${triple} on ${process.platform}; cross builds are not supported`);
      }
      const file = await getTarball();
      const srcRoot = join(work, 'src');
      await mkdir(srcRoot);
      run(tarCommand(), ['-xf', file, '-C', srcRoot]);
      const src = join(srcRoot, SRC_DIR);
      if (!existsSync(join(src, 'CMakeLists.txt')))
        fail(`${SRC_DIR}/CMakeLists.txt not in tarball`);

      const build = join(work, 'build');
      console.log(`fetch-whisper-sidecar: configuring ${WHISPER_TAG} for ${triple}`);
      run('cmake', ['-S', src, '-B', build, ...flags]);
      console.log('fetch-whisper-sidecar: building whisper-cli (this takes a few minutes)');
      run('cmake', [
        '--build',
        build,
        '--config',
        'Release',
        '--target',
        'whisper-cli',
        // A bare `--parallel` is an unbounded `make -j` with Makefiles: one
        // compiler per CPU-variant source at once starved a 2-core CI runner.
        '--parallel',
        String(availableParallelism()),
      ]);

      // Multi-config generators (Visual Studio) nest the output in `Release/`.
      const files = await walk(join(build, 'bin'));
      const cli = files.find((f) => basename(f) === exeName);
      if (!cli) fail(`${exeName} was not built`);
      const libs = files.filter((f) => isBackendLib(basename(f)));

      // Stage first, then swap, so a failure leaves no half-written folder.
      const staging = join(work, 'out');
      await mkdir(staging);
      await copyFile(cli, join(staging, exeName));
      // Copy each real file once. Linux names one file `.so`, `.so.0` and `.so.0.x.y` through
      // symlinks; the one loaders ask for is the `.so.N` (SONAME) name.
      const byReal = new Map();
      for (const lib of libs) {
        const real = await realpath(lib);
        byReal.set(real, [...(byReal.get(real) ?? []), basename(lib)]);
      }
      for (const [real, names] of byReal) {
        const name = names.find((n) => /\.so\.\d+$/.test(n)) ?? basename(real);
        await copyFile(real, join(staging, name));
      }
      // The MIT license asks for its notice to ship with the binary.
      await copyFile(join(src, 'LICENSE'), join(staging, 'LICENSE'));
      await checkLinkage(platform, staging);

      await rm(OUT_DIR, { recursive: true, force: true });
      await mkdir(OUT_DIR, { recursive: true });
      for (const f of await readdir(staging)) await copyFile(join(staging, f), join(OUT_DIR, f));
      if (platform !== 'win32') run('chmod', ['755', exe]);
      await writeFile(STAMP, `${stamp}\n`);
      console.log(`fetch-whisper-sidecar: wrote ${OUT_DIR} (${byReal.size} libraries)`);
    }

    if (smoke) {
      await mkdir(SMOKE_DIR, { recursive: true });
      const model = join(SMOKE_DIR, SMOKE_MODEL.file);
      if (!existsSync(model) || (await sha256File(model)) !== SMOKE_MODEL.sha256) {
        console.log(`fetch-whisper-sidecar: downloading ${SMOKE_MODEL.url}`);
        const part = `${model}.part`;
        await download(SMOKE_MODEL.url, part, SMOKE_MODEL.sha256);
        await rename(part, model);
      }
      const sample = join(SMOKE_DIR, `jfk-${WHISPER_TAG}.wav`);
      if (!existsSync(sample)) {
        const x = join(work, 'sample');
        await mkdir(x);
        run(tarCommand(), ['-xf', await getTarball(), '-C', x, `${SRC_DIR}/samples/jfk.wav`]);
        await copyFile(join(x, SRC_DIR, 'samples', 'jfk.wav'), sample);
      }
      // The same flags and stdin pipe as `command` in apps/desktop/src-tauri/src/dictation.rs,
      // so a whisper.cpp that changes what it prints for stdin input fails here.
      // A different cwd, so a backend that loads only from the cwd would fail here too.
      const r = spawnSync(
        exe,
        ['-m', model, '-l', 'auto', '-nt', '-np', '-otxt', '-of', '-', '-'],
        { cwd: work, encoding: 'utf8', input: await readFile(sample) },
      );
      const text = (r.stdout ?? '').trim();
      if (r.status !== 0) fail(`smoke: whisper-cli exited ${r.status}\n${r.stderr ?? r.error}`);
      if (!/country/i.test(text)) fail(`smoke: transcript lacks "country":\n${text}\n${r.stderr}`);
      console.log(`fetch-whisper-sidecar: smoke passed: ${text}`);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
};

await main().catch((err) => {
  console.error(`fetch-whisper-sidecar: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
