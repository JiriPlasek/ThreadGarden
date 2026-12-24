import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { REMOTE_MOCK_PORT, REMOTE_PAIRING_CODE } from './env';
import {
  chatRow,
  markAllSeen,
  openApp,
  openMachine,
  remoteCall,
  resetTabs,
  serviceCall,
} from './helpers';

/**
 * Writes the README's pictures to docs/images/ from the mock build, which holds
 * only made-up data. Off unless THREADGARDEN_SCREENSHOTS=1, so normal runs and
 * CI never touch the files:
 *
 *   THREADGARDEN_SCREENSHOTS=1 pnpm --filter desktop test:e2e screenshots
 *
 * Look at every picture afterwards: nothing on show may come from your own
 * machine (a path, a name), and the captions in README.md must still fit.
 */
test.skip(process.env.THREADGARDEN_SCREENSHOTS !== '1', 'set THREADGARDEN_SCREENSHOTS=1');

const OUT = fileURLToPath(new URL('../../../docs/images/', import.meta.url));
const MACHINE = 'Ubuntu';
const LATEST = '0.99.0';

test.use({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 1 });

/** Forgets every paired machine, so the specs after this one see This PC only. */
const forgetMachines = async (): Promise<void> => {
  const paired = await serviceCall<{ id: string }[]>('machines.list', {});
  for (const m of paired) await serviceCall('machines.remove', { machineId: m.id, revoke: true });
};

const reset = async (): Promise<void> => {
  await remoteCall('mock.resetUpdate', {});
  await serviceCall('mock.forgetMoves', {});
  await forgetMachines();
  await resetTabs();
  await markAllSeen();
};

test.beforeEach(reset);
test.afterEach(reset);

const shot = async (target: Page | Locator, name: string): Promise<void> => {
  await target.screenshot({ path: `${OUT}${name}.png`, animations: 'disabled' });
};

/** The bottom bar's machines with their CPU too: it takes two readings, five seconds apart. */
const loadRead = async (page: Page): Promise<void> => {
  await expect(page.locator('footer [data-bar-machine]').first()).toHaveAccessibleName(/CPU \d+%/);
};

/**
 * Writes a made-up path over one on show: the mocks keep their folders in this
 * PC's temp directory, which names the user.
 */
const showAs = (line: Locator, path: string): Promise<void> =>
  line.evaluate((el, text) => {
    el.textContent = text;
  }, path);

/** Settings → Machines → Add machine… with the remote mock's code; leaves Settings open. */
const pairUbuntu = async (page: Page): Promise<void> => {
  const places = page.getByRole('navigation', { name: 'Places' });
  await places.getByRole('button', { name: 'Settings' }).click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await settings.getByRole('tab', { name: 'Machines' }).click();
  await settings.getByRole('button', { name: 'Add machine…' }).click();
  const add = page.getByRole('dialog', { name: 'Add machine' });
  await add.getByLabel('Address').fill('127.0.0.1');
  await add.getByText('More').click();
  await add.getByLabel('Port').fill(String(REMOTE_MOCK_PORT));
  await add.getByLabel('Pairing code').fill(REMOTE_PAIRING_CODE);
  await add.getByRole('button', { name: 'Pair' }).click();
  await expect(add).toBeHidden();
  const entry = await openMachine(settings, MACHINE);
  await expect(entry.getByText('On', { exact: true })).toBeVisible();
};

test('the pictures', async ({ page }) => {
  test.setTimeout(180_000);
  await openApp(page);
  const places = page.getByRole('navigation', { name: 'Places' });
  const composer = page.getByRole('textbox', { name: 'Message' });
  // A chat that ran a command: the permission asked, allowed, the output shown.
  await (await chatRow(page, 'session-998')).click();
  await expect(page.locator('[aria-label="Activity"]')).toBeHidden();
  await composer.fill('Please list the files, perm needed');
  await composer.press('Enter');
  const request = page.getByRole('group', { name: 'Permission request: Bash' });
  await expect(request).toBeVisible();
  await request.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(
    page.getByText('There are three entries: README.md, package.json and src.'),
  ).toBeVisible();
  await expect(page.getByRole('tab', { selected: true }).locator('[data-status]')).toHaveAttribute(
    'data-status',
    /^(idle|yourTurn)$/,
  );
  await loadRead(page);
  await page.mouse.move(0, 0);
  await shot(page, 'main-window');

  // Another chat waiting for an answer, under Needs you.
  await (await chatRow(page, 'session-997')).click();
  await composer.fill('Please list the files, perm needed');
  await composer.press('Enter');
  await expect(page.getByRole('group', { name: 'Permission request: Bash' })).toBeVisible();
  await places.getByRole('button', { name: /Needs you/ }).click();
  await expect(page.getByRole('region', { name: 'Chat list' }).getByRole('option')).toHaveCount(1);
  await loadRead(page);
  await page.mouse.move(0, 0);
  await shot(page, 'needs-you');

  // Settings → Machines with a machine that is behind.
  await resetTabs();
  await page.reload();
  await pairUbuntu(page);
  const settings = page.getByRole('dialog', { name: 'Settings' });
  const card = await openMachine(settings, MACHINE, 'Updates');
  await expect(
    card.getByRole('button', { name: `Update to ${LATEST} on ${MACHINE}` }),
  ).toBeVisible();
  await expect(settings.getByRole('meter', { name: / CPU used$/ })).toHaveCount(2);
  // Just the Machines section, from its heading to the bottom of Ubuntu's Updates tab.
  const heading = settings.getByRole('heading', { name: 'Machines' });
  await heading.scrollIntoViewIfNeeded();
  await card.scrollIntoViewIfNeeded();
  const box = async (l: Locator) => (await l.boundingBox())!;
  const [dBox, hBox, aBox] = await Promise.all([box(settings), box(heading), box(card)]);
  await page.screenshot({
    path: `${OUT}settings-machines.png`,
    animations: 'disabled',
    clip: {
      x: dBox.x,
      y: Math.max(dBox.y, hBox.y - 14),
      width: dBox.width,
      height:
        Math.min(aBox.y + aBox.height + 14, dBox.y + dBox.height) - Math.max(dBox.y, hBox.y - 14),
    },
  });
  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();

  // Move to…, with its checks passed.
  await places.getByRole('button', { name: /^Active/ }).click();
  await (await chatRow(page, 'session-995')).click();
  await page.getByRole('button', { name: 'Chat state' }).click();
  await page.getByRole('menuitem', { name: 'Move to…' }).click();
  const move = page.getByRole('dialog', { name: 'Move this chat' });
  await expect(move.getByLabel('Machine').locator('option:checked')).toHaveText(MACHINE);
  await expect(move.getByText("The chat isn't busy.")).toBeVisible();
  await expect(move.getByText(/^The project is clean/)).toBeVisible();
  await expect(move.getByText(`${MACHINE} is on.`)).toBeVisible();
  // The folder a real Ubuntu PC would offer the first time (docs/remote-machines.md).
  await showAs(
    move
      .locator('[title]')
      .filter({ hasText: /threadgarden/i })
      .first(),
    '~/threadgarden/projects/proj-45',
  );
  await shot(move, 'move-chat');
  await page.keyboard.press('Escape');
  await expect(move).toBeHidden();

  // Usage per account.
  const meter = page.getByRole('button', { name: /^Usage: .*5-hour limit/ }).first();
  await meter.click();
  const usage = page.getByRole('dialog', { name: 'Usage' });
  await expect(usage.getByRole('meter', { name: 'Weekly limit used' }).first()).toBeVisible();
  await shot(usage, 'usage');
  await page.keyboard.press('Escape');
});

test('the Machines window, on the paired machine', async ({ page }) => {
  await openApp(page);
  await pairUbuntu(page);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeHidden();
  await page
    .locator('footer')
    .getByRole('button', { name: /^Ubuntu: RAM/ })
    .click();
  const machines = page.getByRole('dialog', { name: 'Machines' });
  // The CPU takes two readings, and a line is in two parts where the machine was off.
  await expect(machines.getByRole('option', { name: /: RAM \d+%, CPU \d+%$/ })).toHaveCount(2);
  await expect(machines.locator('[data-line]')).toHaveCount(4);
  await expect(machines.locator('[data-machine-facts]')).toHaveText(/Ping\s*\d+ ms/);
  await page.mouse.move(0, 0);
  await shot(machines, 'machines');
});

test('the newer pictures: Git and a diff, a Claude + Codex team, Analytics', async ({ page }) => {
  test.setTimeout(180_000);
  const teamKey = 'experimental.agentTeam';
  let lead: string | undefined;
  await serviceCall('uiState.set', { key: 'workspaces', value: {} });
  await serviceCall('mock.agentTeam', { enabled: true });
  await serviceCall('uiState.set', { key: teamKey, value: true });
  try {
    await openApp(page);
    const places = page.getByRole('navigation', { name: 'Places' });

    // The Git panel of a chat, with what the chat changed open as a diff.
    await (await chatRow(page, 'session-47')).click();
    await page.getByRole('button', { name: 'Git panel' }).click();
    const git = page.getByRole('region', { name: 'Git' });
    await expect(git.getByRole('button', { name: 'Branch main' })).toBeVisible();
    const unstaged = git.getByRole('list', { name: 'Unstaged', exact: true });
    await unstaged.getByRole('button', { name: /^src\/greet\.ts,/ }).click();
    await expect(page.locator('.cm-content').first()).toContainText('greet');
    await loadRead(page);
    await page.mouse.move(0, 0);
    await shot(page, 'git-diff');
    await serviceCall('uiState.set', { key: 'git.open', value: false });
    await serviceCall('uiState.set', { key: 'activity.open', value: true });
    await serviceCall('uiState.set', { key: 'workspaces', value: {} });
    await resetTabs();
    await page.reload();

    // Claude and Codex answering in one chat.
    await page.getByRole('button', { name: 'New chat', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'New chat', exact: true });
    await dialog.locator('label').filter({ hasText: 'Claude + Codex' }).click();
    await dialog.getByRole('combobox', { name: 'Team mode' }).selectOption('both');
    await dialog.getByRole('button', { name: /Team settings/ }).click();
    await dialog.getByRole('combobox', { name: 'Max rounds' }).selectOption('1');
    const first = dialog.getByRole('textbox', { name: 'First message' });
    await first.fill('Check the workspace together.');
    await showAs(dialog.locator('p[title*="proj-47"]'), '~/projects/proj-47');
    await shot(dialog, 'new-chat-team');
    await first.press('Enter');
    await expect(dialog).toBeHidden();
    lead = (await page.getByRole('tab', { selected: true }).getAttribute('data-tab')) ?? undefined;
    await expect(
      page.getByText('Claude completed its team turn.', { exact: true }).last(),
    ).toBeVisible();
    await expect(
      page.getByText('Codex completed its team turn.', { exact: true }).last(),
    ).toBeVisible();
    const team = page.getByRole('region', { name: 'Agent team' });
    await expect(team.getByRole('combobox', { name: 'Team', exact: true })).toBeVisible();
    await loadRead(page);
    await page.mouse.move(0, 0);
    await shot(page, 'team-chat');

    // Analytics over the made-up history.
    await places.getByRole('button', { name: 'Analytics' }).click();
    const analytics = page.getByRole('region', { name: 'Analytics' });
    await expect(analytics.getByRole('figure', { name: 'Activity' })).toBeVisible();
    await expect(analytics.getByRole('region', { name: 'Usage by chat' })).toBeVisible();
    await loadRead(page);
    await page.mouse.move(0, 0);
    await shot(page, 'analytics');
  } finally {
    if (lead) {
      await serviceCall('chat.teamStop', { sessionId: lead });
      const { items } = await serviceCall<{ items: { agentPair?: { peerId: string } }[] }>(
        'sessions.summaries',
        { sessionIds: [lead] },
      );
      const peer = items[0]?.agentPair?.peerId;
      const ids = peer ? [lead, peer] : [lead];
      for (const id of ids) await serviceCall('chat.end', { sessionId: id });
      await serviceCall('chat.setBucket', { sessionIds: ids, bucket: 'archived' });
    }
    await serviceCall('mock.agentTeam', { enabled: false });
    await serviceCall('uiState.set', { key: teamKey, value: false });
    await serviceCall('uiState.set', { key: 'git.open', value: false });
    await serviceCall('uiState.set', { key: 'activity.open', value: true });
    await serviceCall('uiState.set', { key: 'workspaces', value: {} });
  }
});
