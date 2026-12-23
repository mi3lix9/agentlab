import { fireEvent, render, screen } from '@testing-library/react';
import { ApiProvider } from '@/shared/api/provider';
import type { Connector } from '@agentlab/core/accounts';
import type { ComputerPage } from '@agentlab/core/hub-computer';
import { installCommand } from '@agentlab/core/local-rules';
import { AskProvider } from '@agentlab/ui';
import { Toasts } from '#packages/ui/src/chrome.tsx';
import { copyText } from '@/shared/hooks/act';
import { ConnectComputer } from '@/features/pairing/screens/connectComputer';
import { AddConnector, ConnectorRow } from '@/features/sign-ins/screens/signIns';

vi.mock('@/shared/hooks/act', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  copyText: vi.fn<(text: string, what?: string) => Promise<void>>(() => Promise.resolve()),
}));

const RELAY = 'https://relay.example.com';
const now = () => Date.now();
const waiting = (over: Partial<ComputerPage> = {}): ComputerPage => ({
  relay: RELAY,
  pairing: { code: 'ABCD-2345', expiresMs: now() + 900_000 },
  computer: null,
  ...over,
});
const laptop = (over: Partial<NonNullable<ComputerPage['computer']>> = {}): ComputerPage => ({
  relay: RELAY,
  pairing: null,
  computer: {
    name: 'laptop',
    address: `${RELAY}/local/0123456789abcdef/mcp`,
    token: 'ab'.repeat(32),
    online: true,
    seenMs: now() - 5000,
    why: '',
    ...over,
  },
});

// the hub, as the sheet sees it: what GET answers (changeable), and every POST made
function hub(page: ComputerPage) {
  const state = { page, posted: [] as { url: string; body: unknown }[] };
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        state.posted.push({ url, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') });
        if (url.endsWith('/computer/pair')) state.page = { ...state.page, pairing: waiting().pairing };
        const said = url.endsWith('/accounts/act') ? '' : state.page; // '' is done, a word there is a refusal
        return Promise.resolve(Response.json({ ok: true, message: said }));
      }
      return Promise.resolve(Response.json(state.page));
    }),
  );
  return state;
}

function open() {
  render(
    <ApiProvider>
      <AskProvider>
        <ConnectComputer agent="sara" />
        <Toasts />
      </AskProvider>
    </ApiProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: /Connect your computer/ }));
}

describe('connect your computer with one command', () => {
  it('shows the command for the chosen system, with the hub, the agent and the one-time code in it', async () => {
    hub(waiting());
    open();
    fireEvent.click(await screen.findByRole('radio', { name: 'Linux' }));
    const args = { hub: RELAY, agent: 'sara', code: 'ABCD-2345' };
    await expect(screen.findByText(installCommand('linux', args))).resolves.toBeTruthy();
    expect(screen.getByText('Run this in a terminal')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Windows' }));
    expect(screen.getByText(installCommand('windows', args).replace(/\s+/g, ' '))).toBeTruthy();
    expect(screen.getByText('Run this in PowerShell')).toBeTruthy();
    // no prompts to warn about, no tunnel to choose: just the wait
    expect(screen.getByText('Waiting for your computer…')).toBeTruthy();
    expect(screen.queryByText(/Tailscale|ngrok|Set it up by hand/)).toBeNull();
  });

  it('Copy copies the command exactly as shown', async () => {
    hub(waiting());
    open();
    fireEvent.click(await screen.findByRole('radio', { name: 'macOS' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Copy: Run this in a terminal' }));
    expect(copyText).toHaveBeenCalledWith(
      installCommand('mac', { hub: RELAY, agent: 'sara', code: 'ABCD-2345' }),
      'Command copied',
    );
  });

  it('makes a code on its own when there is none, so the command is there as the sheet opens', async () => {
    const h = hub(waiting({ pairing: null }));
    open();
    await expect(screen.findByText('Waiting for your computer…')).resolves.toBeTruthy();
    expect(h.posted).toEqual([{ url: '/api/agents/sara/computer/pair', body: {} }]);
  });

  it('says when a code has expired and gets a new command', async () => {
    const h = hub(waiting({ pairing: { code: 'ABCD-2345', expiresMs: now() - 5000 } }));
    open();
    await expect(screen.findByText('That code expired')).resolves.toBeTruthy();
    // the dead command is not shown, and the new one is the first thing
    expect(screen.queryByText(/ABCD-2345/)).toBeNull();
    expect(screen.queryByRole('button', { name: /^Copy/ })).toBeNull();
    const fresh = screen.getByRole('button', { name: /Get a new command/ });
    const note = screen.getByText('That code expired');
    expect(fresh.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Get a new command/ }));
    await vi.waitFor(() => {
      expect(h.posted).toContainEqual({ url: '/api/agents/sara/computer/pair', body: {} });
    });
  });

  it('says so when this hub has no public address for computers', async () => {
    const h = hub({ relay: '', pairing: null, computer: null });
    open();
    await expect(screen.findByText('Not set up on this hub yet')).resolves.toBeTruthy();
    expect(h.posted).toEqual([]);
  });

  it('says so when the hub can’t be reached', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json({ error: 'The hub is down' }, { status: 500 }))),
    );
    open();
    await expect(screen.findByText('Can’t reach the hub')).resolves.toBeTruthy();
  });
});

describe('a connected computer', () => {
  it('shows it connected with the connector address and token to copy', async () => {
    hub(laptop());
    open();
    await expect(screen.findByText('Connected')).resolves.toBeTruthy();
    expect(screen.getByText(/laptop · seen just now/)).toBeTruthy();
    expect(screen.getByText(`${RELAY}/local/0123456789abcdef/mcp`)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Copy: Connector address' }));
    expect(copyText).toHaveBeenCalledWith(`${RELAY}/local/0123456789abcdef/mcp`, 'Address copied');
    fireEvent.click(screen.getByRole('button', { name: 'Copy: Token' }));
    expect(copyText).toHaveBeenCalledWith('ab'.repeat(32), 'Token copied');
  });

  it('says offline when it has not reported lately, and why when it can’t be reached through the hub', async () => {
    hub(laptop({ online: false, seenMs: now() - 3_600_000 }));
    open();
    await expect(screen.findByText('Offline')).resolves.toBeTruthy();
    expect(screen.getByText(/reconnects by itself/)).toBeTruthy();
  });

  it('says why the hub can’t reach it', async () => {
    hub(laptop({ why: 'nothing answers at the tunnel' }));
    open();
    await expect(screen.findByText('Not answering through the hub')).resolves.toBeTruthy();
    expect(screen.getByText('nothing answers at the tunnel')).toBeTruthy();
  });

  it('Add to the agent adds the connector with its address and token in one tap', async () => {
    const h = hub(laptop());
    open();
    fireEvent.click(await screen.findByRole('button', { name: /Add to sara/ }));
    await vi.waitFor(() => {
      expect(h.posted).toContainEqual({
        url: '/api/agents/sara/accounts/act',
        body: {
          action: 'mcp-custom',
          name: 'laptop',
          url: `${RELAY}/local/0123456789abcdef/mcp`,
          token: 'ab'.repeat(32),
        },
      });
    });
    await screen.findByText('laptop added for Claude and Codex. Start a new chat to use it.');
  });

  it('Forget asks, then forgets it', async () => {
    const h = hub(laptop());
    open();
    fireEvent.click(await screen.findByRole('button', { name: /Forget this computer/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Forget' }));
    await vi.waitFor(() => {
      expect(h.posted).toContainEqual({ url: '/api/agents/sara/computer/forget', body: {} });
    });
  });

  it('a different computer gets a new command, and Keep goes back to this one', async () => {
    const h = hub(laptop());
    open();
    fireEvent.click(await screen.findByRole('button', { name: /Connect a different computer/ }));
    await expect(screen.findByText('Waiting for your computer…')).resolves.toBeTruthy();
    expect(h.posted).toContainEqual({ url: '/api/agents/sara/computer/pair', body: {} });
    fireEvent.click(screen.getByRole('button', { name: /Keep using laptop/ }));
    await expect(screen.findByText('Connected')).resolves.toBeTruthy();
  });
});

describe('the add form', () => {
  it('is for any MCP server, with an address and an optional token', () => {
    render(
      <ApiProvider>
        <AskProvider>
          <AddConnector agent="sara" open onOpenChange={vi.fn<(open: boolean) => void>()} />
        </AskProvider>
      </ApiProvider>,
    );
    expect(screen.getByRole('dialog', { name: 'MCP server' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Address' }).getAttribute('placeholder')).toBe(
      'https://mcp.example.com/mcp',
    );
  });
});

describe('a token connector', () => {
  const laptop: Connector = {
    key: 'laptop',
    name: 'laptop',
    what: 'laptop.example.com',
    added: true,
    custom: true,
    ready: true,
    token: true,
    offline: false,
  };

  function row(c: Connector) {
    const posted: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        posted.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
        return Promise.resolve(Response.json({ message: '' }));
      }),
    );
    render(
      <ApiProvider>
        <AskProvider>
          <ConnectorRow agent="sara" c={c} />
        </AskProvider>
      </ApiProvider>,
    );
    return posted;
  }

  it('is ready with no sign-in', () => {
    row(laptop);
    expect(screen.getByText('Ready')).toBeTruthy();
    expect(screen.queryByText('Signed out')).toBeNull();
  });

  it('says offline when its address answers nothing', () => {
    row({ ...laptop, ready: false, offline: true });
    expect(screen.getByText('Offline')).toBeTruthy();
    expect(screen.getByText('Not answering right now')).toBeTruthy();
  });

  it('says so when its token is turned down', () => {
    row({ ...laptop, ready: false, offline: false });
    expect(screen.getByText('Refused')).toBeTruthy();
  });

  it('Disconnect asks, then removes it', async () => {
    const posted = row(laptop);
    fireEvent.click(screen.getByRole('button', { name: 'laptop options' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Disconnect/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    await vi.waitFor(() => {
      expect(posted).toContainEqual({ action: 'mcp-remove', p: 'laptop' });
    });
  });
});
