import { expect, test, type Page } from '@playwright/test';
import pkg from '../package.json' with { type: 'json' };
import { MOCK_PORT, MOCK_TOKEN, REMOTE_MOCK_PORT, REMOTE_PAIRING_CODE } from './env';
import { chatRow, openApp, remoteCall, resetTabs, serviceCall } from './helpers';

test.use({
  launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
});

const laptop = async (page: Page, deviceToken?: string) => {
  // Exercise the real AudioWorklet and the mock service. Stand in for the native speech engine.
  await page.addInitScript(
    ({ port, token, version, deviceToken }) => {
      Object.assign(window, {
        isTauri: true,
        __TAURI_INTERNALS__: {
          transformCallback: () => 1,
          unregisterCallback: () => {},
          metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
          invoke: async (cmd: string) => {
            if (cmd === 'service_connection')
              return { port, token, serviceVersion: version, appVersion: version };
            if (cmd === 'machine_token_get') return deviceToken ?? null;
            if (cmd === 'check_dictation') return { state: 'ready' };
            if (cmd === 'transcribe_audio') {
              if (deviceToken)
                await new Promise<void>((resolve) =>
                  window.addEventListener('finish-transcription', () => resolve(), { once: true }),
                );
              return 'Write a shopping list.';
            }
            if (cmd === 'plugin:event|listen') return 1;
            return null;
          },
        },
      });
    },
    { port: MOCK_PORT, token: MOCK_TOKEN, version: pkg.version, deviceToken },
  );
};

test('browse while recording from New chat and review Markdown in the original draft', async ({
  page,
}) => {
  await resetTabs();
  await laptop(page);
  await openApp(page);
  await page.keyboard.press('Control+n');
  const draft = page.getByRole('dialog', { name: /New chat/i });
  const first = draft.getByRole('textbox', { name: 'First message' });
  await first.fill('Remember');
  await expect(first).toContainText('Remember');
  await draft.getByRole('button', { name: 'Yap mode' }).click();
  const yap = page.getByRole('dialog', { name: 'Yap mode' });
  await expect(yap.getByText(/Recording 0:0[1-9]/)).toBeVisible();
  await yap.getByRole('button', { name: 'Minimize Yap mode' }).click();
  await expect(draft).toBeHidden();
  const places = page.getByRole('navigation', { name: 'Places' });
  await places.getByRole('button', { name: /^Archived/ }).click();
  await expect(page.getByRole('heading', { name: 'Archived' })).toBeVisible();
  await page.screenshot({ path: 'test-results/yap-minimized.png' });
  await page.getByRole('button', { name: /Restore Yap mode.*Recording/ }).click();
  await yap.getByRole('button', { name: 'Stop and make notes' }).click();
  const preview = yap.getByRole('region', { name: 'Markdown preview' });
  await expect(preview).toContainText('Write a shopping list.');
  await yap.getByRole('button', { name: 'Edit Markdown' }).click();
  const notes = '# Shopping list\n\n## Vegetables\n\n- Tomatoes\n- Carrots';
  const output = yap.getByRole('textbox', { name: 'Output' });
  await output.fill(notes);
  await expect(output).toHaveValue(notes);
  await yap.getByRole('button', { name: 'Preview' }).click();
  await expect(preview.getByRole('heading', { name: 'Vegetables' })).toBeVisible();
  await expect(preview.getByRole('listitem')).toHaveCount(2);
  await page.screenshot({ path: 'test-results/yap-preview.png' });
  await yap.getByRole('button', { name: 'Insert into draft' }).click();
  await expect(first).toContainText('Remember # Shopping list');
  await first.fill('');
  await page.keyboard.press('Escape');
  await expect(draft).toBeHidden();
  await places.getByRole('button', { name: /^Active/ }).click();
});

test('the laptop transcribes and the paired machine formats in its original chat', async ({
  page,
}) => {
  await resetTabs();
  const { machine, token } = await serviceCall<{ machine: { id: string }; token: string }>(
    'machines.pair',
    {
      address: '127.0.0.1',
      port: REMOTE_MOCK_PORT,
      code: REMOTE_PAIRING_CODE,
      deviceName: 'Laptop',
    },
  );
  const sessionId = 'session-19';
  try {
    await laptop(page, token);
    // Both mocks have this session ID. Check which connection really carries the request.
    const requests: { machine: string | null; params: unknown }[] = [];
    page.on('websocket', (ws) => {
      const target = new URL(ws.url()).searchParams.get('machine');
      ws.on('framesent', ({ payload }) => {
        if (typeof payload !== 'string' || !payload.includes('"chat.yap"')) return;
        const frame = JSON.parse(payload) as { method: string; params: unknown };
        if (frame.method === 'chat.yap') requests.push({ machine: target, params: frame.params });
      });
    });
    await page.goto('/');
    const places = page.getByRole('navigation', { name: 'Places' });
    const ubuntu = places.getByRole('group', { name: 'Ubuntu' });
    await ubuntu.getByRole('button', { name: 'tg-cli' }).click();
    await (await chatRow(page, sessionId)).click();
    await expect(page.getByTitle('Runs on Ubuntu')).toBeVisible();
    await page.getByRole('button', { name: 'Yap mode' }).click();
    const yap = page.getByRole('dialog', { name: 'Yap mode' });
    await expect(yap.getByText(/Recording 0:0[1-9]/)).toBeVisible();
    await yap.getByRole('button', { name: 'Minimize Yap mode' }).click();
    await places.getByRole('button', { name: /^Archived/ }).click();
    await page.getByRole('button', { name: /Restore Yap mode.*Ubuntu.*tg-cli/ }).click();
    await yap.getByRole('button', { name: 'Stop and make notes' }).click();
    await expect(yap.getByRole('progressbar', { name: 'Transcription progress' })).toBeVisible();
    expect(requests).toHaveLength(0);
    await page.screenshot({ path: 'test-results/yap-transcribing.png' });
    await page.evaluate(() => window.dispatchEvent(new Event('finish-transcription')));
    await expect(yap.getByRole('region', { name: 'Markdown preview' })).toContainText(
      'Write a shopping list.',
    );
    expect(requests).toEqual([
      {
        machine: machine.id,
        params: expect.objectContaining({
          sessionId,
          cwd: '/home/owner/tg-cli',
          transcript: 'Write a shopping list.',
          format: 'notes',
        }),
      },
    ]);
    await expect(yap.getByText(/Save a new file in .* on Ubuntu/)).toBeVisible();
    await yap.getByRole('button', { name: 'Insert into draft' }).click();
    const draft = page.getByRole('textbox', { name: 'Message' });
    await expect(draft).toContainText('Write a shopping list.');
    await draft.fill('');
  } finally {
    await page.close();
    await remoteCall('drafts.set', { key: sessionId, text: '' });
    await serviceCall('machines.remove', { machineId: machine.id, revoke: true });
    await resetTabs();
  }
});
