import { fireEvent, render, screen } from '@testing-library/react';
import { ApiProvider } from '@/shared/api/provider';
import type { Connector, Flow, LoginState } from '@agentlab/core/accounts';
import { AskProvider } from '@agentlab/ui';
import { ConnectorRow, FlowRow } from '@/features/sign-ins/screens/signIns';

const LINK = 'https://mcp.example.com/authorize?response_type=code';
const login = (over: Partial<LoginState> = {}): LoginState => ({
  active: true,
  url: '',
  finished: false,
  ok: false,
  screen: '',
  ...over,
});
const connector = (flow: LoginState): Connector => ({
  key: 'sentry',
  name: 'Sentry',
  what: 'Errors',
  added: true,
  custom: false,
  ready: flow.ok,
  flow,
});
const provider = (over: Partial<Flow> = {}): Flow => ({
  key: 'claude',
  name: 'Claude',
  hint: '',
  mode: 'default',
  signedIn: false,
  detail: '',
  active: true,
  url: '',
  code: '',
  done: false,
  screen: '',
  ...over,
});

function wrap(children: React.ReactNode) {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json({ message: '' }))),
  );
  render(
    <ApiProvider>
      <AskProvider>{children}</AskProvider>
    </ApiProvider>,
  );
}

function openSheet(c: Connector) {
  wrap(<ConnectorRow agent="sara" c={c} />);
  fireEvent.click(screen.getByText('Sentry'));
  return screen.findByRole('dialog', { name: 'Sign in to Sentry' });
}

describe('a connector sign-in sheet', () => {
  it('waits for the link while the flow runs without one', async () => {
    await openSheet(connector(login()));
    expect(screen.getByText('Waiting for the sign-in link…')).toBeTruthy();
    expect(screen.getByText(/2 · Paste the address/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel sign-in' })).toBeTruthy();
  });

  it('offers the link, and the address to paste, once it has one', async () => {
    await openSheet(connector(login({ url: LINK })));
    expect(screen.getByRole('link', { name: /Open Sentry sign-in/ }).getAttribute('href')).toBe(LINK);
    expect(screen.queryByText('Waiting for the sign-in link…')).toBeNull();
    expect(screen.getByText(/2 · Paste the address/)).toBeTruthy();
  });

  it.each([
    ['no link was ever shown', ''],
    ['a link was shown', LINK],
  ])('shows only the result when it finished and %s', async (_why, url) => {
    await openSheet(connector(login({ url, finished: true, ok: true })));
    expect(screen.getByText('Signed in, for Claude and Codex')).toBeTruthy();
    expect(screen.queryByText(/1 · /)).toBeNull();
    expect(screen.queryByText(/2 · /)).toBeNull();
    expect(screen.queryByText('Waiting for the sign-in link…')).toBeNull();
    expect(screen.queryByRole('link', { name: /Open Sentry sign-in/ })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Address' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Show the terminal' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
  });

  it('shows only the failure when it finished without success', async () => {
    await openSheet(connector(login({ finished: true, ok: false })));
    expect(screen.getByText('The sign-in ended without success')).toBeTruthy();
    expect(screen.getByText('See the terminal, then try again')).toBeTruthy();
    expect(screen.queryByText(/2 · /)).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Address' })).toBeNull();
  });
});

describe('a provider sign-in sheet', () => {
  function sheet(f: Flow) {
    wrap(<FlowRow agent="sara" f={f} keys={[]} />);
    fireEvent.click(screen.getByText('Claude'));
    return screen.findByRole('dialog', { name: 'Sign in to Claude' });
  }

  it('walks the steps while it runs', async () => {
    await sheet(provider());
    expect(screen.getByText('1 · Open the sign-in page')).toBeTruthy();
    expect(screen.getByText('2 · Paste the code, if one shows')).toBeTruthy();
    expect(screen.getByText('3 · Done')).toBeTruthy();
  });

  it('shows only that it is signed in once done, even with the link still on its screen', async () => {
    await sheet(provider({ done: true, url: LINK }));
    expect(screen.getByText('Signed in')).toBeTruthy();
    expect(screen.queryByText(/1 · /)).toBeNull();
    expect(screen.queryByText(/2 · /)).toBeNull();
    expect(screen.queryByText(/3 · /)).toBeNull();
    expect(screen.queryByRole('link', { name: /Open Claude sign-in/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
  });
});
