import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { ApiProvider } from '@/shared/api/provider';
import type { Decisions } from '@/shared/api/actions';
import type { NeedItem, NeedPost } from '@agentlab/core/inbox';
import type { Overview } from '@agentlab/core/hub';
import { AskProvider } from '@agentlab/ui';
import { ShellContext } from '@/shared/hooks/shell';
import NeedsYou from '@/features/inbox/screens/NeedsYou';

const need = (over: Partial<NeedItem>): NeedItem => ({
  key: over.title ?? '',
  tone: 'warn',
  icon: 'alert',
  badge: '',
  actor: null,
  ref: '',
  title: '',
  detail: '',
  since: null,
  actions: [],
  dismiss: null,
  notice: null,
  count: 1,
  to: null,
  who: '',
  companion: null,
  ...over,
});

const postOf = (label: string, url: string, body: Record<string, unknown>, primary = false): NeedPost => ({
  type: 'post',
  label,
  url,
  icon: null,
  body,
  confirm: null,
  primary,
});

const plan = need({
  key: 'docket:ask:ENG-12',
  badge: 'plan',
  actor: { kind: 'agent', name: 'netzero', avatar: '', agent: 'netzero', app: '' },
  ref: 'ENG-12',
  title: 'Retry failed webhook deliveries',
  detail: 'netzero’s plan is ready to approve',
  to: '/docket/ENG-12#ask',
});

const stopped = need({
  key: 'docket:resume:ENG-6250',
  badge: 'plan',
  ref: 'ENG-6250',
  title: 'Rate-limit the public API',
  detail: 'netzero’s run stopped after its plan was approved',
  actions: [postOf('Resume · back to work', '/api/docket/resume', { issue: 'ENG-6250' }, true)],
  dismiss: postOf('Dismiss', '/api/docket/dismiss-resume', { issue: 'ENG-6250' }),
  to: '/docket/ENG-6250',
});

const mention = need({
  key: 'docket:notice:7',
  tone: 'info',
  badge: 'mention',
  actor: { kind: 'person', name: 'Yosef', avatar: '', agent: '', app: '' },
  ref: 'ENG-9',
  title: 'Sign in with a passkey',
  detail: 'Yosef mentioned you: can you check Safari on iOS?',
  notice: { id: 7, read: false },
  dismiss: postOf('Dismiss', '/api/docket/dismiss-notice', { notice: 7 }),
  count: 0,
  to: '/docket/ENG-9#comment-c7',
});

const decisions = { stateOf: () => 'idle' } as unknown as Decisions;
const posted: { path: string; body: unknown }[] = [];

function show(needs: NeedItem[]) {
  const overview: Overview = { needs, snoozed: {} };
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      const path = new URL(url, 'http://hub.example.com').pathname;
      if (init?.method === 'POST') {
        posted.push({ path, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') });
        return Promise.resolve(Response.json({ message: 'Resumed: back to work, in the chat that holds its plan.' }));
      }
      const answers: Record<string, unknown> = { '/api/overview': overview, '/api/nav': { attention: 0, agents: [] } };
      const body = answers[path];
      return Promise.resolve(body === undefined ? Response.json({}, { status: 404 }) : Response.json(body));
    }),
  );
  render(
    <ApiProvider>
      <AskProvider>
        <ShellContext.Provider
          value={{
            openPalette: () => undefined,
            newIssue: () => undefined,
            decisions,
            sheetUp: () => undefined,
            picking: () => undefined,
            pageFoot: () => undefined,
          }}
        >
          <MemoryRouter>
            <NeedsYou />
          </MemoryRouter>
        </ShellContext.Provider>
      </AskProvider>
    </ApiProvider>,
  );
}

afterEach(() => {
  localStorage.clear(); // the tab and show-read the inbox keeps
  posted.length = 0;
});

describe('Needs you', () => {
  it('says all caught up, with the empty inbox, only when nothing is unread', async () => {
    show([{ ...mention, notice: { id: 7, read: true } }]);
    await expect(screen.findByText('All caught up')).resolves.toBeTruthy();
    expect(screen.getByText('No unread notifications')).toBeTruthy();
  });

  it('counts a notice as unread on Other only, and leaves Priority empty', async () => {
    show([mention]);
    await expect(screen.findByRole('radio', { name: 'Other 1' })).resolves.toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Priority' })).toBeTruthy();
    expect(screen.getByText('No unread notifications')).toBeTruthy();
  });

  it('a Docket plan is its own row: the issue, who asks what, and it opens at the ask', async () => {
    show([plan]);
    const row = await screen.findByRole('link', { name: /Retry failed webhook deliveries/ });
    expect(row.getAttribute('href')).toBe('/docket/ENG-12#ask');
    expect(within(row).getByText('ENG-12')).toBeTruthy();
    expect(within(row).getByText('netzero’s plan is ready to approve')).toBeTruthy();
    expect(within(row).getByText('Plan to approve')).toBeTruthy();
    expect(screen.queryByText('All caught up')).toBeNull();
  });

  it('a stopped run is one row with Resume and Dismiss, which act on its issue', async () => {
    show([stopped]);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume · back to work' }));
    await waitFor(() => {
      expect(posted).toEqual([{ path: '/api/docket/resume', body: { issue: 'ENG-6250' } }]);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => {
      expect(posted.at(-1)).toEqual({ path: '/api/docket/dismiss-resume', body: { issue: 'ENG-6250' } });
    });
  });

  it('a mention is under Other, unread until opened, and opening it reads it', async () => {
    show([mention]);
    fireEvent.click(await screen.findByRole('radio', { name: /^Other/ }));
    const row = await screen.findByRole('link', { name: /Sign in with a passkey/ });
    expect(row.getAttribute('href')).toBe('/docket/ENG-9#comment-c7');
    expect(within(row).getByText('Mentioned you, unread')).toBeTruthy();
    expect(within(row).getByText('Yosef mentioned you: can you check Safari on iOS?')).toBeTruthy();
    fireEvent.click(row);
    await waitFor(() => {
      expect(posted).toEqual([{ path: '/api/docket/mark-notice', body: { notice: 7, read: true } }]);
    });
  });
});
