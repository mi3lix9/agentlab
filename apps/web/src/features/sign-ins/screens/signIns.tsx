import { useState } from 'react';
import type { Connector, Flow, Pool as AccountPool, PoolAccount } from '@agentlab/core/accounts';
import type { AccountsPage } from '@agentlab/core/hub-agents';
import { span } from '@/shared/utils/format';
import {
  useNow,
  BrandTile,
  Console,
  FieldRow,
  FormSheet,
  GlyphTile,
  Inline,
  link,
  Mono,
  PageSheet,
  press,
  say,
  RowMenu,
  TextField,
  type Question,
  UsageBars,
  type UsageWindow,
  Button,
  Group,
  Icon,
  Menu,
  MenuContent,
  MenuGroup,
  MenuItem,
  MenuTrigger,
  Row,
  Spinner,
  Status,
  Wraps,
} from '@agentlab/ui';
import { copyText, useAct } from '@/shared/hooks/act';

// An agent's sign-ins: the AI accounts, GitHub and tools, the account pool and the connectors, each a row whose
// sign-in opens in a sheet that follows the agent's terminal step by step.

type Keys = AccountsPage['keys'];

/** The agent's accounts endpoint: the page refreshing is the hub's reply, so success says only `done` (when given); a
 * word from the hub is a refusal (said as an error, or given to `refused`) and resolves false. */
export function useAccountAct(agent: string) {
  const act = useAct();
  return async (
    body: Record<string, unknown>,
    confirm?: Question,
    how: { done?: string; refused?: (why: string) => void } = {},
  ) => {
    const ok = await act(`/api/agents/${agent}/accounts/act`, body, { confirm, refusal: true, refused: how.refused });
    if (ok && how.done) say(how.done);
    return ok;
  };
}

const BLURB: Record<string, string> = {
  claude: 'Claude Code, with your Claude account',
  codex: 'Codex, with your ChatGPT account',
  github: 'Clone, push and open pull requests as you',
  expo: 'Build and publish apps with your Expo account',
};

/** "Claude + Codex", the AI accounts signed in. */
export const signedIn = (flows: Flow[]) =>
  flows
    .filter((f) => f.signedIn)
    .map((f) => f.name)
    .join(' + ');

/** One provider: Claude, Codex, GitHub, a tool. `next`: signing in here is the thing to do now. */
export function FlowRow({
  agent,
  f,
  keys,
  next,
}: {
  agent: string;
  f: Flow | AccountsPage['github'];
  keys: Keys;
  next?: boolean;
}) {
  const run = useAccountAct(agent);
  const [open, setOpen] = useState(false);
  const start = (how?: string) => {
    setOpen(true);
    void run({ action: 'start', p: f.key, how });
  };
  const detail = f.signedIn && f.detail ? f.detail : (BLURB[f.key] ?? f.hint);
  // its session stays open after it is done, for the sheet's result: that is not under way
  const underway = f.active && !f.done;
  return (
    <>
      <Row
        icon={<BrandTile name={f.key} label={f.name} />}
        title={f.name}
        detail={'mcpReady' in f && f.signedIn && f.mcpReady ? `${detail} · git, gh and MCP` : detail}
        trailing={
          underway ? (
            <Status tone="info" live>
              Signing in
            </Status>
          ) : f.signedIn ? (
            <Inline gap="sm">
              <Status tone="ok">Signed in</Status>
              <RowMenu
                label={`${f.name} options`}
                actions={[
                  {
                    label: 'Switch account',
                    icon: 'restart',
                    onSelect: () => {
                      start();
                    },
                  },
                  {
                    label: 'Sign out',
                    icon: 'close',
                    danger: true,
                    onSelect: () =>
                      void run(
                        { action: 'logout', p: f.key },
                        { title: `Sign ${agent} out of ${f.name}?`, confirm: 'Sign out', danger: true },
                      ),
                  },
                ]}
              />
            </Inline>
          ) : f.key === 'codex' ? (
            <Menu>
              <MenuTrigger variant={next ? 'tinted' : 'gray'} size="sm">
                Sign in
              </MenuTrigger>
              <MenuContent align="end">
                <MenuGroup>
                  <MenuItem
                    onClick={() => {
                      start();
                    }}
                  >
                    <Icon name="key" />
                    With a code
                  </MenuItem>
                  <MenuItem
                    onClick={() => {
                      start('browser');
                    }}
                  >
                    <Icon name="link" />
                    With a browser link
                  </MenuItem>
                </MenuGroup>
              </MenuContent>
            </Menu>
          ) : (
            <Button
              variant={next ? 'tinted' : 'gray'}
              size="sm"
              onClick={() => {
                start();
              }}
            >
              Sign in
            </Button>
          )
        }
        chevron={underway}
        render={
          underway
            ? press(() => {
                setOpen(true);
              })
            : undefined
        }
      />
      {f.active && (
        <SignInSheet
          agent={agent}
          f={f}
          keys={keys}
          open={open}
          onOpenChange={setOpen}
          title={`Sign in to ${f.name}`}
        />
      )}
    </>
  );
}

/** Codex's note on its two ways in, under the AI accounts. */
export const CODEX_NOTE =
  'Codex signs in with a code; use a browser link if your ChatGPT workspace has code sign-in off.';

/** The second step: paste a code or the address that fails to load, or enter the code the page asks for. */
function SecondStep({ f, send }: { f: Flow; send: (text: string) => unknown }) {
  if (f.key === 'pool-claude')
    return (
      <Group header="2 · Paste the code" footer="Claude shows it after you approve.">
        <FieldRow label="Code" placeholder="Paste code" button="Submit" onSubmit={send} />
      </Group>
    );
  if ((f.key === 'codex' && f.mode === 'browser') || f.key === 'pool-codex')
    return (
      <Group
        header="2 · Paste the address that fails to load"
        footer="After signing in, ChatGPT sends you to localhost:1455 or 127.0.0.1:1455, which won’t open. Copy that whole address here."
      >
        <FieldRow label="Address" placeholder="127.0.0.1:1455/auth/callback?…" button="Finish" onSubmit={send} />
      </Group>
    );
  if (f.key === 'codex' || f.key === 'github' || f.key === 'expo')
    return (
      <Group
        header={f.key === 'expo' ? '2 · Approve if the page shows this code' : '2 · Enter this code'}
        footer={
          f.key === 'expo'
            ? 'If it then shows a number, pick the same one in the terminal below with ↑ ↓ and Enter.'
            : 'On the page that opens.'
        }
      >
        {f.code ? (
          <Row
            icon={<GlyphTile icon="key" tone={f.done ? 'ok' : 'accent'} />}
            title={<Mono>{f.code}</Mono>}
            trailing={
              <Button variant="tinted" size="sm" onClick={() => void copyText(f.code, 'Code copied')}>
                Copy
              </Button>
            }
          />
        ) : (
          <Row icon={<Spinner />} title="Waiting for the code…" />
        )}
      </Group>
    );
  return (
    <Group header="2 · Paste the code, if one shows" footer="Some browsers show a code instead of coming back.">
      <FieldRow label="Code" placeholder="Paste code" button="Submit" onSubmit={send} />
    </Group>
  );
}

/** The agent's terminal for a sign-in, folded until asked for, with the keys it may need pressed. */
function Terminal({ screen, keys, onKey }: { screen: string; keys?: Keys; onKey?: (key: string) => void }) {
  const [shown, setShown] = useState(false);
  return (
    <Group header="Terminal">
      <Row
        icon={<GlyphTile icon="terminal" />}
        title={shown ? 'Hide the terminal' : 'Show the terminal'}
        variant="action"
        render={press(() => {
          setShown((s) => !s);
        })}
      />
      {shown && <Console label="The sign-in's terminal">{screen || 'Nothing on screen yet.'}</Console>}
      {shown && keys && onKey && (
        <Row
          title="Press"
          trailing={
            <Inline gap="sm">
              {keys.map((k) => (
                <Button
                  key={k.value}
                  variant="gray"
                  size="sm"
                  onClick={() => {
                    onKey(k.value);
                  }}
                >
                  {k.label}
                </Button>
              ))}
            </Inline>
          }
        />
      )}
    </Group>
  );
}

function OpenStep({
  name,
  url,
  hint,
  title = 'Open the sign-in page',
}: {
  name: string;
  url: string;
  hint?: string;
  title?: string;
}) {
  return (
    <Group header={`1 · ${title}`} footer={hint || undefined}>
      {url ? (
        <Row
          icon={<GlyphTile icon="link" tone="accent" />}
          title={`Open ${name} sign-in`}
          variant="action"
          render={link(url)}
        />
      ) : (
        <Row icon={<Spinner />} title="Waiting for the sign-in link…" />
      )}
    </Group>
  );
}

/** A provider's sign-in, step by step as the agent's terminal goes: open the page, the code, done. */
export function SignInSheet({
  agent,
  f,
  keys,
  open,
  onOpenChange,
  title,
}: {
  agent: string;
  f: Flow;
  keys: Keys;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
}) {
  const run = useAccountAct(agent);
  return (
    <PageSheet open={open} onOpenChange={onOpenChange} title={title}>
      {!f.done && (
        <>
          <OpenStep name={f.name} url={f.url} hint={f.hint} />
          <SecondStep f={f} send={(text) => run({ action: 'send', p: f.key, text })} />
        </>
      )}
      <Group header={f.done ? undefined : '3 · Done'}>
        <Row
          icon={<GlyphTile icon={f.done ? 'check' : 'clock'} tone={f.done ? 'ok' : undefined} />}
          title={f.done ? 'Signed in' : `This updates by itself when ${f.name} confirms`}
          wrap
        />
      </Group>
      <Terminal screen={f.screen} keys={keys} onKey={(key) => void run({ action: 'key', p: f.key, key })} />
      <Group>
        <Row
          title={f.done ? 'Close' : 'Cancel sign-in'}
          variant={f.done ? 'action' : 'destructive'}
          render={press(() => {
            void run({ action: 'stop', p: f.key });
            onOpenChange(false);
          })}
        />
      </Group>
    </PageSheet>
  );
}

/** GitHub's MCP tools want a token of their own once git and gh are signed in. */
export function GithubToken({ agent }: { agent: string }) {
  const run = useAccountAct(agent);
  const [open, setOpen] = useState(false);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <>
      <Row
        icon={<GlyphTile icon="key" tone="warn" />}
        title="Add a token for GitHub’s MCP tools"
        detail="git and gh are signed in already"
        chevron
        render={press(() => {
          setOpen(true);
        })}
      />
      <FormSheet
        open={open}
        onOpenChange={setOpen}
        title="GitHub token"
        submit="Save"
        busy={busy}
        canSubmit={!!token.trim()}
        onSubmit={() => {
          setBusy(true);
          void run({ action: 'token', p: 'github', token: token.trim() })
            .then((ok) => {
              if (ok) {
                setToken('');
                setOpen(false);
              }
            })
            .finally(() => {
              setBusy(false);
            });
        }}
      >
        <Group footer="A personal access token with repo, read:org and workflow scopes.">
          <Row
            title={
              <TextField
                aria-label="Token"
                type="password"
                placeholder="ghp_…"
                autoComplete="off"
                value={token}
                onChange={(e) => {
                  setToken(e.target.value);
                }}
              />
            }
          />
          <Row
            icon={<GlyphTile icon="link" />}
            title="Make one on GitHub"
            variant="action"
            render={link(
              `https://github.com/settings/tokens/new?scopes=repo,read:org,workflow&description=agent-${encodeURIComponent(agent)}`,
            )}
          />
        </Group>
      </FormSheet>
    </>
  );
}

/** One connector: added or not, signed in or not; its sign-in opens in a sheet. */
export function ConnectorRow({ agent, c }: { agent: string; c: Connector }) {
  const run = useAccountAct(agent);
  const [open, setOpen] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const f = c.flow;
  const remove = () =>
    void run(
      { action: 'mcp-remove', p: c.key },
      {
        title: `${c.ready ? 'Sign out of' : 'Remove'} ${c.name} on ${agent}?`,
        confirm: c.ready ? 'Sign out' : 'Remove',
        danger: true,
      },
      { done: c.ready ? `Signed out of ${c.name}` : `${c.name} removed` },
    );
  const connect = () => {
    setConnecting(true);
    void run({ action: 'mcp-add', p: c.key }, undefined, {
      done: `${c.name} added. Finish its sign-in from its row.`,
    }).finally(() => {
      setConnecting(false);
    });
  };
  const login = () => {
    setOpen(true);
    void run({ action: 'mcp-login', p: c.key });
  };
  if (c.token) return <TokenConnectorRow agent={agent} c={c} />;
  return (
    <>
      <Row
        icon={<BrandTile name={c.key} label={c.name} />}
        title={c.name}
        detail={c.what}
        trailing={
          !c.added ? (
            <Button variant="tinted" size="sm" loading={connecting} onClick={connect}>
              Connect
            </Button>
          ) : f?.active ? (
            <Status tone="info" live>
              Signing in
            </Status>
          ) : (
            <Inline gap="sm">
              <Status tone={c.ready ? 'ok' : 'warn'}>
                {c.ready ? 'Ready' : c.needsSignin ? 'Needs sign-in' : 'Signed out'}
              </Status>
              <RowMenu
                label={`${c.name} options`}
                actions={[
                  ...(c.ready ? [] : [{ label: 'Sign in', icon: 'key', onSelect: login }]),
                  { label: c.ready ? 'Sign out' : 'Remove', icon: 'trash', danger: true, onSelect: remove },
                ]}
              />
            </Inline>
          )
        }
        chevron={!!f?.active}
        render={
          f?.active
            ? press(() => {
                setOpen(true);
              })
            : undefined
        }
      />
      {f && (f.active || f.finished) && (
        <PageSheet open={open} onOpenChange={setOpen} title={`Sign in to ${c.name}`}>
          {f.finished ? (
            <Group>
              <Row
                icon={<GlyphTile icon={f.ok ? 'check' : 'alert'} tone={f.ok ? 'ok' : 'bad'} />}
                title={f.ok ? 'Signed in, for Claude and Codex' : 'The sign-in ended without success'}
                detail={f.ok ? undefined : <Wraps>See the terminal, then try again</Wraps>}
                wrap
              />
            </Group>
          ) : (
            <>
              <OpenStep name={c.name} url={f.url} title="Open the sign-in page and approve" />
              <Group
                header="2 · Paste the address that fails to load"
                footer="After approving you land on a localhost or 127.0.0.1 page that won’t open. Copy that whole address here."
              >
                <FieldRow
                  label="Address"
                  placeholder="localhost:…/oauth/callback?code=…"
                  button="Finish"
                  onSubmit={(text) => run({ action: 'mcp-send', p: c.key, text })}
                />
              </Group>
            </>
          )}
          <Terminal screen={f.screen} />
          <Group>
            <Row
              title={f.finished ? 'Close' : 'Cancel sign-in'}
              variant={f.finished ? 'action' : 'destructive'}
              render={press(() => {
                void run({ action: 'mcp-stop', p: c.key });
                setOpen(false);
              })}
            />
          </Group>
        </PageSheet>
      )}
    </>
  );
}

/** A server called with the owner's token (their computer, say): ready, offline (nothing answers), or its token
 * turned down; Disconnect forgets it and its token. */
function TokenConnectorRow({ agent, c }: { agent: string; c: Connector }) {
  const run = useAccountAct(agent);
  const [word, tone] = c.ready
    ? ['Ready', 'ok' as const]
    : c.offline
      ? ['Offline', 'idle' as const]
      : ['Refused', 'bad' as const];
  return (
    <Row
      icon={<BrandTile name={c.key} label={c.name} />}
      title={c.name}
      detail={c.ready ? c.what : c.offline ? 'Not answering right now' : 'It turned the token down'}
      trailing={
        <Inline gap="sm">
          <Status tone={tone}>{word}</Status>
          <RowMenu
            label={`${c.name} options`}
            actions={[
              {
                label: 'Disconnect',
                icon: 'trash',
                danger: true,
                onSelect: () =>
                  void run(
                    { action: 'mcp-remove', p: c.key },
                    {
                      title: `Disconnect ${c.name} from ${agent}?`,
                      text: 'Its address and token are deleted here. Stop the server on the computer too.',
                      confirm: 'Disconnect',
                      danger: true,
                    },
                    { done: `${c.name} disconnected` },
                  ),
              },
            ]}
          />
        </Inline>
      }
    />
  );
}

/** Any remote MCP server, by a short name and its address, and a token when it takes one instead of a sign-in. */
export function AddConnector({
  agent,
  open,
  onOpenChange,
}: {
  agent: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const run = useAccountAct(agent);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const plain = /^http:\/\//i.test(url.trim());
  const hint = { name: 'stripe', url: 'https://mcp.example.com/mcp', token: 'Optional' };
  const edit = (set: (v: string) => void) => (e: { target: { value: string } }) => {
    set(e.target.value);
    setProblem('');
  };
  return (
    <>
      <Row
        icon={<GlyphTile icon="plus" />}
        title="Add any MCP server"
        variant="action"
        render={press(() => {
          onOpenChange(true);
        })}
      />
      <FormSheet
        open={open}
        onOpenChange={onOpenChange}
        title="MCP server"
        submit="Add"
        busy={busy}
        canSubmit={!!name.trim() && /^https?:\/\//i.test(url.trim())}
        onSubmit={() => {
          setBusy(true);
          setProblem('');
          const added = name.trim().toLowerCase();
          const done = token.trim()
            ? `${added} added for Claude and Codex. Start a new chat to use it.`
            : `${added} added. Finish its sign-in from its row.`;
          void run({ action: 'mcp-custom', name: name.trim(), url: url.trim(), token: token.trim() }, undefined, {
            done,
            refused: setProblem,
          })
            .then((ok) => {
              if (ok) {
                setName('');
                setUrl('');
                setToken('');
                onOpenChange(false);
              }
            })
            .finally(() => {
              setBusy(false);
            });
        }}
      >
        <Group
          footer={
            plain
              ? 'Plain http only reaches a private address (a LAN or VPN), and isn’t encrypted on that network.'
              : 'The address from the service’s docs. With a token it needs no sign-in.'
          }
        >
          <Row
            title="Name"
            trailing={
              <TextField
                aria-label="Name"
                placeholder={hint.name}
                autoCapitalize="off"
                value={name}
                onChange={edit(setName)}
              />
            }
          />
          <Row
            title="Address"
            trailing={
              <TextField
                aria-label="Address"
                type="url"
                placeholder={hint.url}
                autoCapitalize="off"
                value={url}
                onChange={edit(setUrl)}
              />
            }
          />
          <Row
            title="Token"
            trailing={
              <TextField
                aria-label="Token"
                type="password"
                placeholder={hint.token}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                value={token}
                onChange={edit(setToken)}
              />
            }
          />
        </Group>
        {busy && (
          <Group>
            <Row
              icon={<Spinner />}
              title={token.trim() ? 'Checking the address and the token…' : 'Adding the server…'}
              detail="This can take up to 15 seconds"
              wrap
            />
          </Group>
        )}
        {problem && (
          <Group>
            <Row icon={<GlyphTile icon="alert" tone="bad" />} title={problem} wrap />
          </Group>
        )}
      </FormSheet>
    </>
  );
}

const PROVIDER = { claude: 'Claude', codex: 'Codex' };

/** Each usage window of an account as a bar: how much is used and when it resets. */
export function usageWindows(a: PoolAccount, now: number): UsageWindow[] {
  return a.windows.map((w) => {
    const left = w.resetsAt ? w.resetsAt - now : 0;
    return { label: w.label, used: w.used, resets: left > 0 ? span(left) : '' };
  });
}

/** Why an account is in the state it is, else its provider; before its first use, that its quota is coming. */
export function poolDetail(a: PoolAccount): string {
  if (a.problem) return a.problem;
  if (a.resting) return a.resting;
  return a.windows.length ? PROVIDER[a.provider] : 'Quota shows after its first use';
}

function PoolRow({ agent, a }: { agent: string; a: PoolAccount }) {
  const run = useAccountAct(agent);
  const now = useNow(30_000);
  const act = (action: string, confirm?: Question) => void run({ action, p: a.name }, confirm);
  const [word, tone] = a.problem
    ? ['Sign in again', 'bad' as const]
    : a.disabled
      ? ['Paused', 'idle' as const]
      : a.current
        ? ['In use', 'ok' as const]
        : a.resting
          ? ['Resting', 'warn' as const]
          : ['Ready', 'idle' as const];
  const bars = a.problem ? [] : usageWindows(a, now);
  return (
    <>
      <Row
        icon={<BrandTile name={a.provider} label={PROVIDER[a.provider]} />}
        title={a.name}
        detail={poolDetail(a)}
        wrap
        last={bars.length > 0}
        trailing={
          <Inline gap="sm">
            <Status tone={tone}>{word}</Status>
            <RowMenu
              label={`${a.name} options`}
              actions={[
                ...(a.problem
                  ? [
                      {
                        label: 'Sign in again',
                        icon: 'key',
                        onSelect: () => void run({ action: 'pool-add', p: `pool-${a.provider}` }),
                      },
                    ]
                  : []),
                {
                  label: 'Use first',
                  icon: 'up',
                  disabled: a.disabled,
                  onSelect: () => {
                    act('pool-first');
                  },
                },
                a.disabled
                  ? {
                      label: 'Resume',
                      icon: 'play',
                      onSelect: () => {
                        act('pool-enable');
                      },
                    }
                  : {
                      label: 'Pause',
                      icon: 'pause',
                      onSelect: () => {
                        act('pool-disable');
                      },
                    },
                {
                  label: 'Sign out',
                  icon: 'close',
                  danger: true,
                  onSelect: () => {
                    act('pool-remove', {
                      title: `Sign ${a.name} out of ${agent}’s account pool?`,
                      confirm: 'Sign out',
                      danger: true,
                    });
                  },
                },
              ]}
            />
          </Inline>
        }
      />
      {bars.length > 0 && <UsageBars windows={bars} />}
    </>
  );
}

/** "2 Claude + 1 Codex", or '' when empty. */
export function poolSummary(pool: AccountPool | undefined) {
  const n = (p: string) => pool?.accounts.filter((a) => a.provider === p).length ?? 0;
  return [n('claude') && `${n('claude')} Claude`, n('codex') && `${n('codex')} Codex`].filter(Boolean).join(' + ');
}

/** More accounts for this agent, used in turn as each nears its limit. */
export function PoolGroup({ agent, pool, keys }: { agent: string; pool: AccountPool; keys: Keys }) {
  const run = useAccountAct(agent);
  const signing = pool.flows.find((f) => f.active);
  const [open, setOpen] = useState(false);
  const add = (p: string) => {
    setOpen(true);
    void run({ action: 'pool-add', p });
  };
  return (
    <Group
      header="Account pool"
      footer="Extra accounts for this agent only: before one runs out, T3 and the terminal move to the next without a pause. Claude Code still starts on the sign-in above, so keep it."
    >
      {pool.accounts.map((a) => (
        <PoolRow key={`${a.provider}:${a.name}`} agent={agent} a={a} />
      ))}
      {signing ? (
        <>
          <Row
            icon={<BrandTile name={signing.key.replace('pool-', '')} label={signing.name} />}
            title={`Adding a ${signing.name} account`}
            trailing={
              signing.done ? (
                <Status tone="ok">Signed in</Status>
              ) : (
                <Status tone="info" live>
                  Signing in
                </Status>
              )
            }
            chevron
            render={press(() => {
              setOpen(true);
            })}
          />
          <SignInSheet
            agent={agent}
            f={signing}
            keys={keys}
            open={open}
            onOpenChange={setOpen}
            title={`Add a ${signing.name} account`}
          />
        </>
      ) : (
        <>
          <Row
            icon={<GlyphTile icon="plus" />}
            title="Add a Claude account"
            variant="action"
            render={press(() => {
              add('pool-claude');
            })}
          />
          <Row
            icon={<GlyphTile icon="plus" />}
            title="Add a Codex account"
            variant="action"
            render={press(() => {
              add('pool-codex');
            })}
          />
        </>
      )}
    </Group>
  );
}
