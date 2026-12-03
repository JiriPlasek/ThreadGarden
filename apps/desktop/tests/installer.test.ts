import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The Windows setup.exe replaces the bundled Node that runs the service, which
 * outlives the app and keeps its exe locked while it runs. The installer's
 * hooks stop it (and the app) before any file is written, and before an
 * uninstall; only the CI bundle and a hand test on Windows run them, so this
 * checks that they stay wired up and aimed at the right file.
 */
const SRC_TAURI = '../src-tauri/';
/**
 * A file under src-tauri/, where Tauri resolves the config's paths. The path
 * is a variable, as in versions.test.ts: Vite rewrites a literal `new URL`.
 */
const inSrcTauri = (path: string): URL => new URL(SRC_TAURI + path, import.meta.url);
const bundleConf = JSON.parse(readFileSync(inSrcTauri('tauri.bundle.conf.json'), 'utf8')) as {
  bundle: { externalBin: string[]; windows?: { nsis?: { installerHooks?: string } } };
};
const hooksPath = bundleConf.bundle.windows?.nsis?.installerHooks;

/** The body of `!macro <name>` up to its `!macroend`. */
const macro = (source: string, name: string): string | undefined =>
  new RegExp(`^!macro ${name}\\s*$([\\s\\S]*?)^!macroend`, 'm').exec(source)?.[1];

describe('Windows installer hooks', () => {
  it('the release bundle config points the NSIS installer at the hooks file', () => {
    expect(hooksPath).toBeDefined();
    expect(existsSync(inSrcTauri(hooksPath!))).toBe(true);
  });

  it('stops the app and the service before installing and before uninstalling', () => {
    const hooks = readFileSync(inSrcTauri(hooksPath!), 'utf8');
    for (const hook of ['NSIS_HOOK_PREINSTALL', 'NSIS_HOOK_PREUNINSTALL'])
      expect(macro(hooks, hook)).toContain('!insertmacro TG_STOP_RUNNING_THREADGARDEN');

    const stop = macro(hooks, 'TG_STOP_RUNNING_THREADGARDEN') ?? '';
    // By path in this install, never by exe name: other users' processes and
    // a headless Threadgarden's Node are left alone.
    expect(stop).toContain('RestartManager_RegisterFile $R0 "$INSTDIR\\${MAINBINARYNAME}.exe"');
    expect(stop).toContain('RestartManager_RegisterFile $R0 "$INSTDIR\\${TG_SERVICE_EXE}"');
    expect(stop).not.toMatch(/taskkill/i);

    // The exe it stops is the sidecar the bundle installs.
    const sidecars = bundleConf.bundle.externalBin.map((bin) => `${basename(bin)}.exe`);
    const serviceExe = /^!define TG_SERVICE_EXE "([^"]+)"/m.exec(hooks)?.[1];
    expect(sidecars).toContain(serviceExe);
  });
});
