import {
  FILES_CAPABILITY,
  GIT_CAPABILITY,
  PULL_REQUESTS_CAPABILITY,
  type PullRequest,
  type PullRequests,
} from '@threadgarden/protocol';
import { fireEvent, screen, waitFor, within } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';
import { renderChat } from '../files/chat-harness';
import { GitStub } from '../git/stub';
import { fill } from '../interaction/helpers';
import { RpcFail } from '../service/fake-ws';

vi.mock('../../src/lib/editor/load', () => import('../files/fake-editor'));
vi.mock('@xterm/xterm', () => import('../chat/fake-xterm'));
vi.mock('@xterm/addon-fit', () => import('../chat/fake-xterm'));

const request: PullRequest = {
  number: 12,
  title: 'First',
  author: 'author',
  head: 'feat/tidy',
  base: 'main',
  fork: false,
  draft: false,
  updatedAt: Date.now(),
  files: 1,
  additions: 3,
  deletions: 2,
  checks: 'pending',
  review: 'required',
};
const response: PullRequests = {
  repository: 'Wobble/Example',
  defaultBranch: 'main',
  total: 3,
  requests: [
    { ...request, number: 10, title: 'From a fork', fork: true, draft: true },
    {
      ...request,
      number: 11,
      title: 'Mentioned',
      head: 'feature',
      checks: 'passed',
      review: 'approved',
    },
    { ...request, checks: 'failed', review: 'changes' },
  ],
};
const open = async (handler: () => unknown, supported = true) => {
  const stub = new GitStub({ files: { 'a.ts': 'hello' }, branch: 'feat/tidy', origin: true });
  const env = await renderChat({
    capabilities: [
      'remote',
      FILES_CAPABILITY,
      GIT_CAPABILITY,
      ...(supported ? [PULL_REQUESTS_CAPABILITY] : []),
    ],
    items: [
      {
        id: 'one',
        kind: 'user',
        text: 'https://github.com/wobble/example/pull/11 and https://github.com/other/example/pull/10',
      },
    ],
  });
  stub.serve(env.server);
  env.server.handlers['github.pullRequests'] = handler;
  await fireEvent.click(screen.getByRole('button', { name: 'Git panel' }));
  await screen.findByRole('button', { name: /^History/ });
  return env.server;
};
const click = async (name: string | RegExp) =>
  fireEvent.click(await screen.findByRole('button', { name }));
const field = () => screen.getByRole('textbox', { name: /^Message/ }) as HTMLDivElement;

it('loads only on demand, flags PRs from the chat and branch, and opens targeted links', async () => {
  const server = await open(() => response);
  expect(server.calls('github.pullRequests')).toHaveLength(0);
  await click('Pull requests');
  const list = await screen.findByRole('list', { name: 'Open pull requests' });
  const rows = within(list).getAllByRole('listitem');
  expect(rows.map((li) => li.querySelector('button')?.textContent?.trim())).toEqual([
    'First',
    'Mentioned',
    'From a fork',
  ]);
  expect(within(rows[0]!).getByText('This branch')).toBeTruthy();
  expect(within(rows[1]!).getByText('In chat')).toBeTruthy();
  expect(within(rows[2]!).queryByText(/In chat|This branch/)).toBeNull();
  expect(within(rows[2]!).getByText('Draft')).toBeTruthy();
  expect(within(rows[0]!).getByText('Changes requested')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'New pull request' })).toBeNull();
  expect(server.calls('github.pullRequests')[0]?.params).toEqual({ sessionId: 's1' });

  const browser = vi.spyOn(window, 'open').mockReturnValue(null);
  try {
    await click('First');
    await click('Checks failed');
    await fireEvent.click(within(rows[0]!).getByTitle('Open changed files for #12'));
    expect(browser.mock.calls.map(([url]) => url)).toEqual([
      'https://github.com/Wobble/Example/pull/12',
      'https://github.com/Wobble/Example/pull/12/checks',
      'https://github.com/Wobble/Example/pull/12/files',
    ]);
  } finally {
    browser.mockRestore();
  }

  await click('Refresh Git');
  await waitFor(() => expect(server.calls('git.status').length).toBeGreaterThan(1));
  expect(server.calls('github.pullRequests')).toHaveLength(1);
  await click('Refresh pull requests');
  await waitFor(() => expect(server.calls('github.pullRequests')).toHaveLength(2));
});

it('appends a plain review request without sending, replacing text or inserting PR metadata', async () => {
  const server = await open(() => response);
  await fill(field(), 'Also check the tests.');
  await click('Pull requests');
  await click('Draft review request for #12');
  await waitFor(() =>
    expect(field().textContent).toContain('Review https://github.com/Wobble/Example/pull/12'),
  );
  expect(field().textContent).toContain('Also check the tests.');
  expect(field().textContent).not.toContain('First');
  expect(document.activeElement).toBe(field());
  expect(server.calls('chat.send')).toHaveLength(0);
});
it('shows actionable errors, rejects bad URLs and can retry', async () => {
  const server = await open(() => {
    throw new RpcFail('GH_NOT_READY', 'Install GitHub CLI.');
  });
  await click('Pull requests');
  await screen.findByText('Install GitHub CLI.');
  server.handlers['github.pullRequests'] = () => ({
    ...response,
    repository: 'example.com@evil.example/a',
  });
  await click('Refresh pull requests');
  await screen.findByText('Invalid pull request list.');
  server.handlers['github.pullRequests'] = () => ({ ...response, requests: [], total: 0 });
  await click('Refresh pull requests');
  await screen.findByText('No open pull requests.');
});
it('keeps the existing Git panel on older hosts', async () => {
  const server = await open(() => response, false);
  expect(screen.queryByRole('button', { name: 'Pull requests' })).toBeNull();
  expect(server.calls('github.pullRequests')).toHaveLength(0);
});

it('opens a comparison on GitHub for a published branch without an open PR', async () => {
  await open(() => ({ ...response, requests: [], total: 0 }));
  await click('Pull requests');
  const browser = vi.spyOn(window, 'open').mockReturnValue(null);
  try {
    await click('New pull request');
    expect(browser.mock.calls[0]?.[0]).toBe(
      'https://github.com/Wobble/Example/compare/main...feat%2Ftidy?expand=1',
    );
  } finally {
    browser.mockRestore();
  }
});
