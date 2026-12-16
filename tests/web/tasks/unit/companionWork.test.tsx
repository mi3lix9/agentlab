import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { ApiProvider } from '@/shared/api/provider';
import type { Companion, Task } from '@agentlab/core/hub-companions';
import { AskProvider } from '@agentlab/ui';
import { Toasts } from '#packages/ui/src/chrome.tsx';
import { WorkingRows } from '@/features/tasks/screens/companionWork';

const task = (over: Partial<Task>): Task =>
  ({
    id: 'C1:1.1',
    title: 'Review #6891',
    kind: 'review',
    requester: '',
    status: 'working',
    waiting: '',
    outcome: '',
    startedAt: 1,
    endedAt: null,
    slack: '',
    t3: '',
    poll: null,
    party: 'owner',
    phase: '',
    caseLink: '',
    items: [],
    route: null,
    capabilities: { copyAgain: { ok: false, reason: 'No copy.' }, stop: { ok: true } },
    view: { kind: 'task', phase: 'drafting' },
    ...over,
  }) as Task;

const companion = (mine: boolean, tasks: Task[]): Companion =>
  ({ name: 'leafy', display: 'Leafy', mine, tasks, app: 'slack' }) as unknown as Companion;

function show(d: Companion, refusal = '') {
  const posted: { url: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posted.push({
          url: new URL(url, 'http://hub.example.com').pathname,
          body: JSON.parse(typeof init.body === 'string' ? init.body : '{}'),
        });
        if (refusal) return Promise.resolve(Response.json({ error: refusal }, { status: 422 }));
        return Promise.resolve(Response.json({ message: 'Stopping it.' }));
      }
      return Promise.resolve(Response.json({}, { status: 404 }));
    }),
  );
  render(
    <ApiProvider>
      <AskProvider>
        <MemoryRouter>
          <WorkingRows d={d} />
        </MemoryRouter>
        <Toasts />
      </AskProvider>
    </ApiProvider>,
  );
  return posted;
}

describe('Working now: Stop', () => {
  it('a review has Stop review, asked first, then stops it', async () => {
    const posted = show(companion(true, [task({})]));
    fireEvent.click(screen.getByRole('button', { name: 'Review #6891: open' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Stop review' }));
    await expect(screen.findByText('Stop this review?')).resolves.toBeTruthy();
    expect(screen.getByText("Leafy won't pick it up again until you start it.")).toBeTruthy();
    expect(posted).toEqual([]); // nothing until it is confirmed
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    await vi.waitFor(() => {
      expect(posted).toEqual([{ url: '/api/companions/leafy/stop', body: { task: 'C1:1.1' } }]);
    });
    await screen.findByText('Stopping it.'); // its toast is up before the test ends
  });

  it('keeping it going sends nothing', async () => {
    const posted = show(companion(true, [task({})]));
    fireEvent.click(screen.getByRole('button', { name: 'Review #6891: open' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Stop review' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Keep it going' }));
    await vi.waitFor(() => {
      expect(screen.queryByText('Stop this review?')).toBeNull();
    });
    expect(posted).toEqual([]);
  });

  it('any other task says Stop task', async () => {
    show(companion(true, [task({ kind: 'task', title: 'Fix the build' })]));
    fireEvent.click(screen.getByRole('button', { name: 'Fix the build: open' }));
    await expect(screen.findByRole('menuitem', { name: 'Stop task' })).resolves.toBeTruthy();
  });

  it('a task the companion says cannot be stopped has no Stop', async () => {
    const t = task({
      t3: 'https://t3.example.com/chat',
      capabilities: {
        copyAgain: { ok: false, reason: 'No.' },
        stop: { ok: false, reason: 'That task is not running.' },
      },
    });
    show(companion(true, [t]));
    fireEvent.click(screen.getByRole('button', { name: 'Review #6891: open' }));
    await screen.findByRole('menuitem', { name: 'Open in T3' }); // the menu is open, with its other ways out
    expect(screen.queryByRole('menuitem', { name: 'Stop review' })).toBeNull();
  });

  it('a Stop the hub refuses says why, in a toast', async () => {
    show(companion(true, [task({})]), 'Nothing is running in it right now: it waits on an answer.');
    fireEvent.click(screen.getByRole('button', { name: 'Review #6891: open' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Stop review' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    await expect(screen.findByText('Nothing is running in it right now: it waits on an answer.')).resolves.toBeTruthy();
  });

  it("an admin looking at someone else's companion gets no Stop", () => {
    show(companion(false, [task({ t3: 'https://t3.example.com/chat' })]));
    fireEvent.click(screen.getByRole('button', { name: 'Review #6891: open' }));
    expect(screen.queryByRole('menuitem', { name: 'Stop review' })).toBeNull();
  });
});
