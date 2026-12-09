import { PROCESS_CONFIG_FILES } from '@threadgarden/protocol';

/** Files whose scripts get a ▶: the config files, but not Cargo.toml and pyproject.toml. */
const NOT_RUNNABLE: readonly string[] = ['Cargo.toml', 'pyproject.toml'];

/** Whether the file at `path` is one whose scripts show a ▶. */
export const isRunnableFile = (path: string): boolean => {
  const base = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  return (PROCESS_CONFIG_FILES as readonly string[]).includes(base) && !NOT_RUNNABLE.includes(base);
};
