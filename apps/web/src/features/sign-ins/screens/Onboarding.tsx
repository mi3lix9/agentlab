import { useState } from 'react';
import { useParams } from 'react-router';
import { useAccounts } from '@/shared/api/queries';
import type { AccountsPage } from '@agentlab/core/hub-agents';
import { EmptyState, Group, Icon, Row, SkeletonRows, Status, GlyphTile, press, Screen } from '@agentlab/ui';
import { webRoute } from '@/shared/utils/t3';
import { useAct } from '@/shared/hooks/act';
import { AddConnector, CODEX_NOTE, ConnectorRow, FlowRow } from './signIns';

/** A new agent's setup: an AI account, then (optional) connectors and GitHub, then into its chat. */
export default function Onboarding() {
  const { name = '' } = useParams();
  const read = useAccounts(name);
  const d = read.data;
  const steps = d ? marks(d) : [];
  const count = steps.filter(Boolean).length;
  return (
    <Screen
      title={d?.onboarding.done ? `${name} is ready` : `Set up ${name}`}
      back={{ label: name, to: `/agents/${name}` }}
      width="readable"
      status={
        d && (
          <Status tone={count === steps.length ? 'ok' : 'idle'}>
            {count === steps.length ? 'Every step done' : `${count} of ${steps.length} steps done`}
          </Status>
        )
      }
    >
      {read.isError ? (
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t reach this agent">
          {read.error.message}
        </EmptyState>
      ) : !d ? (
        <SkeletonRows count={8} />
      ) : (
        <Steps agent={name} d={d} />
      )}
    </Screen>
  );
}

const marks = (d: AccountsPage): [boolean, boolean, boolean] => {
  const done = (id: string) => d.onboarding.steps.some((s) => s.id === id && s.done);
  return [done('claude') || done('codex'), done('connectors'), done('github')];
};

function Steps({ agent, d }: { agent: string; d: AccountsPage }) {
  const [ai, tools, github] = marks(d);
  const now = marks(d).indexOf(false);
  const [adding, setAdding] = useState(false);
  return (
    <>
      <Group
        header={ai ? '1 · Sign in to an AI · done' : '1 · Sign in to an AI'}
        footer={`Claude Code or Codex, with your own account. One is enough; add the other any time. ${CODEX_NOTE}`}
      >
        {d.ai.map((f) => (
          <FlowRow key={f.key} agent={agent} f={f} keys={d.keys} next={now === 0} />
        ))}
      </Group>
      <Group
        header={tools ? '2 · Connect your tools · done' : '2 · Connect your tools · optional'}
        footer="Each connector becomes a tool for both Claude and Codex, like Linear or Notion. One sign-in each."
      >
        {d.connectors.map((c) => (
          <ConnectorRow key={c.key} agent={agent} c={c} />
        ))}
        <AddConnector agent={agent} open={adding} onOpenChange={setAdding} />
      </Group>
      <Group
        header={github ? '3 · GitHub · done' : '3 · GitHub · optional'}
        footer="So the agent can clone, push and open pull requests as you."
      >
        <FlowRow agent={agent} f={d.github} keys={d.keys} next={now === 2} />
      </Group>
      <Finish agent={agent} d={d} />
    </>
  );
}

function Finish({ agent, d }: { agent: string; d: AccountsPage }) {
  const act = useAct();
  if (d.onboarding.done)
    return (
      <Group footer="Open your chat: this browser signs in to it on the way.">
        <Row icon={<GlyphTile icon="check" tone="ok" />} title="All set" />
        <Row
          icon={<GlyphTile icon="chat" />}
          title="Open T3"
          variant="action"
          render={press(() => {
            window.location.assign(webRoute(agent));
          })}
        />
      </Group>
    );
  return (
    <Group
      footer={
        d.onboarding.ready
          ? 'That is all it needs. You can change any of this later.'
          : 'Sign in to Claude Code or Codex to finish.'
      }
    >
      <Row
        icon={<GlyphTile icon="check" tone={d.onboarding.ready ? 'accent' : undefined} />}
        title="Finish setup"
        variant="action"
        disabled={!d.onboarding.ready}
        render={press(() => void act(`/api/agents/${agent}/onboarding/finish`))}
      />
    </Group>
  );
}
