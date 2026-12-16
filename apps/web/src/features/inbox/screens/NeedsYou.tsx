import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useLater, useNotice, usePost } from '@/shared/api/actions';
import { useNav, useOverview } from '@/shared/api/queries';
import { useOpenT3 } from '@/shared/api/t3';
import { isT3Link } from '@/shared/utils/t3';
import type { NeedActor, NeedPost } from '@agentlab/core/inbox';
import { Decide } from '@/features/tasks';
import { VacationChips } from '@/features/companions';
import { agoShort, timeOfDay } from '@/shared/utils/format';
import {
  askedBy,
  awake,
  inboxRows,
  inboxView,
  INBOX_TABS,
  laterChoices,
  rowKey,
  samePerson,
  unreadCounts,
  type InboxRow,
  type InboxTab,
} from '@/shared/utils/inbox';
import { usePref } from '@/features/docket';
import {
  useWide,
  useNow,
  AgentMark,
  GlyphTile,
  Inline,
  Kbd,
  link,
  LiveCard,
  page,
  press,
  RowMenu,
  Screen,
  SectionHeader,
  Tiles,
  Stack,
  Text,
  Wraps,
  say,
  sayError,
  Button,
  ConfirmDialog,
  Count,
  Disclosure,
  EmptyState,
  Group,
  Icon,
  Row,
  SegmentedControl,
  SegmentedControlItem,
  SkeletonRows,
  SplitView,
  Status,
  type SwipeAction,
} from '@agentlab/ui';
import { InboxItem } from '@/features/inbox/components/InboxItem';
import { useShell } from '@/shared/hooks/shell';
import { inHub } from '@/shared/utils/places';
import { useLive } from '@/features/overview';
import { T3DesktopLink } from '@/features/t3-frontend';

/** Where a row without a decision opens: a T3 chat in the app or on the web signed in, its page here, else a link out. */
const opens = (to: string, openT3: (href: string) => () => void) => {
  if (isT3Link(to)) return press(openT3(to));
  const here = inHub(to);
  return here ? page(here) : link(to);
};

type AskRow = InboxRow & { d: NonNullable<InboxRow['d']> };

const asked = (r: AskRow) => ({ companion: r.need.companion?.name ?? '', d: r.d });

/** Puts a row off till `until` (epoch ms), with an Undo. */
function usePutOff() {
  const later = useLater();
  return (row: InboxRow, until: number, label: string) => {
    later(rowKey(row), until).then(
      () => say(`Moved to ${label.toLowerCase()}`, { undo: () => later(rowKey(row), 0) }),
      (e: unknown) => sayError(e),
    );
  };
}

/** A decision as its card; on a phone its ••• puts it off, as a desktop row's swipe and Later buttons do. */
function DecideRow({ row, keys, now }: { row: AskRow; keys?: boolean; now?: number }) {
  const putOff = usePutOff();
  const c = row.need.companion;
  const more = now ? (
    <RowMenu
      label={`More for ${row.d.title}`}
      actions={laterChoices(now).map((l) => ({
        label: `Later: ${l.label.toLowerCase()}`,
        icon: 'clock',
        onSelect: () => {
          putOff(row, l.until, l.label);
        },
      }))}
    />
  ) : undefined;
  return (
    <Decide
      companion={c?.name ?? ''}
      display={c?.display ?? 'Companion'}
      app={c?.app}
      d={row.d}
      keys={keys}
      more={more}
    />
  );
}

/** "Approve all 3 from Sam": a confirm that lists what goes, then each held like one Send, with one Undo. */
function ApproveAll({ rows }: { rows: AskRow[] }) {
  const { decisions } = useShell();
  const [asking, setAsking] = useState(false);
  const who = rows[0]?.d.who ?? '';
  const all = `Approve all ${rows.length} from ${who}`;
  return (
    <>
      <Group>
        <Row
          variant="action"
          icon={<GlyphTile icon="check" tone="ok" />}
          title={`${all}…`}
          render={press(() => {
            setAsking(true);
          })}
        />
      </Group>
      <ConfirmDialog
        open={asking}
        title={`${all}?`}
        text={`These go: ${rows.map((r) => r.d.title).join(' · ')}`}
        confirmLabel={all}
        onAnswer={(ok) => {
          setAsking(false);
          if (ok) void decisions.sendAll(rows.map(asked), `Approved ${rows.length} from ${who}`);
        }}
      />
    </>
  );
}

/** A row put off for later: when it comes back, and Back now. */
function LaterRow({ row, until }: { row: InboxRow; until: number }) {
  const later = useLater();
  const { need, d } = row;
  return (
    <Row
      icon={<GlyphTile icon="clock" />}
      title={d ? d.title : need.title}
      detail={[need.companion?.display, `back ${timeOfDay(until)}`].filter(Boolean).join(' · ')}
      accessory={
        <Button
          variant="plain"
          size="sm"
          onClick={() => {
            later(rowKey(row), 0).then(
              () => say('Back in Needs you'),
              (e: unknown) => sayError(e),
            );
          }}
        >
          Back now
        </Button>
      }
    />
  );
}

/** A decision's face: whom it is for or from, else its companion. */
const decisionActor = (row: InboxRow): NeedActor | null =>
  row.d?.who ? { kind: 'person', name: row.d.who, avatar: row.d.avatar ?? '', agent: '', app: '' } : row.need.actor;

/** One thing, one row, as Linear's inbox: who with what happened on their corner, the issue's title over one line
 * saying exactly what, the time and an unread dot. Opening a notice reads it; a swipe (on a desktop, a hover) marks it
 * read or unread, dismisses what can be dismissed, and puts off what waits on you (`later`). */
function NeedRow({
  row,
  now,
  later,
  selected,
  onSelect,
}: {
  row: InboxRow;
  now: number;
  later?: boolean;
  selected?: boolean;
  onSelect?: () => void;
}) {
  const putOff = usePutOff();
  const openT3 = useOpenT3();
  const post = usePost();
  const mark = useNotice();
  const { need, d } = row;
  const n = need.notice;
  const [hour, , morning] = laterChoices(now);
  // a Docket item's own buttons (Resume, Retry) sit on its row, with Dismiss where it can be dismissed
  const buttons = need.actions.filter((a): a is NeedPost => a.type === 'post' && !!a.url?.startsWith('/api/docket/'));
  const read = (yes: boolean) => {
    if (n) mark(n.id, { read: yes }).catch((e: unknown) => sayError(e));
  };
  const dismiss = () => {
    const what = need.dismiss;
    if (!what) return;
    if (n)
      mark(n.id, 'dismiss').then(
        () => say('Dismissed'),
        (e: unknown) => sayError(e),
      );
    else
      post(what.url, what.body).then(
        (said) => say(said || 'Dismissed'),
        (e: unknown) => sayError(e),
      );
  };
  const text = d ? [need.companion?.display, askedBy(d)].filter(Boolean).join(' · ') : need.detail;
  // its buttons sit under its words, so the row itself opens nothing: Open is one of them
  const detail =
    buttons.length > 0 ? (
      <Stack gap="tight">
        <Wraps>{text}</Wraps>
        <Inline gap="sm" wrap>
          {buttons.map((a) => (
            <Button
              key={a.label}
              variant={a.primary ? 'gray' : 'plain'}
              size="sm"
              onClick={() => {
                post(a.url, a.body).then(
                  (said) => say(said || `${a.label}: done`),
                  (e: unknown) => sayError(e),
                );
              }}
            >
              {a.label}
            </Button>
          ))}
          {need.dismiss && (
            <Button variant="plain" size="sm" onClick={dismiss}>
              {need.dismiss.label}
            </Button>
          )}
          {need.to && (
            <Button variant="plain" size="sm" render={opens(need.to, openT3)}>
              Open
            </Button>
          )}
        </Inline>
      </Stack>
    ) : (
      text
    );
  const leading: SwipeAction[] = n
    ? [
        {
          label: n.read ? 'Unread' : 'Read',
          icon: <Icon name={n.read ? 'bell' : 'check'} />,
          tone: 'accent',
          onAction: () => {
            read(!n.read);
          },
        },
      ]
    : [];
  const trailing: SwipeAction[] = [
    // a row with buttons has its Dismiss among them
    ...(need.dismiss && buttons.length === 0
      ? [{ label: 'Dismiss', icon: <Icon name="close" />, tone: 'bad' as const, onAction: dismiss }]
      : []),
    ...(later && hour && morning
      ? [
          {
            label: 'Later',
            icon: <Icon name="clock" />,
            tone: 'warn' as const,
            onAction: () => {
              putOff(row, hour.until, hour.label);
            },
          },
          {
            label: 'Tomorrow',
            icon: <Icon name="sun" />,
            tone: 'info' as const,
            onAction: () => {
              putOff(row, morning.until, morning.label);
            },
          },
        ]
      : []),
  ];
  return (
    <InboxItem
      actor={d ? decisionActor(row) : need.actor}
      badge={need.badge}
      icon={need.icon || 'bell'}
      tone={need.tone}
      idRef={d ? undefined : need.ref}
      title={d ? d.title : need.title}
      detail={detail}
      time={agoShort(d ? d.at : need.since, now)}
      unread={n ? !n.read : undefined}
      // a row of ours (a disk, a sign-in) says what to do, often at the end: all of it, even at 320
      wrap={!d && !need.ref}
      aria-current={selected ? 'true' : undefined}
      render={
        buttons.length > 0 ? undefined : d && onSelect ? press(onSelect) : need.to ? opens(need.to, openT3) : undefined
      }
      onClick={
        n && !n.read && buttons.length === 0
          ? () => {
              read(true);
            }
          : undefined
      }
      swipe={leading.length || trailing.length ? { leading, trailing } : undefined}
    />
  );
}

export default function NeedsYou() {
  const overview = useOverview();
  const nav = useNav().data;
  const openT3 = useOpenT3();
  const { decisions } = useShell();
  const { live } = useLive();
  const wide = useWide();
  const now = useNow();
  const needs = overview.data?.needs ?? [];
  const snoozed = overview.data?.snoozed ?? {};
  const until = (r: InboxRow) => snoozed[rowKey(r)] ?? 0;
  const all = inboxRows(needs, decisions.stateOf);
  const [kept, setTab] = usePref<InboxTab>('needs-tab', INBOX_TABS, 'priority');
  const [readShown, setReadShown] = usePref('needs-read', ['hide', 'show'], 'hide');
  const showRead = readShown === 'show';
  const post = usePost();
  // a link (a push notification) opens on its decision even when it was put off
  const [params] = useSearchParams();
  const linked = params.get('decision') ?? '';
  const here = awake(all, snoozed, now, linked);
  const later = all.filter((r) => !here.includes(r));
  // a link to a decision opens on Priority, where it is
  const tab = params.get('decision') ? 'priority' : kept;
  const rows = inboxView(here, tab, showRead);
  const counts = unreadCounts(here);
  const unreadNotices = here.some((r) => r.need.notice && !r.need.notice.read);
  // picked on a desktop, first on a phone
  const asks = rows
    .filter((r): r is AskRow => !!r.d)
    .toSorted((a, b) => Number(rowKey(b) === linked) - Number(rowKey(a) === linked));
  // approve all sits under the first decision of each person with several
  const bulk = (r: AskRow) => {
    const same = samePerson(asks, r);
    return same.length > 1 && same[0] === r ? same : [];
  };
  const others = rows.filter((r) => !r.d);
  const [picked, setPicked] = useState(linked);
  const current = asks.find((r) => rowKey(r) === picked) ?? asks[0];

  // a desktop decides with keys: J and K move, A sends, D declines, C changes
  useEffect(() => {
    if (!wide) return;
    const key = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || (e.target as HTMLElement).closest('input, textarea, [contenteditable]'))
        return;
      const i = current ? asks.indexOf(current) : -1;
      const a = current && { companion: current.need.companion?.name ?? '', d: current.d };
      const k = e.key.toLowerCase();
      const next = asks[i + 1];
      const before = asks[i - 1];
      if (k === 'j' && next) setPicked(rowKey(next));
      else if (k === 'k' && before) setPicked(rowKey(before));
      else if (a && k === 'a') void decisions.send(a);
      else if (a && k === 'd') decisions.decline(a);
      else if (a && k === 'c' && a.d.change) decisions.startChange(a);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('keydown', key);
    };
  }, [wide, asks, current, decisions]);

  const status = overview.isPending ? undefined : counts.priority ? (
    <Status tone="warn" toned>
      {counts.priority} unread
    </Status>
  ) : (
    <Status tone="ok">All caught up</Status>
  );
  const menu = [
    {
      label: 'Show read',
      checked: showRead,
      onSelect: () => {
        setReadShown(showRead ? 'hide' : 'show');
      },
    },
    {
      label: 'Mark all as read',
      disabled: !unreadNotices,
      onSelect: () => {
        post('/api/docket/read-inbox', {}).then(
          () => say('Marked all as read'),
          (e: unknown) => sayError(e),
        );
      },
    },
  ];

  return (
    <Screen title="Needs you" status={status} menu={menu}>
      <VacationChips />
      {!overview.isPending && (
        <SegmentedControl
          stretch
          aria-label="Inbox"
          value={tab}
          onValueChange={(v) => {
            setTab(v === 'other' ? 'other' : 'priority');
          }}
        >
          {INBOX_TABS.map((t) => (
            <SegmentedControlItem key={t} value={t}>
              {t === 'priority' ? 'Priority' : 'Other'} {counts[t] > 0 && <Count n={counts[t]} />}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      )}
      {live.length > 0 && (
        <Stack gap="section" label="Working now">
          <SectionHeader title="Working now" count={live.length} />
          <Tiles>
            {live.slice(0, wide ? 4 : 2).map((l) => (
              <LiveCard
                key={l.key}
                mark={<AgentMark name={l.agent} host={l.host} hues={nav?.colors} />}
                title={l.title}
                step={l.step}
                waiting={l.waiting}
                held={l.held}
                elapsed={l.elapsed}
                steps={l.steps}
                at={l.at}
                to={l.to}
                onOpen={l.open ? openT3(l.open) : undefined}
              />
            ))}
          </Tiles>
        </Stack>
      )}
      {overview.isPending ? (
        <SkeletonRows count={5} />
      ) : (
        <>
          {rows.length === 0 && (
            <EmptyState icon={<Icon name="inbox" />} title={showRead ? 'Nothing here' : 'No unread notifications'}>
              What your agents and companions ask of you shows up here.
            </EmptyState>
          )}
          {asks.length > 0 &&
            (wide ? (
              <Stack gap="section" label="Decisions">
                <SectionHeader title="To decide" count={asks.length} />
                <SplitView
                  aria-label="Decisions"
                  open={!!current}
                  list={
                    <Group>
                      {asks.map((r) => (
                        <NeedRow
                          key={rowKey(r)}
                          row={r}
                          now={now}
                          later
                          selected={r === current}
                          onSelect={() => {
                            setPicked(rowKey(r));
                          }}
                        />
                      ))}
                    </Group>
                  }
                  detail={
                    current && (
                      <Stack gap="section">
                        <DecideRow key={rowKey(current)} row={current} keys />
                        {samePerson(asks, current).length > 1 && (
                          <ApproveAll key={`all ${rowKey(current)}`} rows={samePerson(asks, current)} />
                        )}
                        <Inline gap="sm">
                          <Text variant="footnote" tone="muted">
                            <Kbd>J</Kbd> <Kbd>K</Kbd> move · <Kbd>A</Kbd> send · <Kbd>C</Kbd> change · <Kbd>D</Kbd>{' '}
                            decline
                          </Text>
                        </Inline>
                      </Stack>
                    )
                  }
                />
              </Stack>
            ) : (
              <Stack gap="section" label="Decisions">
                <SectionHeader title="To decide" count={asks.length} />
                {asks.map((r) => (
                  <Stack key={rowKey(r)} gap="section">
                    <DecideRow row={r} now={now} />
                    {bulk(r).length > 0 && <ApproveAll rows={bulk(r)} />}
                  </Stack>
                ))}
              </Stack>
            ))}
          {others.length > 0 && (
            <Stack gap="section" label={tab === 'other' ? 'Other' : asks.length ? 'Also waiting' : 'Waiting on you'}>
              {tab === 'priority' && (
                <SectionHeader title={asks.length ? 'Also waiting' : 'Waiting on you'} count={others.length} />
              )}
              <Group>
                {others.map((r) => (
                  <NeedRow key={rowKey(r)} row={r} now={now} later={tab === 'priority'} />
                ))}
              </Group>
            </Stack>
          )}
        </>
      )}
      {later.length > 0 && (
        <Disclosure summary={`Later · ${later.length}`}>
          <Group>
            {later.map((r) => (
              <LaterRow key={rowKey(r)} row={r} until={until(r)} />
            ))}
          </Group>
        </Disclosure>
      )}
      <T3DesktopLink />
    </Screen>
  );
}
