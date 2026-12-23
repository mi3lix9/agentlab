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

const around = (children: React.ReactNode) => (
  <ApiProvider>
    <AskProvider>{children}</AskProvider>
  </ApiProvider>
);

// returns what shows the same row again with another state
function wrap(children: React.ReactNode) {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json({ message: '' }))),
  );
  const { rerender } = render(around(children));
  return (next: React.ReactNode) => {
    rerender(around(next));
  };
}

function openSheet(c: Connector) {
  wrap(<ConnectorRow agent="sara" c={c} />);
  fireEvent.click(screen.getByText('Sentry'));
  return screen.findByRole('dialog', { name: 'Sign in to Sentry' });
}

// A sign-in that finishes while its sheet is open: the row is no longer pressable, so the sheet is opened under way.
async function finishOpen(to: LoginState) {
  const show = wrap(<ConnectorRow agent="sara" c={connector(login())} />);
  fireEvent.click(screen.getByText('Sentry'));
  await screen.findByRole('dialog', { name: 'Sign in to Sentry' });
  show(<ConnectorRow agent="sara" c={connector({ ...to, active: false })} />);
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
    await finishOpen(login({ url, finished: true, ok: true }));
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
    await finishOpen(login({ finished: true, ok: false }));
    expect(screen.getByText('The sign-in ended without success')).toBeTruthy();
    expect(screen.getByText('See the terminal, then try again')).toBeTruthy();
    expect(screen.queryByText(/2 · /)).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Address' })).toBeNull();
  });
});

describe('a connector row', () => {
  it('shows Signing in only while the sign-in is under way', () => {
    wrap(<ConnectorRow agent="sara" c={connector(login())} />);
    expect(screen.getByText('Signing in')).toBeTruthy();
  });

  it('shows Ready once the sign-in finished, though its session is still open', () => {
    wrap(<ConnectorRow agent="sara" c={connector(login({ active: false, finished: true, ok: true }))} />);
    expect(screen.queryByText('Signing in')).toBeNull();
    expect(screen.getByText('Ready')).toBeTruthy();
  });

  it('shows Signed out once the sign-in finished without success', () => {
    wrap(<ConnectorRow agent="sara" c={connector(login({ active: false, finished: true, ok: false }))} />);
    expect(screen.queryByText('Signing in')).toBeNull();
    expect(screen.getByText('Signed out')).toBeTruthy();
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
    const show = wrap(<FlowRow agent="sara" f={provider()} keys={[]} />);
    fireEvent.click(screen.getByText('Claude'));
    await screen.findByRole('dialog', { name: 'Sign in to Claude' });
    show(<FlowRow agent="sara" f={provider({ signedIn: true, done: true, url: LINK })} keys={[]} />);
    expect(screen.getAllByText('Signed in').length).toBeGreaterThan(0);
    expect(screen.queryByText(/1 · /)).toBeNull();
    expect(screen.queryByText(/2 · /)).toBeNull();
    expect(screen.queryByText(/3 · /)).toBeNull();
    expect(screen.queryByRole('link', { name: /Open Claude sign-in/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
  });

  it('is not shown as signing in once done, though its session is still open', () => {
    wrap(<FlowRow agent="sara" f={provider({ signedIn: true, done: true })} keys={[]} />);
    expect(screen.queryByText('Signing in')).toBeNull();
    expect(screen.getByText('Signed in')).toBeTruthy();
  });
});
