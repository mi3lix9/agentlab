import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiProvider } from '@/shared/api/provider';
import type { QaKit } from '@agentlab/core/qa-kits';
import { AskProvider } from '@agentlab/ui';
import { QaKitsGroup } from '@/features/sign-ins/screens/qaKits';

const MADE = new Date(2026, 11, 3).getTime();

const repo = (over: Partial<QaKit> = {}): QaKit => ({ repo: 'acme/web', reviews: 12, kit: null, run: null, ...over });
const made = { made: MADE, reviews: 12, upSeconds: 63, tools: [{ file: 'browser.mjs', what: 'a signed-in page' }] };

// the hub's answers; `post` answers the button, and the posted bodies are returned
function show(repos: QaKit[], post: () => Promise<Response> = () => Promise.resolve(Response.json({ message: '' }))) {
  const posted: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      const path = new URL(url, 'http://hub.example.com').pathname;
      if (init?.method === 'POST') {
        posted.push(JSON.parse(typeof init.body === 'string' ? init.body : '{}'));
        return post();
      }
      if (path === '/api/agents/sara/qa-kits') return Promise.resolve(Response.json({ repos }));
      return Promise.resolve(Response.json({}, { status: 404 }));
    }),
  );
  render(
    <ApiProvider>
      <AskProvider>
        <QaKitsGroup agent="sara" />
      </AskProvider>
    </ApiProvider>,
  );
  return posted;
}

const open = async () => {
  fireEvent.click(await screen.findByRole('button', { name: /acme\/web/ }));
};

describe('the QA kits group', () => {
  it('says so when no project has a repository', async () => {
    show([]);
    await expect(screen.findByText('No project with a GitHub repository')).resolves.toBeTruthy();
  });

  it.each([
    ['none yet', repo(), 'None yet · 12 reviews to learn from'],
    ['made', repo({ kit: made }), 'Made Dec 3 from 12 reviews · app up in 63 s'],
    ['made before kit.json', repo({ kit: { made: MADE, reviews: null, upSeconds: null, tools: [] } }), 'Made Dec 3'],
    [
      'being made',
      repo({ run: { state: 'making', since: Date.now() - 6 * 60_000, why: '', chat: '' } }),
      'Being made for 6 min',
    ],
    [
      'failed',
      repo({ kit: made, run: { state: 'failed', since: MADE, why: 'Its chat never ran.', chat: '' } }),
      'Failed: Its chat never ran.',
    ],
  ])('a repository with its kit %s says it in words', async (_name, data, words) => {
    show([data]);
    await expect(screen.findByText(words)).resolves.toBeTruthy();
  });

  it('opens a sheet with the tools and the chat, and the button shows it is working', async () => {
    let answer!: (r: Response) => void;
    const held = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    const posted = show(
      [repo({ kit: made, run: { state: 'ended', since: MADE, why: '', chat: 't3code://threads/e/t' } })],
      () => held,
    );
    await open();
    await expect(screen.findByText('browser.mjs')).resolves.toBeTruthy();
    expect(screen.getByText('Open the chat')).toBeTruthy();
    const button = screen.getByRole('button', { name: 'Make it again' });
    fireEvent.click(button);
    await waitFor(() => {
      expect(button.getAttribute('aria-busy')).toBe('true');
    });
    expect(posted).toEqual([{ action: 'make', repo: 'acme/web' }]);
    answer(Response.json({ message: '' }));
    await waitFor(() => {
      expect(button.getAttribute('aria-busy')).toBeNull();
    });
  });

  it('shows why it was refused where it was pressed', async () => {
    show([repo()], () => Promise.resolve(Response.json({ message: 'One at a time.' })));
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Make QA kit' }));
    await expect(screen.findByText('One at a time.')).resolves.toBeTruthy();
  });

  it('stops a kit being made', async () => {
    const posted = show([repo({ run: { state: 'making', since: Date.now(), why: '', chat: '' } })]);
    await open();
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    await waitFor(() => {
      expect(posted).toEqual([{ action: 'stop', repo: 'acme/web' }]);
    });
  });
});
