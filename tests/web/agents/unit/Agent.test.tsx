import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { ApiProvider } from '@/shared/api/provider';
import { go } from '@/shared/api/t3';
import type { Nav } from '@agentlab/core/hub';
import type { AgentPage } from '@agentlab/core/hub-agents';
import { AskProvider } from '@agentlab/ui';
import Agent from '@/features/agents/screens/Agent';
import Agents from '@/features/agents/screens/Agents';
import System from '@/features/stacks/screens/System';

const nav: Nav = {
  attention: 0,
  agents: [
    { name: 'host', up: true, state: 'online', mine: true, host: true, companions: [] },
    { name: 'sara', up: true, state: 'online', mine: true, companions: [] },
    { name: 'lab', up: false, state: 'offline', mine: false, companions: [] },
  ],
  allAgents: true,
  channels: true,
  system: [
    { key: 'jobs', path: '/jobs', label: 'Jobs' },
    { key: 'config', path: '/config', label: 'Configs' },
  ],
  display: true,
};

const hostPage: AgentPage = {
  agent: {
    name: 'host',
    online: true,
    state: 'online',
    mine: true,
    host: true,
    onboarded: true,
    accounts: [{ key: 'claude', label: 'Claude', signedIn: true, active: true, detail: '' }],
    links: { chat: 'http://box.example.com:7181/' },
    resources: { usedMB: 2048, limitMB: 65_536, running: [], waiting: [], paused: 0 },
  },
  up: true,
  companions: [],
  disk: null,
  owner: 'admin@example.com',
  mine: true,
};

const card = (name: string, online: boolean, extra: object = {}) => ({
  name,
  online,
  state: online ? 'online' : 'offline',
  ...extra,
});

// what the hub answers for each read these screens make
const answers: Record<string, unknown> = {
  '/api/nav': nav,
  '/api/now': { agents: [] },
  '/api/agents/host': hostPage,
  '/api/agents/host/devices': { devices: [] },
  '/api/agents/host/nudges': { nudges: [] },
  '/api/agents': {
    agents: [
      card('host', true, { host: true, mine: true, links: { chat: 'http://box.example.com:7181/' } }),
      card('sara', true, { mine: true }),
      card('lab', false, { mine: false }),
    ],
  },
  '/api/overview': {
    tiles: {
      agents: { online: 1, total: 2, link: true, off: [{ name: 'lab', state: 'offline' }] },
      host: { state: 'online' },
    },
    stacks: { rows: [] },
  },
};

function show(path: string, more: Record<string, unknown> = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const at = new URL(url, 'http://hub.example.com').pathname;
      const body = more[at] ?? answers[at];
      return Promise.resolve(body === undefined ? Response.json({}, { status: 404 }) : Response.json(body));
    }),
  );
  render(
    <ApiProvider>
      <AskProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/agents" element={<Agents />} />
            <Route path="/agents/:name" element={<Agent />} />
            <Route path="/system" element={<System />} />
          </Routes>
        </MemoryRouter>
      </AskProvider>
    </ApiProvider>,
  );
}

describe('failed chats', () => {
  const stuck = {
    agents: [
      {
        name: 'host',
        chat: '',
        chats: [],
        running: 0,
        background: 0,
        waiting: 0,
        done: 1,
        failed: 2,
        recovered: 1,
        limited: 0,
        resumesAt: null,
      },
    ],
  };
  const failed = {
    chats: [
      {
        thread: 't1',
        title: 'Bump dependencies',
        at: 1_790_000_000_000,
        reason: 'Your sign-in expired',
        background: false,
        since: 'failed',
        link: 't3code://threads/e/t1',
      },
      {
        thread: 't2',
        title: 'Fix the login test',
        at: 1_790_000_000_000,
        reason: 'It stopped',
        background: false,
        since: 'recovered',
        link: '',
      },
    ],
  };

  it('the Stuck card opens the list of what failed', async () => {
    show('/agents/host', { '/api/now': stuck });
    const card = await screen.findByRole('link', { name: /Stuck/ });
    expect(card.getAttribute('href')).toBe('/agents/host#failed');
    expect(within(card).getByText('1 failing · 1 recovered')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /still failing/ })).toBeNull(); // said once, by the card
  });

  it('while it works, Right now says what still fails', async () => {
    const busy = { agents: stuck.agents.map((a) => ({ ...a, running: 1 })) };
    show('/agents/host', { '/api/now': busy });
    const row = await screen.findByRole('link', { name: /1 chat still failing/ });
    expect(row.getAttribute('href')).toBe('/agents/host#failed');
    expect(screen.queryByRole('link', { name: /Stuck/ })).toBeNull();
  });

  it('lists each failed chat with why, apart from those that work again', async () => {
    show('/agents/host#failed', { '/api/now': stuck, '/api/agents/host/failed': failed });
    const row = await screen.findByRole('button', { name: /Bump dependencies/ });
    expect(within(row).getByText(/Your sign-in expired/)).toBeTruthy();
    expect(screen.getByText('Still failing · 1')).toBeTruthy();
    expect(screen.getByText('Working again · 1')).toBeTruthy();
    expect(screen.getByText(/^Recovered · failed/)).toBeTruthy();
  });

  it('a failed chat opens in the T3 app when one is paired, else on the web signed in', async () => {
    const tab = vi.spyOn(go, 'tab').mockReturnValue(true);
    const app = vi.spyOn(go, 'app').mockReturnValue(undefined);
    const apps = { agents: [{ agent: 'host', environment: 'e', phone: false, desktop: false }] };
    show('/agents/host#failed', { '/api/now': stuck, '/api/agents/host/failed': failed, '/api/t3-apps': apps });
    const row = await screen.findByRole('button', { name: /Bump dependencies/ });
    await vi.waitFor(() => {
      fireEvent.click(row);
      expect(tab).toHaveBeenCalledWith('/api/agents/host/t3?to=%2Fthreads%2Fe%2Ft1');
    });
    expect(app).not.toHaveBeenCalled();
  });
});

describe('running chats', () => {
  const at = Date.now();
  const chat = (n: number, extra: object = {}) => ({
    thread: `t${n}`,
    title: `Chat number ${n}`,
    since: at - 600_000 * n,
    waiting: false,
    background: false,
    link: `t3code://threads/e/t${n}`,
    ...extra,
  });
  const board = (chats: object[]) => ({
    agents: [
      {
        name: 'host',
        chat: 't3code://threads/e/t1',
        chats,
        running: chats.length,
        background: 0,
        waiting: 0,
        done: 6,
        failed: 0,
        recovered: 0,
        limited: 0,
        resumesAt: null,
      },
    ],
  });
  const apps = { agents: [{ agent: 'host', environment: 'e', phone: false, desktop: false }] };

  it('names each running chat with its state and how long, and opens that exact chat', async () => {
    const tab = vi.spyOn(go, 'tab').mockReturnValue(true);
    show('/agents/host', {
      '/api/now': board([chat(1), chat(2, { waiting: true })]),
      '/api/t3-apps': apps,
    });
    const row = await screen.findByRole('button', { name: /Chat number 2/ });
    expect(within(row).getByText('Waits on you · 20 min')).toBeTruthy();
    expect(within(screen.getByRole('button', { name: /Chat number 1/ })).getByText('Working · 10 min')).toBeTruthy();
    await vi.waitFor(() => {
      fireEvent.click(row);
      expect(tab).toHaveBeenCalledWith('/api/agents/host/t3?to=%2Fthreads%2Fe%2Ft2');
    });
  });

  it('the Working card names its one chat and opens it', async () => {
    const tab = vi.spyOn(go, 'tab').mockReturnValue(true);
    show('/agents/host', { '/api/now': board([chat(1)]), '/api/t3-apps': apps });
    const card = await screen.findByRole('button', { name: /^WorkingChat number 1/ });
    await vi.waitFor(() => {
      fireEvent.click(card);
      expect(tab).toHaveBeenCalledWith('/api/agents/host/t3?to=%2Fthreads%2Fe%2Ft1');
    });
  });

  it('shows five, then "+N more" for the list of all', async () => {
    show('/agents/host', { '/api/now': board([1, 2, 3, 4, 5, 6, 7].map((n) => chat(n))) });
    await screen.findByRole('button', { name: /Chat number 5/ });
    expect(screen.queryByRole('button', { name: /Chat number 6/ })).toBeNull();
    expect(screen.getByRole('link', { name: /\+2 more/ }).getAttribute('href')).toBe('/agents/host#running');
    expect(screen.getByRole('link', { name: /Working7 chats/ }).getAttribute('href')).toBe('/agents/host#running');
  });

  it('Agents names the work in your own agent’s row, and keeps counts for the rest', async () => {
    const mixed = board([chat(1), chat(2), chat(3)]);
    mixed.agents.push({ ...mixed.agents[0], name: 'sara', chats: [], running: 2 } as never);
    show('/agents', { '/api/now': mixed });
    const host = await screen.findByRole('region', { name: 'Host agent' });
    expect(within(host).getByText('3 chats · Chat number 1')).toBeTruthy();
    await expect(screen.findByText('2 chats working')).resolves.toBeTruthy(); // no names, never someone else's chats
    expect(screen.queryByText(/Chat number 2/)).toBeNull();
  });

  it('the Jobs row names the running jobs of its owner', async () => {
    const job = { agent: 'host', owned: true, state: 'active', title: 'Review app#11', queue: 'q', id: 'j1' };
    show('/agents/host', {
      '/api/now': board([]),
      '/api/jobs': { sources: [], jobs: [job, { ...job, id: 'j2', title: 'Restart chat' }], queues: [], schedules: [] },
      '/api/nav': { ...nav, system: [{ key: 'jobs', path: '/jobs', label: 'Jobs' }] },
    });
    await expect(screen.findByText('2 jobs running: Review app#11 +1')).resolves.toBeTruthy();
  });

  it('the full list has every chat', async () => {
    show('/agents/host#running', { '/api/now': board([1, 2, 3, 4, 5, 6, 7].map((n) => chat(n))) });
    await screen.findByRole('button', { name: /Chat number 7/ });
    expect(screen.getAllByRole('button', { name: /Chat number/ })).toHaveLength(7);
    expect(screen.queryByText(/more/)).toBeNull();
  });

  it('says nothing is running when nothing is', async () => {
    show('/agents/host#running', { '/api/now': board([]) });
    await expect(screen.findByText('Nothing running')).resolves.toBeTruthy();
  });

  it('names no chat on an agent that is not yours', async () => {
    const theirs = { ...hostPage, agent: { ...hostPage.agent, host: false }, mine: false };
    show('/agents/host', { '/api/agents/host': theirs, '/api/now': board([chat(1)]) });
    await screen.findByText('Right now');
    expect(screen.queryByText(/Chat number 1/)).toBeNull();
  });
});

describe('paused chats', () => {
  const idle = { chat: '', chats: [], running: 0, background: 0, waiting: 0, done: 0, failed: 0, recovered: 0 };
  const waiting = {
    agents: [
      { ...idle, name: 'host', limited: 3, resumesAt: 1_790_003_600_000 },
      { ...idle, name: 'sara', limited: 1, resumesAt: 1_790_003_600_000 },
    ],
  };
  const chat = {
    stopped: 1_790_000_000_000,
    resets_at: 1_790_003_600_000,
    background: false,
    companion: '',
    nudge: null,
  };
  const paused = {
    chats: [
      {
        ...chat,
        thread: 't1',
        title: 'Migrate the billing tables',
        run: 'r1',
        by: 'restart',
        link: 't3code://threads/e/t1',
        nudge: {
          run: 'r1',
          thread: 't1',
          title: 'Migrate the billing tables',
          stopped: 1_790_000_000_000,
          resets_at: 1_790_003_600_000,
          due: 1_790_003_660_000,
          state: 'scheduled',
          at: 1_790_000_000_000,
          tries: 0,
          note: '',
          by: 'schedule',
        },
      },
      {
        ...chat,
        thread: 'mcp:t2',
        title: 'Review example/app#12',
        run: 'r2',
        by: 'companion',
        companion: 'Leafy',
        background: true,
        link: '',
      },
      { ...chat, thread: 't3', title: 'Tidy the release notes', run: 'r3', by: 'you', link: 't3code://threads/e/t3' },
    ],
  };

  it('the Waiting on someone card opens the paused chats', async () => {
    show('/agents/host', { '/api/now': waiting });
    const card = await screen.findByRole('link', { name: /Waiting on someone/ });
    expect(card.getAttribute('href')).toBe('/agents/host#restarts');
    expect(within(card).getByText(/^3 chats paused for the usage limit/)).toBeTruthy();
  });

  it('on Agents, a paused agent of your own opens its paused chats', async () => {
    show('/agents', { '/api/now': waiting });
    const sara = await screen.findByRole('link', { name: /sara/ });
    await vi.waitFor(() => {
      expect(sara.getAttribute('href')).toBe('/agents/sara#restarts');
    });
    const host = screen.getByRole('region', { name: 'Host agent' });
    expect(
      within(host)
        .getAllByRole('link')
        .map((l) => l.getAttribute('href')),
    ).toContain('/agents/host#restarts');
  });

  it('lists each paused chat with when it resets and who continues it', async () => {
    show('/agents/host#restarts', { '/api/now': waiting, '/api/agents/host/paused': paused });
    await expect(screen.findByText('Paused · 3')).resolves.toBeTruthy();
    expect(screen.queryByText('Nothing paused now')).toBeNull();
    expect(screen.getByText(/^Continues at/)).toBeTruthy();
    expect(screen.getByText('Leafy continues it')).toBeTruthy();
    expect(screen.getByText('Nobody continues it: continue it yourself')).toBeTruthy();
    expect(screen.getAllByText(/^hit the limit .* · resets /)).toHaveLength(3);
    const app = vi.spyOn(go, 'app').mockReturnValue(undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(app).toHaveBeenCalledWith('t3code://threads/e/t3'); // another person's or not known yet: as before
    expect(screen.getByRole('button', { name: 'Migrate the billing tables options' })).toBeTruthy();
  });

  it('says nothing is paused when nothing is', async () => {
    show('/agents/host#restarts', { '/api/agents/host/paused': { chats: [] } });
    await expect(screen.findByText('Nothing paused now')).resolves.toBeTruthy();
  });
});

describe('the host agent', () => {
  it('has a page of its own: chat and pair, admins only, and none of a container agent’s parts', async () => {
    show('/agents/host');
    await expect(screen.findByText('Admins only · on this machine')).resolves.toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Host agent' })).toBeTruthy();
    const open = screen.getByRole('navigation', { name: 'Open' });
    expect(within(open).getByRole('button', { name: 'Chat' })).toBeTruthy();
    expect(
      within(open)
        .getAllByRole('link')
        .map((l) => l.textContent),
    ).toEqual(['Pair']);
    for (const gone of ['Terminal', 'Files', 'Browser', 'Companions', 'Containers', 'Docket', 'Config'])
      expect(screen.queryByText(gone)).toBeNull();
    await expect(screen.findByText('Its chats’ restarts')).resolves.toBeTruthy();
    expect(screen.getByText(/^[\d.]+ of 64 GB of this machine$/)).toBeTruthy();
    expect(screen.getByText('[host_agent] in cluster.toml')).toBeTruthy();
    expect(screen.getByRole('link', { name: /^Jobs/ }).getAttribute('href')).toBe('/jobs?where=agent%3Ahost');
    expect(document.querySelector('[data-mark="host"]')).not.toBeNull();
  });

  it('is a card above the people’s agents on Agents, and never counted among them', async () => {
    show('/agents');
    const host = await screen.findByRole('region', { name: 'Host agent' });
    expect(within(host).getByText('Root on this machine · manages agentlab')).toBeTruthy();
    const tab = vi.spyOn(go, 'tab').mockReturnValue(true);
    fireEvent.click(within(host).getByRole('button', { name: /Chat/ }));
    expect(tab).toHaveBeenCalledWith('http://box.example.com:7181/');
    expect(screen.getByText('1 of 2 agents online')).toBeTruthy();
    expect(screen.queryByText('Host')).toBeNull();
    expect(screen.queryByText('host')).toBeNull();
  });

  it('leaves your agents under Yours on Agents even when nobody else has one', async () => {
    const yours = { agents: [card('host', true, { host: true, mine: true }), card('sara', true, { mine: true })] };
    show('/agents', { '/api/agents': yours });
    const list = await screen.findByRole('list', { name: 'Yours' });
    expect(within(list).getByRole('link', { name: /^sara/ }).getAttribute('href')).toBe('/agents/sara');
    expect(screen.queryByRole('list', { name: 'Agents' })).toBeNull();
  });

  it('sits at the top of System, outside the agents’ count', async () => {
    show('/system');
    await expect(screen.findByRole('region', { name: 'Host agent' })).resolves.toBeTruthy();
    await expect(screen.findByText('1 of 2')).resolves.toBeTruthy();
  });
});
