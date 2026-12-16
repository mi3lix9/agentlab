import { useState, type ReactNode } from 'react';
import { Navigate, useLocation, useNavigate, useParams } from 'react-router';
import { useCompanion } from '@/shared/api/queries';
import type { Companion as Data } from '@agentlab/core/hub-companions';
import { CHANNEL_STATE, chatApp, statePill } from '@/shared/utils/companion';
import { attachLine } from '@/shared/utils/channels';
import { ago, plural } from '@/shared/utils/format';
import { useRestart } from '@/shared/utils/restarting';
import {
  useNow,
  GlyphTile,
  page,
  press,
  QuickActions,
  Screen,
  StatusPart,
  SwitchRow,
  Count,
  EmptyState,
  Group,
  Icon,
  Row,
  SkeletonRows,
  Status,
} from '@agentlab/ui';
import { AppTile } from '@/shared/components/AppTile';
import { useAct } from '@/shared/hooks/act';
import { CaseList, CaseView } from '@/features/cases';
import {
  FieldPage,
  Health,
  healthOf,
  Instructions,
  Logs,
  Secrets,
  SettingsList,
  settingsTitle,
} from './companionSettings';
import { reviewsField, reviewsOff } from '@/features/companions/utils/settings';
import { historyKinds, Polls, Sent, TaskHistory, Work, WorkingRows } from '@/features/tasks';
import { PullRequests } from '@/features/reviews';
import { RoutingPage } from '@/features/routing-rules';
import { VacationChip, VacationPage, VacationSwitch } from './vacation';

// hashes and tabs older links carry, and where each now lives, so links and bookmarks still land
const MOVED: Record<string, string> = {
  work: '',
  pulls: 'pulls',
  logs: 'settings/diagnostics',
  channels: 'settings/channels',
  routing: 'settings/routing',
  instructions: 'settings/instructions',
  secrets: 'settings/connection',
  tasks: 'history',
  history: 'history',
  cases: 'cases',
  sent: 'sent',
  polls: 'polls',
  vacation: 'vacation',
  setup: 'settings',
  settings: 'settings',
};

const KIND_TITLE: Record<string, string> = {
  history: 'Tasks',
  cases: 'Cases',
  sent: 'Sent',
  polls: 'Polls',
  vacation: 'Vacation mode',
  settings: 'Settings',
};
const KIND_ICON: Record<string, string> = { history: 'clock', cases: 'chat', sent: 'send', polls: 'chat' };

/** A restart asked for here: Restarting… until a new heartbeat says it is live again; Still down after 90 s. */
function useCompanionRestart(d: Data) {
  const act = useAct();
  const { state, begin } = useRestart(`companion:${d.name}`, d.state === 'live', d.since ?? 0);
  const restart = async () => {
    const ok = await act(
      `/api/companions/${d.name}/restart`,
      {},
      {
        confirm: {
          title: `Restart ${d.display}?`,
          text: 'Running tasks continue in T3 and are picked up again.',
          confirm: 'Restart',
        },
      },
    );
    if (ok) begin();
  };
  return { state, restart };
}

/** Removing it, asking first; then back to the list. */
function useRemove(d: Data) {
  const act = useAct();
  const navigate = useNavigate();
  return () =>
    void act(
      `/api/companions/${d.name}/remove`,
      {},
      {
        confirm: {
          title: `Remove ${d.display}?`,
          text: 'The bot stops and its data (tasks, settings, secrets) is archived. Its code stays in the agent’s workspace.',
          confirm: 'Remove',
          danger: true,
        },
      },
    ).then((ok) => {
      if (ok) void navigate('/companions', { replace: true });
    });
}

/** Its state in the bar: Live, Offline (last seen), or where a restart asked for here stands. */
function StateLine({ d, restarting }: { d: Data; restarting: 'restarting' | 'down' | null }) {
  const now = useNow(5000);
  const [word, tone] = statePill(
    d.state,
    d.health.down.map((a) => chatApp(a).name).join(' and ') || chatApp(d.app).name,
  );
  const working = d.tasks.filter((t) => t.status === 'working').length;
  if (restarting === 'restarting')
    return (
      <Status tone="info" live>
        Restarting…
      </Status>
    );
  if (restarting === 'down') return <Status tone="bad">Still down</Status>;
  const rest =
    d.state === 'offline'
      ? d.seen
        ? `last seen ${ago(d.seen, now)}`
        : ''
      : `${working} working${d.needsYou ? ` · ${d.needsYou} ${d.needsYou === 1 ? 'needs' : 'need'} you` : ''}${d.mine && reviewsOff(d) ? ' · Others’ reviews off' : ''}`;
  return (
    <>
      <Status tone={tone} live={d.state === 'live'}>
        {word}
      </Status>
      {rest && <StatusPart>{rest}</StatusPart>}
    </>
  );
}

/** The Reviews switch, saved at once: off, it turns down reviews other people ask for; the owner can still start their own. */
function ReviewsSwitch({ d }: { d: Data }) {
  const act = useAct();
  const field = reviewsField(d);
  const [asked, setAsked] = useState<{ was: boolean; on: boolean } | null>(null);
  if (!field) return null;
  const saved = field.value !== false;
  const on = asked?.was === saved ? asked.on : saved;
  return (
    <Group header="Reviews" footer={field.help}>
      <SwitchRow
        title="Reviews for others"
        detail={on ? 'Taking review requests' : 'Off for others, not for you'}
        checked={on}
        onCheckedChange={(next) => {
          setAsked({ was: saved, on: next });
          void act(`/api/companions/${d.name}/settings`, { key: field.key, value: next }).then((ok) => {
            if (!ok) setAsked(null);
          });
        }}
      />
    </Group>
  );
}

/** The channels it listens on, each opening its own page, then the chat apps those channels bring and how each is. */
function ChannelsPage({ d }: { d: Data }) {
  const listensOn = d.listensOn ?? [];
  return (
    <>
      <Group
        header="Listens on"
        footer={`The channels of yours ${d.display} answers on. Each channel's page sets how it is called there.`}
      >
        {listensOn.map((c) => (
          <Row
            key={c.id}
            icon={<AppTile app={c.app} />}
            title={c.label}
            detail={attachLine(c) || undefined}
            chevron
            render={page(`/channels/${c.id}`)}
          />
        ))}
        <Row
          icon={<GlyphTile icon="plus" />}
          title={listensOn.length ? 'Attach it on another channel' : 'Attach it on a channel'}
          variant="action"
          render={page('/channels')}
        />
      </Group>
      {d.apps.length > 0 && (
        <Group
          header="Chat apps"
          footer={`Where people reach ${d.display}. It answers in the app each message came from.`}
        >
          {d.apps.map((a) => {
            const [label, tone] = CHANNEL_STATE[a.state];
            return (
              <Row
                key={a.id}
                icon={<AppTile app={a.id} />}
                title={a.name}
                detail={a.home && d.apps.length > 1 ? 'Home' : a.detail || undefined}
                trailing={
                  <Status tone={tone} live={a.state === 'connecting'}>
                    {label}
                  </Status>
                }
                chevron
                render={page(`/companions/${d.name}/channels/${a.id}`)}
              />
            );
          })}
        </Group>
      )}
    </>
  );
}

/** A companion's own page: how it is, what needs you, its work, its history and its settings. Someone else's (an
 * admin checking on it) shows how it is, never its work. */
function Overview({ d }: { d: Data }) {
  const now = useNow(60_000);
  const remove = useRemove(d);
  const { state: restarting, restart } = useCompanionRestart(d);
  const home = d.apps.find((a) => a.home) ?? d.apps[0];
  const health = healthOf(d, now);
  const app = chatApp(d.app);
  return (
    <Screen
      title={d.display}
      back={{ label: 'Companions', to: '/companions' }}
      status={<StateLine d={d} restarting={restarting} />}
    >
      {d.mine && (
        <QuickActions
          aria-label="Open"
          actions={[
            { label: 'Message', icon: 'chat', href: home?.link || undefined, disabled: !home?.link },
            { label: 'Agent', icon: 'bot', href: `/agents/${d.profile}` },
            { label: 'Restart', icon: 'restart', onClick: () => void restart(), disabled: restarting === 'restarting' },
          ]}
        />
      )}
      {d.state === 'unconfigured' && (
        <Group
          footer={`Its ${app.name} ${app.made} or tokens are missing: type /companion in the agent's T3 and it sets everything up with you.`}
        >
          <Row
            icon={<GlyphTile icon="key" tone="warn" />}
            title={`${d.display} is not set up yet`}
            detail={d.mine && d.settings ? "See what's missing" : undefined}
            chevron={d.mine && !!d.settings}
            render={d.mine && d.settings ? page(`/companions/${d.name}/settings/connection`) : undefined}
          />
        </Group>
      )}
      {d.mine ? (
        <>
          <Work d={d} />
          <ReviewsSwitch d={d} />
          <VacationSwitch d={d} />
          <Group header="History">
            {historyKinds(d).map((k) => (
              <Row
                key={k.value}
                icon={<GlyphTile icon={KIND_ICON[k.value] ?? 'clock'} />}
                title={k.label}
                trailing={k.value === 'cases' && d.caseCounts.you ? <Count n={d.caseCounts.you} capsule /> : undefined}
                value={k.value === 'cases' && d.caseCounts.you ? undefined : k.count}
                chevron
                render={page(`/companions/${d.name}/${k.value}`)}
              />
            ))}
          </Group>
          <Group header="Settings">
            <Row
              icon={<GlyphTile icon="gear" />}
              title="Settings"
              detail="Channels, who can use it, routing, instructions"
              chevron
              render={page(`/companions/${d.name}/settings`)}
            />
            <Row
              icon={
                <GlyphTile icon="info" tone={health.tone === 'bad' || health.tone === 'warn' ? 'warn' : undefined} />
              }
              title="Diagnostics"
              detail={health.line}
              chevron
              render={page(`/companions/${d.name}/settings/diagnostics`)}
            />
          </Group>
          <Group>
            <Row title={`Remove ${d.display}`} variant="destructive" render={press(remove)} />
          </Group>
        </>
      ) : (
        <>
          <VacationChip d={d} />
          <Group>
            <Row
              icon={<GlyphTile icon="shield" />}
              title={`${d.display} works for ${d.profile}`}
              detail="Its work, cases, settings and logs are for its owner."
              wrap
            />
          </Group>
          <Health d={d} />
        </>
      )}
    </Screen>
  );
}

/** A page under the companion, titled by itself, Back to the companion (or to Settings for a settings page). */
function Sub({
  d,
  title,
  back,
  status,
  readable,
  children,
}: {
  d: Data;
  title: string;
  back?: { label: string; to: string };
  status?: ReactNode;
  /** A settings page: a form's width on a desktop. */
  readable?: boolean;
  children: ReactNode;
}) {
  return (
    <Screen
      title={title}
      back={back ?? { label: d.display, to: `/companions/${d.name}` }}
      status={status}
      width={readable ? 'readable' : undefined}
    >
      {children}
    </Screen>
  );
}

function NotHere({ d }: { d: Data }) {
  return (
    <Sub d={d} title="Not found">
      <EmptyState icon={<Icon name="info" />} title="Nothing lives here">
        {`${d.display} has no page by that name.`}
      </EmptyState>
    </Sub>
  );
}

function SettingsPageFor({ d, sub }: { d: Data; sub: string }) {
  const remove = useRemove(d);
  if (!sub)
    return (
      <Sub d={d} title="Settings" readable>
        <SettingsList d={d} onRemove={remove} />
      </Sub>
    );
  const title = settingsTitle(d, sub);
  if (!title) return <NotHere d={d} />;
  const body =
    sub === 'channels' ? (
      <ChannelsPage d={d} />
    ) : sub === 'routing' ? (
      <RoutingPage d={d} />
    ) : sub === 'instructions' ? (
      <Instructions d={d} />
    ) : sub === 'connection' ? (
      <Secrets name={d.name} display={d.display} />
    ) : sub === 'diagnostics' ? (
      <>
        <Health d={d} />
        <Logs name={d.name} />
      </>
    ) : (
      <FieldPage d={d} sub={sub} />
    );
  return (
    <Sub d={d} title={title} back={{ label: 'Settings', to: `/companions/${d.name}/settings` }} readable>
      {body}
    </Sub>
  );
}

/** `/companions/<name>` and the pages under it: pulls, cases (and a case), history, sent, polls, settings (and each
 * settings page). Older links' #hashes land on the page each became. */
export default function Companion() {
  const { name = '', '*': rest = '' } = useParams();
  const { hash, search } = useLocation();
  const read = useCompanion(name);
  const [kind = '', sub = ''] = rest.split('/');
  // an old #hash on the companion, or an old page name (/channels, /logs) under it
  const moved = !kind ? MOVED[hash.slice(1)] : MOVED[kind] !== kind ? MOVED[kind] : undefined;
  const d = read.data;
  if (moved !== undefined) return <Navigate to={`/companions/${name}${moved ? `/${moved}` : ''}${search}`} replace />;
  const back = kind ? { label: name, to: `/companions/${name}` } : { label: 'Companions', to: '/companions' };
  const title = KIND_TITLE[kind] ?? (kind === 'pulls' ? 'Pull requests' : name);
  if (read.isError)
    return (
      <Screen title={title} back={back}>
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can't reach this companion">
          {read.error.message}
        </EmptyState>
      </Screen>
    );
  if (!d)
    return (
      <Screen title={title} back={back}>
        <SkeletonRows count={6} />
      </Screen>
    );
  if (!kind || kind === 'work') return <Overview d={d} />;
  if (!d.mine) return <NotHere d={d} />;
  if (kind === 'pulls') return <PullRequests d={d} />;
  if (kind === 'cases' && sub) return <CaseView d={d} id={decodeURIComponent(sub)} />;
  if (kind === 'settings') return <SettingsPageFor d={d} sub={sub} />;
  if (kind === 'vacation')
    return (
      <Sub d={d} title="Vacation mode" readable>
        <VacationPage d={d} />
      </Sub>
    );
  const views: Record<string, ReactNode> = {
    history: <TaskHistory d={d} />,
    cases: <CaseList d={d} />,
    sent: <Sent d={d} />,
    polls: <Polls d={d} />,
  };
  const view = views[kind];
  if (!view) return <NotHere d={d} />;
  return (
    <Sub
      d={d}
      title={KIND_TITLE[kind] ?? kind}
      status={kind === 'history' ? <span>{plural(d.taskCount, 'task')}</span> : undefined}
    >
      {kind !== 'sent' && <WorkingRows d={d} pinned />}
      {view}
    </Sub>
  );
}
