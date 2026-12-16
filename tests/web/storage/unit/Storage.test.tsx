import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { ApiProvider } from '@/shared/api/provider';
import type { Decisions } from '@/shared/api/actions';
import type { Storage as Data } from '@agentlab/core/hub-system';
import { AskProvider } from '@agentlab/ui';
import { ShellContext } from '@/shared/hooks/shell';
import Storage from '@/features/storage/screens/Storage';

const GB = 2 ** 30;
type Budget = NonNullable<Data['budget']>;

const budget = (used: number, level: Budget['level'], buildCache = 2, wsl: Budget['wsl'] = null): Budget => ({
  at: Date.now() - 60_000,
  budget: 100 * GB,
  used: used * GB,
  pct: used,
  pool: level,
  level: wsl && wsl.level !== 'ok' ? wsl.level : level,
  wsl,
  parts: [
    { key: 'pool', label: 'Agents', bytes: (used - buildCache) * GB, cap: 72 * GB, inPool: true },
    { key: 'backups', label: 'Backups', bytes: 0, cap: 3 * GB, inPool: true },
    { key: 'build-cache', label: 'Build cache', bytes: buildCache * GB, cap: 4 * GB, inPool: true },
    { key: 'images', label: 'Docker images (outside the pool)', bytes: 9 * GB, cap: 0, inPool: false },
  ],
});

function show(over: Partial<Data>) {
  const data: Data = { reported: true, mode: 'shared', manage: true, people: [], events: [], ...over };
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const path = new URL(url, 'http://hub.example.com').pathname;
      const answers: Record<string, unknown> = { '/api/storage': data, '/api/nav': { attention: 0, agents: [] } };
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
            decisions: { stateOf: () => 'idle' } as unknown as Decisions,
            sheetUp: () => undefined,
            picking: () => undefined,
            pageFoot: () => undefined,
          }}
        >
          <MemoryRouter>
            <Storage />
          </MemoryRouter>
        </ShellContext.Provider>
      </AskProvider>
    </ApiProvider>,
  );
}

test('the disk budget: the pool is the one number, every part in it against its share, images apart', async () => {
  show({ budget: budget(71, 'ok'), pool: { size: 100 * GB, used: 50 * GB, avail: 50 * GB } });
  await expect(screen.findByText('71 GB of 100 GB used · 71%')).resolves.toBeTruthy(); // the headline
  expect(screen.getByText('71 GB of 100 GB used')).toBeTruthy();
  expect(screen.queryByText('Agents pool')).toBeNull(); // no second, contradicting total
  expect(screen.queryByText(/% used · .* free/)).toBeNull();
  expect(screen.getByText('29 GB left')).toBeTruthy();
  expect(screen.getByRole('meter', { name: 'Budget used' }).getAttribute('aria-valuenow')).toBe('71');
  const pool = screen.getByText('Agents').closest('ul') as HTMLElement;
  expect(within(pool).getByText('Backups')).toBeTruthy();
  expect(within(pool).getByText('Build cache')).toBeTruthy();
  expect(within(pool).getAllByText(/^Share /)).toHaveLength(3);
  const outside = screen.getByText('Docker images (outside the pool)').closest('ul') as HTMLElement;
  expect(within(outside).getByText('Current and previous only')).toBeTruthy();
  expect(screen.getByText(/not part of the pool's %/)).toBeTruthy();
  expect(screen.queryByText(/Over its share/)).toBeNull();
  expect(screen.queryByText('WSL disk')).toBeNull(); // off WSL
});

test('past 95% it says new work is paused, and flags a part over its share', async () => {
  show({ budget: budget(96, 'block', 6) });
  await expect(screen.findByText('Full: new work paused')).resolves.toBeTruthy();
  expect(screen.getByText(/^New builds and heavy jobs are paused until space is freed\./)).toBeTruthy();
  expect(screen.getByText('Over its share of 4 GB')).toBeTruthy();
});

test('the WSL disk is its own line, with its own level', async () => {
  const wsl = { size: 120 * GB, used: 117 * GB, free: 3 * GB, pct: 97.5, level: 'block' as const };
  show({ budget: budget(40, 'ok', 2, wsl) });
  await expect(screen.findByText('WSL disk')).resolves.toBeTruthy();
  expect(screen.getByText('3.0 GB free')).toBeTruthy();
  expect(screen.getByText('98%')).toBeTruthy();
  expect(screen.getByText('60 GB left')).toBeTruthy(); // the pool itself is fine
  expect(screen.getByText('New builds and heavy jobs are paused until space is freed.')).toBeTruthy();
});

test('before the first measurement it says it is measuring', async () => {
  show({ pool: { size: 100 * GB, used: 50 * GB, avail: 50 * GB } });
  await expect(screen.findByText('Every few minutes')).resolves.toBeTruthy();
  expect(screen.queryByText('Agents pool')).toBeNull(); // the budget is the one number, even before it is measured
  expect(screen.queryByRole('meter')).toBeNull();
});

test('only those who manage storage see the budget', async () => {
  show({ manage: false, budget: budget(71, 'ok') });
  await expect(screen.findByText('Where the space goes')).resolves.toBeTruthy();
  expect(screen.queryByText('Disk budget')).toBeNull();
});
