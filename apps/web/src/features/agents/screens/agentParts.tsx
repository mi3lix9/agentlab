import { useState } from 'react';
import { api } from '@/shared/api/client';
import {
  useDevices,
  useFailedChats,
  useNowBoard,
  useNudges,
  usePausedChats,
  useRestoreNudge,
} from '@/shared/api/queries';
import { useOpenT3 } from '@/shared/api/t3';
import type { Device, NudgeState, PairLink } from '@agentlab/core/accounts';
import type { AgentNudge as Nudge, FailedChat, PausedChat } from '@agentlab/core/hub-agents';
import { ago, capitalize, clock, plural } from '@/shared/utils/format';
import { SECOND_MS } from '@/shared/utils/time-units';
import {
  useNow,
  FormSheet,
  GlyphTile,
  LongValue,
  PageSheet,
  Split,
  page,
  press,
  Qr,
  RowMenu,
  Inline,
  Text,
  TextField,
  say,
  sayError,
  Button,
  EmptyState,
  Group,
  Icon,
  Row,
  SkeletonRows,
  Status,
  type Tone,
} from '@agentlab/ui';
import { copyText, useAct } from '@/shared/hooks/act';

// An agent's own parts that open from its page: the devices signed in to its chat, the chats a usage limit stopped,
// and the chats that failed.

/** "T3 app", "T3 desktop", "Chrome on a phone": what a device is, from its user-agent string. */
export function deviceKind(ua: string): string {
  if (ua.includes('T3Code/')) return 'T3 app';
  if (/Electron|T3CodeBeta/.test(ua)) return 'T3 desktop';
  const browser = ua.includes('Edg/')
    ? 'Edge'
    : ua.includes('Firefox/')
      ? 'Firefox'
      : ua.includes('Chrome/')
        ? 'Chrome'
        : ua.includes('Safari/')
          ? 'Safari'
          : '';
  const where = /iPhone|iPad|Android/.test(ua) ? 'phone' : /Mac OS X|Windows|Linux/.test(ua) ? 'computer' : '';
  return [browser, where && `on a ${where}`].filter(Boolean).join(' ') || 'A browser';
}

const epochMs = (iso: string) => (iso ? Date.parse(iso) : null);

/** "2 devices · 1 connected", or how to add the first. */
export function devicesLine(list: Device[] | undefined): string {
  if (!list?.length) return 'Pair the T3 app on your phone or computer';
  const now = list.filter((x) => x.connected).length;
  return `${plural(list.length, 'device')}${now ? ` · ${now} connected` : ''}`;
}

/** The T3 app on your phone or computer, and the browsers signed in to this agent's chat. */
export function Devices({
  agent,
  named = agent,
  pairing = false,
}: {
  agent: string;
  named?: string;
  pairing?: boolean;
}) {
  const act = useAct();
  const devices = useDevices(agent).data?.devices;
  // opened from Pair: its naming sheet is up at once
  const [naming, setNaming] = useState(pairing);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<PairLink | null>(null);
  const [all, setAll] = useState(false);
  const connected = devices?.filter((d) => d.connected) ?? [];
  // connected ones (else the latest) show; the rest fold away until asked for
  const shown = all ? (devices ?? []) : connected.length ? connected : (devices ?? []).slice(0, 1);
  const pair = () => {
    setBusy(true);
    api
      .pair(agent, 'app', label.trim())
      .then(
        (l) => {
          setNaming(false);
          setLabel('');
          if (l.available) setMade(l);
          else sayError(l.reason);
        },
        (e: unknown) => sayError(e),
      )
      .finally(() => {
        setBusy(false);
      });
  };
  return (
    <>
      <Group footer="Name it, then scan the code with the T3 app or paste the link.">
        <Row
          icon={<GlyphTile icon="plus" />}
          title="Pair the T3 app"
          variant="action"
          render={press(() => {
            setNaming(true);
          })}
        />
      </Group>
      {devices && devices.length === 0 ? (
        <EmptyState icon={<Icon name="person" />} title="No devices yet">
          Pair the T3 app, or open the chat once in a browser.
        </EmptyState>
      ) : (
        <Group
          header={devices ? `Signed in · ${devicesLine(devices)}` : 'Signed in'}
          footer={
            devices && devices.length > shown.length ? undefined : 'Signing a device out ends its session at once.'
          }
        >
          {shown.map((d) => (
            <Row
              key={d.id}
              icon={
                <GlyphTile
                  icon={/iphone|android|ios|mobile/i.test(`${d.label} ${d.userAgent}`) ? 'person' : 'globe'}
                  tone={d.connected ? 'ok' : undefined}
                />
              }
              title={d.label || 'Unnamed device'}
              detail={[deviceKind(d.userAgent || ''), d.ip, ago(epochMs(d.lastSeen) ?? epochMs(d.created))]
                .filter(Boolean)
                .join(' · ')}
              trailing={
                <>
                  {d.connected && <Status tone="ok">Connected</Status>}
                  <RowMenu
                    label={`${d.label || 'Device'} options`}
                    actions={[
                      {
                        label: 'Sign out',
                        icon: 'close',
                        danger: true,
                        onSelect: () =>
                          void act(
                            `/api/agents/${agent}/devices/revoke`,
                            { id: d.id },
                            {
                              confirm: {
                                title: `Sign ${d.label || 'this device'} out of ${named}’s chat?`,
                                confirm: 'Sign out',
                                danger: true,
                              },
                            },
                          ),
                      },
                    ]}
                  />
                </>
              }
            />
          ))}
          {devices && (shown.length < devices.length || all) && (
            <Row
              title={all ? 'Show fewer' : `Show all ${devices.length}`}
              variant="action"
              render={press(() => {
                setAll((a) => !a);
              })}
            />
          )}
        </Group>
      )}
      <FormSheet
        open={naming}
        onOpenChange={setNaming}
        title="Pair the T3 app"
        submit="Make a code"
        busy={busy}
        canSubmit
        onSubmit={pair}
      >
        <Group footer="A name to tell it apart later, like iPhone or Work laptop.">
          <Row
            title="Name"
            trailing={
              <TextField
                aria-label="Device name"
                placeholder="iPhone"
                value={label}
                onChange={(e) => {
                  setLabel(e.target.value);
                }}
              />
            }
          />
        </Group>
      </FormSheet>
      {made?.available && (
        <PairCode
          link={made}
          onClose={() => {
            setMade(null);
          }}
        />
      )}
    </>
  );
}

/** The new pairing link: its code to scan and the link to paste, until it is used or expires. */
function PairCode({ link: l, onClose }: { link: Extract<PairLink, { available: true }>; onClose: () => void }) {
  const [open, setOpen] = useState(true);
  const now = useNow(1000);
  const left = (Date.parse(l.expires) - now) / SECOND_MS;
  return (
    <PageSheet
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) onClose();
      }}
      title="Pairing code"
    >
      <Split
        start={
          <Inline justify="center">
            <Qr text={l.url} size={200} label="Pairing code for the T3 app" />
          </Inline>
        }
      >
        <Group footer="Works once. Anyone with it can open this agent’s chat until it is used or expires.">
          <Row
            icon={<GlyphTile icon="person" />}
            title="On a phone"
            detail="In T3, Settings → Environments → Add, then scan"
            wrap
          />
          <Row
            icon={<GlyphTile icon="globe" />}
            title="On a computer"
            detail="Settings → Connections → Add environment, then paste"
            wrap
          />
          <Row
            icon={<GlyphTile icon="link" />}
            title={<LongValue value={l.url} />}
            trailing={
              <Button variant="tinted" size="sm" onClick={() => void copyText(l.url, 'Link copied')}>
                Copy the link
              </Button>
            }
          />
          <Row
            icon={<GlyphTile icon="clock" tone={left > 0 ? 'warn' : 'bad'} />}
            title={
              left > 0 ? `Expires in ${left < 60 ? `${Math.ceil(left)} s` : `${Math.ceil(left / 60)} min`}` : 'Expired'
            }
          />
        </Group>
      </Split>
    </PageSheet>
  );
}

// state -> (icon, tone, word); the agent's resumer moves them (apps/backend/src/features/waits)
const LOOK: Record<NudgeState, [string, Tone, string]> = {
  scheduled: ['clock', 'info', 'Scheduled'],
  failed: ['alert', 'warn', 'Retrying'],
  sent: ['check', 'ok', 'Continued'],
  dropped: ['close', 'idle', 'Started again'],
  gave_up: ['alert', 'bad', 'Gave up'],
  cancelled: ['close', 'idle', 'Cancelled'],
};
const OPEN: ReadonlySet<NudgeState> = new Set(['scheduled', 'failed']);
const SETTLED = 'settled: '; // a dropped nudge's note when its chat was settled, before why

const look = (n: Nudge): [string, Tone, string] =>
  n.state === 'dropped' && n.note.startsWith(SETTLED) ? ['check', 'idle', 'Settled'] : LOOK[n.state];

/** When it says "continue", or said it. */
function when(n: Nudge): string {
  if (n.state === 'scheduled') return `continues at ${clock(n.due)}`;
  if (n.state === 'failed') return `T3 refused (${n.tries}×), trying again · ${n.note}`;
  if (n.state === 'sent') return `said continue ${clock(n.at)}${n.by === 'hub' ? ' from the hub' : ''}`;
  if (n.state === 'dropped' && n.note.startsWith(SETTLED)) return `left alone: ${n.note.slice(SETTLED.length)}`;
  if (n.state === 'dropped') return `started again before ${clock(n.due)}`;
  if (n.state === 'cancelled') return `you cancelled it ${clock(n.at)}`;
  return `gave up after ${n.tries} tries · ${n.note}`;
}

/** How many chats a usage limit paused, for the agent's row: the count its card shows. */
export function useRestartsLine(agent: string): string {
  const paused = useNowBoard().data?.agents.find((a) => a.name === agent)?.limited;
  return paused ? `${plural(paused, 'chat')} paused for the usage limit` : 'Nothing paused';
}

// who continues a paused chat -> (icon, tone)
const BY: Record<PausedChat['by'], [string, Tone]> = {
  restart: ['clock', 'info'],
  companion: ['bot', 'ok'],
  you: ['alert', 'warn'],
  unknown: ['clock', 'idle'],
};

/** Who continues a paused chat, in words. */
function continues(c: PausedChat): string {
  if (c.by === 'restart' && c.nudge) return capitalize(when({ ...c.nudge, link: c.link }));
  if (c.by === 'companion') return `${c.companion} continues it`;
  if (c.by === 'you') return 'Nobody continues it: continue it yourself';
  return 'Who continues it is unknown right now';
}

/** "Continue" to every paused chat at once, after asking; resolves once sent. */
export function useNudgeAll(agent: string) {
  const act = useAct();
  const open = (useNudges(agent).data?.nudges ?? []).filter((n) => OPEN.has(n.state)).length;
  const what = open > 1 ? `all ${open} paused chats` : 'the paused chat';
  return {
    open,
    run: () =>
      act(
        `/api/agents/${agent}/nudges/all`,
        {},
        {
          confirm: {
            title: `Say “continue” to ${what} now?`,
            text: 'Any whose limit hasn’t reset stops again; settled chats are left alone.',
            confirm: open > 1 ? `Nudge all ${open}` : 'Nudge now',
          },
        },
      ),
  };
}

/** The agent's chats a usage limit stopped, who continues each, and the "continue" its restart says a minute after the
 * limit resets. */
export function Restarts({ agent }: { agent: string }) {
  const act = useAct();
  const openT3 = useOpenT3();
  const restore = useRestoreNudge(agent);
  const all = useNudges(agent).data?.nudges ?? [];
  const chats = usePausedChats(agent).data?.chats ?? [];
  const nudgeAll = useNudgeAll(agent);
  const listed = new Set(chats.map((c) => c.run));
  const open = all.filter((n) => OPEN.has(n.state));
  const others = open.filter((n) => !listed.has(n.run)); // a subagent's, or a chat that went on since
  const past = all.filter((n) => !OPEN.has(n.state));
  const [showPast, setShowPast] = useState(false);
  const cancel = async (run: string, title: string) => {
    if (!(await act(`/api/agents/${agent}/nudges/cancel`, { run }, { quiet: true }))) return;
    say(`Won’t continue “${title}”`, { undo: () => restore(run), for: 8000 });
  };
  const actions = (n: { run: string; state: NudgeState } | null, title: string, chat: string) => [
    ...(chat ? [{ label: 'Open the chat', icon: 'chat', onSelect: openT3(chat) }] : []),
    ...(n && OPEN.has(n.state)
      ? [
          {
            label: 'Nudge now',
            icon: 'send',
            onSelect: () =>
              void act(
                `/api/agents/${agent}/nudges/now`,
                { run: n.run },
                {
                  confirm: {
                    title: `Say “continue” to “${title}” now?`,
                    text: 'If the limit hasn’t reset, it stops again.',
                    confirm: 'Nudge now',
                  },
                },
              ),
          },
          { label: 'Don’t continue', icon: 'close', danger: true, onSelect: () => void cancel(n.run, title) },
        ]
      : []),
  ];
  const limits = (n: { stopped: number; resets_at: number | null }) =>
    `hit the limit ${clock(n.stopped)} · ${n.resets_at ? `resets ${clock(n.resets_at)}` : 'reset time unknown'}`;
  const row = (n: Nudge) => {
    const [icon, tone, word] = look(n);
    const title = n.title || 'Untitled chat';
    return (
      <Row
        key={n.run}
        icon={<GlyphTile icon={icon} tone={tone === 'idle' ? undefined : tone} />}
        title={title}
        detail={`${limits(n)} · ${when(n)}`}
        wrap
        trailing={
          <>
            <Status tone={tone}>{word}</Status>
            <RowMenu label={`${title} options`} actions={actions(n, title, n.link)} />
          </>
        }
      />
    );
  };
  const chatRow = (c: PausedChat) => {
    const [icon, tone] = BY[c.by];
    const title = c.title || 'Untitled chat';
    return (
      <Row
        key={c.run}
        icon={<GlyphTile icon={icon} tone={tone === 'idle' ? undefined : tone} />}
        title={
          <>
            {title}
            <Text as="div" variant="footnote" tone={c.by === 'you' ? 'warn' : 'muted'}>
              {continues(c)}
            </Text>
            <Text as="div" variant="footnote" tone="muted">
              {[limits(c), c.background && c.by !== 'companion' ? 'background' : ''].filter(Boolean).join(' · ')}
            </Text>
          </>
        }
        wrap
        trailing={
          c.by === 'you' && c.link ? (
            <Button variant="tinted" size="sm" onClick={openT3(c.link)}>
              Open
            </Button>
          ) : (
            <RowMenu label={`${title} options`} actions={actions(c.by === 'restart' ? c.nudge : null, title, c.link)} />
          )
        }
      />
    );
  };
  const count = chats.length || open.length;
  return (
    <>
      <Group
        header={count ? `Paused · ${count}` : 'Paused'}
        footer="A chat a usage limit stops gets “continue” a minute after the limit resets, unless you cancel it."
      >
        {chats.length ? (
          chats.map(chatRow)
        ) : open.length ? (
          open.map(row)
        ) : (
          <Row icon={<GlyphTile icon="check" tone="ok" />} title="Nothing paused now" />
        )}
        {nudgeAll.open > 1 && (
          <Row
            icon={<GlyphTile icon="send" />}
            title={`Nudge all ${nudgeAll.open} now`}
            variant="action"
            render={press(() => void nudgeAll.run())}
          />
        )}
      </Group>
      {chats.length > 0 && others.length > 0 && (
        <Group
          header={`Also scheduled · ${others.length}`}
          footer="Chats the card doesn’t count, such as a subagent’s: each is checked again before it gets “continue”."
        >
          {others.map(row)}
        </Group>
      )}
      {past.length > 0 && (
        <Group header="Earlier">
          {showPast && past.map(row)}
          <Row
            title={showPast ? 'Hide earlier' : `Show ${plural(past.length, 'earlier one')}`}
            variant="action"
            render={press(() => {
              setShowPast((s) => !s);
            })}
          />
        </Group>
      )}
      <Group footer="Each restart is a job: Jobs pauses, cancels or runs it now with every other one.">
        <Row
          icon={<GlyphTile icon="clock" />}
          title="Its jobs"
          chevron
          render={page(`/jobs?where=${encodeURIComponent(`agent:${agent}`)}`)}
        />
      </Group>
    </>
  );
}

// since -> (icon, tone, word)
const SINCE: Record<FailedChat['since'], [string, Tone, string]> = {
  failed: ['alert', 'bad', 'Failed'],
  working: ['bot', 'info', 'Working now'],
  recovered: ['check', 'ok', 'Recovered'],
};

/** The agent's chats that failed in the last 6 hours: why each failed, and which work again since. */
export function FailedChats({ agent }: { agent: string }) {
  const read = useFailedChats(agent);
  const openT3 = useOpenT3();
  if (read.isPending) return <SkeletonRows count={3} />;
  const all = read.data?.chats ?? [];
  if (!all.length)
    return (
      <EmptyState icon={<Icon name="check" />} tone="ok" title="Nothing failed">
        No chat failed in the last 6 hours.
      </EmptyState>
    );
  const failing = all.filter((c) => c.since === 'failed');
  const back = all.filter((c) => c.since !== 'failed');
  const row = (c: FailedChat) => {
    const [icon, tone, word] = SINCE[c.since];
    return (
      <Row
        key={c.thread}
        icon={<GlyphTile icon={icon} tone={tone === 'idle' ? undefined : tone} />}
        title={
          <>
            {c.title || 'Untitled chat'}
            <Text as="div" variant="footnote" tone={c.since === 'failed' ? 'bad' : 'muted'}>
              {c.reason}
            </Text>
          </>
        }
        detail={[
          c.since === 'failed' ? `Failed ${ago(c.at)}` : `${word} · failed ${ago(c.at)}`,
          c.background ? 'background' : '',
        ]
          .filter(Boolean)
          .join(' · ')}
        wrap
        chevron={!!c.link}
        render={c.link ? press(openT3(c.link)) : undefined}
      />
    );
  };
  return (
    <>
      <Group
        header={`Still failing · ${failing.length}`}
        footer={failing.length ? 'Open a chat to read the whole error and pick it up from there.' : undefined}
      >
        {failing.length ? (
          failing.map(row)
        ) : (
          <Row icon={<GlyphTile icon="check" tone="ok" />} title="None: every failed chat works again" />
        )}
      </Group>
      {back.length > 0 && (
        <Group header={`Working again · ${back.length}`} footer="Each ran again after it failed.">
          {back.map(row)}
        </Group>
      )}
      <Group footer="A chat a usage limit stopped isn’t failed: it continues once the limit resets.">
        <Row
          icon={<GlyphTile icon="key" />}
          title="Sign-ins and connectors"
          detail="An expired sign-in fails every chat"
          chevron
          render={page(`/agents/${agent}/accounts`)}
        />
        <Row
          icon={<GlyphTile icon="clock" />}
          title="Usage-limit restarts"
          chevron
          render={page(`/agents/${agent}#restarts`)}
        />
      </Group>
    </>
  );
}

/** A count for the agent's Right now group: working, needing you, done. */
export const nowLine = (n: { running: number; background: number; waiting: number; done: number; failed: number }) =>
  [
    `${plural(n.running + n.background, 'chat')} working`,
    n.waiting ? `${n.waiting} need you` : '',
    n.failed ? `${n.done + n.failed} done, ${n.failed} failed` : `${n.done} done in 6 h`,
  ]
    .filter(Boolean)
    .join(' · ');
