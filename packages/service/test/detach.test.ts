import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { execFile } = vi.hoisted(() => ({ execFile: vi.fn() }));
const spawned: { cmd: string; args: string[]; opts: unknown; child: FakeChild }[] = [];
class FakeChild extends EventEmitter {
  pid = 4242;
  unref = vi.fn();
}
vi.mock('node:child_process', () => ({
  execFile,
  spawn: (cmd: string, args: string[], opts: unknown) => {
    const child = new FakeChild();
    spawned.push({ cmd, args, opts, child });
    return child;
  },
}));
const { launcherError, startDetached } = await import('../src/detach.js');

/** The PowerShell script the Windows launcher was asked to run. */
const launchedScript = (): string => {
  const args = execFile.mock.calls[0]![1] as string[];
  return Buffer.from(args[args.indexOf('-EncodedCommand') + 1]!, 'base64').toString('utf16le');
};

const finish = (err: unknown, stdout: string, stderr = '') =>
  execFile.mock.calls[0]![3](err, stdout, stderr);

describe('startDetached', () => {
  beforeEach(() => {
    spawned.length = 0;
    execFile.mockReset();
  });

  it('starts Unix commands independently and answers their pid', async () => {
    const started = startDetached('/usr/bin/node', ['service.mjs', 'serve'], 'linux');
    spawned[0]!.child.emit('spawn');
    expect(await started).toBe(4242);
    expect(spawned[0]).toMatchObject({
      cmd: '/usr/bin/node',
      args: ['service.mjs', 'serve'],
      opts: { detached: true, stdio: 'ignore', windowsHide: true },
    });
    expect(spawned[0]!.child.unref).toHaveBeenCalled();
  });

  it('rejects when a Unix command cannot be started', async () => {
    const started = startDetached('missing', [], 'linux');
    spawned[0]!.child.emit('error', new Error('ENOENT'));
    await expect(started).rejects.toThrow('ENOENT');
  });

  it('uses a normal Windows launcher and returns the independent target pid', async () => {
    const started = startDetached('C:\\tg\\powershell.exe', ['-File', 'apply.ps1'], 'win32');
    expect(spawned).toHaveLength(0);
    expect(execFile).toHaveBeenCalledWith(
      expect.stringMatching(/powershell.exe$/),
      expect.arrayContaining(['-EncodedCommand', expect.any(String)]),
      expect.objectContaining({ windowsHide: true, timeout: 30000 }),
      expect.any(Function),
    );
    finish(null, '1234\r\n');
    expect(await started).toBe(1234);
  });

  it('doubles every quote PowerShell ends a literal at, typographic ones included', () => {
    void startDetached(
      'C:\\Users\\O\u2019Brien\\x.exe',
      ["it's \u2018a\u2019 \u201Ab\u201B"],
      'win32',
    );
    const script = launchedScript();
    expect(script).toContain("-FilePath 'C:\\Users\\O\u2019\u2019Brien\\x.exe'");
    expect(script).toContain(
      "-ArgumentList '\"it''s \u2018\u2018a\u2019\u2019 \u201A\u201Ab\u201B\u201B\"'",
    );
  });

  it.each(['0', '', 'garbage'])('rejects an invalid Windows pid: %j', async (stdout) => {
    const started = startDetached('missing.exe', [], 'win32');
    finish(null, stdout);
    await expect(started).rejects.toThrow();
  });

  it('reports the launcher error, not its base64 command line', async () => {
    const started = startDetached('C:\\tg\\missing.exe', [], 'win32');
    const err = Object.assign(new Error('Command failed: powershell.exe -EncodedCommand JABF'), {
      code: 1,
    });
    finish(err, '', 'This command cannot be run because the file was not found.\r\n');
    await expect(started).rejects.toThrow(
      'Could not start missing.exe: This command cannot be run because the file was not found.',
    );
    await expect(started).rejects.not.toThrow('JABF');
  });

  it('says so when the launcher times out without a word', async () => {
    const started = startDetached('missing.exe', [], 'win32');
    finish(Object.assign(new Error('Command failed'), { killed: true }), '');
    await expect(started).rejects.toThrow('Could not start missing.exe: the launcher timed out');
  });
});

describe('launcherError', () => {
  it('reads the error text out of CLIXML', () => {
    const stderr =
      '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">' +
      '<S S="Error">The string is missing the terminator: &apos;._x000D__x000A_</S>' +
      '<S S="Error">    + FullyQualifiedErrorId : TerminatorExpectedAtEndOfString_x000D__x000A_</S></Objs>';
    expect(launcherError(stderr)).toBe(
      "The string is missing the terminator: '. + FullyQualifiedErrorId : TerminatorExpectedAtEndOfString",
    );
  });

  it('keeps plain text as it is', () => {
    expect(launcherError('Access is denied.\r\n')).toBe('Access is denied.');
  });
});
