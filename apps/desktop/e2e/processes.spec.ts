import { expect, test, type Page } from '@playwright/test';
import { chatRow, openApp, resetTabs, serviceCall } from './helpers';

/**
 * Processes end to end, against the mock's sample project (`mock.sampleProject`,
 * the folder `proj-47`'s chats run in): its `package.json` has `dev` and
 * `build`, run with npm (no lock file). The mock's fake terminal
 * (`mock-pty.ts`) answers `npm run dev` like Vite: `VITE ready`, then
 * `➜  Local: http://localhost:5173/`, and it runs until Ctrl-C. A process
 * outlives the chat, so every run is stopped and dismissed afterwards: the
 * mock is shared by the specs.
 */

/** A `proj-47` chat no other spec opens. */
const CHAT = 'session-147';

type Run = { runId: string; state: 'running' | 'stopping' | 'ended' };

/** Stops every run on This PC's mock, then dismisses them once they've ended. */
const clearRuns = async (): Promise<void> => {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const { runs } = await serviceCall<{ runs: Run[] }>('processes.all', {});
    for (const r of runs.filter((x) => x.state === 'running')) {
      await serviceCall('processes.stop', { runId: r.runId }).catch(() => undefined);
    }
    if (runs.every((r) => r.state === 'ended') || Date.now() > deadline) {
      for (const r of runs) {
        await serviceCall('processes.dismiss', { runId: r.runId }).catch(() => undefined);
      }
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
};

const resetPanels = async (): Promise<void> => {
  await serviceCall('uiState.set', { key: 'processes.open', value: false });
  await serviceCall('uiState.set', { key: 'files.open', value: false });
  // The Activity panel is the default the other specs expect.
  await serviceCall('uiState.set', { key: 'activity.open', value: true });
};

test.beforeEach(async () => {
  await clearRuns();
  await resetTabs();
  await serviceCall('uiState.set', { key: 'workspaces', value: {} });
  await resetPanels();
});

test.afterEach(async () => {
  await clearRuns();
  await resetTabs();
  await serviceCall('uiState.set', { key: 'workspaces', value: {} });
  await resetPanels();
});

const openChat = async (page: Page): Promise<void> => {
  await openApp(page);
  await (await chatRow(page, CHAT)).click();
  await expect(page.getByRole('tab', { selected: true })).toHaveAttribute('data-tab', CHAT);
};

test('agent access is off by default and changes persist across panel opens', async ({ page }) => {
  await openChat(page);
  const panel = page.getByRole('button', { name: 'Processes panel' });
  await panel.click();
  const access = page.getByRole('switch', { name: 'Agent requests' });
  await expect(access).not.toBeChecked();
  try {
    await access.click();
    await expect(access).toBeChecked();
    await panel.click();
    await expect(access).toHaveCount(0);
    await panel.click();
    await expect(access).toBeChecked();
    await access.click();
    await expect(access).not.toBeChecked();
  } finally {
    await serviceCall('processes.setAgentAccess', { sessionId: CHAT, enabled: false });
  }
});

test('dev runs from the Processes panel, shows its output and port, and stops', async ({
  page,
}) => {
  await openChat(page);

  // The folder has scripts: the header has the Processes button.
  const button = page.getByRole('button', { name: 'Processes panel' });
  await expect(button).toBeVisible();
  await button.click();
  const panel = page.getByRole('region', { name: 'Processes' });
  const scripts = panel.getByRole('list', { name: 'package.json' });
  await expect(scripts.getByRole('button', { name: 'Run dev' })).toBeVisible();
  await expect(scripts.getByRole('button', { name: 'Run build' })).toBeVisible();
  // One script to a line, their names in one column.
  const dev = (await scripts.getByRole('button', { name: 'Run dev' }).boundingBox())!;
  const build = (await scripts.getByRole('button', { name: 'Run build' }).boundingBox())!;
  expect(build.x).toBe(dev.x);
  expect(build.y).toBeGreaterThanOrEqual(dev.y + dev.height);

  // The filter leaves only the scripts it names; Escape clears it.
  const filter = panel.getByRole('searchbox', { name: 'Filter processes by name' });
  await filter.fill('bui');
  await expect(scripts.getByRole('button', { name: 'Run dev' })).toHaveCount(0);
  await expect(scripts.getByRole('button', { name: 'Run build' })).toBeVisible();
  await filter.press('Escape');
  await expect(scripts.getByRole('button', { name: 'Run dev' })).toBeVisible();

  // ▶ dev opens its output tab: Vite's lines, and the port it printed.
  await scripts.getByRole('button', { name: 'Run dev' }).click();
  const tabs = page.getByRole('tablist', { name: 'Chat and files' });
  const devTab = tabs.getByRole('tab', { name: 'Output of dev, running' });
  await expect(devTab).toBeVisible();
  await expect(devTab).toHaveAttribute('aria-selected', 'true');
  const output = page.locator('[data-process-tab]');
  await expect(output.locator('[data-testid="process-header"]')).toContainText('▶ dev');
  await expect(output.locator('[data-terminal]')).toContainText('VITE ready');
  await expect(output.locator('[data-terminal]')).toContainText('http://localhost:5173/');
  await expect(output.locator('[data-testid="process-header"]')).toContainText(':5173');

  // The bottom bar counts it, in words that keep the space between them on screen.
  const pill = page.getByRole('button', { name: '▶ 1 process', exact: true });
  await expect(pill).toBeVisible();
  await expect.poll(() => pill.innerText()).toBe('▶ 1 process');

  // Stop: Ctrl-C ends it; the tab offers Start again, and the pill is gone.
  await output.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(output.getByRole('button', { name: 'Start again' })).toBeVisible();
  await expect(tabs.getByRole('tab', { name: 'Output of dev', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^▶ \d+ process/ })).toHaveCount(0);

  // In the panel it's finished, not running.
  await expect(panel.getByRole('list', { name: 'Finished' })).toContainText('dev');
  await expect(panel.getByRole('list', { name: 'Running' })).toHaveCount(0);

  // package.json from Files: ▶ beside dev in the gutter.
  await page.getByRole('button', { name: 'Files panel' }).click();
  const files = page.getByRole('region', { name: 'Files' });
  await files.getByRole('treeitem', { name: 'package.json' }).click();
  await expect(tabs.getByRole('tab', { name: 'package.json', exact: true })).toBeVisible();
  const editor = page.locator('[data-editor]');
  await expect(editor.locator('.cm-content')).toContainText('"dev": "vite"');
  await expect(editor.getByRole('button', { name: 'Run dev', exact: true })).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Run build', exact: true })).toBeVisible();
});
