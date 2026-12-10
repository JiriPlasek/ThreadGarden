import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';
import { chatRow, openApp, resetTabs, serviceCall } from './helpers';

/**
 * The Git panel against the mock's sample project (`mock.sampleProject`): a
 * real git repo that `proj-47`'s chats run in, with one commit and
 * `src/greet.ts` changed since. The spec gives it a bare `origin` of its own
 * (a temp folder) and an identity, makes a new file, and stages, commits and
 * pushes it from the panel. Afterwards the repo goes back as it was (HEAD,
 * the index, no remote): the mock is shared by the specs.
 */

const run = promisify(execFile);
const git = async (cwd: string, args: string[]): Promise<string> =>
  (await run('git', args, { cwd, windowsHide: true })).stdout.trim();

const FILE = 'notes/from-the-panel.md';
const SUMMARY = 'Add a note from the Git panel';

let project: { path: string; sessionIds: string[] };
let origin = '';
let before = '';

test.beforeAll(async () => {
  project = await serviceCall('mock.sampleProject', {});
  before = await git(project.path, ['rev-parse', 'HEAD']);
  origin = await mkdtemp(path.join(os.tmpdir(), 'tg-e2e-origin-'));
  await git(origin, ['init', '-q', '--bare']);
  await git(project.path, ['config', 'user.name', 'Threadgarden Mock']);
  await git(project.path, ['config', 'user.email', 'mock@example.com']);
  await git(project.path, ['config', 'commit.gpgsign', 'false']);
  await git(project.path, ['remote', 'add', 'origin', origin]);
  await git(project.path, ['push', '-q', '-u', 'origin', 'main']);
});

test.afterAll(async () => {
  await git(project.path, ['reset', '-q', before]).catch(() => '');
  await rm(path.join(project.path, ...FILE.split('/')), { force: true }).catch(() => undefined);
  await git(project.path, ['remote', 'remove', 'origin']).catch(() => '');
  for (const key of ['branch.main.remote', 'branch.main.merge', 'user.name', 'user.email']) {
    await git(project.path, ['config', '--unset', key]).catch(() => '');
  }
  await git(project.path, ['config', '--unset', 'commit.gpgsign']).catch(() => '');
  // Windows can keep it busy for a moment; that must not fail the specs.
  await rm(origin, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(
    () => undefined,
  );
});

test.beforeEach(async () => {
  await resetTabs();
  await serviceCall('uiState.set', { key: 'workspaces', value: {} });
  await serviceCall('uiState.set', { key: 'git.open', value: false });
  await serviceCall('uiState.set', { key: 'git.historyOpen', value: false });
});

test.afterEach(async () => {
  // The Activity panel is the default the other specs expect.
  await serviceCall('uiState.set', { key: 'git.open', value: false });
  await serviceCall('uiState.set', { key: 'activity.open', value: true });
});

/** Opens chat 47 and its Git panel. */
const openGit = async (page: Page) => {
  await openApp(page);
  await (await chatRow(page, 'session-47')).click();
  await page.getByRole('button', { name: 'Git panel' }).click();
  const panel = page.getByRole('region', { name: 'Git' });
  await expect(panel.getByRole('button', { name: 'Branch main' })).toBeVisible();
  return panel;
};

test('a change is staged, committed, seen in History and pushed to origin', async ({ page }) => {
  await writeFile(path.join(project.path, ...FILE.split('/')), '# From the panel\n');
  const panel = await openGit(page);

  const unstaged = panel.getByRole('list', { name: 'Unstaged', exact: true });
  await expect(unstaged.getByRole('button', { name: /^notes\/from-the-panel\.md,/ })).toBeVisible();
  // The chat's own edit stays where it is.
  await expect(unstaged.getByRole('button', { name: /^src\/greet\.ts,/ })).toBeVisible();

  await unstaged.getByRole('button', { name: `Stage ${FILE}` }).click({ force: true });
  const staged = panel.getByRole('list', { name: 'Staged', exact: true });
  await expect(staged.getByRole('button', { name: /^notes\/from-the-panel\.md,/ })).toBeVisible();

  await panel.getByRole('textbox', { name: 'Commit summary' }).fill(SUMMARY);
  await panel.getByRole('button', { name: 'Commit', exact: true }).click();
  await expect(panel.getByRole('list', { name: 'Staged', exact: true })).toHaveCount(0);
  await expect(panel.getByRole('textbox', { name: 'Commit summary' })).toHaveValue('');
  const head = await git(project.path, ['rev-parse', 'HEAD']);
  expect(head).not.toBe(before);
  expect(await git(project.path, ['log', '-1', '--format=%s'])).toBe(SUMMARY);
  expect(await git(project.path, ['diff', '--name-only', 'HEAD~1', 'HEAD'])).toBe(FILE);

  await panel.getByRole('button', { name: 'History' }).click();
  await expect(
    panel.getByRole('button', { name: `Commit ${head.slice(0, 7)} ${SUMMARY}` }),
  ).toBeVisible();
  await expect(panel.getByTitle('1 commit to push')).toBeVisible();

  await panel.getByRole('button', { name: 'Push', exact: true }).click();
  await expect.poll(() => git(origin, ['rev-parse', 'main'])).toBe(head);
  await expect(panel.getByTitle('1 commit to push')).toHaveCount(0);
});
