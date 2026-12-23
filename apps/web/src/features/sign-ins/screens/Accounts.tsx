import { useState } from 'react';
import { useParams } from 'react-router';
import { openOutside } from '@/shared/api/embed';
import { useAccounts, useEnvValue, useNav } from '@/shared/api/queries';
import type { AccountsPage } from '@agentlab/core/hub-agents';
import { agentName } from '@/shared/utils/hostAgent';
import { ago, plural } from '@/shared/utils/format';
import {
  Button,
  EmptyState,
  Group,
  Icon,
  Row,
  SkeletonRows,
  Status,
  SwitchRow,
  BarButton,
  BodyField,
  Console,
  FormSheet,
  GlyphTile,
  Mono,
  PageSheet,
  press,
  RowMenu,
  Screen,
  TextField,
  Wraps,
} from '@agentlab/ui';
import { useAct, copyText } from '@/shared/hooks/act';
import { ConnectComputer } from '@/features/pairing';
import { QaKitsGroup } from './qaKits';
import {
  AddConnector,
  CODEX_NOTE,
  ConnectorRow,
  FlowRow,
  GithubToken,
  PoolGroup,
  poolSummary,
  signedIn,
  useAccountAct,
} from './signIns';

/** Everything an agent signs into: AI accounts, GitHub and tools, the pool, connectors and its environment. Logins
 * and tokens stay in that agent only. */
export default function Accounts() {
  const { name = '' } = useParams();
  const read = useAccounts(name);
  const host = useNav().data?.agents.find((a) => a.name === name)?.host;
  const shown = agentName({ name, host });
  const d = read.data;
  const ai = d ? signedIn(d.ai) : '';
  return (
    <Screen
      title="Sign-ins"
      back={{ label: shown, to: `/agents/${name}` }}
      status={d && (ai ? <Status tone="ok">{`Ready · ${ai}`}</Status> : <Status tone="warn">No AI account yet</Status>)}
      actions={
        d?.browserUrl ? (
          <BarButton
            icon="globe"
            label="Live browser"
            onClick={() => {
              if (d.browserUrl) openOutside(d.browserUrl);
            }}
          />
        ) : undefined
      }
    >
      {read.isError ? (
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t reach this agent">
          {read.error.message}
        </EmptyState>
      ) : !d ? (
        <SkeletonRows count={8} />
      ) : (
        <AccountsView agent={name} d={d} ai={ai} />
      )}
    </Screen>
  );
}

function AccountsView({ agent, d, ai }: { agent: string; d: AccountsPage; ai: string }) {
  const act = useAccountAct(agent);
  const tools = [d.github, ...d.tools];
  const added = d.connectors.filter((c) => c.added);
  const ready = added.filter((c) => c.ready).length;
  const [adding, setAdding] = useState(false);
  return (
    <>
      {d.notice && (
        <Group>
          <Row icon={<GlyphTile icon="alert" tone="warn" />} title={d.notice} wrap />
        </Group>
      )}
      <Group
        header="AI accounts"
        footer={
          ai
            ? `One is enough. ${CODEX_NOTE}`
            : `Sign in to Claude or Codex: the agent can’t work without one. ${CODEX_NOTE}`
        }
      >
        {d.ai.map((f) => (
          <FlowRow key={f.key} agent={agent} f={f} keys={d.keys} next={!ai} />
        ))}
      </Group>
      <PoolGroup agent={agent} pool={d.pool} keys={d.keys} />
      {poolSummary(d.pool) && !d.pool.running && (
        <Group>
          <Row
            icon={<GlyphTile icon="alert" tone="warn" />}
            title="The pool isn’t running"
            detail={poolSummary(d.pool)}
          />
        </Group>
      )}
      <Group header="GitHub and developer tools" footer="Command-line tools the agent uses as you.">
        {tools.map((f) => (
          <FlowRow key={f.key} agent={agent} f={f} keys={d.keys} />
        ))}
        {d.github.signedIn && !d.github.mcpReady && !d.github.active && <GithubToken agent={agent} />}
      </Group>
      <Group
        header={added.length ? `Connectors · ${ready} of ${added.length} ready` : 'Connectors'}
        footer="Each becomes a tool for both Claude and Codex: one sign-in each, and new chats pick it up."
      >
        {d.connectors.map((c) => (
          <ConnectorRow key={c.key} agent={agent} c={c} />
        ))}
        <AddConnector agent={agent} open={adding} onOpenChange={setAdding} />
        <ConnectComputer agent={agent} />
      </Group>
      <Group footer="Runs many tool calls as one sandboxed script; anything that needs your OK still asks you first.">
        <SwitchRow
          icon={<GlyphTile icon="command" />}
          title="Code mode"
          checked={d.codeMode}
          onCheckedChange={(on) => void act({ action: 'code-mode', on })}
        />
      </Group>
      <Group footer="Use your claude.ai account’s connectors in this agent’s Claude Code. Off: only agentlab’s connectors.">
        <SwitchRow
          icon={<GlyphTile icon="plug" />}
          title="Claude.ai connectors"
          checked={d.claudeaiConnectors}
          onCheckedChange={(on) => void act({ action: 'claudeai-connectors', on })}
        />
      </Group>
      <Group footer="Chats ask an index of your T3 projects’ code where things are, instead of reading files to find out. It stays on this agent and never goes into a repository.">
        <SwitchRow
          icon={<GlyphTile icon="search" />}
          title="Code index"
          checked={d.codeIndex.on}
          onCheckedChange={(on) => void act({ action: 'code-index', on })}
        />
        {/* the status and each repository not indexed get rows of their own so their lines wrap instead of being cut */}
        {d.codeIndex.on && (
          <Row
            icon={
              d.codeIndex.paused ? (
                <GlyphTile icon="pause" tone="warn" />
              ) : d.codeIndex.updated ? (
                <GlyphTile icon="check" tone="ok" />
              ) : (
                <GlyphTile icon="clock" />
              )
            }
            title={d.codeIndex.detail}
            detail={
              d.codeIndex.paused ? (
                <Wraps>{d.codeIndex.paused}</Wraps>
              ) : d.codeIndex.updated ? (
                `Updated ${ago(d.codeIndex.updated)}`
              ) : undefined
            }
            wrap
          />
        )}
        {d.codeIndex.on &&
          d.codeIndex.notIndexed.map((s) => (
            <Row
              key={s.name}
              icon={<GlyphTile icon="alert" tone="warn" />}
              title={`Not indexed: ${s.name}`}
              detail={<Wraps>{s.why}</Wraps>}
              wrap
            />
          ))}
      </Group>
      <QaKitsGroup agent={agent} />
      {d.env && <EnvVars agent={agent} env={d.env} />}
    </>
  );
}

type Env = NonNullable<AccountsPage['env']>;
const envUrl = (agent: string, what: 'set' | 'delete' | 'import') => `/api/agents/${agent}/accounts/env/${what}`;

/** Every command the agent runs gets these; a change applies to the next command. */
function EnvVars({ agent, env }: { agent: string; env: Env }) {
  const act = useAct();
  const keys = Object.keys(env).toSorted();
  const [viewing, setViewing] = useState('');
  const [adding, setAdding] = useState(false);
  const [pasting, setPasting] = useState(false);
  return (
    <>
      <Group
        header={keys.length ? `Environment · ${plural(keys.length, 'variable')}` : 'Environment'}
        footer="Every command the agent runs gets these; a change applies to the next command."
      >
        {keys.map((key) => (
          <Row
            key={key}
            icon={<GlyphTile icon="key" />}
            title={<Mono>{key}</Mono>}
            detail={env[key]?.masked}
            trailing={
              <RowMenu
                label={`${key} options`}
                actions={[
                  {
                    label: 'Show value',
                    icon: 'search',
                    onSelect: () => {
                      setViewing(key);
                    },
                  },
                  {
                    label: 'Remove',
                    icon: 'trash',
                    danger: true,
                    onSelect: () =>
                      void act(
                        envUrl(agent, 'delete'),
                        { key },
                        { confirm: { title: `Remove ${key} from ${agent}?`, confirm: 'Remove', danger: true } },
                      ),
                  },
                ]}
              />
            }
          />
        ))}
        <Row
          icon={<GlyphTile icon="plus" />}
          title="Add a variable"
          variant="action"
          render={press(() => {
            setAdding(true);
          })}
        />
        <Row
          icon={<GlyphTile icon="edit" />}
          title="Paste a .env file"
          variant="action"
          render={press(() => {
            setPasting(true);
          })}
        />
      </Group>
      {viewing && (
        <EnvValue
          agent={agent}
          name={viewing}
          onClose={() => {
            setViewing('');
          }}
        />
      )}
      <SetVar agent={agent} open={adding} onOpenChange={setAdding} />
      <ImportVars agent={agent} open={pasting} onOpenChange={setPasting} />
    </>
  );
}

function EnvValue({ agent, name, onClose }: { agent: string; name: string; onClose: () => void }) {
  const [open, setOpen] = useState(true);
  const { data } = useEnvValue(agent, name, true);
  const value = data?.value ?? '';
  return (
    <PageSheet
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) onClose();
      }}
      title={name}
    >
      <Console label={`${name}’s value`} quiet={!data}>
        {data ? value || '(empty)' : 'Reading…'}
      </Console>
      <Button variant="tinted" disabled={!data} onClick={() => void copyText(value, 'Value copied')}>
        Copy value
      </Button>
    </PageSheet>
  );
}

function SetVar({
  agent,
  open,
  onOpenChange,
}: {
  agent: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const act = useAct();
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <FormSheet
      open={open}
      onOpenChange={onOpenChange}
      title="New variable"
      submit="Set"
      busy={busy}
      canSubmit={/^[A-Za-z_][A-Za-z0-9_]*$/.test(key.trim())}
      onSubmit={() => {
        setBusy(true);
        void act(envUrl(agent, 'set'), { key: key.trim(), value })
          .then((ok) => {
            if (ok) {
              setKey('');
              setValue('');
              onOpenChange(false);
            }
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <Group footer="Letters, digits and underscores, not starting with a digit.">
        <Row
          title="Name"
          trailing={
            <TextField
              aria-label="Name"
              placeholder="API_KEY"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              value={key}
              onChange={(e) => {
                setKey(e.target.value);
              }}
            />
          }
        />
        <Row
          title="Value"
          trailing={
            <TextField
              aria-label="Value"
              type="password"
              autoComplete="off"
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
              }}
            />
          }
        />
      </Group>
    </FormSheet>
  );
}

function ImportVars({
  agent,
  open,
  onOpenChange,
}: {
  agent: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const act = useAct();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <FormSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Paste a .env file"
      submit="Import"
      busy={busy}
      canSubmit={!!text.trim()}
      onSubmit={() => {
        setBusy(true);
        void act(envUrl(agent, 'import'), { text })
          .then((ok) => {
            if (ok) {
              setText('');
              onOpenChange(false);
            }
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <BodyField
        aria-label=".env file"
        placeholder={'API_KEY=…\nOTHER=…'}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
        }}
      />
    </FormSheet>
  );
}
