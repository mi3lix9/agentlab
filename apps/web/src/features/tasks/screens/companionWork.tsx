import { useDeferredValue, useState } from 'react';
import { useNavigate } from 'react-router';
import { openOutside } from '@/shared/api/embed';
import { useCompanionSent, useCompanionTasks } from '@/shared/api/queries';
import { useOpenT3 } from '@/shared/api/t3';
import type {
  Channel,
  Companion,
  Poll,
  SentMessage,
  Task,
  TaskKindFilter,
  TaskOutcome,
} from '@agentlab/core/hub-companions';
import { lastMove, taskStep } from '@/shared/utils/agentState';
import {
  askers,
  chatApp,
  delivery,
  fromOptions,
  pausedLabel,
  pollSummary,
  SENT_FILTERS,
  sentFrom,
  sentTo,
  slackPlain,
  sourceWord,
  TASK_KINDS,
  PHASE_PILL,
  TASK_OUTCOMES,
  taskAge,
  taskWho,
  WAITING,
  type SentFrom,
  type SentTo,
} from '@/shared/utils/companion';
import { ago, capitalize, dayLabel, fromLocalInput, pct, plural, timeOfDay, toLocalInput } from '@/shared/utils/format';
import { linksIn, tidy, unlinked } from '@/shared/utils/markdown';
import {
  useNow,
  BodyField,
  ChipMenu,
  FormSheet,
  GlyphTile,
  Inline,
  link,
  page,
  PersonMark,
  PickerSheet,
  press,
  RowMenu,
  Stack,
  Text,
  TextField,
  Disclosure,
  EmptyState,
  Group,
  Icon,
  Progress,
  Row,
  SearchField,
  SegmentedControl,
  SegmentedControlItem,
  SkeletonRows,
  Status,
  SwitchRow,
} from '@agentlab/ui';
import { Markdown } from '@/shared/components/Markdown';
import { useAct } from '@/shared/hooks/act';
import { Decide } from './decide';
import { EventGroup } from '@/shared/components/events';

const KIND_ICON: Record<string, string> = { errand: 'send', task: 'chat', review: 'branch' };

/** What stopping a task is called: a review's or a task's. */
export const stopLabel = (kind: Task['kind']) => (kind === 'review' ? 'Stop review' : 'Stop task');

/** Stops a running task of the companion `d`, once its owner confirms: its chats stop and it is never picked up again. */
export function useStopTask(d: Companion) {
  const act = useAct();
  return (task: string, kind: Task['kind']) =>
    act(
      `/api/companions/${d.name}/stop`,
      { task },
      {
        confirm: {
          title: kind === 'review' ? 'Stop this review?' : 'Stop this task?',
          text: `${d.display} won't pick it up again until you start it.`,
          confirm: 'Stop',
          danger: true,
          keep: 'Keep it going',
        },
      },
    );
}

/** A task's ways out: its chat in the app, its T3 chat, and for its owner a Stop while it runs. */
function taskActions(
  t: Task,
  app: string,
  openT3: (href: string) => () => void,
  stop?: () => void,
  trace?: () => void,
) {
  return [
    ...(trace ? [{ label: 'Open the trace', icon: 'clock', onSelect: trace }] : []),
    ...(t.slack
      ? [{ label: `Open in ${app}`, icon: 'chat', onSelect: () => window.open(t.slack, '_blank', 'noopener') }]
      : []),
    ...(t.t3 ? [{ label: 'Open in T3', icon: 'terminal', onSelect: openT3(t.t3) }] : []),
    // what its outcome links to (a posted review), here since a row's line can't hold a link
    ...linksIn(tidy(t.outcome)).map(([text, url]) => ({
      label: `Open ${text}`,
      icon: 'external',
      onSelect: () => {
        openOutside(url);
      },
    })),
    ...(stop && t.capabilities.stop.ok
      ? [{ label: stopLabel(t.kind), icon: 'close', danger: true, onSelect: stop }]
      : []),
  ];
}

/** What runs this second: each with its step, how long, and whether it is paused for the usage limit. */
export function WorkingRows({ d, pinned }: { d: Companion; pinned?: boolean }) {
  const now = useNow(1000);
  const app = chatApp(d.app).name;
  const openT3 = useOpenT3();
  const stopTask = useStopTask(d);
  // pinned over History: those waiting on you too, each opening its own case
  const working = d.tasks.filter(
    (t) => t.status === 'working' || t.status === 'paused' || (!!pinned && t.status === 'waiting'),
  );
  if (pinned && !working.length) return null;
  return (
    <Group
      header="Working now"
      footer={working.length ? undefined : `Tag @${d.name} in ${app} to hand it a task; it shows up here live.`}
    >
      {working.length ? (
        working.map((t) => {
          const actions = taskActions(t, app, openT3, d.mine ? () => void stopTask(t.id, t.kind) : undefined);
          return (
            <Row
              key={t.id}
              icon={<GlyphTile icon={KIND_ICON[t.kind] ?? 'bot'} tone={t.status === 'paused' ? 'warn' : 'info'} />}
              title={t.title}
              // a pause leads the line: at the end a phone's row cut it off
              detail={[
                t.status === 'paused' && capitalize(pausedLabel(t, now)),
                t.poll ? slackPlain(t.outcome) : `${capitalize(t.kind)} · ${taskWho(t)}`,
                t.status !== 'paused' && taskStep(t, now),
                ago(lastMove(t), now),
              ]
                .filter(Boolean)
                .join(' · ')}
              trailing={
                pinned ? (
                  <Status tone={PHASE_PILL[t.view.phase][1]} live={t.view.phase === 'drafting'}>
                    {PHASE_PILL[t.view.phase][0]}
                  </Status>
                ) : (
                  actions.length > 0 && <RowMenu label={`${t.title}: open`} actions={actions} />
                )
              }
              chevron={pinned}
              render={pinned ? page(`/companions/${d.name}/cases/${encodeURIComponent(t.id)}`) : undefined}
            />
          );
        })
      ) : (
        <Row icon={<GlyphTile icon="bot" />} title="Nothing running right now" />
      )}
    </Group>
  );
}

/** "41 open pull requests · 1 blocking · 2 in review" ›, the list on its own page. */
function PullsRow({ d }: { d: Companion }) {
  const items = d.pulls?.items ?? [];
  const blocking = items.filter((p) => p.outcome === 'blocking').length;
  const reviewing = items.filter((p) => p.outcome === 'reviewing').length;
  return (
    <Row
      icon={<GlyphTile icon="branch" tone={blocking ? 'bad' : undefined} />}
      title={plural(items.length, 'open pull request')}
      detail={
        [blocking && `${blocking} blocking`, reviewing && `${reviewing} in review`].filter(Boolean).join(' · ') ||
        undefined
      }
      chevron
      render={page(`/companions/${d.name}/pulls`)}
    />
  );
}

/** Post or run a poll in a channel, said in plain words: the agent prepares it. */
function TellSheet({
  d,
  channels,
  open,
  onOpenChange,
}: {
  d: Companion;
  channels: Channel[];
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const act = useAct();
  const app = chatApp(d.app);
  const [draft, setDraft] = useState('');
  const [channel, setChannel] = useState('');
  const [review, setReview] = useState(true);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const picked = channels.find((c) => c.id === channel);
  // postable channels first; the rest can't be picked until it is invited
  const items = [...channels]
    .filter((c) => c.member)
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map((c) => ({ value: c.id, label: `${app.channelMark}${c.name}` }));
  return (
    <>
      <FormSheet
        open={open}
        onOpenChange={onOpenChange}
        title={`Tell ${d.display}`}
        submit="Send"
        canSubmit={!!draft.trim()}
        busy={busy}
        onSubmit={() => {
          setBusy(true);
          void act(`/api/companions/${d.name}/ask`, { text: draft, channel, review })
            .then((ok) => {
              if (!ok) return;
              setDraft('');
              onOpenChange(false);
            })
            .finally(() => {
              setBusy(false);
            });
        }}
      >
        <Group
          footer={
            review
              ? `${d.display} shows you the post in ${app.dm}; it goes out when you tap Post it.`
              : 'It goes out as soon as it is ready.'
          }
        >
          <Row
            title={
              <BodyField
                aria-label={`Tell ${d.display}`}
                rows={4}
                placeholder="Announce that staging is frozen on Thursday, or paste a list and say “make a poll, ends at 2pm”"
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                }}
              />
            }
          />
          <Row
            icon={<GlyphTile icon="hash" />}
            title={`${app.name} channel`}
            value={picked ? `${app.channelMark}${picked.name}` : 'Say it in your words'}
            chevron
            render={press(() => {
              setPicking(true);
            })}
          />
          <SwitchRow title="Show me before it posts" checked={review} onCheckedChange={setReview} />
        </Group>
      </FormSheet>
      <PickerSheet
        open={picking}
        onOpenChange={setPicking}
        title={`${app.name} channel`}
        items={items}
        value={channel}
        none="Say it in your words"
        placeholder="Search channels"
        empty={`No channel by that name. Invite @${d.name} to post in one.`}
        onPick={(v) => {
          setChannel(v);
          setPicking(false);
        }}
      />
    </>
  );
}

/** What needs you, what's running, the pull requests a row away, Tell, and the latest. */
export function Work({ d }: { d: Companion }) {
  const [telling, setTelling] = useState(false);
  const app = chatApp(d.app).name;
  const open = (d.decisions ?? []).filter((x) => x.state === 'waiting' || x.state === 'deciding');
  const settled = (d.decisions ?? []).filter((x) => x.state !== 'waiting' && x.state !== 'deciding').toReversed();
  const asked = new Set(open.map((x) => x.task).filter(Boolean));
  const waiting = d.tasks.filter((t) => t.status === 'waiting' && !asked.has(t.id));
  return (
    <Stack>
      {open.length > 0 && (
        <Stack gap="section" label="To decide">
          {open.map((x) => (
            <Decide key={x.id} companion={d.name} display={d.display} app={d.app} d={x} face={d.faces?.people[x.who]} />
          ))}
        </Stack>
      )}
      {waiting.length > 0 && (
        <Group header="Answer in the chat" footer={`Questions are answered in ${app}.`}>
          {waiting.map((t) => (
            <Row
              key={t.id}
              icon={<GlyphTile icon={WAITING[t.waiting]?.icon ?? 'alert'} tone="warn" />}
              title={t.title}
              detail={[
                WAITING[t.waiting]?.label ?? 'Needs you',
                t.requester && taskWho(t),
                t.startedAt && `started ${ago(t.startedAt)}`,
              ]
                .filter(Boolean)
                .join(' · ')}
              chevron={!!t.slack}
              render={t.slack ? link(t.slack) : undefined}
            />
          ))}
        </Group>
      )}
      {!open.length && !waiting.length && (
        <Group>
          <Row icon={<GlyphTile icon="check" tone="ok" />} title="Nothing needs you" />
        </Group>
      )}
      <WorkingRows d={d} />
      <Group>
        {d.pulls && <PullsRow d={d} />}
        {d.channels && (
          <Row
            icon={<GlyphTile icon="send" />}
            title={`Tell ${d.display}`}
            detail={`Post or run a poll in a ${app} channel`}
            chevron
            render={press(() => {
              setTelling(true);
            })}
          />
        )}
      </Group>
      {settled.length > 0 && (
        <Group header="Decided lately">
          {settled.slice(0, 3).map((x) => (
            <Row
              key={x.id}
              icon={<PersonMark name={x.who || d.display} src={d.faces?.people[x.who] || undefined} />}
              title={x.title}
              detail={
                x.result ||
                (x.state === 'approved' ? 'Approved' : x.state === 'declined' ? 'Declined' : capitalize(x.state))
              }
              value={x.at ? ago(x.at) : undefined}
            />
          ))}
        </Group>
      )}
      <EventGroup header="Recent activity" events={d.events.slice(0, 6)} />
      {d.channels && <TellSheet d={d} channels={d.channels} open={telling} onOpenChange={setTelling} />}
    </Stack>
  );
}

const PAGE = 12;

/** Everything it took on, with who asked and how it went: one page at a time, the hub counts the rest. */
export function TaskHistory({ d }: { d: Companion }) {
  const now = useNow(60_000);
  const app = chatApp(d.app).name;
  const openT3 = useOpenT3();
  const navigate = useNavigate();
  const [kind, setKind] = useState<TaskKindFilter>('all');
  const [outcome, setOutcome] = useState<TaskOutcome>('any');
  const [who, setWho] = useState('*');
  const [count, setCount] = useState(PAGE);
  const [words, setWords] = useState('');
  const q = useDeferredValue(words.trim());
  const got = useCompanionTasks(d.name, { kind, outcome, who, page: 0, limit: count, q }).data;
  if (!got) return <SkeletonRows count={6} />;
  const pick =
    <V extends string>(set: (v: V) => void) =>
    (v: V) => {
      set(v);
      setCount(PAGE);
    };
  const people = askers(got.counts.who);
  const filtered = kind !== 'all' || outcome !== 'any' || who !== '*' || q !== '';
  const left = got.total - got.tasks.length;
  return (
    <Stack gap="section">
      <SearchField
        aria-label="Search tasks"
        placeholder="Search, or owner/repo#123"
        value={words}
        onChange={(e) => {
          setWords(e.target.value);
          setCount(PAGE);
        }}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          if (words) setWords('');
          else e.currentTarget.blur();
        }}
      />
      <Inline gap="sm" wrap>
        <ChipMenu
          label="Kind"
          value={kind}
          options={TASK_KINDS.map((k) => ({
            value: k.value,
            label: `${k.value === 'all' ? 'All kinds' : k.label} · ${got.counts.kind[k.value]}`,
          }))}
          onChange={pick<TaskKindFilter>(setKind)}
        />
        <ChipMenu
          label="Outcome"
          value={outcome}
          options={TASK_OUTCOMES.map((o) => ({ value: o.value, label: `${o.label} · ${got.counts.outcome[o.value]}` }))}
          onChange={pick<TaskOutcome>(setOutcome)}
        />
        {people.length > 2 && <ChipMenu label="Asked by" value={who} options={people} onChange={pick(setWho)} />}
      </Inline>
      {got.tasks.length ? (
        <Group footer="Everything it took on, with who asked and how it went.">
          {got.tasks.map((t) => {
            const [label, tone] = PHASE_PILL[t.view.phase];
            const trace =
              t.kind === 'review'
                ? () => void navigate(`/companions/${d.name}/cases/${encodeURIComponent(t.id)}`)
                : undefined;
            const actions = taskActions(t, app, openT3, undefined, trace);
            return (
              <Row
                key={t.id}
                icon={
                  <GlyphTile icon={KIND_ICON[t.kind] ?? 'chat'} tone={t.status === 'working' ? 'info' : undefined} />
                }
                title={t.title}
                detail={
                  <>
                    {[capitalize(t.kind), taskWho(t), ago(t.startedAt, now), taskAge(t, now)]
                      .filter(Boolean)
                      .join(' · ')}
                    {t.status === 'paused' && ` · ${pausedLabel(t, now)}`}
                    {t.outcome && (
                      <>
                        {' · '}
                        <Markdown text={unlinked(tidy(t.outcome))} inline />
                      </>
                    )}
                  </>
                }
                trailing={
                  <Inline gap="sm">
                    <Status tone={tone} live={t.view.phase === 'drafting'}>
                      {label}
                    </Status>
                    {actions.length > 0 && <RowMenu label={`${t.title}: open`} actions={actions} />}
                  </Inline>
                }
              />
            );
          })}
          {left > 0 && (
            <Row
              title={`Show ${Math.min(left, PAGE)} more`}
              detail={`${left} older`}
              variant="action"
              render={press(() => {
                setCount((c) => c + PAGE);
              })}
            />
          )}
        </Group>
      ) : (
        <EmptyState
          icon={<Icon name={filtered ? 'filter' : 'bot'} />}
          title={filtered ? 'Nothing here' : 'No tasks yet'}
        >
          {filtered ? 'No task matches these filters.' : `Tag the companion in ${app} to give it one.`}
        </EmptyState>
      )}
    </Stack>
  );
}

const SENT_ICON = { person: 'person', github: 'branch', channel: 'hash' } as const;

/** Where a sent message leads: the case or task that produced it, the team page for a reminder, its chat link. */
function sentActions(m: SentMessage, d: Companion, app: string, go: (to: string) => void) {
  const x = delivery(m);
  const base = `/companions/${d.name}`;
  const open = (url: string) => () => {
    openOutside(url);
  };
  return [
    ...(m.task
      ? [
          {
            label: m.source === 'reminder' ? 'Open the team look' : 'Open the case',
            icon: 'chat',
            onSelect: () => {
              go(`${base}/cases/${encodeURIComponent(m.task ?? '')}`);
            },
          },
        ]
      : []),
    ...(m.source === 'reminder' || m.source === 'digest'
      ? [
          {
            label: m.source === 'reminder' ? 'Open the team page' : 'Open vacation mode',
            icon: 'clock',
            onSelect: () => {
              go(`${base}/vacation`);
            },
          },
        ]
      : []),
    ...(m.link ? [{ label: `Open in ${app}`, icon: 'external', onSelect: open(m.link) }] : []),
    ...(x.link ? [{ label: 'Open on GitHub', icon: 'branch', onSelect: open(x.link) }] : []),
  ];
}

/** Everything the companion sent to people and channels, by day: who or where, what produced it, and the exact text a tap away. */
export function Sent({ d }: { d: Companion }) {
  const read = useCompanionSent(d.name);
  const all = read.data?.messages ?? [];
  const app = chatApp(d.app);
  const navigate = useNavigate();
  const [from, setFrom] = useState<SentFrom>('all');
  const [to, setTo] = useState<SentTo>('all');
  const [count, setCount] = useState(30);
  if (!read.data) return <SkeletonRows count={6} />;
  const scope = sentFrom(all, from);
  const events = to === 'all' ? scope : scope.filter((e) => sentTo(e) === to);
  const days: [string, SentMessage[]][] = [];
  for (const e of events.slice(0, count)) {
    const label = dayLabel(e.at);
    const last = days.at(-1);
    if (last?.[0] === label) last[1].push(e);
    else days.push([label, [e]]);
  }
  return (
    <Stack gap="section">
      <Inline gap="sm" wrap>
        <ChipMenu
          label="From"
          value={from}
          options={fromOptions(all)}
          onChange={(v) => {
            setFrom(v);
            setCount(30);
          }}
        />
        <ChipMenu
          label="Sent to"
          value={to}
          options={SENT_FILTERS.map((f) => ({
            value: f.value,
            label: `${f.value === 'channel' ? `In ${app.name} channels` : f.label} · ${f.value === 'all' ? scope.length : scope.filter((e) => sentTo(e) === f.value).length}`,
          }))}
          onChange={(v) => {
            setTo(v);
            setCount(30);
          }}
        />
      </Inline>
      {events.length ? (
        <>
          {days.map(([label, list]) => (
            <Group key={label} header={label}>
              {list.map((e, i) => {
                const x = delivery(e);
                const failed = !e.ok;
                const full = slackPlain(e.text).trim();
                const actions = sentActions(e, d, app.name, (path) => void navigate(path));
                const line = [sourceWord(e.source), x.to, x.note].filter(Boolean).join(' · ');
                return (
                  <Row
                    key={`${e.at}-${i}`}
                    icon={<GlyphTile icon={failed ? 'alert' : SENT_ICON[x.where]} tone={failed ? 'bad' : undefined} />}
                    title={failed ? `Not sent: ${x.what}` : x.what}
                    detail={
                      (full && full !== x.note.trim()) || e.files.length ? (
                        <Stack gap="tight">
                          <Text variant="footnote" tone="muted">
                            {line}
                          </Text>
                          <Disclosure summary="Full text">
                            <Stack gap="tight">
                              {full.split('\n').map((l, n) => (
                                <Text key={`${n}:${l}`} variant="footnote" tone="muted">
                                  {l || ' '}
                                </Text>
                              ))}
                              {e.files.length > 0 && (
                                <Text variant="footnote" tone="muted">
                                  {`${plural(e.files.length, 'file')}: ${e.files.join(', ')}`}
                                </Text>
                              )}
                            </Stack>
                          </Disclosure>
                        </Stack>
                      ) : (
                        line
                      )
                    }
                    value={timeOfDay(e.at)}
                    wrap
                    trailing={actions.length > 0 ? <RowMenu label={`${x.what}: open`} actions={actions} /> : undefined}
                  />
                );
              })}
            </Group>
          ))}
          {events.length > count && (
            <Group>
              <Row
                title={`Show ${Math.min(30, events.length - count)} more`}
                variant="action"
                render={press(() => {
                  setCount((c) => c + 30);
                })}
              />
            </Group>
          )}
        </>
      ) : (
        <EmptyState icon={<Icon name="send" />} title={all.length ? 'Nothing here' : 'Nothing sent yet'}>
          {all.length
            ? 'Nothing it sent matches this filter.'
            : 'Every message, reminder, reply and file it sends for you shows up here, with its exact text.'}
        </EmptyState>
      )}
    </Stack>
  );
}

/** One poll: its live results, and while open its choice, closing time and Close now. */
function PollGroup({ d, p }: { d: Companion; p: Poll }) {
  const act = useAct();
  const app = chatApp(d.app);
  const url = `/api/companions/${d.name}/poll`;
  const [closes, setCloses] = useState(toLocalInput(p.closes));
  const top = Math.max(0, ...p.options.map((o) => o.votes));
  // each voter counts once, so a multiple-choice poll's shares can add up past 100%
  const people = Math.max(top, new Set(p.options.flatMap((o) => o.voters.map((v) => v.name))).size);
  return (
    <Group
      header={p.question}
      footer={`${app.channelMark}${p.channel} · ${pollSummary(p)} · ${p.multiple ? 'multiple choice' : 'single choice'}`}
    >
      <Row
        icon={<GlyphTile icon="chat" tone={p.open ? 'info' : undefined} />}
        title={p.open ? 'Open' : 'Closed'}
        trailing={
          <Status tone={p.open ? 'info' : 'idle'} live={p.open}>
            {p.open ? 'Live results' : 'Final'}
          </Status>
        }
        chevron={!!p.link}
        render={p.link ? link(p.link) : undefined}
      />
      {p.options.map((o) => {
        const won = !p.open && top > 0 && o.votes === top;
        return (
          <Row
            key={o.label}
            icon={won ? <GlyphTile icon="check" tone="ok" /> : undefined}
            title={
              <Progress value={Math.round(pct(o.votes, people))} label={`${o.label} · ${plural(o.votes, 'vote')}`} />
            }
            detail={o.voters.length ? o.voters.map((v) => v.name).join(', ') : undefined}
          />
        );
      })}
      {p.open && (
        <>
          <Row
            title="Choice"
            trailing={
              <SegmentedControl
                aria-label="Choice"
                value={p.multiple ? 'multiple' : 'single'}
                onValueChange={(v) => {
                  void act(url, { poll: p.id, multiple: String(v) === 'multiple' });
                }}
              >
                <SegmentedControlItem value="single">Single</SegmentedControlItem>
                <SegmentedControlItem value="multiple">Multiple</SegmentedControlItem>
              </SegmentedControl>
            }
          />
          <Row
            title="Closes"
            trailing={
              <TextField
                aria-label="Closing time"
                type="datetime-local"
                value={closes}
                onChange={(e) => {
                  setCloses(e.target.value);
                }}
                onBlur={() => {
                  if (closes && closes !== toLocalInput(p.closes))
                    void act(url, { poll: p.id, closes: fromLocalInput(closes) });
                }}
              />
            }
          />
          <Row
            title="Close the poll now"
            variant="destructive"
            render={press(() => {
              void act(
                url,
                { poll: p.id, close: true },
                {
                  confirm: {
                    title: `Close "${p.question}" now?`,
                    text: `The result is announced in ${app.channelMark}${p.channel}.`,
                    confirm: 'Close the poll',
                    danger: true,
                  },
                },
              );
            })}
          />
        </>
      )}
    </Group>
  );
}

/** Its polls, open ones first; changes reach the chat app within seconds. */
export function Polls({ d }: { d: Companion }) {
  const polls = [...(d.polls ?? [])].toSorted((a, b) => Number(b.open) - Number(a.open));
  if (!polls.length)
    return (
      <EmptyState icon={<Icon name="chat" />} title="No polls yet">
        Ask it for a poll in Tell, or in the chat.
      </EmptyState>
    );
  return (
    <Stack>
      {polls.map((p) => (
        <PollGroup key={p.id} d={d} p={p} />
      ))}
    </Stack>
  );
}

/** Its history's kinds, each with a count: Tasks, and Cases, Sent and Polls when it has any. */
export function historyKinds(d: Companion) {
  return [
    { value: 'history', label: 'Tasks', count: d.taskCount },
    ...(d.caseCounts.all ? [{ value: 'cases', label: 'Cases', count: d.caseCounts.you || d.caseCounts.all }] : []),
    ...(d.sentCount === undefined ? [] : [{ value: 'sent', label: 'Sent', count: d.sentCount }]),
    ...(d.polls?.length ? [{ value: 'polls', label: 'Polls', count: d.polls.filter((p) => p.open).length }] : []),
  ];
}
