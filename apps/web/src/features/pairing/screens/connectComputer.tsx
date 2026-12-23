import { useEffect, useRef, useState } from 'react';
import { installCommand, LOCAL_SYSTEMS, SYSTEM_NAMES, type LocalSystem as Os } from '@agentlab/core/local-rules';
import type { ComputerPage } from '@agentlab/core/hub-computer';
import {
  CopyBlock,
  Danger,
  EmptyState,
  GlyphTile,
  Group,
  Icon,
  PageSheet,
  press,
  Row,
  say,
  SegmentedControl,
  SegmentedControlItem,
  SkeletonRows,
  Spinner,
  Stack,
  useNow,
} from '@agentlab/ui';
import { copyText, useAct } from '@/shared/hooks/act';
import { ago } from '@/shared/utils/format';
import { MINUTE_MS } from '@/shared/utils/time-units';
import { useComputer } from '@/features/pairing/api/computer';

// How a person lets their agent use their own computer: one command, run once, on that computer. It pairs with the hub
// (the code in it is good once), fetches its tunnel and keeps itself connected, so there is nothing to answer and nothing
// to keep up. The sheet shows the command, waits for the computer, and then the connector to add (agentlab-local, apps/local).

function guessOs(): Os {
  const agent = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  if (agent.includes('Windows')) return 'windows';
  if (agent.includes('Linux') && !agent.includes('Android')) return 'linux';
  return 'mac';
}

/** The row on the agent's sign-ins page, and the sheet it opens. */
export function ConnectComputer({ agent }: { agent: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Row
        icon={<GlyphTile icon="terminal" />}
        title="Connect your computer"
        detail="Let the agent use its files"
        chevron
        render={press(() => {
          setOpen(true);
        })}
      />
      <PageSheet open={open} onOpenChange={setOpen} title="Connect your computer">
        {open && <Sheet agent={agent} />}
      </PageSheet>
    </>
  );
}

function Sheet({ agent }: { agent: string }) {
  const read = useComputer(agent, true);
  const act = useAct();
  const [os, setOs] = useState<Os>(guessOs);
  const [again, setAgain] = useState(false); // pairing another computer while one is connected
  const asked = useRef(false);
  const d = read.data;
  const pair = () => act(`/api/agents/${agent}/computer/pair`, {}, { quiet: true });

  // the command is ready as the sheet opens: a code is made for it when there is none and no computer yet
  useEffect(() => {
    if (!d?.relay || d.pairing || d.computer || asked.current) return;
    asked.current = true;
    void pair();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per open; `pair` changes every render
  }, [d]);

  if (read.isError) {
    return (
      <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t reach the hub">
        {read.error.message}
      </EmptyState>
    );
  }
  if (!d) return <SkeletonRows count={4} />;
  if (!d.relay) {
    return (
      <EmptyState icon={<Icon name="globe" />} title="Not set up on this hub yet">
        Computers connect through the hub’s public address for them, and this hub doesn’t have one. Whoever runs the hub
        sets it (hooks_domain in its cluster file).
      </EmptyState>
    );
  }
  if (d.pairing && (!d.computer || again)) {
    return (
      <Waiting
        agent={agent}
        d={d}
        os={os}
        onOs={setOs}
        onNew={() => {
          void pair();
        }}
        keep={
          d.computer && again
            ? {
                name: d.computer.name,
                onKeep: () => {
                  setAgain(false);
                },
              }
            : undefined
        }
      />
    );
  }
  if (d.computer) {
    return (
      <Connected
        agent={agent}
        computer={d.computer}
        onAnother={() => {
          setAgain(true);
          void pair();
        }}
      />
    );
  }
  return <SkeletonRows count={4} />;
}

function Systems({ os, onOs }: { os: Os; onOs: (os: Os) => void }) {
  return (
    <SegmentedControl
      stretch
      aria-label="Your computer"
      value={os}
      onValueChange={(v) => {
        onOs(v === 'windows' || v === 'linux' ? v : 'mac');
      }}
    >
      {LOCAL_SYSTEMS.map((o) => (
        <SegmentedControlItem key={o} value={o}>
          {SYSTEM_NAMES[o]}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

/** The command, and the wait for the computer to run it. */
function Waiting({
  agent,
  d,
  os,
  onOs,
  onNew,
  keep,
}: {
  agent: string;
  d: ComputerPage;
  os: Os;
  onOs: (os: Os) => void;
  onNew: () => void;
  keep: { name: string; onKeep: () => void } | undefined;
}) {
  const now = useNow(5000);
  const pairing = d.pairing;
  if (!pairing) return null;
  const left = pairing.expiresMs - now;
  const expired = left <= 0;
  // a dead code's command is not shown at all: nothing to copy that cannot work
  if (expired) {
    return (
      <Stack>
        <Group>
          <Row icon={<GlyphTile icon="refresh" />} title="Get a new command" variant="action" render={press(onNew)} />
          <Row
            icon={<GlyphTile icon="clock" tone="warn" />}
            title="That code expired"
            detail="Codes work for 15 minutes"
          />
          {keep && <Row title={`Keep using ${keep.name}`} variant="action" render={press(keep.onKeep)} />}
        </Group>
      </Stack>
    );
  }
  return (
    <Stack>
      <Systems os={os} onOs={onOs} />
      <CopyBlock
        header={os === 'windows' ? 'Run this in PowerShell' : 'Run this in a terminal'}
        footer="Once, on that computer. It installs, connects and keeps running in the background, and asks nothing. It shares one folder, agentlab in your home folder."
        text={installCommand(os, { hub: d.relay, agent, code: pairing.code })}
        wrap
        onCopy={(text) => void copyText(text, 'Command copied')}
      />
      <Group>
        <Row
          icon={<Spinner />}
          title="Waiting for your computer…"
          detail={`Works for ${Math.max(1, Math.round(left / MINUTE_MS))} more min`}
          wrap
        />
        {keep && <Row title={`Keep using ${keep.name}`} variant="action" render={press(keep.onKeep)} />}
      </Group>
    </Stack>
  );
}

type Computer = NonNullable<ComputerPage['computer']>;

/** The computer that is connected: how it is, and what the agent’s connector needs. */
function Connected({ agent, computer, onAnother }: { agent: string; computer: Computer; onAnother: () => void }) {
  const act = useAct();
  const copy = (what: string) => (text: string) => void copyText(text, what);
  const add = () =>
    void act(
      `/api/agents/${agent}/accounts/act`,
      { action: 'mcp-custom', name: computer.name, url: computer.address, token: computer.token },
      { refusal: true },
    ).then((ok) => {
      if (ok) say(`${computer.name} added for Claude and Codex. Start a new chat to use it.`);
    });
  const forget = () =>
    void act(
      `/api/agents/${agent}/computer/forget`,
      {},
      {
        confirm: {
          title: `Forget ${computer.name}?`,
          text: 'Its address and token stop working. Run the command again to connect it.',
          confirm: 'Forget',
          danger: true,
        },
      },
    );
  return (
    <Stack>
      <Group footer={!computer.online ? 'It reconnects by itself when the computer is on.' : computer.why || undefined}>
        {!computer.online ? (
          <Row
            icon={<GlyphTile icon="clock" tone="warn" />}
            title="Offline"
            detail={`${computer.name}${computer.seenMs ? ` · seen ${ago(computer.seenMs)}` : ''}`}
          />
        ) : computer.why ? (
          <Row
            icon={<GlyphTile icon="alert" tone="bad" />}
            title="Not answering through the hub"
            detail={computer.name}
            wrap
          />
        ) : (
          <Row
            icon={<GlyphTile icon="check" tone="ok" />}
            title="Connected"
            detail={`${computer.name} · seen ${ago(computer.seenMs)}`}
          />
        )}
      </Group>
      <CopyBlock
        header="Connector address"
        footer="The same address every time, even when the computer’s connection changes."
        text={computer.address}
        wrap
        onCopy={copy('Address copied')}
      />
      <CopyBlock header="Token" text={computer.token} wrap onCopy={copy('Token copied')} />
      <Group footer="Or paste the address and token into the connector yourself.">
        <Row icon={<GlyphTile icon="plus" />} title={`Add to ${agent}`} variant="action" render={press(add)} />
      </Group>
      <Group>
        <Row icon={<GlyphTile icon="terminal" />} title="Connect a different computer" render={press(onAnother)} />
        <Row icon={<GlyphTile icon="trash" />} title={<Danger>Forget this computer</Danger>} render={press(forget)} />
      </Group>
    </Stack>
  );
}
