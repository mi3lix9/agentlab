import { Link } from 'react-router';
import { useAgents, useNowBoard } from '@/shared/api/queries';
import type { NowAgent } from '@agentlab/core/hub';
import type { AgentCard } from '@agentlab/core/hub-agents';
import { AGENT_STATES, agentState, chatsLine, ONLINE, pageOf } from '@/shared/utils/agentState';
import { gbFromMB, plural } from '@/shared/utils/format';
import { peopleOnline } from '@/shared/utils/hostAgent';
import { useCanSee } from '@/shared/hooks/useCanSee';
import { Button, EmptyState, Group, Icon, Row, SkeletonRows, Status, AgentMark, page, Screen } from '@agentlab/ui';
import { HostAgentCard } from '@/features/host-agent';

function AgentRow({ a, now }: { a: AgentCard; now?: NowAgent }) {
  const online = ONLINE[a.state ?? (a.online ? 'online' : 'offline')];
  const work = now && a.online ? agentState(now) : null;
  const shown = work && work.state !== 'done' ? AGENT_STATES[work.state] : null;
  return (
    <Row
      icon={<AgentMark name={a.name} />}
      title={a.name}
      // your own agent's row names its chats; anyone else's says how many
      detail={(work && work.state !== 'done' && now ? chatsLine(now) : '') || (work?.step ?? online.label)}
      trailing={
        shown ? (
          <Status tone={shown.tone} live={work?.state === 'working'}>
            {shown.label}
          </Status>
        ) : (
          <Status tone={online.tone}>{online.label}</Status>
        )
      }
      chevron
      render={page(pageOf(a, work?.state))}
    />
  );
}

export default function Agents() {
  const agents = useAgents();
  const canSee = useCanSee();
  const now = useNowBoard().data?.agents ?? [];
  const all = agents.data?.agents ?? [];
  const host = all.find((a) => a.host);
  const mine = all.filter((a) => !a.host && a.mine === true);
  const others = all.filter((a) => !a.host && a.mine !== true);
  const memory = agents.data?.memory;
  const { online, total } = peopleOnline(all);
  const nowOf = (name: string) => now.find((n) => n.name === name);
  return (
    <Screen
      title="Agents"
      status={
        agents.data &&
        total > 0 && (
          <Status tone={online === total ? 'ok' : 'warn'}>{`${online} of ${plural(total, 'agent')} online`}</Status>
        )
      }
    >
      {agents.isPending ? (
        <SkeletonRows count={3} />
      ) : (
        <>
          {host && <HostAgentCard a={host} now={nowOf(host.name)} />}
          {mine.length + others.length === 0 ? (
            <EmptyState
              icon={<Icon name="bot" />}
              title="No agents yet"
              action={
                canSee('/manage') ? (
                  <Button variant="tinted" render={<Link to="/manage" />}>
                    Add an agent
                  </Button>
                ) : undefined
              }
            >
              Each person gets an agent of their own, in its own container.
            </EmptyState>
          ) : (
            <>
              {mine.length > 0 && (
                <Group
                  header="Yours"
                  footer={
                    memory
                      ? `Every agent together uses ${gbFromMB(memory.usedMB)} of ${gbFromMB(memory.poolMB, 0)} GB of memory.`
                      : undefined
                  }
                >
                  {mine.map((a) => (
                    <AgentRow key={a.name} a={a} now={nowOf(a.name)} />
                  ))}
                </Group>
              )}
              {others.length > 0 && (
                <Group
                  header={mine.length ? 'Others' : 'Agents'}
                  footer="You see whether they’re up, never their chats."
                >
                  {others.map((a) => (
                    <AgentRow key={a.name} a={a} now={nowOf(a.name)} />
                  ))}
                </Group>
              )}
            </>
          )}
        </>
      )}
    </Screen>
  );
}
