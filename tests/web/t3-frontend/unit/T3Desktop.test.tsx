import type { ReactElement } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { T3Desktop as Card } from '@agentlab/core/hub-system';
import { AskProvider } from '@agentlab/ui';
import { ApiProvider } from '@/shared/api/provider';
import { T3Desktop, T3DesktopLink } from '@/features/t3-frontend';
import { buildLook } from '@/features/t3-frontend/utils/look';

const ready: Card = {
  state: 'ready',
  url: 'http://box.example.com:7193',
  note: '',
  fingerprint: 'a1b2 c3d4 e5f6 0718 293a 4b5c',
  wanted: '0.1.16',
  t3: '0.1.16',
  release: 'r1',
  builtAt: 1_790_000_000_000,
  since: null,
  error: '',
  canRebuild: true,
};

const posts: string[] = [];

function show(card: Card, Part: () => ReactElement | null = T3Desktop) {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      const at = new URL(url, 'http://hub.example.com').pathname;
      if (init?.method === 'POST') {
        posts.push(at);
        return Promise.resolve(Response.json({ ok: true, message: 'Building; the card shows it.' }));
      }
      return Promise.resolve(at === '/api/t3-frontend' ? Response.json(card) : Response.json({}, { status: 404 }));
    }),
  );
  render(
    <ApiProvider>
      <AskProvider>
        <MemoryRouter>
          <Part />
        </MemoryRouter>
      </AskProvider>
    </ApiProvider>,
  );
}

afterEach(() => {
  posts.length = 0;
});

describe('Use in T3 desktop', () => {
  it('gives the address and the fingerprint to compare, and the three steps', async () => {
    show(ready);
    await expect(screen.findByText('Use in T3 desktop')).resolves.toBeTruthy();
    expect(screen.getByText('http://box.example.com:7193')).toBeTruthy();
    expect(screen.getByText('a1b2 c3d4 e5f6 0718 293a 4b5c')).toBeTruthy();
    expect(screen.getByText('Built for T3 0.1.16')).toBeTruthy();
    expect(screen.getByText(/View → Use Custom Frontend…/)).toBeTruthy();
    expect(screen.getByText(/^2\. Paste the address/)).toBeTruthy();
    expect(screen.getByText(/^3\. Check that the fingerprint T3 shows/)).toBeTruthy();
    expect(screen.getByText(/Trust and Use/)).toBeTruthy();
    expect(screen.getByText(/Restore Bundled Frontend/)).toBeTruthy();
  });

  it('copies the address and says it is copied', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator) as Navigator, { clipboard: { writeText } }));
    show(ready);
    fireEvent.click(await screen.findByRole('button', { name: 'Copy address' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('http://box.example.com:7193');
    });
    await expect(screen.findByRole('button', { name: 'Copy address: copied' })).resolves.toBeTruthy();
  });

  it('copies the fingerprint on its own', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator) as Navigator, { clipboard: { writeText } }));
    show(ready);
    fireEvent.click(await screen.findByRole('button', { name: 'Copy fingerprint' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('a1b2 c3d4 e5f6 0718 293a 4b5c');
    });
  });

  it('has no fingerprint to copy before the first build made one', async () => {
    show({ ...ready, state: 'none', fingerprint: '' });
    await screen.findByText('Made with the first build');
    expect(screen.queryByRole('button', { name: 'Copy fingerprint' })).toBeNull();
  });

  it('Rebuild asks the hub for a build, for an admin', async () => {
    show(ready);
    fireEvent.click(await screen.findByRole('button', { name: 'Rebuild' }));
    await waitFor(() => {
      expect(posts).toEqual(['/api/t3-frontend/build']);
    });
  });

  it('has no Rebuild for anyone else, and none while a build runs', async () => {
    show({ ...ready, canRebuild: false });
    await screen.findByText('Use in T3 desktop');
    expect(screen.queryByRole('button', { name: 'Rebuild' })).toBeNull();
  });

  it('shows a build in progress, with its button off', async () => {
    show({ ...ready, state: 'building', since: Date.now() - 5000 });
    await expect(screen.findByText('Building for T3 0.1.16')).resolves.toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Building…' }).disabled).toBe(true);
  });

  it('says plainly when the release has no overlay yet', async () => {
    show({
      ...ready,
      state: 'failed',
      t3: '',
      release: '',
      builtAt: null,
      fingerprint: '',
      error: 'the T3 frontend overlay is not in this release yet',
    });
    await expect(screen.findByText('Not built yet')).resolves.toBeTruthy();
    expect(screen.getByText('the T3 frontend overlay is not in this release yet')).toBeTruthy();
    expect(screen.getByText('Made with the first build')).toBeTruthy();
  });

  it('shows nothing where this hub does not serve it', async () => {
    show({ ...ready, state: 'off', url: '' });
    await waitFor(() => {
      expect(screen.queryByText('Use in T3 desktop')).toBeNull();
    });
  });
});

describe('where the address cannot be used as it is', () => {
  it('says plainly why an access method cannot serve it, with no address or steps', async () => {
    const why = "The T3 desktop app loads only private addresses, so a public name behind a sign-in can't serve it.";
    show({ ...ready, state: 'off', url: '', note: why });
    await expect(screen.findByText(why)).resolves.toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Copy address' })).toBeNull();
    expect(screen.queryByText(/View → Use Custom Frontend…/)).toBeNull();
  });

  it('keeps the address and adds the note when plain http is all there is', async () => {
    show({ ...ready, note: 'Plain http: the hub’s pages inside T3 need HTTPS.' });
    await expect(screen.findByText('Plain http: the hub’s pages inside T3 need HTTPS.')).resolves.toBeTruthy();
    expect(screen.getByText('http://box.example.com:7193')).toBeTruthy();
  });
});

describe('the build’s row', () => {
  const NOW = 1_790_000_100_000;

  it('says what is served, what is happening and why it failed', () => {
    expect(buildLook(ready, NOW)).toMatchObject({ icon: 'check', tone: 'ok', title: 'Built for T3 0.1.16' });
    expect(buildLook({ ...ready, state: 'building', since: NOW - 1000 }, NOW)).toMatchObject({
      tone: 'info',
      title: 'Building for T3 0.1.16',
    });
    expect(buildLook({ ...ready, state: 'failed', t3: '0.1.9', error: 'no space' }, NOW)).toMatchObject({
      tone: 'bad',
      title: 'Build failed',
      detail: 'Still serving T3 0.1.9',
    });
    expect(buildLook({ ...ready, state: 'failed', t3: '', error: 'no space' }, NOW).detail).toBe(
      'Nothing to serve yet',
    );
    expect(buildLook({ ...ready, state: 'none', t3: '' }, NOW)).toMatchObject({
      title: 'Not built yet',
      detail: 'Waiting to build for T3 0.1.16',
    });
    expect(buildLook({ ...ready, state: 'none', t3: '', wanted: '' }, NOW).detail).toBe(
      'Waiting for an agent to report its T3 version',
    );
  });
});

describe('the row on Needs you', () => {
  it('opens the card on System', async () => {
    show(ready, T3DesktopLink);
    const row = await screen.findByRole('link', { name: /Use in T3 desktop/ });
    expect(row.getAttribute('href')).toBe('/system#t3-desktop');
  });

  it('is not there where this hub does not serve it, nor inside the desktop’s frame', async () => {
    show({ ...ready, state: 'off', url: '' }, T3DesktopLink);
    await waitFor(() => {
      expect(screen.queryByText('Use in T3 desktop')).toBeNull();
    });
  });

  it('is not there inside the desktop’s frame', async () => {
    window.history.replaceState(null, '', '/?embed=t3');
    try {
      show(ready, T3DesktopLink);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 50);
      });
      expect(screen.queryByText('Use in T3 desktop')).toBeNull();
    } finally {
      sessionStorage.clear();
      window.history.replaceState(null, '', '/');
    }
  });
});
