import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiProvider } from '@/shared/api/provider';
import type { Connector } from '@agentlab/core/accounts';
import { AskProvider } from '@agentlab/ui';
import { Toasts } from '#packages/ui/src/chrome.tsx';
import { AddConnector, ConnectorRow } from '@/features/sign-ins/screens/signIns';

const ADDRESS = 'https://mcp.example.com/mcp';

// The hub answers each action post with `word` (or fails the request when it is null); returns what was posted.
function hub(word: string | null) {
  const posted: Record<string, unknown>[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return Promise.resolve(Response.json({}));
      posted.push(JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>);
      return Promise.resolve(
        word === null ? Response.json({ error: 'The hub is down' }, { status: 500 }) : Response.json({ message: word }),
      );
    }),
  );
  return posted;
}

function show(children: React.ReactNode) {
  render(
    <ApiProvider>
      <AskProvider>
        {children}
        <Toasts />
      </AskProvider>
    </ApiProvider>,
  );
}

function fill(token = '') {
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Laptop' } });
  fireEvent.change(screen.getByLabelText('Address'), { target: { value: ADDRESS } });
  if (token) fireEvent.change(screen.getByLabelText('Token'), { target: { value: token } });
}

function open() {
  show(<AddConnector agent="sara" open onOpenChange={onOpenChange} />);
}

const onOpenChange = vi.fn<(open: boolean) => void>();

afterEach(() => {
  onOpenChange.mockReset();
});

describe('adding any MCP server', () => {
  it('shows what the hub refused, keeps the sheet open and the fields, and says nothing was added', async () => {
    const reason = 'Nothing answers at that address: check that the server is running.';
    const posted = hub(reason);
    open();
    fill('x'.repeat(12));
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await screen.findByText(reason);
    expect(posted).toEqual([{ action: 'mcp-custom', name: 'Laptop', url: ADDRESS, token: 'x'.repeat(12) }]);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('Laptop');
    expect(screen.getByLabelText<HTMLInputElement>('Address').value).toBe(ADDRESS);
    expect(screen.getByLabelText<HTMLInputElement>('Token').value).toBe('x'.repeat(12));
    expect(screen.queryByText(/added for Claude and Codex/)).toBeNull();
  });

  it('clears the refusal when a field is edited, and the next press adds', async () => {
    const posted = hub('The address must start with https://');
    open();
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await screen.findByText('The address must start with https://');
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: `${ADDRESS}x` } });
    expect(screen.queryByText('The address must start with https://')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => {
      expect(posted).toHaveLength(2);
    });
  });

  it('shows a failed request itself, with the sheet kept open', async () => {
    hub(null);
    open();
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await screen.findByText('The hub is down');
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('says it is checking while the hub works, then confirms a token server and closes', async () => {
    let answer: (r: Response) => void = () => undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) =>
        init?.method === 'POST'
          ? new Promise<Response>((resolve) => {
              answer = resolve;
            })
          : Promise.resolve(Response.json({})),
      ),
    );
    open();
    fill('x'.repeat(12));
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await screen.findByText('Checking the address and the token…');
    answer(Response.json({ message: '' }));
    await screen.findByText('laptop added for Claude and Codex. Start a new chat to use it.');
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.queryByText('Checking the address and the token…')).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('');
  });

  it('confirms a server that signs in instead of taking a token', async () => {
    hub('');
    open();
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await screen.findByText('laptop added. Finish its sign-in from its row.');
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe('the other connector actions', () => {
  const sentry: Connector = {
    key: 'sentry',
    name: 'Sentry',
    what: 'Errors',
    added: false,
    custom: false,
    ready: false,
  };

  it('Connect says it was added', async () => {
    const posted = hub('');
    show(<ConnectorRow agent="sara" c={sentry} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await screen.findByText('Sentry added. Finish its sign-in from its row.');
    expect(posted).toEqual([{ action: 'mcp-add', p: 'sentry' }]);
  });

  it('Connect says why the hub could not add it', async () => {
    hub('Could not add Sentry: claude is not installed');
    show(<ConnectorRow agent="sara" c={sentry} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await screen.findByText('Could not add Sentry: claude is not installed');
    expect(screen.queryByText(/Sentry added/)).toBeNull();
  });
});
