import { useState } from 'react';
import { useCompanionCases, useCompanionTask } from '@/shared/api/queries';
import { useOpenT3 } from '@/shared/api/t3';
import type {
  Case,
  CaseItem,
  Companion,
  ConversationLine,
  Faces,
  ItemState,
  Task,
  TraceLine,
} from '@agentlab/core/hub-companions';
import { KIND_LABELS } from '@agentlab/core/conversation-rules';
import {
  audienceLabel,
  chatApp,
  fraction,
  inSlackMarkup,
  ITEM_PILL,
  ledgerEvents,
  ledgerLines,
  lineOf,
  PHASE_PILL,
  routeLine,
  waitingOnYou,
  type Audience,
  type CaseFilter,
} from '@/shared/utils/companion';
import { ago, clock, dayLabel, plural, timeOfDay } from '@/shared/utils/format';
import { askerOf, reviewStanding, traceRows } from '@/features/cases/utils/trace';
import { emojify } from '@/shared/utils/markdown';
import {
  Button,
  Disclosure,
  EmptyState,
  Group,
  Icon,
  Progress,
  Row,
  SkeletonRows,
  Status,
  AgentMark,
  ChipMenu,
  GlyphTile,
  link,
  page,
  press,
  PersonMark,
  Screen,
  Stack,
  StatusPart,
  Text,
  Thread,
  ThreadDay,
  ThreadDecided,
  ThreadDim,
  ThreadFiles,
  ThreadGone,
  ThreadMark,
  ThreadMore,
  ThreadName,
  ThreadRow,
  ThreadSeen,
  ThreadTag,
  Wraps,
} from '@agentlab/ui';
import { Markdown } from '@/shared/components/Markdown';
import { useAct } from '@/shared/hooks/act';

const PAGE = 25; // cases shown at first, and per "Show more"
const SHOWN = 40; // the newest entries of a case first shown; older ones a tap away
const RUN_MS = 300_000; // one person's messages this close together read as one block, as in Slack

const lastAt = (t: Task) => t.items.at(-1)?.at ?? t.startedAt;
const running = (t: Task) => t.status === 'working' || t.status === 'paused';
// a brief task keeps only its last item: not its first ask
const firstAsk = (t: Task) =>
  t.brief ? t.title : (t.items.find((i) => i.kind === 'in' && !i.private)?.text ?? t.title);

/** An errand's saved thread is the one in your DM, whatever side its lines say. */
const errandDm = (t: Task) => t.party === 'errand';
/** The colleague's thread (lines saved before there was a side are the thread's). */
export const theirs = (t: Task) => (errandDm(t) ? [] : t.conversation.filter((l) => l.side !== 'private'));
/** Your private thread with the companion about the case. */
export const privateTalk = (t: Task) =>
  errandDm(t)
    ? t.conversation.map((l) => ({ ...l, side: 'private' as const }))
    : t.conversation.filter((l) => l.side === 'private');

/** The one way to the chat app for a case: your copy of it (where you decide), else their thread. */
export const caseLink = (t: Task) => t.caseLink || t.slack;

/** 'Copying 40/144' while the DM copy fills, else 'Clearing 149/6710' while an old copy is deleted; '' when neither. */
function copyLabel(t: Task): string {
  const [copied, total] = fraction(t.copied);
  const [cleared, old] = fraction(t.clearing);
  if (total > copied) return `Copying ${copied}/${total}`;
  return old ? `Clearing old copy ${cleared}/${old}` : '';
}

interface Look {
  faces?: Faces;
  profile: string;
  me: string;
}

/** Someone's picture as the chat app has it: theirs, the companion's own icon (else its agent's mark), yours. */
function Face({ name, src, look }: { name: string; src?: string; look: Look }) {
  const known =
    src || (name === look.me ? look.faces?.companion : name === 'You' ? look.faces?.owner : look.faces?.people[name]);
  if (!known && name === look.me) return <AgentMark name={look.profile} size="small" />;
  return <PersonMark name={name} src={known || undefined} />;
}

/** What kind of conversation it is, said where it is not the plain case every row here is. */
const kindChip = (t: Task) => (t.view.kind === 'case' ? '' : KIND_LABELS[t.view.kind].toLowerCase());

/** The person it is with; a team look or a digest is with nobody, its kind chip says what it is. */
const partyOf = (t: Task, who: string) => (t.view.kind === 'team_look' || t.view.kind === 'digest' ? '' : who);

/** A case in the list: who asked, about what and where it stands. */
function CaseRow({ to, t, look }: { to: string; t: Case; look: Look }) {
  const [label, tone] = PHASE_PILL[t.view.phase];
  const who = t.requester || 'Someone';
  const waiting = waitingOnYou(t).length;
  const copying = copyLabel(t);
  const face = theirs(t).find((l) => l.who === who && l.avatar)?.avatar;
  const where = t.where || theirs(t)[0]?.where;
  return (
    <Row
      icon={<Face name={who} src={face} look={look} />}
      title={t.title || firstAsk(t).split('\n')[0]}
      detail={[partyOf(t, who), where, kindChip(t), copying, ago(lastAt(t))].filter(Boolean).join(' · ')}
      trailing={
        waiting > 0 && t.phase !== 'waiting_owner' ? (
          <Status tone="warn" toned>{`${waiting} need you`}</Status>
        ) : (
          <Status tone={tone} live={t.open && running(t)}>
            {label}
          </Status>
        )
      }
      chevron
      render={page(to)}
    />
  );
}

/** Every conversation someone else has with the companion, newest first, what runs now on top. */
export function CaseList({ d }: { d: Companion }) {
  const counts = d.caseCounts;
  const [filter, setFilter] = useState<CaseFilter>(counts.you ? 'you' : 'all');
  const [count, setCount] = useState(PAGE);
  const query = useCompanionCases(d.name, filter, count);
  const look = { faces: d.faces, profile: d.profile, me: d.display };
  const got = query.data;
  if (!got) return <SkeletonRows count={6} />;
  const shown = [...got.cases].toSorted((a, b) => Number(!running(a)) - Number(!running(b)));
  const n = got.counts;
  const left = got.total - shown.length;
  return (
    <Stack gap="section">
      <ChipMenu
        label="Show"
        value={filter}
        options={[
          { value: 'you', label: `Needs you · ${n.you}` },
          { value: 'open', label: `Open · ${n.open}` },
          { value: 'all', label: `All · ${n.all}` },
        ]}
        onChange={(f) => {
          setFilter(f);
          setCount(PAGE);
        }}
      />
      {shown.length ? (
        <Group
          footer={`Conversations colleagues start with ${d.display}, and errands. Your own requests are under Tasks.`}
        >
          {shown.map((t) => (
            <CaseRow key={t.id} to={`/companions/${d.name}/cases/${encodeURIComponent(t.id)}`} t={t} look={look} />
          ))}
          {left > 0 && (
            <Row
              icon={<GlyphTile icon="clock" />}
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
        <EmptyState icon={<Icon name="chat" />} title={filter === 'all' ? 'No cases yet' : 'Nothing here'}>
          {filter === 'all'
            ? `When a colleague messages ${d.display}, the conversation shows up here.`
            : filter === 'you'
              ? 'Nothing needs you.'
              : 'No case is open.'}
        </EmptyState>
      )}
    </Stack>
  );
}

// states that answer what was asked (an approval's yes or no, a send that went out or was refused...)
const DECIDED: ReadonlySet<ItemState> = new Set([
  'approved',
  'rejected',
  'sent',
  'applied',
  'refused',
  'replaced',
  'withdrawn',
  'failed',
  'lost',
]);
const VERDICT: Partial<Record<ItemState, string>> = { approved: 'You approved', rejected: 'You declined' };
const DECIDED_ICON = { ok: 'check', bad: 'close', warn: 'alert', info: 'clock', idle: 'clock' } as const;

/** When the item was decided, if after it was asked: the time of its last state change. */
function decidedAt(it: CaseItem): number | null {
  const last = it.history.at(-1);
  return last && DECIDED.has(it.state) && last[1] > it.at + 1000 ? last[1] : null;
}

function Decided({ it, at }: { it: CaseItem; at: number }) {
  const [label, tone] = ITEM_PILL[it.state];
  const when = dayLabel(at) === dayLabel(it.at) ? timeOfDay(at) : clock(at);
  return (
    <ThreadDecided tone={tone === 'info' || tone === 'idle' ? 'muted' : tone} icon={DECIDED_ICON[tone]}>
      {`${VERDICT[it.state] ?? label} · ${when}`}
    </ThreadDecided>
  );
}

const EVENT: Record<string, { icon: string; what: (it: CaseItem) => string }> = {
  approval: { icon: 'alert', what: (it) => `Approval: ${it.action || it.text || ''}` },
  credential: { icon: 'key', what: (it) => `Login to DM: ${it.text || ''}` },
  edit: { icon: 'edit', what: (it) => `Edit of a message${it.label ? ` to ${it.label}` : ''}` },
  poll_change: { icon: 'chat', what: () => 'Poll change' },
  review: { icon: 'branch', what: (it) => `Sent to PR review: ${it.text || ''}` },
};

const SEEN: Record<Audience, Audience> = { thread: 'thread', you: 'you', t3: 't3', elsewhere: 'elsewhere' };

/** An item that is more than a plain message (an approval, a login, an edit, a refused or held message). */
function Item({ it, t, who, look }: { it: CaseItem; t: Task; who: string; look: Look }) {
  const line = it.state === 'silent' ? null : lineOf(it, t, who, look.me);
  const decided = decidedAt(it);
  const [label, tone] = ITEM_PILL[it.state];
  const state = decided === null && !(it.kind === 'in' || (it.state === 'sent' && line)) && (
    <Status tone={tone} live={it.state === 'awaiting_owner'}>
      {label}
    </Status>
  );
  const time = timeOfDay(it.at);
  if (line) {
    const files = it.attachments?.length
      ? it.attachments.map((a) => (a.state === 'sent' ? a.name : `${a.name} ${a.state}${a.note ? ` (${a.note})` : ''}`))
      : (it.files ?? []);
    return (
      <ThreadRow
        gutter={<Face name={line.from} look={look} />}
        time={time}
        label={`${line.from} to ${line.to}`}
        tint={
          line.audience === 'you'
            ? 'private'
            : line.audience === 't3'
              ? 't3'
              : line.from === look.me
                ? 'ours'
                : undefined
        }
        head={
          <>
            <ThreadName>{line.from}</ThreadName>
            <ThreadDim>→ {line.to}</ThreadDim>
            {line.audience !== 't3' && <ThreadTag>{chatApp(it.app ?? t.app ?? t.conversation[0]?.app).name}</ThreadTag>}
            {(it.state === 'sent' || it.state === 'received') && (
              <ThreadSeen who={SEEN[line.audience]}>{audienceLabel(line.audience, who, line.to)}</ThreadSeen>
            )}
            {it.side && <ThreadTag>side answer</ThreadTag>}
            {it.question && <ThreadTag>question</ThreadTag>}
            {state}
          </>
        }
      >
        {it.text && <Markdown text={it.text} />}
        <ThreadFiles files={files} />
        {it.note && it.state !== 'sent' && <ThreadDim>{it.note}</ThreadDim>}
        {decided !== null && <Decided it={it} at={decided} />}
      </ThreadRow>
    );
  }
  const e = EVENT[it.kind] ?? { icon: 'check', what: () => `Nothing to say: ${it.text || ''}` };
  return (
    <ThreadRow
      gutter={<ThreadMark icon={e.icon} />}
      time={time}
      label={e.what(it)}
      head={
        <>
          <ThreadName>{e.what(it)}</ThreadName>
          {state}
        </>
      }
    >
      {(it.details || it.note) && (
        <Disclosure summary="Details">
          {it.details && <Markdown text={it.details} />}
          {it.note && <ThreadDim>{it.note}</ThreadDim>}
        </Disclosure>
      )}
      {decided !== null && <Decided it={it} at={decided} />}
    </ThreadRow>
  );
}

/** A message only you saw, or one in T3, folded where it happened: who to whom and its first words. */
function Folded({ l, look, audience }: { l: ConversationLine; look: Look; audience: 'you' | 't3' }) {
  const fromYou = l.kind === 'owner';
  const who = fromYou ? `You → ${look.me}` : `${look.me} → you`;
  // its first real words: emoji drawn, Markdown marks dropped, a bare "Leafy → you:" label line skipped
  const first =
    emojify(l.text)
      .split('\n')
      .map((s) => s.replace(/\*\*|__|`|^[>#\s]+|~~/g, '').trim())
      .find((s) => s && !/^\S+ → \S+:$/.test(s)) ?? '';
  return (
    <ThreadRow
      gutter={<Face name={fromYou ? 'You' : look.me} src={l.avatar} look={look} />}
      time={timeOfDay(l.at)}
      label={`${who} · ${audienceLabel(audience, '')}`}
      tint={audience === 'you' ? 'private' : 't3'}
      head={
        <>
          <ThreadName>{who}</ThreadName>
          <ThreadSeen who={audience}>{audienceLabel(audience, '')}</ThreadSeen>
        </>
      }
    >
      <Disclosure
        summary={
          <Text as="span" variant="subhead" tone="muted" clamp>
            {first}
          </Text>
        }
      >
        <Markdown text={l.text} slack={inSlackMarkup(l) && l.link !== ''} />
      </Disclosure>
    </ThreadRow>
  );
}

function Message({ l, run, look }: { l: ConversationLine; run: boolean; look: Look }) {
  const bot = l.kind === 'app' || l.kind === 'companion';
  const time = timeOfDay(l.at);
  return (
    <ThreadRow
      gutter={run ? null : <Face name={l.who} src={l.avatar} look={look} />}
      time={time}
      timeLink={l.link || undefined}
      label={`${l.who} at ${time}`}
      tint={l.kind === 'companion' ? 'ours' : undefined}
      first={!run}
      head={
        !run && (
          <>
            <ThreadName>{l.who}</ThreadName>
            {bot && <ThreadTag>APP</ThreadTag>}
            <ThreadTag>{chatApp(l.app).name}</ThreadTag>
            <ThreadSeen who="thread">{audienceLabel('thread', look.me)}</ThreadSeen>
            {l.state === 'edited' && <ThreadDim>edited</ThreadDim>}
          </>
        )
      }
    >
      {l.state === 'deleted' ? (
        <ThreadGone>This message was deleted.</ThreadGone>
      ) : (
        <Markdown text={l.text} slack={inSlackMarkup(l)} />
      )}
      {run && l.state === 'edited' && <ThreadDim>edited</ThreadDim>}
      <ThreadFiles files={l.files} />
    </ThreadRow>
  );
}

type Entry =
  | { kind: 'said'; at: number; key: string; line: ConversationLine }
  | { kind: 'you' | 't3'; at: number; key: string; line: ConversationLine }
  | { kind: 'event'; at: number; key: string; it: CaseItem };

/** The whole case in time order: their thread, what only you saw and what went to T3, and the events between them. */
function Timeline({ t, who, look, label }: { t: Task; who: string; look: Look; label: string }) {
  const [all, setAll] = useState(false);
  const ledger = ledgerLines(t, who, look.me, chatApp(t.app ?? t.conversation[0]?.app).id);
  const lines = theirs(t).length ? theirs(t) : ledger.thread;
  const talk = privateTalk(t).length ? privateTalk(t) : ledger.you;
  const entries: Entry[] = [
    ...lines.map((l): Entry => ({ kind: 'said', at: l.at, key: `t${l.ts}`, line: l })),
    ...talk.map((l): Entry => ({ kind: 'you', at: l.at, key: `p${l.ts}`, line: l })),
    ...ledger.t3.map((l): Entry => ({ kind: 't3', at: l.at, key: `a${l.ts}`, line: l })),
    ...ledgerEvents(t, who, look.me).map((it): Entry => ({ kind: 'event', at: it.at, key: `e${it.seq}`, it })),
  ].toSorted((a, b) => a.at - b.at);
  if (!entries.length) return null;
  const shown = all ? entries : entries.slice(-SHOWN);
  const hidden = entries.length - shown.length;
  return (
    <Thread label={label}>
      {hidden > 0 && (
        <ThreadMore>
          <Button
            variant="gray"
            size="sm"
            onClick={() => {
              setAll(true);
            }}
          >
            {`Show ${plural(hidden, 'earlier entry', 'earlier entries')}`}
          </Button>
        </ThreadMore>
      )}
      {shown.map((e, i) => {
        const prev = shown[i - 1];
        const newDay = !prev || dayLabel(prev.at) !== dayLabel(e.at);
        const run =
          e.kind === 'said' &&
          prev?.kind === 'said' &&
          !newDay &&
          prev.line.who === e.line.who &&
          e.at - prev.at < RUN_MS;
        return (
          <div key={e.key}>
            {newDay && <ThreadDay>{dayLabel(e.at)}</ThreadDay>}
            {e.kind === 'said' ? (
              <Message l={e.line} run={run} look={look} />
            ) : e.kind === 'event' ? (
              <Item it={e.it} t={t} who={who} look={look} />
            ) : (
              <Folded l={e.line} look={look} audience={e.kind} />
            )}
          </div>
        );
      })}
    </Thread>
  );
}

/** A review's steps in order, each with who did it, what came of it and when; a step that should be there and is not
 * recorded says so, and a re-review links to the earlier review and back. */
function ReviewTrace({
  lines,
  base,
  header = 'Trace',
  footer = 'Every step of this review, in the order it happened.',
}: {
  lines: TraceLine[];
  base: string;
  header?: string;
  footer?: string;
}) {
  return (
    <Group header={header} footer={footer}>
      {traceRows(lines, base).map((r, i) => {
        const open = r.to ? page(r.to) : r.link ? link(r.link) : undefined;
        return (
          <Row
            key={`${i}:${r.title}`}
            icon={<GlyphTile icon={r.icon} tone={r.tone} />}
            title={
              <Wraps>
                {r.title}
                {/* the outcome is what a trace is for: it wraps, a long address breaks, never cut to one line */}
                {r.detail && (
                  <Text variant="footnote" tone="muted">
                    {r.detail}
                  </Text>
                )}
              </Wraps>
            }
            trailing={
              r.when ? (
                <Text variant="footnote" tone="muted">
                  {r.when}
                </Text>
              ) : undefined
            }
            chevron={!!open}
            render={open}
            wrap
          />
        );
      })}
    </Group>
  );
}

/** How your DM copy is doing: being copied, an old copy being removed, or up to date (nothing shown). */
function CopyState({ t, app }: { t: Task; app: string }) {
  const [copied, total] = fraction(t.copied);
  const [cleared, old] = fraction(t.clearing);
  if (total <= copied && !old) return null;
  return (
    <Group>
      {total > copied && (
        <Row
          title={
            <Progress
              value={Math.round((100 * copied) / total)}
              label={`Copying into your ${app} DM · ${copied} of ${total}`}
            />
          }
        />
      )}
      {old > 0 && (
        <Row
          title={
            <Progress
              value={Math.round((100 * cleared) / old)}
              label={`Removing the old copy · ${cleared} of ${old}`}
            />
          }
        />
      )}
    </Group>
  );
}

/** A case on its own page: what needs you, the agent's summary, the conversation and where it ran. */
export function CaseView({ d, id }: { d: Companion; id: string }) {
  const query = useCompanionTask(d.name, id);
  const act = useAct();
  const openT3 = useOpenT3();
  const back = { label: 'Cases', to: `/companions/${d.name}/cases` };
  const t = query.data;
  if (query.isError)
    return (
      <Screen title="Case" back={back}>
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can't open this case">
          {query.error.message}
        </EmptyState>
      </Screen>
    );
  if (!t)
    return (
      <Screen title="Case" back={back}>
        <SkeletonRows count={8} />
      </Screen>
    );
  const look = { faces: d.faces, profile: d.profile, me: d.display };
  const review = t.trace && t.trace.length > 0 ? t.trace : undefined;
  // a review's asker is named when the hub knows them, else by the step that recorded the ask
  const who = t.requester || (review && askerOf(review)) || (review ? '' : 'Someone');
  const app = chatApp(d.app);
  const waiting = waitingOnYou(t);
  const saved = t.conversation.some((l) => l.link !== '' || l.where !== '');
  const where = (saved && t.conversation[0]?.where) || t.where || (review ? '' : `${d.display}'s records`);
  const out = caseLink(t);
  const quiet = t.view.kind === 'team_look' || t.view.kind === 'digest';
  const from = quiet && t.source && t.source !== out ? t.source : '';
  // a review says where it stands in its own words (approved, waiting for the usage limit...), not as a sent message
  const [label, tone] = (review && reviewStanding(review)) ?? PHASE_PILL[t.view.phase];
  return (
    <Screen
      title={t.title || who}
      back={back}
      status={
        <>
          <Status tone={tone} live={running(t)}>
            {label}
          </Status>
          <StatusPart>{[kindChip(t), partyOf(t, who), where].filter(Boolean).join(' · ')}</StatusPart>
        </>
      }
    >
      {(out || from || t.t3) && (
        <Group>
          {out && <Row icon={<GlyphTile icon="chat" />} title={`Open in ${app.name}`} chevron render={link(out)} />}
          {from && (
            <Row
              icon={<GlyphTile icon="chat" />}
              title={`Where it started in ${app.name}`}
              chevron
              render={link(from)}
            />
          )}
          {t.t3 && <Row icon={<GlyphTile icon="terminal" />} title="Open in T3" chevron render={press(openT3(t.t3))} />}
        </Group>
      )}
      {quiet && t.did && t.did.length > 0 && (
        <Group header="What I did">
          {t.did.map((line) => (
            <Row key={line} icon={<GlyphTile icon="send" />} title={line} wrap />
          ))}
        </Group>
      )}
      {waiting.length > 0 && (
        <Group header={waiting.length === 1 ? 'One thing needs you' : `${waiting.length} things need you`}>
          {waiting.map((it) => (
            <Row
              key={it.seq}
              icon={<GlyphTile icon="alert" tone="warn" />}
              title={
                it.kind === 'approval' ? (it.action ?? '') : `${it.label ? `To ${it.label}: ` : ''}${it.text ?? ''}`
              }
              wrap
            />
          ))}
        </Group>
      )}
      {t.summary && (
        <Group header="So far" footer={`Summarized by ${d.display} · ${plural(theirs(t).length, 'message')}`}>
          <Row title={<Markdown text={t.summary} />} wrap />
        </Group>
      )}
      {review && <ReviewTrace lines={review} base={`/companions/${d.name}/cases`} />}
      {saved && <CopyState t={t} app={app.name} />}
      <Timeline t={t} who={who} look={look} label={`The conversation in ${where}`} />
      {/* housekeeping, so below the conversation */}
      {!review && t.chat && t.chat.length > 0 && (
        <ReviewTrace
          lines={t.chat}
          base={`/companions/${d.name}/cases`}
          header="Its chat in T3"
          footer="When its chat left your active list in T3 or came back to it, and why."
        />
      )}
      <Group>
        {t.route && <Row icon={<GlyphTile icon="folder" />} title={routeLine(t.route)} detail={t.route.why} wrap />}
        {saved && t.capabilities.copyAgain.ok && (
          <Row
            icon={<GlyphTile icon="restart" />}
            title="Copy again"
            detail={`Copies this conversation into your ${app.name} DM again`}
            variant="action"
            render={press(() => {
              void act(
                `/api/companions/${d.name}/remirror`,
                { task: t.id },
                {
                  confirm: {
                    title: 'Copy it again?',
                    text: `The old copy in your ${app.name} DM is deleted as the new one fills.`,
                    confirm: 'Copy again',
                  },
                },
              );
            })}
          />
        )}
      </Group>
    </Screen>
  );
}
