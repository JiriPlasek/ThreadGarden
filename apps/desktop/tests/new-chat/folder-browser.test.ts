import type { FolderListing } from '@threadgarden/protocol';
import { render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import FolderBrowser from '../../src/lib/components/new-chat/FolderBrowser.svelte';
import { NAME_HINT, type ProjectsApi } from '../../src/lib/projects';

const listing = (path: string, parent: string | null, folders: FolderListing['folders'] = []) => ({
  path,
  parent,
  folders,
});

const fakeApi = (over: Partial<ProjectsApi> = {}): ProjectsApi =>
  ({
    list: vi.fn(async (p: string) => listing(p, null)),
    complete: vi.fn(async () => []),
    makeFolder: vi.fn(async (parent: string, name: string) => `${parent}/${name}`),
    ...over,
  }) as unknown as ProjectsApi;

const setup = (api: ProjectsApi, start = '/home/j') => {
  const onPick = vi.fn();
  const onCancel = vi.fn();
  render(FolderBrowser, { api, machineName: 'Ubuntu', start, onPick, onCancel });
  return { onPick, onCancel };
};

describe('FolderBrowser', () => {
  it('opens on start and lists folders with git marks', async () => {
    const api = fakeApi({
      list: vi.fn(async () =>
        listing('/home/j', '/home', [
          { name: 'plant', path: '/home/j/plant', git: true },
          { name: 'docs', path: '/home/j/docs', git: false },
        ]),
      ),
    });
    setup(api);
    expect(await screen.findByText('plant')).toBeTruthy();
    expect(api.list).toHaveBeenCalledWith('/home/j');
    expect(screen.getByText('Choose a folder on Ubuntu')).toBeTruthy();
    expect(screen.getAllByTestId('git-mark')).toHaveLength(1);
    expect((screen.getByLabelText('Path') as HTMLInputElement).value).toBe('/home/j');
  });

  it('typing a path and Enter loads it; Tab completes a single match', async () => {
    const api = fakeApi({ complete: vi.fn(async () => ['/srv/projects']) });
    setup(api);
    const box = (await screen.findByLabelText('Path')) as HTMLInputElement;
    await waitFor(() => expect(box.value).toBe('/home/j'));
    await userEvent.clear(box);
    await userEvent.type(box, '/srv/pro{Tab}');
    await waitFor(() => expect(box.value).toBe('/srv/projects'));
    expect(api.complete).toHaveBeenCalledWith('/srv/pro');
    await userEvent.type(box, '{Enter}');
    await waitFor(() => expect(api.list).toHaveBeenLastCalledWith('/srv/projects'));
  });

  it('Tab fills the longest common prefix of several matches', async () => {
    const api = fakeApi({ complete: vi.fn(async () => ['/srv/plant-a', '/srv/plant-b']) });
    setup(api);
    const box = (await screen.findByLabelText('Path')) as HTMLInputElement;
    await waitFor(() => expect(box.value).toBe('/home/j'));
    await userEvent.type(box, '{Tab}');
    await waitFor(() => expect(box.value).toBe('/srv/plant-'));
  });

  it(".. and breadcrumb use the service's parent, never a client-built path", async () => {
    const api = fakeApi({
      list: vi.fn(async (p: string) =>
        p === 'C:\\Users\\j' ? listing(p, 'C:\\Users') : listing(p, 'C:\\'),
      ),
    });
    setup(api, 'C:\\Users\\j');
    await userEvent.click(await screen.findByRole('button', { name: '..' }));
    await waitFor(() => expect(api.list).toHaveBeenLastCalledWith('C:\\Users'));
  });

  it('New folder makes it and opens it', async () => {
    const api = fakeApi({ makeFolder: vi.fn(async () => 'C:\\Users\\j\\fresh') });
    setup(api, 'C:\\Users\\j');
    await userEvent.click(await screen.findByRole('button', { name: 'New folder' }));
    await userEvent.type(screen.getByLabelText('Folder name'), 'fresh{Enter}');
    await waitFor(() => expect(api.makeFolder).toHaveBeenCalledWith('C:\\Users\\j', 'fresh'));
    await waitFor(() => expect(api.list).toHaveBeenLastCalledWith('C:\\Users\\j\\fresh'));
  });

  it('New folder with `my folder` shows the hint, not JSON', async () => {
    const api = fakeApi();
    setup(api);
    await userEvent.click(await screen.findByRole('button', { name: 'New folder' }));
    await userEvent.type(screen.getByLabelText('Folder name'), 'my folder{Enter}');
    expect(await screen.findByText(NAME_HINT)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.makeFolder).not.toHaveBeenCalled();
  });

  it('an error shows in place and keeps the last listing', async () => {
    const api = fakeApi({
      list: vi.fn(async (p: string) => {
        if (p === '/nope') throw new Error('No such folder');
        return listing(p, null, [{ name: 'plant', path: `${p}/plant`, git: false }]);
      }),
    });
    const { onPick } = setup(api);
    const box = (await screen.findByLabelText('Path')) as HTMLInputElement;
    await waitFor(() => expect(box.value).toBe('/home/j'));
    await screen.findByText('plant');
    await userEvent.clear(box);
    await userEvent.type(box, '/nope{Enter}');
    expect((await screen.findByRole('alert')).textContent).toContain('No such folder');
    expect(screen.getByText('plant')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Use this folder' }));
    expect(onPick).toHaveBeenCalledWith('/home/j');
  });

  it('a start that does not exist yet opens home instead, says so, and can be made there', async () => {
    const api = fakeApi({
      list: vi.fn(async (p: string) => {
        if (p === '/home/j/projects/shapez_mod') throw new Error('No such folder');
        return listing(p === '~' ? '/home/j' : p, '/home', [
          { name: 'projects', path: '/home/j/projects', git: false },
        ]);
      }),
    });
    const { onPick } = setup(api, '/home/j/projects/shapez_mod');
    const box = (await screen.findByLabelText('Path')) as HTMLInputElement;
    await waitFor(() => expect(box.value).toBe('/home/j'));
    expect(api.list).toHaveBeenCalledWith('~');
    expect(screen.getByText("/home/j/projects/shapez_mod doesn't exist yet")).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    const newFolder = screen.getByRole('button', { name: 'New folder' }) as HTMLButtonElement;
    expect(newFolder.disabled).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Use this folder' }));
    expect(onPick).toHaveBeenCalledWith('/home/j');
  });

  it('a start that does not exist, with home failing too, shows the error', async () => {
    const api = fakeApi({
      list: vi.fn(async () => {
        throw new Error('Permission denied');
      }),
    });
    setup(api, '/gone');
    expect((await screen.findByRole('alert')).textContent).toContain('Permission denied');
    expect(api.list).toHaveBeenCalledWith('~');
  });

  it('a slow older load never replaces a newer one', async () => {
    const pending: Record<string, (l: FolderListing) => void> = {};
    const api = fakeApi({
      list: vi.fn((p: string) =>
        p === '/home/j'
          ? Promise.resolve(
              listing(p, null, [
                { name: 'a', path: '/a', git: false },
                { name: 'b', path: '/b', git: false },
              ]),
            )
          : new Promise<FolderListing>((r) => (pending[p] = r)),
      ),
    });
    const { onPick } = setup(api);
    await userEvent.click(await screen.findByRole('button', { name: /^a$/ }));
    await userEvent.click(screen.getByRole('button', { name: /^b$/ }));
    pending['/b']!(listing('/b', null));
    const box = screen.getByLabelText('Path') as HTMLInputElement;
    await waitFor(() => expect(box.value).toBe('/b'));
    pending['/a']!(listing('/a', null));
    await new Promise((r) => setTimeout(r, 20));
    expect(box.value).toBe('/b');
    await userEvent.click(screen.getByRole('button', { name: 'Use this folder' }));
    expect(onPick).toHaveBeenCalledWith('/b');
  });

  const tabKey = (el: HTMLElement): boolean =>
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));

  it('Tab moves on from an empty box and after a completion with no matches', async () => {
    const api = fakeApi();
    setup(api);
    const box = (await screen.findByLabelText('Path')) as HTMLInputElement;
    await waitFor(() => expect(box.value).toBe('/home/j'));
    await userEvent.clear(box);
    expect(tabKey(box)).toBe(true);
    await userEvent.type(box, '/zzz');
    expect(tabKey(box)).toBe(false);
    await waitFor(() => expect(api.complete).toHaveBeenCalledWith('/zzz'));
    await new Promise((r) => setTimeout(r, 10));
    expect(tabKey(box)).toBe(true);
  });

  it('completion ignores case and never shortens what was typed', async () => {
    const api = fakeApi({
      complete: vi.fn(async () => ['C:\\Users\\Plant-a', 'C:\\Users\\plant-b']),
    });
    setup(api, 'C:\\');
    const box = (await screen.findByLabelText('Path')) as HTMLInputElement;
    await waitFor(() => expect(box.value).toBe('C:\\'));
    await userEvent.clear(box);
    await userEvent.type(box, 'c:\\users\\p{Tab}');
    await waitFor(() => expect(box.value).toBe('C:\\Users\\Plant-'));
  });

  it('Enter on an empty box loads nothing', async () => {
    const api = fakeApi();
    setup(api);
    const box = (await screen.findByLabelText('Path')) as HTMLInputElement;
    await waitFor(() => expect(box.value).toBe('/home/j'));
    await userEvent.clear(box);
    await userEvent.type(box, '{Enter}');
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it('Use this folder returns the current path; Cancel cancels', async () => {
    const api = fakeApi();
    const { onPick, onCancel } = setup(api);
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Use this folder' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Use this folder' }));
    expect(onPick).toHaveBeenCalledWith('/home/j');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalled();
  });

  it('opening New folder puts the cursor in its name box', async () => {
    setup(fakeApi());
    await userEvent.click(await screen.findByRole('button', { name: 'New folder' }));
    const name = await screen.findByLabelText('Folder name');
    expect(document.activeElement).toBe(name);
  });

  it('Tab moves on when the completion fails, rather than failing again each time', async () => {
    const api = fakeApi({
      complete: vi.fn(async () => {
        throw new Error('Permission denied');
      }),
    });
    setup(api);
    const box = (await screen.findByLabelText('Path')) as HTMLInputElement;
    await waitFor(() => expect(box.value).toBe('/home/j'));
    await userEvent.clear(box);
    await userEvent.type(box, '/locked');
    expect(tabKey(box)).toBe(false);
    expect((await screen.findByRole('alert')).textContent).toContain('Permission denied');
    expect(tabKey(box)).toBe(true);
    // Typing again tries again.
    await userEvent.type(box, 'x');
    expect(tabKey(box)).toBe(false);
  });

  it('clicking a folder that cannot be opened leaves the box unmarked', async () => {
    const api = fakeApi({
      list: vi.fn(async (p: string) => {
        if (p === '/home/j/locked') throw new Error('Permission denied');
        return listing(p, null, [{ name: 'locked', path: '/home/j/locked', git: false }]);
      }),
    });
    setup(api);
    const box = (await screen.findByLabelText('Path')) as HTMLInputElement;
    await userEvent.click(await screen.findByRole('button', { name: /locked/ }));
    expect((await screen.findByRole('alert')).textContent).toContain('Permission denied');
    expect(box.value).toBe('/home/j');
    expect(box.getAttribute('aria-invalid')).not.toBe('true');
  });

  it('a typed path that could not be opened is marked, until it is edited or another opens', async () => {
    const api = fakeApi({
      list: vi.fn(async (p: string) => {
        if (p === '/nope') throw new Error('No such folder');
        return listing(p, null);
      }),
    });
    setup(api);
    const box = (await screen.findByLabelText('Path')) as HTMLInputElement;
    await waitFor(() => expect(box.value).toBe('/home/j'));
    expect(box.getAttribute('aria-invalid')).not.toBe('true');
    await userEvent.clear(box);
    await userEvent.type(box, '/nope{Enter}');
    await screen.findByRole('alert');
    expect(box.value).toBe('/nope');
    expect(box.getAttribute('aria-invalid')).toBe('true');
    expect(box.getAttribute('aria-describedby')).toBe(screen.getByRole('alert').id);
    await userEvent.type(box, 'x');
    expect(box.getAttribute('aria-invalid')).not.toBe('true');
    await userEvent.clear(box);
    await userEvent.type(box, '/ok{Enter}');
    await waitFor(() => expect(box.value).toBe('/ok'));
    expect(box.getAttribute('aria-invalid')).not.toBe('true');
  });
});
