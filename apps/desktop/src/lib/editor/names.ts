/**
 * Which language a file is, from its name: what the editor highlights it as
 * (editor/languages.ts loads the grammar) and what the status line says. No
 * CodeMirror here, so the chat view can read it.
 */
import { baseName, extensionOf } from '../files/paths';

export const LANGUAGES = {
  typescript: 'TypeScript',
  tsx: 'TSX',
  javascript: 'JavaScript',
  jsx: 'JSX',
  json: 'JSON',
  html: 'HTML',
  svelte: 'Svelte',
  vue: 'Vue',
  css: 'CSS',
  scss: 'SCSS',
  less: 'Less',
  markdown: 'Markdown',
  python: 'Python',
  rust: 'Rust',
  yaml: 'YAML',
  toml: 'TOML',
  shell: 'Shell',
  powershell: 'PowerShell',
  xml: 'XML',
  go: 'Go',
  c: 'C',
  cpp: 'C++',
  csharp: 'C#',
  java: 'Java',
  kotlin: 'Kotlin',
  swift: 'Swift',
  ruby: 'Ruby',
  lua: 'Lua',
  perl: 'Perl',
  sql: 'SQL',
  ini: 'INI',
  dockerfile: 'Dockerfile',
  diff: 'Diff',
} as const;

export type LanguageId = keyof typeof LANGUAGES;

const BY_EXTENSION: Record<string, LanguageId> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  webmanifest: 'json',
  html: 'html',
  htm: 'html',
  svelte: 'svelte',
  vue: 'vue',
  css: 'css',
  scss: 'scss',
  sass: 'scss',
  less: 'less',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  py: 'python',
  pyi: 'python',
  pyw: 'python',
  rs: 'rust',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  fish: 'shell',
  ps1: 'powershell',
  psm1: 'powershell',
  psd1: 'powershell',
  xml: 'xml',
  svg: 'xml',
  xsd: 'xml',
  plist: 'xml',
  csproj: 'xml',
  go: 'go',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  cs: 'csharp',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  rb: 'ruby',
  lua: 'lua',
  pl: 'perl',
  pm: 'perl',
  sql: 'sql',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  properties: 'ini',
  env: 'ini',
  diff: 'diff',
  patch: 'diff',
};

/** Whole names, for files known by name. */
const BY_NAME: Record<string, LanguageId> = {
  dockerfile: 'dockerfile',
  containerfile: 'dockerfile',
  '.bashrc': 'shell',
  '.zshrc': 'shell',
  '.profile': 'shell',
  '.env': 'ini',
  '.gitconfig': 'ini',
  '.editorconfig': 'ini',
  '.npmrc': 'ini',
  'cargo.lock': 'toml',
  'tsconfig.json': 'json',
};

/** The file's language; null for plain text. */
export const languageOf = (path: string): LanguageId | null => {
  const name = baseName(path).toLowerCase();
  return (
    BY_NAME[name] ??
    (name.startsWith('.env.') ? 'ini' : undefined) ??
    (name.startsWith('dockerfile.') ? 'dockerfile' : undefined) ??
    BY_EXTENSION[extensionOf(path)] ??
    null
  );
};

/** What the status line calls the file's language. */
export const languageName = (path: string): string => {
  const id = languageOf(path);
  return id ? LANGUAGES[id] : 'Plain text';
};
