import { useEffect, type ReactNode } from 'react';
import { useLocation, useParams } from 'react-router';
import { useAgent, useDevices, useNav, useNowBoard, useNudges } from '../api/queries';
import type { AgentPage } from '../api/types';
import { agentState, ONLINE } from '../lib/agentState';
import { Launch, readiness } from '../app/AgentCard';
import { NowBoard } from '../app/NowBoard';
import { Screen } from '../app/Screen';
import { StackBlock } from '../app/stacks';
import { useCanSee } from '../app/useCanSee';
import { CHANNEL_STATE, chatApp, statePill } from '../lib/companion';
import { fsLine } from '../lib/convert';
import { gb, gbFromMB, pct, plural } from '../lib/format';
import { Devices } from './accounts/Devices';
import { NudgeAll, Nudges } from './accounts/Nudges';
import { LinkButton } from '../ui/Button';
import { Card } from '../ui/Card';
import { LinkList } from '../ui/chrome';
import { ConvertProgress } from '../ui/ConvertProgress';
import { Icon } from '../ui/Icon';
import { Stack } from '../ui/layout';
import { Callout, Empty, Hero, Section } from '../ui/page';
import { Ring } from '../ui/Ring';
import { StateLine } from '../ui/StateLine';
import { Badge, CompanionAvatar, Count, HostTag, Pill, type Tone } from '../ui/status';
import { HOST_AGENT, HOST_AGENT_ABOUT } from '../app/menu';

export function Agent() {
  const { name = '' } = useParams();
  const query = useAgent(name);
  return (
    <Screen title={query.data?.agent.host ? HOST_AGENT : name} query={query}>
      {(d) => <AgentView name={name} d={d} />}
    </Screen>
  );
}

// the agent's own parts, each opened from its row (a #hash on this page) in place of the overview
const PARTS = ['devices', 'restarts', 'containers', 'resources'] as const;
type Part = (typeof PARTS)[number];
const partOf = (hash: string) => PARTS.find((p) => `#${p}` === hash);

function AgentView({ name, d }: { name: string; d: AgentPage }) {
  const live = useNowBoard().data?.agents.find((a) => a.name === name);
  const { hash } = useLocation();
  const own = d.mine && d.agent.online;
  const parts: Record<Part, ReactNode> = {
    devices: own && <Devices agent={name} />,
    restarts: own && <Nudges agent={name} />,
    containers: d.containers && <Containers d={d} />,
    resources: (!!d.agent.resources || !!d.disk || !!d.convert) && <Resources d={d} />,
  };
  const opened = partOf(hash);
  const part = opened && parts[opened];
  useEffect(() => {
    if (opened) window.scrollTo({ top: 0 });
  }, [opened]);
  if (part)
    return (
      <>
        <div>
          <LinkButton label={d.agent.host ? HOST_AGENT : name} icon="back" variant="quiet" small to={`/agents/${name}`} />
        </div>
        {part}
      </>
    );
  return (
    <>
      <Head name={name} d={d} />
      {own && d.agent.onboarded === false && (
        <Callout
          tone="info"
          icon="bot"
          title={`Finish setting up ${d.agent.host ? 'the host agent' : name}`}
          action={<LinkButton label="Set up" icon="arrow" variant="primary" small to={`/agents/${name}/onboarding`} />}
        >
          Sign in to Claude Code or Codex; the chat opens once that is done.
        </Callout>
      )}
      {live && (
        <Section
          title="Right now"
          sub={<StateLine {...agentState(live)} />}
          right={own && live.limited > 0 && <NudgeAll agent={name} min={1} />}
        >
          <NowBoard agents={[live]} linked={false} />
        </Section>
      )}
      <Companions name={name} d={d} />
      <PublicUrls name={name} d={d} />
      <Manage name={name} d={d} parts={parts} />
    </>
  );
}

/** The agent, how it is ("● Ready"; what it is doing is Right now's state line) and, for its owner, the ways into it. */
function Head({ name, d }: { name: string; d: AgentPage }) {
  const off = d.agent.state && d.agent.state !== 'online' ? ONLINE[d.agent.state] : null;
  const [state, tone]: [string, Tone] = off
    ? [off.label, off.tone]
    : !d.up
      ? ['Offline', 'bad']
      : !d.agent.online
        ? ['Not answering', 'warn']
        : d.agent.onboarded === false
          ? ['Setting up', 'warn']
          : ['Ready', 'ok'];
  const host = d.agent.host;
  // the people's agents are named a tier of their own only where there is a host agent to tell them from
  const tiers = useNav().data?.agents.some((a) => a.host);
  return (
    <Hero
      profile={name}
      avatar={<Badge name={name} size="xl" />}
      eyebrow={host ? 'On the host, not in a container' : tiers && 'Container agent'}
      title={
        host ? (
          <>
            {HOST_AGENT}
            <HostTag />
          </>
        ) : (
          name
        )
      }
      sub={
        <>
          <Pill tone={tone} dot>
            {state}
          </Pill>
          {host ? ` · ${HOST_AGENT_ABOUT}` : d.owner && !d.mine ? ` · ${d.owner}` : ''}
        </>
      }
      actions={d.mine && d.agent.links && <Launch agent={name} links={d.agent.links} />}
    />
  );
}

function Companions({ name, d }: { name: string; d: AgentPage }) {
  // one row per companion, its chat apps in it; adding an app is on the companion's own Channels page
  const only = d.companions[0];
  // companions are the people's agents': the host agent has none to set up
  if (!only && (!d.mine || d.agent.host)) return null;
  return (
    <Section title="Companions" sub="Who answers for this agent in your chat apps">
      <LinkList
        label={`${name}'s companions`}
        rows={[
          ...d.companions.map((c) => {
            const [label, tone] = statePill(c.state);
            const apps = c.apps.map((here) => {
              const [where] = CHANNEL_STATE[here.state];
              return here.state === 'live' ? chatApp(here.id).name : `${chatApp(here.id).name} (${where.toLowerCase()})`;
            });
            return {
              to: `/agents/${name}/${c.name}`,
              title: c.display,
              icon: <CompanionAvatar profile={name} size="sm" />,
              detail: [apps.join(', '), c.waiting ? `${c.waiting} need you` : '', `${c.working} working`]
                .filter(Boolean)
                .join(' · '),
              end: (
                <>
                  {c.waiting > 0 && <Count n={c.waiting} />}
                  <Pill tone={tone} dot>
                    {label}
                  </Pill>
                </>
              ),
            };
          }),
          ...(d.mine && !only && d.agent.links?.chat
            ? [
                {
                  to: d.agent.links.chat,
                  title: 'Set up a companion',
                  detail: 'Type /companion in the agent’s chat and it sets one up with you.',
                  icon: <Icon name="plus" size={18} />,
                },
              ]
            : []),
        ]}
      />
    </Section>
  );
}

/** What this agent has put on the internet (`agentlab expose`): anyone can open these, no sign-in. */
function PublicUrls({ name, d }: { name: string; d: AgentPage }) {
  if (!d.public?.length) return null;
  return (
    <Section title="Public URLs" sub="Open to anyone, no sign-in. Change them with agentlab expose / unexpose">
      <LinkList
        label={`${name}'s public URLs`}
        rows={d.public.map((r) => ({
          id: r.name,
          to: r.url,
          title: r.name,
          icon: <Icon name="link" size={18} />,
          detail: `port ${r.port}${r.path ? ` · ${r.path} only` : ''} · ${r.url}`,
        }))}
      />
    </Section>
  );
}

/** One row per part of the agent, as Settings lists its pages. */
function Manage({ name, d, parts }: { name: string; d: AgentPage; parts: Record<Part, ReactNode> }) {
  const canSee = useCanSee();
  const a = d.agent;
  const r = a.resources;
  const connectors = a.connectors?.filter((c) => c.signedIn).length ?? 0;
  const down = d.containers?.flatMap((s) => s.containers).filter((c) => !c.healthy).length ?? 0;
  const all = d.containers?.flatMap((s) => s.containers).length ?? 0;
  const rows = [
    d.mine && {
      to: `/agents/${name}/accounts`,
      title: 'Accounts & connectors',
      icon: <Icon name="key" size={18} />,
      tile: a.online && !readiness(a).startsWith('Ready') ? ('warn' as const) : true,
      detail: a.online ? `${readiness(a)} · ${plural(connectors, 'connector')} signed in` : undefined,
    },
    parts.devices && {
      to: `/agents/${name}#devices`,
      title: 'Devices',
      icon: <Icon name="phone" size={18} />,
      tile: true,
      detail: <DevicesNote agent={name} />,
    },
    parts.restarts && {
      to: `/agents/${name}#restarts`,
      title: 'Usage-limit restarts',
      icon: <Icon name="clock" size={18} />,
      tile: true,
      detail: <RestartsNote agent={name} />,
    },
    d.mine &&
      canSee('/jobs') && {
        to: `/jobs?where=${encodeURIComponent(`agent:${name}`)}`,
        title: 'Jobs',
        icon: <Icon name="list" size={18} />,
        tile: true,
        detail: 'Reviews, Docket steps and restarts in the background',
      },
    parts.containers && {
      to: `/agents/${name}#containers`,
      title: 'Containers',
      icon: <Icon name="layers" size={18} />,
      tile: down ? ('bad' as const) : true,
      detail: down ? `${down} of ${all} down` : `${all} · all healthy`,
    },
    parts.resources && {
      to: `/agents/${name}#resources`,
      title: d.disk ? 'Memory & disk' : 'Memory',
      icon: <Icon name="disk" size={18} />,
      tile: true,
      detail: [
        r && `${gbFromMB(r.usedMB)} of ${gbFromMB(r.limitMB || 0, 0)} GB memory${a.host ? ' on this machine' : ''}`,
        d.disk && `${gb(d.disk.avail, 0)} disk free`,
        fsLine(d.disk, d.convert),
      ]
        .filter(Boolean)
        .join(' · '),
    },
    // the host agent's settings are [host_agent] in cluster.toml, not a stack's config
    canSee('/config') &&
      !a.host && {
        to: `/config/agentlab-agent-${name}`,
        title: 'Config',
        icon: <Icon name="sliders" size={18} />,
        tile: true,
      },
  ].filter((row) => !!row);
  return rows.length > 0 && <LinkList label={`${name}'s settings`} rows={rows} />;
}

function DevicesNote({ agent }: { agent: string }) {
  const list = useDevices(agent).data?.devices;
  if (!list?.length) return 'Pair the T3 app on your phone or computer';
  const now = list.filter((x) => x.connected).length;
  return `${plural(list.length, 'device')}${now ? ` · ${now} connected` : ''} · pair another`;
}

function RestartsNote({ agent }: { agent: string }) {
  const paused = useNudges(agent).data?.nudges.filter((n) => n.state === 'scheduled' || n.state === 'failed').length;
  return paused ? `${paused} paused, each continues once its limit resets` : 'Nothing paused';
}

function Containers({ d }: { d: AgentPage }) {
  return (
    <Section title="Containers" icon="layers" sub="Logs and restarts for the agent and its companions">
      <Card>
        {d.containers?.length ? (
          d.containers.map((s) => <StackBlock key={s.id} stack={s} />)
        ) : (
          <Empty title="No containers found" icon="layers" />
        )}
      </Card>
    </Section>
  );
}

function Resources({ d }: { d: AgentPage }) {
  const r = d.agent.resources;
  return (
    <Section title={d.disk ? 'Memory & disk' : 'Memory'} icon="disk">
      <Stack gap="lg">
        {r && (
          <Ring
            label="Memory"
            pct={pct(r.usedMB, r.limitMB || 1)}
            value={`${gbFromMB(r.usedMB)} GB`}
            sub={`of ${gbFromMB(r.limitMB || 0, 0)} GB${d.agent.host ? ' on this machine' : ''}${r.running.length ? ` · ${r.running.length} heavy running` : ''}`}
          />
        )}
        {d.disk && (
          <Ring
            label="Disk"
            pct={pct(d.disk.used, d.disk.size)}
            value={`${gb(d.disk.avail, 0)} free`}
            sub={`${gb(d.disk.used)} of ${gb(d.disk.size, 0)} used${!d.convert && d.disk.fs ? ` · ${fsLine(d.disk)}` : ''}`}
          />
        )}
        {d.convert && <ConvertProgress c={d.convert} />}
      </Stack>
    </Section>
  );
}
