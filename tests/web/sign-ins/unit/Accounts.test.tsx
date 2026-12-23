import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { ApiProvider } from '@/shared/api/provider';
import type { Flow } from '@agentlab/core/accounts';
import type { AccountsPage } from '@agentlab/core/hub-agents';
import { AskProvider } from '@agentlab/ui';
import Accounts from '@/features/sign-ins/screens/Accounts';

const flow = (key: string, name: string): Flow => ({
  key,
  name,
  hint: '',
  mode: 'default',
  signedIn: false,
  detail: '',
  active: false,
  url: '',
  code: '',
  done: false,
  screen: '',
});

const page = (over: Partial<AccountsPage> = {}): AccountsPage => ({
  agent: 'sara',
  owner: 'sara@example.com',
  notice: '',
  keys: [],
  ai: [flow('claude', 'Claude'), flow('codex', 'Codex')],
  github: { ...flow('github', 'GitHub'), mcpReady: false },
  tools: [],
  connectors: [],
  pool: { running: false, routes: { claude: false, codex: false }, accounts: [], flows: [] },
  devices: [],
  onboarding: { done: true, ready: false, steps: [] },
  browserUp: false,
  codeMode: false,
  claudeaiConnectors: false,
  codeIndex: { on: true, detail: '', notIndexed: [] },
  browserUrl: null,
  ...over,
});

// the hub's answers for the page; returns the actions the page posted
function show(data: AccountsPage) {
  const posted: Record<string, unknown>[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      const path = new URL(url, 'http://hub.example.com').pathname;
      if (init?.method === 'POST') {
        posted.push({ path, ...(JSON.parse(typeof init.body === 'string' ? init.body : '{}') as object) });
        return Promise.resolve(Response.json({ message: '' }));
      }
      const answers: Record<string, unknown> = {
        '/api/agents/sara/accounts': data,
        '/api/nav': { attention: 0, agents: [{ name: 'sara', up: true, state: 'online', mine: true, companions: [] }] },
      };
      const body = answers[path];
      return Promise.resolve(body === undefined ? Response.json({}, { status: 404 }) : Response.json(body));
    }),
  );
  render(
    <ApiProvider>
      <AskProvider>
        <MemoryRouter initialEntries={['/agents/sara/accounts']}>
          <Routes>
            <Route path="/agents/:name/accounts" element={<Accounts />} />
          </Routes>
        </MemoryRouter>
      </AskProvider>
    </ApiProvider>,
  );
  return posted;
}

describe('the Claude.ai connectors switch on the Accounts page', () => {
  it('is off by default, says what it does, and turning it on posts the action', async () => {
    const posted = show(page());
    const toggle = await screen.findByRole('switch', { name: 'Claude.ai connectors' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    screen.getByText(
      'Use your claude.ai account’s connectors in this agent’s Claude Code. Off: only agentlab’s connectors.',
    );
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(posted).toEqual([{ path: '/api/agents/sara/accounts/act', action: 'claudeai-connectors', on: true }]);
    });
  });

  it('shows on when the agent has it on, and turning it off posts the action', async () => {
    const posted = show(page({ claudeaiConnectors: true }));
    const toggle = await screen.findByRole('switch', { name: 'Claude.ai connectors' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(posted).toEqual([{ path: '/api/agents/sara/accounts/act', action: 'claudeai-connectors', on: false }]);
    });
  });
});
