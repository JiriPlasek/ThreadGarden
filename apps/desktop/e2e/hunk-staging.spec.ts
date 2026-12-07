import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';
import { chatRow, openApp, resetTabs, serviceCall } from './helpers';

/**
 * Hunk staging in a git diff tab, against the mock's sample project
 * (`mock.sampleProject`, a real git repo that `proj-47`'s chats run in).
 * `package.json` gets two changes far apart (lines 2 and 11), so git gives
 * two hunks; one is staged from the unstaged diff, then unstaged from the
 * staged one. Afterwards the file and the index go back as they were: the
 * mock is shared by the specs.
 */

const run = promisify(execFile);
const vcs = async (cwd: string, args: string[]): Promise<string> =>
  (await run('git', args, { cwd, windowsHide: true })).stdout;

const FILE = 'package.json';

let project: { path: string; sessionIds: string[] };
let original = '';

const file = () => path.join(project.path, FILE);

test.beforeAll(async () => {
  project = await serviceCall('mock.sampleProject', {});
  original = await readFile(file(), 'utf8');
  const changed = original
    .replace('"sample-greeter"', '"sample-greeter-two"')
    .replace('"^5.6.0"', '"^5.7.0"');
  expect(changed).not.toBe(original);
  await writeFile(file(), changed);
});

test.afterAll(async () => {
  await vcs(project.path, ['reset', '-q', '--', FILE]).catch(() => '');
  await writeFile(file(), original);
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

test('one of two hunks is staged from its diff tab, then unstaged', async ({ page }) => {
  const panel = await openGit(page);
  const unstaged = panel.getByRole('list', { name: 'Unstaged', exact: true });
  const staged = panel.getByRole('list', { name: 'Staged', exact: true });
  const row = (list: typeof unstaged) => list.getByRole('button', { name: /^package\.json,/ });

  await row(unstaged).click();
  await expect(page.getByRole('tab', { name: 'Changes to package.json, unstaged' })).toBeVisible();
  const stageTop = page.getByRole('button', { name: 'Stage the change at line 2' });
  const stageBottom = page.getByRole('button', { name: 'Stage the change at line 11' });
  await expect(stageTop).toBeVisible();
  await expect(stageBottom).toBeVisible();

  await stageTop.click();
  // The tab shows what is left unstaged: the other hunk.
  await expect(stageTop).toHaveCount(0);
  await expect(stageBottom).toBeVisible();
  // The file is in both lists now.
  await expect(row(staged)).toBeVisible();
  await expect(row(unstaged)).toBeVisible();
  const cached = await vcs(project.path, ['diff', '--cached', '--', FILE]);
  expect(cached).toContain('"sample-greeter-two"');
  expect(cached).not.toContain('"^5.7.0"');
  const left = await vcs(project.path, ['diff', '--', FILE]);
  expect(left).toContain('"^5.7.0"');
  expect(left).not.toContain('"sample-greeter-two"');

  await row(staged).click();
  await expect(page.getByRole('tab', { name: 'Changes to package.json, staged' })).toBeVisible();
  await page.getByRole('button', { name: 'Unstage the change at line 2' }).click();
  await expect(panel.getByRole('list', { name: 'Staged', exact: true })).toHaveCount(0);
  await expect(row(unstaged)).toBeVisible();
  expect(await vcs(project.path, ['diff', '--cached', '--', FILE])).toBe('');
  expect(await vcs(project.path, ['diff', '--', FILE])).toContain('"sample-greeter-two"');
});
