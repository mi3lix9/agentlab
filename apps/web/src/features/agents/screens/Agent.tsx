import { useEffect, useState } from 'react';
import { useLocation, useParams } from 'react-router';
import { useRestart } from '@/shared/api/actions';
import { useAgent, useDevices, useJobs, useNowBoard, useWatches } from '@/shared/api/queries';
import { useOpenT3 } from '@/shared/api/t3';
import type { RunningChat } from '@agentlab/core/hub';
import type { AgentCard, AgentPage } from '@agentlab/core/hub-agents';
import { AGENT_STATES, agentState, chatSince, chatTitle, ONLINE, stateLink } from '@/shared/utils/agentState';
import {
  useNow,
  AgentMark,
  GlyphTile,
  LiveCard,
  page,
  press,
  QuickActions,
  Screen,
  StatusPart,
  say,
  sayError,
  useAsk,
  Count,
  EmptyState,
  Group,
  Icon,
  Meter,
  Row,
  SkeletonRows,
  Status,
} from '@agentlab/ui';
import { CHANNEL_STATE, chatApp, statePill } from '@/shared/utils/companion';
import { fsLine } from '@/shared/utils/convert';
import { groupOf } from '@/shared/utils/jobs';
import { capitalize, gb, gbFromMB, named, pct, plural } from '@/shared/utils/format';
import { agentName, HOST_AGENT_WHERE } from '@/shared/utils/hostAgent';
import { watchesLine } from '@/shared/utils/watch';
import { useCanSee } from '@/shared/hooks/useCanSee';
import { AppTile } from '@/shared/components/AppTile';
import { Devices, devicesLine, FailedChats, nowLine, Restarts, useNudgeAll, useRestartsLine } from './agentParts';
import { ContainerRow, stackTitle } from '@/features/stacks';
import { Conversion } from '@/features/storage';
import { Watches } from '@/features/watches';
import { useModels } from '@/features/models';

/** "Ready · Claude + Codex · no GitHub", or why it isn't. */
function readiness(a: AgentCard): string {
  const signed = (k: string) => a.accounts?.find((x) => x.key === k)?.signedIn;
  const ai = ['claude', 'codex'].filter(signed).map(capitalize);
  return ai.length ? `Ready · ${ai.join(' + ')}${signed('github') ? '' : ' · no GitHub'}` : 'No AI account yet';
}

// the agent's own parts, each opened from its row (a #hash on this page, as bookmarks have them)
const PARTS = {
  running: 'Running chats',
  devices: 'Devices',
  restarts: 'Usage-limit restarts',
  failed: 'Failed chats',
  watches: 'PR watches',
  containers: 'Containers',
  resources: 'Memory and disk',
};
type Part = keyof typeof PARTS;
const partOf = (hash: string) => (Object.keys(PARTS) as Part[]).find((p) => `#${p}` === hash);

export default function Agent() {
  const { name = '' } = useParams();
  const { hash, search } = useLocation();
  const read = useAgent(name);
  const d = read.data;
  const title = d ? agentName({ name, host: d.agent.host }) : name;
  const part = partOf(hash);
  useEffect(() => {
    if (part) window.scrollTo({ top: 0 });
  }, [part]);

  if (read.isError)
    return (
      <Screen title={name} back={{ label: 'Agents', to: '/agents' }}>
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t reach this agent">
          {read.error.message}
        </EmptyState>
      </Screen>
    );
  if (part)
    return (
      <Screen
        title={part === 'resources' && d?.agent.host ? 'Memory' : PARTS[part]}
        back={{ label: title, to: `/agents/${name}` }}
      >
        {!d ? (
          <SkeletonRows count={5} />
        ) : (
          <PartView part={part} name={name} d={d} pairing={new URLSearchParams(search).has('pair')} />
        )}
      </Screen>
    );
  return <AgentView name={name} title={title} d={d} />;
}

/** Every chat running now, by name: the owner's alone. */
function RunningPart({ own, name }: { own: boolean; name: string }) {
  const board = useNowBoard();
  const chats = own ? (board.data?.agents.find((a) => a.name === name)?.chats ?? []) : [];
  if (board.isPending) return <SkeletonRows count={3} />;
  if (!chats.length)
    return (
      <EmptyState icon={<Icon name="chat" />} title="Nothing running">
        Chats that are working or waiting on you show up here.
      </EmptyState>
    );
  return (
    <Group footer="Tap one to open it in T3.">
      <RunningChats chats={chats} all />
    </Group>
  );
}

function PartView({ part, name, d, pairing }: { part: Part; name: string; d: AgentPage; pairing: boolean }) {
  if (part === 'running') return <RunningPart own={d.mine && d.agent.online} name={name} />;
  if (part === 'devices')
    return <Devices agent={name} named={d.agent.host ? 'the host agent' : name} pairing={pairing} />;
  if (part === 'restarts') return <Restarts agent={name} />;
  if (part === 'failed') return <FailedChats agent={name} />;
  if (part === 'watches') return <Watches agent={name} />;
  if (part === 'containers')
    return d.containers?.length ? (
      <>
        {d.containers.map((s) => (
          <Group key={s.id} header={stackTitle(s)}>
            {s.containers.map((c) => (
              <ContainerRow key={c.name} stack={s} c={c} />
            ))}
          </Group>
        ))}
      </>
    ) : (
      <EmptyState icon={<Icon name="server" />} title="No containers found" />
    );
  const r = d.agent.resources;
  return (
    <>
      {r && (
        <Group
          header="Memory"
          footer={`${r.running.length ? `${plural(r.running.length, 'heavy job')} running. ` : ''}${d.agent.host ? 'Of this machine’s memory.' : 'Its share of the memory every agent shares.'}`}
        >
          <Row
            title={
              <Meter
                value={pct(r.usedMB, r.limitMB || 1)}
                label={`${gbFromMB(r.usedMB)} of ${gbFromMB(r.limitMB || 0, 0)} GB`}
              />
            }
          />
        </Group>
      )}
      {d.disk && (
        <Group header="Disk" footer={!d.convert && d.disk.fs ? (fsLine(d.disk) ?? undefined) : undefined}>
          <Row
            title={
              <Meter
                value={pct(d.disk.used, d.disk.size)}
                label={`${gb(d.disk.used)} of ${gb(d.disk.size, 0)} · ${gb(d.disk.avail, 0)} free`}
              />
            }
          />
          {d.convert && <Conversion c={d.convert} retry={false} name="Its disk" />}
        </Group>
      )}
    </>
  );
}

function AgentView({ name, title, d }: { name: string; title: string; d?: AgentPage }) {
  const now = useNowBoard().data?.agents.find((a) => a.name === name);
  const openT3 = useOpenT3();
  const a = d?.agent;
  const own = !!d?.mine && !!a?.online;
  const off = a?.state && a.state !== 'online' ? ONLINE[a.state] : null;
  const [state, tone] = !d
    ? ['', 'idle' as const]
    : off
      ? [off.label, off.tone]
      : !d.up
        ? ['Offline', 'bad' as const]
        : !a?.online
          ? ['Not answering', 'warn' as const]
          : a.onboarded === false
            ? ['Setting up', 'warn' as const]
            : ['Ready', 'ok' as const];
  const work = now && a?.online ? agentState(now) : null;
  // the Working card names its one chat and opens it; with several it opens the list
  const isBusy = work?.state === 'working' || work?.state === 'you';
  const onlyChat = own && isBusy && now?.chats.length === 1 ? now.chats[0] : undefined;
  return (
    <Screen
      title={title}
      back={{ label: 'Agents', to: '/agents' }}
      mark={a && <AgentMark name={name} host={a.host} />}
      status={
        d && (
          <>
            <Status tone={tone}>{state}</Status>
            {a?.host && <StatusPart>{HOST_AGENT_WHERE}</StatusPart>}
            {!a?.host && !d.mine && d.owner && <StatusPart>{d.owner}</StatusPart>}
          </>
        )
      }
    >
      {!d || !a ? (
        <SkeletonRows count={6} />
      ) : (
        <>
          {d.mine && a.links && (
            <QuickActions
              aria-label="Open"
              actions={
                // the host agent has its chat alone: no terminal, files or browser behind the gate
                a.host
                  ? [
                      { label: 'Chat', icon: 'chat', onClick: openT3(a.links.chat) },
                      { label: 'Pair', icon: 'plus', to: `/agents/${name}?pair#devices` },
                    ]
                  : [
                      { label: 'Chat', icon: 'chat', onClick: openT3(a.links.chat) },
                      { label: 'Terminal', icon: 'terminal', href: a.links.terminal, disabled: !a.links.terminal },
                      { label: 'Files', icon: 'folder', href: a.links.files, disabled: !a.links.files },
                      {
                        label: 'Browser',
                        icon: 'globe',
                        href: a.links.browser ?? undefined,
                        disabled: !a.links.browser,
                      },
                    ]
              }
            />
          )}
          {own && a.onboarded === false && (
            <Group footer="Sign in to Claude Code or Codex; the chat opens once that is done.">
              <Row
                icon={<GlyphTile icon="sparkle" tone="accent" />}
                title={a.host ? 'Finish its setup' : `Finish setting up ${name}`}
                chevron
                render={page(`/agents/${name}/onboarding`)}
              />
            </Group>
          )}
          {work && work.state !== 'done' && (
            <LiveCard
              mark={<AgentMark name={name} host={a.host} />}
              title={AGENT_STATES[work.state].label}
              step={onlyChat ? chatTitle(onlyChat) : work.step}
              waiting={work.state === 'you'}
              to={own ? stateLink(name, work.state) : undefined}
              onOpen={own && onlyChat?.link && isBusy ? openT3(onlyChat.link) : undefined}
            />
          )}
          {now && (
            <RightNow
              name={name}
              chat={now.chat}
              chats={own ? now.chats : []}
              line={nowLine(now)}
              own={own}
              limited={now.limited}
              failed={now.failed}
              recovered={now.recovered}
              stuck={work?.state === 'stuck'}
            />
          )}
          <Companions name={name} d={d} />
          <Settings name={name} d={d} own={own} />
          {!d.mine && a.accounts && a.accounts.length > 0 && (
            <Group header="Accounts" footer="Whether it can work, never its sign-ins themselves.">
              {a.accounts.map((acc) => (
                <Row
                  key={acc.key}
                  icon={<GlyphTile icon="key" tone={acc.signedIn ? undefined : 'warn'} />}
                  title={acc.label}
                  trailing={
                    <Status tone={acc.signedIn ? 'ok' : 'idle'}>{acc.signedIn ? 'Signed in' : 'Not signed in'}</Status>
                  }
                />
              ))}
            </Group>
          )}
          {d.mine && <Restart name={name} d={d} />}
        </>
      )}
    </Screen>
  );
}

const SHOWN_CHATS = 5;

/** The chats working or waiting on you, newest first, each opening that chat in T3; `all` lists every one. */
function RunningChats({ chats, all }: { chats: RunningChat[]; all?: boolean }) {
  const openT3 = useOpenT3();
  const now = useNow(30_000);
  const shown = all ? chats : chats.slice(0, SHOWN_CHATS);
  return (
    <>
      {shown.map((c) => (
        <Row
          key={c.thread}
          icon={<GlyphTile icon="chat" tone={c.waiting ? 'warn' : undefined} />}
          title={chatTitle(c)}
          detail={[c.waiting ? 'Waits on you' : 'Working', c.background && 'background', chatSince(c, now)]
            .filter(Boolean)
            .join(' · ')}
          chevron
          render={press(openT3(c.link))}
        />
      ))}
      {!all && chats.length > shown.length && (
        <Row
          icon={<GlyphTile icon="list" />}
          title={`+${chats.length - shown.length} more`}
          detail="Every chat running now"
          chevron
          render={page('#running')}
        />
      )}
    </>
  );
}

/** How busy it is: the running chats by name for its owner, counts for everyone. */
function RightNow({
  name,
  chat,
  chats,
  line,
  own,
  limited,
  failed,
  recovered,
  stuck,
}: {
  name: string;
  chat: string;
  chats: RunningChat[];
  line: string;
  own: boolean;
  limited: number;
  failed: number;
  recovered: number;
  stuck: boolean;
}) {
  const failing = failed - recovered;
  const openT3 = useOpenT3();
  return (
    <Group header="Right now">
      <RunningChats chats={chats} />
      <Row
        icon={<GlyphTile icon="chat" />}
        title={chats.length ? 'Open the latest chat' : 'Open the chat'}
        detail={line}
        chevron
        render={press(openT3(chat))}
      />
      {/* the Stuck card above says it already */}
      {own && failed > 0 && !stuck && (
        <Row
          icon={<GlyphTile icon={failing ? 'alert' : 'check'} tone={failing ? 'bad' : 'ok'} />}
          title={failing ? `${plural(failing, 'chat')} still failing` : 'Every failed chat works again'}
          detail={recovered ? `${recovered} of ${failed} recovered since` : 'In the last 6 h'}
          chevron
          render={page(`/agents/${name}#failed`)}
        />
      )}
      {own && limited > 0 && <NudgeAllRow name={name} />}
    </Group>
  );
}

function NudgeAllRow({ name }: { name: string }) {
  const nudgeAll = useNudgeAll(name);
  if (!nudgeAll.open) return null;
  return (
    <Row
      icon={<GlyphTile icon="send" />}
      title={nudgeAll.open > 1 ? `Nudge all ${nudgeAll.open} paused chats` : 'Nudge the paused chat'}
      variant="action"
      render={press(() => void nudgeAll.run())}
    />
  );
}

function Companions({ name, d }: { name: string; d: AgentPage }) {
  const openT3 = useOpenT3();
  // companions are the people's agents': the host agent never has any
  if (d.agent.host || (!d.companions.length && !d.mine)) return null;
  return (
    <Group header="Companions" footer="Who answers for this agent in your chat apps.">
      {d.companions.map((c) => {
        const [word, tone] = statePill(c.state);
        const apps = c.apps.map((here) =>
          here.state === 'live'
            ? chatApp(here.id).name
            : `${chatApp(here.id).name} (${CHANNEL_STATE[here.state][0].toLowerCase()})`,
        );
        return (
          <Row
            key={c.name}
            icon={<AppTile app={c.app ?? c.apps[0]?.id ?? ''} />}
            title={c.display}
            detail={[apps.join(', '), c.working > 0 && `${plural(c.working, 'task')} working`]
              .filter(Boolean)
              .join(' · ')}
            trailing={
              <>
                {c.waiting > 0 && <Count n={c.waiting} label={`${c.waiting} need you`} />}
                <Status tone={tone}>{word}</Status>
              </>
            }
            chevron
            render={page(`/companions/${c.name}`)}
          />
        );
      })}
      {d.mine && !d.companions.length && d.agent.links?.chat && (
        <Row
          icon={<GlyphTile icon="plus" />}
          title="Set up a companion"
          detail={`Type /companion in ${name}’s chat`}
          chevron
          render={press(openT3(d.agent.links.chat))}
        />
      )}
    </Group>
  );
}

/** One row per part of the agent, as Settings lists its pages. */
function Settings({ name, d, own }: { name: string; d: AgentPage; own: boolean }) {
  const canSee = useCanSee();
  const a = d.agent;
  const r = a.resources;
  const connectors = a.connectors?.filter((c) => c.signedIn).length ?? 0;
  const models = useModels(name, d.mine && !a.host).data;
  // the jobs running for this agent, by name (its owner's jobs only: `owned`)
  const jobs = useJobs(d.mine && canSee('/jobs')).data?.jobs;
  const going = (jobs ?? []).filter((j) => j.agent === name && j.owned && groupOf(j) === 'running');
  const runningJobs = going.length ? `${plural(going.length, 'job')} running: ${named(going.map((j) => j.title))}` : '';
  const all = d.containers?.flatMap((s) => s.containers) ?? [];
  const down = all.filter((c) => !c.healthy).length;
  return (
    <Group header="Settings">
      {d.mine && (
        <Row
          icon={<GlyphTile icon="key" tone={a.online && !readiness(a).startsWith('Ready') ? 'warn' : undefined} />}
          title="Sign-ins and connectors"
          detail={a.online ? `${readiness(a)} · ${plural(connectors, 'connector')}` : undefined}
          chevron
          render={page(`/agents/${name}/accounts`)}
        />
      )}
      {d.mine && !a.host && (
        <Row
          icon={<GlyphTile icon="sparkle" />}
          title="Models"
          detail={
            models ? (models.settings.enabled ? 'Token efficiency mode on' : 'Token efficiency mode off') : undefined
          }
          chevron
          render={page(`/agents/${name}/models`)}
        />
      )}
      {own && <OwnRows name={name} host={!!a.host} />}
      {d.containers && !a.host && (
        <Row
          icon={<GlyphTile icon="server" tone={down ? 'bad' : undefined} />}
          title="Containers"
          detail={down ? `${down} of ${all.length} down` : `${all.length} · all healthy`}
          chevron
          render={page(`/agents/${name}#containers`)}
        />
      )}
      {(!!r || !!d.disk || !!d.convert) && (
        <Row
          icon={<GlyphTile icon="disk" />}
          title={d.disk ? 'Memory and disk' : 'Memory'}
          detail={[
            r && `${gbFromMB(r.usedMB)} of ${gbFromMB(r.limitMB || 0, 0)} GB ${a.host ? 'of this machine' : 'memory'}`,
            d.disk && `${gb(d.disk.avail, 0)} disk free`,
          ]
            .filter(Boolean)
            .join(' · ')}
          chevron
          render={page(`/agents/${name}#resources`)}
        />
      )}
      {d.mine && canSee('/jobs') && (
        <Row
          icon={<GlyphTile icon="bolt" />}
          title="Jobs"
          // the host agent runs no reviews or Docket steps: its jobs are its chats' usage-limit restarts
          detail={runningJobs || (a.host ? 'Its chats’ restarts' : 'Reviews, Docket steps and restarts')}
          chevron
          render={page(`/jobs?where=${encodeURIComponent(`agent:${name}`)}`)}
        />
      )}
      {/* the host agent's settings are [host_agent] in cluster.toml, not a stack's config: shown, never edited here */}
      {a.host ? (
        <Row icon={<GlyphTile icon="gear" />} title="Settings" detail="[host_agent] in cluster.toml" />
      ) : (
        canSee('/config') && (
          <Row
            icon={<GlyphTile icon="gear" />}
            title="Config"
            chevron
            render={page(`/config/agentlab-agent-${name}`)}
          />
        )
      )}
    </Group>
  );
}

/** The parts only the agent's owner opens, read only for them. */
function OwnRows({ name, host }: { name: string; host: boolean }) {
  const devices = useDevices(name).data?.devices;
  const restarts = useRestartsLine(name);
  // the host agent runs no Accounts watches: its chats are its whole work
  const read = useWatches(name, !host).data;
  const watches = read?.watches;
  const waiting = read?.waiting ?? 0;
  return (
    <>
      {!host && (
        <Row
          icon={<GlyphTile icon="eye" tone={waiting ? 'warn' : undefined} />}
          title="PR watches"
          detail={watches ? watchesLine(watches, waiting) : undefined}
          chevron
          render={page(`/agents/${name}#watches`)}
        />
      )}
      <Row
        icon={<GlyphTile icon="person" />}
        title="Devices"
        detail={devicesLine(devices)}
        chevron
        render={page(`/agents/${name}#devices`)}
      />
      <Row
        icon={<GlyphTile icon="clock" />}
        title="Usage-limit restarts"
        detail={restarts}
        chevron
        render={page(`/agents/${name}#restarts`)}
      />
    </>
  );
}

function Restart({ name, d }: { name: string; d: AgentPage }) {
  const restart = useRestart();
  const ask = useAsk();
  const [busy, setBusy] = useState(false);
  const container =
    d.containers?.find((s) => s.role === 'agent')?.containers.find((c) => c.service === 'agent') ??
    d.containers?.[0]?.containers[0];
  if (!container) return null;
  const go = async () => {
    if (
      !(await ask({
        title: `Restart ${name}?`,
        text: 'It’s away for about a minute. Its chats pick up where they were.',
        confirm: 'Restart',
      }))
    )
      return;
    setBusy(true);
    try {
      await restart(container.name);
      say(`Restarting ${name}`);
    } catch (e) {
      sayError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Group footer="It’s away for about a minute. Its chats pick up where they were.">
      <Row
        icon={<GlyphTile icon="restart" />}
        title="Restart agent"
        variant="action"
        loading={busy}
        render={press(() => void go())}
      />
    </Group>
  );
}
