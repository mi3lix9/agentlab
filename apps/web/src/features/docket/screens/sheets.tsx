import { useState } from 'react';
import { useNavigate } from 'react-router';
import { BOARD_KEY } from '@agentlab/core/docket-rules';
import { useDocketAct, useDocketInbox } from '@/features/docket/api/docket';
import type {
  Actor as DocketActor,
  Board as DocketBoard,
  Boards as DocketBoards,
  IssueCard as DocketCard,
  Notice as DocketNotice,
} from '@agentlab/core/docket';
import {
  actorKey,
  assigneeName,
  byName,
  filtersOn,
  keyFor,
  myAgent,
  NO_FILTERS,
  PRIORITIES,
  PRIORITY_LABEL,
  type BulkValues,
  type Filters,
  type GroupBy,
  type SortBy,
} from '@/features/docket/utils/docket';
import { CARD_PROPS, type CardProp, type Display } from '@/features/docket/utils/docketPrefs';
import { ago, plural } from '@/shared/utils/format';
import {
  useNow,
  ChipMenu,
  FormSheet,
  GlyphTile,
  Inline,
  Kbd,
  PageSheet,
  PickerSheet,
  TextField,
  ToggleChip,
  press,
  type PickItem,
  EmptyState,
  Group,
  Icon,
  Row,
  SegmentedControl,
  SegmentedControlItem,
  SkeletonRows,
  SwitchRow,
} from '@agentlab/ui';
import { StatusMark } from '@/features/docket/components/IssueMarks';
import { moveTargets, type PickKind } from './picks';

// The board's own sheets: switching boards and making one, a view saved, Filter and Display, the inbox, the keys, and
// Cmd+K's command bar.

export type Kind = 'team' | 'private';
export const IMPORT_LINEAR = '/docket?import=linear';

/** The viewer's boards (a team's, then their private ones) with how many are open, then new boards and Linear's. */
export function BoardSwitch({
  open,
  onOpenChange,
  all,
  current,
  onNew,
  onArchived,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  all: DocketBoards;
  current: string;
  onNew?: (kind: Kind) => void;
  /** Opens the archived boards the viewer owns (offered while there are any). */
  onArchived?: () => void;
}) {
  const navigate = useNavigate();
  const ordered = [...all.boards].toSorted((a, b) => Number(a.kind === 'private') - Number(b.kind === 'private'));
  const items: PickItem[] = [
    ...ordered.map((b) => ({
      value: b.key,
      label: b.name,
      icon: <Icon name={b.kind === 'private' ? 'lock' : 'board'} />,
      // short, so the board's name keeps the row on a narrow phone
      hint: `${b.counts.open} open`,
      keywords: [b.key],
      group: b.kind === 'private' ? 'Private' : 'Team',
    })),
    ...(onNew
      ? [
          { value: '+team', label: 'New team board…', icon: <Icon name="plus" />, group: 'New' },
          { value: '+private', label: 'New private board…', icon: <Icon name="lock" />, group: 'New' },
          { value: '+linear', label: 'Import from Linear…', icon: <Icon name="link" />, group: 'New' },
        ]
      : []),
    ...(onArchived && all.archived.length
      ? [
          {
            value: '+archived',
            label: 'Archived boards…',
            icon: <Icon name="archive" />,
            hint: String(all.archived.length),
            group: 'Archived',
          },
        ]
      : []),
  ];
  return (
    <PickerSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Boards"
      placeholder="Go to a board…"
      value={current}
      items={items}
      onPick={(v) => {
        if (v === '+team' || v === '+private') setTimeout(() => onNew?.(v === '+team' ? 'team' : 'private'), 0);
        else if (v === '+linear') void navigate(IMPORT_LINEAR);
        else if (v === '+archived') setTimeout(() => onArchived?.(), 0);
        else if (v !== current) void navigate(`/docket/${v}`);
      }}
    />
  );
}

/** Makes a board: a team's, whose owner adds people, or a private one only its owner ever sees. */
export function NewBoard({ kind, onClose }: { kind: Kind | null; onClose: () => void }) {
  return <NewBoardForm key={kind ?? ''} start={kind} onClose={onClose} />;
}

function NewBoardForm({ start, onClose }: { start: Kind | null; onClose: () => void }) {
  const navigate = useNavigate();
  const act = useDocketAct('');
  const [kind, setKind] = useState<Kind>(start ?? 'team');
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [ownKey, setOwnKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const shownKey = ownKey ? key : keyFor(name);
  const problem =
    shownKey && !BOARD_KEY.test(shownKey) ? 'A key is a capital letter, then up to 9 capitals or digits.' : '';
  const create = async () => {
    if (!name.trim() || !shownKey || problem || busy) return;
    setBusy(true);
    const reply = await act('create-board', { key: shownKey, name: name.trim(), kind });
    setBusy(false);
    if (!reply) return;
    onClose();
    void navigate(`/docket/${shownKey}`);
  };
  return (
    <FormSheet
      open={start !== null}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title="New board"
      submit="Create"
      canSubmit={!!name.trim() && !!shownKey && !problem}
      busy={busy}
      onSubmit={() => void create()}
    >
      <SegmentedControl
        aria-label="Kind of board"
        value={kind}
        onValueChange={(v) => {
          setKind(v === 'private' ? 'private' : 'team');
        }}
      >
        <SegmentedControlItem value="team">Team</SegmentedControlItem>
        <SegmentedControlItem value="private">Private</SegmentedControlItem>
      </SegmentedControl>
      <Group
        footer={
          problem ||
          `${kind === 'team' ? 'You own it and add people as owners, members or viewers.' : 'Only you ever see it; admins see how many issues it has, never what.'} ${shownKey ? `Its issues are ${shownKey}-1, ${shownKey}-2…` : ''}`
        }
      >
        <Row
          title="Name"
          trailing={
            <TextField
              aria-label="Board name"
              placeholder={kind === 'team' ? 'Engineering' : 'My things'}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
              }}
            />
          }
        />
        <Row
          title="Key"
          trailing={
            <TextField
              aria-label="Key"
              placeholder="ENG"
              autoCapitalize="characters"
              value={shownKey}
              onChange={(e) => {
                setOwnKey(true);
                setKey(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''));
              }}
            />
          }
        />
      </Group>
      <Group>
        <Row
          variant="action"
          icon={<Icon name="link" />}
          title="Import from Linear instead"
          render={press(() => {
            onClose();
            void navigate(IMPORT_LINEAR);
          })}
        />
      </Group>
    </FormSheet>
  );
}

/** Names the filters, grouping and layout shown now as a view; on a team board a member can share it with the board. */
export function SaveView({
  open,
  canShare,
  onClose,
  onSave,
}: {
  open: boolean;
  canShare: boolean;
  onClose: () => void;
  onSave: (name: string, shared: boolean) => unknown;
}) {
  const [name, setName] = useState('');
  const [shared, setShared] = useState(false);
  return (
    <FormSheet
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title="Save as a view"
      submit="Save"
      canSubmit={!!name.trim()}
      onSubmit={() => {
        void Promise.resolve(onSave(name.trim(), canShare && shared)).then(() => {
          setName('');
        });
      }}
    >
      <Group footer="What the page shows now: its filters, grouping and layout.">
        <Row
          title="Name"
          trailing={
            <TextField
              aria-label="View name"
              placeholder="Urgent bugs"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
              }}
            />
          }
        />
        {canShare && (
          <SwitchRow
            icon={<GlyphTile icon="people" />}
            title="Share with the board"
            checked={shared}
            onCheckedChange={setShared}
          />
        )}
      </Group>
    </FormSheet>
  );
}

export const VIEWS = ['todo', 'board', 'list'] as const;
export type Layout = (typeof VIEWS)[number];
export const GROUPS = ['status', 'priority', 'assignee', 'label'] as const;
export const SORTS = ['manual', 'priority', 'updated', 'created', 'due'] as const;
const SORT_LABEL: Record<SortBy, string> = {
  manual: 'Board order',
  priority: 'Priority',
  updated: 'Last changed',
  created: 'Newest',
  due: 'Due date',
};
const GROUP_LABEL: Record<GroupBy, string> = {
  status: 'Status',
  priority: 'Priority',
  assignee: 'Assignee',
  label: 'Label',
};
const AGENT_OPTIONS = [
  { value: '', label: 'Anyone' },
  { value: 'yes', label: 'Assigned to an agent' },
  { value: 'no', label: 'Not to an agent' },
] as const;
const WAITS_OPTIONS = [
  { value: '', label: 'Anyone' },
  { value: 'you', label: 'Needs you' },
  { value: 'someone', label: 'Waiting on someone' },
  { value: 'stuck', label: 'Stuck' },
] as const;
const PROP_LABEL: Record<CardProp, string> = {
  priority: 'Priority',
  estimate: 'Estimate',
  labels: 'Labels',
  pr: 'Pull request',
  comments: 'Comments',
  subs: 'Sub-issues',
  due: 'Due date',
  created: 'Created',
};

/** The layout: To do, a board, or a list. */
export function LayoutPicker({ value, onChange }: { value: Layout; onChange: (v: Layout) => void }) {
  return (
    <SegmentedControl
      aria-label="Layout"
      value={value}
      onValueChange={(v) => {
        const next = VIEWS.find((x) => x === v);
        if (next) onChange(next);
      }}
    >
      <SegmentedControlItem value="todo">To do</SegmentedControlItem>
      <SegmentedControlItem value="board">Board</SegmentedControlItem>
      <SegmentedControlItem value="list">List</SegmentedControlItem>
    </SegmentedControl>
  );
}

/** Filter and Display in one sheet: who and what the board shows, then how (the layout, grouping and order for the
 * list, canceled issues, empty columns, Done's window and what the cards show). */
export function ViewOptions({
  d,
  open,
  onOpenChange,
  f,
  onChange,
  running,
  onRunning,
  onSave,
  view,
  onView,
  group,
  sort,
  onGroup,
  onSort,
  canceled,
  onCanceled,
  display,
  onDisplay,
}: {
  d: DocketBoard;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  f: Filters;
  onChange: (f: Filters) => void;
  running: boolean;
  onRunning: (on: boolean) => void;
  onSave?: () => void;
  view: Layout;
  onView: (v: Layout) => void;
  group: GroupBy;
  sort: SortBy;
  onGroup: (g: GroupBy) => void;
  onSort: (s: SortBy) => void;
  canceled: boolean;
  onCanceled: (show: boolean) => void;
  display: Display;
  onDisplay: (change: Partial<Display>) => void;
}) {
  const clear = filtersOn(f) > 0 || !!f.q || running;
  return (
    <PageSheet open={open} onOpenChange={onOpenChange} title="Filter and display">
      <Group header="Filter" footer={clear || onSave ? undefined : 'Who and what the board shows.'}>
        <Row
          icon={<GlyphTile icon="person" />}
          title="Assignee"
          trailing={
            <ChipMenu
              label="Assignee"
              value={f.assignee}
              options={[
                { value: '', label: 'Anyone' },
                { value: 'mine', label: 'Me and my agents' },
                ...d.assignable.map((a) => ({
                  value: actorKey(a.assignee),
                  label: assigneeName(a.assignee, a.name, d.me),
                })),
                { value: 'none', label: 'No assignee' },
              ]}
              onChange={(assignee) => {
                onChange({ ...f, assignee });
              }}
            />
          }
        />
        <Row
          icon={<GlyphTile icon="bot" />}
          title="Agent"
          trailing={
            <ChipMenu
              label="Agent"
              value={f.agent}
              options={AGENT_OPTIONS.map((o) => ({ ...o }))}
              onChange={(agent) => {
                onChange({ ...f, agent });
              }}
            />
          }
        />
        {d.labels.length > 0 && (
          <Row
            icon={<GlyphTile icon="tag" />}
            title="Label"
            trailing={
              <ChipMenu
                label="Label"
                value={f.label}
                options={[
                  { value: '', label: 'Any label' },
                  ...d.labels.map((l) => ({ value: l.name, label: l.name })),
                ]}
                onChange={(label) => {
                  onChange({ ...f, label });
                }}
              />
            }
          />
        )}
        <Row
          icon={<GlyphTile icon="filter" />}
          title="Priority"
          trailing={
            <ChipMenu
              label="Priority"
              value={f.priority === null ? 'any' : String(f.priority)}
              options={[
                { value: 'any', label: 'Any priority' },
                ...PRIORITIES.map((p) => ({ value: String(p), label: PRIORITY_LABEL[p] })),
              ]}
              onChange={(v) => {
                onChange({ ...f, priority: v === 'any' ? null : (PRIORITIES.find((p) => String(p) === v) ?? null) });
              }}
            />
          }
        />
        <Row
          icon={<GlyphTile icon="alert" />}
          title="Waits on"
          trailing={
            <ChipMenu
              label="Waits on"
              value={f.waits}
              options={WAITS_OPTIONS.map((o) => ({ ...o }))}
              onChange={(waits) => {
                onChange({ ...f, waits });
              }}
            />
          }
        />
        <SwitchRow
          icon={<GlyphTile icon="bolt" />}
          title="Agents running now"
          checked={running}
          onCheckedChange={onRunning}
        />
        {onSave && <Row variant="action" icon={<Icon name="plus" />} title="Save as a view…" render={press(onSave)} />}
        {clear && (
          <Row
            variant="action"
            icon={<Icon name="close" />}
            title="Clear the filters"
            render={press(() => {
              onChange(NO_FILTERS);
              onRunning(false);
            })}
          />
        )}
      </Group>
      <Group header="Layout">
        <Row title={<LayoutPicker value={view} onChange={onView} />} />
        {view === 'list' && (
          <>
            <Row
              icon={<GlyphTile icon="library" />}
              title="Grouping"
              trailing={
                <ChipMenu
                  label="Grouping"
                  value={group}
                  options={GROUPS.map((g) => ({ value: g, label: GROUP_LABEL[g] }))}
                  onChange={onGroup}
                />
              }
            />
            <Row
              icon={<GlyphTile icon="filter" />}
              title="Ordering"
              trailing={
                <ChipMenu
                  label="Ordering"
                  value={sort}
                  options={SORTS.map((s) => ({ value: s, label: SORT_LABEL[s] }))}
                  onChange={onSort}
                />
              }
            />
          </>
        )}
        {view === 'board' && (
          <>
            <SwitchRow
              icon={<GlyphTile icon="board" />}
              title="Empty columns"
              checked={display.empty}
              onCheckedChange={(empty) => {
                onDisplay({ empty });
              }}
            />
            <Row
              icon={<GlyphTile icon="check" />}
              title="Done shows"
              trailing={
                <ChipMenu
                  label="Done shows"
                  value={display.done}
                  options={[
                    { value: 'week', label: 'Past week' },
                    { value: 'all', label: 'All' },
                  ]}
                  onChange={(done) => {
                    onDisplay({ done });
                  }}
                />
              }
            />
          </>
        )}
        {d.statuses.some((s) => s.type === 'canceled') && (
          <SwitchRow
            icon={<GlyphTile icon="close" />}
            title="Canceled issues"
            checked={canceled}
            onCheckedChange={onCanceled}
          />
        )}
      </Group>
      {view !== 'todo' && (
        <Group header="On cards">
          <Row
            title={
              <Inline gap="sm" wrap>
                {CARD_PROPS.map((p) => (
                  <ToggleChip
                    key={p}
                    on={display.props.includes(p)}
                    onChange={(on) => {
                      onDisplay({ props: on ? [...display.props, p] : display.props.filter((x) => x !== p) });
                    }}
                  >
                    {PROP_LABEL[p]}
                  </ToggleChip>
                ))}
              </Inline>
            }
          />
        </Group>
      )}
    </PageSheet>
  );
}

const NOTICE_ICON: Record<Exclude<DocketNotice['kind'], 'status'>, string> = {
  mention: 'at',
  reply: 'reply',
  assigned: 'person',
  ask: 'alert',
  invite: 'people',
};
const NOTICE_WHAT: Record<Exclude<DocketNotice['kind'], 'status'>, string> = {
  mention: 'mentioned you',
  reply: 'replied',
  assigned: 'assigned you',
  ask: 'waits on you',
  invite: 'asked you in',
};

const noticeBy = (n: DocketNotice) => (n.by === 'pipeline' ? 'Docket' : byName(n.by, ''));

/** What happened, short enough for a phone's row: "Sara mentioned you" (the issue or board goes on the line below), or
 * "ENG-4 is done" (who moved it goes below). */
export const noticeLine = (n: DocketNotice) =>
  n.kind === 'status'
    ? `${n.issue} ${n.canceled ? 'was canceled' : 'is done'}`
    : `${noticeBy(n)} ${NOTICE_WHAT[n.kind]}`;

const noticeIcon = (n: DocketNotice) => (n.kind === 'status' ? (n.canceled ? 'close' : 'check') : NOTICE_ICON[n.kind]);

/** The viewer's Docket inbox, newest first: a tap opens the issue (or the board) and marks the notice read. */
export function InboxSheet({
  open,
  onClose,
  onBoard,
}: {
  open: boolean;
  onClose: () => void;
  onBoard: (key: string) => void;
}) {
  const inbox = useDocketInbox(open);
  const act = useDocketAct('');
  const navigate = useNavigate();
  const now = useNow(60_000);
  const items = inbox.data?.items ?? [];
  const go = (n: DocketNotice) => {
    if (!n.read) void act('read-inbox', n.issue ? { issue: n.issue } : {}, { quiet: true });
    onClose();
    if (n.issue) void navigate(`/docket/${n.issue}`);
    else onBoard(n.board);
  };
  return (
    <PageSheet
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={inbox.data?.unread ? `Inbox, ${inbox.data.unread} new` : 'Inbox'}
    >
      {!inbox.data ? (
        <SkeletonRows count={5} />
      ) : items.length === 0 ? (
        <EmptyState icon={<Icon name="bell" />} title="Nothing new">
          Mentions, replies, assignments, asks and issues you follow closing show here.
        </EmptyState>
      ) : (
        <Group>
          {items.map((n) => (
            <Row
              key={n.id}
              icon={<GlyphTile icon={noticeIcon(n)} tone={n.kind === 'ask' ? 'warn' : n.read ? undefined : 'accent'} />}
              title={noticeLine(n)}
              detail={`${n.kind === 'status' ? noticeBy(n) : n.issue || n.board} · ${ago(n.at, now)}${n.read ? '' : ' · new'}`}
              chevron
              render={press(() => {
                go(n);
              })}
            />
          ))}
          {inbox.data.unread > 0 && (
            <Row
              variant="action"
              icon={<Icon name="check" />}
              title="Mark all read"
              render={press(() => void act('read-inbox', {}, { quiet: true }))}
            />
          )}
        </Group>
      )}
    </PageSheet>
  );
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent);
const MOD = isMac ? '⌘' : 'Ctrl';
const KEY_GROUPS: { title: string; keys: [string, string[]][] }[] = [
  {
    title: 'Anywhere on a board',
    keys: [
      ['New issue', ['C']],
      ['Search issues', ['/']],
      ['Command bar', [MOD, 'K']],
      ['These shortcuts', ['?']],
    ],
  },
  {
    title: 'Moving and picking',
    keys: [
      ['Next or previous issue', ['J', 'K']],
      ['Pick the issue', ['X']],
      ['Pick the issues passed over', ['⇧', 'J']],
      ['Pick every issue shown', [MOD, 'A']],
      ['Let go of the picked issues', ['Esc']],
    ],
  },
  {
    title: 'The picked issues, or the one under the pointer',
    keys: [
      ['Status', ['S']],
      ['Priority', ['P']],
      ['Assignee', ['A']],
      ['Assign to me', ['I']],
      ['Labels', ['L']],
      ['Project', ['⇧', 'P']],
      ['Estimate', ['⇧', 'E']],
    ],
  },
  {
    title: 'In an open issue',
    keys: [
      ['Edit the description', ['E']],
      ['Status, priority, assignee, labels', ['S', 'P', 'A', 'L']],
      ['Send a comment', [MOD, '↵']],
    ],
  },
];

/** Docket's keys, Linear's where it has them; "?" opens it. */
export function Shortcuts({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <PageSheet
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title="Keyboard shortcuts"
    >
      {KEY_GROUPS.map((g) => (
        <Group key={g.title} header={g.title}>
          {g.keys.map(([what, keys]) => (
            <Row
              key={what}
              title={what}
              trailing={
                <Inline gap="sm">
                  {keys.map((k) => (
                    <Kbd key={k}>{k}</Kbd>
                  ))}
                </Inline>
              }
            />
          ))}
        </Group>
      ))}
    </PageSheet>
  );
}

export interface Command extends PickItem {
  run: () => unknown;
}

/** What Cmd+K offers, in Linear's order: the picked issues' changes, Docket's own moves, the other boards, then every
 * issue to open. A viewer gets no changes. */
export function commands({
  d,
  all,
  canEdit,
  targets,
  views,
  layout,
  onPick,
  onBulk,
  onHandOff,
  onArchive,
  onCreate,
  onLayout,
  onView,
  onSaveView,
  onSettings,
  onMembers,
  onInbox,
  onShortcuts,
  onSelectAll,
}: {
  d: DocketBoard;
  all: DocketBoards;
  canEdit: boolean;
  targets: DocketCard[];
  views: { id: string; name: string }[];
  layout: Layout;
  onPick: (kind: PickKind) => void;
  onBulk: (values: BulkValues) => unknown;
  onHandOff?: () => unknown;
  onArchive: () => unknown;
  onCreate: () => void;
  onLayout: (layout: Layout) => void;
  onView: (id: string) => void;
  onSaveView: () => void;
  onSettings: () => void;
  onMembers: () => void;
  onInbox: () => void;
  onShortcuts: () => void;
  onSelectAll: () => void;
}): Command[] {
  const what = targets.length === 1 ? (targets[0]?.identifier ?? '') : `${targets.length} issues`;
  const run = (
    value: string,
    label: string,
    icon: string,
    go: () => unknown,
    hint?: string,
    group = what,
  ): Command => ({
    value,
    label,
    icon: <Icon name={icon} />,
    hint,
    group,
    run: go,
  });
  const change = (kind: PickKind, label: string, icon: string, hint?: string) =>
    run(
      `pick:${kind}`,
      `${label}…`,
      icon,
      () => {
        onPick(kind);
      },
      hint,
    );
  const me: DocketActor = { kind: 'person', email: d.me.email };
  const allMine = targets.length > 0 && targets.every((c) => actorKey(c.assignee) === actorKey(me));
  const agentName = d.assignable.find((a) => a.assignee.kind === 'agent' && a.assignee.agent === myAgent(d))?.name;
  return [
    ...(targets.length && canEdit
      ? [
          change('assignee', 'Assign to', 'person', 'A'),
          run(
            'assign-me',
            allMine ? 'Un-assign from me' : 'Assign to me',
            'person',
            () => onBulk({ assignee: allMine ? null : me }),
            'I',
          ),
          change('status', 'Change status', 'forward', 'S'),
          change('priority', 'Change priority', 'filter', 'P'),
          ...(d.projects.length ? [change('project', 'Add to project', 'folder', '⇧P')] : []),
          change('labels', 'Change or add labels', 'tag', 'L'),
          ...(d.scale.length ? [change('estimate', 'Change estimate', 'hash', '⇧E')] : []),
          change('due', 'Set due date', 'calendar'),
          ...(onHandOff && agentName ? [run('hand', `Hand to ${agentName}`, 'bot', onHandOff)] : []),
          ...(moveTargets(all.boards, d.board.key).length ? [change('board', 'Move to board', 'board')] : []),
          run('archive', 'Archive…', 'archive', onArchive),
        ]
      : []),
    ...(canEdit ? [run('create', 'New issue', 'plus', onCreate, 'C', 'Docket')] : []),
    ...VIEWS.filter((v) => v !== layout).map((v) =>
      run(
        `layout:${v}`,
        v === 'todo' ? 'Show To do' : v === 'board' ? 'Show as a board' : 'Show as a list',
        v === 'board' ? 'board' : v === 'list' ? 'list' : 'checklist',
        () => {
          onLayout(v);
        },
        undefined,
        'Docket',
      ),
    ),
    ...views.map((v) =>
      run(
        `view:${v.id}`,
        `Go to ${v.name}`,
        'library',
        () => {
          onView(v.id);
        },
        undefined,
        'Docket',
      ),
    ),
    run('save-view', 'Save as a view…', 'plus', onSaveView, undefined, 'Docket'),
    ...(canEdit ? [run('select-all', 'Select all shown issues', 'checklist', onSelectAll, undefined, 'Docket')] : []),
    run('inbox', 'Open the inbox', 'bell', onInbox, undefined, 'Docket'),
    run('keys', 'Keyboard shortcuts', 'keyboardDown', onShortcuts, '?', 'Docket'),
    ...(d.board.kind === 'team' ? [run('members', 'Board members', 'people', onMembers, undefined, 'Docket')] : []),
    {
      ...run('settings', 'Board settings', 'gear', onSettings, undefined, 'Docket'),
      keywords: ['companions', 'statuses', 'labels', 'linear', 'pipeline'],
    },
    ...all.boards
      .filter((b) => b.key !== d.board.key)
      .map((b) => ({
        ...run(
          `board:${b.key}`,
          `Go to ${b.name}`,
          b.kind === 'private' ? 'lock' : 'board',
          () => undefined,
          b.key,
          'Boards',
        ),
        to: `/docket/${b.key}`,
      })),
    ...d.issues.map((c) => ({
      value: `open:${c.identifier}`,
      label: c.title,
      icon: <StatusMark status={d.statuses.find((s) => s.id === c.status)} decorative />,
      hint: c.identifier,
      keywords: [c.identifier, c.linear.key],
      group: 'Open an issue',
      run: () => undefined,
      to: `/docket/${c.identifier}`,
    })),
  ];
}

/** Cmd+K: every command of the page, searched as typed; with issues picked it acts on them first, named in its title. */
export function CommandBar({
  open,
  onOpenChange,
  list,
  scope,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  list: (Command & { to?: string })[];
  scope: string;
}) {
  const navigate = useNavigate();
  return (
    <PickerSheet
      open={open}
      onOpenChange={onOpenChange}
      title={scope || 'Command bar'}
      placeholder="Type a command or search…"
      items={list}
      onPick={(v) => {
        const c = list.find((x) => x.value === v);
        if (c?.to) void navigate(c.to);
        // a command that opens a sheet waits for this one to go
        else if (c) setTimeout(() => void c.run(), 0);
      }}
    />
  );
}

/** What the command bar's title says: the one issue, or how many. */
export const scopeOf = (targets: Pick<DocketCard, 'identifier'>[]) =>
  targets.length === 1 ? (targets[0]?.identifier ?? '') : targets.length ? `${targets.length} issues` : '';

/** Whose board it is: only yours, or a team's with how many. */
export const kindLine = (d: DocketBoard) =>
  d.board.kind === 'private' ? 'Private' : `Team · ${plural(d.members.length, 'member')}`;

/** A thing the empty board offers: New issue, and for a team's owner Add people. */
export const welcomeText = (canEdit: boolean) =>
  canEdit ? 'Issues you, your people and your agents add show here.' : 'Issues show here once its members add them.';
