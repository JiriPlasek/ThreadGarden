import { describe, expect, it } from 'vitest';
import { readDistro } from '../../src/machine/distro';

describe('readDistro', () => {
  it('reads a quoted NAME', async () => {
    const read = async () => 'PRETTY_NAME="Ubuntu 24.04"\nNAME="Ubuntu"\nID=ubuntu\n';
    expect(await readDistro(read)).toBe('Ubuntu');
  });

  it('reads an unquoted NAME', async () => {
    expect(await readDistro(async () => 'ID=fedora\nNAME=Fedora Linux\n')).toBe('Fedora Linux');
  });

  it('is undefined when the file cannot be read', async () => {
    expect(await readDistro(() => Promise.reject(new Error('ENOENT')))).toBeUndefined();
  });

  it('is undefined without a NAME line', async () => {
    expect(await readDistro(async () => 'ID=x\nPRETTY_NAME="X 1"\n')).toBeUndefined();
  });
});
